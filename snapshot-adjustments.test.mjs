// 快照口径指纹 + 断点剥离 + 行内汇率回归：
// 指纹新老兼容、adjustments 扣减后日变化不误报、汇率优先级（行内 > 手工）、
// SEK 行靠行内汇率纳入折算、老快照无 adjustments 不报错。全部虚构夹具，不连真实账户。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directory = mkdtempSync(join(tmpdir(), 'dsh-snapshot-adj-test-'))
process.env.DSH_PORTFOLIO_DIR = directory
const { applyOp, summarize, save, resolveFxRate, adjustmentsOf, adjustmentSum, snapshotFingerprintOf, computeSnapshotAdjustments } = await import('./store.mjs')
const { timeWeightedReturn, analyze, maxDrawdown } = await import('./analytics.mjs')
const { buildDigest } = await import('./digest.mjs')
const { normalizeSnapshot } = await import('./snapshot-schema.mjs')
const { mergeSnapshot } = await import('./sync.mjs')
test.after(() => rmSync(directory, { recursive: true, force: true }))

const dayISO = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)

function baseDb() {
  return {
    version: 1, baseCurrency: 'CNY',
    fx: { CNY: 1, USD: 7, HKD: 0.9 },
    accounts: [{ id: 'a', name: '主账户', currency: 'CNY' }],
    instruments: [
      { id: 'INS_SEK', symbol: 'CASH:SEK', name: 'SEK cash', market: 'CASH', assetClass: 'cash', currency: 'SEK' },
      { id: 'INS_HKD', symbol: '00700', name: '腾讯控股', market: 'HK', assetClass: 'stock', currency: 'HKD' },
    ],
    holdings: [
      { id: 'POS_SEK', accountId: 'a', instrumentId: 'INS_SEK', qty: -18465.819567, avgCost: 1, sourcePrice: 1, currency: 'SEK' },
      { id: 'POS_HKD', accountId: 'a', instrumentId: 'INS_HKD', qty: 100, avgCost: 300, manualPrice: 400, currency: 'HKD' },
    ],
    trades: [], historyEvents: [], historyBatches: [], snapshots: [], updatedAt: null,
  }
}

test('resolveFxRate: inline beats manual, chained inline uses the manual leg, missing returns null', () => {
  const db = { baseCurrency: 'CNY', fx: { CNY: 1, USD: 7, HKD: 0.8, SEK: 0.6 } }
  // 本位币恒 1
  assert.equal(resolveFxRate(db, {}, 'CNY'), 1)
  // 行内直达本位币：优先于手工表 HKD 0.8
  assert.equal(resolveFxRate(db, { fxRateToBase: 0.9, fxRateToBaseCurrency: 'CNY' }, 'HKD'), 0.9)
  // 行内缺计价币种时按本位币假设（适配器未给时的契约）
  assert.equal(resolveFxRate(db, { fxRateToBase: 0.9 }, 'HKD'), 0.9)
  // 链式：SEK→USD 行内 0.1 × 手工 USD→CNY 7 = 0.7，优先于手工 SEK 0.6
  assert.ok(Math.abs(resolveFxRate(db, { fxRateToBase: 0.1, fxRateToBaseCurrency: 'USD' }, 'SEK') - 0.7) < 1e-12)
  // 链式第二段缺失（无手工 USD）回落手工 SEK 表
  const noLeg = { baseCurrency: 'CNY', fx: { CNY: 1, SEK: 0.6 } }
  assert.equal(resolveFxRate(noLeg, { fxRateToBase: 0.1, fxRateToBaseCurrency: 'USD' }, 'SEK'), 0.6)
  // 无行内无手工 → null（整行排除）；自动表插槽在手工之后
  assert.equal(resolveFxRate(db, {}, 'JPY'), null)
  assert.equal(resolveFxRate({ ...db, fxAuto: { JPY: 0.05 } }, {}, 'JPY'), 0.05)
  assert.equal(resolveFxRate({ ...db, fx: { ...db.fx, JPY: 0.06 }, fxAuto: { JPY: 0.05 } }, {}, 'JPY'), 0.06, '手工值优先于自动更新值')
  // 非法行内汇率（0/负数/非数字）不采信
  assert.equal(resolveFxRate(db, { fxRateToBase: 0, fxRateToBaseCurrency: 'CNY' }, 'HKD'), 0.8)
  assert.equal(resolveFxRate(db, { fxRateToBase: -1 }, 'HKD'), 0.8)
})

test('SEK negative cash is included via inline fx (chained), excluded without it', () => {
  const db = baseDb()
  // 无手工 SEK、无行内汇率：整行排除（missing-fx），融资负债不计入总额
  const before = summarize(db)
  assert.equal(before.excludedCount, 1)
  assert.deepEqual(before.excludedCurrencies, ['SEK'])
  assert.equal(before.marginDebtIncluded, false)
  assert.equal(before.totalMarginDebtBase, 0)
  assert.equal(before.totalValueBase, 36000, '仅港股持仓 100×400×0.9')
  // 行内汇率 SEK→USD 0.097、USD→CNY 手工 7：SEK 负现金 -18465.819567 计入总额
  db.holdings[0].fxRateToBase = 0.097
  db.holdings[0].fxRateToBaseCurrency = 'USD'
  const after = summarize(db)
  const expectedSek = -18465.819567 * 0.097 * 7
  assert.equal(after.excludedCount, 0)
  assert.deepEqual(after.excludedCurrencies, [])
  assert.equal(after.marginDebtIncluded, true)
  assert.ok(Math.abs(after.totalMarginDebtBase - Number(expectedSek.toFixed(2))) < 0.01, `margin ${after.totalMarginDebtBase} vs ${expectedSek}`)
  assert.ok(Math.abs(after.totalValueBase - (36000 + expectedSek)) < 0.01)
  assert.deepEqual(after.totalMarginDebtByCurrencyBase, { SEK: Number(expectedSek.toFixed(2)) })
})

test('holding.upsert persists inline fx fields and rejects invalid ones', () => {
  const db = baseDb()
  const h = applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'CASH:SEK', market: 'CASH', assetClass: 'cash', currency: 'SEK', qty: -5, avgCost: 1, manualPrice: 1, fxRateToBase: 0.097, fxRateToBaseCurrency: 'usd' }).holding
  assert.equal(h.fxRateToBase, 0.097)
  assert.equal(h.fxRateToBaseCurrency, 'USD')
  applyOp(db, 'holding.upsert', { holding: { id: h.id, accountId: 'a', instrumentId: h.instrumentId, fxRateToBase: null, fxRateToBaseCurrency: null } })
  assert.equal(db.holdings.find(x => x.id === h.id).fxRateToBase, null, '显式 null 清除行内汇率')
  assert.throws(() => applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'CASH:SEK', market: 'CASH', assetClass: 'cash', currency: 'SEK', qty: -5, fxRateToBase: -1 }), (e) => e.code === 'bad-request')
  assert.throws(() => applyOp(db, 'holding.upsert', { accountId: 'a', symbol: 'CASH:SEK', market: 'CASH', assetClass: 'cash', currency: 'SEK', qty: -5, fxRateToBaseCurrency: 'US D' }), (e) => e.code === 'bad-request')
})

test('normalizeSnapshot allowlists fx fields and rejects invalid rates', () => {
  const holding = { symbol: '00700', name: '腾讯控股', market: 'HK', assetClass: 'stock', currency: 'HKD', qty: 1, avgCost: 1, manualPrice: 2, fxRateToBase: 0.14, fxRateToBaseCurrency: 'usd' }
  const snap = normalizeSnapshot({ holdings: [holding], complete: true, warnings: [], queriedAt: '2026-12-11T00:00:00Z', uploadedAt: null, quoteDate: null })
  assert.equal(snap.holdings[0].fxRateToBase, 0.14)
  assert.equal(snap.holdings[0].fxRateToBaseCurrency, 'USD')
  assert.throws(() => normalizeSnapshot({ holdings: [{ ...holding, fxRateToBase: 0 }], complete: true, warnings: [], queriedAt: '2026-12-11T00:00:00Z', uploadedAt: null, quoteDate: null }), /fxRateToBase/)
  assert.throws(() => normalizeSnapshot({ holdings: [{ ...holding, fxRateToBaseCurrency: 'US' }], complete: true, warnings: [], queriedAt: '2026-12-11T00:00:00Z', uploadedAt: null, quoteDate: null }), /fxRateToBaseCurrency/)
})

test('mergeSnapshot lands inline fx on the holding row and clears it when the snapshot stops reporting it', () => {
  const db = { version: 1, baseCurrency: 'CNY', fx: { CNY: 1, USD: 7 }, accounts: [{ id: 'a', name: 'A', currency: 'USD' }], instruments: [], holdings: [], trades: [], historyEvents: [], historyBatches: [], snapshots: [], updatedAt: null }
  const source = { id: 's', accountId: 'a', connector: 'ib', transport: 'flex' }
  const cash = { symbol: 'CASH:SEK', name: 'SEK cash', market: 'CASH', assetClass: 'cash', currency: 'SEK', qty: -100, avgCost: 1, manualPrice: 1, fxRateToBase: 0.097, fxRateToBaseCurrency: 'USD' }
  const snap = (holdings) => ({ holdings, complete: true, warnings: [], queriedAt: '2026-12-11T00:00:00Z', uploadedAt: null, quoteDate: null })
  const first = mergeSnapshot(db, source, snap([cash])).ledger
  let row = first.holdings.find(h => h.currency === 'SEK')
  assert.equal(row.fxRateToBase, 0.097)
  assert.equal(row.fxRateToBaseCurrency, 'USD')
  const second = mergeSnapshot(first, source, snap([{ ...cash, fxRateToBase: undefined, fxRateToBaseCurrency: undefined }])).ledger
  row = second.holdings.find(h => h.currency === 'SEK')
  assert.equal(row.fxRateToBase, null, '快照不再带行内汇率时清掉旧值，不让陈旧汇率压过手工表')
  assert.equal(row.fxRateToBaseCurrency, null)
})

test('save writes schema v2 fingerprint; SEK inclusion day registers a currency-included adjustment', () => {
  const db = baseDb()
  db.holdings = db.holdings.filter(h => h.id !== 'POS_SEK')
  // 昨日老格式快照：无指纹、靠 accounts/warnings 推导（SEK 因缺汇率被排除在 warnings 里）
  db.snapshots = [{
    date: dayISO(-1), baseCurrency: 'CNY', totalValueBase: 36000, totalCostBase: 27000, totalPnlBase: 9000, excludedCount: 1,
    accounts: [{ accountId: 'a', id: 'a', valueBase: 36000, marginDebtBase: 0, marginDebtByCurrencyBase: {} }],
    warnings: [{ code: 'missing-fx', message: '缺少有效汇率: SEK', holdingId: 'POS_SEK', currency: 'SEK' }],
  }]
  // 今日：SEK 负现金行在账（qty -1000），补上行内汇率开始被计入
  db.holdings.push({ id: 'POS_SEK2', accountId: 'a', instrumentId: 'INS_SEK', qty: -1000, avgCost: 1, sourcePrice: 1, currency: 'SEK', fxRateToBase: 0.1, fxRateToBaseCurrency: 'USD' })
  save(db, directory)
  const snap = db.snapshots.find(s => s.date === dayISO(0))
  assert.equal(snap.schemaVersion, 2)
  assert.deepEqual(snap.includedAccountIds, ['a'])
  assert.equal(snap.marginDebtIncluded, true)
  assert.deepEqual(snap.excludedCurrencies, [])
  assert.equal(snap.totalMarginDebtBase, -700, '-1000 SEK × 0.1 × 7')
  assert.equal(snap.adjustments.length, 1)
  const adj = snap.adjustments[0]
  assert.equal(adj.type, 'currency-included')
  assert.equal(adj.currency, 'SEK')
  assert.equal(adj.accountId, null)
  assert.equal(adj.amountBase, -700)
  assert.ok(typeof adj.note === 'string' && adj.note.length > 0)
  // 同日再 save（口径未再变化）不应重复登记同一断点
  save(db, directory)
  const again = db.snapshots.find(s => s.date === dayISO(0))
  assert.equal(again.adjustments.length, 1)
  assert.equal(again.adjustments[0].amountBase, -700)
})

test('save registers account-included when a new included account appears', () => {
  const db = baseDb()
  db.holdings = []
  db.accounts = [{ id: 'a', name: '主账户', currency: 'CNY' }]
  db.snapshots = [{
    date: dayISO(-1), baseCurrency: 'CNY', totalValueBase: 1000, schemaVersion: 2,
    includedAccountIds: ['a'], excludedCurrencies: [], marginDebtIncluded: true,
    accounts: [{ accountId: 'a', id: 'a', valueBase: 1000, marginDebtBase: 0 }],
    warnings: [], adjustments: [],
  }]
  db.accounts.push({ id: 'b', name: '新账户', currency: 'CNY' })
  db.instruments.push({ id: 'INS_CNY', symbol: '510300', name: '沪深300ETF', market: 'CN', assetClass: 'etf', currency: 'CNY' })
  db.holdings.push(
    { id: 'H_A', accountId: 'a', instrumentId: 'INS_CNY', qty: 100, avgCost: 10, manualPrice: 10, currency: 'CNY' },
    { id: 'H_B', accountId: 'b', instrumentId: 'INS_CNY', qty: 500, avgCost: 10, manualPrice: 10, currency: 'CNY' },
  )
  save(db, directory)
  const snap = db.snapshots.find(s => s.date === dayISO(0))
  assert.deepEqual(snap.includedAccountIds, ['a', 'b'])
  const adj = snap.adjustments.find(e => e.type === 'account-included')
  assert.ok(adj, JSON.stringify(snap.adjustments))
  assert.equal(adj.accountId, 'b')
  assert.equal(adj.amountBase, 5000)
  assert.equal(adj.currency, 'CNY')
})

test('old snapshots without fingerprint/adjustments are treated as empty adjustments, never rewritten', () => {
  const old = { date: '2026-12-01', baseCurrency: 'CNY', totalValueBase: 100, accounts: [{ accountId: 'a', valueBase: 100 }], warnings: [] }
  assert.deepEqual(adjustmentsOf(old), [])
  assert.equal(adjustmentSum(old), 0)
  assert.deepEqual(adjustmentsOf(null), [])
  assert.deepEqual(adjustmentsOf({ adjustments: 'nope' }), [])
  const fp = snapshotFingerprintOf(old)
  assert.equal(fp.schemaVersion, 1)
  assert.deepEqual(fp.includedAccountIds, ['a'])
  // 无上一张快照 → 无断点登记
  assert.deepEqual(computeSnapshotAdjustments(null, { accounts: [] }), [])
  // analyze/TWR 直接吃老快照序列不报错、口径与从前一致
  const series = [
    { date: '2026-12-01', baseCurrency: 'CNY', totalValueBase: 100, accounts: [{ id: 'a', valueBase: 100 }] },
    { date: '2026-12-02', baseCurrency: 'CNY', totalValueBase: 110, accounts: [{ id: 'a', valueBase: 110 }] },
  ]
  const twr = timeWeightedReturn(series, [])
  assert.ok(Math.abs(twr.value - 10) < 0.01)
  assert.deepEqual(twr.adjustments, [])
})

const acct = (id, valueBase) => ({ id, name: id, valueBase })
const mkSnap = (date, totalValueBase, accounts, extra = {}) => ({ date, baseCurrency: 'CNY', totalValueBase, totalCostBase: totalValueBase, totalPnlBase: 0, excludedCount: 0, warnings: [], accounts, ...extra })

test('TWR strips a currency-included margin-debt jump instead of booking it as a loss', () => {
  // SEK 负现金 -11800 在第二天靠补汇率首次计入：总数 100000 → 88200，但这不是亏损。
  const series = [
    mkSnap('2026-12-01', 100000, [acct('a', 100000)]),
    mkSnap('2026-12-02', 88200, [acct('a', 88200)], { adjustments: [{ type: 'currency-included', amountBase: -11800, currency: 'SEK', accountId: null, note: 'fixture' }] }),
  ]
  const r = timeWeightedReturn(series, [])
  assert.ok(Math.abs(r.value) < 0.01, `expected ~0% TWR, got ${r.value}`)
  assert.equal(r.adjustmentTotalBase, -11800)
  assert.equal(r.adjustments.length, 1)
  // 真实的再跌 10% 仍应算亏损：第三天 79380（88200×0.9），两段合计 -10%
  const series2 = [...series, mkSnap('2026-12-03', 79380, [acct('a', 79380)])]
  const r2 = timeWeightedReturn(series2, [])
  assert.ok(Math.abs(r2.value - -10) < 0.01, `expected ~-10%, got ${r2.value}`)
})

test('TWR does not double count account-included adjustments (accountDeltas already covers them)', () => {
  const series = [
    mkSnap('2026-12-01', 100, [acct('a', 100)]),
    mkSnap('2026-12-02', 1100, [acct('a', 100), acct('b', 1000)], { adjustments: [{ type: 'account-included', amountBase: 1000, currency: 'CNY', accountId: 'b', note: 'fixture' }] }),
  ]
  const r = timeWeightedReturn(series, [])
  assert.ok(Math.abs(r.value) < 0.01, `expected ~0%, got ${r.value}`)
  assert.equal(r.appearing.length, 1)
})

test('digest snapshotChange deducts the adjustment and reports the raw change alongside', () => {
  const db = {
    version: 1, baseCurrency: 'CNY', fx: { CNY: 1 },
    accounts: [{ id: 'A', name: '券商', currency: 'CNY', type: 'broker' }],
    instruments: [{ id: 'I1', symbol: '510300', market: 'CN', assetClass: 'etf', currency: 'CNY' }],
    holdings: [{ id: 'H1', accountId: 'A', instrumentId: 'I1', qty: 100, avgCost: 10, manualPrice: 12, currency: 'CNY' }],
    historyEvents: [], trades: [], historyBatches: [], budgets: [],
    snapshots: [
      mkSnap(dayISO(-1), 100000, [acct('A', 100000)]),
      mkSnap(dayISO(0), 88200, [acct('A', 88200)], { adjustments: [{ type: 'currency-included', amountBase: -11800, currency: 'SEK', accountId: null, note: 'fixture' }] }),
    ],
    updatedAt: null,
  }
  const digest = buildDigest(db, { today: new Date() })
  assert.equal(digest.snapshotChangeRaw, -11800)
  assert.equal(digest.snapshotAdjustmentBase, -11800)
  assert.equal(digest.snapshotChange, 0, '经济变化为 0，不是误报的 -11800 亏损')
  assert.equal(digest.snapshotAdjustments.length, 1)
  assert.match(digest.text, /已剔除口径调整/)
})

test('analyze reports adjusted change and drawdown skips the booking-day crash', () => {
  const db = {
    version: 1, baseCurrency: 'CNY', fx: { CNY: 1 },
    accounts: [{ id: 'a', name: 'A', currency: 'CNY' }],
    instruments: [], holdings: [], trades: [], historyEvents: [], historyBatches: [],
    snapshots: [
      mkSnap('2026-12-01', 100, [acct('a', 100)]),
      mkSnap('2026-12-02', 120, [acct('a', 120)]),
      mkSnap('2026-12-03', 100, [acct('a', 100)], { adjustments: [{ type: 'margin-debt-included', amountBase: -20, currency: 'SEK', accountId: null, note: 'fixture' }] }),
    ],
    updatedAt: null,
  }
  const report = analyze(db)
  assert.equal(report.netWorth.changeRaw, 0)
  assert.equal(report.netWorth.adjustmentsTotalBase, -20)
  assert.equal(report.netWorth.change, 20, '区间经济变化 +20（100→120 的真实涨幅），补计负债不入账')
  assert.equal(report.netWorth.series[2].adjustedTotalValueBase, 120)
  assert.equal(report.performance.maxDrawdown.value, 0, '补计负债那天的台阶不再算成最大回撤')
  assert.ok(report.quality.warnings.some((w) => /口径调整/.test(w)))
  // maxDrawdown 纯函数路径（无 adjustments）保持原行为
  assert.equal(maxDrawdown([mkSnap('2026-01-01', 100, []), mkSnap('2026-01-02', 80, [])]).value, -20)
})
