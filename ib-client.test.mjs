import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { listIbAccounts, fetchIbSnapshot } from './ib-client.mjs'
import { assertSnapshotContract, assertNoCrossCurrencySum, assertWarningSeverity } from './snapshot-contract.mjs'

const source = { gatewayUrl: 'https://localhost:5000/v1/api', brokerAccountId: 'U123', trustLocalGateway: true }
const account = { id: 'U123', accountId: 'U123', accountAlias: 'Cash portfolio', currency: 'USD', tradingType: 'CASH' }
// 夹具代码/账户号均为虚构示例值。listingExchange 是 positions 响应的文档字段（见下方市场用例）。
const stock = (conid = 1, extra = {}) => ({ acctId: 'U123', conid, ticker: `S${conid}`, contractDesc: 'Stock', position: 2, mktPrice: 12, avgCost: 10, assetClass: 'STK', currency: 'USD', listingExchange: 'NASDAQ', ...extra })
const ledger = { USD: { acctcode: 'U123', currency: 'USD', cashbalance: 123, netliquidationvalue: 999, buyingPower: 2000 }, BASE: { cashbalance: 9999, currency: 'BASE' } }
function fixture({ accounts = [account], pages = [[]], cash = ledger, ...overrides } = {}) {
  const calls = []
  const deps = { request: async (url, options) => {
    calls.push({ url, ...options })
    const path = new URL(url).pathname
    if (path.endsWith('/accounts')) return accounts
    if (path.endsWith('/ledger')) return cash
    return pages[Number(path.split('/').at(-1))]
  }, ...overrides }
  return { calls, deps }
}

test('lists only allowlisted account fields and validates explicit selection before portfolio requests', async () => {
  const f = fixture()
  const result = await listIbAccounts(source, {}, undefined, f.deps)
  assert.equal(result.accounts[0].id, 'U123')
  assert.equal(result.accounts[0].name, 'Cash portfolio')
  assert.equal(f.calls[0].method, 'GET')
  await assert.rejects(fetchIbSnapshot({ ...source, brokerAccountId: 'U999' }, {}, undefined, f.deps), /selected account/i)
  assert.equal(f.calls.length, 2)
  await assert.rejects(fetchIbSnapshot({ gatewayUrl: source.gatewayUrl }, {}, undefined, f.deps), /brokerAccountId/)
})

test('full page followed by empty page completes; only native cashbalance becomes cash', async () => {
  const f = fixture({ pages: [Array.from({ length: 100 }, (_, i) => stock(i + 1)), []], cash: { ...ledger, EUR: { cashbalance: '7.5', currency: 'EUR' } } })
  const result = await fetchIbSnapshot(source, {}, undefined, f.deps)
  assert.deepEqual(result.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  assert.equal('complete' in result, false)
  assert.equal(result.holdings.length, 102)
  assert.deepEqual(result.holdings.filter(h => h.assetClass === 'cash').map(h => [h.currency, h.qty]), [['USD', 123], ['EUR', 7.5]])
  assert.equal(result.uploadedAt, null)
  assert.equal(result.quoteDate, null)
  assert.ok(Number.isFinite(Date.parse(result.queriedAt)))
  assert.deepEqual(f.calls.map(c => new URL(c.url).pathname), ['/v1/api/portfolio/accounts', '/v1/api/portfolio/U123/positions/0', '/v1/api/portfolio/U123/positions/1', '/v1/api/portfolio/U123/ledger'])
  assert.ok(f.calls.every(c => c.method === 'GET'))
})

test('multiple full pages and a short page are all read', async () => {
  const f = fixture({ pages: [Array.from({ length: 100 }, (_, i) => stock(i + 1)), Array.from({ length: 100 }, (_, i) => stock(i + 101)), [stock(201)]] })
  assert.equal((await fetchIbSnapshot(source, {}, undefined, f.deps)).holdings.length, 202)
})

test('bounded pages never return a prunable truncated snapshot', async () => {
  const f = fixture({ pages: [Array.from({ length: 100 }, (_, i) => stock(i + 1))], maxPages: 1 })
  await assert.rejects(fetchIbSnapshot(source, {}, undefined, f.deps), /page limit/i)
})

test('conid is preserved and missing ticker uses unambiguous contract identity', async () => {
  const f = fixture({ pages: [[stock(123, { ticker: null, mktPrice: null })]] })
  const result = await fetchIbSnapshot(source, {}, undefined, f.deps)
  assert.equal(result.holdings[0].symbol, 'CONID-123')
  assert.equal(result.holdings[0].externalId, 'IBKR:123')
  assert.equal(result.holdings[0].manualPrice, null)
  // 缺现价只是估值口径提示（info）：整份快照仍然完整，不能因此把来源标成部分成功。
  assert.ok(result.warnings.some(w => /PRICE_UNAVAILABLE/.test(String(w.code || w))))
  assert.equal(result.warnings.find(w => String(w.code || w).includes('PRICE_UNAVAILABLE')).severity, 'info')
})

for (const [label, value] of [['null', null], ['object', {}], ['error response', { error: 'private response body' }]]) {
  test(`rejects ${label} accounts and positions without treating them as empty`, async () => {
    await assert.rejects(listIbAccounts(source, {}, undefined, fixture({ accounts: value }).deps), /accounts/i)
    await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ pages: [value] }).deps), /positions/i)
  })
}

for (const [field, values] of Object.entries({ position: [null, undefined, '', 'abc', NaN, Infinity, true], avgCost: ['', -1, NaN, true], conid: [null, 0, -1, 1.5], currency: [null, 'BASE', ''], assetClass: [null, 'OPT', 'FUT', 'BOND', 'CFD'] })) {
  test(`rejects invalid or unsupported ${field} without inventing values`, async () => {
    for (const value of values) await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ pages: [[stock(1, { [field]: value })]] }).deps))
  })
}

test('a negative position quantity is a short and imports as-is; margin accounts are read, unsupported exposures are not', async () => {
  // 负数量 = 空头：Gateway 报表怎么给就怎么记，不再整份失败。
  const f = fixture({ pages: [[stock(1, { position: -50 }), stock(2), stock(3, { position: 0 })]] })
  const raw = await fetchIbSnapshot(source, {}, undefined, f.deps)
  assert.deepEqual(raw.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.externalId, h.qty]), [['IBKR:1', -50], ['IBKR:2', 2]])
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.equal(normalized.holdings.find(h => h.externalId === 'IBKR:1').qty, -50, 'the short must survive normalization as a real negative')
  // 负的现金余额（融资负债）同样按真实负数入账。
  const withDebt = fixture({ pages: [[stock(1)]], cash: { ...ledger, USD: { ...ledger.USD, cashbalance: -42.5 } } })
  const debt = assertSnapshotContract(await fetchIbSnapshot(source, {}, undefined, withDebt.deps), { complete: true })
  assert.equal(debt.holdings.find(h => h.assetClass === 'cash').qty, -42.5)
  // 价格 / 成本 / 乘数仍须非负：负号在那些字段没有意义。
  await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ pages: [[stock(1, { mktPrice: -1 })]] }).deps))
  await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ pages: [[stock(1, { avgCost: -1 })]] }).deps))
  // 非 1 乘数仍然 fail-closed（杠杆合约，不是现货）。
  await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ pages: [[stock(1, { multiplier: 100 })]] }).deps), /multiplier/i)
})

// 融资（保证金）账户是正常使用场景，不再整条拒掉：负债就是现金行的负数量。
test('a margin (MRGN) account is read instead of rejected, and its debt shows up as negative cash', async () => {
  for (const tradingType of ['MRGN', 'PMRGN', 'margin']) {
    const f = fixture({
      accounts: [{ ...account, tradingType }],
      pages: [[stock(1)]],
      cash: { ...ledger, USD: { ...ledger.USD, cashbalance: -30000, marginDebit: 30000, marginbalance: -30000 } },
    })
    const raw = await fetchIbSnapshot(source, {}, undefined, f.deps)
    const normalized = assertSnapshotContract(raw, { complete: true })
    assert.deepEqual(normalized.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.externalId, h.qty]), [['IBKR:1', 2]], tradingType)
    assert.equal(normalized.holdings.find(h => h.assetClass === 'cash').qty, -30000, `${tradingType}: margin debt is the negative cash balance`)
    // 融资负债字段只是格式校验，不再是拒绝条件。
    assert.equal(f.calls.filter(c => new URL(c.url).pathname.endsWith('/ledger')).length, 1, tradingType)
  }
  // 衍生品 / 商品 / 债券敞口仍 fail-closed：那是本插件没有映射的资产类别，与「有没有负债」无关。
  for (const field of ['stockoptionmarketvalue', 'futuremarketvalue', 'corporatebondsmarketvalue']) {
    const f = fixture({ cash: { ...ledger, USD: { ...ledger.USD, [field]: 20 } } })
    await assert.rejects(fetchIbSnapshot(source, {}, undefined, f.deps), /derivative, commodity or bond exposure/, field)
  }
  // 保证金负债字段写坏（非数字）仍然报错，不静默忽略。
  await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ cash: { ...ledger, USD: { ...ledger.USD, marginDebit: 'abc' } } }).deps), /margin debt/i)
})

test('ETF and mutual fund classes are supported; zero positions are ignored', async () => {
  const result = await fetchIbSnapshot(source, {}, undefined, fixture({ pages: [[stock(1, { assetClass: 'ETF' }), stock(2, { assetClass: 'FUND' }), stock(3, { position: 0 })]] }).deps)
  assert.deepEqual(result.holdings.map(h => h.assetClass), ['etf', 'fund', 'cash'])
})

// ---- 市场：按 positions 响应里的 listingExchange 判定，币种只做兜底 ----
// 出处（2026-12-09 核对官方文档）：
// https://www.interactivebrokers.com/docs/web-api/v1/endpoints/portfolio/positions
// GET /portfolio/{accountId}/positions/{pageId} 的 Response Object 列有
//   listingExchange: String. Returns the primary or listing exchange the contract is hosted on.
//   countryCode: String. Returns the country code the contract is traded on.
// 同页的示例响应（SPY / TSLA / META）没有带 listingExchange，所以缺失时必须能按币种兜底。
// 此前一律写 market:'IBKR'（归一成 OTHER），港股持仓整批落「待确认」。
test('positions take the market from listingExchange, the exchange beats the currency, and no contract is looked up one by one', async () => {
  const f = fixture({ pages: [[
    stock(1, { ticker: '678', currency: 'HKD', listingExchange: 'SEHK' }),
    stock(2, { ticker: '900', currency: 'CNH', listingExchange: 'SEHK' }), // HK-listed CNH counter: the listing decides, not CN
    stock(3, { ticker: 'BRK.B', listingExchange: 'NYSE' }),
    stock(4, { ticker: 'ABC4', listingExchange: 'ARCA', assetClass: 'ETF' }),
    stock(5, { ticker: '600000', currency: 'CNH', listingExchange: 'SEHKNTL' }), // 沪股通
    stock(6, { ticker: 'D05', currency: 'SGD', listingExchange: 'sgx' }),
    // 同一代码在不同市场是两只合约，不再是「代码歧义」。
    stock(7, { ticker: 'ABC7', currency: 'HKD', listingExchange: 'SEHK' }),
    stock(8, { ticker: 'ABC7', listingExchange: 'NASDAQ' }),
  ]] })
  const raw = await fetchIbSnapshot(source, {}, undefined, f.deps)
  const stocks = raw.holdings.filter(h => h.assetClass !== 'cash')
  assert.deepEqual(stocks.map(h => [h.symbol, h.market, h.assetClass, h.currency, h.externalId]), [
    ['678', 'HK', 'stock', 'HKD', 'IBKR:1'], ['900', 'HK', 'stock', 'CNH', 'IBKR:2'], ['BRK.B', 'US', 'stock', 'USD', 'IBKR:3'],
    ['ABC4', 'US', 'etf', 'USD', 'IBKR:4'], ['600000', 'CN', 'stock', 'CNH', 'IBKR:5'], ['D05', 'SG', 'stock', 'SGD', 'IBKR:6'],
    ['ABC7', 'HK', 'stock', 'HKD', 'IBKR:7'], ['ABC7', 'US', 'stock', 'USD', 'IBKR:8'],
  ])
  assert.ok(!raw.warnings.some(w => w.code === 'MARKET_INFERRED_FROM_CURRENCY'))
  // 只读 accounts / positions / ledger；绝不逐 conid 调 /iserver/contract/{conid}/info（N+1）。
  assert.deepEqual(f.calls.map(c => new URL(c.url).pathname), ['/v1/api/portfolio/accounts', '/v1/api/portfolio/U123/positions/0', '/v1/api/portfolio/U123/ledger'])
  // 快照里 symbol 保持券商原样，补五位由目录层 normalizeSymbol 完成。
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.deepEqual(normalized.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.symbol, h.market]), [
    ['00678', 'HK'], ['00900', 'HK'], ['BRK.B', 'US'], ['ABC4', 'US'], ['600000', 'CN'], ['D05', 'SG'], ['ABC7', 'HK'], ['ABC7', 'US'],
  ])
})

test('a missing or unrecognised listingExchange falls back to the currency with an info warning and the snapshot stays complete', async () => {
  const f = fixture({ pages: [[
    stock(1, { ticker: '678', currency: 'HKD', listingExchange: undefined }), // 字段整个不在（文档示例的形状）
    stock(2, { ticker: 'ABC2', listingExchange: undefined }),
    stock(3, { ticker: 'D05', currency: 'SGD', listingExchange: '' }), // 空字段
    stock(4, { ticker: 'ABC4', listingExchange: 'V1612' }), // 表里没有的交易所
  ]] })
  const raw = await fetchIbSnapshot(source, {}, undefined, f.deps)
  assert.deepEqual(raw.holdings.filter(h => h.assetClass !== 'cash').map(h => [h.symbol, h.market]), [['678', 'HK'], ['ABC2', 'US'], ['D05', 'SG'], ['ABC4', 'US']])
  const inferred = raw.warnings.filter(w => w.code === 'MARKET_INFERRED_FROM_CURRENCY')
  assert.deepEqual(inferred.map(w => w.message), [
    'MARKET_INFERRED_FROM_CURRENCY:678; listingExchange 缺失，按币种 HKD 判为 HK',
    'MARKET_INFERRED_FROM_CURRENCY:ABC2; listingExchange 缺失，按币种 USD 判为 US',
    'MARKET_INFERRED_FROM_CURRENCY:D05; listingExchange 缺失，按币种 SGD 判为 SG',
    'MARKET_INFERRED_FROM_CURRENCY:ABC4; listingExchange V1612 未识别，按币种 USD 判为 US',
  ])
  const normalized = assertSnapshotContract(raw, { complete: true })
  assertWarningSeverity(normalized, 'MARKET_INFERRED_FROM_CURRENCY', 'info')
  // 推断市场只是口径提示：快照完整、没有 degraded 警告，来源不会被打成「部分成功」。
  assert.equal(normalized.complete, true)
  assert.ok(normalized.warningDetails.every(w => w.severity === 'info'), JSON.stringify(normalized.warningDetails))
  assert.equal(normalized.holdings.find(h => h.externalId === 'IBKR:1').symbol, '00678')
})

test('a position whose market cannot be decided from the exchange or the currency rejects the whole snapshot, naming both', async () => {
  for (const [extra, pattern] of [
    [{ ticker: 'BP', currency: 'GBP', listingExchange: 'LSE' }, /IB position BP market is unknown or unsupported \(listingExchange=LSE, currency=GBP\)/],
    [{ ticker: 'XYZ', currency: 'JPY', listingExchange: undefined }, /IB position XYZ market is unknown or unsupported \(listingExchange=missing, currency=JPY\)/],
    [{ ticker: 'XYZ', currency: 'CHF', listingExchange: '' }, /listingExchange=missing, currency=CHF/],
  ]) {
    const f = fixture({ pages: [[stock(1), stock(2, extra)]] })
    await assert.rejects(fetchIbSnapshot(source, {}, undefined, f.deps), error => pattern.test(error.message), JSON.stringify(extra))
    assert.ok(!f.calls.some(c => new URL(c.url).pathname.endsWith('/ledger')), 'fails before the ledger is read')
  }
})

test('missing average cost imports the row with null avgCost instead of failing', async () => {
  for (const avgCost of [null, undefined]) {
    const f = fixture({ pages: [[stock(1, { avgCost })]] })
    const normalized = assertSnapshotContract(await fetchIbSnapshot(source, {}, undefined, f.deps), { complete: true })
    assert.equal(normalized.holdings.find(h => h.externalId === 'IBKR:1').avgCost, null)
    assert.equal(normalized.holdings.find(h => h.externalId === 'IBKR:1').qty, 2)
  }
})

test('duplicate contracts, ticker collisions and wrong account data fail closed', async () => {
  for (const pages of [[[stock(1), stock(1)]], [[stock(1), stock(2, { ticker: 'S1' })]], [[stock(1, { acctId: 'U999' })]]]) {
    await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ pages }).deps))
  }
  await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ cash: { USD: { ...ledger.USD, acctcode: 'U999' } } }).deps), /account/i)
})

// 注意 cashbalance 为负不在这个列表里：负现金是融资负债，按真实负数入账（单独用例覆盖）。
for (const cash of [null, {}, [], { BASE: ledger.BASE }, { USD: null }, { USD: { cashbalance: null } }, { USD: { cashbalance: 'abc' } }, { USD: { cashbalance: 1, stockoptionmarketvalue: 20 } }]) {
  test(`invalid, missing or derivative ledger rejects: ${JSON.stringify(cash)}`, async () => {
    await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ cash }).deps))
  })
}

test('timeout and caller abort are enforced even if injected requester ignores signals', async () => {
  const deps = { request: () => new Promise(() => {}), timeoutMs: 15 }
  await assert.rejects(listIbAccounts(source, {}, undefined, deps), /timed out/i)
  const controller = new AbortController()
  const pending = listIbAccounts(source, {}, controller.signal, { ...deps, timeoutMs: 1000 })
  controller.abort(new Error('secret abort reason'))
  await assert.rejects(pending, error => /cancelled/i.test(error.message) && !error.message.includes('secret'))
})

test('already cancelled calls never send requests or expose abort reasons', async () => {
  const controller = new AbortController()
  controller.abort(new Error('private abort reason'))
  const f = fixture()
  await assert.rejects(listIbAccounts(source, {}, controller.signal, f.deps), /cancelled/i)
  assert.equal(f.calls.length, 0)
})

test('invalid prices reject and native cash does not fall back to totals or buying power', async () => {
  for (const mktPrice of [-1, '', true, Infinity]) {
    await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ pages: [[stock(1, { mktPrice })]] }).deps))
  }
  await assert.rejects(fetchIbSnapshot(source, {}, undefined, fixture({ cash: { USD: { netliquidationvalue: 999, buyingPower: 2000 } } }).deps), /cashbalance/)
  const original = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  await listIbAccounts(source, {}, undefined, fixture().deps)
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, original)
})

test('network exceptions and response errors never expose secret error bodies', async () => {
  await assert.rejects(listIbAccounts(source, {}, undefined, { request: () => { throw new Error('Authorization secret password') } }), error => !/Authorization|secret|password/.test(error.message))
})

test('gateway URL and TLS trust are validated before any injected request', async () => {
  for (const gatewayUrl of ['http://example.com/v1/api', 'https://user:secret@localhost/v1/api', 'https://localhost/v1/api?token=x', 'https://localhost/v1/api#secret', 'file:///v1/api', 'https://localhost/other', 'https://localhost.evil/v1/api']) {
    const f = fixture()
    await assert.rejects(listIbAccounts({ ...source, gatewayUrl }, {}, undefined, f.deps))
    assert.equal(f.calls.length, 0)
  }
  for (const gatewayUrl of ['https://localhost:5000/v1/api', 'https://127.0.0.2:5000/v1/api', 'https://[::1]:5000/v1/api']) {
    const f = fixture()
    await listIbAccounts({ ...source, gatewayUrl }, {}, undefined, f.deps)
    assert.equal(f.calls[0].rejectUnauthorized, false)
  }
  const strict = fixture()
  await listIbAccounts({ ...source, gatewayUrl: 'https://example.com/v1/api', trustLocalGateway: false }, {}, undefined, strict.deps)
  assert.equal(strict.calls[0].rejectUnauthorized, true)
  const localStrict = fixture()
  await listIbAccounts({ ...source, trustLocalGateway: false }, {}, undefined, localStrict.deps)
  assert.equal(localStrict.calls[0].rejectUnauthorized, true)
})

test('local gateway does not require secrets; unsupported bearer credentials fail clearly', async () => {
  await listIbAccounts(source, undefined, undefined, fixture().deps)
  await assert.rejects(listIbAccounts(source, { bearerToken: 'private-token' }, undefined, fixture().deps), error => /gateway session/i.test(error.message) && !error.message.includes('private-token'))
})

test('default transport parses JSON, rejects redirects and explains manual login without response leakage', async t => {
  let mode = 'json'
  const server = http.createServer((req, res) => {
    if (mode === 'json') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify([account])) }
    else if (mode === 'auth') { res.writeHead(401); res.end('private authentication details') }
    else if (mode === 'redirect') { res.writeHead(302, { Location: 'http://external.invalid' }); res.end('private redirect body') }
    else { res.end('private invalid JSON') }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const local = { gatewayUrl: `http://127.0.0.1:${server.address().port}/v1/api` }
  assert.equal((await listIbAccounts(local)).accounts[0].id, 'U123')
  mode = 'auth'
  await assert.rejects(listIbAccounts(local), error => /manual.*login/i.test(error.message) && !/private/.test(error.message))
  mode = 'redirect'
  await assert.rejects(listIbAccounts(local), /HTTP 302/)
  mode = 'bad'
  await assert.rejects(listIbAccounts(local), error => /JSON/.test(error.message) && !/private/.test(error.message))
})

// ---- 快照契约（P0-C）----
test('contract: IB snapshot passes the shared contract with multi-currency native cash', async () => {
  const f = fixture({ cash: { ...ledger, EUR: { cashbalance: '7.5', currency: 'EUR' } } })
  const raw = await fetchIbSnapshot(source, {}, undefined, f.deps)
  assert.deepEqual(raw.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.deepEqual(normalized.holdings.filter(h => h.assetClass === 'cash').map(h => [h.currency, h.qty]), [['USD', 123], ['EUR', 7.5]])
  assertNoCrossCurrencySum(raw, ['cash'])
})
test('contract: IB pagination reads every page and never returns a truncated complete snapshot', async () => {
  const f = fixture({ pages: [Array.from({ length: 100 }, (_, i) => stock(i + 1)), Array.from({ length: 100 }, (_, i) => stock(i + 101)), [stock(201)]] })
  const raw = await fetchIbSnapshot(source, {}, undefined, f.deps)
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.equal(normalized.holdings.filter(h => h.assetClass !== 'cash').length, 201)
  assert.deepEqual(f.calls.map(c => new URL(c.url).pathname).filter(p => p.includes('/positions/')),
    ['/v1/api/portfolio/U123/positions/0', '/v1/api/portfolio/U123/positions/1', '/v1/api/portfolio/U123/positions/2'])
  // 触发页数上限时整体拒绝，不返回可以触发删除的 complete 快照。
  const limited = fixture({ pages: [Array.from({ length: 100 }, (_, i) => stock(i + 1))], maxPages: 1 })
  await assert.rejects(fetchIbSnapshot(source, {}, undefined, limited.deps), /page limit/i)
})
test('contract: IB missing price only warns and keeps coverage complete', async () => {
  const f = fixture({ pages: [[stock(1, { mktPrice: null })]] })
  const raw = await fetchIbSnapshot(source, {}, undefined, f.deps)
  const normalized = assertSnapshotContract(raw, { complete: true, warning: /^PRICE_UNAVAILABLE: IBKR:1/ })
  assert.equal(normalized.holdings[0].manualPrice, null)
})
test('contract: IB missing cost imports null; a failed ledger call still fails closed', async () => {
  const raw = await fetchIbSnapshot(source, {}, undefined, fixture({ pages: [[stock(1, { avgCost: null })]] }).deps)
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.equal(normalized.holdings[0].avgCost, null)
  const failing = { ...fixture().deps, request: async (url) => {
    const path = new URL(url).pathname
    if (path.endsWith('/accounts')) return [account]
    if (path.endsWith('/ledger')) throw new Error('ledger down')
    return []
  } }
  await assert.rejects(fetchIbSnapshot(source, {}, undefined, failing), /request failed/)
})
