// 负现金 / 融资负债按净资产口径端到端回归（事项 90 续派）：
// 连接器快照（负 USD、负 SEK、多币种混合）→ schema 放行 → mergeSnapshot 落盘 →
// summarize() 与 MCP accountsBrief/metrics 都能区分「持仓总市值」与「扣债后净资产」，
// 且恒等式 净值 = 毛市值 + 现金合计（含负现金）成立。全部虚构夹具，不连真实账户。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Isolate all persistence tests from the user's real ledger before importing the store.
const directory = mkdtempSync(join(tmpdir(), 'dsh-neg-cash-test-'))
process.env.DSH_PORTFOLIO_DIR = directory
const { summarize } = await import('./store.mjs')
const { mergeSnapshot } = await import('./sync.mjs')
const { buildCompactState } = await import('./mcp-ledger.mjs')
const { marginTotals } = await import('./snapshot-schema.mjs')
test.after(() => rmSync(directory, { recursive: true, force: true }))

const stock = (symbol, market, currency, qty, avgCost, manualPrice) =>
  ({ symbol, name: symbol, market, assetClass: 'stock', currency, qty, avgCost, manualPrice })
const cashRow = (currency, qty) =>
  ({ symbol: `CASH:${currency}`, name: `${currency} cash`, market: 'CASH', assetClass: 'cash', currency, qty, avgCost: 1, manualPrice: 1 })

function ledger() {
  return {
    version: 1, baseCurrency: 'CNY',
    fx: { CNY: 1, HKD: 0.9, USD: 7, SEK: 0.5 },
    accounts: [{ id: 'a', name: '融资账户', currency: 'USD' }],
    instruments: [], holdings: [], trades: [], historyEvents: [], historyBatches: [], snapshots: [], updatedAt: null,
  }
}

// 多币种混合：港股 + 美股持仓，USD/SEK 两笔融资负债、HKD 正现金。
// CNY 口径：毛市值 = 100×400×0.9 + 10×185.4×7 = 36000 + 12978 = 48978；
// 现金合计 = 500×0.9 − 158.23×7 − 1234.56×0.5 = −1274.89；净值 = 47703.11。
function multiCurrencySnapshot() {
  return {
    holdings: [
      stock('00700', 'HK', 'HKD', 100, 300, 400),
      stock('AAPL', 'US', 'USD', 10, 180, 185.4),
      cashRow('USD', -158.23),
      cashRow('SEK', -1234.56),
      cashRow('HKD', 500),
    ],
    complete: true, warnings: [], queriedAt: '2026-12-11T00:00:00Z', uploadedAt: null, quoteDate: null,
    sourceTotals: {
      grossValue: 6997, netLiquidation: 6800, currency: 'USD',
      marginDebtByCurrency: { USD: -158.23, SEK: -1234.56 },
    },
  }
}

test('multi-currency margin snapshot lands as real negatives and summaries split gross vs net', () => {
  const merged = mergeSnapshot(ledger(), { id: 's', accountId: 'a' }, multiCurrencySnapshot()).ledger
  // 落盘：负现金是真实负数行，不被过滤、不被翻正（账本行经 instrumentId 关联标的）。
  const instrumentById = new Map(merged.instruments.map(i => [i.id, i]))
  const cashQty = Object.fromEntries(
    merged.holdings.filter(h => instrumentById.get(h.instrumentId)?.assetClass === 'cash').map(h => [h.currency, h.qty]),
  )
  assert.deepEqual(cashQty, { USD: -158.23, SEK: -1234.56, HKD: 500 })
  // account.sourceTotals 标准字段原样留档（下游 family 表 / 日报直接消费）。
  assert.deepEqual(merged.accounts.find(a => a.id === 'a').sourceTotals, {
    grossValue: 6997, netLiquidation: 6800, currency: 'USD',
    marginDebtByCurrency: { USD: -158.23, SEK: -1234.56 },
  })

  const summary = summarize(merged)
  assert.equal(summary.totalGrossValueBase, 48978, '持仓总市值不含任何现金行')
  assert.equal(summary.totalCashBase, -1274.89, '现金合计含正负轧差')
  assert.equal(summary.totalMarginDebtBase, -1724.89, '融资负债合计（负值）')
  assert.deepEqual(summary.totalMarginDebtByCurrencyBase, { USD: -1107.61, SEK: -617.28 })
  assert.equal(summary.totalNetValueBase, 47703.11)
  assert.equal(summary.totalValueBase, 47703.11, '既有字段即净值，向后兼容')
  assert.equal(summary.totalNetValueBase, summary.totalGrossValueBase + summary.totalCashBase, '净值 = 毛市值 + 现金合计（含负值）恒等式')
  assert.equal(summary.excludedCount, 0)

  const account = summary.accounts.find(a => a.accountId === 'a')
  assert.equal(account.grossValueBase, 48978)
  assert.equal(account.cashValueBase, -1274.89)
  assert.equal(account.marginDebtBase, -1724.89)
  assert.equal(account.netValueBase, 47703.11)
  assert.deepEqual(account.marginDebtByCurrencyBase, { USD: -1107.61, SEK: -617.28 })
  assert.deepEqual(account.sourceTotals.marginDebtByCurrency, { USD: -158.23, SEK: -1234.56 })

  const cashClass = summary.assetClasses.find(c => c.assetClass === 'cash')
  assert.equal(cashClass.grossValueBase, 0)
  assert.equal(cashClass.marginDebtBase, -1724.89)
})

test('MCP compact state exposes the same gross/net split in accountsBrief and metrics', () => {
  const merged = mergeSnapshot(ledger(), { id: 's', accountId: 'a' }, multiCurrencySnapshot()).ledger
  const state = buildCompactState(merged)
  const brief = state.accountsBrief.find(a => a.id === 'a')
  assert.equal(brief.grossValueBase, 48978)
  assert.equal(brief.cashValueBase, -1274.89)
  assert.equal(brief.marginDebtBase, -1724.89)
  assert.equal(brief.netValueBase, 47703.11)
  assert.equal(brief.valueBase, 47703.11)
  assert.deepEqual(brief.marginDebtByCurrency, { USD: -158.23, SEK: -1234.56 }, '各币种负债原额')
  assert.equal(brief.sourceTotals.netLiquidation, 6800)
  assert.equal(brief.sourceTotals.grossValue, 6997)
  assert.equal(state.metrics.totalGrossValueBase, 48978)
  assert.equal(state.metrics.totalMarginDebtBase, -1724.89)
  assert.equal(state.metrics.totalNetValueBase, 47703.11)
  // holdings 行同样带真实负值（下游逐币种对账用）。
  const usdCash = state.holdings.find(h => h.assetClass === 'cash' && h.currency === 'USD')
  assert.equal(usdCash.qty, -158.23)
  assert.equal(usdCash.valueBase, -1107.61)
})

test('single-currency identity: marginTotals derives gross + cash (incl. debt) = net', () => {
  const holdings = [stock('AAPL', 'US', 'USD', 10, 80, 100), cashRow('USD', -300)]
  const totals = marginTotals(holdings)
  assert.deepEqual(totals, { grossValue: 1000, netLiquidation: 700, currency: 'USD', marginDebtByCurrency: { USD: -300 } })
  assert.equal(totals.netLiquidation, totals.grossValue - 300)
  // 全负账户（只有融资负债、没有任何持仓）：毛市值 0，净值就是负现金，不是空结果。
  const onlyDebt = marginTotals([cashRow('USD', -5)])
  assert.deepEqual(onlyDebt, { grossValue: 0, netLiquidation: -5, currency: 'USD', marginDebtByCurrency: { USD: -5 } })
  // 多币种无券商折算总额时不写标量毛/净（绝不跨币种裸加），但负债逐币种照写。
  const multi = marginTotals([stock('00700', 'HK', 'HKD', 100, 300, 400), cashRow('SEK', -1234.56)])
  assert.equal(multi.grossValue, undefined)
  assert.equal(multi.netLiquidation, undefined)
  assert.equal(multi.currency, undefined)
  assert.deepEqual(multi.marginDebtByCurrency, { SEK: -1234.56 })
})

test('broker-currency scalars are never mixed with native single-currency derivations', () => {
  // 券商以 USD 上报净清算值、持仓全是 HKD：派生毛市值是 HKD 原额，不能贴 USD 标签并存。
  const totals = marginTotals(
    [stock('00700', 'HK', 'HKD', 100, 300, 400), cashRow('HKD', -100)],
    { netLiquidation: 5000, currency: 'USD' },
  )
  assert.equal(totals.netLiquidation, 5000)
  assert.equal(totals.currency, 'USD')
  assert.equal(totals.grossValue, undefined, 'HKD 派生毛市值不得标成 USD')
  assert.deepEqual(totals.marginDebtByCurrency, { HKD: -100 })
  // 反向：调用方传入 USD 折算毛市值时，单币种 HKD 持仓不得据此派生混币种净值。
  const grossOnly = marginTotals(
    [stock('00700', 'HK', 'HKD', 100, 300, 400), cashRow('HKD', -100)],
    { grossValue: 28000, currency: 'USD' },
  )
  assert.equal(grossOnly.grossValue, 28000)
  assert.equal(grossOnly.currency, 'USD')
  assert.equal(grossOnly.netLiquidation, undefined, 'USD 毛市值 + HKD 现金不可派生净值')
})

test('reconcile skips scalar totals denominated in a different currency than the holdings', () => {
  // 持仓全 HKD、sourceTotals 标量是 USD 口径：原生数值必然对不上，但那是币种口径差，
  // 不是数据不一致——不得误报 TOTAL_MISMATCH。
  const result = mergeSnapshot(ledger(), { id: 's', accountId: 'a' }, {
    holdings: [stock('00700', 'HK', 'HKD', 100, 300, 400), cashRow('HKD', -100)],
    complete: true, warnings: [], queriedAt: '2026-12-11T00:00:00Z', uploadedAt: null, quoteDate: null,
    sourceTotals: { netLiquidation: 5000, grossValue: 28000, currency: 'USD', marginDebtByCurrency: { HKD: -100 } },
  })
  const codes = result.snapshot.warningDetails.map(w => w.code)
  assert.ok(!codes.some(c => c.startsWith('TOTAL_MISMATCH')), JSON.stringify(result.snapshot.warningDetails))
})

test('a partial-cash snapshot never deletes an existing margin-debt row at the sync entry point', () => {
  const seeded = mergeSnapshot(ledger(), { id: 's', accountId: 'a' }, multiCurrencySnapshot()).ledger
  // 第二次同步只有股票段、cash 段为 partial：按合并语义只有 full 段的消失持仓可删，
  // 既有负现金（融资负债）行必须原样保留，不被覆盖或清掉。
  const result = mergeSnapshot(seeded, { id: 's', accountId: 'a' }, {
    holdings: [stock('00700', 'HK', 'HKD', 100, 300, 400)],
    coverage: { stock: 'full', cash: 'partial' },
    complete: false, warnings: [], queriedAt: '2026-12-12T00:00:00Z', uploadedAt: null, quoteDate: null,
  })
  const instrumentById = new Map(result.ledger.instruments.map(i => [i.id, i]))
  const cashQty = Object.fromEntries(
    result.ledger.holdings.filter(h => instrumentById.get(h.instrumentId)?.assetClass === 'cash').map(h => [h.currency, h.qty]),
  )
  assert.deepEqual(cashQty, { USD: -158.23, SEK: -1234.56, HKD: 500 }, '旧负债行原样保留，未被删除')
})
