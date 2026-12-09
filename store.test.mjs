import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolate all persistence tests from the user's real ledger before importing the store.
const directory = mkdtempSync(join(tmpdir(), 'dsh-ledger-test-'))
process.env.DSH_PORTFOLIO_DIR = directory
const { applyOp, summarize, load, save, findInstrumentByIdentity, DATA_FILE } = await import('./store.mjs')
test.after(() => rmSync(directory, { recursive: true, force: true }))

function fixture() {
  return { version: 1, baseCurrency: 'CNY', fx: { CNY: 1, USD: 8, HKD: 1, EUR: 10 }, accounts: [{ id: 'a', name: 'Broker', currency: 'USD' }, { id: 'empty', name: 'Empty', currency: 'CNY' }], instruments: [], holdings: [], trades: [], snapshots: [] }
}
function holding(db, extra = {}) {
  return applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'TEST', market: 'US', qty: 10, avgCost: 2, manualPrice: 3, ...extra }).holding
}
function trade(db, extra = {}) {
  return { accountId: 'a', symbol: 'TEST', market: 'US', side: 'buy', qty: 2, price: 5, date: '2026-11-06', ...extra }
}
function bad(db, op, payload) {
  assert.throws(() => applyOp(db, op, payload), (e) => e.code === 'bad-request')
}

test('base.set rebases every known FX including old base, preserving relative valuations', () => {
  const db = fixture()
  holding(db)
  const before = summarize(db).totalValueBase
  const result = applyOp(db, 'base.set', { currency: 'usd' })
  assert.deepEqual(result.fx, { CNY: 0.125, USD: 1, HKD: 0.125, EUR: 1.25 })
  assert.equal(summarize(db).totalValueBase, before / 8)
  applyOp(db, 'base.set', { currency: 'CNY' })
  assert.deepEqual(db.fx, fixture().fx)
})

test('base.set rejects missing/invalid FX without changing base or rates', () => {
  for (const target of ['', 'JPY', 'EUR']) {
    const db = fixture()
    if (target === 'EUR') db.fx.HKD = 0
    const before = structuredClone(db)
    bad(db, 'base.set', { currency: target })
    assert.deepEqual(db, before)
  }
  const db = fixture()
  bad(db, 'fx.set', { currency: 'CNY', rate: 2 })
  bad(db, 'fx.set', { rate: 2 })
})

test('summary excludes missing FX, includes empty accounts, and warns about cost-based estimates', () => {
  const db = fixture()
  holding(db, { symbol: 'FUND', assetClass: 'fund', manualPrice: null })
  const missing = holding(db, { symbol: 'JPYF', currency: 'JPY', assetClass: 'bond' })
  const summary = summarize(db)
  assert.equal(summary.totalValueBase, 160)
  assert.equal(summary.excludedCount, 1)
  assert.deepEqual(summary.excludedHoldings[0], { holdingId: missing.id, accountId: 'a', instrumentId: missing.instrumentId, currency: 'JPY', reason: 'missing-fx' })
  assert.ok(summary.warnings.some((w) => w.code === 'cost-estimate-price'))
  assert.equal(summary.accounts.find((a) => a.accountId === 'empty').valueBase, 0)
  assert.equal(summary.accounts.find((a) => a.accountId === 'a').excludedHoldings, 1)
  assert.equal(summary.assetClasses[0].assetClass, 'fund')
  assert.equal(summary.currencies[0].currency, 'USD')
  assert.equal(summary.assetClasses[0].weight, 1)
})

test('summary distributions reconcile to unrounded totals and use fractional weights', () => {
  const db = fixture()
  holding(db, { assetClass: 'etf' })
  holding(db, { symbol: 'BOND', assetClass: 'bond', currency: 'CNY', qty: 10, manualPrice: 8 })
  const summary = summarize(db)
  assert.equal(summary.totalValueBase, 320)
  assert.equal(summary.totalCostBase, 180)
  assert.equal(summary.totalPnlBase, 140)
  assert.equal(summary.assetClasses.find((a) => a.assetClass === 'etf').weight, 0.75)
  assert.equal(summary.currencies.find((c) => c.currency === 'CNY').valueBase, 80)
})

test('holding and price validation rejects invalid, blank, nonfinite and boolean inputs', () => {
  for (const value of ['', ' ', 'abc', Infinity, NaN, true, [], null]) {
    bad(fixture(), 'holding.upsert', { accountId: 'a', symbol: 'TEST', qty: value })
  }
  for (const value of ['', ' ', 'abc', Infinity, NaN, true, []]) {
    bad(fixture(), 'holding.upsert', { accountId: 'a', symbol: 'TEST', avgCost: value })
  }
  const db = fixture()
  const h = holding(db)
  for (const value of [-1, '', 'oops', Infinity, false]) bad(db, 'price.set', { holdingId: h.id, price: value })
  applyOp(db, 'price.set', { holdingId: h.id, price: 0 })
  assert.equal(summarize(db).totalValueBase, 0)
  applyOp(db, 'price.set', { holdingId: h.id, price: null })
  assert.equal(db.holdings[0].manualPrice, null)
})

// 数量对所有类别都允许负数：负 = 空头（现金则是融资负债），按真实值入库。
// 价格仍须非负；成交数量的正负由 trade.add 自己管，与 holding.upsert 无关。
test('holding.upsert accepts a negative quantity for every asset class, and keeps prices nonnegative', () => {
  const db = fixture()
  // 股票空头：负数量原样入库（不是拒绝，也不是取绝对值）。
  const short = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'SHORT', market: 'US', assetClass: 'stock', currency: 'USD', qty: -100, avgCost: 60, manualPrice: 50 }).holding
  assert.equal(short.qty, -100)
  assert.equal(db.instruments.find((i) => i.id === short.instrumentId).assetClass, 'stock')
  // 字符串写法同样入库。
  assert.equal(applyOp(db, 'holding.upsert', { holding: { id: short.id, accountId: 'a', instrumentId: short.instrumentId, qty: '-120' } }).holding.qty, -120)
  // 其它类别也一律接受（基金 / ETF / 债券 / 加密 / 现金）。
  for (const [symbol, assetClass] of [['F1', 'fund'], ['E1', 'etf'], ['B1', 'bond'], ['C1', 'crypto'], ['CASH:USD', 'cash']]) {
    const h = applyOp(db, 'holding.upsert', { accountId: 'a', symbol, market: assetClass === 'cash' ? 'CASH' : 'US', assetClass, currency: 'USD', qty: -5, avgCost: 1, manualPrice: 1 }).holding
    assert.equal(h.qty, -5, assetClass)
  }
  // 现金仍是「余额」：融资负债按真实负数入账。
  assert.equal(applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'CASH:USD', market: 'CASH', assetClass: 'cash', currency: 'USD', qty: -99.5, avgCost: 1, manualPrice: 1 }).holding.qty, -99.5)
  // import.holdings 走同一条 holding.upsert：批量导入的负数量（空头）同样入库。
  const imported = applyOp(db, 'import.holdings', { rows: [{ accountId: 'a', symbol: 'IMPORTED', market: 'US', qty: -7, avgCost: 2, manualPrice: 3 }] })
  assert.equal(imported.holdings[0].qty, -7)
  // 放宽的只是数量：负价格仍然拒绝（价格是「单价」，负号没有意义）。
  assert.throws(() => applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'BADPRICE', market: 'US', qty: 1, manualPrice: -1 }), (e) => e.code === 'bad-request' && /manualPrice 必须是有限非负数/.test(e.message))
  assert.throws(() => applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'BADQUOTE', market: 'US', qty: 1, quotePrice: -1 }), (e) => e.code === 'bad-request' && /quotePrice 必须是有限非负数/.test(e.message))
  // 交易数量不是余额：trade.add 仍然要求正数量（方向由 side 表达，用成交开空头不在本次范围）。
  const before = structuredClone(db)
  assert.throws(() => applyOp(db, 'trade.add', { accountId: 'a', symbol: 'SHORT', market: 'US', side: 'sell', qty: -5, price: 1, date: '2026-11-06' }), (e) => e.code === 'bad-request' && /qty 必须是有限正数/.test(e.message))
  assert.deepEqual(db, before)
})

test('summary values a short position as a real negative holding and never calls it an invalid valuation', () => {
  const db = fixture()
  const before = summarize(db)
  assert.equal(before.totalValueBase, 0)
  // 空头 100 股、现价 50、成本 60（夹具 1 USD = 8 CNY）：市值 −5000 USD = −40000 CNY、
  // 成本 −6000 USD = −48000 CNY、盈亏 +1000 USD = +8000 CNY（空头跌价赚钱）。
  const short = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'SHORT', market: 'US', assetClass: 'stock', currency: 'USD', qty: -100, avgCost: 60, manualPrice: 50 }).holding
  const summary = summarize(db)
  assert.equal(summary.totalValueBase, -40000)
  assert.equal(summary.totalCostBase, -48000)
  assert.equal(summary.totalPnlBase, 8000)
  assert.equal(summary.excludedCount, 0)
  assert.ok(!summary.warnings.some((w) => w.code === 'invalid-valuation'), JSON.stringify(summary.warnings))
  assert.equal(summary.holdingsWithoutCost, before.holdingsWithoutCost)
  assert.equal(summary.assetClasses.find((c) => c.assetClass === 'stock').valueBase, -40000)
  assert.equal(summary.currencies.find((c) => c.currency === 'USD').valueBase, -40000)
  assert.equal(summary.accounts.find((a) => a.accountId === 'a').valueBase, -40000)
  // 现金负数同理：99.5 美元的融资负债 → −796 CNY，成本同比为负、盈亏仍为 0。
  const cash = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'CASH:USD', market: 'CASH', assetClass: 'cash', currency: 'USD', qty: -99.5, avgCost: 1, manualPrice: 1 }).holding
  const withCash = summarize(db)
  assert.equal(withCash.totalValueBase, -40000 - 796)
  assert.equal(withCash.totalPnlBase, 8000)
  assert.equal(withCash.excludedCount, 0)
  // 现金不能触发「按成本估算现价」提示（它有真实单价 1），也没有「成本未知」。
  assert.ok(!withCash.warnings.some((w) => w.code === 'cost-estimate-price' && w.holdingId === cash.id))
  // 与多头混排：空头负债冲减总资产，多头照常计。
  applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'TEST', market: 'US', qty: 10, avgCost: 2, manualPrice: 3 })
  assert.equal(summarize(db).totalValueBase, -40000 - 796 + 240)
  // 旧账本里未归一的大写类别（assetClass: 'CASH'）同样按现金估值，不被当成 invalid-valuation。
  db.instruments.push({ id: 'INS_LEGACY_CASH', symbol: 'CASH:EUR', name: 'EUR cash', market: 'CASH', assetClass: 'CASH', currency: 'EUR', createdAt: '2026-01-01T00:00:00Z' })
  db.holdings.push({ id: 'POS_LEGACY', accountId: 'a', instrumentId: 'INS_LEGACY_CASH', qty: -2, avgCost: 1, currency: 'EUR', manualPrice: 1 })
  assert.equal(summarize(db).totalValueBase, -40000 - 796 + 240 - 20)
  db.holdings = db.holdings.filter((h) => h.id !== 'POS_LEGACY')
  // 只有非有限的数量才是 invalid-valuation（负数量是合法状态，不再是错误）。
  db.holdings.push({ id: 'POS_BAD', accountId: 'a', instrumentId: short.instrumentId, qty: Number.NaN, avgCost: 1, currency: 'USD', manualPrice: 1 })
  const broken = summarize(db)
  assert.deepEqual(broken.excludedHoldings.map((h) => [h.holdingId, h.reason]), [['POS_BAD', 'invalid-valuation']])
})

test('trade validates side, positive quantity, price, fee and date before recording', () => {
  for (const extra of [{ side: 'SELL' }, { side: null }, { qty: 0 }, { qty: -1 }, { qty: '' }, { qty: Infinity }, { price: -1 }, { price: true }, { fee: -1 }, { date: '2026-02-30' }]) {
    const db = fixture()
    bad(db, 'trade.add', trade(db, extra))
    assert.equal(db.trades.length, 0)
    assert.equal(db.holdings.length, 0)
  }
})

test('trade prevents oversells and currency mismatch, supports exact close and weighted average buys', () => {
  const db = fixture()
  holding(db)
  const before = structuredClone(db)
  bad(db, 'trade.add', trade(db, { side: 'sell', qty: 11 }))
  bad(db, 'trade.add', trade(db, { currency: 'CNY' }))
  assert.deepEqual(db, before)
  applyOp(db, 'trade.add', trade(db, { qty: 10, price: 4 }))
  assert.equal(db.holdings[0].qty, 20)
  assert.equal(db.holdings[0].avgCost, 3)
  applyOp(db, 'trade.add', trade(db, { side: 'sell', qty: 20 }))
  assert.equal(db.holdings[0].qty, 0)
  assert.equal(db.holdings[0].avgCost, 0)
})

test('snapshot plus historical trades does not double count; source/external IDs and fingerprints are idempotent', () => {
  const db = fixture()
  holding(db)
  const rows = [trade(db, { side: 'sell', qty: 100, externalId: '42' }), trade(db, { price: '7', qty: '3' })]
  const payload = { rows, applyHoldings: false, source: 'broker-csv' }
  const result = applyOp(db, 'import.trades', payload)
  assert.equal(result.imported, 2)
  assert.equal(result.skipped, 0)
  assert.equal(db.holdings[0].qty, 10)
  assert.equal(db.trades[0].appliedToHoldings, false)
  assert.equal(db.trades[0].source, 'broker-csv')
  const again = applyOp(db, 'import.trades', { ...payload, rows: [{ ...rows[0], price: 999 }, { ...rows[1], price: 7, qty: 3, note: 'changed note' }] })
  assert.equal(again.imported, 0)
  assert.equal(again.skipped, 2)
  assert.equal(db.trades.length, 2)
  assert.equal(applyOp(db, 'import.trades', { rows: [rows[0]], applyHoldings: false, source: 'other-broker' }).imported, 1)
})

test('default imports apply holdings once and failed batches commit no partial state', () => {
  const db = fixture()
  const rows = [trade(db)]
  applyOp(db, 'import.trades', { rows })
  applyOp(db, 'import.trades', { rows })
  assert.equal(db.holdings[0].qty, 2)
  const before = structuredClone(db)
  bad(db, 'import.trades', { rows: [trade(db, { price: 9 }), trade(db, { side: 'sell', qty: 99 })] })
  assert.deepEqual(db, before)
  // 数量为负是合法的空头，不会再让整批失败；真正无效的数量（非数字）才回滚整批。
  bad(db, 'import.holdings', { rows: [{ accountId: 'a', symbol: 'NEW', qty: 1 }, { accountId: 'a', symbol: 'BAD', qty: 'abc' }] })
  assert.deepEqual(db, before)
  bad(db, 'import.trades', { rows: [], applyHoldings: 'false' })
})

test('instrument metadata editing supports fund, etf, cash, bond and crypto', () => {
  const db = fixture()
  const h = holding(db)
  for (const cls of ['fund', 'etf', 'cash', 'bond', 'crypto']) {
    const { instrument } = applyOp(db, 'instrument.upsert', { id: h.instrumentId, name: 'Edited', assetClass: cls, market: 'us', currency: 'USD', note: 'metadata' })
    assert.equal(instrument.assetClass, cls)
    assert.equal(instrument.name, 'Edited')
    assert.equal(instrument.market, 'US')
    assert.equal(db.instruments.length, 1)
  }
  bad(db, 'instrument.upsert', { id: h.instrumentId, assetClass: 'not-supported' })
})

test('save persists daily currency-explicit snapshots; same-day saves upsert per currency and preserve history', () => {
  const db = fixture()
  holding(db)
  db.snapshots.push({ date: '2020-01-01', baseCurrency: 'CNY', totalValueBase: 123 })
  save(db)
  save(db)
  assert.equal(db.snapshots.length, 2)
  assert.equal(load().snapshots.at(-1).totalValueBase, 240)
  applyOp(db, 'base.set', { currency: 'USD' })
  save(db)
  const persisted = JSON.parse(readFileSync(DATA_FILE, 'utf8'))
  assert.equal(persisted.snapshots.length, 3)
  assert.equal(persisted.snapshots.at(-1).baseCurrency, 'USD')
  assert.equal(persisted.snapshots.at(-1).totalValueBase, 30)
  assert.equal(summarize(load()).history[0].baseCurrency, 'CNY')
  assert.equal(summarize(load()).history[0].totalValueBase, 123)
})

test('invalid legacy valuations are excluded with finite totals, including arithmetic overflow', () => {
  const db = fixture()
  const h = holding(db)
  h.manualPrice = Infinity
  assert.equal(summarize(db).excludedHoldings[0].reason, 'invalid-valuation')
  h.manualPrice = 1e308
  h.qty = 10
  assert.equal(summarize(db).totalValueBase, 0)
  h.manualPrice = 1e305
  h.qty = 1
  assert.ok(Number.isFinite(summarize(db).totalValueBase))
  const before = structuredClone(db)
  bad(db, 'trade.add', trade(db, { qty: 1e308, price: 100 }))
  assert.deepEqual(db, before)
})

test('instrument metadata rejection does not partially edit an existing instrument', () => {
  const db = fixture()
  const h = holding(db)
  const before = structuredClone(db)
  bad(db, 'instrument.upsert', { id: h.instrumentId, name: 'Partial change', currency: '' })
  assert.deepEqual(db, before)
  holding(db, { symbol: 'SECOND' })
  const beforeCollision = structuredClone(db)
  bad(db, 'instrument.upsert', { id: h.instrumentId, symbol: 'SECOND' })
  assert.deepEqual(db, beforeCollision)
})

test('historical import deduplication survives save/load', () => {
  const db = fixture()
  const request = { rows: [trade(db, { externalId: 'persistent' }), trade(db, { price: 6 })], source: 'statement', applyHoldings: false }
  applyOp(db, 'import.trades', request)
  save(db)
  const restored = load()
  const repeated = applyOp(restored, 'import.trades', request)
  assert.equal(repeated.skipped, 2)
  assert.equal(restored.trades.length, 2)
  assert.equal(restored.holdings.length, 0)
})

test('load does not inject default FX rates into an existing sparse ledger', () => {
  const db = fixture()
  db.fx = { CNY: 1 }
  save(db)
  assert.deepEqual(load().fx, { CNY: 1 })
})

test('instruments carry sector/style classification and the summary aggregates by them', () => {
  const db = fixture()
  holding(db, { symbol: 'MAOTAI', manualPrice: 3 })
  applyOp(db, 'instrument.upsert', { instrument: { symbol: 'MAOTAI', market: 'US', sector: '白酒', style: '价值' } })
  holding(db, { symbol: 'TECH', manualPrice: 3 })
  applyOp(db, 'instrument.upsert', { instrument: { symbol: 'TECH', market: 'US', sector: '半导体', style: 'growth' } })
  const summary = summarize(db)
  assert.deepEqual(summary.sectors.map((x) => [x.sector, x.valueBase]).sort(), [['半导体', 240], ['白酒', 240]])
  assert.deepEqual(summary.styles.map((x) => [x.style, x.valueBase]).sort(), [['growth', 240], ['value', 240]])
  bad(db, 'instrument.upsert', { instrument: { symbol: 'MAOTAI', market: 'US', style: '动量' } })
  bad(db, 'instrument.upsert', { instrument: { symbol: 'MAOTAI', market: 'US', sector: 'x'.repeat(25) } })
  // 未分类持仓归入「未分类」
  holding(db, { symbol: 'PLAIN', manualPrice: 3 })
  const unclassified = summarize(db)
  assert.equal(unclassified.sectors.find((x) => x.sector === '未分类').valueBase, 240)
})

test('historyEvent.add archives account flows without touching positions and dedupes by externalId', () => {
  const db = fixture()
  const first = applyOp(db, 'historyEvent.add', { accountId: 'a', kind: 'deposit', date: '2026-11-07', cashAmount: 10000, note: '转入', externalId: 'X-1' })
  assert.equal(first.event.archiveOnly, true)
  assert.equal(first.event.source, 'model')
  assert.ok(first.event.batchId)
  assert.equal(db.historyEvents.length, 1)
  assert.equal(db.holdings.length, 0)
  const repeated = applyOp(db, 'historyEvent.add', { accountId: 'a', kind: 'deposit', date: '2026-11-07', cashAmount: 10000, externalId: 'X-1' })
  assert.equal(repeated.duplicate, true)
  assert.equal(db.historyEvents.length, 1)
  bad(db, 'historyEvent.add', { accountId: 'a', kind: 'buy', date: '2026-11-07', cashAmount: 1 })
  bad(db, 'historyEvent.add', { accountId: 'a', kind: 'deposit', date: '2026-13-40', cashAmount: 1 })
  assert.throws(() => applyOp(db, 'historyEvent.add', { accountId: 'missing', kind: 'deposit', date: '2026-11-07', cashAmount: 1 }), (e) => e.code === 'not-found')
  bad(db, 'historyEvent.add', { accountId: 'a', kind: 'dividend', date: '2026-11-07', cashAmount: 'many' })
  save(db)
  const restored = load()
  assert.equal(restored.historyEvents.length, 1)
  assert.equal(restored.historyBatches[0].method, 'model')
  assert.ok(Array.isArray(restored.snapshots[0].sectors))
})

test('negative diluted avgCost is valid, valued, and survives later trades and save/load', () => {
  const db = fixture()
  applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'DILUTED', market: 'US', qty: 10, avgCost: -2, manualPrice: 3 })
  const summary = summarize(db)
  assert.equal(summary.excludedCount, 0)
  assert.equal(summary.totalValueBase, 240)
  assert.equal(summary.totalCostBase, -160)
  assert.equal(summary.totalPnlBase, 400)
  // 分红稀释后的负成本在后续成交中仍可用（加权平均）
  applyOp(db, 'trade.add', trade(db, { symbol: 'DILUTED', qty: 10, price: 4 }))
  assert.equal(db.holdings[0].avgCost, 1)
  save(db)
  const restored = load()
  const summaryAfter = summarize(restored)
  assert.equal(summaryAfter.excludedCount, 0)
  assert.ok(restored.holdings.some((h) => h.avgCost === 1))
  // 非有限成本仍然拒绝估值
  const broken = fixture()
  const h = applyOp(broken, 'holding.upsert', { accountId: 'a', symbol: 'BROKEN', market: 'US', qty: 10, avgCost: 2, manualPrice: 3 }).holding
  h.avgCost = Infinity
  assert.equal(summarize(broken).excludedHoldings[0].reason, 'invalid-valuation')
})

test('history events carry validated life-bill categories and can be recategorized', () => {
  const db = fixture()
  const { event } = applyOp(db, 'historyEvent.add', { accountId: 'a', kind: 'withdrawal', date: '2026-11-03', cashAmount: -86, category: 'food', note: '午餐' })
  assert.equal(event.category, 'food')
  bad(db, 'historyEvent.add', { accountId: 'a', kind: 'withdrawal', date: '2026-11-03', cashAmount: -1, category: 'grocery' })
  const updated = applyOp(db, 'historyEvent.update', { id: event.id, category: 'transport' })
  assert.equal(updated.event.category, 'transport')
  assert.equal(db.historyEvents[0].category, 'transport')
  applyOp(db, 'historyEvent.update', { id: event.id, note: '地铁' })
  assert.equal(db.historyEvents[0].note, '地铁')
  assert.equal(db.historyEvents[0].category, 'transport')
  applyOp(db, 'historyEvent.update', { id: event.id, category: null })
  assert.equal(db.historyEvents[0].category, undefined)
  assert.throws(() => applyOp(db, 'historyEvent.update', { id: 'missing', category: 'food' }), (e) => e.code === 'not-found')
  bad(db, 'historyEvent.update', { id: event.id, category: 'grocery' })
  save(db)
  assert.equal(load().historyEvents.length, 1)
})

test('bills.import archives batch flows with categories, dedupes and never guesses', () => {
  const db = fixture()
  const rows = [
    { date: '2026-11-03', time: '12:30:00', direction: 'out', amount: 86, category: 'food', note: '美团 · 外卖', externalId: 'wechat:1' },
    { date: '2026-11-04', direction: 'in', amount: 200, note: '还款', externalId: 'wechat:2' },
    { date: '2026-11-05', direction: 'none', amount: 1000, externalId: 'wechat:3' },
    { date: 'bad-date', direction: 'out', amount: 1 },
  ]
  const result = applyOp(db, 'bills.import', { accountId: 'a', provider: 'wechat', rows })
  assert.deepEqual([result.imported, result.duplicates, result.skipped], [2, 0, 2])
  assert.equal(db.historyEvents.length, 2)
  const [out, income] = db.historyEvents
  assert.deepEqual([out.kind, out.cashAmount, out.category, out.time, out.source], ['withdrawal', -86, 'food', '12:30:00', 'bill-import:wechat'])
  assert.deepEqual([income.kind, income.cashAmount, income.category], ['deposit', 200, undefined])
  assert.equal(db.historyBatches.at(-1).imported, 2)
  const again = applyOp(db, 'bills.import', { accountId: 'a', provider: 'wechat', rows })
  assert.deepEqual([again.imported, again.duplicates], [0, 2])
  bad(db, 'bills.import', { accountId: 'a', rows: [{ date: '2026-11-06', direction: 'out', amount: 1, category: 'grocery' }] })
  bad(db, 'bills.import', { accountId: 'a', rows: [] })
  assert.throws(() => applyOp(db, 'bills.import', { accountId: 'missing', rows: [{ date: '2026-11-06', direction: 'out', amount: 1 }] }), (e) => e.code === 'not-found')
  save(db)
  assert.equal(load().historyEvents.length, 2)
})

test('transfers.import archives bisected bank transfers, dedupes and keeps the scan cursor', () => {
  const db = fixture()
  const rows = [
    { date: '2026-01-05', direction: 'in', amount: 10000 },
    { date: '2026-06-02', direction: 'out', amount: 3000 },
    { date: 'nope', direction: 'in', amount: 1 },
  ]
  const result = applyOp(db, 'transfers.import', { accountId: 'a', rows, cursor: { coveredFrom: '2026-01-05', complete: false, scannedAt: '2026-11-08T12:00:00Z', requests: 42 } })
  assert.deepEqual([result.imported, result.duplicates, result.skipped], [2, 0, 1])
  const [deposit, withdrawal] = db.historyEvents
  assert.deepEqual([deposit.kind, deposit.cashAmount, deposit.source, deposit.externalId, deposit.archiveOnly], ['deposit', 10000, 'ths-asset-change', 'ths-ac:2026-01-05:in', true])
  assert.deepEqual([withdrawal.kind, withdrawal.cashAmount], ['withdrawal', -3000])
  assert.deepEqual(db.accounts[0].transferScan, { coveredFrom: '2026-01-05', complete: false, lastScannedAt: '2026-11-08T12:00:00Z', lastRequests: 42, lastImported: 2 })
  assert.equal(db.historyBatches.at(-1).method, 'transfer-scan')
  // 同一行再导入：externalId 去重；同日同向同金额的手工记录也跳过，避免重复计数。
  applyOp(db, 'historyEvent.add', { accountId: 'a', kind: 'deposit', date: '2026-03-10', cashAmount: 5000, note: '手工补录' })
  const again = applyOp(db, 'transfers.import', { accountId: 'a', rows: [...rows, { date: '2026-03-10', direction: 'in', amount: 5000 }], cursor: { coveredFrom: '2026-01-01', complete: true } })
  assert.deepEqual([again.imported, again.duplicates], [0, 3])
  // 游标只增不减：更早的 coveredFrom 保留，complete 一旦成立保持成立。
  assert.equal(db.accounts[0].transferScan.coveredFrom, '2026-01-01')
  assert.equal(db.accounts[0].transferScan.complete, true)
  assert.equal(db.historyEvents.filter(e => e.source === 'ths-asset-change').length, 2)
  bad(db, 'transfers.import', { accountId: 'a', rows: [] })
  assert.throws(() => applyOp(db, 'transfers.import', { accountId: 'missing', rows }), (e) => e.code === 'not-found')
})

test('instrument lookup is identity-aware so legacy spellings reuse the same record', () => {
  const db = fixture()
  const first = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: '02549', market: 'HK', qty: 4000, avgCost: 10, currency: 'HKD' }).holding
  const second = applyOp(db, 'holding.upsert', { accountId: 'empty', symbol: '2549.HK', market: 'HK', qty: 3500, avgCost: 9, currency: 'HKD' }).holding
  assert.equal(second.instrumentId, first.instrumentId)
  assert.equal(db.instruments.length, 1)
  assert.ok(db.instruments[0].symbol === '02549' || db.instruments[0].symbol === 'HK.02549')
})

test('summary reads duplicate instrument records under one identity', () => {
  const db = fixture()
  db.instruments.push(
    { id: 'IA', symbol: '02549', name: 'CAROTE', market: 'HK', assetClass: 'stock', currency: 'HKD', sector: '汽车', style: 'growth' },
    { id: 'IB', symbol: '2549.HK', name: 'CAROTE LTD', market: 'HK', assetClass: 'stock', currency: 'HKD', sector: '汽车', style: 'growth' })
  db.holdings.push(
    { id: 'H1', accountId: 'a', instrumentId: 'IA', qty: 4000, avgCost: 10, manualPrice: 12, currency: 'HKD' },
    { id: 'H2', accountId: 'empty', instrumentId: 'IB', qty: 3500, avgCost: 9, manualPrice: 12, currency: 'HKD' })
  const summary = summarize(db)
  assert.equal(summary.excludedCount, 0)
  // 两条记录都计入同一行业/风格口径，不因写法不同被拆开。
  assert.deepEqual(summary.sectors.map((s) => [s.sector, s.valueBase]), [['汽车', 7500 * 12 * 1]])
  assert.deepEqual(summary.styles.map((s) => [s.style, s.valueBase]), [['growth', 7500 * 12 * 1]])
})

test('instrument.merge repoints holdings across accounts and refuses same-account clashes', () => {
  const db = fixture()
  db.instruments.push(
    { id: 'IA', symbol: '02549', name: 'CAROTE', market: 'HK', assetClass: 'stock', currency: 'HKD' },
    { id: 'IB', symbol: '2549.HK', name: 'CAROTE LTD', market: 'HK', assetClass: 'stock', currency: 'HKD', sourceCodes: { futu: 'HK.02549' } })
  db.holdings.push(
    { id: 'H1', accountId: 'a', instrumentId: 'IA', qty: 4000, avgCost: 10, manualPrice: 12, currency: 'HKD' },
    { id: 'H2', accountId: 'empty', instrumentId: 'IB', qty: 3500, avgCost: 9, currency: 'HKD' })
  // 交易与归档流水同样引用 instrumentId，合并时必须一起迁移，否则引用悬空。
  db.trades.push({ id: 'T1', accountId: 'empty', instrumentId: 'IB', side: 'buy', qty: 100, price: 9, currency: 'HKD', date: '2026-01-02' })
  db.historyEvents = [{ id: 'E1', accountId: 'empty', kind: 'dividend', date: '2026-02-03', instrumentId: 'IB', cashAmount: 20, currency: 'HKD' }]
  const result = applyOp(db, 'instrument.merge', { keepId: 'IA', dropId: 'IB' })
  assert.equal(result.movedHoldings, 1)
  assert.equal(result.movedTrades, 1)
  assert.equal(result.movedEvents, 1)
  assert.equal(db.trades.find((t) => t.id === 'T1').instrumentId, 'IA')
  assert.equal(db.historyEvents.find((e) => e.id === 'E1').instrumentId, 'IA')
  assert.deepEqual(db.instruments.find((i) => i.id === 'IA').sourceCodes, { futu: 'HK.02549' })
  assert.equal(db.instruments.length, 1)
  assert.equal(db.holdings.find((h) => h.id === 'H2').instrumentId, 'IA')
  assert.equal(db.holdings.length, 2)
  // 同一账户已有同币种持仓：拒绝合并，避免数量被覆盖。
  db.instruments.push({ id: 'IB2', symbol: '2549.HK', name: 'CAROTE LTD', market: 'HK', assetClass: 'stock', currency: 'HKD' })
  db.holdings.push({ id: 'H3', accountId: 'a', instrumentId: 'IB2', qty: 1, currency: 'HKD' })
  assert.throws(() => applyOp(db, 'instrument.merge', { keepId: 'IA', dropId: 'IB2' }), (e) => e.code === 'bad-request')
})

test('instrument.confirm pins a pending identity, needs confirm:true and fills catalog dimensions', () => {
  const db = fixture()
  db.instruments.push({
    id: 'IX', symbol: '600519', name: '贵州茅台', market: 'CN', assetClass: 'fund', currency: 'CNY',
    verification: { status: 'pending', reason: '公开目录候选与快照声明的市场或类别不一致', candidates: [{ symbol: '600519', market: 'CN', name: '贵州茅台', securityType: 'A股' }] },
  })
  // 确认身份会影响全部持仓与流水：必须显式同意。
  bad(db, 'instrument.confirm', { id: 'IX', assetClass: 'stock' })
  bad(db, 'instrument.confirm', { id: 'IX', confirm: true, assetClass: 'unknown' })
  const result = applyOp(db, 'instrument.confirm', { id: 'IX', confirm: true, assetClass: 'stock', securityType: 'A股', fullName: '贵州茅台酒股份有限公司' })
  const confirmed = result.instrument
  assert.equal(confirmed.assetClass, 'stock')
  assert.equal(confirmed.securityType, 'A股')
  assert.equal(confirmed.fullName, '贵州茅台酒股份有限公司')
  assert.equal(confirmed.verification.status, 'verified')
  assert.equal(confirmed.verification.source, 'user')
  assert.equal(confirmed.verification.candidates, undefined, 'confirmation clears the pending candidates')
})

test('instrument.confirm merges into an existing instrument when the chosen identity collides', () => {
  const db = fixture()
  db.instruments.push(
    { id: 'KEEP', symbol: '02549', name: '卡罗特', market: 'HK', assetClass: 'stock', currency: 'HKD' },
    { id: 'PEND', symbol: '2549', name: 'CAROTE', market: 'HK', assetClass: 'stock', currency: 'HKD', verification: { status: 'pending' }, sourceCodes: { tencent: 'hk02549' } },
  )
  db.holdings.push(
    { id: 'H1', accountId: 'a', instrumentId: 'KEEP', qty: 100, currency: 'HKD' },
    { id: 'H2', accountId: 'empty', instrumentId: 'PEND', qty: 50, currency: 'HKD' },
  )
  db.trades.push({ id: 'T1', accountId: 'empty', instrumentId: 'PEND', side: 'buy', qty: 50, price: 9, currency: 'HKD', date: '2026-01-02' })
  const result = applyOp(db, 'instrument.confirm', { id: 'PEND', confirm: true, symbol: '02549', market: 'HK' })
  assert.equal(result.mergedInto, 'KEEP')
  assert.equal(result.movedHoldings, 1)
  assert.equal(result.movedTrades, 1)
  assert.equal(db.instruments.length, 1)
  assert.equal(db.instruments[0].id, 'KEEP')
  assert.equal(db.instruments[0].verification.status, 'verified')
  assert.deepEqual(db.instruments[0].sourceCodes, { tencent: 'hk02549' }, 'source codes follow the merged entry')
  assert.equal(db.holdings.find((h) => h.id === 'H2').instrumentId, 'KEEP')
})

test('confirming a pending fund into an existing stock records the fund identity as an alias', () => {
  const db = fixture()
  db.instruments.push(
    { id: 'STOCK', symbol: '000001', name: '平安银行', market: 'CN', assetClass: 'stock', currency: 'CNY' },
    { id: 'PEND', symbol: '000001', name: '待确认基金', market: 'CN', assetClass: 'fund', currency: 'CNY', verification: { status: 'pending' } },
  )
  db.holdings.push({ id: 'H2', accountId: 'empty', instrumentId: 'PEND', qty: 3, avgCost: 1.2, currency: 'CNY' })
  // 确认为已有股票档（类别一并改成 stock）→ 自动并账；被并条目的旧基金身份
  // 必须记为别名，否则下一次同步仍按它重建待确认。
  const result = applyOp(db, 'instrument.confirm', { id: 'PEND', confirm: true, assetClass: 'stock', name: '平安银行' })
  assert.equal(result.mergedInto, 'STOCK')
  assert.deepEqual(result.instrument.confirmedAliases, ['CN|000001|F'], 'the dropped fund identity is kept as an alias on the survivor')
  assert.equal(db.instruments.length, 1)
  assert.equal(findInstrumentByIdentity(db, { symbol: '000001', market: 'CN', assetClass: 'fund', matchAliases: true }).id, 'STOCK')
  assert.equal(db.holdings.find((h) => h.id === 'H2').instrumentId, 'STOCK')
})

test('holding.upsert with an id refuses to spill an edit onto a same-code sibling holding', () => {
  const db = fixture()
  const stock = applyOp(db, 'holding.upsert', { holding: { accountId: 'a', symbol: '000001', market: 'CN', assetClass: 'stock', qty: 100, avgCost: 10, currency: 'CNY' } }).holding
  const fund = applyOp(db, 'holding.upsert', { holding: { accountId: 'a', symbol: '000001', market: 'CN', assetClass: 'fund', qty: 3, avgCost: 1.2, currency: 'CNY' } }).holding
  // 编辑请求带原持仓 id，但身份解析到了另一只同代码标的：必须拒绝，而不是把基金改成 100 份。
  bad(db, 'holding.upsert', { holding: { id: stock.id, accountId: 'a', symbol: '000001', market: 'CN', assetClass: 'fund', qty: 100, avgCost: 10, currency: 'CNY' } })
  assert.equal(db.holdings.find((h) => h.id === fund.id).qty, 3, 'the fund holding is untouched')
  assert.equal(db.holdings.find((h) => h.id === stock.id).qty, 100)
})

test('instrument.confirm records the old identity as an alias that identity lookups can reuse', () => {
  const db = fixture()
  db.instruments.push({ id: 'INS_P', symbol: '000001', name: '000001', market: 'CN', assetClass: 'fund', currency: 'CNY', verification: { status: 'pending' } })
  // 券商把场外基金报成六位代码，用户确认它其实是平安银行（CN 股票）：
  // 基金身份与股票身份是分开的，下一次同步按旧身份只能靠别名找回。
  const result = applyOp(db, 'instrument.confirm', { id: 'INS_P', confirm: true, assetClass: 'stock', name: '平安银行' })
  assert.deepEqual(result.instrument.confirmedAliases, ['CN|000001|F'], 'the pre-confirmation identity is kept as an alias')
  // 同步入库路径（matchAliases）按旧身份命中；手工路径不受别名影响。
  assert.equal(findInstrumentByIdentity(db, { symbol: '000001', market: 'CN', assetClass: 'fund', matchAliases: true }).id, 'INS_P')
  assert.equal(findInstrumentByIdentity(db, { symbol: '000001', market: 'CN', assetClass: 'fund' }), undefined, 'without matchAliases the fund identity does not hit the stock entry')
  assert.equal(findInstrumentByIdentity(db, { symbol: '000001', market: 'CN', assetClass: 'stock' }).id, 'INS_P', 'manual stock entries still resolve normally')
  // 折叠只适用于 CN/FUND 市场：其他市场的同代码基金是另一个身份，不得借别名吸附。
  assert.equal(findInstrumentByIdentity(db, { symbol: '000001', market: 'SG', assetClass: 'fund', matchAliases: true }), undefined)
  // 合并时别名随迁到保留方。
  db.instruments.push({ id: 'INS_Q', symbol: '000001', name: '待确认二', market: 'CN', assetClass: 'fund', currency: 'CNY', confirmedAliases: ['CN|000001|F'] })
  applyOp(db, 'instrument.merge', { keepId: 'INS_P', dropId: 'INS_Q' })
  assert.ok(db.instruments.find((i) => i.id === 'INS_P').confirmedAliases.includes('CN|000001|F'))
})

test('budget.set upserts per category, validates and deletes', () => {
  const db = fixture()
  const first = applyOp(db, 'budget.set', { category: 'food', monthly: 2000 })
  assert.equal(first.budget.monthly, 2000)
  const second = applyOp(db, 'budget.set', { category: 'food', monthly: 2500 })
  assert.equal(second.budget.id, first.budget.id)
  assert.equal(db.budgets.length, 1)
  bad(db, 'budget.set', { category: 'grocery', monthly: 100 })
  bad(db, 'budget.set', { category: 'food', monthly: -1 })
  save(db)
  assert.equal(load().budgets.length, 1)
  const removed = applyOp(db, 'budget.set', { category: 'food', monthly: null })
  assert.equal(removed.removed, true)
  assert.equal(db.budgets.length, 0)
})

test('quotePrice fills valuation below manualPrice and suppresses cost-estimate warnings', () => {
  const db = fixture()
  const h = holding(db, { symbol: 'QQQ', manualPrice: null })
  applyOp(db, 'holding.upsert', { holding: { id: h.id, accountId: 'a', instrumentId: h.instrumentId, quotePrice: 5, quoteAt: '2026-11-07T15:00:03Z', quoteSource: 'tencent' } })
  const summary = summarize(db)
  assert.equal(summary.totalValueBase, 400)
  assert.ok(!summary.warnings.some(w => w.code === 'cost-estimate-price'))
  bad(db, 'holding.upsert', { holding: { id: h.id, accountId: 'a', instrumentId: h.instrumentId, quoteAt: 'not-a-date' } })
  applyOp(db, 'price.set', { holdingId: h.id, price: 9 })
  assert.equal(summarize(db).totalValueBase, 720)
  // 手填价清除后回落到行情价
  applyOp(db, 'price.set', { holdingId: h.id, price: null })
  assert.equal(summarize(db).totalValueBase, 400)
  // 显式清除行情价回落到成本估值并恢复告警
  applyOp(db, 'holding.upsert', { holding: { id: h.id, accountId: 'a', instrumentId: h.instrumentId, quotePrice: null } })
  const afterClear = summarize(db)
  assert.equal(afterClear.totalValueBase, 160)
  assert.ok(afterClear.warnings.some(w => w.code === 'cost-estimate-price'))
})

test('holding upsert keeps unknown cost as null while an absent cost still defaults to zero', () => {
  const db = fixture()
  const unknown = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'UNKNOWN', market: 'US', qty: 10, avgCost: null, manualPrice: 3 }).holding
  assert.equal(unknown.avgCost, null)
  const bare = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'BARE', market: 'US', qty: 1, manualPrice: 1 }).holding
  assert.equal(bare.avgCost, 0)
  // 对已有持仓再次 upsert 且显式给 null：保持未知，不降级为 0，也不崩溃
  applyOp(db, 'holding.upsert', { holding: { id: bare.id, accountId: 'a', instrumentId: bare.instrumentId, avgCost: null } })
  assert.equal(db.holdings.find((h) => h.id === bare.id).avgCost, null)
  assert.equal(summarize(db).holdingsWithoutCost, 2)
})

test('summary values unknown-cost holdings but keeps them out of cost and pnl totals', () => {
  const db = fixture()
  holding(db) // qty 10, avgCost 2, manualPrice 3, USD→CNY 8
  const unknown = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'NOCOST', market: 'US', qty: 10, avgCost: null, manualPrice: 3 }).holding
  const summary = summarize(db)
  assert.equal(summary.totalValueBase, 480)
  assert.equal(summary.totalCostBase, 160)
  assert.equal(summary.totalPnlBase, 80)
  assert.equal(summary.holdingsWithoutCost, 1)
  assert.equal(summary.excludedCount, 0)
  const warning = summary.warnings.find((w) => w.code === 'unknown-cost')
  assert.equal(warning.holdingId, unknown.id)
  assert.equal(warning.currency, 'USD')
})

test('summary prices manual > quote > broker source > cost, and suppresses cost estimates for source prices', () => {
  const db = fixture()
  const h = holding(db, { symbol: 'CHAIN', manualPrice: null }) // avgCost 2, qty 10, USD→CNY 8
  h.sourcePrice = 5
  assert.equal(summarize(db).totalValueBase, 400)
  assert.ok(!summarize(db).warnings.some((w) => w.code === 'cost-estimate-price'))
  h.quotePrice = 7
  assert.equal(summarize(db).totalValueBase, 560)
  h.manualPrice = 9
  assert.equal(summarize(db).totalValueBase, 720)
  delete h.quotePrice; delete h.manualPrice
  h.sourcePrice = null
  assert.equal(summarize(db).totalValueBase, 160)
  assert.ok(summarize(db).warnings.some((w) => w.code === 'cost-estimate-price'))
})

test('a holding with no price and unknown cost is excluded as no-price instead of valued at zero', () => {
  const db = fixture()
  const h = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'DARK', market: 'US', qty: 10, avgCost: null, manualPrice: null }).holding
  const summary = summarize(db)
  assert.equal(summary.totalValueBase, 0)
  assert.equal(summary.holdingsWithoutCost, 0)
  assert.deepEqual(summary.excludedHoldings[0], { holdingId: h.id, accountId: 'a', instrumentId: h.instrumentId, currency: 'USD', reason: 'no-price' })
  assert.ok(summary.warnings.some((w) => w.code === 'no-price' && w.message === '没有价格且成本未知，无法估值'))
})

// 股票与场外基金可能共用六位代码（000001 平安银行 / 000001.OF 华夏成长）：
// 身份解析必须带「是不是基金」，旧数据（market=CN 的基金）要被基金引用自愈认领。
test('a fund and a stock sharing a code never collapse into one instrument', () => {
  const db = fixture()
  const stock = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: '000001', market: 'CN', name: '平安银行', assetClass: 'stock', qty: 100, avgCost: 10, manualPrice: 11 }).holding
  const fund = applyOp(db, 'holding.upsert', { accountId: 'empty', symbol: '000001', market: 'FUND', name: '华夏成长', assetClass: 'fund', qty: 1000, avgCost: 1, manualPrice: 1.2 }).holding
  assert.notEqual(stock.instrumentId, fund.instrumentId)
  assert.equal(db.instruments.length, 2)
})

test('legacy CN-market fund records are claimed by FUND refs instead of duplicated', () => {
  const db = fixture()
  const legacy = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: '000002', market: 'CN', name: '旧基金（历史写法）', assetClass: 'fund', qty: 10, avgCost: 1, manualPrice: 1 }).holding
  const healed = applyOp(db, 'holding.upsert', { accountId: 'empty', symbol: '000002', market: 'FUND', name: '旧基金', assetClass: 'fund', qty: 5, avgCost: 1, manualPrice: 1.1 }).holding
  assert.equal(healed.instrumentId, legacy.instrumentId, 'FUND ref reuses the legacy CN fund instrument')
  assert.equal(db.instruments.length, 1)
  // 反向：股票引用绝不能挂到同代码的基金标的上
  const stock = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: '000002', market: 'CN', name: '万科A', assetClass: 'stock', qty: 200, avgCost: 9, manualPrice: 10 }).holding
  assert.notEqual(stock.instrumentId, legacy.instrumentId)
})

test('source raw codes are recorded per connector without touching identity matching', () => {
  const db = fixture()
  const viaFutu = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'HK.00700', market: 'HK', name: '腾讯控股', assetClass: 'stock', currency: 'HKD', qty: 100, avgCost: 305, manualPrice: 428, source: 'futu', sourceCode: 'HK.00700' }).holding
  const viaLb = applyOp(db, 'holding.upsert', { accountId: 'empty', symbol: '700.HK', market: 'HK', name: '腾讯控股', assetClass: 'stock', currency: 'HKD', qty: 200, avgCost: 310, manualPrice: 428, source: 'longbridge', sourceCode: '700.HK' }).holding
  assert.equal(viaFutu.instrumentId, viaLb.instrumentId, 'both spellings resolve to one instrument')
  const ins = db.instruments.find(i => i.id === viaFutu.instrumentId)
  assert.equal(ins.symbol, '00700')
  assert.deepEqual(ins.sourceCodes, { futu: 'HK.00700', longbridge: '700.HK' })
  applyOp(db, 'instrument.upsert', { instrumentId: ins.id, sourceCodes: { tencent: 'hk00700', eastmoney: '116.00700' } })
  assert.deepEqual(ins.sourceCodes, { futu: 'HK.00700', longbridge: '700.HK', tencent: 'hk00700', eastmoney: '116.00700' })
  bad(db, 'instrument.upsert', { instrumentId: ins.id, sourceCodes: { 'bad key': 'x' } })
})

test('fund identity is order-independent: CN first or FUND first reuses one instrument', () => {
  const fundFirst = fixture()
  const a = applyOp(fundFirst, 'holding.upsert', { accountId: 'a', symbol: '000003', market: 'FUND', name: '基金', assetClass: 'fund', qty: 10, avgCost: 1, manualPrice: 1 }).holding
  const b = applyOp(fundFirst, 'holding.upsert', { accountId: 'empty', symbol: '000003', market: 'CN', name: '基金', assetClass: 'fund', qty: 5, avgCost: 1, manualPrice: 1 }).holding
  assert.equal(b.instrumentId, a.instrumentId)
  assert.equal(fundFirst.instruments.length, 1)

  const cnFirst = fixture()
  const c = applyOp(cnFirst, 'holding.upsert', { accountId: 'a', symbol: '000004', market: 'CN', name: '基金', assetClass: 'fund', qty: 10, avgCost: 1, manualPrice: 1 }).holding
  const d = applyOp(cnFirst, 'holding.upsert', { accountId: 'empty', symbol: '000004', market: 'FUND', name: '基金', assetClass: 'fund', qty: 5, avgCost: 1, manualPrice: 1 }).holding
  assert.equal(d.instrumentId, c.instrumentId)
  assert.equal(cnFirst.instruments.length, 1)
})
