// tui.test.mjs — 终端 TUI 的单测：渲染纯函数 + 导航状态机 + 离线取数装配 + 非 TTY 冒烟。
//
// 全部不依赖终端、不读真实账本：渲染函数喂手工构造的「视图模型」；导航用纯归约；
// 取数装配用内存里的一份账本对象走 buildViewModel（内部 summarize/analyze 都是纯函数）。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  displayWidth, truncate, padEndWidth, padStartWidth, charWidth,
  colorEnabled, paint, formatAmount, formatMoney, formatPct, currencySymbol,
  renderTable, renderOverview, renderAccounts, renderPositions, renderFlows, renderAnalysis,
  renderStatusBar, renderFooter, renderApp, SCREENS,
} from './tui-render.mjs'
import { initialNav, reduceNav, screenByNumber, SCREEN_KEYS } from './tui-nav.mjs'
import { buildViewModel, computeChange7d, parseKeys, keyToAction, loadView } from './tui.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ESC = '\x1b'
const hasAnsi = (s) => String(s).includes(ESC + '[')

// ---------------------------------------------------------------------------
// 视图模型夹具（纯对象，形状与 buildViewModel 输出一致）
// ---------------------------------------------------------------------------
function sampleView() {
  return {
    summary: {
      baseCurrency: 'CNY', totalValueBase: 256480, totalCostBase: 231920, totalPnlBase: 24560,
      holdingsWithoutCost: 0,
      accounts: [
        { accountId: 'a1', name: '华泰证券', type: 'broker', currency: 'CNY', valueBase: 179200, costBase: 162000, pnlBase: 17200, holdings: 2, weight: 0.6987, includeInAggregate: true },
        { accountId: 'a2', name: '富途', type: 'broker', currency: 'HKD', valueBase: 77280, costBase: 69920, pnlBase: 7360, holdings: 1, weight: 0.3013, includeInAggregate: true },
      ],
      assetClasses: [
        { assetClass: 'stock', valueBase: 179200, weight: 0.6987 },
        { assetClass: 'fund', valueBase: 77280, weight: 0.3013 },
      ],
      warnings: [],
    },
    accounts: [
      { id: 'a1', name: '华泰证券', type: 'broker', currency: 'CNY', valueBase: 179200, costBase: 162000, pnlBase: 17200, holdings: 2, weight: 0.6987, includeInAggregate: true, liability: false },
      { id: 'a2', name: '富途', type: 'broker', currency: 'HKD', valueBase: 77280, costBase: 69920, pnlBase: 7360, holdings: 1, weight: 0.3013, includeInAggregate: true, liability: false },
    ],
    positions: [
      { holdingId: 'h1', accountId: 'a1', accountName: '华泰证券', symbol: '600519', name: '贵州茅台', market: 'CN', qty: 100, avgCost: 1500, price: 1680, valueBase: 168000, pnlBase: 18000 },
      { holdingId: 'h2', accountId: 'a1', accountName: '华泰证券', symbol: '000001', name: '平安银行', market: 'CN', qty: 1000, avgCost: 12, price: 11.2, valueBase: 11200, pnlBase: -800 },
      { holdingId: 'h3', accountId: 'a2', accountName: '富途', symbol: '00700', name: '腾讯控股', market: 'HK', qty: 200, avgCost: 380, price: 420, valueBase: 77280, pnlBase: 7360 },
    ],
    flows: [
      { id: 'e1', date: '2026-11-20', kind: 'dividend', kindLabel: '分红派息', accountId: 'a1', accountName: '华泰证券', cashAmount: 520, currency: 'CNY', note: '贵州茅台分红' },
      { id: 'e2', date: '2026-11-01', kind: 'deposit', kindLabel: '入金', accountId: 'a1', accountName: '华泰证券', cashAmount: 50000, currency: 'CNY', note: '工资转入' },
    ],
    change7d: { abs: 12560, pct: 5.15, spanDays: 7, from: '2026-11-30', to: '2026-12-07' },
    analysis: {
      netWorth: { last: { date: '2026-12-07', totalValueBase: 256480 }, change: 12560, changePct: 5.15 },
      performance: { twr: { value: 5.15 }, xirr: { value: 12.4 }, maxDrawdown: { value: -3.2 } },
      allocation: { concentration: { hhi: 0.579, top1: 69.87, top3: 100 } },
      flows: { totals: { externalIn: 50000, externalOut: 0, netExternal: 50000 } },
      quality: { warnings: [] },
    },
    syncedAt: '2026-12-07T12:11:36.936Z',
  }
}

function emptyView() {
  return {
    summary: { baseCurrency: 'CNY', totalValueBase: 0, totalCostBase: 0, totalPnlBase: 0, holdingsWithoutCost: 0, accounts: [], assetClasses: [], warnings: [] },
    accounts: [], positions: [], flows: [], change7d: null,
    analysis: { netWorth: { last: null, change: null }, performance: {}, allocation: { concentration: {} }, flows: { totals: {} }, quality: { warnings: [] } },
    syncedAt: null,
  }
}

// ---------------------------------------------------------------------------
// 1. 宽度 / 截断 / 补白 纯函数
// ---------------------------------------------------------------------------
test('displayWidth counts CJK as double-width and ASCII as single', () => {
  assert.equal(displayWidth('abc'), 3)
  assert.equal(displayWidth('华泰'), 4)
  assert.equal(displayWidth('a华'), 3)
  assert.equal(displayWidth(''), 0)
  assert.equal(charWidth('中'.codePointAt(0)), 2)
})

test('truncate respects display width and appends ellipsis only when needed', () => {
  assert.equal(truncate('abcdef', 10), 'abcdef')
  assert.equal(truncate('abcdefghij', 5), 'abcd…')
  // 结尾是宽字符：给 4 列放 'a' + 宽字（3 列）会超，应回退
  assert.equal(displayWidth(truncate('华泰证券', 5)), 5) // '华泰…' = 2+2+1
  assert.equal(truncate('abc', 0), '')
})

test('padEndWidth/padStartWidth pad by display width not string length', () => {
  assert.equal(padEndWidth('华', 4), '华  ')
  assert.equal(displayWidth(padEndWidth('华', 4)), 4)
  assert.equal(padStartWidth('9', 3), '  9')
})

// ---------------------------------------------------------------------------
// 2. 颜色开关与格式化
// ---------------------------------------------------------------------------
test('colorEnabled: NO_COLOR wins, dumb term and non-TTY disable color', () => {
  assert.equal(colorEnabled({ isTTY: true, env: {} }), true)
  assert.equal(colorEnabled({ isTTY: false, env: {} }), false)
  assert.equal(colorEnabled({ isTTY: true, env: { NO_COLOR: '1' } }), false)
  assert.equal(colorEnabled({ isTTY: true, env: { TERM: 'dumb' } }), false)
})

test('paint emits ANSI only when enabled', () => {
  assert.equal(hasAnsi(paint('x', 'green', true)), true)
  assert.equal(paint('x', 'green', false), 'x')
})

test('formatMoney/formatAmount/formatPct: thousands, sign, unknown, currency symbol', () => {
  assert.equal(formatAmount(1234567.5), '1,234,568') // >= 10000 rounds
  assert.equal(formatAmount(1234.5), '1,234.50')
  assert.equal(formatAmount(-800), '-800')
  assert.equal(formatAmount(null), '—')
  assert.equal(formatMoney(256480, { currency: 'CNY' }), '¥256,480')
  assert.equal(formatMoney(-800, { currency: 'CNY' }), '-¥800')
  assert.equal(formatMoney(800, { currency: 'CNY', signed: true }), '+¥800')
  assert.equal(formatMoney(null, { currency: 'CNY' }), '—')
  assert.equal(formatPct(5.15), '5.15%')
  assert.equal(formatPct(5.15, 2, true), '+5.15%')
  assert.equal(formatPct(-3.2), '-3.20%')
  assert.equal(formatPct(null), '—')
  assert.equal(currencySymbol('HKD'), 'HK$')
  assert.equal(currencySymbol('CNY'), '¥')
})

// ---------------------------------------------------------------------------
// 3. renderTable 截断提示
// ---------------------------------------------------------------------------
test('renderTable shrinks and truncates wide content, reporting truncated=true', () => {
  const longRows = [['a_very_long_account_name', '贵州茅台股份有限公司名字很长', '123,456,789', '+12,345']]
  const wide = renderTable(['账户', '名称', '市值', '盈亏'], longRows, { width: 30 })
  assert.equal(wide.truncated, true)
  for (const line of wide.lines) assert.ok(displayWidth(line) <= 30, 'line within width: "' + line + '"')
  assert.ok(wide.lines.join('\n').includes('…'), 'uses ellipsis when truncated')

  const roomy = renderTable(['a', 'b'], [['1', '2']], { width: 80 })
  assert.equal(roomy.truncated, false)
})

// ---------------------------------------------------------------------------
// 4. 各屏渲染（有数据 + 空数据）
// ---------------------------------------------------------------------------
test('renderOverview shows totals/pnl/accounts/7d and asset classes', () => {
  const lines = renderOverview(sampleView(), { width: 80, color: false })
  const text = lines.join('\n')
  assert.match(text, /总资产\s+¥256,480/)
  assert.match(text, /持仓成本\s+¥231,920/)
  assert.match(text, /浮动盈亏\s+\+¥24,560/)
  assert.match(text, /账户数\s+2/)
  assert.match(text, /近7天变化\s+\+¥12,560/)
  assert.match(text, /资产分类/)
  assert.match(text, /股票/)
  assert.ok(!hasAnsi(text), 'plain text has no ANSI when color disabled')
})

test('renderOverview empty data degrades gracefully', () => {
  const lines = renderOverview(emptyView(), { width: 80 })
  const text = lines.join('\n')
  assert.match(text, /总资产\s+¥0/)
  assert.match(text, /样本不足/)
  assert.match(text, /暂无持仓/)
})

test('renderAccounts lists accounts with net-worth summary line', () => {
  const text = renderAccounts(sampleView(), { width: 90 }).join('\n')
  assert.match(text, /华泰证券/)
  assert.match(text, /富途/)
  assert.match(text, /净资产\s+¥256,480/)
})

test('renderAccounts empty branch points at account.upsert', () => {
  const text = renderAccounts(emptyView(), { width: 80 }).join('\n')
  assert.match(text, /暂无账户/)
})

test('renderPositions lists holdings with pnl and handles empty', () => {
  const text = renderPositions(sampleView(), { width: 100 }).join('\n')
  assert.match(text, /600519/)
  assert.match(text, /贵州茅台/)
  assert.match(text, /\+¥18,000/)
  assert.match(renderPositions(emptyView(), { width: 80 }).join('\n'), /暂无持仓/)
})

test('renderFlows lists events newest-first and handles empty', () => {
  const text = renderFlows(sampleView(), { width: 100 }).join('\n')
  assert.match(text, /2026-11-20/)
  assert.match(text, /分红派息/)
  assert.match(text, /¥50,000/)
  assert.match(renderFlows(emptyView(), { width: 80 }).join('\n'), /暂无流水/)
})

test('renderAnalysis shows TWR/XIRR/drawdown and warnings cleanly', () => {
  const text = renderAnalysis(sampleView(), { width: 80 }).join('\n')
  assert.match(text, /时间加权TWR/)
  assert.match(text, /资金加权XIRR\s+\+12\.40%/)
  assert.match(text, /最大回撤/)
  assert.match(text, /数据质量良好/)
})

test('renderPositions narrow width truncates with hint, wide content flagged', () => {
  const lines = renderPositions(sampleView(), { width: 28 }).join('\n')
  assert.match(lines, /表格过宽/)
})

// ---------------------------------------------------------------------------
// 5. NO_COLOR / 着色分支：同一内容，着色只加不可见转义
// ---------------------------------------------------------------------------
test('coloring adds ANSI but keeps visible layout identical to plain', () => {
  const view = sampleView()
  const plain = renderApp(initialNav(), view, { width: 78, height: 12, color: false }).join('\n')
  const colored = renderApp(initialNav(), view, { width: 78, height: 12, color: true }).join('\n')
  assert.ok(!hasAnsi(plain))
  assert.ok(hasAnsi(colored))
  // 去掉 ANSI 后，着色帧与纯文本帧一致
  const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '')
  assert.equal(strip(colored), plain)
})

// ---------------------------------------------------------------------------
// 6. 状态栏 / 底栏 / 完整帧高度
// ---------------------------------------------------------------------------
test('renderApp produces exactly `height` lines (status + body + footer)', () => {
  const lines = renderApp(initialNav(), sampleView(), { width: 80, height: 20, color: false })
  assert.equal(lines.length, 20)
})

test('renderApp notice renders on its own visible line without breaking height', () => {
  const lines = renderApp(initialNav(), sampleView(), { width: 46, height: 12, color: false, notice: '服务未运行，已退回离线直读账本' })
  assert.equal(lines.length, 12)
  assert.match(lines[1], /⚠ 服务未运行/)
  // 每一行都不超过终端宽度（含提示行）
  for (const line of lines) assert.ok(displayWidth(line) <= 46, 'line fits: "' + line + '"')
})

test('renderStatusBar shows currency + synced date and highlights current screen', () => {
  const bar = renderStatusBar({ screen: 'positions' }, { baseCurrency: 'CNY', syncedAt: '2026-12-07T00:00:00Z', width: 80, color: false })
  assert.match(bar, /本位币 CNY/)
  assert.match(bar, /同步 2026-12-07/)
  assert.match(bar, /持仓/)
})

test('renderFooter gives detail-aware hints', () => {
  assert.match(renderFooter(initialNav(), { width: 80 }), /1-5 切屏/)
  assert.match(renderFooter({ screen: 'accounts', index: 0, detail: { title: '账户详情 · 华泰证券', fields: [] } }, { width: 80 }), /Esc 返回/)
})

// ---------------------------------------------------------------------------
// 7. 导航状态机
// ---------------------------------------------------------------------------
const navCtx = () => ({ accounts: sampleView().accounts, positions: sampleView().positions, flows: sampleView().flows, baseCurrency: 'CNY' })

test('screenByNumber maps 1-5 and rejects out of range', () => {
  assert.deepEqual(SCREEN_KEYS, ['overview', 'accounts', 'positions', 'flows', 'analysis'])
  assert.equal(screenByNumber(1), 'overview')
  assert.equal(screenByNumber(5), 'analysis')
  assert.equal(screenByNumber(6), null)
  assert.equal(screenByNumber(0), null)
})

test('screen action switches screen and resets selection/detail', () => {
  let nav = { screen: 'accounts', index: 2, detail: { title: 'x' } }
  nav = reduceNav(nav, { type: 'screen', value: 3 }, navCtx())
  assert.equal(nav.screen, 'positions')
  assert.equal(nav.index, 0)
  assert.equal(nav.detail, null)
})

test('up/down moves selection and clamps at boundaries', () => {
  let nav = { screen: 'positions', index: 0, detail: null }
  nav = reduceNav(nav, { type: 'down' }, navCtx())
  assert.equal(nav.index, 1)
  nav = reduceNav(nav, { type: 'up' }, navCtx())
  nav = reduceNav(nav, { type: 'up' }, navCtx()) // already 0 -> clamp
  assert.equal(nav.index, 0)
  // move to bottom clamp
  nav = reduceNav({ screen: 'positions', index: 0, detail: null }, { type: 'down' }, navCtx())
  nav = reduceNav(nav, { type: 'down' }, navCtx())
  nav = reduceNav(nav, { type: 'down' }, navCtx()) // beyond length -> clamp to 2
  assert.equal(nav.index, 2)
})

test('overview/analysis have no list so up/down do nothing', () => {
  const nav = reduceNav({ screen: 'overview', index: 0, detail: null }, { type: 'down' }, navCtx())
  assert.equal(nav.index, 0)
})

test('enter opens detail for the selected row; escape/back closes it', () => {
  let nav = { screen: 'accounts', index: 1, detail: null }
  nav = reduceNav(nav, { type: 'enter' }, navCtx())
  assert.ok(nav.detail)
  assert.equal(nav.detail.type, 'account')
  assert.match(nav.detail.title, /富途/)
  assert.ok(nav.detail.fields.some(([k, v]) => k === '市值' && /¥77,280/.test(v)))
  // 详情态里上下不动
  const same = reduceNav(nav, { type: 'down' }, navCtx())
  assert.equal(same.index, 1)
  // 返回关闭详情
  nav = reduceNav(nav, { type: 'escape' }, navCtx())
  assert.equal(nav.detail, null)
})

test('enter on a screen with no list is a no-op', () => {
  const nav = reduceNav({ screen: 'overview', index: 0, detail: null }, { type: 'enter' }, navCtx())
  assert.equal(nav.detail, null)
})

test('reduceNav never mutates the input state', () => {
  const before = { screen: 'positions', index: 0, detail: null }
  const snapshot = JSON.parse(JSON.stringify(before))
  reduceNav(before, { type: 'down' }, navCtx())
  reduceNav(before, { type: 'enter' }, navCtx())
  assert.deepEqual(before, snapshot)
})

// ---------------------------------------------------------------------------
// 8. 键盘解析
// ---------------------------------------------------------------------------
test('parseKeys splits arrow sequences, enter, ctrl-c and plain keys', () => {
  assert.deepEqual(parseKeys('\x1b[A'), ['\x1b[A'])
  assert.deepEqual(parseKeys('\x1b[Bj1'), ['\x1b[B', 'j', '1'])
  assert.deepEqual(parseKeys('\r'), ['enter'])
  assert.deepEqual(parseKeys('\x03'), ['ctrl-c'])
})

test('keyToAction maps keys including quit and refresh', () => {
  assert.deepEqual(keyToAction('\x1b[A'), { type: 'up' })
  assert.deepEqual(keyToAction('j'), { type: 'down' })
  assert.deepEqual(keyToAction('enter'), { type: 'enter' })
  assert.deepEqual(keyToAction('q'), { type: 'quit' })
  assert.deepEqual(keyToAction('r'), { type: 'refresh' })
  assert.deepEqual(keyToAction('3'), { type: 'screen', value: 3 })
  assert.equal(keyToAction('x'), null)
})

// ---------------------------------------------------------------------------
// 9. 离线取数装配：buildViewModel / computeChange7d
// ---------------------------------------------------------------------------
test('computeChange7d picks nearest snapshot ~7 days before last and computes delta', () => {
  const series = [
    { date: '2026-01-01', totalValueBase: 100 },
    { date: '2026-05-01', totalValueBase: 150 },
    { date: '2026-05-08', totalValueBase: 180 },
  ]
  const c = computeChange7d(series)
  assert.equal(c.from, '2026-05-01')
  assert.equal(c.to, '2026-05-08')
  assert.equal(c.abs, 30)
  assert.equal(c.pct, 20)
  assert.equal(computeChange7d([{ date: '2026-01-01', totalValueBase: 100 }]), null)
})

test('buildViewModel assembles accounts/positions/flows from a ledger object offline', () => {
  const db = {
    baseCurrency: 'CNY', fx: { CNY: 1, HKD: 0.92 },
    accounts: [{ id: 'a1', name: '华泰证券', type: 'broker', currency: 'CNY' }, { id: 'a2', name: '富途', type: 'broker', currency: 'HKD' }],
    instruments: [
      { id: 'i1', symbol: '600519', name: '贵州茅台', market: 'CN', assetClass: 'stock', currency: 'CNY' },
      { id: 'i2', symbol: '00700', name: '腾讯控股', market: 'HK', assetClass: 'stock', currency: 'HKD' },
    ],
    holdings: [
      { id: 'h1', accountId: 'a1', instrumentId: 'i1', qty: 100, avgCost: 1500, manualPrice: 1680, currency: 'CNY' },
      { id: 'h2', accountId: 'a2', instrumentId: 'i2', qty: 200, avgCost: 380, manualPrice: 420, currency: 'HKD' },
    ],
    trades: [], historyBatches: [], budgets: [], updatedAt: '2026-12-07T00:00:00Z',
    historyEvents: [
      { id: 'e1', accountId: 'a1', kind: 'dividend', date: '2026-11-20', cashAmount: 520, currency: 'CNY', note: '分红' },
      { id: 'e2', accountId: 'a1', kind: 'deposit', date: '2026-11-01', cashAmount: 50000, currency: 'CNY', note: '工资' },
    ],
    snapshots: [
      { date: '2026-11-30', baseCurrency: 'CNY', totalValueBase: 240000, totalCostBase: 231920, totalPnlBase: 8080 },
      { date: '2026-12-07', baseCurrency: 'CNY', totalValueBase: 256480, totalCostBase: 231920, totalPnlBase: 24560 },
    ],
  }
  const view = buildViewModel(db)
  assert.equal(view.accounts.length, 2)
  assert.equal(view.positions.length, 2)
  assert.equal(view.flows.length, 2)
  // 最新流水在前
  assert.equal(view.flows[0].date, '2026-11-20')
  assert.equal(view.flows[0].kindLabel, '分红派息')
  // 港股按 fx 折算为本位币
  const hk = view.positions.find((p) => p.symbol === '00700')
  assert.equal(hk.valueBase, 77280) // 200*420*0.92
  assert.equal(view.syncedAt, '2026-12-07T00:00:00Z')
  assert.ok(view.change7d && view.change7d.abs === 16480)
})

// ---------------------------------------------------------------------------
// 10. 非 TTY 冒烟：runTui 只渲染一帧纯文本后返回（用临时空账本）
// ---------------------------------------------------------------------------
test('runTui non-TTY writes one plain frame and returns without a loop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-test-'))
  try {
    const { runTui } = await import('./tui.mjs')
    let written = ''
    const fakeOut = {
      isTTY: false, columns: 80, rows: 20,
      write: (s) => { written += s; return true },
      on() {}, off() {},
    }
    const fakeIn = { isTTY: false, on() {}, off() {}, once() {}, resume() {}, pause() {}, setRawMode() {} }
    await runTui({ dir, input: fakeIn, output: fakeOut, env: {} })
    assert.ok(written.length > 0)
    assert.match(written, /总资产/)
    assert.ok(!hasAnsi(written), 'non-TTY output has no ANSI colors')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 11. loadView 默认走离线直读（不要求服务/浏览器）
// ---------------------------------------------------------------------------
test('loadView defaults to offline ledger read with empty dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-offline-'))
  try {
    const { view, source } = await loadView({ serve: false, dir })
    assert.equal(source, 'offline')
    assert.equal(view.accounts.length, 0)
    assert.equal(view.summary.baseCurrency, 'CNY')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
