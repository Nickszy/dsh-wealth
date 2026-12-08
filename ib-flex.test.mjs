import test from 'node:test'
import assert from 'node:assert/strict'
import { listIbFlexAccounts, fetchIbFlexSnapshot, fetchIbFlexHistory, parseFlexXml, splitWindows, createFlexRateLimiter } from './ib-flex.mjs'
import { assertSnapshotContract, assertNoCrossCurrencySum, assertWarningSeverity } from './snapshot-contract.mjs'
import { isAuthFailure } from './auth-errors.mjs'

// 夹具逐项对齐 2026-12-08 实测的真实 Flex 报文形状，而不是文档示意形状：
//   · 控制报文 FlexStatementResponse 的属性是单引号，IBKR 实际就是这么发的；
//   · 日期字段是压缩格式 YYYYMMDD，生成/成交时间是 YYYYMMDD;HHMMSS；
//   · 持仓用 assetCategory（STK/ETF/FUND）+ levelOfDetail="SUMMARY"；
//   · 现金章节是 CashReport > CashReportCurrency，首行 BASE_SUMMARY / BaseCurrency 是折算汇总；
//   · 成交行 levelOfDetail="EXECUTION"（单数、大写）；
//   · 报表里还有 PriorPeriodPosition / ConversionRate 这类不入账的章节，扫描器必须忽略。
// 账户号 U999/U888、代码 ABC/XYZ、金额都是明显虚构的示例值；不含任何真实账号、真实 token
// 或真实报表数据。
const source = { connector: 'ib', transport: 'flex', brokerAccountId: 'U999', queryId: 123456 }
const secrets = { flexToken: '1234567890-0000000000' }
const FROM = '20260101'
const TO = '20260130'

// undefined 表示「这条属性不写」；空字符串会如实写成 attr=""（真实报文里空字段就是这么发的）。
const attrs = extra => Object.entries(extra).filter(([, value]) => value !== undefined).map(([k, v]) => ` ${k}="${v}"`).join('')
const row = (tag, base, extra = {}) => `<${tag}${attrs({ ...base, ...extra })}/>`
const openPosition = (conid, extra) => row('OpenPosition', {
  accountId: 'U999', currency: 'USD', assetCategory: 'STK', position: '10', markPrice: '12.5', costBasisPrice: '9',
  conid, symbol: `ABC${conid}`, description: `Fixture Industries ${conid}`, levelOfDetail: 'SUMMARY', multiplier: '1', reportDate: TO,
}, extra)
const tradeRow = (id, extra) => row('Trade', {
  accountId: 'U999', currency: 'USD', assetCategory: 'STK', conid: '111', symbol: 'ABC111', description: 'Fixture Industries',
  tradeID: id, transactionID: `X${id}`, tradeDate: '20260105', quantity: '10', tradePrice: '12.5',
  proceeds: '-125', tradeType: 'Buy', buySell: 'BUY', ibCommission: '-1', taxes: '0.5',
  levelOfDetail: 'EXECUTION', code: 'O', reportDate: TO, dateTime: '20260130;100000',
}, extra)
const cashTxRow = (id, extra) => row('CashTransaction', {
  accountId: 'U999', currency: 'USD', amount: '5000', type: 'Deposits', dateTime: '20260102;090000',
  description: 'Fixture wire in', transactionID: id,
}, extra)
const corpRow = (id, extra) => row('CorporateAction', {
  accountId: 'U999', currency: 'USD', type: 'Stock Split', amount: '10', dateTime: '20260120;080000',
  description: '2-for-1 fixture split', transactionID: id, symbol: 'ABC111', conid: '111',
}, extra)
const cashCurrencyRow = (code, endingCash, levelOfDetail = 'Currency') => row('CashReportCurrency', {
  accountId: 'U999', currency: code, levelOfDetail, fromDate: FROM, toDate: TO, startingCash: '1000', endingCash,
})
// 现金章节第一行永远是折算汇总：currency="BASE_SUMMARY" levelOfDetail="BaseCurrency"。
const baseSummaryRow = (endingCash = '9999') => cashCurrencyRow('BASE_SUMMARY', endingCash, 'BaseCurrency')

function statementXml({
  positions = [openPosition(111), openPosition(222, { assetCategory: 'ETF', symbol: 'ETF222' })],
  cash = [baseSummaryRow(), cashCurrencyRow('USD', '1234.5'), cashCurrencyRow('EUR', '88')],
  trades = [], cashTx = [], corp = [], accountId = 'U999', toDate = TO, information = '',
} = {}) {
  const wrap = list => list.join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="fixture-query" type="AF">
<FlexStatements count="1">
<FlexStatement accountId="${accountId}" fromDate="${FROM}" toDate="${toDate}" period="LastBusinessDay" whenGenerated="20260131;100000">
${information ? `<AccountInformation accountId="${accountId}" model="Independent" currency="USD" accountType="Individual" accountCapabilities="Margin"/>` : ''}
<EquitySummaryInBase><EquitySummaryByReportDateInBase accountId="${accountId}" currency="USD" reportDate="${TO}" cash="1322.5" stock="125"/></EquitySummaryInBase>
<CashReport>${wrap(cash)}</CashReport>
<OpenPositions>${wrap(positions)}</OpenPositions>
<PriorPeriodPositions><PriorPeriodPosition accountId="${accountId}" currency="USD" assetCategory="STK" conid="111" symbol="ABC111" position="4" levelOfDetail="SUMMARY"/></PriorPeriodPositions>
<Trades>${wrap(trades)}</Trades>
<CorporateActions>${wrap(corp)}</CorporateActions>
<CashTransactions>${wrap(cashTx)}</CashTransactions>
<ConversionRates><ConversionRate reportDate="${TO}" fromCurrency="EUR" toCurrency="USD" rate="1.05"/></ConversionRates>
</FlexStatement>
</FlexStatements>
</FlexQueryResponse>`
}
// 控制报文的属性是单引号（IBKR 的真实写法），这里默认就用单引号。
const controlXml = (status, extra = '') => `<?xml version="1.0" encoding="UTF-8"?>
<FlexStatementResponse timestamp='08 December, 2026 09:28 AM EST'><Status>${status}</Status>${extra}</FlexStatementResponse>`
const failXml = (code, message) => controlXml('Fail', `<ErrorCode>${code}</ErrorCode><ErrorMessage>${message}</ErrorMessage>`)
const successXml = reference => controlXml('Success', `<ReferenceCode>${reference}</ReferenceCode><Url>https://fixture.invalid/AccountManagement/FlexWebService/GetStatement</Url>`)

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
  const doc = parseFlexXml(statementXml({ accountId: 'U999' }))
  assert.equal(doc.root, 'FlexQueryResponse')
  assert.deepEqual(doc.control, { status: null, referenceCode: null, url: null, errorCode: null, errorMessage: null })
  assert.equal(doc.statements.length, 1)
  assert.equal(doc.statements[0].attrs.accountId, 'U999')
  // 扫描器保留报文原样（压缩日期），归一化由快照层做，两层不互相冒充。
  assert.equal(doc.statements[0].attrs.toDate, '20260130')
  assert.equal(doc.statements[0].rows.OpenPosition.length, 2)
  // 真实现金章节标签是 CashReportCurrency；旧写法 CurrencySummary 收集到自己的桶里，不混用。
  assert.equal(doc.statements[0].rows.CashReportCurrency.length, 3)
  assert.equal(doc.statements[0].rows.CurrencySummary.length, 0)
  // 报表里不入账的章节不能被当成持仓行混进来。
  assert.equal(doc.statements[0].rows.PriorPeriodPosition, undefined)
  assert.equal(doc.statements[0].rows.ConversionRate, undefined)
  const control = parseFlexXml(failXml('1019', 'Statement generation in progress.'))
  assert.equal(control.root, 'FlexStatementResponse')
  assert.equal(control.control.status, 'fail')
  assert.equal(control.control.errorCode, '1019')
  assert.match(control.control.errorMessage, /generation/)
  const ok = parseFlexXml(successXml('778899'))
  assert.equal(ok.control.status, 'success')
  assert.equal(ok.control.referenceCode, '778899')
})

test('real control document uses single-quoted attributes and still parses (double quotes keep working)', async () => {
  // IBKR 实测原样：FlexStatementResponse 的属性是单引号，此前严格双引号正则会在第一步 SendRequest 就抛错。
  const raw = `<FlexStatementResponse timestamp='08 December, 2026 09:28 AM EST'>
<Status>Success</Status>
<ReferenceCode>9999000011</ReferenceCode>
<Url>https://gdcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement</Url>
</FlexStatementResponse>`
  const doc = parseFlexXml(raw)
  assert.equal(doc.root, 'FlexStatementResponse')
  assert.equal(doc.control.status, 'success')
  assert.equal(doc.control.referenceCode, '9999000011')
  // 真实报文的 URL 元素是 <Url>（首字母大写，官方文档写法），也要读得到。
  assert.match(doc.control.url, /GetStatement$/)
  // 文档示意的双引号写法照样能解析：两种引号都收，不是只放行其中一种。
  assert.equal(parseFlexXml(raw.replaceAll("'", '"')).control.referenceCode, '9999000011')
  // 单双引号混用、同一标签里各属性各自闭合，也是合法 XML。
  assert.equal(parseFlexXml(`<FlexStatementResponse timestamp='x' note="y"><Status>Success</Status><ReferenceCode>R1</ReferenceCode></FlexStatementResponse>`).control.referenceCode, 'R1')
  const f = fixture({ sendScript: [raw] })
  const snapshot = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  assert.equal(f.calls[1].url.searchParams.get('q'), '9999000011')
  assert.ok(snapshot.holdings.length)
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
    "<A t='x>x</A>", // unclosed single quote
    "<A t='x\">y</A>", // quotes must pair, not merely start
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
  // 报文里 toDate="20260130"（压缩格式）；快照的 quoteDate 必须是 ISO 日期。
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

// 验收用例：整份报文按 2026-12-08 实测的真实形状搭（单引号控制报文、压缩日期、
// assetCategory、levelOfDetail="SUMMARY"、CashReport>CashReportCurrency、BASE_SUMMARY 汇总行、
// 负现金、EXECUTION 成交、以及 PriorPeriodPosition/ConversionRate 等不入账章节）。
// 之前 5 条夹具用例全绿却对真报文 100% 跑不通，就是因为它测的是文档示意形状而不是这个形状。
test('acceptance: a report in the real Flex shape goes end to end (snapshot, accounts, history)', async () => {
  const realShaped = `<?xml version="1.0" encoding="UTF-8"?>
<FlexQueryResponse queryName="fixture-query" type="AF">
<FlexStatements count="1">
<FlexStatement accountId="U999" fromDate="20261207" toDate="20261207" period="LastBusinessDay" whenGenerated="20261208;092639">
<AccountInformation accountId="U999" acctAlias="" model="Independent" currency="USD" accountType="Individual" customerType="Individual" accountCapabilities="Margin" tradingPermissions="V17" lastTradedDate="20261208;092639" primaryEmail="fixture@example.invalid" />
<EquitySummaryInBase>
<EquitySummaryByReportDateInBase accountId="U999" currency="USD" reportDate="20261207" cash="1234.56" stock="1234.56" />
</EquitySummaryInBase>
<CashReport>
<CashReportCurrency accountId="U999" acctAlias="" model="Independent" currency="BASE_SUMMARY" levelOfDetail="BaseCurrency" fromDate="20261207" toDate="20261207" startingCash="1234.56" deposits="1234.56" endingCash="1234.56" />
<CashReportCurrency accountId="U999" acctAlias="" model="Independent" currency="HKD" levelOfDetail="Currency" fromDate="20261207" toDate="20261207" startingCash="1234.56" deposits="1234.56" endingCash="1234.56" />
<CashReportCurrency accountId="U999" acctAlias="" model="Independent" currency="SEK" levelOfDetail="Currency" fromDate="20261207" toDate="20261207" startingCash="-1234.56" deposits="1234.56" endingCash="-1234.56" />
<CashReportCurrency accountId="U999" acctAlias="" model="Independent" currency="SGD" levelOfDetail="Currency" fromDate="20261207" toDate="20261207" startingCash="1234.56" deposits="1234.56" endingCash="1234.56" />
<CashReportCurrency accountId="U999" acctAlias="" model="Independent" currency="USD" levelOfDetail="Currency" fromDate="20261207" toDate="20261207" startingCash="-1234.56" deposits="1234.56" endingCash="-1234.56" />
</CashReport>
<OpenPositions>
<OpenPosition accountId="U999" acctAlias="" model="Independent" currency="HKD" fxRateToBase="1234.56" assetCategory="STK" subCategory="V1353" symbol="AAA1354" description="Fixture Instrument 1355" conid="101356" securityID="101357" cusip="" isin="101360" listingExchange="V1362" multiplier="1" strike="" expiry="" putCall="" position="1234.56" markPrice="1234.56" costBasisPrice="1234.56" reportDate="20261207" levelOfDetail="SUMMARY" />
<OpenPosition accountId="U999" acctAlias="" model="Independent" currency="USD" fxRateToBase="1234.56" assetCategory="STK" subCategory="ADR" symbol="AAA1604" description="Fixture Instrument 1605" conid="101606" securityID="101607" cusip="101609" isin="101610" listingExchange="V1612" multiplier="1" strike="" expiry="" putCall="" position="1234.56" markPrice="1234.56" costBasisPrice="1234.56" reportDate="20261207" levelOfDetail="SUMMARY" />
</OpenPositions>
<ComplexPositions>
</ComplexPositions><FxPositions>
</FxPositions><Trades>
<Trade accountId="U999" acctAlias="" model="Independent" currency="USD" fxRateToBase="1234.56" assetCategory="STK" subCategory="ADR" symbol="AAA1654" description="Fixture Instrument 1655" conid="101656" securityID="101657" cusip="101659" isin="101660" listingExchange="V1662" multiplier="1" tradeID="101669" transactionID="101704" tradeDate="20261207" dateTime="20261208;092639" quantity="1234.56" tradePrice="1234.56" proceeds="-1234.56" taxes="1234.56" ibCommission="-1234.56" buySell="BUY" transactionType="ExchTrade" orderType="LMT" exchange="V1681" levelOfDetail="EXECUTION" code="" reportDate="20261207" />
</Trades>
<TransactionTaxes>
</TransactionTaxes><UnbookedTrades>
</UnbookedTrades><PriorPeriodPositions>
<PriorPeriodPosition accountId="U999" currency="USD" assetCategory="STK" conid="101356" symbol="AAA1354" position="1234.56" levelOfDetail="SUMMARY" reportDate="20261207" />
</PriorPeriodPositions>
<CorporateActions>
</CorporateActions><CashTransactions>
</CashTransactions><SLBOpenContracts>
</SLBOpenContracts><ConversionRates>
<ConversionRate reportDate="20261207" fromCurrency="SEK" toCurrency="USD" rate="1234.56" />
<ConversionRate reportDate="20261207" fromCurrency="HKD" toCurrency="USD" rate="1234.56" />
</ConversionRates>
</FlexStatement>
</FlexStatements>
</FlexQueryResponse>`
  // 控制报文按 IBKR 实测原样：属性单引号。
  const control = `<FlexStatementResponse timestamp='08 December, 2026 09:28 AM EST'>
<Status>Success</Status>
<ReferenceCode>9999000011</ReferenceCode>
<Url>https://gdcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement</Url>
</FlexStatementResponse>`
  const run = async fn => {
    let n = 0
    return fn(undefined, { pollIntervalMs: 0, maxPolls: 2, sleep: async () => {}, rateLimiter: { throttle: async () => {} }, request: async () => (n++ === 0 ? control : realShaped) })
  }
  const raw = await run((_s, deps) => fetchIbFlexSnapshot(source, secrets, undefined, deps))
  // 6 → 2 个持仓 + 2 个正现金币种（HKD/SGD）；SEK/USD 负现金逐条排除，BASE_SUMMARY 不生成现金行。
  assert.deepEqual(raw.holdings.map(h => [h.symbol, h.assetClass, h.currency]), [
    ['AAA1354', 'stock', 'HKD'], ['AAA1604', 'stock', 'USD'],
    ['CASH:HKD', 'cash', 'HKD'], ['CASH:SGD', 'cash', 'SGD'],
  ])
  assert.equal(raw.quoteDate, '2026-12-07')
  const negative = raw.warnings.find(w => w.code === 'FLEX_NEGATIVE_CASH_EXCLUDED')
  assert.equal(negative.severity, 'degraded')
  assert.match(negative.message, /SEK/)
  assert.match(negative.message, /USD/)
  assert.ok(!isAuthFailure(negative.message))
  // 全量跑一遍共享契约：真实形状也必须能过 schema 归一化。
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.equal(normalized.quoteDate, '2026-12-07')
  assertWarningSeverity(normalized, 'FLEX_NEGATIVE_CASH_EXCLUDED', 'degraded')
  assertWarningSeverity(normalized, 'FLEX_EOD_DATA', 'info')
  // 账户列表读 AccountInformation 的 reporting currency。
  const accounts = await run((_s, deps) => listIbFlexAccounts(source, secrets, undefined, deps))
  assert.deepEqual(accounts.accounts.map(a => [a.id, a.currency]), [['U999', 'USD']])
  // 历史回补：EXECUTION 成交必须收下（此前只认 Executions，真实报文整段被跳过）。
  const history = await run((_s, deps) => fetchIbFlexHistory(source, secrets, { from: '2026-12-07', to: '2026-12-07' }, undefined, deps))
  assert.equal(history.rows.length, 1)
  assert.deepEqual([history.rows[0].externalId, history.rows[0].date, history.rows[0].kind, history.rows[0].symbol], ['101669', '2026-12-07', 'buy', 'AAA1654'])
  assert.ok(!history.warnings.some(w => /FLEX_TRADE_LOD_SKIPPED/.test(w.message || w)))
})

test('compressed Flex dates are normalized; invalid calendar days and user-side YYYYMMDD inputs are still rejected', async () => {
  // 真实报文：fromDate/toDate 用 YYYYMMDD，whenGenerated 用 YYYYMMDD;HHMMSS。
  const f = fixture()
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  assert.equal(raw.quoteDate, '2026-01-30')
  for (const bad of ['20260231', '20261301', '2026-02-31', '2026-1-30', '202601-30', '']) {
    const g = fixture({ statement: statementXml({ toDate: bad }) })
    await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, g.deps), /期末日期/, bad)
  }
  // 交易侧的压缩日期同样归一化；文档示意的「YYYY-MM-DD, HH:MM:SS」写法继续兼容。
  const history = fixture({ statement: statementXml({ cashTx: [cashTxRow('C9', { dateTime: '2026-01-02, 09:00:00' })] }) })
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, history.deps)
  assert.deepEqual([out.rows[0].date, out.rows[0].time], ['2026-01-02', '09:00:00'])
  // 用户侧入参（历史区间 / 分窗）保持 YYYY-MM-DD 严格校验，不跟着报文放宽。
  await assert.rejects(fetchIbFlexHistory(source, secrets, { from: '20260101', to: '20260131' }, undefined, f.deps), /日期范围无效/)
  assert.throws(() => splitWindows('20260101', '20260131'), /YYYY-MM-DD/)
})

test('positions read the real assetCategory field (assetClass kept as a compatibility alias)', async () => {
  const f = fixture({ statement: statementXml({ positions: [openPosition(111), openPosition(222, { assetCategory: 'ETF' }), openPosition(333, { assetCategory: 'FUND' })] }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  assert.deepEqual(raw.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.symbol, h.assetClass]), [
    ['ABC111', 'stock'], ['ABC222', 'etf'], ['ABC333', 'fund'],
  ])
  const alias = fixture({ statement: statementXml({ positions: [openPosition(444, { assetCategory: undefined, assetClass: 'ETF' })] }) })
  const raw2 = await fetchIbFlexSnapshot(source, secrets, undefined, alias.deps)
  assert.equal(raw2.holdings.find(h => h.externalId === 'IBKR:444').assetClass, 'etf')
})

test('position Level of Detail: SUMMARY (the real value) and Positions are both per-contract; SymbolSummary is still refused', async () => {
  for (const lod of ['SUMMARY', 'Positions', 'summary']) {
    const f = fixture({ statement: statementXml({ positions: [openPosition(111, { levelOfDetail: lod })] }) })
    const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
    assert.equal(raw.holdings.find(h => h.externalId === 'IBKR:111').qty, 10, lod)
  }
  const bad = fixture({ statement: statementXml({ positions: [openPosition(111, { levelOfDetail: 'SymbolSummary' })] }) })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, bad.deps), error => /SymbolSummary/.test(error.message) && /只接受 SUMMARY/.test(error.message))
})

test('cash rows come from CashReportCurrency; the BASE_SUMMARY/BaseCurrency roll-up is skipped silently', async () => {
  const f = fixture({ statement: statementXml({ cash: [baseSummaryRow('9999'), cashCurrencyRow('USD', '10'), cashCurrencyRow('HKD', '20')] }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  assert.deepEqual(raw.holdings.filter(h => h.assetClass === 'cash').map(h => [h.symbol, h.qty]), [['CASH:USD', 10], ['CASH:HKD', 20]])
  assert.ok(!raw.holdings.some(h => /BASE_SUMMARY/.test(h.symbol)), 'the converted roll-up must never become a cash holding')
  assert.ok(!raw.warnings.some(w => /BASE_SUMMARY|汇总/.test(w.message || w)), 'skipping the roll-up is not a warning')
  // 防御性：levelOfDetail=BaseCurrency 的行即使币种写成 USD 也属于汇总，不算现金。
  const lodOnly = fixture({ statement: statementXml({ cash: [cashCurrencyRow('USD', '5', 'BaseCurrency'), cashCurrencyRow('EUR', '7')] }) })
  const raw2 = await fetchIbFlexSnapshot(source, secrets, undefined, lodOnly.deps)
  assert.deepEqual(raw2.holdings.filter(h => h.assetClass === 'cash').map(h => [h.currency, h.qty]), [['EUR', 7]])
  // 只有汇总行时没有真实现金：如实报空，而不是凭空造一条 CASH:BASE_SUMMARY。
  const only = fixture({ statement: statementXml({ positions: [], cash: [baseSummaryRow()] }) })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, only.deps), /没有返回任何持仓或现金/)
})

test('negative cash (margin financing) is dropped per currency with a degraded warning naming them, never an auth failure', async () => {
  const f = fixture({
    statement: statementXml({
      positions: [openPosition(111)],
      cash: [baseSummaryRow(), cashCurrencyRow('HKD', '500'), cashCurrencyRow('SEK', '-1234.56'), cashCurrencyRow('USD', '-99.5')],
    }),
  })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  // 正现金币种和全部持仓照常出快照；负现金币种逐条排除。
  assert.deepEqual(raw.holdings.filter(h => h.assetClass === 'cash').map(h => [h.symbol, h.qty]), [['CASH:HKD', 500]])
  assert.deepEqual(raw.holdings.filter(h => h.assetClass !== 'cash').map(h => h.externalId), ['IBKR:111'])
  const warning = raw.warnings.find(w => w.code === 'FLEX_NEGATIVE_CASH_EXCLUDED')
  assert.ok(warning, 'excluding negative cash must be reported')
  assert.equal(warning.severity, 'degraded')
  assert.match(warning.message, /SEK/)
  assert.match(warning.message, /USD/)
  assert.match(warning.message, /保证金|融资/)
  assert.match(warning.message, /现金总额不含这些币种/)
  assert.ok(!isAuthFailure(warning.message), '排除负现金的警告不得被当成凭据失效')
  const normalized = assertSnapshotContract(raw, { complete: true, warning: /保证金/ })
  assertWarningSeverity(normalized, 'FLEX_NEGATIVE_CASH_EXCLUDED', 'degraded')
  assert.equal(normalized.holdings.filter(h => h.assetClass === 'cash').length, 1)
})

test('negative-cash edge cases: a currency that is also positive is not called excluded, and an all-negative account explains itself', async () => {
  // 同一币种既有负行又有正行：正行已入库，警告就不能再说「该币种已排除」（否则文案与快照互相矛盾）。
  const mixed = fixture({ statement: statementXml({ positions: [openPosition(111)], cash: [cashCurrencyRow('USD', '-40'), cashCurrencyRow('USD', '100')] }) })
  const rawMixed = await fetchIbFlexSnapshot(source, secrets, undefined, mixed.deps)
  assert.deepEqual(rawMixed.holdings.filter(h => h.assetClass === 'cash').map(h => [h.symbol, h.qty]), [['CASH:USD', 100]])
  assert.equal(rawMixed.warnings.find(w => w.code === 'FLEX_NEGATIVE_CASH_EXCLUDED'), undefined, '该币种并未被排除，不得声称排除')

  // 只有一笔负现金、没有任何持仓：空结果文案要点出真实原因（按约定排除），不能只让用户去查 Query ID。
  const onlyNegative = fixture({ statement: statementXml({ positions: [], cash: [cashCurrencyRow('USD', '-5')] }) })
  await assert.rejects(
    fetchIbFlexSnapshot(source, secrets, undefined, onlyNegative.deps),
    error => /负现金 USD 已按约定排除/.test(error.message) && !isAuthFailure(error.message),
  )
})

test('field edge cases: empty-string attributes fall back and parse cleanly; -0 cash is normalized', async () => {
  // 真实报文里未填的字段会写成 attr=""。assetCategory="" 必须回落到兼容别名，而不是报「资产类别 不受支持」。
  const alias = fixture({ statement: statementXml({ positions: [openPosition(111, { assetCategory: '', assetClass: 'ETF' })] }) })
  const rawAlias = await fetchIbFlexSnapshot(source, secrets, undefined, alias.deps)
  assert.equal(rawAlias.holdings.find(h => h.externalId === 'IBKR:111').assetClass, 'etf')
  // levelOfDetail="" 按「未提供」处理（回落默认逐合约口径），不再抛错。
  const blankLod = fixture({ statement: statementXml({ positions: [openPosition(111, { levelOfDetail: '' })] }) })
  const rawLod = await fetchIbFlexSnapshot(source, secrets, undefined, blankLod.deps)
  assert.equal(rawLod.holdings.find(h => h.externalId === 'IBKR:111').qty, 10)
  // -0 现金不得以 qty=-0 入库（Object.is(-0, 0) 为 false，会让按值对账别扭）。
  const negZero = fixture({ statement: statementXml({ positions: [openPosition(111)], cash: [cashCurrencyRow('USD', '-0')] }) })
  const rawZero = await fetchIbFlexSnapshot(source, secrets, undefined, negZero.deps)
  const zeroRow = rawZero.holdings.find(h => h.assetClass === 'cash')
  assert.equal(zeroRow.qty, 0)
  assert.ok(!Object.is(zeroRow.qty, -0), 'qty must be +0, not -0')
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
  for (const [code, text] of [['1015', failXml('1015', 'Token is invalid.')], ['1012', failXml('1012', 'Token has expired.')], ['1011', failXml('1011', 'Service account is inactive.')]]) {
    const f = fixture({ sendScript: [text] })
    await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, f.deps), error => { assert.ok(isAuthFailure(error.message), `code ${code} must mark needsReauth`); assert.match(error.message, /重新粘贴 Flex Token/); return true })
    assert.equal(sendCount(f.calls), 1, `code ${code} must not retry`)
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

test('snapshot fail-closed: unsupported classes, shorts, aggregated LoD, duplicates and mismatched accounts reject whole snapshots', async () => {
  const cases = [
    statementXml({ positions: [openPosition(111, { assetCategory: 'OPT' })] }),
    statementXml({ positions: [openPosition(111, { assetCategory: '' })] }),
    statementXml({ positions: [openPosition(111, { position: '-5' })] }),
    statementXml({ positions: [openPosition(111, { multiplier: '100' })] }),
    statementXml({ positions: [openPosition(111).replace('markPrice="12.5"', 'markPrice=""').concat(openPosition(111))] }),
    statementXml({ cash: [cashCurrencyRow('USD', '1'), cashCurrencyRow('USD', '2')] }),
    statementXml({ accountId: 'U888' }),
    statementXml({ positions: [openPosition(111).replace('accountId="U999"', 'accountId="U888"')] }),
    statementXml({ cash: [cashCurrencyRow('usd', '1')] }),
    statementXml({ positions: [openPosition(111, { levelOfDetail: 'SymbolSummary' })] }),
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
  const f = fixture({ statement: statementXml({ positions: [openPosition(111, { markPrice: '' })], cash: [cashCurrencyRow('USD', '10')] }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  const normalized = assertSnapshotContract(raw, { complete: true, warning: /^PRICE_UNAVAILABLE: IBKR:111/ })
  assert.equal(normalized.holdings.find(h => h.externalId === 'IBKR:111').manualPrice, null)
  assert.equal(normalized.holdings.find(h => h.externalId === 'IBKR:111').qty, 10)
  const noCost = fixture({ statement: statementXml({ positions: [openPosition(111, { costBasisPrice: '' })], cash: [cashCurrencyRow('USD', '10')] }) })
  const raw2 = await fetchIbFlexSnapshot(source, secrets, undefined, noCost.deps)
  assert.equal(assertSnapshotContract(raw2, { complete: true }).holdings.find(h => h.externalId === 'IBKR:111').avgCost, null)
})

// ---- accounts ----
test('listAccounts extracts and dedupes account ids from one query and reads the base currency when present', async () => {
  const two = statementXml({ accountId: 'U999', information: 'x' }).replace('<FlexStatements count="1">', '<FlexStatements count="2">')
    .replace('</FlexStatement>', '</FlexStatement><FlexStatement accountId="U888" fromDate="20260101" toDate="20260130" period="LastBusinessDay" whenGenerated="20260131;100000"><AccountInformation accountId="U888" currency="" /><OpenPositions></OpenPositions><CashReport></CashReport><Trades></Trades><CashTransactions></CashTransactions><CorporateActions></CorporateActions></FlexStatement>')
  const f = fixture({ statement: two })
  const result = await listIbFlexAccounts(source, secrets, undefined, f.deps)
  assert.deepEqual(result.accounts.map(a => [a.id, a.currency]), [['U999', 'USD'], ['U888', null]])
  const none = fixture({ statement: '<?xml version="1.0"?><FlexQueryResponse format="3"><FlexStatements count="0"></FlexStatements></FlexQueryResponse>' })
  await assert.rejects(listIbFlexAccounts(source, secrets, undefined, none.deps), /没有返回任何账户|没有包含任何账户/)
})

// ---- history ----
test('history maps executions, cash transactions and corporate actions onto the normalized fields', async () => {
  const statement = statementXml({
    // 真实成交行的 LoD 是 EXECUTION（单数、大写）；buySell 是 BUY/SELL。
    // tradeTime 在真实 Trades 章节里没有（只有报表生成时间 dateTime），T1 就按真实形状缺省；
    // T2 带上 tradeTime 覆盖「有该字段时按 HHMMSS/HH:MM:SS 解析」。
    trades: [tradeRow('T1'), tradeRow('T2', { buySell: 'SELL', tradeType: 'Sell', proceeds: '124', tradeDate: '20260106', tradeTime: '160000' })],
    cashTx: [
      cashTxRow('C1'),
      cashTxRow('C2', { type: 'Dividends', amount: '8.5', symbol: 'ABC111', dateTime: '20260115;080000' }),
      cashTxRow('C3', { type: 'WHT', amount: '-1.7', symbol: 'ABC111', dateTime: '20260115;080000' }),
      cashTxRow('C4', { type: 'Broker Interest', amount: '0.4', dateTime: '20260118;060000' }),
      cashTxRow('C5', { type: 'Withdrawals', amount: '-2000', dateTime: '20260119' }),
      cashTxRow('C6', { type: 'Mystery Bonus', amount: '3', dateTime: '20260121' }),
    ],
    corp: [corpRow('K1')],
  })
  const f = fixture({ statement })
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, f.deps)
  assert.equal(out.errors.length, 0)
  const byId = Object.fromEntries(out.rows.map(r => [r.externalId, r]))
  // fee 来自 ibCommission + taxes（真实 Trades 章节没有 fees 属性）。
  assert.deepEqual(byId.T1, { date: '2026-01-05', time: null, kind: 'buy', originalType: 'Buy', symbol: 'ABC111', name: 'Fixture Industries', market: 'IBKR', currency: 'USD', qty: 10, price: 12.5, grossAmount: 125, cashAmount: -125, fee: 1.5, externalId: 'T1', note: null })
  assert.deepEqual([byId.T2.kind, byId.T2.cashAmount, byId.T2.time, byId.T2.qty, byId.T2.price, byId.T2.grossAmount], ['sell', 124, '16:00:00', 10, 12.5, 125])
  assert.deepEqual(byId.C1, { date: '2026-01-02', time: '09:00:00', kind: 'deposit', originalType: 'Deposits', symbol: null, name: 'Fixture wire in', market: null, currency: 'USD', qty: null, price: null, grossAmount: null, cashAmount: 5000, fee: null, externalId: 'C1', note: 'Deposits: Fixture wire in' })
  assert.equal(byId.C2.kind, 'dividend'); assert.equal(byId.C2.market, 'IBKR')
  assert.equal(byId.C3.kind, 'tax'); assert.equal(byId.C3.cashAmount, -1.7)
  assert.equal(byId.C4.kind, 'interest')
  assert.equal(byId.C5.kind, 'withdrawal'); assert.equal(byId.C5.cashAmount, -2000)
  assert.equal(byId.C6.kind, 'other'); assert.ok(out.warnings.some(w => /FLEX_CASH_UNKNOWN_TYPE.*Mystery Bonus/.test(w.message || w)))
  // EXECUTION 成交必须被当成逐笔收下（此前只认 Executions，真实报文整段被跳过）。
  assert.equal(out.rows.filter(r => r.kind === 'buy' || r.kind === 'sell').length, 2)
  assert.ok(!out.warnings.some(w => /FLEX_TRADE_LOD_SKIPPED/.test(w.message || w)))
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
    res.write('<FlexQueryResponse format="3"><FlexStatements count="1"><FlexStatement accountId="U999" fromDate="20260101" toDate="20260130" period="x"><OpenPositions>')
    const chunk = '<OpenPosition accountId="U999" currency="USD" assetCategory="STK" position="1" conid="1" symbol="ABC" description="' + 'x'.repeat(1024) + '" levelOfDetail="SUMMARY"/>'
    for (let i = 0; i < 9000; i++) res.write(chunk) // > 8MiB
    res.end('</OpenPositions></FlexStatement></FlexStatements></FlexQueryResponse>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const deps = { flexBaseUrl: `http://127.0.0.1:${server.address().port}`, pollIntervalMs: 0, rateLimiter: { throttle: async () => {} }, timeoutMs: 20000 }
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, deps), /超过 8MiB/)
})
