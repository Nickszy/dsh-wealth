// tui-render.mjs — 纯渲染层：给定账本视图模型 → 产出文本行数组。
//
// 这一层绝不读盘、绝不联网、绝不改账：所有函数都是纯函数，输入相同则输出相同，
// 便于对「总览 / 账户 / 持仓 / 流水」逐屏写单测（含空数据、超宽截断、NO_COLOR 分支）。
// 货币格式与网页一致：千分位、货币符号、涨跌着色；关闭颜色（NO_COLOR 或非 TTY）
// 时输出完全退化为纯文本（同一字符串，只是不带 ANSI 转义）。

// ---------------------------------------------------------------------------
// 字符宽度：中日韩全角字符在终端占两列。表格对齐必须按显示宽度算，不能按 .length。
// ---------------------------------------------------------------------------
export function charWidth(codePoint) {
  if (codePoint === 0) return 0
  // 组合附加符号不占列（足够覆盖常见场景；TUI 文本极少用到）
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0
  return (codePoint >= 0x1100 && (
    codePoint <= 0x115f ||                       // Hangul Jamo
    codePoint === 0x2329 || codePoint === 0x232a ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) || // CJK 部首、假名、注音、汉字
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) || // Hangul 音节
    (codePoint >= 0xf900 && codePoint <= 0xfaff) || // CJK 兼容汉字
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) || // CJK 兼容形式
    (codePoint >= 0xff00 && codePoint <= 0xff60) || // 全角 ASCII
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) || // Emoji
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)   // CJK 扩展
  )) ? 2 : 1
}

export function displayWidth(text) {
  let width = 0
  for (const ch of String(text ?? '')) width += charWidth(ch.codePointAt(0))
  return width
}

// 按显示宽度截断，超出时补省略号 '…'（宽 1）。绝不返回超过 maxWidth 的串。
export function truncate(text, maxWidth) {
  const str = String(text ?? '')
  if (maxWidth <= 0) return ''
  if (displayWidth(str) <= maxWidth) return str
  if (maxWidth === 1) return '…'
  let out = '', width = 0
  for (const ch of str) {
    const w = charWidth(ch.codePointAt(0))
    if (width + w > maxWidth - 1) break
    out += ch
    width += w
  }
  return out + '…'
}

// 按显示宽度右侧补空格 / 左侧补空格，用于列对齐。
export function padEndWidth(text, width) {
  const gap = width - displayWidth(text)
  return gap > 0 ? String(text) + ' '.repeat(gap) : String(text)
}
export function padStartWidth(text, width) {
  const gap = width - displayWidth(text)
  return gap > 0 ? ' '.repeat(gap) + String(text) : String(text)
}

// ---------------------------------------------------------------------------
// 颜色：paint('文本', 'green') —— 关闭颜色时原样返回。仅用基础 8 色 SGR。
// ---------------------------------------------------------------------------
export const ANSI = { reset: '\x1b[0m', green: '\x1b[32m', red: '\x1b[31m', dim: '\x1b[2m', bold: '\x1b[1m', cyan: '\x1b[36m' }

export function paint(text, style, enabled) {
  if (!enabled || !style) return String(text)
  const code = ANSI[style]
  return code ? code + String(text) + ANSI.reset : String(text)
}

// 涨跌着色：>0 绿、<0 红、其余（0/未知）不染色。enabled 关时返回纯文本。
export function paintSigned(text, value, enabled) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) return String(text)
  return paint(text, value > 0 ? 'green' : 'red', enabled)
}

// 是否启用颜色：显式 NO_COLOR（任意非空值）或非 TTY → 纯文本。
export function colorEnabled({ isTTY, env } = {}) {
  const e = env || {}
  if (Object.prototype.hasOwnProperty.call(e, 'NO_COLOR') && String(e.NO_COLOR) !== '') return false
  if (e.TERM === 'dumb') return false
  return isTTY !== false
}

// ---------------------------------------------------------------------------
// 数字与货币格式（与网页 client.js 的 fmtMoney 口径一致）
//   - |n| >= 10000 取整后千分位；否则保留 2 位小数后千分位。
//   - 带货币符号；盈亏可带显式 +/- 前缀。
// ---------------------------------------------------------------------------
const CURRENCY_SYMBOLS = { CNY: '¥', USD: '$', HKD: 'HK$', EUR: '€', SGD: 'S$', JPY: 'JP¥', GBP: '£' }

export function currencySymbol(currency) {
  if (!currency) return ''
  return CURRENCY_SYMBOLS[String(currency).toUpperCase()] || String(currency).toUpperCase()
}

// 手工千分位，避免依赖运行环境的 locale 差异（测试要可复现）。
export function groupThousands(rounded) {
  const negative = rounded < 0
  const abs = Math.abs(rounded)
  const [intPart, decPart] = (Math.round(abs * 100) / 100).toFixed(2).split('.')
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const body = Number(decPart) === 0 ? grouped : grouped + '.' + decPart
  return (negative ? '-' : '') + body
}

// 纯数值金额（无货币符号、无符号前缀），供表格单元格使用。
export function formatAmount(n) {
  if (n === null || n === undefined || Number.isNaN(n) || !Number.isFinite(n)) return '—'
  const abs = Math.abs(n)
  const value = abs >= 10000 ? Math.round(n) : n
  return groupThousands(value)
}

// 货币金额：带符号与货币符号。signed=true 时正数补 '+'（盈亏常用）。
export function formatMoney(n, { currency, signed = false } = {}) {
  if (n === null || n === undefined || Number.isNaN(n) || !Number.isFinite(n)) return '—'
  const symbol = currencySymbol(currency)
  const body = formatAmount(Math.abs(n))
  let sign = n < 0 ? '-' : (signed && n > 0 ? '+' : '')
  return sign + symbol + body
}

// 百分比：默认 2 位。signed=true 时正数带 '+' 号（涨跌/收益常用）；负号由 toFixed 自带。
export function formatPct(n, digits = 2, signed = false) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  const sign = signed && n > 0 ? '+' : ''
  return sign + Number(n).toFixed(digits) + '%'
}

// ---------------------------------------------------------------------------
// 通用表格：给定表头/行/可用宽度 → 对齐、必要时收缩列宽并截断，返回 { lines, truncated }。
// 超宽时对最宽的列逐步收缩，仍放不下则把单元格截断为带 '…' 的串，并置 truncated。
// ---------------------------------------------------------------------------
export function renderTable(headers, rows, { width = 80, align = [] } = {}) {
  const cols = headers.length
  // 每列自然宽度取表头与所有单元格的最大显示宽度（至少 1）。
  const natural = new Array(cols).fill(1)
  const measure = (r) => { for (let c = 0; c < cols; c++) natural[c] = Math.max(natural[c], displayWidth(r[c])) }
  measure(headers)
  for (const row of rows) measure(row)

  const sep = '  '
  const minCol = 3
  let total = natural.reduce((s, w) => s + w, 0) + sep.length * (cols - 1)
  let truncated = false

  // 收缩：反复削掉当前最宽的列，直到放得下或所有列都到最小宽度。
  // 这里只收缩列宽，是否「内容被截断」由后面逐格 fit 判定（避免仅有表头偏长就误报）。
  while (total > width) {
    let widest = -1, widestW = minCol
    for (let c = 0; c < cols; c++) if (natural[c] > widestW) { widestW = natural[c]; widest = c }
    if (widest === -1) break
    natural[widest] -= 1
    total -= 1
  }
  // 极端窄屏：列已到最小仍放不下，只能横向截断整行。
  const hardRowTruncate = total > width
  const effectiveWidth = Math.max(0, width)

  const alignOf = (c) => align[c] || 'left'
  const fit = (text, c) => {
    const clipped = truncate(text, natural[c])
    if (displayWidth(clipped) < displayWidth(text)) truncated = true
    return alignOf(c) === 'right' ? padStartWidth(clipped, natural[c]) : padEndWidth(clipped, natural[c])
  }
  const buildLine = (cells) => {
    const line = cells.map((cell, c) => fit(cell, c)).join(sep).replace(/\s+$/, '')
    return hardRowTruncate ? truncate(line, effectiveWidth) : line
  }

  const lines = [buildLine(headers)]
  for (const row of rows) lines.push(buildLine(row))
  return { lines, truncated: truncated || hardRowTruncate }
}

// ---------------------------------------------------------------------------
// 数据格式化辅助：把流水/持仓等变成表格单元格文本。
// ---------------------------------------------------------------------------
function shortDate(date) {
  const s = String(date ?? '')
  return s.length >= 10 ? s.slice(0, 10) : s
}

// ---------------------------------------------------------------------------
// 各屏渲染。每个都返回纯文本行数组（不含状态栏/底栏——那部分在 renderApp 里拼装）。
// 选项：{ width, color, now }
// ---------------------------------------------------------------------------

// 总览：总资产 / 持仓成本 / 浮动盈亏 / 账户数 / 近7天变化 + 资产分类小表 + 提示。
export function renderOverview(view, { width = 80, color = false } = {}) {
  const { summary, change7d } = view
  const cur = summary.baseCurrency
  const lines = []
  const pushKV = (label, valueText, style) => {
    lines.push(padEndWidth(label, 12) + paint(valueText, style, color))
  }
  pushKV('总资产', formatMoney(summary.totalValueBase, { currency: cur }), 'bold')
  pushKV('持仓成本', formatMoney(summary.totalCostBase, { currency: cur }))
  const pnl = summary.totalPnlBase
  const costForPct = summary.totalCostBase
  const pnlPct = costForPct ? (pnl / costForPct) * 100 : null
  const pnlText = formatMoney(pnl, { currency: cur, signed: true }) + (pnlPct != null ? '  (' + formatPct(pnlPct, 2, true) + ')' : '')
  pushKV('浮动盈亏', pnlText, pnl > 0 ? 'green' : pnl < 0 ? 'red' : undefined)
  pushKV('账户数', String(summary.accounts.length))
  if (change7d && (change7d.abs != null)) {
    const chg = formatMoney(change7d.abs, { currency: cur, signed: true }) + (change7d.pct != null ? '  (' + formatPct(change7d.pct, 2, true) + ')' : '')
    pushKV('近7天变化', chg + (change7d.spanDays ? '  · ' + change7d.spanDays + '天' : ''), change7d.abs > 0 ? 'green' : change7d.abs < 0 ? 'red' : undefined)
  } else {
    pushKV('近7天变化', '样本不足（需要两天以上快照）', 'dim')
  }
  if (summary.holdingsWithoutCost) pushKV('成本未知', summary.holdingsWithoutCost + ' 条持仓未计入成本/盈亏', 'dim')
  lines.push('')

  // 资产分类（按市值降序，最多 6 行 + 省略）。
  const classes = (summary.assetClasses || []).filter((c) => (c.valueBase || 0) !== 0).sort((a, b) => (b.valueBase || 0) - (a.valueBase || 0))
  const classLabel = { stock: '股票', fund: '基金', etf: 'ETF', cash: '现金', bond: '债券', crypto: '加密', other: '其他' }
  lines.push(paint('资产分类', 'bold', color))
  if (!classes.length) {
    lines.push(paint('  暂无持仓', 'dim', color))
  } else {
    const rows = classes.slice(0, 6).map((c) => [classLabel[c.assetClass] || c.assetClass || '其他', formatMoney(c.valueBase, { currency: cur }), formatPct((c.weight || 0) * 100)])
    if (classes.length > 6) rows.push(['…其余 ' + (classes.length - 6) + ' 类', '', ''])
    const { lines: tableLines } = renderTable(['类别', '市值', '占比'], rows, { width: Math.max(24, width), align: ['left', 'right', 'right'] })
    lines.push(...tableLines)
  }
  const warnCount = (summary.warnings || []).length
  if (warnCount) lines.push('', paint('⚠ ' + warnCount + ' 条数据提示（见分析屏）', 'dim', color))
  return lines
}

// 账户：账户表 + 资产/负债合计行。
export function renderAccounts(view, { width = 80, color = false } = {}) {
  const { summary, accounts } = view
  const cur = summary.baseCurrency
  if (!accounts.length) return [paint('暂无账户。用 `node cli.mjs account.upsert name=... type=broker currency=CNY` 添加。', 'dim', color)]
  const headers = ['账户', '类型', '币种', '市值', '成本', '浮动盈亏', '占比']
  const typeLabel = { broker: '券商', fund: '基金', bank: '银行', credit: '信用', cash: '现金' }
  const rows = accounts.map((a) => [
    (a.liability ? '▽ ' : '') + (a.name || a.id) + (a.includeInAggregate === false ? ' *' : ''),
    typeLabel[a.type] || a.type || '',
    a.currency || cur,
    formatMoney(a.valueBase, { currency: cur }),
    formatMoney(a.costBase, { currency: cur }),
    formatMoney(a.pnlBase, { currency: cur, signed: true }),
    formatPct((a.weight || 0) * 100, 1),
  ])
  const { lines, truncated } = renderTable(headers, rows, { width: Math.max(30, width), align: ['left', 'left', 'left', 'right', 'right', 'right', 'right'] })
  const assets = accounts.filter((a) => !a.liability).reduce((s, a) => s + (a.valueBase || 0), 0)
  const liabilities = accounts.filter((a) => a.liability).reduce((s, a) => s + Math.abs(a.valueBase || 0), 0)
  const out = [...lines, '']
  out.push(paint('资产 ' + formatMoney(assets, { currency: cur }) + '   负债 ' + formatMoney(liabilities, { currency: cur }) + '   净资产 ' + formatMoney(assets - liabilities, { currency: cur }), 'bold', color))
  if (accounts.some((a) => a.includeInAggregate === false)) out.push(paint('* 未并入合并计算（单独显示）', 'dim', color))
  if (truncated) out.push(paint('（表格过宽，部分列已截断）', 'dim', color))
  return out
}

// 持仓：标的表 + 浮动盈亏。
export function renderPositions(view, { width = 80, color = false } = {}) {
  const { summary, positions } = view
  const cur = summary.baseCurrency
  if (!positions.length) return [paint('暂无持仓。', 'dim', color)]
  const headers = ['账户', '标的', '名称', '市场', '数量', '成本价', '现价', '市值', '浮动盈亏']
  const rows = positions.map((p) => {
    const pnl = p.pnlBase
    return [
      p.accountName || p.accountId || '',
      p.symbol || p.instrumentId || '',
      p.name || '',
      p.market || '',
      formatAmount(p.qty),
      p.avgCost == null ? '—' : formatAmount(p.avgCost),
      p.price == null ? '—' : formatAmount(p.price),
      formatMoney(p.valueBase, { currency: cur }),
      pnl == null ? '—' : formatMoney(pnl, { currency: cur, signed: true }),
    ]
  })
  const { lines, truncated } = renderTable(headers, rows, { width: Math.max(40, width), align: ['left', 'left', 'left', 'left', 'right', 'right', 'right', 'right', 'right'] })
  const out = [...lines]
  if (truncated) out.push(paint('（表格过宽，部分列已截断）', 'dim', color))
  return out
}

// 流水：历史事件表（最近在前）。
export function renderFlows(view, { width = 80, color = false } = {}) {
  const { flows, summary } = view
  const cur = summary.baseCurrency
  if (!flows.length) return [paint('暂无流水记录。', 'dim', color)]
  const headers = ['日期', '类型', '账户', '金额', '币种', '备注']
  const rows = flows.map((f) => [
    shortDate(f.date),
    f.kindLabel || f.kind || '',
    f.accountName || f.accountId || '',
    f.cashAmount == null ? '—' : formatMoney(f.cashAmount, { currency: f.currency || cur }),
    f.currency || '',
    f.note || '',
  ])
  const { lines, truncated } = renderTable(headers, rows, { width: Math.max(36, width), align: ['left', 'left', 'left', 'right', 'left', 'left'] })
  const out = [...lines]
  if (truncated) out.push(paint('（表格过宽，部分列已截断）', 'dim', color))
  return out
}

// 分析：净值变化、双口径收益、回撤、集中度、流水合计、数据质量。
export function renderAnalysis(view, { width = 80, color = false } = {}) {
  const { analysis, summary } = view
  const cur = summary.baseCurrency
  const lines = []
  const pushKV = (label, valueText, style) => lines.push(padEndWidth(label, 14) + paint(valueText, style, color))
  const nw = analysis?.netWorth || {}
  if (nw.last) {
    pushKV('最新净值', formatMoney(nw.last.totalValueBase, { currency: cur }) + '  (' + nw.last.date + ')')
  } else pushKV('最新净值', '尚无快照', 'dim')
  if (nw.change != null) {
    pushKV('区间变化', formatMoney(nw.change, { currency: cur, signed: true }) + (nw.changePct != null ? '  (' + formatPct(nw.changePct, 2, true) + ')' : ''), nw.change > 0 ? 'green' : nw.change < 0 ? 'red' : undefined)
  }
  const perf = analysis?.performance || {}
  const twr = perf.twr?.value
  pushKV('时间加权TWR', twr == null ? '—' : formatPct(twr, 2, true), twr > 0 ? 'green' : twr < 0 ? 'red' : undefined)
  const xirr = perf.xirr?.value
  pushKV('资金加权XIRR', xirr == null ? '—' : formatPct(xirr, 2, true), xirr > 0 ? 'green' : xirr < 0 ? 'red' : undefined)
  const dd = perf.maxDrawdown?.value ?? perf.maxDrawdown
  pushKV('最大回撤', typeof dd === 'number' ? formatPct(dd) : '—')
  const conc = analysis?.allocation?.concentration || {}
  pushKV('集中度', conc.hhi == null ? '—' : '前1 ' + (conc.top1 ?? '—') + '% · 前3 ' + (conc.top3 ?? '—') + '% · HHI ' + conc.hhi)
  const flows = analysis?.flows?.totals || {}
  if (flows.externalIn != null) {
    pushKV('累计入金', formatMoney(flows.externalIn, { currency: cur }))
    pushKV('累计出金', formatMoney(flows.externalOut, { currency: cur }))
    pushKV('净入金', formatMoney(flows.netExternal, { currency: cur, signed: true }), flows.netExternal > 0 ? 'green' : flows.netExternal < 0 ? 'red' : undefined)
  }
  const warnings = analysis?.quality?.warnings || []
  if (warnings.length) {
    lines.push('', paint('数据提示', 'bold', color))
    for (const w of warnings.slice(0, 8)) lines.push('  · ' + truncate(w, Math.max(10, width - 4)))
    if (warnings.length > 8) lines.push(paint('  …还有 ' + (warnings.length - 8) + ' 条', 'dim', color))
  } else {
    lines.push('', paint('数据质量良好，无提示。', 'dim', color))
  }
  return lines
}

// 屏幕清单与标题。
export const SCREENS = [
  { key: 'overview', label: '总览', hotkey: '1' },
  { key: 'accounts', label: '账户', hotkey: '2' },
  { key: 'positions', label: '持仓', hotkey: '3' },
  { key: 'flows', label: '流水', hotkey: '4' },
  { key: 'analysis', label: '分析', hotkey: '5' },
]

// 顶部状态栏：应用名 + 切屏标签（高亮当前屏）+ 本位币 + 最后同步时间。
// 宽度一律按「去色后的可见文本」计算，颜色只叠加不可见转义，故着色与否布局一致。
export function renderStatusBar(nav, { baseCurrency = 'CNY', syncedAt = null, width = 80, color = false } = {}) {
  const plainTabs = SCREENS.map((s) => ' ' + s.hotkey + ' ' + s.label + ' ').join('')
  const coloredTabs = SCREENS.map((s) => {
    const text = ' ' + s.hotkey + ' ' + s.label + ' '
    return s.key === nav.screen ? paint(text, 'bold', color) : text
  }).join('')
  const rightBits = []
  if (baseCurrency) rightBits.push('本位币 ' + baseCurrency)
  rightBits.push('同步 ' + (syncedAt ? shortDate(syncedAt) : '—'))
  const right = rightBits.join('  ')
  const leftWidth = displayWidth(plainTabs)
  const rightWidth = displayWidth(right)
  // 装不下右半部分时只保留标签（含右半），避免状态栏溢出错行。
  if (leftWidth + rightWidth + 2 > width) return truncate(plainTabs + '  ' + right, width)
  const gap = width - leftWidth - rightWidth
  return coloredTabs + ' '.repeat(Math.max(1, gap)) + paint(right, 'dim', color)
}

// 底栏：快捷键提示。详情态给出返回/退出提示。
export function renderFooter(nav, { width = 80, color = false } = {}) {
  const hints = nav.detail
    ? 'Esc 返回   q 退出'
    : '1-5 切屏  ↑↓/jk 选择  Enter 详情  r 刷新  q 退出'
  return paint(truncate(hints, width), 'dim', color)
}

// 详情视图：对账户 / 持仓 / 流水的选中项展示字段清单。
export function renderDetail(nav, view, { width = 80, color = false } = {}) {
  const detail = nav.detail
  if (!detail) return []
  const lines = [paint(detail.title || '详情', 'bold', color), '']
  for (const [label, value] of (detail.fields || [])) {
    lines.push(padEndWidth(label, 14) + truncate(String(value ?? '—'), Math.max(4, width - 14)))
  }
  return lines
}

// 汇总入口：根据当前屏返回正文行（不含状态栏/底栏）。
export function renderBody(nav, view, options) {
  if (nav.detail) return renderDetail(nav, view, options)
  switch (nav.screen) {
    case 'accounts': return renderAccounts(view, options)
    case 'positions': return renderPositions(view, options)
    case 'flows': return renderFlows(view, options)
    case 'analysis': return renderAnalysis(view, options)
    case 'overview':
    default: return renderOverview(view, options)
  }
}

// 完整一帧：状态栏 (+ 可选提示行) + 正文 + 底栏。runner 逐帧调用它再一次性写出，避免闪烁。
// notice（如「服务未运行，已退回离线」）单独占一行，保证在任何宽度下都看得到，且不撑破画面。
export function renderApp(nav, view, { width = 80, height = 24, color = false, syncedAt = null, notice = '' } = {}) {
  const status = renderStatusBar(nav, { baseCurrency: view?.summary?.baseCurrency, syncedAt, width, color })
  const headerLines = [status]
  if (notice) headerLines.push(paint('⚠ ' + truncate(notice, Math.max(1, width - 2)), 'dim', color))
  const body = renderBody(nav, view, { width, color })
  const footer = renderFooter(nav, { width, color })
  const bodyHeight = Math.max(1, height - headerLines.length - 1)
  const clippedBody = body.slice(0, bodyHeight)
  // 正文不足时补空行，让底栏始终贴在最底部。
  while (clippedBody.length < bodyHeight) clippedBody.push('')
  return [...headerLines, ...clippedBody, footer]
}
