import test from 'node:test'
import assert from 'node:assert/strict'
import { listIbFlexAccounts, fetchIbFlexSnapshot, fetchIbFlexHistory, parseFlexXml, splitWindows, createFlexRateLimiter, marketFromListingExchange, marketFromCurrency, historyTimeoutMs } from './ib-flex.mjs'
import { assertSnapshotContract, assertNoCrossCurrencySum, assertWarningSeverity } from './snapshot-contract.mjs'
import { isAuthFailure } from './auth-errors.mjs'

// 夹具逐项对齐 2026-12-08 实测的真实 Flex 报文形状，而不是文档示意形状：
//   · 控制报文 FlexStatementResponse 的属性是单引号，IBKR 实际就是这么发的；
//   · 日期字段是压缩格式 YYYYMMDD，生成/成交时间是 YYYYMMDD;HHMMSS；
//   · 持仓用 assetCategory（STK/ETF/FUND）+ levelOfDetail="SUMMARY"（成本字段恒 0，不可采信），
//     并带 listingExchange（上市交易所）；
//   · 现金章节是 CashReport > CashReportCurrency，首行 BASE_SUMMARY / BaseCurrency 是折算汇总；
//   · 成交行 levelOfDetail="EXECUTION"（单数、大写），同样带 listingExchange；
//   · 报表里还有 PriorPeriodPosition / ConversionRate 这类不入账的章节，扫描器必须忽略。
// 账户号 U999/U888、代码 ABC/XYZ、交易所枚举以外的数值、金额都是明显虚构的示例值；
// 不含任何真实账号、真实持仓代码、真实 token 或真实报表数据。
const source = { connector: 'ib', transport: 'flex', brokerAccountId: 'U999', queryId: 123456 }
const secrets = { flexToken: '1234567890-0000000000' }
const FROM = '20260101'
const TO = '20260130'

// undefined 表示「这条属性不写」；空字符串会如实写成 attr=""（真实报文里空字段就是这么发的）。
const attrs = extra => Object.entries(extra).filter(([, value]) => value !== undefined).map(([k, v]) => ` ${k}="${v}"`).join('')
const row = (tag, base, extra = {}) => `<${tag}${attrs({ ...base, ...extra })}/>`
// 默认用 Positions（逐持仓明细）口径：只有这个口径的成本字段可信。SUMMARY 口径的成本恒为 0，
// 由 COST_UNAVAILABLE_SUMMARY_LOD 相关用例单独覆盖（显式传 levelOfDetail: 'SUMMARY'）。
const openPosition = (conid, extra) => row('OpenPosition', {
  accountId: 'U999', currency: 'USD', assetCategory: 'STK', position: '10', markPrice: '12.5', costBasisPrice: '9',
  conid, symbol: `ABC${conid}`, description: `Fixture Industries ${conid}`, levelOfDetail: 'Positions', multiplier: '1', reportDate: TO,
  listingExchange: 'NASDAQ',
}, extra)
const tradeRow = (id, extra) => row('Trade', {
  accountId: 'U999', currency: 'USD', assetCategory: 'STK', conid: '111', symbol: 'ABC111', description: 'Fixture Industries',
  tradeID: id, transactionID: `X${id}`, tradeDate: '20260105', quantity: '10', tradePrice: '12.5',
  proceeds: '-125', tradeType: 'Buy', buySell: 'BUY', ibCommission: '-1', taxes: '0.5',
  levelOfDetail: 'EXECUTION', code: 'O', reportDate: TO, dateTime: '20260130;100000', listingExchange: 'NASDAQ',
}, extra)
const cashTxRow = (id, extra) => row('CashTransaction', {
  accountId: 'U999', currency: 'USD', amount: '5000', type: 'Deposits', dateTime: '20260102;090000',
  description: 'Fixture wire in', transactionID: id,
}, extra)
const corpRow = (id, extra) => row('CorporateAction', {
  accountId: 'U999', currency: 'USD', type: 'Stock Split', amount: '10', dateTime: '20260120;080000',
  description: '2-for-1 fixture split', transactionID: id, symbol: 'ABC111', conid: '111',
}, extra)
const cashCurrencyRow = (code, endingCash, levelOfDetail = 'Currency', extra = {}) => row('CashReportCurrency', {
  accountId: 'U999', currency: code, levelOfDetail, fromDate: FROM, toDate: TO, startingCash: '1000', endingCash,
}, extra)
// 现金章节第一行永远是折算汇总：currency="BASE_SUMMARY" levelOfDetail="BaseCurrency"。
const baseSummaryRow = (endingCash = '9999') => cashCurrencyRow('BASE_SUMMARY', endingCash, 'BaseCurrency')

function statementXml({
  positions = [openPosition(111), openPosition(222, { assetCategory: 'ETF', symbol: 'ETF222' })],
  cash = [baseSummaryRow(), cashCurrencyRow('USD', '1234.5'), cashCurrencyRow('EUR', '88')],
  trades = [], cashTx = [], corp = [], accountId = 'U999', toDate = TO, information = '',
  fxRates = [], conversionRates = [{ fromCurrency: 'EUR', toCurrency: 'USD', rate: '1.05' }],
} = {}) {
  const wrap = list => list.join('')
  const conversions = conversionRates.map(r => row('ConversionRate', { reportDate: toDate, ...r })).join('')
  const fxSection = fxRates.length ? `<FxRates>${fxRates.map(r => row('FxRate', { accountId, reportDate: toDate, ...r })).join('')}</FxRates>` : ''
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
${fxSection}
<ConversionRates>${conversions}</ConversionRates>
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
  // 报表里不入账的章节不能被当成持仓行混进来；ConversionRate 只作为报表内汇率表收集。
  assert.equal(doc.statements[0].rows.PriorPeriodPosition, undefined)
  assert.equal(doc.statements[0].rows.ConversionRate.length, 1)
  assert.equal(doc.statements[0].rows.ConversionRate[0].fromCurrency, 'EUR')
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
  // 市场来自行上的 listingExchange（NASDAQ），不再写死 'IBKR'（会被归一成 OTHER）。
  assert.deepEqual(holdings.filter(h => h.assetClass !== 'cash').map(h => [h.symbol, h.market, h.assetClass, h.currency, h.qty, h.avgCost, h.manualPrice]), [
    ['ABC111', 'US', 'stock', 'USD', 10, 9, 12.5],
    ['ETF222', 'US', 'etf', 'USD', 10, 9, 12.5],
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
  // 6 → 2 个持仓 + 4 个现金币种：HKD/SGD 为正，SEK/USD 是融资负债、按真实负数入账；BASE_SUMMARY 不生成现金行。
  // 这份夹具的 listingExchange 是脱敏占位值（V1362 / V1612），不在交易所表里 → 按币种兜底判市场。
  assert.deepEqual(raw.holdings.map(h => [h.symbol, h.market, h.assetClass, h.currency, h.qty]), [
    ['AAA1354', 'HK', 'stock', 'HKD', 1234.56], ['AAA1604', 'US', 'stock', 'USD', 1234.56],
    ['CASH:HKD', 'CASH', 'cash', 'HKD', 1234.56], ['CASH:SEK', 'CASH', 'cash', 'SEK', -1234.56],
    ['CASH:SGD', 'CASH', 'cash', 'SGD', 1234.56], ['CASH:USD', 'CASH', 'cash', 'USD', -1234.56],
  ])
  assert.equal(raw.quoteDate, '2026-12-07')
  // 负数也是真实读到的期末余额：现金段保持 full，不是 partial。
  assert.deepEqual(raw.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  const negative = raw.warnings.filter(w => w.code === 'NEGATIVE_CASH_INCLUDED')
  assert.equal(negative.length, 1, 'one info warning for all negative currencies, not one per currency')
  assert.equal(negative[0].severity, 'info')
  assert.match(negative[0].message, /SEK/)
  assert.match(negative[0].message, /USD/)
  assert.match(negative[0].message, /净值/)
  assert.ok(!isAuthFailure(negative[0].message))
  assert.ok(!raw.warnings.some(w => w.code === 'FLEX_NEGATIVE_CASH_EXCLUDED'), 'negative cash is recorded as a liability, never excluded')
  // 全量跑一遍共享契约：真实形状也必须能过 schema 归一化。
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.equal(normalized.quoteDate, '2026-12-07')
  assertWarningSeverity(normalized, 'NEGATIVE_CASH_INCLUDED', 'info')
  assertWarningSeverity(normalized, 'FLEX_EOD_DATA', 'info')
  assertWarningSeverity(normalized, 'MARKET_INFERRED_FROM_CURRENCY', 'info')
  assert.deepEqual(normalized.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.symbol, h.market]), [['AAA1354', 'HK'], ['AAA1604', 'US']])
  // 负现金原样穿过 schema（归一化不翻正、不丢行）。
  assert.deepEqual(normalized.holdings.filter(h => h.assetClass === 'cash').map(h => [h.currency, h.qty]), [['HKD', 1234.56], ['SEK', -1234.56], ['SGD', 1234.56], ['USD', -1234.56]])
  // 这两条持仓是 SUMMARY 口径：报文里的 costBasisPrice 不管写什么都不能当成本采信。
  assertWarningSeverity(normalized, 'COST_UNAVAILABLE_SUMMARY_LOD', 'info')
  assert.equal(raw.warnings.filter(w => w.code === 'COST_UNAVAILABLE_SUMMARY_LOD').length, 1)
  assert.deepEqual(normalized.holdings.filter(h => h.assetClass !== 'cash').map(h => h.avgCost), [null, null])
  // 账户列表读 AccountInformation 的 reporting currency。
  const accounts = await run((_s, deps) => listIbFlexAccounts(source, secrets, undefined, deps))
  assert.deepEqual(accounts.accounts.map(a => [a.id, a.currency]), [['U999', 'USD']])
  // 历史回补：EXECUTION 成交必须收下（此前只认 Executions，真实报文整段被跳过）。
  const history = await run((_s, deps) => fetchIbFlexHistory(source, secrets, { from: '2026-12-07', to: '2026-12-07' }, undefined, deps))
  assert.equal(history.rows.length, 1)
  assert.deepEqual([history.rows[0].externalId, history.rows[0].date, history.rows[0].kind, history.rows[0].symbol, history.rows[0].market], ['101669', '2026-12-07', 'buy', 'AAA1654', 'US'])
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

// ---- 市场判定：listingExchange 优先，币种只做兜底 ----
// 此前持仓/成交一律写 market:'IBKR'，canonicalMarket 归一成 OTHER：港股代码不补五位、公开目录
// 按 OTHER 查不到，港股持仓整批落「待确认」。真实报文行上本来就带 listingExchange。
test('market tables: listing exchange codes map case-insensitively to canonical markets and nothing is guessed', () => {
  assert.equal(marketFromListingExchange('SEHK'), 'HK')
  assert.equal(marketFromListingExchange(' sehk '), 'HK')
  assert.equal(marketFromListingExchange('SGX'), 'SG')
  for (const exchange of ['NYSE', 'NASDAQ', 'ARCA', 'AMEX', 'BATS', 'IEX', 'OTC', 'PINK']) assert.equal(marketFromListingExchange(exchange), 'US', exchange)
  // 沪股通 / 深股通北向的 A 股（IB 枚举 SEHKNTL / SEHKSZSE，币种 CNH）是 CN，不是 HK。
  for (const exchange of ['SSE', 'SZSE', 'SEHKNTL', 'SEHKSZSE']) assert.equal(marketFromListingExchange(exchange), 'CN', exchange)
  // 不认识的交易所、路由交易所列表（allExchanges 是 "SMART,NYSE,…"）、空值一律 null，不猜。
  for (const exchange of ['LSE', 'XETRA', 'TSEJ', 'TSX', 'SMART', 'SMART,NYSE,ARCA', 'NASDAQ,ARCA', 'constructor', '__proto__', '', '   ', null, undefined]) {
    assert.equal(marketFromListingExchange(exchange), null, String(exchange))
  }
  assert.deepEqual(['HKD', 'USD', 'SGD', 'CNH', 'CNY'].map(marketFromCurrency), ['HK', 'US', 'SG', 'CN', 'CN'])
  assert.equal(marketFromCurrency(' usd'), 'US')
  for (const code of ['GBP', 'EUR', 'JPY', 'CHF', 'BASE', 'US', '', null, undefined, 840]) assert.equal(marketFromCurrency(code), null, String(code))
})

test('positions take the market from listingExchange: SEHK keeps the raw HK symbol (zero padding is the catalog layer\'s job), the exchange beats the currency', async () => {
  const f = fixture({ statement: statementXml({ positions: [
    openPosition(101, { listingExchange: 'SEHK', symbol: '678', currency: 'HKD', description: 'Fixture HK Ltd' }),
    openPosition(102, { listingExchange: 'SEHK', symbol: '12345', currency: 'HKD', assetCategory: 'ETF' }),
    openPosition(103, { listingExchange: 'SEHK', symbol: '900', currency: 'CNH' }), // 港交所上市的人民币柜台：上市地说了算，不是 CN
    openPosition(104, { listingExchange: 'NYSE', symbol: 'BRK.B', currency: 'USD' }),
    openPosition(105, { listingExchange: 'OTC', symbol: 'ABC105', currency: 'USD' }),
    openPosition(106, { listingExchange: 'SEHKNTL', symbol: '600000', currency: 'CNH' }), // 沪股通的 A 股
    openPosition(107, { listingExchange: 'sgx', symbol: 'D05', currency: 'SGD' }),
  ] }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  const stocks = raw.holdings.filter(h => h.assetClass !== 'cash')
  assert.deepEqual(stocks.map(h => [h.symbol, h.market, h.assetClass, h.currency]), [
    ['678', 'HK', 'stock', 'HKD'], ['12345', 'HK', 'etf', 'HKD'], ['900', 'HK', 'stock', 'CNH'],
    ['BRK.B', 'US', 'stock', 'USD'], ['ABC105', 'US', 'stock', 'USD'], ['600000', 'CN', 'stock', 'CNH'], ['D05', 'SG', 'stock', 'SGD'],
  ])
  // 交易所能认就不推断，也就没有 MARKET_INFERRED_FROM_CURRENCY 提示。
  assert.ok(!raw.warnings.some(w => w.code === 'MARKET_INFERRED_FROM_CURRENCY'))
  // 来源身份仍靠 externalId；快照里 symbol 保持券商原样，补五位是目录层 normalizeSymbol 的事。
  assert.deepEqual(stocks.map(h => h.externalId), ['IBKR:101', 'IBKR:102', 'IBKR:103', 'IBKR:104', 'IBKR:105', 'IBKR:106', 'IBKR:107'])
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.deepEqual(normalized.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.symbol, h.market, h.sourceSymbol || '']), [
    ['00678', 'HK', '678'], ['12345', 'HK', ''], ['00900', 'HK', '900'], ['BRK.B', 'US', ''], ['ABC105', 'US', ''],
    ['600000', 'CN', ''], ['D05', 'SG', ''],
  ])
})

test('a missing or unrecognised listingExchange falls back to the currency with an info warning that names the symbol, the currency and the inferred market', async () => {
  // 真实报文里空字段就是 attr=""；Portal 没勾 Listing Exchange 列时整列缺失。两种都按币种兜底。
  for (const listingExchange of [undefined, '']) {
    const f = fixture({ statement: statementXml({ positions: [openPosition(201, { listingExchange, symbol: '5', currency: 'HKD' })] }) })
    const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
    assert.deepEqual(raw.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.symbol, h.market]), [['5', 'HK']])
    const inferred = raw.warnings.filter(w => w.code === 'MARKET_INFERRED_FROM_CURRENCY')
    assert.equal(inferred.length, 1, `listingExchange=${JSON.stringify(listingExchange)}`)
    assert.equal(inferred[0].severity, 'info')
    assert.equal(inferred[0].message, 'MARKET_INFERRED_FROM_CURRENCY:5; listingExchange 缺失，按币种 HKD 判为 HK')
    const normalized = assertSnapshotContract(raw, { complete: true })
    assertWarningSeverity(normalized, 'MARKET_INFERRED_FROM_CURRENCY', 'info')
    // 快照仍然完整，且没有任何 degraded 警告：同步状态保持 ok，不会被打成「部分成功」。
    assert.equal(normalized.complete, true)
    assert.ok(normalized.warningDetails.every(w => w.severity === 'info'), JSON.stringify(normalized.warningDetails))
    // 补零照样交给目录层。
    assert.deepEqual([normalized.holdings.find(h => h.externalId === 'IBKR:201').symbol, normalized.holdings.find(h => h.externalId === 'IBKR:201').market], ['00005', 'HK'])
  }
  // 逐币种各推一条：USD→US、SGD→SG、CNH→CN，不认识的币种（下面一条用例）不推。
  const multi = fixture({ statement: statementXml({ positions: [
    openPosition(202, { listingExchange: 'V1612', symbol: 'ABC202', currency: 'USD' }),
    openPosition(203, { listingExchange: undefined, symbol: 'D05', currency: 'SGD' }),
    openPosition(204, { listingExchange: 'XSHG', symbol: '600000', currency: 'CNH' }),
  ] }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, multi.deps)
  assert.deepEqual(raw.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.market, h.currency]), [['US', 'USD'], ['SG', 'SGD'], ['CN', 'CNH']])
  // 有交易所但不在表里（脱敏夹具的 V1612、没收录的别名 XSHG）：同样按币种兜底，提示里点名是哪个交易所没认出来。
  assert.deepEqual(raw.warnings.filter(w => w.code === 'MARKET_INFERRED_FROM_CURRENCY').map(w => w.message), [
    'MARKET_INFERRED_FROM_CURRENCY:ABC202; listingExchange V1612 未识别，按币种 USD 判为 US',
    'MARKET_INFERRED_FROM_CURRENCY:D05; listingExchange 缺失，按币种 SGD 判为 SG',
    'MARKET_INFERRED_FROM_CURRENCY:600000; listingExchange XSHG 未识别，按币种 CNH 判为 CN',
  ])
})

test('a position whose market cannot be decided from the exchange or the currency rejects the whole snapshot, naming both', async () => {
  for (const [extra, pattern] of [
    [{ listingExchange: 'LSE', currency: 'GBP' }, /IB Flex 持仓 ABC301 无法判定市场（listingExchange=LSE, currency=GBP）/],
    // 缺交易所 + 不支持的币种：文案同时点名「缺失」与币种。
    [{ listingExchange: undefined, currency: 'CHF' }, /IB Flex 持仓 ABC301 无法判定市场（listingExchange=缺失, currency=CHF）/],
    [{ listingExchange: '', currency: 'JPY' }, /IB Flex 持仓 ABC301 无法判定市场（listingExchange=缺失, currency=JPY）/],
  ]) {
    const f = fixture({ statement: statementXml({ positions: [openPosition(111), openPosition(301, extra)] }) })
    await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, f.deps), error => pattern.test(error.message) && !isAuthFailure(error.message), JSON.stringify(extra))
    assert.equal(getCount(f.calls), 1, 'the statement was fetched before failing')
  }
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

// SUMMARY 口径的成本字段（costBasisPrice / costBasisMoney / openPrice / fifoPnlUnrealized）带标签但恒为 0
// （实机报文核实）。此前 0 被当真实成本入库 → 成本基数 0、盈亏等于全部市值、涨跌幅空。
test('SUMMARY level of detail never trusts the always-zero cost fields: avgCost is null and the whole snapshot carries exactly one info warning', async () => {
  const summaryPosition = (conid, extra) => openPosition(conid, {
    levelOfDetail: 'SUMMARY', costBasisPrice: '0', costBasisMoney: '0', openPrice: '0', fifoPnlUnrealized: '0', ...extra,
  })
  const f = fixture({ statement: statementXml({ positions: [summaryPosition(111), summaryPosition(222, { assetCategory: 'ETF', symbol: 'ETF222' }), summaryPosition(333)] }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  // 三条持仓的成本一律未知，不采信报文里的 0；市值与数量照常。
  assert.deepEqual(raw.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.symbol, h.qty, h.avgCost, h.manualPrice]), [
    ['ABC111', 10, null, 12.5], ['ETF222', 10, null, 12.5], ['ABC333', 10, null, 12.5],
  ])
  // 整份快照只推一条，不是每条持仓一条。
  const costWarnings = raw.warnings.filter(w => w.code === 'COST_UNAVAILABLE_SUMMARY_LOD')
  assert.equal(costWarnings.length, 1, JSON.stringify(raw.warnings))
  assert.equal(costWarnings[0].severity, 'info')
  assert.equal(costWarnings[0].message, 'Flex 查询的 Open Positions 级别是 Summary，成本字段恒为 0，已按成本未知处理；在 IBKR Portal 把该章节 Level of Detail 改为 Positions 后重新同步即可补齐成本')
  // info 而非 degraded：持仓与市值完整，只缺成本，来源不会被标成「部分成功」。
  const normalized = assertSnapshotContract(raw, { complete: true })
  assertWarningSeverity(normalized, 'COST_UNAVAILABLE_SUMMARY_LOD', 'info')
  assert.equal(normalized.complete, true)
  assert.ok(normalized.warningDetails.every(w => w.severity === 'info'), JSON.stringify(normalized.warningDetails))
  assert.equal(normalized.holdings.filter(h => h.assetClass !== 'cash' && h.avgCost === null).length, 3)
  // 大小写不敏感：小写 summary 同样是不可信口径。
  for (const lod of ['summary', 'Summary']) {
    const g = fixture({ statement: statementXml({ positions: [openPosition(111, { levelOfDetail: lod, costBasisPrice: '0' })] }) })
    const out = await fetchIbFlexSnapshot(source, secrets, undefined, g.deps)
    assert.equal(out.holdings.find(h => h.externalId === 'IBKR:111').avgCost, null, lod)
    assert.equal(out.warnings.filter(w => w.code === 'COST_UNAVAILABLE_SUMMARY_LOD').length, 1, lod)
  }
})

test('Positions level of detail keeps the reported cost, including a genuine zero; an empty cost field is still null', async () => {
  // 逐持仓明细口径的成本是可信的：0 就是真实的零成本，不能一并抹成 null。
  const zero = fixture({ statement: statementXml({ positions: [openPosition(111, { levelOfDetail: 'Positions', costBasisPrice: '0' })] }) })
  const rawZero = await fetchIbFlexSnapshot(source, secrets, undefined, zero.deps)
  assert.equal(rawZero.holdings.find(h => h.externalId === 'IBKR:111').avgCost, 0)
  assert.ok(!rawZero.warnings.some(w => w.code === 'COST_UNAVAILABLE_SUMMARY_LOD'), 'Positions LoD must not raise the SUMMARY cost notice')
  const priced = fixture({ statement: statementXml({ positions: [openPosition(111, { levelOfDetail: 'Positions', costBasisPrice: '12.5' })] }) })
  assert.equal((await fetchIbFlexSnapshot(source, secrets, undefined, priced.deps)).holdings.find(h => h.externalId === 'IBKR:111').avgCost, 12.5)
  // 空串仍是「没给」→ null，与 SUMMARY 的处理结果一致但成因不同，也不推 SUMMARY 提示。
  const empty = fixture({ statement: statementXml({ positions: [openPosition(111, { levelOfDetail: 'Positions', costBasisPrice: '' })] }) })
  const rawEmpty = await fetchIbFlexSnapshot(source, secrets, undefined, empty.deps)
  assert.equal(rawEmpty.holdings.find(h => h.externalId === 'IBKR:111').avgCost, null)
  assert.ok(!rawEmpty.warnings.some(w => w.code === 'COST_UNAVAILABLE_SUMMARY_LOD'))
  // 口径混排时（Positions 行带真实成本、SUMMARY 行恒 0）只影响 SUMMARY 行，提示仍只有一条。
  const mixed = fixture({ statement: statementXml({ positions: [
    openPosition(111, { levelOfDetail: 'Positions', costBasisPrice: '9' }),
    openPosition(222, { levelOfDetail: 'SUMMARY', costBasisPrice: '0' }),
  ] }) })
  const rawMixed = await fetchIbFlexSnapshot(source, secrets, undefined, mixed.deps)
  assert.deepEqual(rawMixed.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.externalId, h.avgCost]), [['IBKR:111', 9], ['IBKR:222', null]])
  assert.equal(rawMixed.warnings.filter(w => w.code === 'COST_UNAVAILABLE_SUMMARY_LOD').length, 1)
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

// 负现金（保证金账户的融资负债）按真实负数入账：现金合计就是净值（含融资负债），
// 总资产相应下降是预期口径。数量为负对所有类别都成立（股票空头见下一条用例），不按类别开后门。
test('negative cash (margin financing) is recorded as a real negative balance with one info warning naming the currencies', async () => {
  const f = fixture({
    statement: statementXml({
      positions: [openPosition(111)],
      cash: [baseSummaryRow(), cashCurrencyRow('HKD', '500'), cashCurrencyRow('SEK', '-1234.56'), cashCurrencyRow('USD', '-99.5')],
    }),
  })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  // 全部币种都在，负的两个按负数入账（-0 除外，另有专门用例）。
  assert.deepEqual(raw.holdings.filter(h => h.assetClass === 'cash').map(h => [h.symbol, h.qty]), [
    ['CASH:HKD', 500], ['CASH:SEK', -1234.56], ['CASH:USD', -99.5],
  ])
  assert.deepEqual(raw.holdings.filter(h => h.assetClass !== 'cash').map(h => h.externalId), ['IBKR:111'])
  // 恰好一条 info 警告（不是每币种一条、也不是 degraded）：数据齐全，只是口径提示。
  const warnings = raw.warnings.filter(w => w.code === 'NEGATIVE_CASH_INCLUDED')
  assert.equal(warnings.length, 1, JSON.stringify(raw.warnings))
  assert.equal(warnings[0].severity, 'info')
  assert.equal(warnings[0].message, '现金余额为负的币种已按负债计入（SEK、USD）：现金合计为净值（含融资负债），总资产相应下降')
  assert.ok(!isAuthFailure(warnings[0].message), '负现金的口径提示不得被当成凭据失效')
  assert.deepEqual(raw.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  // 归一化后必须是真实负数：不能被 schema 翻正、也不能丢行。
  const normalized = assertSnapshotContract(raw, { complete: true, warning: /净值/ })
  assertWarningSeverity(normalized, 'NEGATIVE_CASH_INCLUDED', 'info')
  assert.equal(normalized.holdings.filter(h => h.assetClass === 'cash').length, 3)
  assert.deepEqual(normalized.holdings.filter(h => h.assetClass === 'cash' && h.qty < 0).map(h => [h.currency, h.qty]), [['SEK', -1234.56], ['USD', -99.5]])
  // 正负混排的完整账户（6 股 + 4 现金，两条为负）：10 条全在、恰好一条警告、现金段 full。
  const full = fixture({
    statement: statementXml({
      positions: [111, 222, 333, 444, 555, 666].map(conid => openPosition(conid)),
      cash: [baseSummaryRow(), cashCurrencyRow('HKD', '1234.56'), cashCurrencyRow('SEK', '-1234.56'), cashCurrencyRow('SGD', '1234.56'), cashCurrencyRow('USD', '-1234.56')],
    }),
  })
  const rawFull = await fetchIbFlexSnapshot(source, secrets, undefined, full.deps)
  assert.equal(rawFull.holdings.length, 10)
  assert.equal(rawFull.holdings.filter(h => h.assetClass !== 'cash').length, 6)
  assert.deepEqual(rawFull.holdings.filter(h => h.assetClass === 'cash').map(h => [h.currency, h.qty]), [
    ['HKD', 1234.56], ['SEK', -1234.56], ['SGD', 1234.56], ['USD', -1234.56],
  ])
  assert.equal(rawFull.warnings.filter(w => w.code === 'NEGATIVE_CASH_INCLUDED').length, 1)
  assert.equal(rawFull.coverage.cash, 'full')
  // 排除整套已删除：任何警告里都不再出现「已排除」的负现金码。
  assert.ok(!rawFull.warnings.some(w => w.code === 'FLEX_NEGATIVE_CASH_EXCLUDED'))
  assert.equal(assertSnapshotContract(rawFull, { complete: true }).holdings.length, 10)
})

test('negative-cash edge cases: an all-negative account still produces a snapshot, and a currency with two rows is still refused', async () => {
  // 只有一笔负现金、没有任何持仓：现在也是一份完整快照（负余额按负债入账），不是「空结果」。
  const onlyNegative = fixture({ statement: statementXml({ positions: [], cash: [baseSummaryRow(), cashCurrencyRow('USD', '-5')] }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, onlyNegative.deps)
  assert.deepEqual(raw.holdings.map(h => [h.symbol, h.qty]), [['CASH:USD', -5]])
  assert.equal(raw.warnings.filter(w => w.code === 'NEGATIVE_CASH_INCLUDED').length, 1)
  assertWarningSeverity(assertSnapshotContract(raw, { complete: true }), 'NEGATIVE_CASH_INCLUDED', 'info')
  // 同一币种两行（-40 与 100）仍是重复币种行：明细口径的现金章节每个币种只有一行，
  // 出现两行多半是报表口径不对，不能相加，也不猜哪一行对——整份拒绝（与正现金同一规则）。
  const mixed = fixture({ statement: statementXml({ positions: [openPosition(111)], cash: [baseSummaryRow(), cashCurrencyRow('USD', '-40'), cashCurrencyRow('EUR', '-5'), cashCurrencyRow('USD', '100')] }) })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, mixed.deps), /重复币种行/)
})

test('standard sourceTotals: base-currency net liquidation, gross holdings value and per-currency margin debt', async () => {
  // 多币种（HKD 持仓 + USD/SEK 负现金）下总额必须先按 fxRateToBase 折到基础货币（USD）：
  // 毛市值 = 100 × 400 HKD × 0.14 = 5600 USD；净值 = 毛市值 + BASE_SUMMARY 折算现金 4400。
  const f = fixture({
    statement: statementXml({
      information: 'yes',
      positions: [openPosition(111, { currency: 'HKD', position: '100', markPrice: '400', costBasisPrice: '350', fxRateToBase: '0.14', listingExchange: 'SEHK', symbol: '00700' })],
      cash: [baseSummaryRow('4400'), cashCurrencyRow('HKD', '500'), cashCurrencyRow('SEK', '-1234.56'), cashCurrencyRow('USD', '-99.5')],
    }),
  })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  const snapshot = assertSnapshotContract(raw, { complete: true })
  assert.equal(snapshot.sourceTotals.grossValue, 5600)
  assert.equal(snapshot.sourceTotals.netLiquidation, 10000)
  assert.equal(snapshot.sourceTotals.currency, 'USD')
  assert.deepEqual(snapshot.sourceTotals.marginDebtByCurrency, { SEK: -1234.56, USD: -99.5 })
  assert.equal(snapshot.sourceTotals.cash, undefined, '多币种现金不裸加成一个 cash 合计')
  // 恒等式锚点：毛市值 + 折算总现金 = 净清算值（折算总现金即 BASE_SUMMARY 的 4400）。
  assert.equal(snapshot.sourceTotals.netLiquidation - snapshot.sourceTotals.grossValue, 4400)
  // 逐币种负额与现金行原额一致（下游按币种对账不用再从报文里猜）。
  for (const [ccy, amount] of Object.entries(snapshot.sourceTotals.marginDebtByCurrency)) {
    assert.equal(snapshot.holdings.find(h => h.assetClass === 'cash' && h.currency === ccy).qty, amount, ccy)
  }
})

test('inline fxRateToBase is persisted on position and cash rows with its base currency', async () => {
  // 行内汇率落盘：持仓行与现金行的 fxRateToBase 原样进快照，并带上计价的报表基础币种（USD），
  // 供账本侧 summarize 按「行内 > 手工表」折算（链式经手工 USD 汇率）。缺行内汇率的行不写该字段。
  const f = fixture({
    statement: statementXml({
      information: 'yes',
      positions: [openPosition(111, { currency: 'HKD', position: '100', markPrice: '400', costBasisPrice: '350', fxRateToBase: '0.14', listingExchange: 'SEHK', symbol: '00700' }), openPosition(222)],
      cash: [baseSummaryRow('4400'), cashCurrencyRow('SEK', '-18465.82', 'Currency', { fxRateToBase: '0.097' }), cashCurrencyRow('USD', '100')],
    }),
  })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  const sekCash = raw.holdings.find(h => h.assetClass === 'cash' && h.currency === 'SEK')
  assert.equal(sekCash.fxRateToBase, 0.097)
  assert.equal(sekCash.fxRateToBaseCurrency, 'USD', '报表基础币种（AccountInformation）随行落盘')
  const hkd = raw.holdings.find(h => h.symbol === '00700')
  assert.equal(hkd.fxRateToBase, 0.14)
  assert.equal(hkd.fxRateToBaseCurrency, 'USD')
  const usdCash = raw.holdings.find(h => h.assetClass === 'cash' && h.currency === 'USD')
  assert.equal(usdCash.fxRateToBase, undefined, '行里没给 fxRateToBase 就不写，不猜')
  // 归一化后字段保留（schema allowlist 放行），同步落盘才不丢。
  const snapshot = assertSnapshotContract(raw, { complete: true })
  assert.equal(snapshot.holdings.find(h => h.assetClass === 'cash' && h.currency === 'SEK').fxRateToBase, 0.097)
  assert.equal(snapshot.holdings.find(h => h.symbol === '00700').fxRateToBaseCurrency, 'USD')
  // 报表基础币种拿不到（没有 AccountInformation、来源配置也没填币种）时不落盘行内汇率：
  // 账本侧分不清它折到哪个币种，采信会把 SEK→USD 的 0.097 当成 SEK→本位币。
  const noBase = fixture({ statement: statementXml({ positions: [openPosition(111, { currency: 'HKD', fxRateToBase: '0.14', listingExchange: 'SEHK', symbol: '00700' })], cash: [baseSummaryRow(), cashCurrencyRow('SEK', '-100', 'Currency', { fxRateToBase: '0.097' })] }) })
  const rawNoBase = await fetchIbFlexSnapshot(source, secrets, undefined, noBase.deps)
  assert.equal(rawNoBase.holdings.find(h => h.currency === 'SEK').fxRateToBase, undefined)
  assert.equal(rawNoBase.holdings.find(h => h.symbol === '00700').fxRateToBase, undefined)
  assert.equal(rawNoBase.sourceTotals?.currency, undefined)
})

test('cash rows without inline fx are filled from the same report FxRates/ConversionRates, direction and date checked', async () => {
  // 真实现金行（CashReportCurrency）常常不带 fxRateToBase；同一份报表的 FxRates /
  // ConversionRates 已经给了折算率，扫描器以前直接丢弃，导致 SEK 这类只有现金、没有持仓的
  // 币种永远拿不到汇率。这里按「原币种 → 报表基础币种」补齐，并保留行内汇率优先。
  const f = fixture({
    statement: statementXml({
      information: 'yes',
      positions: [openPosition(111, { currency: 'HKD', fxRateToBase: '0.14', listingExchange: 'SEHK', symbol: '00700' })],
      cash: [baseSummaryRow('4400'), cashCurrencyRow('HKD', '500'), cashCurrencyRow('SGD', '200'), cashCurrencyRow('SEK', '-18465.82'), cashCurrencyRow('USD', '-100')],
      // FxRate 优先于 ConversionRate：SGD 同时给两条不同值，应取 FxRate 的 0.75。
      fxRates: [{ currency: 'SGD', fxRateToBase: '0.75' }],
      conversionRates: [
        { fromCurrency: 'HKD', toCurrency: 'USD', rate: '0.126' },
        { fromCurrency: 'SGD', toCurrency: 'USD', rate: '0.74' },
        { fromCurrency: 'SEK', toCurrency: 'USD', rate: '0.097' },
      ],
    }),
  })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  const cash = code => raw.holdings.find(h => h.assetClass === 'cash' && h.currency === code)
  assert.equal(cash('SEK').fxRateToBase, 0.097, 'SEK 负现金行从报表 ConversionRates 补齐')
  assert.equal(cash('SEK').fxRateToBaseCurrency, 'USD')
  assert.equal(cash('HKD').fxRateToBase, 0.126)
  assert.equal(cash('SGD').fxRateToBase, 0.75, 'FxRate 优先于 ConversionRate')
  assert.equal(cash('USD').fxRateToBase, undefined, '本位币行不再多写一个 1，保持原行为')
  assert.equal(raw.holdings.find(h => h.symbol === '00700').fxRateToBase, 0.14, '行内 fxRateToBase 仍优先于报表汇率表')
  const snapshot = assertSnapshotContract(raw, { complete: true })
  assert.equal(snapshot.holdings.find(h => h.assetClass === 'cash' && h.currency === 'SEK').fxRateToBaseCurrency, 'USD')
})

test('report fx lookup never guesses across direction or report period; a row without a rate stays null', async () => {
  const f = fixture({
    statement: statementXml({
      information: 'yes',
      positions: [],
      cash: [baseSummaryRow('0'), cashCurrencyRow('SEK', '-100')],
      fxRates: [{ currency: 'SEK', fxRateToBase: '0.097', reportDate: '20251231' }],
      conversionRates: [{ fromCurrency: 'USD', toCurrency: 'SEK', rate: '10' }],
    }),
  })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  const sek = raw.holdings.find(h => h.assetClass === 'cash' && h.currency === 'SEK')
  assert.equal(sek.fxRateToBase, undefined, '反向汇率与过期汇率都不采信，宁可留空由账本排除')
  assert.equal(sek.fxRateToBaseCurrency, undefined)
})

test('report fx rows from another account are never used to supplement this account', async () => {
  // 多账户 Flex 报表：U888 的 SEK→USD 0.18 不能拿来给 U999 的 SEK 现金行兜底。
  const f = fixture({
    statement: statementXml({
      information: 'yes',
      positions: [],
      cash: [baseSummaryRow('0'), cashCurrencyRow('SEK', '-100')],
      fxRates: [{ accountId: 'U888', currency: 'SEK', fxRateToBase: '0.18' }],
      conversionRates: [{ accountId: 'U888', fromCurrency: 'SEK', toCurrency: 'USD', rate: '0.18' }],
    }),
  })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  const sek = raw.holdings.find(h => h.assetClass === 'cash' && h.currency === 'SEK')
  assert.equal(sek.fxRateToBase, undefined, '异账户汇率不采信')
  assert.equal(sek.fxRateToBaseCurrency, undefined)
})

test('base→base rows are ignored and never written to the base-currency cash row', async () => {
  // 报表若给了 USD→USD=2（本位币折本位币应恒为 1），不能写进 USD 现金行、也不能进兜底表。
  const f = fixture({
    statement: statementXml({
      information: 'yes',
      positions: [],
      cash: [baseSummaryRow('18.8'), cashCurrencyRow('USD', '100')],
      fxRates: [{ currency: 'USD', fxRateToBase: '2' }],
      conversionRates: [{ fromCurrency: 'USD', toCurrency: 'USD', rate: '2' }],
    }),
  })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  const usd = raw.holdings.find(h => h.assetClass === 'cash' && h.currency === 'USD')
  assert.equal(usd.fxRateToBase, undefined, '本位币行永远不写 fxRateToBase')
  assert.equal(raw.sourceTotals.netLiquidation, 18.8, 'base→base 的非 1 值不得污染净值')
})

test('same-currency FxRate rows are first-wins; a missing reportDate is treated as the current period', async () => {
  const firstWins = fixture({
    statement: statementXml({
      information: 'yes',
      positions: [],
      cash: [baseSummaryRow('0'), cashCurrencyRow('SEK', '-100')],
      fxRates: [{ currency: 'SEK', fxRateToBase: '0.097' }, { currency: 'SEK', fxRateToBase: '0.5' }],
      conversionRates: [],
    }),
  })
  const rawFirst = await fetchIbFlexSnapshot(source, secrets, undefined, firstWins.deps)
  assert.equal(rawFirst.holdings.find(h => h.assetClass === 'cash' && h.currency === 'SEK').fxRateToBase, 0.097, '同币种多条 FxRate 首条胜出')
  const noDate = fixture({
    statement: statementXml({
      information: 'yes',
      positions: [],
      cash: [baseSummaryRow('0'), cashCurrencyRow('SEK', '-100')],
      fxRates: [{ currency: 'SEK', fxRateToBase: '0.097', reportDate: undefined }],
      conversionRates: [],
    }),
  })
  const rawNoDate = await fetchIbFlexSnapshot(source, secrets, undefined, noDate.deps)
  assert.equal(rawNoDate.holdings.find(h => h.assetClass === 'cash' && h.currency === 'SEK').fxRateToBase, 0.097, '缺 reportDate 视为当期')
})

test('FxRate accepts either currency or fromCurrency as the source-currency attribute', async () => {
  // 官方文档未证实 FxRate 的属性名，两种写法都接受；currency 优先于 fromCurrency。
  const f = fixture({
    statement: statementXml({
      information: 'yes',
      positions: [],
      cash: [baseSummaryRow('0'), cashCurrencyRow('SEK', '-100')],
      fxRates: [{ fromCurrency: 'SEK', fxRateToBase: '0.097' }],
      conversionRates: [],
    }),
  })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  assert.equal(raw.holdings.find(h => h.assetClass === 'cash' && h.currency === 'SEK').fxRateToBase, 0.097)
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
  // -0 不算负现金：不推 NEGATIVE_CASH_INCLUDED（文案点名「现金余额为负」不能把 0 算进去）。
  assert.ok(!rawZero.warnings.some(w => w.code === 'NEGATIVE_CASH_INCLUDED'))
  // 归一化（schema 的第二道 -0 归一化）之后仍是 +0。
  const normalizedZero = assertSnapshotContract(rawZero, { complete: true }).holdings.find(h => h.assetClass === 'cash')
  assert.ok(!Object.is(normalizedZero.qty, -0), 'normalized qty must be +0, not -0')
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

test('snapshot fail-closed: unsupported classes, aggregated LoD, duplicates and mismatched accounts reject whole snapshots', async () => {
  const cases = [
    statementXml({ positions: [openPosition(111, { assetCategory: 'OPT' })] }),
    statementXml({ positions: [openPosition(111, { assetCategory: '' })] }),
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

// 数量为负 = 空头：Flex 报表里空头行就是这么给的，按真实负数入账（不再整份失败）。
test('short positions (negative position) import as real negative quantities instead of failing the snapshot', async () => {
  const f = fixture({ statement: statementXml({
    positions: [
      openPosition(111, { position: '-5' }),
      openPosition(222, { position: -1234.56, assetCategory: 'ETF', symbol: 'ETF222' }),
      openPosition(333, { position: '0' }), // 已清仓：不生成行
      openPosition(444),
    ],
    cash: [cashCurrencyRow('USD', '-99.5')],
  }) })
  const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
  assert.deepEqual(raw.holdings.map(h => [h.externalId, h.assetClass, h.qty]), [
    ['IBKR:111', 'stock', -5], ['IBKR:222', 'etf', -1234.56], ['IBKR:444', 'stock', 10], ['cash:USD', 'cash', -99.5],
  ])
  // 空头行照样带成本与市价，符号只体现在数量上。
  assert.equal(raw.holdings.find(h => h.externalId === 'IBKR:111').manualPrice, 12.5)
  // 负数也是真实读到的：覆盖段保持 full，归一化后负数量原样存活。
  assert.deepEqual(raw.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.deepEqual(normalized.holdings.filter(h => h.qty < 0).map(h => [h.externalId, h.qty]), [['IBKR:111', -5], ['IBKR:222', -1234.56], ['cash:USD', -99.5]])
})

// side 与 position 符号是两个独立来源，符号以 position 为准（IBKR 报的
// positionValue / costBasisMoney / fifoPnlUnrealized 都按 qty×price 对得上），
// side 只做一致性校验：矛盾时告警、不回退、不改符号；缺失或空串不是异常。
test('side is a consistency check against the position sign: mismatch warns, agreement and absence stay quiet', async () => {
  const mismatches = code => snapshot => snapshot.warnings.filter(w => w.code === code)
  const cases = [
    ['Short', '-100', -100, false],
    ['Long', '100', 100, false],
    ['Short', '100', 100, true],
    ['Long', '-100', -100, true],
  ]
  for (const [side, position, qty, warns] of cases) {
    const f = fixture({ statement: statementXml({ positions: [openPosition(111, { side, position })], cash: [cashCurrencyRow('USD', '10')] }) })
    const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
    const holding = raw.holdings.find(h => h.externalId === 'IBKR:111')
    assert.equal(holding.qty, qty, `side=${side} position=${position} 的数量应按 position 符号入账`)
    const found = mismatches('SIDE_SIGN_MISMATCH')(raw)
    assert.equal(found.length, warns ? 1 : 0, `side=${side} position=${position} 的告警数不对`)
    if (warns) {
      assert.equal(found[0].severity, 'info')
      assert.match(found[0].message, new RegExp(`SIDE_SIGN_MISMATCH: IBKR:111; .*side=${side}.*${qty}`))
      assert.equal(isAuthFailure(found[0].message), false, '告警文案不能命中重新授权措辞')
      assertWarningSeverity(assertSnapshotContract(raw, { complete: true }), 'SIDE_SIGN_MISMATCH', 'info')
    }
  }
  // 缺失与空串都按「没给」处理，不告警（有些查询配置本来就不带 side）。
  for (const side of [undefined, '']) {
    const f = fixture({ statement: statementXml({ positions: [openPosition(111, { side })], cash: [cashCurrencyRow('USD', '10')] }) })
    const raw = await fetchIbFlexSnapshot(source, secrets, undefined, f.deps)
    assert.equal(raw.holdings.find(h => h.externalId === 'IBKR:111').qty, 10)
    assert.equal(mismatches('SIDE_SIGN_MISMATCH')(raw).length, 0, `side=${JSON.stringify(side)} 不该告警`)
  }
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
  assert.deepEqual(byId.T1, { date: '2026-01-05', time: null, kind: 'buy', originalType: 'Buy', symbol: 'ABC111', name: 'Fixture Industries', market: 'US', currency: 'USD', qty: 10, price: 12.5, grossAmount: 125, cashAmount: -125, fee: 1.5, externalId: 'T1', note: null })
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

test('trade rows use the same market rule: listingExchange first, currency fallback as an info warning, an undecidable row is skipped with a named reason', async () => {
  const statement = statementXml({ trades: [
    tradeRow('T1', { listingExchange: 'SEHK', symbol: '5', currency: 'HKD' }),
    tradeRow('T2', { listingExchange: 'NYSE', symbol: 'ABC112', currency: 'USD' }),
    tradeRow('T3', { listingExchange: 'SEHKSZSE', symbol: '000001', currency: 'CNH' }), // 深股通的 A 股
    // 币种兜底的三种写法：整列缺失、空字段（attr=""）、表里没有的交易所。
    tradeRow('T4', { listingExchange: undefined, symbol: 'ABC114', currency: 'HKD' }),
    tradeRow('T5', { listingExchange: '', symbol: 'ABC115', currency: 'USD' }),
    tradeRow('T6', { listingExchange: 'V1662', symbol: 'ABC116', currency: 'USD' }),
    tradeRow('T7', { listingExchange: 'LSE', symbol: 'ABC117', currency: 'GBP' }),
    tradeRow('T8', { listingExchange: undefined, currency: 'JPY' }),
  ] })
  const f = fixture({ statement })
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, f.deps)
  const byId = Object.fromEntries(out.rows.map(r => [r.externalId, r]))
  assert.deepEqual([byId.T1.market, byId.T1.symbol, byId.T1.currency], ['HK', '5', 'HKD'])
  assert.equal(byId.T2.market, 'US')
  assert.equal(byId.T3.market, 'CN')
  // 兜底判出来的市场与按交易所判出来的写法一致，调用方不用区分。
  assert.deepEqual([byId.T4.market, byId.T5.market, byId.T6.market], ['HK', 'US', 'US'])
  // 两边都判不出：按既有 FLEX_TRADE_SKIPPED 路径跳过并点名原因，不猜市场，也不拖垮整段回补。
  assert.equal(byId.T7, undefined)
  assert.equal(byId.T8, undefined)
  const inferred = out.warnings.filter(w => w.code === 'MARKET_INFERRED_FROM_CURRENCY')
  assert.deepEqual(inferred.map(w => w.message), [
    'MARKET_INFERRED_FROM_CURRENCY:ABC114; listingExchange 缺失，按币种 HKD 判为 HK',
    'MARKET_INFERRED_FROM_CURRENCY:ABC115; listingExchange 缺失，按币种 USD 判为 US',
    'MARKET_INFERRED_FROM_CURRENCY:ABC116; listingExchange V1662 未识别，按币种 USD 判为 US',
  ])
  assert.ok(inferred.every(w => w.severity === 'info'), 'inferring the market from the currency is a notice, not a degradation')
  assert.deepEqual(out.warnings.filter(w => typeof w === 'string' && w.startsWith('FLEX_TRADE_SKIPPED')), [
    'FLEX_TRADE_SKIPPED: 成交行 ABC117 无法判定市场（listingExchange=LSE, currency=GBP），已跳过（T7）',
    'FLEX_TRADE_SKIPPED: 成交行 ABC111 无法判定市场（listingExchange=缺失, currency=JPY），已跳过（T8）',
  ])
  assert.equal(out.rows.length, 6)
  assert.equal(out.errors.length, 0)
})

test('history dedupes by report ids across overlapping windows and skips order summaries and cancelled trades', async () => {
  const statement = statementXml({ trades: [tradeRow('T1'), tradeRow('T1'), tradeRow('T9', { levelOfDetail: 'Orders', quantity: '10' }), tradeRow('T10', { code: 'Ca' })] })
  const f = fixture({ statement })
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-01-01', to: '2026-02-28' }, undefined, f.deps)
  assert.equal(out.rows.filter(r => r.externalId === 'T1').length, 1)
  assert.ok(out.warnings.some(w => /FLEX_TRADE_LOD_SKIPPED.*Orders/.test(w.message || w)))
  assert.ok(out.warnings.some(w => /FLEX_TRADE_CANCELLED_SKIPPED/.test(w.message || w)))
})

const spanDays = (from, to) => Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1
/** 夹具里所有 SendRequest 的 (fd, td)，按发出顺序。 */
const windows = f => f.calls.filter(c => c.url.pathname.endsWith('/SendRequest')).map(c => [c.url.searchParams.get('fd'), c.url.searchParams.get('td')])
/** 按请求区间给 SendRequest 挑应答：predicate(fd, td) 为真就回 1003，其余沿用夹具默认。请求照常记进 calls。 */
const unavailableOn = (f, predicate) => {
  const ok = f.deps.request
  f.deps.request = async (url, options) => {
    const params = new URL(url).searchParams
    const denied = url.includes('/SendRequest') && predicate(params.get('fd'), params.get('td'))
    if (!denied) return ok(url, options)
    f.calls.push({ url: new URL(url), options })
    return failXml('1003', 'Statement is not available.')
  }
}

test('官方 365 天上限保留为硬校验；默认按 180 天切窗，730 天是 5 窗而不是 2 窗', async () => {
  // 2026-12-09 实测：365 天的报表超过 8MiB（体积来自按天累积的章节，与成交多少无关），183 天的窗口能过。
  assert.deepEqual(splitWindows('2025-01-01', '2025-06-29'), [{ from: '2025-01-01', to: '2025-06-29' }])
  assert.deepEqual(splitWindows('2025-01-01', '2025-12-31'), [
    { from: '2025-01-01', to: '2025-06-29' }, { from: '2025-06-30', to: '2025-12-26' }, { from: '2025-12-27', to: '2025-12-31' }])
  // history.mjs 首次自动回看的区间：今天往前 730 天。
  const twoYears = splitWindows('2024-12-09', '2026-12-09')
  assert.equal(twoYears.length, 5)
  twoYears.forEach((window, i) => {
    assert.ok(spanDays(window.from, window.to) <= 180, window)
    if (i) assert.equal(window.from, new Date(Date.parse(twoYears[i - 1].to + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10), 'windows are contiguous')
  })
  assert.equal(twoYears[4].to, '2026-12-09')
  // 官方上限本身仍是合法的显式切法；超过它的入参直接拒绝。
  assert.deepEqual(splitWindows('2025-01-01', '2026-01-31', 365), [{ from: '2025-01-01', to: '2025-12-31' }, { from: '2026-01-01', to: '2026-01-31' }])
  assert.throws(() => splitWindows('2025-01-01', '2025-03-01', 366), /365/)
  assert.throws(() => splitWindows('2025-01-01', '2025-03-01', 0), /窗口/)
  assert.throws(() => splitWindows('2026-01-01', '2025-01-01'))
  assert.throws(() => splitWindows('2000-01-01', '2033-01-01'), /日期范围过大/, 'more than 64 windows is still refused up front')
  const direct = fixture()
  const out = await fetchIbFlexHistory(source, secrets, { from: '2025-01-01', to: '2026-01-02' }, undefined, direct.deps)
  assert.deepEqual(windows(direct), [['20250101', '20250629'], ['20250630', '20251226'], ['20251227', '20260102']])
  assert.equal(out.rows.length, 0)
  assert.equal(out.coverage.readTo, '2026-01-02')
})

test('history request budget stops at the watermark and reports the uncovered range honestly', async () => {
  const f = fixture()
  const out = await fetchIbFlexHistory(source, secrets, { from: '2024-01-01', to: '2026-12-31' }, undefined, { ...f.deps, maxWindows: 2 })
  assert.equal(sendCount(f.calls), 2)
  assert.equal(getCount(f.calls), 2)
  assert.equal(out.coverage.complete, false)
  // 2024 是闰年：前两个 180 天窗口是 2024-01-01..2024-06-28、2024-06-29..2024-12-25。
  assert.match(out.coverage.note, /预算（2 窗）已用尽/)
  assert.match(out.coverage.note, /已覆盖 2024-01-01 至 2024-12-25/)
  assert.match(out.coverage.note, /2024-12-26 至 2026-12-31 未读取/)
  assert.equal(out.coverage.readTo, '2024-12-25')
  assert.equal(out.coverage.failure, null)
  await assert.rejects(fetchIbFlexHistory(source, secrets, { from: '2026-02-01', to: '2026-01-01' }, undefined, f.deps), /日期范围无效|不能晚于/)
  await assert.rejects(fetchIbFlexHistory(source, secrets, { from: '2026-02-31', to: '2026-03-01' }, undefined, f.deps), /日期范围无效/)
})

test('结束日的报表尚不可用（1003）：自动退一天重读成功，coverage 如实报出实际读到的结束日', async () => {
  // 2026-12-09 实测：同一个查询、同一个令牌，td=当天的区间一律 1003，td 改成前一天就成功。
  const f = fixture({ statement: statementXml({ toDate: '20261209', trades: [tradeRow('T1', { tradeDate: '20261208' })] }) })
  unavailableOn(f, (fd, td) => td === '20261209')
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-11-10', to: '2026-12-09' }, undefined, f.deps)
  assert.deepEqual(windows(f), [['20261110', '20261209'], ['20261110', '20261208']])
  assert.deepEqual(out.rows.map(r => r.externalId), ['T1'])
  assert.equal(out.coverage.readTo, '2026-12-08')
  assert.equal(out.coverage.failure, null)
  assert.match(out.coverage.note, /已读取 IBKR Flex 2026-11-10 至 2026-12-08/)
  assert.match(out.coverage.note, /2026-12-09 的报表尚不可用/)
  assert.match(out.coverage.note, /退至 2026-12-08/)
  assert.match(out.coverage.note, /2026-12-09 未读取/)
  assert.ok(out.warnings.some(w => /FLEX_END_DATE_STEPPED_BACK/.test(w.message || w)), 'the retreat is visible as a warning')
  // 没退让过、报表期末也不早于请求终点的正常读取：note 就是原来那一句，不出退让/切窗警告。
  const plain = fixture({ statement: statementXml({ toDate: '20260131' }) })
  const quiet = await fetchIbFlexHistory(source, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, plain.deps)
  assert.ok(!quiet.warnings.some(w => /FLEX_END_DATE_STEPPED_BACK|FLEX_WINDOW_SPLIT/.test(w.message || w)))
  assert.match(quiet.coverage.note, /^已读取 IBKR Flex 2026-01-01 至 2026-01-31 的成交/)
})

test('连续 1003（退满 3 天仍不可用）→ 整次失败：保留原始错误码与文案，指向更早的结束日，不触发重新授权', async () => {
  const f = fixture({ sendScript: Array.from({ length: 8 }, () => failXml('1003', 'Statement is not available.')) })
  await assert.rejects(fetchIbFlexHistory(source, secrets, { from: '2026-12-01', to: '2026-12-09' }, undefined, f.deps), error => {
    assert.match(error.message, /错误码 1003/)
    assert.match(error.message, /Statement is not available/)
    assert.match(error.message, /结束日期请选更早/)
    assert.ok(!isAuthFailure(error.message), '1003 is an availability problem, never a credential failure')
    assert.ok(!/Query ID|IP 限制|重新授权/.test(error.message))
    assert.ok(error.message.length <= 200, 'the outer wrapper (sync.readHistory) keeps only the first 200 characters')
    return true
  })
  // 初次 + 最多退 3 天 = 4 次 SendRequest；1003 不轮询，也不会无限退。
  assert.deepEqual(windows(f).map(w => w[1]), ['20261209', '20261208', '20261207', '20261206'])
  // 快照没有日期可退：同样的 1003 直接报错，不重试。
  const snap = fixture({ sendScript: [failXml('1003', 'Statement is not available.')] })
  await assert.rejects(fetchIbFlexSnapshot(source, secrets, undefined, snap.deps), error => /错误码 1003/.test(error.message) && /结束日期请选更早/.test(error.message) && !isAuthFailure(error.message))
  assert.equal(sendCount(snap.calls), 1)
})

test('中间某窗的结束日报表不可用：退一天读完这一窗，让出的那天由下一窗接着读，不丢日期', async () => {
  const f = fixture({ statement: statementXml({ toDate: '20261209', trades: [tradeRow('T1', { tradeDate: '20260905' })] }) })
  unavailableOn(f, (fd, td) => td === '20260905')
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-03-10', to: '2026-12-09' }, undefined, f.deps)
  // 第一窗 2026-03-10..2026-09-05 的结束日退到 09-04；下一窗从 09-05 起读，让出的那天被覆盖。
  assert.deepEqual(windows(f), [['20260310', '20260905'], ['20260310', '20260904'], ['20260905', '20261209']])
  assert.equal(out.coverage.readTo, '2026-12-09')
  assert.equal(out.coverage.failure, null)
  assert.doesNotMatch(out.coverage.note, /未读取/)
  assert.deepEqual(out.rows.map(r => r.externalId), ['T1'])
})

test('读到一半某窗连续 1003：已读部分照常返回，coverage 报出读到的结束日和没读到的原因', async () => {
  const f = fixture({ statement: statementXml({ toDate: '20261209', trades: [tradeRow('T1', { tradeDate: '20260701' })] }) })
  unavailableOn(f, fd => fd >= '20261128')
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-06-01', to: '2026-12-09' }, undefined, f.deps)
  // 第一窗 2026-06-01..2026-11-27 读完；第二窗退满 3 天仍是 1003，不把 11-28 之后的日期算成已读。
  assert.deepEqual(windows(f).map(w => w[1]), ['20261127', '20261209', '20261208', '20261207', '20261206'])
  assert.deepEqual(out.rows.map(r => r.externalId), ['T1'])
  assert.equal(out.coverage.readTo, '2026-11-27')
  assert.match(out.coverage.failure.message, /错误码 1003/)
  assert.match(out.coverage.note, /已读取 IBKR Flex 2026-06-01 至 2026-11-27/)
  assert.match(out.coverage.note, /2026-11-28 至 2026-12-09 未读取/)
  assert.match(out.coverage.note, /错误码 1003/)
})

test('报表期末早于请求的结束日：按报表期末记实际读到的结束日，不把没覆盖的日期算成已读', async () => {
  const f = fixture({ statement: statementXml({ toDate: '20261208' }) })
  const out = await fetchIbFlexHistory(source, secrets, { from: '2026-12-01', to: '2026-12-09' }, undefined, f.deps)
  assert.equal(sendCount(f.calls), 1, 'a shorter statement period is not retried')
  assert.equal(out.coverage.readTo, '2026-12-08')
  assert.equal(out.coverage.failure, null)
  assert.match(out.coverage.note, /2026-12-08/)
  assert.match(out.coverage.note, /2026-12-09 未读取/)
  // 报表期末读不懂或早于请求起点时不拿它改水位（无从判断，按请求区间算）。
  const odd = fixture({ statement: statementXml({ toDate: '20250101' }) })
  const out2 = await fetchIbFlexHistory(source, secrets, { from: '2026-12-01', to: '2026-12-09' }, undefined, odd.deps)
  assert.equal(out2.coverage.readTo, '2026-12-09')
})

test('某窗报表超过 8MiB：对半分开各读一次，合并结果、不丢日期；切出来的请求同样计入预算', async t => {
  const http = await import('node:http')
  const sends = []
  // mode.failRight：右半 [20260401, 20260629] 一律 1003；mode.big：整窗（>90 天）给超过 8MiB 的报表。
  const mode = { failRight: false }
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/xml')
    if (req.url.includes('/SendRequest')) {
      const params = new URL(req.url, 'http://x').searchParams
      const fd = params.get('fd'), td = params.get('td')
      sends.push([fd, td])
      if (mode.failRight && fd === '20260401') { res.end(failXml('1003', 'Statement is not available.')); return }
      res.end(spanDays(fd.slice(0, 4) + '-' + fd.slice(4, 6) + '-' + fd.slice(6), td.slice(0, 4) + '-' + td.slice(4, 6) + '-' + td.slice(6)) > 90 ? successXml('big') : successXml(fd + '-' + td))
      return
    }
    const reference = new URL(req.url, 'http://x').searchParams.get('q')
    if (reference === 'big') {
      res.write('<FlexQueryResponse format="3"><FlexStatements count="1"><FlexStatement accountId="U999" fromDate="20260101" toDate="20260629" period="x"><OpenPositions>')
      const chunk = '<OpenPosition accountId="U999" currency="USD" assetCategory="STK" position="1" conid="1" symbol="ABC" description="' + 'x'.repeat(1024) + '" levelOfDetail="SUMMARY"/>'
      for (let i = 0; i < 9000; i++) res.write(chunk) // > 8MiB
      res.end('</OpenPositions></FlexStatement></FlexStatements></FlexQueryResponse>')
      return
    }
    const [fd, td] = reference.split('-')
    res.end(statementXml({ toDate: td, trades: [tradeRow(td === '20260629' ? 'RIGHT' : 'LEFT', { tradeDate: fd })] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const deps = { flexBaseUrl: `http://127.0.0.1:${server.address().port}`, pollIntervalMs: 0, rateLimiter: { throttle: async () => {} }, timeoutMs: 20000 }
  const range = { from: '2026-01-01', to: '2026-06-29' } // 整 180 天
  const split = await fetchIbFlexHistory(source, secrets, range, undefined, deps)
  assert.deepEqual(sends, [['20260101', '20260629'], ['20260101', '20260331'], ['20260401', '20260629']])
  assert.deepEqual(split.rows.map(r => r.externalId), ['LEFT', 'RIGHT'])
  assert.equal(split.coverage.readTo, '2026-06-29')
  assert.equal(split.coverage.failure, null)
  assert.ok(split.warnings.some(w => /FLEX_WINDOW_SPLIT.*对半/.test(w.message || w)), 'the split is visible as a warning')
  // 预算 2：整窗超限算一次、左半一次，预算用尽，右半没读——note 如实说。
  sends.length = 0
  const budgeted = await fetchIbFlexHistory(source, secrets, range, undefined, { ...deps, maxWindows: 2 })
  assert.deepEqual(sends, [['20260101', '20260629'], ['20260101', '20260331']])
  assert.deepEqual(budgeted.rows.map(r => r.externalId), ['LEFT'])
  assert.equal(budgeted.coverage.readTo, '2026-03-31')
  assert.equal(budgeted.coverage.failure, null)
  assert.match(budgeted.coverage.note, /预算（2 窗）已用尽：已覆盖 2026-01-01 至 2026-03-31，2026-04-01 至 2026-06-29 未读取/)
  // 左半读完、右半失败：左半的行保留，水位停在左半，失败原因照报。
  sends.length = 0; mode.failRight = true
  const broken = await fetchIbFlexHistory(source, secrets, range, undefined, deps)
  assert.deepEqual(sends.map(w => w[0]), ['20260101', '20260101', '20260401', '20260401', '20260401', '20260401'])
  assert.deepEqual(broken.rows.map(r => r.externalId), ['LEFT'])
  assert.equal(broken.coverage.readTo, '2026-03-31')
  assert.match(broken.coverage.failure.message, /错误码 1003/)
  assert.match(broken.coverage.note, /2026-04-01 至 2026-06-29 未读取/)
})

test('短于 7 天的窗口超过 8MiB 就不再切，按「响应超过 8MiB」如实失败', async t => {
  const http = await import('node:http')
  let sends = 0
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/xml')
    if (req.url.includes('/SendRequest')) { sends++; res.end(successXml('big')); return }
    res.write('<FlexQueryResponse format="3"><FlexStatements count="1"><FlexStatement accountId="U999" fromDate="20260101" toDate="20260107" period="x"><OpenPositions>')
    const chunk = '<OpenPosition accountId="U999" currency="USD" assetCategory="STK" position="1" conid="1" symbol="ABC" description="' + 'x'.repeat(1024) + '" levelOfDetail="SUMMARY"/>'
    for (let i = 0; i < 9000; i++) res.write(chunk)
    res.end('</OpenPositions></FlexStatement></FlexStatements></FlexQueryResponse>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const deps = { flexBaseUrl: `http://127.0.0.1:${server.address().port}`, pollIntervalMs: 0, rateLimiter: { throttle: async () => {} }, timeoutMs: 20000 }
  await assert.rejects(fetchIbFlexHistory(source, secrets, { from: '2026-01-01', to: '2026-01-07' }, undefined, deps), /超过 8MiB/)
  assert.equal(sends, 1)
})

test('历史读取的总超时随请求预算增长并有封顶（封顶低于外层 600 秒的中止时限）', () => {
  // 实测一窗约 13–16 秒：固定 180 秒只够 5 窗里最顺的情况，一次退让或对半切就会撞上「请求超时」。
  assert.equal(historyTimeoutMs(1, 180000), 180000)
  assert.equal(historyTimeoutMs(5, 180000), 420000)
  assert.equal(historyTimeoutMs(10, 180000), 570000)
  assert.equal(historyTimeoutMs(64, 180000), 570000)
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
