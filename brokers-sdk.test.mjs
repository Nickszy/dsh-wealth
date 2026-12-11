import test from 'node:test'
import assert from 'node:assert/strict'
import { BROKER_SDK_VERSIONS, listFutuAccounts, fetchFutuSnapshot, listLongbridgeAccounts, fetchLongbridgeSnapshot } from './brokers-sdk.mjs'
import { assertSnapshotContract, assertNoCrossCurrencySum } from './snapshot-contract.mjs'
import { normalizeSnapshot } from './snapshot-schema.mjs'

const ID = '18446744073709551610'
const futuSource = { host: '127.0.0.1', port: 33333, tls: false, brokerAccountId: ID, tradeEnvironment: 'REAL', tradeMarket: 'HK', currency: 'HKD' }
const lbSecrets = { appKey: 'fixture-key', appSecret: 'fixture-secret', accessToken: 'fixture-token' }
const D = (s) => ({ toString: () => s, valueOf: () => { throw new Error('Decimal valueOf forbidden') } })
function futuFixture(changes = {}) {
  const calls = [], header = { trdEnv: 1, accID: { toString: () => ID }, trdMarket: 1 }
  const data = {
    GetAccList: { accList: [{ accID: { toString: () => ID }, trdEnv: 1, trdMarketAuthList: [1], cardNum: 'Account' }] },
    GetPositionList: { header, positionList: [{ positionSide: 0, code: '00700', name: 'Tencent', qty: 10, costPrice: 200, price: 300, currency: 1, secMarket: 1 }] },
    GetFunds: { header, funds: { totalAssets: 3500, cash: 500, currency: 1, debtCash: 0, cashInfoList: [{ currency: 1, cash: 400 }, { currency: 2, cash: 100 }] } },
    ...changes,
  }
  const client = {
    start(...args) { calls.push(['start', args]); queueMicrotask(() => this.onlogin?.(true, 'ok')) },
    stop() { calls.push(['stop']) },
    websock: { close() { calls.push(['close']) } },
  }
  for (const name of Object.keys(data)) client[name] = async (request) => { calls.push([name, request]); const val = data[name]; if (val instanceof Error) throw val; return { retType: 0, s2c: val } }
  return { client, calls, data, deps: { createFutuClient: () => client, now: () => 0 } }
}
function longbridgeFixture() {
  const calls = [], data = {
    stockPositions: { channels: [{ accountChannel: 'cash', positions: [{ symbol: 'AAPL.US', symbolName: 'Apple', market: 1, currency: 'USD', quantity: D('2.5'), costPrice: D('110.25') }] }] },
    fundPositions: { channels: [{ accountChannel: 'cash', positions: [{ symbol: 'HK00001234', symbolName: 'Fund', currency: 'HKD', holdingUnits: D('3'), costNetAssetValue: D('1.2'), currentNetAssetValue: D('1.5') }] }] },
    accountBalance: [{ currency: 'HKD', totalCash: D('9999'), netAssets: D('999999'), marginCall: D('0'), cashInfos: [{ currency: 'HKD', availableCash: D('100'), frozenCash: D('20'), settlingCash: D('-10'), withdrawCash: D('50') }, { currency: 'USD', availableCash: D('40'), frozenCash: D('1'), settlingCash: D('2'), withdrawCash: D('30') }] }],
  }
  const ctx = { close() { calls.push('close') } }
  for (const name of Object.keys(data)) ctx[name] = async () => { calls.push(name); if (data[name] instanceof Error) throw data[name]; return data[name] }
  return { ctx, calls, data, deps: { createLongbridgeContext: (secrets) => { assert.deepEqual(secrets, lbSecrets); return ctx }, now: () => 0 } }
}

test('pins inspected official package versions', () => assert.deepEqual(BROKER_SDK_VERSIONS, { 'futu-api': '10.12.7208', longport: '4.3.7' }))
test('Futu lists lossless uint64 IDs and always closes socket', async () => {
  const f = futuFixture(), out = await listFutuAccounts(futuSource, {}, undefined, f.deps)
  assert.equal(out.accounts[0].id, ID)
  assert.deepEqual(f.calls.find(([n]) => n === 'GetAccList')[1], { c2s: { userID: 0 } })
  assert.deepEqual(f.calls.slice(-2).map(([n]) => n), ['stop', 'close'])
})
test('Futu snapshot uses selected headers and native cash, never totalAssets as holding', async () => {
  const f = futuFixture(), out = await fetchFutuSnapshot(futuSource, { websocketKey: 'fixture' }, undefined, f.deps)
  assert.deepEqual(out.holdings[0], { symbol: '00700', name: 'Tencent', market: 'HK', assetClass: 'stock', currency: 'HKD', qty: 10, avgCost: 200, manualPrice: 300 })
  assert.deepEqual(out.holdings.slice(1).map((h) => [h.currency, h.qty]), [['HKD', 400], ['USD', 100]])
  assert.equal(out.sourceTotals.totalAsset, 3500)
  assert.deepEqual(out.coverage, { stock: 'full', cash: 'full' })
  assert.equal('complete' in out, false)
  assert.equal(out.queriedAt, '1970-01-01T00:00:00.000Z')
  assert.equal(out.quoteDate, null)
  assert.equal(out.uploadedAt, null)
  assert.deepEqual(f.calls.find(([n]) => n === 'GetFunds')[1].c2s, { header: { trdEnv: 1, accID: ID, trdMarket: 1 }, currency: 1 })
  assert.ok(f.calls.every(([n]) => ['start', 'GetAccList', 'GetPositionList', 'GetFunds', 'stop', 'close'].includes(n)))
})
test('Futu requires explicit ID, rejects unsafe numeric ID and currency guessing', async () => {
  for (const patch of [{ brokerAccountId: undefined }, { brokerAccountId: Number(ID) }, { currency: undefined }, { currency: 'CNY' }, { tradeEnvironment: undefined }]) {
    const f = futuFixture()
    await assert.rejects(fetchFutuSnapshot({ ...futuSource, ...patch }, {}, undefined, f.deps))
    assert.equal(f.calls.length, 0)
  }
})
test('Futu validates account selection and response header', async () => {
  const f = futuFixture(); f.data.GetPositionList.header = { trdEnv: 1, accID: '1', trdMarket: 1 }
  await assert.rejects(fetchFutuSnapshot(futuSource, {}, undefined, f.deps), /does not match/)
  assert.equal(f.calls.at(-1)[0], 'close')
  const g = futuFixture(); g.data.GetAccList.accList[0].trdEnv = 0
  await assert.rejects(fetchFutuSnapshot(futuSource, {}, undefined, g.deps), /not authorized/)
})
test('Futu missing or explicitly invalid cost imports the row with null avgCost', async () => {
  for (const mode of ['missing', 'invalid', 'null']) {
    const f = futuFixture(), p = f.data.GetPositionList.positionList[0]
    if (mode === 'missing') delete p.costPrice
    if (mode === 'invalid') p.costPriceValid = false
    if (mode === 'null') p.costPrice = null
    const normalized = assertSnapshotContract(await fetchFutuSnapshot(futuSource, {}, undefined, f.deps), { complete: true })
    assert.equal(normalized.holdings[0].avgCost, null)
    assert.equal(normalized.holdings[0].qty, 10)
    assert.equal(f.calls.at(-1)[0], 'close')
  }
})
test('Futu rejects shorts, unknown currencies and duplicate cash (debtCash alone no longer rejects)', async () => {
  for (const mutate of [f => { f.data.GetPositionList.positionList[0].positionSide = 1 }, f => { f.data.GetPositionList.positionList[0].currency = 99 }, f => { f.data.GetFunds.funds.cashInfoList.push({ currency: 1, cash: 1 }) }]) {
    const f = futuFixture(); mutate(f)
    await assert.rejects(fetchFutuSnapshot(futuSource, {}, undefined, f.deps))
  }
})
test('Futu native: margin debt shows as negative native cash with standard totals', async () => {
  const f = futuFixture()
  f.data.GetFunds.funds.debtCash = 158.23
  f.data.GetFunds.funds.cashInfoList = [{ currency: 1, cash: 400 }, { currency: 2, cash: -158.23 }]
  const out = await fetchFutuSnapshot(futuSource, {}, undefined, f.deps)
  assert.deepEqual(out.holdings.filter(h => h.assetClass === 'cash').map(h => [h.currency, h.qty]), [['HKD', 400], ['USD', -158.23]])
  assert.deepEqual(out.sourceTotals.marginDebtByCurrency, { USD: -158.23 })
  assert.equal(out.sourceTotals.netLiquidation, 3500)
  assert.equal(out.sourceTotals.currency, 'HKD')
  assert.ok(out.warnings.some(w => (w.code || w) === 'NEGATIVE_CASH_INCLUDED'))
  assertSnapshotContract(out)
})
test('Futu native: debtCash without any negative cash row warns instead of silently dropping the liability', async () => {
  const f = futuFixture()
  f.data.GetFunds.funds.debtCash = 158.23
  // cashInfoList 保持默认全正（400 HKD + 100 USD）：汇总的负债无处摊入逐币种明细。
  const out = await fetchFutuSnapshot(futuSource, {}, undefined, f.deps)
  assert.ok(out.holdings.filter(h => h.assetClass === 'cash').every(h => h.qty > 0), '不合成猜测币种的负现金行（避免双计）')
  assert.ok(out.warnings.some(w => (w.code || w) === 'FUTU_DEBT_CASH_UNMAPPED'), JSON.stringify(out.warnings))
  assert.equal(out.sourceTotals.marginDebtByCurrency, undefined)
  assert.equal(out.sourceTotals.netLiquidation, 3500, 'netLiquidation 仍采用券商 totalAssets')
  assertSnapshotContract(out)
})
test('Futu missing cash details on multi-market account prevents pruning', async () => {
  const f = futuFixture(); f.data.GetAccList.accList[0].trdMarketAuthList = [1, 2]; delete f.data.GetFunds.funds.cashInfoList
  const out = await fetchFutuSnapshot(futuSource, {}, undefined, f.deps)
  assert.equal(out.coverage.cash, 'partial')
  assertSnapshotContract(out, { complete: false })
  assert.match(out.warnings.join(), /CASH_UNAVAILABLE/)
})
test('Futu API failures degrade without leaking response messages; handshake failures redact and close', async () => {
  const f = futuFixture({ GetPositionList: new Error('credential-secret') })
  const out = await fetchFutuSnapshot(futuSource, {}, undefined, f.deps)
  assert.equal(out.coverage.stock, 'failed')
  assert.ok(!JSON.stringify(out.warnings).includes('credential-secret'))
  assert.equal(f.calls.at(-1)[0], 'close')
  const g = futuFixture(); g.client.start = function () { queueMicrotask(() => this.onlogin(false, 'credential-secret')) }
  await assert.rejects(listFutuAccounts(futuSource, {}, undefined, g.deps), /handshake failed/)
  assert.equal(g.calls.at(-1)[0], 'close')
})
test('Futu timeout and external cancellation close transport', async () => {
  const f = futuFixture(); f.client.GetAccList = () => new Promise(() => {})
  await assert.rejects(listFutuAccounts(futuSource, {}, undefined, { ...f.deps, timeoutMs: 10 }), /timed out/)
  assert.equal(f.calls.at(-1)[0], 'close')
  const g = futuFixture(), controller = new AbortController(); g.client.start = () => { controller.abort(new Error('request aborted')) }
  await assert.rejects(listFutuAccounts(futuSource, {}, controller.signal, g.deps), /aborted/)
  assert.equal(g.calls.at(-1)[0], 'close')
})
test('Longbridge normalizes Decimal positions, NAV and native cash without converted totals', async () => {
  const f = longbridgeFixture(), out = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  assert.deepEqual(out.holdings.map(h => [h.symbol, h.qty, h.avgCost, h.manualPrice]), [['AAPL.US', 2.5, 110.25, null], ['HK00001234', 3, 1.2, 1.5], ['CASH:HKD', 110, 1, 1], ['CASH:USD', 43, 1, 1]])
  assert.equal(out.holdings[0].market, 'US')
  assert.equal(out.holdings[1].market, 'FUND')
  assert.deepEqual(out.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  assert.equal('complete' in out, false)
  assert.equal(out.quoteDate, null)
  assert.match(normalizeSnapshot(out).warnings.join(), /cost estimate/)
  assert.deepEqual(f.calls, ['stockPositions', 'fundPositions', 'accountBalance', 'close'])
})
// 回归：长桥原生快照的「stockPositions 不返回现价」只是估值口径提示，不能把
// 「三段全 full」的数据标成部分成功。同一快照里 QUOTE_DATE_UNAVAILABLE 也必须是 info。
test('Longbridge native stockPositions quote notice is info: coverage all-full stays an ok run', async () => {
  const f = longbridgeFixture(), raw = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  const normalized = normalizeSnapshot(raw)
  assert.deepEqual(normalized.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  assert.equal(normalized.complete, true)
  assert.deepEqual(normalized.warningDetails.filter(d => d.severity !== 'info'), [], 'no degraded warning may survive a fully covered snapshot')
  assert.deepEqual(normalized.warningDetails.map(d => [d.code, d.severity]), [['QUOTE_DATE_UNAVAILABLE', 'info'], ['PRICE_UNAVAILABLE', 'info']])
  assert.doesNotMatch(normalized.warnings.join(), /\[object Object\]/)
  assert.deepEqual(f.calls, ['stockPositions', 'fundPositions', 'accountBalance', 'close'])
})
test('Longbridge native keeps holdings with cost-estimate valuation when stockPositions has no quote', async () => {
  const f = longbridgeFixture(), raw = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  const stock = raw.holdings.find(h => h.symbol === 'AAPL.US')
  assert.equal(stock.manualPrice, null)
  assert.equal(stock.avgCost, 110.25, 'the row still imports with its cost so the ledger can value it')
  assert.equal(stock.qty, 2.5)
  assert.equal(raw.coverage.stock, 'full')
  // 提示只在「本轮有持仓没有现价」时出现：没有股票持仓（例如当日已清仓）时不再出现。
  const empty = longbridgeFixture()
  empty.data.stockPositions.channels[0].positions = []
  const again = normalizeSnapshot(await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, empty.deps))
  assert.deepEqual(again.warningDetails.map(d => d.code), ['QUOTE_DATE_UNAVAILABLE'])
  assert.deepEqual(again.coverage, { stock: 'full', fund: 'full', cash: 'full' })
})
test('Longbridge lists explicit accountChannels and rejects ambiguous cash scope', async () => {
  const f = longbridgeFixture(); f.data.stockPositions.channels.push({ accountChannel: 'margin', positions: [] })
  const result = await listLongbridgeAccounts({}, lbSecrets, undefined, f.deps)
  assert.deepEqual(result.accounts.map(a => a.id), ['cash', 'margin'])
  await assert.rejects(fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps), /Ambiguous/)
  await assert.rejects(fetchLongbridgeSnapshot({ brokerAccountId: 'wrong' }, lbSecrets, undefined, f.deps), /not returned/)
  await assert.rejects(fetchLongbridgeSnapshot({}, lbSecrets, undefined, f.deps), /brokerAccountId/)
})
test('Longbridge duplicate reporting currency balances do not duplicate native cash', async () => {
  const f = longbridgeFixture(); f.data.accountBalance.push({ ...f.data.accountBalance[0], currency: 'USD' })
  const out = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  assert.equal(out.holdings.filter(h => h.assetClass === 'cash').length, 2)
})
test('Longbridge malformed and unsupported fields reject entire snapshot', async () => {
  for (const mutate of [f => { f.data.stockPositions.channels[0].positions[0].quantity = D('-1') }, f => { f.data.stockPositions.channels[0].positions[0].market = 0 }, f => { f.data.stockPositions.channels[0].positions[0].currency = '' }, f => { f.data.fundPositions.channels[0].positions[0].holdingUnits = D('NaN') }]) {
    const f = longbridgeFixture(); mutate(f)
    await assert.rejects(fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps))
    assert.equal(f.calls.at(-1), 'close')
  }
})
test('Longbridge native: margin account reads negative native cash instead of rejecting', async () => {
  const f = longbridgeFixture()
  f.data.accountBalance[0].marginCall = D('1')
  f.data.accountBalance[0].cashInfos[0].availableCash = D('-30') // -30 + 20 frozen - 10 settling = -20 HKD
  const out = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  assert.deepEqual(out.holdings.filter(h => h.assetClass === 'cash').map(h => [h.currency, h.qty]), [['HKD', -20], ['USD', 43]])
  assert.deepEqual(out.sourceTotals.marginDebtByCurrency, { HKD: -20 })
  assert.equal(out.sourceTotals.netLiquidation, 999999)
  assert.equal(out.sourceTotals.currency, 'HKD')
  assert.ok(out.warnings.some(w => (w.code || w) === 'NEGATIVE_CASH_INCLUDED'))
  assertSnapshotContract(out)
})
test('Longbridge missing cash is partial and does not fabricate cash', async () => {
  const f = longbridgeFixture(); f.data.accountBalance[0].cashInfos = []
  const out = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  assert.equal(out.coverage.cash, 'partial')
  assertSnapshotContract(out, { complete: false })
  assert.equal(out.holdings.length, 2)
})
test('Longbridge timeout and sanitized API errors release context', async () => {
  const f = longbridgeFixture(); f.ctx.stockPositions = () => new Promise(() => {})
  await assert.rejects(fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, { ...f.deps, timeoutMs: 10 }), /timed out/)
  assert.equal(f.calls.at(-1), 'close')
  const g = longbridgeFixture(); g.data.accountBalance = new Error('fixture-token')
  const out = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, g.deps)
  assert.equal(out.coverage.cash, 'failed')
  assert.ok(!JSON.stringify(out.warnings).includes('fixture-token'))
  assert.equal(g.calls.at(-1), 'close')
})
test('auth failures propagate instead of degrading to a misleading partial snapshot', async () => {
  const f = longbridgeFixture(); f.data.stockPositions = new Error('401 unauthorized')
  await assert.rejects(fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps), /认证或授权可能已失效/)
  const g = futuFixture({ GetPositionList: new Error('token expired') })
  await assert.rejects(fetchFutuSnapshot(futuSource, {}, undefined, g.deps), /授权可能已失效/)
  // 普通失败仍然降级对应分段，不会因为提示文案变化而整体报错
  const h = futuFixture({ GetPositionList: new Error('credential-secret') })
  const out = await fetchFutuSnapshot(futuSource, {}, undefined, h.deps)
  assert.equal(out.coverage.stock, 'failed')
})
test('dynamic SDK loader reports pinned installation guidance, no secrets in errors', async () => {
  await assert.rejects(listFutuAccounts(futuSource, {}, undefined, { loadSdk() { throw new Error('secret') } }), /install futu-api@10.12.7208/)
  await assert.rejects(fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, { loadSdk() { throw new Error('fixture-token') } }), /install longport@4.3.7/)
})
test('Futu cleanup clears SDK request timers and rejects pending requests', async () => {
  const f = futuFixture(), reasons = []
  const timer = setTimeout(() => assert.fail('pending timer leaked'), 1000)
  f.client.websock.promisePool = { one: { timer, reject(reason) { reasons.push(reason.message) } } }
  await listFutuAccounts(futuSource, {}, undefined, f.deps)
  assert.deepEqual(reasons, ['Futu request closed'])
})
test('Futu preserves Shanghai/Shenzhen identity and offshore currency', async () => {
  const f = futuFixture(), p = f.data.GetPositionList.positionList[0]
  f.data.GetAccList.accList[0].trdMarketAuthList = [3]
  f.data.GetPositionList.header.trdMarket = 3
  f.data.GetFunds.funds.currency = 3
  p.secMarket = 31; p.currency = 3; p.code = '600000'
  const out = await fetchFutuSnapshot({ ...futuSource, tradeMarket: 'CN', currency: 'CNH' }, {}, undefined, f.deps)
  assert.equal(out.holdings[0].market, 'CN')
  assert.equal(out.holdings[0].currency, 'CNH')
})
test('pre-aborted requests create no SDK clients', async () => {
  const controller = new AbortController(); controller.abort(new Error('request aborted'))
  let calls = 0
  await assert.rejects(listFutuAccounts(futuSource, {}, controller.signal, { createFutuClient() { calls++; } }), /aborted/)
  await assert.rejects(fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, controller.signal, { createLongbridgeContext() { calls++; } }), /aborted/)
  assert.equal(calls, 0)
})
test('late SDK factory resolutions release resources after timeout', async () => {
  const f = futuFixture(), g = longbridgeFixture()
  let resolveFutu, resolveLongbridge
  const fp = listFutuAccounts(futuSource, {}, undefined, { timeoutMs: 5, createFutuClient: () => new Promise(resolve => { resolveFutu = resolve }) })
  await assert.rejects(fp, /timed out/)
  resolveFutu(f.client)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.calls.map(([n]) => n), ['stop', 'close'])
  const lp = fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, { timeoutMs: 5, createLongbridgeContext: () => new Promise(resolve => { resolveLongbridge = resolve }) })
  await assert.rejects(lp, /timed out/)
  resolveLongbridge(g.ctx)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(g.calls, ['close'])
})
test('official Longport loader uses fromApikey and never environment auth or quotes', async () => {
  const f = longbridgeFixture(), args = []
  const deps = { now: () => 0, loadSdk: async name => { assert.equal(name, 'longport'); return { Config: { fromApikey(...v) { args.push(v); return 'config' } }, TradeContext: { new(c) { assert.equal(c, 'config'); return f.ctx } } } } }
  await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, deps)
  assert.deepEqual(args, [['fixture-key', 'fixture-secret', 'fixture-token']])
})

// ---- 快照契约（P0-C）----
test('contract: Futu snapshot passes the shared contract and never sums cash across currencies', async () => {
  const f = futuFixture(), raw = await fetchFutuSnapshot(futuSource, {}, undefined, f.deps)
  const normalized = assertSnapshotContract(raw, { complete: true, severity: { QUOTE_TIME_UNAVAILABLE: 'info' } })
  assert.equal(normalized.sourceTotals.totalAsset, 3500)
  assert.deepEqual(normalized.holdings.filter(h => h.assetClass === 'cash').map(h => [h.currency, h.qty]).sort(), [['HKD', 400], ['USD', 100]])
  assertNoCrossCurrencySum(raw, ['cash'])
})
test('contract: Futu missing price stays complete, warns and keeps manualPrice null', async () => {
  const f = futuFixture(); delete f.data.GetPositionList.positionList[0].price
  const raw = await fetchFutuSnapshot(futuSource, {}, undefined, f.deps)
  const normalized = assertSnapshotContract(raw, { complete: true, warning: /^PRICE_UNAVAILABLE:00700/ })
  assert.equal(normalized.holdings[0].manualPrice, null)
})
test('contract: Futu missing cash details marks coverage incomplete', async () => {
  const f = futuFixture(); delete f.data.GetFunds.funds.cashInfoList
  const raw = await fetchFutuSnapshot(futuSource, {}, undefined, f.deps)
  assertSnapshotContract(raw, { complete: false, warning: /CASH_UNAVAILABLE/ })
  assert.equal(raw.coverage.cash, 'partial')
  assert.equal(raw.holdings.filter(h => h.assetClass === 'cash').length, 0)
})
test('contract: Futu missing cost imports null and a failed funds call degrades cash only', async () => {
  const missingCost = futuFixture(); delete missingCost.data.GetPositionList.positionList[0].costPrice
  const normalized = assertSnapshotContract(await fetchFutuSnapshot(futuSource, {}, undefined, missingCost.deps), { complete: true })
  assert.equal(normalized.holdings[0].avgCost, null)
  const fundsDown = futuFixture({ GetFunds: new Error('down') })
  const raw = await fetchFutuSnapshot(futuSource, {}, undefined, fundsDown.deps)
  assertSnapshotContract(raw, { complete: false, warning: /CASH_UNAVAILABLE/ })
  assert.deepEqual(raw.coverage, { stock: 'full', cash: 'failed' })
  assert.deepEqual(raw.holdings.map(h => [h.symbol, h.qty]), [['00700', 10]])
})
test('contract: Futu positions call failure degrades stock only and keeps cash', async () => {
  const f = futuFixture({ GetPositionList: new Error('down') })
  const raw = await fetchFutuSnapshot(futuSource, {}, undefined, f.deps)
  assertSnapshotContract(raw, { complete: false })
  assert.deepEqual(raw.coverage, { stock: 'failed', cash: 'full' })
  assert.deepEqual(raw.holdings.map(h => [h.currency, h.qty]), [['HKD', 400], ['USD', 100]])
})
test('contract: Longbridge snapshot passes the shared contract with multi-currency cash', async () => {
  const f = longbridgeFixture(), raw = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  assert.deepEqual(raw.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  const normalized = assertSnapshotContract(raw, { complete: true, severity: { QUOTE_DATE_UNAVAILABLE: 'info' } })
  assert.deepEqual(normalized.holdings.filter(h => h.assetClass === 'cash').map(h => [h.currency, h.qty]).sort(), [['HKD', 110], ['USD', 43]])
  assertNoCrossCurrencySum(raw, ['cash'])
})
test('contract: Longbridge missing NAV stays complete and warns', async () => {
  const f = longbridgeFixture(); f.data.fundPositions.channels[0].positions[0].currentNetAssetValue = null
  const raw = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  const normalized = assertSnapshotContract(raw, { complete: true, warning: /^PRICE_UNAVAILABLE:HK00001234/ })
  assert.equal(normalized.holdings.find(h => h.symbol === 'HK00001234').manualPrice, null)
})
test('contract: Longbridge missing cash details marks coverage incomplete', async () => {
  const f = longbridgeFixture(); f.data.accountBalance[0].cashInfos = []
  const raw = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  assertSnapshotContract(raw, { complete: false, warning: /CASH_UNAVAILABLE/ })
  assert.equal(raw.coverage.cash, 'partial')
  assert.equal(raw.holdings.filter(h => h.assetClass === 'cash').length, 0)
})
test('contract: Longbridge missing cost imports null and a failed balance call degrades cash only', async () => {
  const missingCost = longbridgeFixture(); missingCost.data.stockPositions.channels[0].positions[0].costPrice = null
  const normalized = assertSnapshotContract(await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, missingCost.deps), { complete: true })
  assert.equal(normalized.holdings[0].avgCost, null)
  const balanceDown = longbridgeFixture(); balanceDown.data.accountBalance = new Error('down')
  const raw = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, balanceDown.deps)
  assertSnapshotContract(raw, { complete: false, warning: /CASH_UNAVAILABLE/ })
  assert.deepEqual(raw.coverage, { stock: 'full', fund: 'full', cash: 'failed' })
  assert.equal(raw.holdings.filter(h => h.assetClass === 'cash').length, 0)
  assert.equal(raw.holdings.length, 2)
})
test('contract: Longbridge stock call failure degrades stock only and keeps fund/cash', async () => {
  const f = longbridgeFixture(); f.data.stockPositions = new Error('down')
  const raw = await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps)
  assertSnapshotContract(raw, { complete: false })
  assert.deepEqual(raw.coverage, { stock: 'failed', fund: 'full', cash: 'full' })
  assert.deepEqual(raw.holdings.map(h => h.symbol), ['HK00001234', 'CASH:HKD', 'CASH:USD'])
})
test('contract: Longbridge missing fund cost imports null without dropping coverage', async () => {
  const f = longbridgeFixture(); f.data.fundPositions.channels[0].positions[0].costNetAssetValue = null
  const normalized = assertSnapshotContract(await fetchLongbridgeSnapshot({ brokerAccountId: 'cash' }, lbSecrets, undefined, f.deps), { complete: true })
  assert.equal(normalized.holdings.find(h => h.symbol === 'HK00001234').avgCost, null)
})
