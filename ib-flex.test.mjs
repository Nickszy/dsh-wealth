import test from 'node:test'
import assert from 'node:assert/strict'
import { listIbFlexAccounts, fetchIbFlexSnapshot, fetchIbFlexHistory, parseFlexXml, splitWindows, createFlexRateLimiter } from './ib-flex.mjs'
import { assertSnapshotContract, assertNoCrossCurrencySum, assertWarningSeverity } from './snapshot-contract.mjs'
import { isAuthFailure } from './auth-errors.mjs'

// 全部为合成 XML 夹具：账户号 U999/U888、代码 ABC/XYZ、金额都是明显虚构的示例值。
// 不包含任何真实账号、真实 token 或真实报表数据。
const source = { connector: 'ib', transport: 'flex', brokerAccountId: 'U999', queryId: 123456 }
const secrets = { flexToken: '1234567890-0000000000' }

const attrs = extra => Object.entries(extra).map(([k, v]) => ` ${k}="${v}"`).join('')
const openPosition = (conid, extra = {}) => `<OpenPosition accountId="U999" currency="USD" assetClass="STK" position="10" markPrice="12.5" costBasisPrice="9" conid="${conid}" symbol="ABC${conid}" description="Fixture Industries ${conid}" levelOfDetail="Positions"${attrs(extra)}/>`
const tradeRow = (id, extra = {}) => `<Trade accountId="U999" currency="USD" assetClass="STK" conid="111" symbol="ABC111" description="Fixture Industries" tradeID="${id}" transactionID="X${id}" tradeDate="2026-01-05" tradeTime="10:30:00" quantity="10" tradePrice="12.5" proceeds="-125" tradeType="Buy" buySell="Buy" ibCommission="-1" fees="-0.5" taxes="" levelOfDetail="Executions" code="O"${attrs(extra)}/>`
const cashTxRow = (id, extra = {}) => `<CashTransaction accountId="U999" currency="USD" amount="5000" type="Deposits" dateTime="2026-01-02, 09:00:00" description="Fixture wire in" transactionID="${id}"${attrs(extra)}/>`
const corpRow = (id, extra = {}) => `<CorporateAction accountId="U999" currency="USD" type="Stock Split" amount="10" dateTime="2026-01-20, 08:00:00" description="2-for-1 fixture split" transactionID="${id}" symbol="ABC111" conid="111"${attrs(extra)}/>`

function statementXml({ positions = [openPosition(111), openPosition(222, { assetClass: 'ETF', symbol: 'ETF222' })], cash = ['<CurrencySummary accountId="U999" currency="USD" endingCash="1234.5" startingCash="1000"/>', '<CurrencySummary accountId="U999" currency="EUR" endingCash="88" startingCash="90"/>'], trades = [], cashTx = [], corp = [], accountId = 'U999', toDate = '2026-01-30', information = '' } = {}) {
  const wrap = list => list.join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse format="3" queryName="fixture-query" type="AF">
<FlexStatements count="1">
<FlexStatement accountId="${accountId}" fromDate="2026-01-01" toDate="${toDate}" period="fixture" whenGenerated="31 January, 2026 10:00 AM EST">
${information ? `<AccountInformation accountId="${accountId}" currency="USD" accountType="Individual"/>` : ''}
<OpenPositions>${wrap(positions)}</OpenPositions>
<CashReport>${wrap(cash)}</CashReport>
<Trades>${wrap(trades)}</Trades>
<CashTransactions>${wrap(cashTx)}</CashTransactions>
<CorporateActions>${wrap(corp)}</CorporateActions>
</FlexStatement>
</FlexStatements>
</FlexQueryResponse>`
}
const controlXml = (status, extra = '') => `<?xml version="1.0" encoding="UTF-8"?>
<FlexStatementResponse timestamp="1 January, 2026 10:00 AM EST"><Status>${status}</Status>${extra}</FlexStatementResponse>`
const failXml = (code, message) => controlXml('Fail', `<ErrorCode>${code}</ErrorCode><ErrorMessage>${message}</ErrorMessage>`)
const successXml = reference => controlXml('Success', `<ReferenceCode>${reference}</ReferenceCode><url>https://fixture.invalid/AccountManagement/FlexWebService/GetStatement</url>`)

/** deps.request 注入的假 Flex 服务：sendScript/getScript 逐次出队（字符串=响应体，
 * {error}=抛错），耗尽后回落到默认成功序列。时钟与轮询全部注入，测试不真等。 */
function fixture({ sendScript = [], getScript = [], statement = statementXml(), timeoutMs = 5000, ...overrides } = {}) {
  const calls = []
  const take = script => {
    if (!script.length) return undefined
    const next = script.shift()
    return next instanceof Error ? { throw: next } : next
  }
  const deps = {
    request: async (url, options) => {
      calls.push({ url: new URL(url), options })
      const scripted = take(url.includes('/SendRequest') ? sendScript : getScript)
      if (scripted === undefined) return url.includes('/SendRequest') ? successXml('778899') : statement
      if (scripted && scripted.throw) throw scripted.throw
      return scripted
    },
    pollIntervalMs: 0,
    rateLimiter: { throttle: async () => {} },
    timeoutMs,
    ...overrides,
  }
  return { calls, deps }
}
const sendCount = calls => calls.filter(c => c.url.pathname.endsWith('/SendRequest')).length
const getCount = calls => calls.filter(c => c.url.pathname.endsWith('/GetStatement')).length

// ---- XML scanner ----
test('XML scanner keeps rows under their own FlexStatement and reads control documents', () => {
  const doc = parseFlexXml(statementXml({ accountId: 'U999' }) + '')
  assert.equal(doc.root, 'FlexQueryResponse')
  assert.deepEqual(doc.control, { status: null, referenceCode: null, url: null, errorCode: null, errorMessage: null })
  assert.equal(doc.statements.length, 1)
  assert.equal(doc.statements[0].attrs.accountId, 'U999')
  assert.equal(doc.statements[0].attrs.toDate, '2026-01-30')
  assert.equal(doc.statements[0].rows.OpenPosition.length, 2)
  assert.equal(doc.statements[0].rows.CurrencySummary.length, 2)
  const control = parseFlexXml(failXml('1019', 'Statement generation in progress.'))
  assert.equal(control.root, 'FlexStatementResponse')
  assert.equal(control.control.status, 'fail')
  assert.equal(control.control.errorCode, '1019')
  assert.match(control.control.errorMessage, /generation/)
  const ok = parseFlexXml(successXml('778899'))
  assert.equal(ok.control.status, 'success')
  assert.equal(ok.control.referenceCode, '778899')
})
test('XML scanner decodes the documented entities and rejects everything else it cannot vouch for', () => {
  assert.equal(parseFlexXml('<FlexStatementResponse><Status>Ok&amp;Fine&lt;1&gt;</Status></FlexStatementResponse>').control.status, 'ok&fine<1>')
  const bad = [
    '<?xml version="1.0"?><FlexQueryResponse><FlexStatements count="1"><FlexStatement accountId="U999"', // truncated
    '<A></B>', // mismatched close tag
    '<!DOCTYPE FlexQueryResponse><A/>', // DTD
    '<A><![CDATA[x]]></A>', // CDATA
    '<A t="&unknown;">x</A>', // undefined entity
    '<A t=x>x</A>', // unquoted attribute
    '<A t="1">unclosed', // unclosed element
    'not xml at all', // no root
    '<?xml version="1.0"?><FlexQueryResponse><FlexStatements count="2"><FlexStatement accountId="U999"></FlexStatement></FlexStatements></FlexQueryResponse>', // count mismatch
  ]
  for (const xml of bad) assert.throws(() => parseFlexXml(xml), undefined, xml)
  assert.equal(parseFlexXml('<FlexStatementResponse><Status>Ok&#65;</Status></FlexStatementResponse>').control.status, 'oka')
})

// ---- snapshot: two-step flow ----
test('two-step flow: SendRequest reference code feeds GetStatement and the snapshot passes the shared contract', async () => {
  const f = fixture({ statement: statementXml({ information: 'x' }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  assert.equal(sendCount(f.calls), 1)
  assert.equal(getCount(f.calls), 1)
  assert.equal(f.calls[0].url.searchParams.get('t'), secrets.flexToken)
  assert.equal(f.calls[0].url.searchParams.get('q'), '123456')
  assert.equal(f.calls[0].url.searchParams.get('v'), '3')
  assert.equal(f.calls[0].options.headers['User-Agent'].length > 3, true)
  assert.equal(f.calls[1].url.pathname.endsWith('/GetStatement'), true)
  assert.equal(f.calls[1].url.searchParams.get('q'), '778899')
  assert.deepEqual(raw.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  assert.equal(raw.quoteDate, '2026-01-30')
  assert.equal(raw.uploadedAt, null)
  const holdings = raw.holdings
  assert.deepEqual(holdings.filter(h => h.assetClass !== 'cash').map(h => [h.symbol, h.market, h.assetClass, h.currency, h.qty, h.avgCost, h.manualPrice]), [
    ['ABC111', 'IBKR', 'stock', 'USD', 10, 9, 12.5],
    ['ETF222', 'IBKR', 'etf', 'USD', 10, 9, 12.5],
  ])
  assert.deepEqual(holdings.filter(h => h.assetClass === 'cash').map(h => [h.symbol, h.currency, h.qty]), [['CASH:USD', 'USD', 1234.5], ['CASH:EUR', 'EUR', 88]])
  const normalized = assertSnapshotContract(raw, { complete: true, warning: /日终数据/ })
  assertWarningSeverity(normalized, 'FLEX_EOD_DATA', 'info')
  assert.equal(normalized.complete, true)
  assert.equal(normalized.quoteDate, '2026-01-30')
  assertNoCrossCurrencySum(raw, ['cash'])
})

test('generation in progress is polled with the injected clock, then succeeds', async () => {
  const f = fixture({ sendScript: [failXml('1019', 'Statement generation in progress. Please try again shortly.'), failXml('1001', 'Statement could not be generated at this time. Please try again shortly.'), successXml('778899')] })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  assert.equal(sendCount(f.calls), 3)
  assert.equal(getCount(f.calls), 1)
  assert.equal(raw.holdings.length, 4)
})
test('GetStatement itself is retried with the same reference code while the report is not ready', async () => {
  const f = fixture({ getScript: [failXml('1019', 'Statement generation in progress.'), statementXml()] })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  assert.equal(sendCount(f.calls), 1)
  assert.equal(getCount(f.calls), 2)
  assert.ok(f.calls[2].url.searchParams.get('q') === '778899')
  assert.ok(raw.holdings.length)
})
test('poll budget exhausted on a retryable code fails honestly without auth wording', async () => {
  const f = fixture({ sendScript: Array.from({ length: 13 }, () => failXml('1019', 'Statement generation in progress.')) })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, f.deps), error => /轮询上限/.test(error.message) && !isAuthFailure(error.message))
})

test('auth failures are phrased so isAuthFailure fires; rate limit, config, empty and network failures never do', async () => {
  for (const [code, message, text] of [['1015', 'Token is invalid.', failXml('1015', 'Token is invalid.')], ['1012', 'Token has expired.', failXml('1012', 'Token has expired.')], ['1011', 'Service account is inactive.', failXml('1011', 'Service account is inactive.')]]) {
    const f = fixture({ sendScript: [text] })
    await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, f.deps), error => { assert.ok(isAuthFailure(error.message), `code ${code} must mark needsReauth`); assert.match(error.message, /重新粘贴 Flex Token/); return true })
    assert.equal(sendCount(f.calls), 1, `code ${code} must not retry`)
    void message
  }
  const rate = fixture({ sendScript: [failXml('1018', 'Too many requests have been made from this token. Please try again shortly.'), failXml('1018', 'Too many requests have been made from this token. Please try again shortly.')] })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, { ...rate.deps, maxPolls: 1 }), error => { assert.ok(!isAuthFailure(error.message)); assert.match(error.message, /限流|轮询上限|错误码 1018/); return true })
  const config = fixture({ sendScript: [failXml('1014', 'Query is invalid.')] })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, config.deps), error => { assert.ok(!isAuthFailure(error.message)); assert.match(error.message, /Query ID/); return true })
  const empty = fixture({ statement: statementXml({ positions: [], cash: [] }) })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, empty.deps), error => { assert.ok(!isAuthFailure(error.message)); assert.match(error.message, /没有返回任何持仓或现金/); return true })
  const network = fixture({ sendScript: [new Error('ECONNRESET private detail')] })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, network.deps), error => { assert.ok(!isAuthFailure(error.message) && !/private/.test(error.message)); return true })
})

test('snapshot fail-closed: unsupported classes, shorts, margin cash, duplicates and mismatched accounts reject whole snapshots', async () => {
  const cases = [
    statementXml({ positions: [openPosition(111, { assetClass: 'OPT' })] }),
    statementXml({ positions: [openPosition(111, { position: '-5' })] }),
    statementXml({ positions: [openPosition(111, { multiplier: '100' })] }),
    statementXml({ positions: [openPosition(111, { markPrice: '' })] .concat([openPosition(111)]) }),
    statementXml({ cash: ['<CurrencySummary accountId="U999" currency="USD" endingCash="-30"/>'] }),
    statementXml({ cash: ['<CurrencySummary accountId="U999" currency="USD" endingCash="1"/>', '<CurrencySummary accountId="U999" currency="USD" endingCash="2"/>'] }),
    statementXml({ accountId: 'U888' }),
    statementXml({ positions: [openPosition(111).replace('accountId="U999"', 'accountId="U888"')] }),
    statementXml({ cash: ['<CurrencySummary currency="USD" endingCash="1"/>'] .map(x => x.replace('currency="USD"', 'currency="usd"')) }),
    statementXml({ positions: ['<OpenPosition accountId="U999" currency="USD" assetClass="STK" position="1" conid="111" symbol="ABC" levelOfDetail="SymbolSummary"/>'] }),
  ]
  for (const statement of cases) {
    const f = fixture({ statement })
    await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, f.deps), undefined, statement.slice(0, 80))
    assert.equal(getCount(f.calls), 1, 'statement was fetched before failing')
  }
  await assert.rejects(fetchIbFlexSnapshot({ ...source, queryId: 0 }, secrets, undefined, fixture().deps), /Query ID/)
  await assert.rejects(fetchIbFlexSnapshot({ ...source, brokerAccountId: '' }, secrets, undefined, fixture().deps), /brokerAccountId/)
  await assert.rejects(fetchIbFlexSnapshot(source, { flexToken: '' }, undefined, fixture().deps), /Flex Token/)
  await assert.rejects(fetchIbFlexSnapshot(source, { flexToken: secrets.flexToken, apiKey: 'nope' }, undefined, fixture().deps), /flexToken/)
  await assert.rejects(fetchIbFlexSnapshot({ ...source, queryId: 'abc' }, secrets, undefined, fixture().deps), /Query ID/)
})

test('missing price warns, imports null, and coverage stays complete; missing cost imports null', async () => {
  const f = fixture({ statement: statementXml({ positions: [openPosition(111, { markPrice: '' })], cash: ['<CurrencySummary accountId="U999" currency="USD" endingCash="10"/>'] }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  const normalized = assertSnapshotContract(raw, { complete: true, warning: /^PRICE_UNAVAILABLE: IBKR:111/ })
  assert.equal(normalized.holdings.find(h => h.externalId === 'IBKR:111').manualPrice, null)
  assert.equal(normalized.holdings.find(h => h.externalId === 'IBKR:111').qty, 10)
  const noCost = fixture({ statement: statementXml({ positions: [openPosition(111, { costBasisPrice: '' })], cash: ['<CurrencySummary accountId="U999" currency="USD" endingCash="10"/>'] }) })
  const raw2 = await fetchIbFlexSnapshot(source, secrets, undefined, noCost.deps)
  assert.equal(assertSnapshotContract(raw2, { complete: true }).holdings.find(h => h.externalId === 'IBKR:111').avgCost, null)
})

// ---- accounts ----
test('listAccounts extracts and dedupes account ids from one query and reads the base currency when present', async () => {
  const two = statementXml({ accountId: 'U999', information: 'x' }).replace('<FlexStatements count="1">', '<FlexStatements count="2">')
    .replace('</FlexStatement>', '</FlexStatement><FlexStatement accountId="U888" fromDate="2026-01-01" toDate="2026-01-30" period="fixture" whenGenerated="x"><OpenPositions></OpenPositions><CashReport></CashReport><Trades></Trades><CashTransactions></CashTransactions><CorporateActions></CorporateActions></FlexStatement>')
  const f = fixture({ statement: two })
  const result = await listIbFlexAccounts(source, secrets, undefined, f.deps)
  assert.deepEqual(result.accounts.map(a => [a.id, a.currency]), [['U999', 'USD'], ['U888', null]])
  const none = fixture({ statement: '<?xml version="1.0"?><FlexQueryResponse format="3"><FlexStatements count="0"></FlexStatements></FlexQueryResponse>' })
  await assert.rejects(listIbFlexAccounts(source, secrets, undefined, none.deps), /没有返回任何账户|没有包含任何账户/)
})

// ---- history ----
test('history maps executions, cash transactions and corporate actions onto the normalized fields', async () => {
  const statement = statementXml({
    trades: [tradeRow('T1'), tradeRow('T2', { buySell: 'Sell', tradeType: 'Sell', proceeds: '124', tradeDate: '2026-01-06', tradeTime: '160000' })],
    cashTx: [
      cashTxRow('C1'),
      cashTxRow('C2', { type: 'Dividends', amount: '8.5', symbol: 'ABC111', dateTime: '2026-01-15, 08:00:00' }),
      cashTxRow('C3', { type: 'WHT', amount: '-1.7', symbol: 'ABC111', dateTime: '2026-01-15, 08:00:00' }),
      cashTxRow('C4', { type: 'Broker Interest', amount: '0.4', dateTime: '2026-01-18, 06:00:00' }),
      cashTxRow('C5', { type: 'Withdrawals', amount: '-2000', dateTime: '2026-01-19' }),
      cashTxRow('C6', { type: 'Mystery Bonus', amount: '3', dateTime: '2026-01-21' }),
    ],
    corp: [corpRow('K1')],
  })
  const f = fixture({ statement })
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, f.deps)
  assert.equal(out.errors.length, 0)
  const byId = Object.fromEntries(out.rows.map(r => [r.externalId, r]))
  assert.deepEqual(byId.T1, { date: '2026-01-05', time: '10:30:00', kind: 'buy', originalType: 'Buy', symbol: 'ABC111', name: 'Fixture Industries', market: 'IBKR', currency: 'USD', qty: 10, price: 12.5, grossAmount: 125, cashAmount: -125, fee: 1.5, externalId: 'T1', note: null })
  assert.deepEqual([byId.T2.kind, byId.T2.cashAmount, byId.T2.time, byId.T2.qty, byId.T2.price, byId.T2.grossAmount], ['sell', 124, '16:00:00', 10, 12.5, 125])
  assert.deepEqual(byId.C1, { date: '2026-01-02', time: '09:00:00', kind: 'deposit', originalType: 'Deposits', symbol: null, name: 'Fixture wire in', market: null, currency: 'USD', qty: null, price: null, grossAmount: null, cashAmount: 5000, fee: null, externalId: 'C1', note: 'Deposits: Fixture wire in' })
  assert.equal(byId.C2.kind, 'dividend'); assert.equal(byId.C2.market, 'IBKR')
  assert.equal(byId.C3.kind, 'tax'); assert.equal(byId.C3.cashAmount, -1.7)
  assert.equal(byId.C4.kind, 'interest')
  assert.equal(byId.C5.kind, 'withdrawal'); assert.equal(byId.C5.cashAmount, -2000)
  assert.equal(byId.C6.kind, 'other'); assert.ok(out.warnings.some(w => /FLEX_CASH_UNKNOWN_TYPE.*Mystery Bonus/.test(w.message || w)))
  const k1 = out.rows.find(r => r.originalType === 'Stock Split')
  assert.deepEqual([k1.kind, k1.qty, k1.cashAmount, k1.symbol], ['other', 10, null, 'ABC111'])
  assert.ok(out.warnings.some(w => /FLEX_CORP_ARCHIVE_ONLY/.test(w.message || w)))
  assert.equal(out.coverage.complete, false)
  assert.match(out.coverage.note, /2026-01-01/)
  assert.equal(out.coverage.observedFrom, '2026-01-02')
  assert.equal(out.coverage.observedTo, '2026-01-21')
})

test('history dedupes by report ids across overlapping windows and skips order summaries and cancelled trades', async () => {
  const statement = statementXml({ trades: [tradeRow('T1'), tradeRow('T1'), tradeRow('T9', { levelOfDetail: 'Orders', quantity: '10' }), tradeRow('T10', { code: 'Ca' })] })
  const f = fixture({ statement })
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-01-01', to: '2026-02-28' }, undefined, f.deps)
  assert.equal(out.rows.filter(r => r.externalId === 'T1').length, 1)
  assert.ok(out.warnings.some(w => /FLEX_TRADE_LOD_SKIPPED.*Orders/.test(w.message || w)))
  assert.ok(out.warnings.some(w => /FLEX_TRADE_CANCELLED_SKIPPED/.test(w.message || w)))
})

test('365-day cap: single request window is enforced, longer ranges split into legal windows', () => {
  assert.deepEqual(splitWindows('2025-01-01', '2025-12-31'), [{ from: '2025-01-01', to: '2025-12-31' }])
  assert.deepEqual(splitWindows('2025-01-01', '2026-01-31'), [{ from: '2025-01-01', to: '2025-12-31' }, { from: '2026-01-01', to: '2026-01-31' }])
  for (const window of splitWindows('2000-01-01', '2026-01-31')) {
    const days = Math.round((Date.parse(window.to + 'T00:00:00Z') - Date.parse(window.from + 'T00:00:00Z')) / 86400000) + 1
    assert.ok(days <= 365 && days >= 1, window)
  }
  assert.throws(() => splitWindows('2026-01-01', '2025-01-01'))
  const direct = fixture()
  const sendUrls = []
  return fetchIbFlexHistory(source, secrets, { from: '2025-01-01', to: '2026-01-02' }, undefined, direct.deps).then(out => {
    for (const call of direct.calls.filter(c => c.url.pathname.endsWith('/SendRequest'))) sendUrls.push([call.url.searchParams.get('fd'), call.url.searchParams.get('td')])
    assert.deepEqual(sendUrls, [['20250101', '20251231'], ['20260101', '20260102']])
    assert.equal(out.rows.length, 0)
  })
})

test('history request budget stops at the watermark and reports the uncovered range honestly', async () => {
  const f = fixture()
  const out = await fetchIbFlexHistory(source, secrets, { from: '2024-01-01', to: '2026-12-31' }, undefined, { ...f.deps, maxWindows: 2 })
  assert.equal(sendCount(f.calls), 2)
  assert.equal(getCount(f.calls), 2)
  assert.equal(out.coverage.complete, false)
  // 2024 是闰年：首个 365 天窗口是 2024-01-01..2024-12-30。
  assert.match(out.coverage.note, /预算（2 窗）已用尽/)
  assert.match(out.coverage.note, /已覆盖 2024-01-01 至 2025-12-30/)
  assert.match(out.coverage.note, /2025-12-31 至 2026-12-31 未读取/)
  await assert.rejects(fetchIbFlexHistory(source, secrets, { from: '2026-02-01', to: '2026-01-01' }, undefined, f.deps), /日期范围无效|不能晚于/)
  await assert.rejects(fetchIbFlexHistory(source, secrets, { from: '2026-02-31', to: '2026-03-01' }, undefined, f.deps), /日期范围无效/)
})

test('history fails when the selected account is not in the report or the config is invalid', async () => {
  const f = fixture({ statement: statementXml({ accountId: 'U888' }) })
  await assert.rejects(fetchIbFlexHistory(source, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, f.deps), /不包含所选账户/)
  await assert.rejects(fetchIbFlexHistory({ ...source, queryId: undefined }, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, f.deps), /Query ID/)
  await assert.rejects(fetchIbFlexHistory(source, secrets, { from: '2026-02-31', to: '2026-03-01' }, undefined, f.deps), /日期范围无效/)
})

// ---- rate limiter ----
test('rate limiter keeps >=1s spacing and <=10 requests per rolling minute per token', async () => {
  let now = 0
  const stamps = []
  const limiter = createFlexRateLimiter({ now: () => now, sleep: async ms => { now += ms } })
  for (let i = 0; i < 12; i++) stamps.push(await limiter.throttle('tok-1'))
  // 前 10 次按 1s 间隔排满（0..9000），第 11 次必须等窗口里最早的 0 出去（t=60000）。
  assert.equal(stamps[0], 0)
  assert.equal(stamps[1], 1000)
  assert.equal(stamps[9], 9000)
  assert.equal(stamps[10], 60000, 'the 11th call waits for the oldest window entry to age out')
  for (let i = 1; i < stamps.length; i++) assert.ok(stamps[i] - stamps[i - 1] >= 1000, `gap ${stamps[i] - stamps[i - 1]}`)
  for (let i = 0; i < stamps.length; i++) {
    const inMinute = stamps.filter(ts => ts > stamps[i] - 60000 && ts <= stamps[i]).length
    assert.ok(inMinute <= 10, `minute window at ${stamps[i]} holds ${inMinute}`)
  }
  const other = await limiter.throttle('tok-2')
  // tok-2 有独立窗口：不等待，落在 tok-1 最后一次请求之后的当前时钟（61000）。
  assert.equal(other, 61000)
})

// ---- timeout / abort ----
test('timeout and caller abort are enforced even if the injected requester ignores signals', async () => {
  const hanging = { request: () => new Promise(() => {}), pollIntervalMs: 0, rateLimiter: { throttle: async () => {} }, timeoutMs: 15 }
  await assert.rejects(listIbFlexAccounts(source, secrets, undefined, hanging), /超时/)
  const controller = new AbortController()
  const pending = listIbFlexAccounts(source, secrets, controller.signal, { ...hanging, timeoutMs: 5000 })
  controller.abort(new Error('secret abort reason'))
  await assert.rejects(pending, error => /已取消/.test(error.message) && !error.message.includes('secret'))
})
test('already cancelled calls never send requests or expose abort reasons', async () => {
  const controller = new AbortController()
  controller.abort(new Error('private abort reason'))
  const f = fixture()
  await assert.rejects(listIbFlexAccounts(source, secrets, controller.signal, f.deps), /已取消/)
  assert.equal(f.calls.length, 0)
})

// ---- oversized / non-XML responses ----
test('non-XML roots are rejected without truncation or leakage', async () => {
  const html = fixture({ getScript: ['<html><body>login page private token</body></html>'] })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, html.deps), error => /无法识别的 XML 根元素/.test(error.message) && !/private/.test(error.message))
})
test('real streaming response over 8MiB is rejected whole (no truncation) through the default requester', async t => {
  const http = await import('node:http')
  const server = http.createServer((req, res) => {
    if (req.url.includes('/SendRequest')) { res.end(successXml('778899')); return }
    res.setHeader('Content-Type', 'application/xml')
    res.write('<FlexQueryResponse format="3"><FlexStatements count="1"><FlexStatement accountId="U999" fromDate="2026-01-01" toDate="2026-01-30" period="x"><OpenPositions>')
    const chunk = '<OpenPosition accountId="U999" currency="USD" assetClass="STK" position="1" conid="1" symbol="ABC" description="' + 'x'.repeat(1024) + '" levelOfDetail="Positions"/>'
    for (let i = 0; i < 9000; i++) res.write(chunk) // > 8MiB
    res.end('</OpenPositions></FlexStatement></FlexStatements></FlexQueryResponse>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const deps = { flexBaseUrl: `http://127.0.0.1:${server.address().port}`, pollIntervalMs: 0, rateLimiter: { throttle: async () => {} }, timeoutMs: 20000 }
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, deps), /超过 8MiB/)
})
