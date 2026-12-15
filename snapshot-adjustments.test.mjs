// 快照口径指纹 + 断点剥离 + 行内汇率回归：
// 指纹新老兼容、adjustments 扣减后日变化不误报、汇率优先级（行内 > 手工）、
// SEK 行靠行内汇率纳入折算、老快照无 adjustments 不报错；负债口径按「已计入总额的
// 负债币种集合」的差登记（布尔值不驱动断点），覆盖升级后首次 save、SEK 补汇率当天、
// 集合新增/移除、真实借款还款不误登记。全部虚构夹具，不连真实账户。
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
  // 缺计价币种的行内汇率不采信：分不清折到哪个币种（SEK→USD 的 0.097 当成 SEK→CNY 会差约 7 倍），回落手工表
  assert.equal(resolveFxRate(db, { fxRateToBase: 0.097 }, 'SEK'), 0.6)
  assert.equal(resolveFxRate(db, { fxRateToBase: 0.097, fxRateToBaseCurrency: 'US' }, 'SEK'), 0.6, '计价币种不是三字母码同样不采信')
  assert.equal(resolveFxRate({ baseCurrency: 'CNY', fx: { CNY: 1 } }, { fxRateToBase: 0.097 }, 'SEK'), null, '没有手工表可回落时整行排除，而不是按本位币汇率采信')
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

test('summary: once SEK negative cash has a report rate it leaves missing-fx, counts negative, and registers one currency-included', () => {
  // 线上形状：SEK 负现金是账户里唯一的 SEK 行，前一天因缺汇率被排除（excludedCount 1）。
  // 拿到同一份报表的汇率后：不再排除、负现金按负数计入 cashValueBase/valueBase，
  // 口径跳变只登记一条 currency-included（不能重复登记成别的类型）。
  const db = baseDb()
  save(db, directory)
  assert.equal(db.snapshots.at(-1).excludedCount, 1)
  assert.deepEqual(db.snapshots.at(-1).excludedCurrencies, ['SEK'])
  rollPrev(db)
  Object.assign(holdingRow(db, 'POS_SEK'), { fxRateToBase: 0.097, fxRateToBaseCurrency: 'USD' })
  save(db, directory)
  const snap = db.snapshots.at(-1)
  const expectedSek = Number((-18465.819567 * 0.097 * 7).toFixed(2))
  assert.equal(snap.excludedCount, 0, 'SEK 不再被 missing-fx 排除')
  assert.deepEqual(snap.excludedCurrencies, [])
  assert.ok(expectedSek < 0)
  assert.equal(snap.totalCashBase, expectedSek, '负现金以负数计入现金合计')
  assert.ok(Math.abs(snap.totalValueBase - (36000 + expectedSek)) < 0.02, '净值 = 股票市值 + 负现金')
  assert.deepEqual(snap.marginDebtCurrencies, ['SEK'])
  const entries = adjustmentsOf(snap)
  assert.equal(entries.length, 1, 'SEK 纳入只登记一条调整')
  assert.deepEqual([entries[0].type, entries[0].currency, entries[0].amountBase], ['currency-included', 'SEK', expectedSek])
  const digest = buildDigest(db, { today: new Date() })
  assert.ok(Math.abs(digest.snapshotChangeRaw - expectedSek) < 0.02)
  assert.equal(digest.snapshotChange, 0, '口径补全不算当日盈亏')
})

test('report base is HKD: SEK cash chains through db.fx[HKD] and lands negative in cashValueBase', () => {
  // 报表基础币种不是账本本位币：SEK 现金行带的是 SEK→HKD 的报表汇率，账本侧再乘手工
  // db.fx[HKD] 折到 CNY。直接断言 currencies 里 SEK 的 cashValueBase 符号与数值。
  const db = baseDb()
  db.fx = { CNY: 1, HKD: 0.9 }
  Object.assign(holdingRow(db, 'POS_SEK'), { fxRateToBase: 0.8, fxRateToBaseCurrency: 'HKD' })
  const summary = summarize(db)
  const sek = summary.currencies.find(c => c.currency === 'SEK')
  assert.ok(sek, 'SEK 应出现在 currencies 里')
  const expected = Number((-18465.819567 * 0.8 * 0.9).toFixed(2))
  assert.ok(expected < 0)
  assert.equal(sek.cashValueBase, expected, '负现金按负数计入现金合计')
  assert.equal(summary.excludedCount, 0)
  assert.equal(summary.totalCashBase, expected)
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
  // 带了行内汇率却没有计价币种：账本侧不采信，同步时就不落盘（回落手工表），而不是当成本位币汇率
  const third = mergeSnapshot(second, source, snap([{ ...cash, fxRateToBase: 0.097, fxRateToBaseCurrency: undefined }])).ledger
  row = third.holdings.find(h => h.currency === 'SEK')
  assert.equal(row.fxRateToBase, null)
  assert.equal(row.fxRateToBaseCurrency, null)
  assert.equal(resolveFxRate(third, row, 'SEK'), null)
})

// ── 负债口径：按「已计入总额的负债币种集合」登记，不看布尔值 ──────────────────────
// 账户 a：USD 负现金（手工汇率 7，早已计入）、SEK 负现金 C 与 SEK 股票 S（无手工汇率，
// 只能靠行内汇率逐行纳入）、港股持仓。总额 = 港股 36000 + USD 负现金 −700 = 35300。
function marginDb() {
  const db = baseDb()
  db.instruments.push(
    { id: 'INS_USD', symbol: 'CASH:USD', name: 'USD cash', market: 'CASH', assetClass: 'cash', currency: 'USD' },
    { id: 'INS_SEKSTK', symbol: 'SEKSTK', name: 'SEK stock', market: 'SE', assetClass: 'stock', currency: 'SEK' },
  )
  db.holdings = [
    { id: 'POS_USD', accountId: 'a', instrumentId: 'INS_USD', qty: -100, avgCost: 1, sourcePrice: 1, currency: 'USD' },
    { id: 'POS_SEKC', accountId: 'a', instrumentId: 'INS_SEK', qty: -1000, avgCost: 1, sourcePrice: 1, currency: 'SEK' },
    { id: 'POS_SEKS', accountId: 'a', instrumentId: 'INS_SEKSTK', qty: 10, avgCost: 4, manualPrice: 5, currency: 'SEK' },
    { id: 'POS_HKD', accountId: 'a', instrumentId: 'INS_HKD', qty: 100, avgCost: 300, manualPrice: 400, currency: 'HKD' },
  ]
  return db
}
// 线上 12-12 那类老格式快照：无指纹字段，账户行带 marginDebtBase / marginDebtByCurrencyBase
//（USD 负现金已计入），warnings 里是 SEK 两条持仓的 missing-fx。
function oldFormatPrev() {
  return {
    date: dayISO(-1), baseCurrency: 'CNY', totalValueBase: 35300, totalCostBase: 29400, totalPnlBase: 5900, excludedCount: 2,
    accounts: [{ accountId: 'a', id: 'a', valueBase: 35300, costBase: 29400, pnlBase: 5900, marginDebtBase: -700, marginDebtByCurrencyBase: { USD: -700 } }],
    currencies: [{ currency: 'HKD', valueBase: 36000 }, { currency: 'USD', valueBase: -700 }],
    warnings: [
      { code: 'missing-fx', message: '缺少有效汇率: SEK', holdingId: 'POS_SEKC', currency: 'SEK' },
      { code: 'missing-fx', message: '缺少有效汇率: SEK', holdingId: 'POS_SEKS', currency: 'SEK' },
    ],
  }
}
const holdingRow = (db, id) => db.holdings.find((h) => h.id === id)
const inlineSek = { fxRateToBase: 0.1, fxRateToBaseCurrency: 'USD' } // 0.1 USD × 手工 7 = 0.7 CNY/SEK
// save() 以真实时钟取日期：把上一张快照改成昨天、只留它，即可逐日推进。
const rollPrev = (db) => { const last = db.snapshots.at(-1); last.date = dayISO(-1); db.snapshots = [last]; return last }
const shape = (snapshot) => snapshot.adjustments.map((e) => [e.type, e.currency, e.amountBase])
// 升级后第一次 save（口径不变），再让 SEK 负现金行拿到行内汇率（股票行仍缺汇率）。
function reachCountedSekCash() {
  const db = marginDb()
  db.snapshots = [oldFormatPrev()]
  save(db, directory)
  assert.deepEqual(shape(db.snapshots.at(-1)), [])
  rollPrev(db)
  Object.assign(holdingRow(db, 'POS_SEKC'), inlineSek)
  save(db, directory)
  rollPrev(db)
  return db
}

test('(a) first save after the upgrade: old-format prev, USD debt already counted and SEK debt still excluded, caliber unchanged → no entries', () => {
  // 缺陷复现：布尔 marginDebtIncluded 把老快照推导成 true、本次算成 false，曾登记一条
  // margin-debt-excluded USD +37419.60，把当天 0.00 的账面变化报成亏损。
  const db = marginDb()
  db.snapshots = [oldFormatPrev()]
  assert.deepEqual(snapshotFingerprintOf(oldFormatPrev()).marginDebtCurrencies, ['USD'], '老快照按同一判据从账户行推导负债币种集合')
  save(db, directory)
  const snap = db.snapshots.at(-1)
  assert.equal(snap.schemaVersion, 2)
  assert.deepEqual(snap.includedAccountIds, ['a'])
  assert.deepEqual(snap.marginDebtCurrencies, ['USD'])
  assert.equal(snap.marginDebtIncluded, false, '布尔值只表达「仍有负现金未计入」，仅供展示')
  assert.deepEqual(snap.excludedCurrencies, ['SEK'])
  assert.deepEqual(shape(snap), [])
  assert.equal(snap.totalValueBase, 35300, '当天账面变化为 0')
  const digest = buildDigest(db, { today: new Date() })
  assert.equal(digest.snapshotChangeRaw, 0)
  assert.equal(digest.snapshotChange, 0)
})

test('(b) the day SEK gets a rate: only currency-included for SEK, no margin-debt entry for the long-counted USD debt', () => {
  // 缺陷复现：除正确的 currency-included SEK 之外，曾多登记一条 margin-debt-included USD
  //（IBKR −36288.26 + 老虎 −1131.34），这笔负债其实早已计入总额，当天多报一笔假亏损。
  const db = marginDb()
  db.snapshots = [oldFormatPrev()]
  save(db, directory)
  rollPrev(db)
  for (const id of ['POS_SEKC', 'POS_SEKS']) Object.assign(holdingRow(db, id), inlineSek)
  save(db, directory)
  const snap = db.snapshots.at(-1)
  assert.deepEqual(snap.marginDebtCurrencies, ['SEK', 'USD'])
  assert.deepEqual(snap.excludedCurrencies, [])
  assert.equal(snap.marginDebtIncluded, true)
  assert.deepEqual(shape(snap), [['currency-included', 'SEK', -665]], '−1000 SEK × 0.7 加股票 10 × 5 × 0.7')
  assert.equal(snap.totalMarginDebtBase, -1400, 'USD −700 与 SEK −700 都在总额里')
  const digest = buildDigest(db, { today: new Date() })
  assert.equal(digest.snapshotChangeRaw, -665)
  assert.equal(digest.snapshotChange, 0, 'SEK 两行首次计入是口径补全，经济变化为 0')
})

test('(c) debt currency set gains one: only the negative cash row that got a row-level rate is registered', () => {
  const db = marginDb()
  db.snapshots = [oldFormatPrev()]
  save(db, directory)
  rollPrev(db)
  Object.assign(holdingRow(db, 'POS_SEKC'), inlineSek)
  save(db, directory)
  const snap = db.snapshots.at(-1)
  assert.deepEqual(snap.marginDebtCurrencies, ['SEK', 'USD'])
  assert.deepEqual(snap.excludedCurrencies, ['SEK'], '同币种股票行仍被排除，币种没有整体纳入')
  assert.deepEqual(shape(snap), [['margin-debt-included', 'SEK', -700]], '只登记拿到汇率的那一行的价值，不是别的币种、也不是整币种')
})

test('(c) debt currency set loses one when the counted negative cash row loses its rate again', () => {
  const db = reachCountedSekCash()
  Object.assign(holdingRow(db, 'POS_SEKC'), { fxRateToBase: null, fxRateToBaseCurrency: null })
  save(db, directory)
  const snap = db.snapshots.at(-1)
  assert.deepEqual(snap.marginDebtCurrencies, ['USD'])
  assert.deepEqual(snap.excludedCurrencies, ['SEK'])
  assert.deepEqual(shape(snap), [['margin-debt-excluded', 'SEK', 700]], '已计入的 SEK 负债移出总额，不是当日盈利')
  const digest = buildDigest(db, { today: new Date() })
  assert.equal(digest.snapshotChangeRaw, 700)
  assert.equal(digest.snapshotChange, 0)
})

test('a whole currency losing its rate registers the departure once (currency-excluded), not again as margin-debt-excluded', () => {
  // 缺陷复现：上一张的币种价值本就含负现金，currency-excluded 与 margin-debt-excluded 曾对同一笔
  // 移出各登记一次，报表把它扣了两遍。
  const db = marginDb()
  db.snapshots = [oldFormatPrev()]
  save(db, directory)
  rollPrev(db)
  for (const id of ['POS_SEKC', 'POS_SEKS']) Object.assign(holdingRow(db, id), inlineSek) // SEK 整体纳入：现金 −700 + 股票 35
  save(db, directory)
  rollPrev(db)
  for (const id of ['POS_SEKC', 'POS_SEKS']) Object.assign(holdingRow(db, id), { fxRateToBase: null, fxRateToBaseCurrency: null })
  save(db, directory)
  const snap = db.snapshots.at(-1)
  assert.deepEqual(snap.marginDebtCurrencies, ['USD'])
  assert.deepEqual(snap.excludedCurrencies, ['SEK'])
  assert.deepEqual(shape(snap), [['currency-excluded', 'SEK', 665]])
  const digest = buildDigest(db, { today: new Date() })
  assert.equal(digest.snapshotChangeRaw, 665)
  assert.equal(digest.snapshotChange, 0)
})

test('inclusion is row-level: a row that gets a rate registers on its own even while its currency stays partly excluded', () => {
  const db = marginDb()
  db.instruments.push({ id: 'INS_SEKSTK2', symbol: 'SEKSTK2', name: 'SEK stock 2', market: 'SE', assetClass: 'stock', currency: 'SEK' })
  db.holdings.push({ id: 'POS_SEKS2', accountId: 'a', instrumentId: 'INS_SEKSTK2', qty: 4, avgCost: 1, manualPrice: 2.5, currency: 'SEK' })
  const prev = oldFormatPrev() // 三行 SEK 都没有汇率，上一张里全部被排除
  prev.warnings.push({ code: 'missing-fx', message: '缺少有效汇率: SEK', holdingId: 'POS_SEKS2', currency: 'SEK' })
  prev.excludedCount = 3
  db.snapshots = [prev]
  save(db, directory)
  assert.deepEqual(shape(db.snapshots.at(-1)), [])
  rollPrev(db)
  Object.assign(holdingRow(db, 'POS_SEKS'), inlineSek) // 只有股票 S 拿到汇率；现金 C 与股票 S2 仍被排除
  save(db, directory)
  assert.deepEqual(db.snapshots.at(-1).excludedCurrencies, ['SEK'], '币种仍在排除名单里')
  assert.deepEqual(shape(db.snapshots.at(-1)), [['currency-included', 'SEK', 35]])
  rollPrev(db)
  Object.assign(holdingRow(db, 'POS_SEKC'), inlineSek) // 负现金行也拿到汇率 → 负债币种集合新增 SEK，只登记这一行
  save(db, directory)
  assert.deepEqual(shape(db.snapshots.at(-1)), [['margin-debt-included', 'SEK', -700]])
})

test('a currency newly marked excluded while some of its rows stay counted never registers the whole currency', () => {
  // SEK 整体已计入（现金 −700 + 股票 35），之后只有现金行丢了汇率。币种新进入排除名单，但股票行
  // 仍计入：快照里没有逐行的上一张价值，拆不出离开的那部分——不按整币种登记（会把仍计入的股票
  // 也剥掉），也不猜。已知限制：这类部分排除里非负债行的离开不会被登记。
  const db = marginDb()
  db.snapshots = [oldFormatPrev()]
  save(db, directory)
  rollPrev(db)
  for (const id of ['POS_SEKC', 'POS_SEKS']) Object.assign(holdingRow(db, id), inlineSek)
  save(db, directory)
  rollPrev(db)
  Object.assign(holdingRow(db, 'POS_SEKC'), { fxRateToBase: null, fxRateToBaseCurrency: null })
  save(db, directory)
  const snap = db.snapshots.at(-1)
  assert.deepEqual(snap.excludedCurrencies, ['SEK'])
  assert.deepEqual(shape(snap), [['margin-debt-excluded', 'SEK', 700]])
})

test('currency-included counts only rows that were excluded before, not rows already counted in the same currency', () => {
  // 行内汇率逐行生效：SEK 负现金行前一天已计入，今天同币种股票行补上汇率——
  // 新增计入的只有股票行，不能再按整币种把负现金行重复登记一次。
  const db = reachCountedSekCash()
  Object.assign(holdingRow(db, 'POS_SEKS'), inlineSek)
  save(db, directory)
  const snap = db.snapshots.at(-1)
  assert.deepEqual(snap.excludedCurrencies, [])
  assert.deepEqual(shape(snap), [['currency-included', 'SEK', 35]])
})

test('a newly drawn or repaid margin loan is real economics, not a caliber break, and registers nothing', () => {
  // 新借融资：HKD 现金由正转负，币种从未被排除 → HKD 新进入负债币种集合，但不登记。
  const drawn = marginDb()
  drawn.snapshots = [oldFormatPrev()]
  save(drawn, directory)
  rollPrev(drawn)
  drawn.instruments.push({ id: 'INS_HKDCASH', symbol: 'CASH:HKD', name: 'HKD cash', market: 'CASH', assetClass: 'cash', currency: 'HKD' })
  drawn.holdings.push({ id: 'POS_HKDCASH', accountId: 'a', instrumentId: 'INS_HKDCASH', qty: -500, avgCost: 1, sourcePrice: 1, currency: 'HKD' })
  save(drawn, directory)
  assert.deepEqual(drawn.snapshots.at(-1).marginDebtCurrencies, ['HKD', 'USD'])
  assert.deepEqual(shape(drawn.snapshots.at(-1)), [])
  assert.equal(buildDigest(drawn, { today: new Date() }).snapshotChange, -450, '−500 HKD × 0.9 是真实的新增负债，照常计入当日变化')
  // 还清融资：SEK 负现金行转正（仍有行内汇率、照常计入），币种离开负债集合，同币种股票行仍被排除。
  const repaid = reachCountedSekCash()
  holdingRow(repaid, 'POS_SEKC').qty = 100
  save(repaid, directory)
  assert.deepEqual(repaid.snapshots.at(-1).marginDebtCurrencies, ['USD'])
  assert.deepEqual(shape(repaid.snapshots.at(-1)), [])
  assert.equal(buildDigest(repaid, { today: new Date() }).snapshotChange, 770, '−700 → +70 是真实的还款，照常计入当日变化')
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
  // 账户行没有 marginDebtByCurrencyBase（负现金拆分上线前的快照）→ 负债币种集合推导不出，保持 null
  assert.equal(fp.marginDebtCurrencies, null)
  // 任一账户行缺该字段同样不推导（不拿部分账户猜整体）
  assert.equal(snapshotFingerprintOf({ ...old, accounts: [old.accounts[0], { accountId: 'b', valueBase: 5 }] }).marginDebtCurrencies, null)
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
