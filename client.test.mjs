import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

// client.js 由宿主模块加载器执行，Holdings 不导出。抽出函数本体，用桩渲染后点击
// 「更新行情」，锁住 reload 必须在参数里：漏接时 ReferenceError 会被 catch 显示成
// “reload is not defined”，行情其实已经写上、界面却不刷新。

function scan(src, i, onCode) {
  let mode = 'code'
  let quote = ''
  for (; i < src.length; i++) {
    const c = src[i]
    const next = src[i + 1]
    if (mode === 'line') { if (c === '\n') mode = 'code'; continue }
    if (mode === 'block') { if (c === '*' && next === '/') { mode = 'code'; i++ } continue }
    if (mode === 'string') {
      if (c === '\\') { i++; continue }
      if (c === quote) mode = 'code'
      continue
    }
    if (c === '/' && next === '/') { mode = 'line'; i++; continue }
    if (c === '/' && next === '*') { mode = 'block'; i++; continue }
    if (c === '"' || c === "'" || c === '`') { mode = 'string'; quote = c; continue }
    const jump = onCode(c, i)
    if (jump != null) return jump
  }
  return -1
}

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `missing function ${name}`)
  const parenAt = src.indexOf('(', start)
  let paren = 0
  const paramsEnd = scan(src, parenAt, (c, i) => {
    if (c === '(') paren++
    else if (c === ')') { paren--; if (paren === 0) return i }
    return null
  })
  assert.notEqual(paramsEnd, -1, `unclosed params of ${name}`)
  const bodyAt = src.indexOf('{', paramsEnd)
  let depth = 0
  const bodyEnd = scan(src, bodyAt, (c, i) => {
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return i }
    return null
  })
  assert.notEqual(bodyEnd, -1, `unclosed function ${name}`)
  return src.slice(start, bodyEnd + 1)
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((child) => walk(child, visit)); return }
  visit(node)
  walk(node.children, visit)
}

function realClientHelper(name) {
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const deps = name === 'identityKeyOf' ? '' : `${extractFunction(src, 'identityKeyOf')}
`
  return new Function(`${deps}${extractFunction(src, name)}
return ${name}`)()
}

const theme = { sub: '#888', text: '#111', border: '#ddd', card: '#fff', accent: '#36c', accent2: '#258', input: '#fff', shadow: 'none', red: '#c00', green: '#080' }

function renderHoldings(reload) {
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const sets = []
  const React = {
    useState(init) {
      const value = typeof init === 'function' ? init() : init
      return [value, (next) => { sets.push(typeof next === 'function' ? next(value) : next) }]
    },
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
  }
  const h = (type, props, ...children) => ({ type, props: props || {}, children })
  const T = { th: (c) => c, td: (c) => c, btn: () => ({}), input: () => ({}), card: () => ({}), label: () => ({}) }
  const Holdings = new Function('React', 'h', 'T', 'assetLabel', 'fmtMoney', 'Modal', 'currencyOptions', 'identityKeyOf', 'displayCodeOf', 'instrumentOfSavedHolding', `${extractFunction(src, 'Holdings')}\nreturn Holdings`)(
    React, h, T, (cls) => cls || '', () => '0', () => null, () => [], realClientHelper('identityKeyOf'), realClientHelper('displayCodeOf'), () => null,
  )
  const state = {
    ledger: {
      baseCurrency: 'CNY',
      fx: { CNY: 1 },
      accounts: [{ id: 'a1', name: '现金' }],
      instruments: [{ id: 'i1', symbol: '600519', name: '贵州茅台', market: 'CN', assetClass: 'stock' }],
      holdings: [{ id: 'h1', accountId: 'a1', instrumentId: 'i1', qty: 10, avgCost: 1500, currency: 'CNY', manualPrice: null, quotePrice: 1688 }],
    },
  }
  const tree = Holdings({ t: theme, state, call: async () => ({ ok: true, ledger: state.ledger }), busy: false, reload })
  const button = []
  walk(tree, (node) => { if (node.type === 'button' && textOf(node).includes('更新行情')) button.push(node) })
  assert.equal(button.length, 1)
  return { button: button[0], sets }
}

test('updating quotes reloads the ledger instead of reporting reload is not defined', async () => {
  let reloaded = 0
  const { button, sets } = renderHoldings(async () => { reloaded += 1 })
  const previous = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, updated: 1, warnings: [] }) })
  try {
    await button.props.onClick()
  } finally {
    globalThis.fetch = previous
  }
  assert.equal(sets.includes('reload is not defined'), false)
  assert.ok(sets.includes('已更新 1 条行情现价。手填价格仍然优先。'))
  assert.equal(reloaded, 1)
})

// 跨账户合并：同一代码只留一行、数量与加权成本合并、整行只读；
// 选定单个账户后仍逐条可编辑（编辑 / 删除只发生在具体账户里）。
function makeHoldings() {
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const sets = []
  const React = {
    useState(init) {
      const value = typeof init === 'function' ? init() : init
      return [value, (next) => { sets.push(typeof next === 'function' ? next(value) : next) }]
    },
    createElement(type, props, ...children) { return { type, props: props || {}, children } },
  }
  const h = (type, props, ...children) => ({ type, props: props || {}, children })
  const T = { th: (c) => c, td: (c) => c, btn: () => ({}), input: () => ({}), card: () => ({}), label: () => ({}) }
  const Holdings = new Function('React', 'h', 'T', 'assetLabel', 'fmtMoney', 'Modal', 'currencyOptions', 'identityKeyOf', 'displayCodeOf', 'instrumentOfSavedHolding', `${extractFunction(src, 'Holdings')}\nreturn Holdings`)(
    React, h, T, (cls) => cls || '', (n) => String(n ?? '—'), () => null, () => [], realClientHelper('identityKeyOf'), realClientHelper('displayCodeOf'), () => null,
  )
  return { Holdings, sets }
}

const mergedFixture = () => ({
  ledger: {
    baseCurrency: 'CNY',
    fx: { CNY: 1 },
    accounts: [{ id: 'a1', name: '银河' }, { id: 'a2', name: '银河证券' }],
    instruments: [{ id: 'i1', symbol: '002432', name: '九安医疗', market: 'CN', assetClass: 'stock' }],
    holdings: [
      { id: 'h1', accountId: 'a1', instrumentId: 'i1', qty: 1900, avgCost: 54.06, currency: 'CNY', manualPrice: null, quotePrice: 56.92, quoteChangePct: -4.4 },
      { id: 'h2', accountId: 'a2', instrumentId: 'i1', qty: 900, avgCost: 66.64, currency: 'CNY', manualPrice: null, quotePrice: 56.92, quoteChangePct: -4.4 },
    ],
  },
})

test('all-accounts view merges same-code holdings into one read-only row', () => {
  const { Holdings } = makeHoldings()
  const tree = Holdings({ t: theme, state: mergedFixture(), call: async () => ({ ok: true }), busy: false })
  const text = textOf(tree)
  const rows = []
  walk(tree, (node) => { if (node.type === 'tr' && textOf(node).includes('九安医疗')) rows.push(node) })
  assert.equal(rows.length, 1, 'same-code holdings must render as one merged row')
  assert.ok(text.includes('2800'), 'quantities are summed')
  assert.ok(text.includes('合并自 2 条'), 'header discloses the merge')
  assert.ok(text.includes('58.1'), 'unit cost is quantity-weighted: (1900*54.06+900*66.64)/2800 = 58.1036')
  assert.ok(!text.includes('操作'), 'the read-only view drops the action column entirely')
  assert.ok(text.includes('编辑 / 删除请进入对应账户'), 'the hint sentence still says where to edit')
  const actionButtons = []
  walk(tree, (node) => { if (node.type === 'button' && ['编辑', '删除'].some((t2) => textOf(node).includes(t2))) actionButtons.push(node) })
  assert.equal(actionButtons.length, 0, 'no edit/delete buttons in the read-only view')
  // 单账户视图保留「操作」列：编辑 / 删除只发生在具体账户里。
  const single = Holdings({ t: theme, state: mergedFixture(), call: async () => ({ ok: true }), busy: false, accountId: 'a1' })
  assert.ok(textOf(single).includes('操作'), 'the single-account view keeps the action column')
})

test('metadata updates follow the saved holding, not the first matching code', () => {
  const pick = realClientHelper('instrumentOfSavedHolding')
  const ledger = {
    instruments: [
      { id: 'INS_STOCK', symbol: '000001', market: 'CN', assetClass: 'stock' },
      { id: 'INS_FUND', symbol: '000001', market: 'FUND', assetClass: 'fund' },
    ],
  }
  assert.equal(pick(ledger, { instrumentId: 'INS_FUND' }).id, 'INS_FUND', 'same-code stock must not shadow the saved fund')
  assert.equal(pick(ledger, { instrumentId: 'INS_STOCK' }).id, 'INS_STOCK')
  assert.equal(pick(ledger, { instrumentId: 'missing' }), null)
  assert.equal(pick(ledger, null), null)
})

test('historyDefaultEnd：IB Flex 的 API 回补默认结束日是昨天（本地日期），其它连接器不预填', () => {
  const end = realClientHelper('historyDefaultEnd')
  assert.equal(end('ib', 'flex', new Date(2026, 11, 9, 1, 30)), '2026-12-08')
  assert.equal(end('ib', 'flex', new Date(2026, 0, 1)), '2025-12-31', '跨年也按本地日历往前一天')
  assert.equal(end('ib', 'native', new Date(2026, 11, 9)), '')
  assert.equal(end('schwab', 'native', new Date(2026, 11, 9)), '')
  assert.equal(end(undefined, undefined, new Date(2026, 11, 9)), '')
})

test('historyFailureText：上次自动回补失败的文案，带失败时间；没有失败记录就什么都不显示', () => {
  const text = realClientHelper('historyFailureText')
  const stamp = (v) => v === '2026-12-09T13:00:00.000Z' ? '2026/12/9 21:00:00' : String(v || '')
  assert.equal(text({ lastError: { message: 'IB Flex 报表尚不可用（错误码 1003）', at: '2026-12-09T13:00:00.000Z' } }, stamp), '上次自动回补失败：IB Flex 报表尚不可用（错误码 1003）（2026/12/9 21:00:00）')
  assert.equal(text({ lastError: { message: 'x' } }, stamp), '上次自动回补失败：x')
  assert.equal(text({ lastTo: '2026-12-08' }, stamp), '')
  assert.equal(text(undefined, stamp), '')
  assert.equal(text({ lastError: { at: 't' } }, stamp), '')
})

test('displayCodeOf renders the agreed full local code in the holdings table', () => {
  const code = realClientHelper('displayCodeOf')
  assert.equal(code({ symbol: '600519', market: 'CN', assetClass: 'stock' }), '600519.SH')
  assert.equal(code({ symbol: '000001', market: 'CN', assetClass: 'stock' }), '000001.SZ')
  assert.equal(code({ symbol: '430047', market: 'CN', assetClass: 'stock' }), '430047.BJ')
  assert.equal(code({ symbol: '510300', market: 'CN', assetClass: 'etf' }), '510300.SH')
  assert.equal(code({ symbol: '700.HK', market: 'HK', assetClass: 'stock' }), '00700.HK')
  assert.equal(code({ symbol: 'AAPL', market: 'US', assetClass: 'stock' }), 'AAPL.US')
  assert.equal(code({ symbol: 'BRK.B', market: 'US', assetClass: 'stock' }), 'BRK.B.US')
  assert.equal(code({ symbol: '000001', market: 'FUND', assetClass: 'fund' }), '000001.OF')
  assert.equal(code({ symbol: 'CNY.CASH', market: 'CASH', assetClass: 'cash' }), 'CASH:CNY')
  assert.equal(code({ symbol: 'CREDIT.BALANCE', market: 'CASH', assetClass: 'cash', currency: 'CNY' }), 'CREDIT.BALANCE')
  assert.equal(code(null), '')
})

test('merged rows flag mixed currencies and holdings without a price', () => {
  const { Holdings } = makeHoldings()
  const state = {
    ledger: {
      baseCurrency: 'CNY',
      fx: { CNY: 1, USD: 7 },
      accounts: [{ id: 'a1', name: 'A' }, { id: 'a2', name: 'B' }],
      instruments: [{ id: 'i1', symbol: 'AAPL', name: '苹果', market: 'US', assetClass: 'stock', currency: 'USD' }],
      holdings: [
        { id: 'h1', accountId: 'a1', instrumentId: 'i1', qty: 10, avgCost: 180, currency: 'USD', manualPrice: null, quotePrice: 200 },
        { id: 'h2', accountId: 'a2', instrumentId: 'i1', qty: 5, avgCost: 180, currency: 'CNY', manualPrice: null, quotePrice: 1400 },
        { id: 'h3', accountId: 'a2', instrumentId: 'i1', qty: 2, avgCost: null, currency: 'USD', manualPrice: null, quotePrice: null },
      ],
    },
  }
  const text = textOf(Holdings({ t: theme, state, call: async () => ({ ok: true }), busy: false }))
  assert.ok(text.includes('多币种'), 'mixed-currency merge is labelled')
  assert.ok(text.includes('另有 1 条无价'), 'partially valued merge discloses the unpriced rows')
  assert.ok(text.includes('苹果 AAPL.US'), 'display code is used in the table')
})

// 负数量的持仓行（现金负债 / 股票空头）在持仓表里如实显示负数：界面不取绝对值、不当 0。
test('negative quantities render as real negative rows: cash debt and a stock short', () => {
  const { Holdings } = makeHoldings()
  const state = {
    ledger: {
      baseCurrency: 'CNY',
      fx: { CNY: 1, USD: 8 },
      accounts: [{ id: 'a1', name: 'IBKR' }],
      instruments: [
        { id: 'c1', symbol: 'USD.CASH', name: 'USD cash', market: 'CASH', assetClass: 'cash', currency: 'USD' },
        { id: 's1', symbol: 'SHORT', name: '短期标的', market: 'US', assetClass: 'stock', currency: 'USD' },
      ],
      holdings: [
        { id: 'h1', accountId: 'a1', instrumentId: 'c1', qty: -99.5, avgCost: 1, currency: 'USD', manualPrice: null, sourcePrice: 1 },
        { id: 'h2', accountId: 'a1', instrumentId: 's1', qty: -100, avgCost: 60, currency: 'USD', manualPrice: null, sourcePrice: 50 },
      ],
    },
  }
  const tree = Holdings({ t: theme, state, call: async () => ({ ok: true }), busy: false })
  const rows = []
  walk(tree, (node) => { if (node.type === 'tr' && textOf(node).includes('USD cash')) rows.push(textOf(node)) })
  assert.equal(rows.length, 1)
  // 数量与市值都带负号：现金负债就是负的，界面不取绝对值、不当 0。
  assert.ok(rows[0].includes('-99.5'), rows[0])
  assert.ok(rows[0].includes('-796'), rows[0])
  // 股票空头同理：数量 −100、市值 −100×50×8 = −40000。
  const shortRows = []
  walk(tree, (node) => { if (node.type === 'tr' && textOf(node).includes('短期标的')) shortRows.push(textOf(node)) })
  assert.equal(shortRows.length, 1)
  assert.ok(shortRows[0].includes('-100'), shortRows[0])
  assert.ok(shortRows[0].includes('-40000'), shortRows[0])
  // 分组小计同样是负数。
  assert.ok(textOf(tree).includes('-796'), 'the cash group subtotal keeps the negative sign')
})

// ---------- 仪表盘环形图：净值与负债分开显示 ----------
// 负责人的场景：IBKR 融资账户，多头 100,000 + 现金 −30,000。
// 旧实现 `.filter(a => a.value > 0)` 之后再用过滤后的合计当「总资产」，中心数字显示 100,000（高估 30,000），
// 而且负债那一分类在环图与图例里完全消失。现在：中心 = summary.totalValueBase（真实净值），
// 环图分段的分母 = 正数分段之和（conic-gradient 只能画正区间，这样才是一整圈），负债单列在图例里。
function renderCharts(summary, group = 'assetClasses') {
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  // 组件的唯一 useState 就是「按账户 / 按类别 / 按币种」，这里直接把初始值定住。
  const React = { useState(init) { return [group ?? (typeof init === 'function' ? init() : init), () => {}] } }
  const T = { btn: () => ({}), input: () => ({}) }
  const axisMarks = (len) => (len > 0 ? [0, Math.floor((len - 1) / 2), len - 1] : [])
  const DashboardCharts = new Function('React', 'h', 'T', 'assetLabel', 'fmtMoney', 'fmtCompact', 'axisMarks',
    `${extractFunction(src, 'assetLabel')}\n${extractFunction(src, 'fmtMoney')}\n${extractFunction(src, 'fmtCompact')}\n${extractFunction(src, 'DashboardCharts')}\nreturn DashboardCharts`)(
    React, h, T, (cls) => ({ stock: '股票', fund: '基金', etf: 'ETF', cash: '现金', bond: '债券', crypto: '加密资产', other: '其他' })[cls] || cls || '其他',
    new Function(`${extractFunction(src, 'fmtMoney')}\nreturn fmtMoney`)(),
    new Function(`${extractFunction(src, 'fmtCompact')}\nreturn fmtCompact`)(),
    axisMarks,
  )
  const state = { summary: { baseCurrency: 'CNY', history: [], accounts: [], assetClasses: [], currencies: [], ...summary }, ledger: { accounts: [{ id: 'a1', name: 'IBKR 融资账户' }] } }
  return DashboardCharts({ t: theme, state, call: async () => ({ ok: true }), busy: false })
}

// 「多头 100,000 + 现金 −30,000」：按类别分布。
const leveragedSummary = (over = {}) => ({
  baseCurrency: 'CNY',
  totalValueBase: 70000,
  assetClasses: [
    { assetClass: 'stock', valueBase: 100000 },
    { assetClass: 'cash', valueBase: -30000 },
  ],
  accounts: [],
  currencies: [],
  history: [],
  ...over,
})
const chartsNodes = (tree, pred) => { const hits = []; walk(tree, (n) => { if (pred(n)) hits.push(n) }); return hits }
const donutOf = (tree) => chartsNodes(tree, (n) => n.props.role === 'img' && String(n.props['aria-label'] || '').includes('环形图'))[0]
const donutCenter = (tree) => {
  const donut = donutOf(tree)
  return donut ? textOf(donut) : ''
}

test('donut centre shows the real net worth (assets minus debt), not the filtered positive sum', () => {
  const tree = renderCharts(leveragedSummary())
  // 净值 70,000 → fmtCompact 是「7万」；旧实现会把正数分类合计 100,000 写成「10万」。
  assert.ok(donutCenter(tree).includes('7万'), donutCenter(tree))
  assert.ok(!donutCenter(tree).includes('10万'), '必须不是过滤后的正数合计')
  assert.ok(donutCenter(tree).includes('净值'), '有负债时中心标注为净值而不是总资产')
})

test('legend lists the negative class with its negative amount and a 负债 tag', () => {
  const tree = renderCharts(leveragedSummary())
  const text = textOf(tree)
  assert.ok(text.includes('现金'), '负的现金分类要出现在图例里')
  assert.ok(text.includes('-30,000'), '金额显示为负数：' + text)
  assert.ok(text.includes('负债'), '负数分类带「负债」标签')
  // 对账行：资产 100,000 · 负债 -30,000 = 净值 70,000
  assert.ok(text.includes('资产 100,000'), text)
  assert.ok(text.includes('净值 70,000'), text)
})

test('segment percentages use the positive sum as denominator, so debt never pushes them past 100%', () => {
  const tree = renderCharts(leveragedSummary())
  const background = String(donutOf(tree).props.style.background)
  // 唯一分段：0% → 100%（若误用净值 70,000 当分母会变成 142.86%）。
  assert.ok(background.includes('0.00% 100.00%'), background)
  const percents = [...background.matchAll(/([\d.]+)%/g)].map((m) => Number(m[1]))
  assert.ok(percents.length && percents.every((p) => p <= 100), '每个分段百分比都必须 ≤ 100%：' + background)
  // 多段 + 大额负债同样不越界。
  const heavy = renderCharts(leveragedSummary({
    totalValueBase: 1000,
    assetClasses: [{ assetClass: 'stock', valueBase: 90000 }, { assetClass: 'bond', valueBase: 11000 }, { assetClass: 'cash', valueBase: -100000 }],
  }))
  const bg = String(donutOf(heavy).props.style.background)
  for (const m of bg.matchAll(/([\d.]+)%/g)) assert.ok(Number(m[1]) <= 100, bg)
})

test('regression: with only positive classes the centre still equals the segment total and reads 总资产', () => {
  const tree = renderCharts(leveragedSummary({
    totalValueBase: 130000,
    assetClasses: [{ assetClass: 'stock', valueBase: 100000 }, { assetClass: 'cash', valueBase: 30000 }],
  }))
  assert.ok(donutCenter(tree).includes('13万'), donutCenter(tree))
  assert.ok(donutCenter(tree).includes('总资产'), '没有负债时沿用原来的标注')
  const background = String(donutOf(tree).props.style.background)
  assert.ok(background.includes('0.00% 76.92%'), background)
  assert.ok(background.includes('76.92% 100.00%'), background)
  // 全正场景不加对账行（中心本来就等于分段合计），也不出现任何「负债」字样——观感与旧版一致。
  assert.ok(!textOf(tree).includes('负债'), '全正场景不引入新文案')
  assert.ok(!textOf(tree).includes('资产 130,000'), '全正场景不加对账行')
})

test('all-negative and zero net worth edge cases never print 导入持仓后显示分布 / NaN%', () => {
  // 极端：只剩融资负债，没有任何正数分段。
  const onlyDebt = renderCharts({ totalValueBase: -30000, assetClasses: [{ assetClass: 'cash', valueBase: -30000 }] })
  const debtText = textOf(onlyDebt)
  assert.ok(debtText.includes('-30,000'), debtText)
  assert.ok(debtText.includes('负债'), debtText)
  assert.ok(!debtText.includes('导入持仓后显示分布'), '有负债就不能说没有数据')
  assert.ok(!debtText.includes('NaN'), debtText)
  // 净值为 0：不除零、不出 NaN%。
  const zero = renderCharts({ totalValueBase: 0, assetClasses: [{ assetClass: 'stock', valueBase: 1000 }, { assetClass: 'cash', valueBase: -1000 }] })
  assert.ok(!textOf(zero).includes('NaN'), textOf(zero))
  assert.ok(!String(donutOf(zero)?.props?.style?.background || '').includes('NaN'), String(donutOf(zero)?.props?.style?.background))
})

// 入库核验：待确认标的有独立面板，且绝不与已确认的同代码标的合并成一行。
const pendingFixture = () => ({
  ledger: {
    baseCurrency: 'CNY', fx: { CNY: 1, HKD: 0.9 },
    accounts: [{ id: 'a1', name: 'A' }, { id: 'a2', name: 'B' }],
    instruments: [
      { id: 'i1', symbol: '00700', name: '腾讯控股', market: 'HK', assetClass: 'stock', currency: 'HKD' },
      { id: 'i2', symbol: '00700', name: '00700', market: 'HK', assetClass: 'stock', currency: 'HKD', verification: { status: 'pending', reason: '核验查询失败：catalog offline', candidates: [{ symbol: '00700', market: 'HK', name: '腾讯控股', securityType: '港股', assetClass: 'stock', provider: 'eastmoney' }] } },
    ],
    holdings: [
      { id: 'h1', accountId: 'a1', instrumentId: 'i1', qty: 100, avgCost: 300, currency: 'HKD', manualPrice: null, quotePrice: 400, quoteChangePct: 1.2 },
      { id: 'h2', accountId: 'a2', instrumentId: 'i2', qty: 200, avgCost: 310, currency: 'HKD', manualPrice: null, quotePrice: 400, quoteChangePct: 1.2 },
    ],
  },
})

function findButtons(tree, label) {
  const hits = []
  walk(tree, (node) => { if (node.type === 'button' && textOf(node).includes(label)) hits.push(node) })
  return hits
}

test('pending instruments get a confirmation panel and stay split from confirmed same-code rows', () => {
  const { Holdings } = makeHoldings()
  const calls = []
  const tree = Holdings({ t: theme, state: pendingFixture(), call: async (op, payload) => { calls.push({ op, payload }); return { ok: true, result: {} } }, busy: false })
  const text = textOf(tree)
  assert.ok(text.includes('待确认标的 · 1'), 'the pending panel renders')
  assert.ok(text.includes('核验查询失败'), 'the pending reason is shown')
  assert.ok(text.includes('影响 1 条持仓'), 'impact is disclosed')
  assert.ok(text.includes('腾讯控股 · 00700.HK · 港股'), 'candidates render with name, code and type')
  // 同一代码的两条持仓（一条已确认、一条待确认）不得合并成一行。
  const rows = []
  walk(tree, (node) => { if (node.type === 'tr' && (textOf(node).includes('100') || textOf(node).includes('200'))) rows.push(node) })
  const mergedRows = rows.filter((node) => textOf(node).includes('300') && textOf(node).includes('310'))
  assert.equal(mergedRows.length, 0, 'confirmed and pending same-code rows must not share one merged row')
  const tags = []
  walk(tree, (node) => { if (node.type === 'small' && textOf(node) === '待确认') tags.push(node) })
  assert.equal(tags.length, 1, 'the pending row carries the 待确认 tag')
})

test('adopting a candidate confirms via instrument.confirm; keep-as-is sends no identity fields', async () => {
  const { Holdings } = makeHoldings()
  const calls = []
  const tree = Holdings({ t: theme, state: pendingFixture(), call: async (op, payload) => { calls.push({ op, payload }); return { ok: true, result: {} } }, busy: false })
  const adopt = findButtons(tree, '采用所选候选')
  assert.equal(adopt.length, 1)
  await adopt[0].props.onClick()
  assert.deepEqual(calls[0], {
    op: 'instrument.confirm',
    payload: { id: 'i2', confirm: true, symbol: '00700', market: 'HK', name: '腾讯控股', assetClass: 'stock', securityType: '港股' },
  }, 'adoption pins the candidate identity — including its asset class — with confirm:true')
  const keep = findButtons(tree, '保留现状')
  assert.equal(keep.length, 1)
  await keep[0].props.onClick()
  assert.deepEqual(calls[1], { op: 'instrument.confirm', payload: { id: 'i2', confirm: true } }, 'keep-as-is only marks the entry verified')
})

test('adopting a stock candidate for a pending fund also fixes the asset class', async () => {
  const state = pendingFixture()
  // 同花顺报错身份的典型场景：待确认条目是 FUND/000001，候选是平安银行股票档。
  state.ledger.instruments = [
    { id: 'i2', symbol: '000001', name: '000001', market: 'FUND', assetClass: 'fund', currency: 'CNY', verification: { status: 'pending', reason: '公开目录候选与快照声明的市场或类别不一致', candidates: [{ symbol: '000001', market: 'CN', name: '平安银行', securityType: 'A股', assetClass: 'stock', provider: 'eastmoney' }] } },
  ]
  state.ledger.holdings = [{ id: 'h2', accountId: 'a1', instrumentId: 'i2', qty: 3, avgCost: 1.2, currency: 'CNY', manualPrice: null, quotePrice: 1.5 }]
  const { Holdings } = makeHoldings()
  const calls = []
  const tree = Holdings({ t: theme, state, call: async (op, payload) => { calls.push({ op, payload }); return { ok: true, result: {} } }, busy: false })
  const adopt = findButtons(tree, '采用所选候选')
  await adopt[0].props.onClick()
  assert.deepEqual(calls[0].payload, {
    id: 'i2', confirm: true, symbol: '000001', market: 'CN', name: '平安银行', assetClass: 'stock', securityType: 'A股',
  }, 'the stock candidate carries assetClass stock so the confirmed entry is valued as a stock')
})

test('editing a holding binds its id so an edit cannot spill onto a same-code sibling', async () => {
  const state = {
    ledger: {
      baseCurrency: 'CNY', fx: { CNY: 1 },
      accounts: [{ id: 'a1', name: 'A' }],
      instruments: [
        { id: 'STOCK', symbol: '000001', name: '平安银行', market: 'CN', assetClass: 'stock', currency: 'CNY' },
        { id: 'FUND', symbol: '000001', name: '华夏成长', market: 'CN', assetClass: 'fund', currency: 'CNY' },
      ],
      holdings: [
        { id: 'h1', accountId: 'a1', instrumentId: 'STOCK', qty: 100, avgCost: 10, currency: 'CNY', manualPrice: null, quotePrice: 11 },
        { id: 'h2', accountId: 'a1', instrumentId: 'FUND', qty: 3, avgCost: 1.2, currency: 'CNY', manualPrice: null, quotePrice: 1.5 },
      ],
    },
  }
  const { Holdings, sets } = makeHoldings()
  const tree = Holdings({ t: theme, state, call: async () => ({ ok: true }), busy: false, accountId: 'a1' })
  const edit = findButtons(tree, '编辑')
  assert.equal(edit.length, 2, 'both rows are editable in the single-account view')
  await edit[0].props.onClick()
  const form = sets.find((s) => s && typeof s === 'object' && s.symbol === '000001' && s.assetClass === 'stock')
  assert.ok(form, 'the edit form state is opened')
  assert.equal(form.id, 'h1', 'the edit form is bound to the saved holding id')
  assert.equal(form.assetClass, 'stock', 'identity fields come from the original row, not a sibling')
})

test('holdings split into per-class tabs with ETFs counted as stocks', async () => {
  const state = {
    ledger: {
      baseCurrency: 'CNY', fx: { CNY: 1 },
      accounts: [{ id: 'a1', name: 'A' }],
      instruments: [
        { id: 'S', symbol: '600519', name: '贵州茅台', market: 'CN', assetClass: 'stock', currency: 'CNY' },
        { id: 'E', symbol: '510300', name: '沪深300ETF', market: 'CN', assetClass: 'etf', currency: 'CNY' },
        { id: 'F', symbol: '005827', name: '易方达蓝筹', market: 'FUND', assetClass: 'fund', currency: 'CNY' },
        { id: 'C', symbol: 'CNY.CASH', name: '人民币现金', market: 'CASH', assetClass: 'cash', currency: 'CNY' },
      ],
      holdings: [
        { id: 'h1', accountId: 'a1', instrumentId: 'S', qty: 1, avgCost: 1500, currency: 'CNY', manualPrice: null, quotePrice: 1688 },
        { id: 'h2', accountId: 'a1', instrumentId: 'E', qty: 100, avgCost: 3.9, currency: 'CNY', manualPrice: null, quotePrice: 4.1 },
        { id: 'h3', accountId: 'a1', instrumentId: 'F', qty: 10, avgCost: 2, currency: 'CNY', manualPrice: null, quotePrice: 2.3 },
        { id: 'h4', accountId: 'a1', instrumentId: 'C', qty: 1000, avgCost: null, currency: 'CNY', manualPrice: 1, quotePrice: null },
      ],
    },
  }
  const { Holdings, sets } = makeHoldings()
  const tree = Holdings({ t: theme, state, call: async () => ({ ok: true }), busy: false, accountId: 'a1' })
  const tabs = []
  walk(tree, (node) => { if (node.type === 'button' && node.props.role === 'tab') tabs.push(node) })
  const labels = tabs.map((b) => textOf(b))
  assert.deepEqual(labels, ['全部 · 4', '股票 · 2', '基金 · 1', '现金 · 1'], 'ETFs count under 股票; no separate ETF tab')
  assert.ok(tabs[0].props['aria-selected'], 'the all view is selected by default')
  // 默认按资产类别分组时，ETF 和股票同属一个分组（测试桩里 assetLabel 直通，键是原始 class）。
  const classGroups = []
  walk(tree, (node) => { if (node.type === 'tr' && textOf(node).includes(' 项 · ')) classGroups.push(textOf(node)) })
  assert.ok(classGroups.some((g) => g.startsWith('stock') && g.includes('2 项')), 'stocks and ETFs share one stock group')
  assert.ok(!classGroups.some((g) => g.startsWith('etf')), 'no ETF group is rendered')
  const stockTab = tabs.find((b) => textOf(b).startsWith('股票'))
  stockTab.props.onClick()
  assert.ok(sets.includes('stock'), 'clicking the stock tab filters to stocks + ETFs')
  tabs.find((b) => textOf(b).startsWith('基金')).props.onClick()
  assert.ok(sets.includes('fund'), 'clicking a tab switches the class filter')
})

test('credit-card liabilities stay out of the all-holdings view', () => {
  const state = {
    ledger: {
      baseCurrency: 'CNY', fx: { CNY: 1 },
      accounts: [{ id: 'a1', name: '银河', type: 'broker' }, { id: 'card', name: '招商信用卡', type: 'credit' }],
      instruments: [
        { id: 'S', symbol: '600519', name: '贵州茅台', market: 'CN', assetClass: 'stock', currency: 'CNY' },
        { id: 'C', symbol: 'CNY.CASH', name: '人民币账单', market: 'CASH', assetClass: 'cash', currency: 'CNY' },
      ],
      holdings: [
        { id: 'h1', accountId: 'a1', instrumentId: 'S', qty: 1, avgCost: 1500, currency: 'CNY', manualPrice: null, quotePrice: 1688 },
        { id: 'h2', accountId: 'card', instrumentId: 'C', qty: 8640, avgCost: 1, currency: 'CNY', manualPrice: 1, quotePrice: null },
      ],
    },
  }
  const { Holdings } = makeHoldings()
  const text = textOf(Holdings({ t: theme, state, call: async () => ({ ok: true }), busy: false }))
  assert.ok(!text.includes('人民币账单'), 'the credit balance is not listed as a holding')
  assert.ok(text.includes('另有 1 条信用卡 / 借款负债在账户页展示'), 'the hidden liability is disclosed with a count')
  // 选中信用卡账户本身仍能看到这条负债行（余额在那里维护），并按币种现金行展示。
  const single = textOf(Holdings({ t: theme, state, call: async () => ({ ok: true }), busy: false, accountId: 'card' }))
  assert.ok(single.includes('人民币账单'), 'entering the credit account still shows its balance row')
  assert.ok(single.includes('CASH:CNY'), 'the balance reads as a CNY cash line, not a made-up code')
  assert.ok(single.includes('8640'), 'with the amount editable in place')
})

// ---- 新增账户向导：导入即完成（自动关窗），step 3 只留「导入此账户」----
// 负责人反馈：选中一个未导入的账户后，step 3 同时出现「导入此账户」和「完成」；导入前点「完成」
// 什么都没做却叫完成。现在导入成功即自动关窗并打开该账户，「完成」整块移除。
//
// client.js 由宿主加载器执行、DataSources 不导出：把整份源码放进 vm 跑一遍（web-app 同款的加载器
// shim，另在插件导出处带出 DataSources 与收尾纯函数）。React 桩带真正的 hook 槽位——state 按调用
// 顺序存放、effect 渲染后执行——fetch 换成内存桩，于是能像用户一样「使用此授权」→ 选账户 →
// 「导入此账户」，逐步断言渲染结果、请求形状与调用顺序。数据全部虚构。

// 一条演示授权下两个子账户：甲已导入（绑定本地账户 ACC_DEMO_1），乙未导入。
// 富途走 MCP（向导里用「已有授权 → 使用此授权」进入）；IB 走本机 Gateway（不依赖浏览器登录状态，
// 独立「连接」页点「授权并读取账户」即可读出账户）。
function importFixture(connector = 'futu') {
  const gateway = connector === 'ib'
  const transport = gateway ? 'native' : 'mcp'
  const accounts = [
    { id: 'DEMO-1', name: '演示券商 · 子账户甲', currency: 'HKD', imported: true, sourceId: 'SRC_DEMO_1', accountId: 'ACC_DEMO_1', accountName: '演示账户甲' },
    { id: 'DEMO-2', name: '演示券商 · 子账户乙', currency: 'HKD', imported: false, sourceId: null, accountId: null, accountName: null },
  ]
  const sources = [{ id: 'SRC_DEMO_1', name: '演示账户甲', connector, transport, authId: 'AUTH_DEMO', brokerAccountId: 'DEMO-1', accountId: 'ACC_DEMO_1', schedule: { kind: 'daily', time: '21:00' }, enabled: true, lastStatus: 'ok' }]
  const authorizations = [{ id: 'AUTH_DEMO', connector, transport, label: '演示登录', config: gateway ? { gatewayUrl: 'https://localhost:5000/v1/api', trustLocalGateway: false } : {}, accounts, credentialsConfigured: true, lastError: null }]
  const state = { ledger: { baseCurrency: 'CNY', accounts: [{ id: 'ACC_DEMO_1', name: '演示账户甲', currency: 'HKD' }], holdings: [], trades: [], historyEvents: [] } }
  const calls = []
  const fetch = async (path, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null
    calls.push({ method: opts.method || 'GET', path, body })
    const send = (data) => ({ ok: true, status: 200, json: async () => data })
    if (path === '/portfolio/api/sources') return send({ ok: true, sources, authorizations, connectors: [] })
    if (path === '/portfolio/api/sources/auth/create') return send({ ok: true, auth: authorizations[0] })
    if (path === '/portfolio/api/sources/auth/accounts') return send({ ok: true, accounts, warnings: [] })
    if (path === '/portfolio/api/sources/connect') {
      // 与后端 connectSource 的响应同形：已保存的 source（带 schedule / enabled）+ account + created / alreadyImported。
      const source = { id: 'SRC_DEMO_2', name: '演示账户乙', connector, transport, ...body.source, accountId: 'ACC_DEMO_2', lastStatus: 'ok' }
      sources.push(source)
      accounts[1] = { ...accounts[1], imported: true, sourceId: source.id, accountId: 'ACC_DEMO_2', accountName: '演示账户乙' }
      return send({ ok: true, source, account: { id: 'ACC_DEMO_2', name: '演示账户乙', currency: 'HKD' }, created: true, alreadyImported: false, sources, authorizations })
    }
    throw new Error('测试没有定义这个请求：' + path)
  }
  return { state, authorizations, calls, fetch }
}

function mountDataSources(api) {
  const raw = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const anchored = raw.replace(/return \{(\r?\n)(\s*)inject: \['slots'\],/, (m, nl, indent) =>
    `window.__underTest = { DataSources, palette, afterImportAction, importedMessage, scheduleSummary }${nl}    return {${nl}${indent}inject: ['slots'],`)
  assert.notEqual(anchored, raw, 'client.js 末尾的插件导出锚点变了——更新这里的注入')
  const slot = { hooks: [], cursor: 0, dirty: false, effects: [] }
  const NEVER = Symbol('no-deps-yet')
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(init) {
      const i = slot.cursor++
      const hook = slot.hooks[i] || (slot.hooks[i] = { value: typeof init === 'function' ? init() : init })
      return [hook.value, (next) => {
        const value = typeof next === 'function' ? next(hook.value) : next
        if (!Object.is(value, hook.value)) { hook.value = value; slot.dirty = true }
      }]
    },
    useRef: (value) => { const i = slot.cursor++; return slot.hooks[i] || (slot.hooks[i] = { current: value }) },
    useEffect(fn, deps) {
      const i = slot.cursor++
      const hook = slot.hooks[i] || (slot.hooks[i] = { deps: NEVER, cleanup: null })
      if (!deps || hook.deps === NEVER || deps.some((d, k) => !Object.is(d, hook.deps[k]))) {
        slot.effects.push(() => { if (hook.cleanup) hook.cleanup(); hook.cleanup = fn() })
      }
      hook.deps = deps
    },
  }
  const win = { React }
  win.__ModuleLoader__ = { load: (plugin) => plugin.factory(() => React) }
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  const sandbox = {
    window: win, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, document: { hidden: false },
    fetch: api.fetch, setInterval: () => 0, clearInterval() {}, setTimeout, clearTimeout, queueMicrotask, console,
  }
  createContext(sandbox)
  runInContext(anchored, sandbox)
  const app = { ...win.__underTest, React, slot, props: null, tree: null }
  app.render = () => { slot.cursor = 0; slot.dirty = false; app.tree = app.DataSources(app.props) }
  return app
}

// 渲染到稳定：effect 执行完、异步请求都落地、期间没有再改 state 为止。
async function settle(app) {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
  for (let round = 0; round < 60; round++) {
    app.render()
    for (const effect of app.slot.effects.splice(0)) effect()
    for (let i = 0; i < 3; i++) await tick()
    if (!app.slot.dirty && !app.slot.effects.length) return
  }
  assert.fail('DataSources 渲染 60 轮后仍未稳定')
}

const findAll = (node, pred) => { const hits = []; walk(node, (n) => { if (pred(n)) hits.push(n) }); return hits }
const importStep = (tree) => findAll(tree, (n) => n.type === 'section' && n.props['aria-label'] === '导入账户')
const IMPORT_HINT = '一次导入一个；这个登录下的其他子账户，导入后在「账户 → 授权账号」里补导入，不用重新授权。'
// 导入前后各数一次「读来源 / 重读授权下的账户」的请求数，断言的是增量，不依赖进入 step 2 走的是哪条路。
const requestCounts = (fx) => ({
  sources: fx.calls.filter((c) => c.method === 'GET' && c.path === '/portfolio/api/sources').length,
  accounts: fx.calls.filter((c) => c.method === 'POST' && c.path === '/portfolio/api/sources/auth/accounts').length,
})
const diffCounts = (before, after) => ({ sources: after.sources - before.sources, accounts: after.accounts - before.accounts })

// 像用户一样走到 step 2：等首屏读完来源 → 点一个读账户的按钮（向导里的「使用此授权」，
// 或独立页的「授权并读取账户」）→ 列出授权下的子账户。
async function reachStep2(app, readButton) {
  await settle(app)
  const read = findButtons(app.tree, readButton)
  assert.equal(read.length, 1, '读账户的入口只有一个：' + readButton)
  await read[0].props.onClick()
  await settle(app)
  const radios = findAll(app.tree, (n) => n.type === 'input' && n.props.type === 'radio')
  assert.deepEqual(radios.map((r) => [r.props.value, r.props.disabled]), [['DEMO-1', true], ['DEMO-2', false]], '甲已导入不可选，乙可选')
  assert.equal(importStep(app.tree).length, 0, '还没选账户时不出现导入区块')
  return radios
}

test('新增账户向导：step 3 只有「导入此账户」没有「完成」，导入成功即自动关窗并打开该账户', async () => {
  const fx = importFixture()
  const events = []
  const app = mountDataSources(fx)
  app.props = {
    t: app.palette(), state: fx.state, call: async () => ({ ok: true }), busy: false,
    reload: async () => { events.push('reload') },
    mode: 'wizard', initialChoice: 'futu', authorizations: fx.authorizations,
    onDone: (r) => events.push(['onDone', r]),
  }
  const radios = await reachStep2(app, '使用此授权')

  // 2 选择来源账户：「一次导入一个」的提示紧挨着标题，排在账户列表之前。
  const step2 = textOf(app.tree)
  assert.ok(step2.indexOf('2 选择来源账户') < step2.indexOf(IMPORT_HINT) && step2.indexOf(IMPORT_HINT) < step2.indexOf('演示券商 · 子账户甲'), IMPORT_HINT)

  // 选中未导入的乙 → 3 导入账户：区块里只有「导入此账户」一个按钮；导入前没有「完成」。
  radios[1].props.onChange()
  await settle(app)
  assert.equal(importStep(app.tree).length, 1)
  const [importButton] = findAll(importStep(app.tree)[0], (n) => n.type === 'button')
  assert.equal(textOf(importButton), '导入此账户')
  assert.equal(importButton.props.disabled, false)
  assert.equal(findButtons(app.tree, '完成').length, 0, '导入前没有「完成」')

  // 导入：请求形状不变（authId + 子账户 + 默认的每天 21:00 自动同步）；账本刷新完才关窗。
  const before = requestCounts(fx)
  await importButton.props.onClick()
  await settle(app)
  const connect = fx.calls.find((c) => c.path === '/portfolio/api/sources/connect')
  assert.deepEqual(connect.body, { source: { authId: 'AUTH_DEMO', brokerAccountId: 'DEMO-2', schedule: { kind: 'daily', time: '21:00' }, enabled: true } })
  assert.deepEqual(events.map((e) => (Array.isArray(e) ? e[0] : e)), ['reload', 'onDone'], '先 reload 再 onDone：落地的账户页要能找到新账户')
  assert.equal(events[1][1].account.id, 'ACC_DEMO_2', 'onDone 带上刚导入的账户，等价于过去手点「完成，查看账户」')
  // 关窗前的两步（读来源、重读授权下的账户）只更新向导自己的列表，向导里不再做；后者还会再打一次券商接口。
  assert.deepEqual(diffCounts(before, requestCounts(fx)), { sources: 0, accounts: 0 }, '导入后向导不再重读来源与授权下的账户')

  // 导入后同样没有「完成」；提示照实说自动同步已开。
  const after = textOf(app.tree)
  assert.equal(findButtons(app.tree, '完成').length, 0, '导入后也没有「完成」')
  assert.ok(after.includes('已导入「演示账户乙」，已开启自动同步（每天 21:00）。'), after.slice(0, 400))
  assert.ok(!after.includes('或点「完成」'))
})

test('独立「连接」页：同样没有「完成」；导入后留在原地刷新列表，用「查看导入的账户 ↗」收尾', async () => {
  // 与 tab==='connections' 的真实调用一致：不传 mode / onDone / authorizations，靠「授权并读取账户」进入。
  const fx = importFixture('ib')
  const events = []
  const app = mountDataSources(fx)
  app.props = {
    t: app.palette(), state: fx.state, call: async () => ({ ok: true }), busy: false, initialChoice: 'ib',
    reload: async () => { events.push('reload') }, openAccounts: () => events.push('openAccounts'),
  }
  const radios = await reachStep2(app, '授权并读取账户')
  radios[1].props.onChange()
  await settle(app)
  const [importButton] = findAll(importStep(app.tree)[0], (n) => n.type === 'button')
  assert.equal(textOf(importButton), '导入此账户')
  assert.equal(findButtons(app.tree, '完成').length, 0, '独立页导入前也没有「完成」')

  const before = requestCounts(fx)
  await importButton.props.onClick()
  await settle(app)
  assert.deepEqual(events, ['reload'], '独立页不关页：没有 onDone，也不自动跳去账户页')
  // 留在原地的代价是要自己刷新：来源列表与授权下的账户各重读一次（原有顺序不变）。
  assert.deepEqual(diffCounts(before, requestCounts(fx)), { sources: 1, accounts: 1 }, '导入后重读来源列表与授权下的账户')
  const after = textOf(app.tree)
  assert.equal(importStep(app.tree).length, 0, '选择已清空，导入区块收起')
  assert.ok(after.includes('已导入 · 演示账户乙'), '乙现在标成已导入')
  assert.ok(after.includes('已导入「演示账户乙」，已开启自动同步（每天 21:00）。'))
  assert.equal(findButtons(app.tree, '完成').length, 0, '独立页导入后也没有「完成」')
  const view = findButtons(app.tree, '查看导入的账户 ↗')
  assert.equal(view.length, 1)
  view[0].props.onClick()
  assert.deepEqual(events, ['reload', 'openAccounts'], '收尾入口是「查看导入的账户 ↗」')
})

test('重新授权向导：重新授权后补导入另一个子账户，同样是导入即关窗、没有「完成」', async () => {
  // 「完成」是三个入口共用的那一块，重新授权向导里也一并没了；补导入子账户后的去处保持不变——
  // 关窗并打开该账户（过去是手点「完成，查看账户」）。
  const fx = importFixture('ib')
  const events = []
  const app = mountDataSources(fx)
  app.props = {
    t: app.palette(), state: fx.state, call: async () => ({ ok: true }), busy: false,
    reload: async () => { events.push('reload') }, mode: 'wizard', reauthAuth: fx.authorizations[0], authorizations: fx.authorizations,
    onDone: (r) => events.push(['onDone', r]),
  }
  // 重新授权向导一打开就带着原授权（auth 初值 = reauthAuth），所以读账户的按钮是「读取/更新账户」。
  const radios = await reachStep2(app, '读取/更新账户')
  radios[1].props.onChange()
  await settle(app)
  const [importButton] = findAll(importStep(app.tree)[0], (n) => n.type === 'button')
  assert.equal(textOf(importButton), '导入此账户')
  assert.equal(findButtons(app.tree, '完成').length, 0)
  await importButton.props.onClick()
  await settle(app)
  assert.deepEqual(events.map((e) => (Array.isArray(e) ? e[0] : e)), ['reload', 'onDone'])
  assert.equal(events[1][1].account.id, 'ACC_DEMO_2')
  const create = fx.calls.find((c) => c.path === '/portfolio/api/sources/auth/create')
  assert.equal(create.body.auth.authId, 'AUTH_DEMO', '重新授权沿用原 authId（只换凭据，不新增授权）')
})

test('afterImportAction：新增账户向导 → close；独立「连接」页与编辑弹窗 → 不 close', () => {
  const { afterImportAction } = mountDataSources(importFixture())
  const onDone = () => {}
  assert.equal(afterImportAction({ mode: 'wizard', onDone }).close, true, '向导：导入即关窗')
  assert.equal(afterImportAction({ onDone }).close, false, '独立页没有 mode：留在原地')
  assert.equal(afterImportAction({ mode: 'edit', onDone }).close, false, '编辑弹窗不因导入关窗')
  assert.equal(afterImportAction({ mode: 'wizard' }).close, false, '向导没传 onDone 时不关')
  assert.equal(afterImportAction().close, false, '缺输入不炸')
})

test('importedMessage：照实说明自动同步开没开（每天 21:00 / 间隔 / 仅手动 / 已停用 / 之前已导入）', () => {
  const { importedMessage, scheduleSummary } = mountDataSources(importFixture())
  const daily = { schedule: { kind: 'daily', time: '21:00' }, enabled: true }
  assert.equal(importedMessage({ name: '演示账户乙', source: daily }), '已导入「演示账户乙」，已开启自动同步（每天 21:00）。')
  assert.equal(importedMessage({ name: '乙', source: { schedule: { kind: 'interval', minutes: 15 }, enabled: true } }), '已导入「乙」，已开启自动同步（每 15 分钟）。')
  // 间隔 0 = 仅手动，或用户关了「启用自动更新」：不能说「已开启」。
  const off = '已导入「乙」，没有开启自动同步，需要时在账户上点「同步」。'
  assert.equal(importedMessage({ name: '乙', source: { schedule: { kind: 'interval', minutes: 0 }, enabled: true } }), off)
  assert.equal(importedMessage({ name: '乙', source: { schedule: { kind: 'daily', time: '21:00' }, enabled: false } }), off)
  // 后端判定之前已导入（没有重复导入）：同步设置不是这次设的，照实说「不变」。
  assert.equal(importedMessage({ name: '甲', alreadyImported: true, source: daily }), '「甲」之前已经导入，这次没有重复导入；自动同步设置不变（每天 21:00）。')
  assert.equal(importedMessage({ name: '甲', alreadyImported: true, source: { ...daily, enabled: false } }), '「甲」之前已经导入，这次没有重复导入；它没有开启自动同步。')
  // scheduleSummary 挪到模块级后由来源卡片与这里共用：旧记录只有 intervalMinutes 时照旧回退。
  assert.equal(scheduleSummary({ intervalMinutes: 30 }), '每 30 分钟')
  assert.equal(scheduleSummary({ intervalMinutes: 0 }), '仅手动同步')
  assert.equal(scheduleSummary({}), '每天 21:00')
})
