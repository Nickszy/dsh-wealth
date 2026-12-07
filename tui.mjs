// tui.mjs — 终端 TUI 的入口与运行时：数据加载 + 原始模式键盘循环 + resize 自适应。
//
// 职责边界很清楚：本文件只做「取数 → 交给纯渲染层 → 把整帧写到终端 → 读键 → 交给
// 纯导航状态机」。真正的渲染在 tui-render.mjs（纯函数、可单测），导航在 tui-nav.mjs
// （纯归约、可单测）。这样 TUI 的表现层不依赖终端也能测，运行时只负责 I/O 胶水。
//
// 数据来源：
//   - 默认「离线直读账本文件」：与 cli state/summary 同源，用同一 store.load()+summarize()
//     +analyze()，不依赖服务是否在跑，绝不要求浏览器。
//   - 可选 --serve：走本地服务 API（带 service.token），读到的是服务视角的同一份账本。
import { load as loadLedger, summarize } from './store.mjs'
import { analyze } from './analytics.mjs'
import { valuationPrice } from './quotes.mjs'
import { kindLabel } from './model.mjs'
import { probeService, serviceRequest } from './core-client.mjs'
import { renderApp, colorEnabled, displayWidth } from './tui-render.mjs'
import { initialNav, reduceNav } from './tui-nav.mjs'

// ---------------------------------------------------------------------------
// 视图模型：把账本 + 汇总 + 分析整理成各屏直接消费的结构。纯函数，便于单测。
// ---------------------------------------------------------------------------
function dayNumber(date) {
  const t = Date.parse(String(date) + 'T00:00:00Z')
  return Number.isNaN(t) ? null : t / 86400000
}

// 近 7 天变化：用分析层的快照序列，取距离「最后一个快照 - 7 天」最近的那天作基线。
export function computeChange7d(series) {
  const list = (series || []).filter((s) => typeof s.totalValueBase === 'number')
  if (list.length < 2) return null
  const last = list[list.length - 1]
  const lastDay = dayNumber(last.date)
  if (lastDay == null) return null
  const target = lastDay - 7
  let baseline = null, best = Infinity
  for (let i = 0; i < list.length - 1; i++) {
    const d = dayNumber(list[i].date)
    if (d == null) continue
    const dist = Math.abs(d - target)
    if (dist < best) { best = dist; baseline = list[i] }
  }
  if (!baseline) return null
  const abs = last.totalValueBase - baseline.totalValueBase
  const pct = baseline.totalValueBase > 0 ? (abs / baseline.totalValueBase) * 100 : null
  const spanDays = Math.round(lastDay - (dayNumber(baseline.date) ?? lastDay))
  return { abs, pct, spanDays, from: baseline.date, to: last.date }
}

export function buildViewModel(db, { summary, analysis } = {}) {
  const sum = summary || summarize(db)
  const ana = analysis || analyze(db)
  const base = sum.baseCurrency
  const fx = sum.fx || { [base]: 1 }
  const insMap = new Map((db.instruments || []).map((i) => [i.id, i]))
  const accMap = new Map((db.accounts || []).map((a) => [a.id, a]))
  const sumAccMap = new Map((sum.accounts || []).map((a) => [a.accountId ?? a.id, a]))

  const accounts = (db.accounts || []).map((a) => {
    const agg = sumAccMap.get(a.id) || {}
    return {
      id: a.id, name: a.name, type: a.type, currency: a.currency, note: a.note,
      includeInAggregate: a.includeInAggregate !== false,
      valueBase: agg.valueBase ?? 0, costBase: agg.costBase ?? 0, pnlBase: agg.pnlBase ?? 0,
      holdings: agg.holdings ?? 0, weight: agg.weight ?? 0,
      liability: a.type === 'credit',
    }
  })

  const positions = (db.holdings || []).map((h) => {
    const ins = insMap.get(h.instrumentId) || {}
    const cur = h.currency || ins.currency || base
    const rate = fx[cur] ?? (cur === base ? 1 : undefined)
    const price = valuationPrice(h)
    const valueBase = typeof rate === 'number' && price != null ? Number((h.qty * price * rate).toFixed(2)) : null
    const pnlBase = valueBase != null && h.avgCost != null ? Number((valueBase - h.qty * h.avgCost * rate).toFixed(2)) : null
    return {
      holdingId: h.id, accountId: h.accountId, accountName: accMap.get(h.accountId)?.name || null,
      instrumentId: h.instrumentId, symbol: ins.symbol || null, name: ins.name || null, market: ins.market || null,
      currency: cur, qty: h.qty, avgCost: h.avgCost ?? null, price: price ?? null, valueBase, pnlBase,
    }
  })

  const flows = (db.historyEvents || [])
    .filter((e) => e && e.date)
    .map((e) => ({
      id: e.id, date: String(e.date), kind: e.kind || 'other', kindLabel: kindLabel(e.kind || 'other'),
      accountId: e.accountId || null, accountName: accMap.get(e.accountId)?.name || null,
      cashAmount: typeof e.cashAmount === 'number' && Number.isFinite(e.cashAmount) ? e.cashAmount : null,
      currency: e.currency || null, note: e.note || '',
    }))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)))

  return {
    summary: sum, analysis: ana, accounts, positions, flows,
    change7d: computeChange7d(ana?.netWorth?.series || sum.history),
    syncedAt: db.updatedAt || null,
  }
}

// ---------------------------------------------------------------------------
// 取数：离线直读 / --serve。返回 { view, source, notice }。
// --serve 但服务不在跑时，退回离线直读并带一条提示（TUI 仍然可用）。
// ---------------------------------------------------------------------------
export async function loadView({ serve = false, dir } = {}) {
  if (serve) {
    try {
      const probe = await probeService({ fresh: true })
      if (probe.up) {
        const { ok, data } = await serviceRequest('/portfolio/api/state')
        if (ok && data?.ledger) {
          const view = buildViewModel(data.ledger, { summary: data.summary, analysis: data.analysis })
          view.syncedAt = data.ledger.updatedAt || view.syncedAt
          return { view, source: 'serve', notice: '' }
        }
      }
      const db = loadLedger(dir)
      return { view: buildViewModel(db), source: 'offline', notice: '服务未运行，已退回离线直读账本' }
    } catch (error) {
      const db = loadLedger(dir)
      return { view: buildViewModel(db), source: 'offline', notice: '服务不可用（' + String(error?.message || error).slice(0, 40) + '），已退回离线直读账本' }
    }
  }
  const db = loadLedger(dir)
  return { view: buildViewModel(db), source: 'offline', notice: '' }
}

// ---------------------------------------------------------------------------
// 键盘解析：把原始输入块拆成一个个按键（含转义序列）。
// ---------------------------------------------------------------------------
export function parseKeys(input) {
  const buf = String(input ?? '')
  const keys = []
  let i = 0
  while (i < buf.length) {
    const ch = buf[i]
    if (ch === '\x1b') {
      const rest = buf.slice(i)
      const seq = rest.match(/^\x1b\[[0-9;]*[A-Za-z~]/) || rest.match(/^\x1bO[A-Za-z]/)
      if (seq) { keys.push(seq[0]); i += seq[0].length; continue }
      // 孤立的 ESC（后面没有紧跟序列）→ 当作退格/返回
      keys.push('\x1b')
      i += 1
      continue
    }
    if (ch === '\x03') { keys.push('ctrl-c'); i += 1; continue }
    if (ch === '\r' || ch === '\n') { keys.push('enter'); i += 1; continue }
    keys.push(ch)
    i += 1
  }
  return keys
}

// 单个按键 → 导航动作（或特殊控制 'quit' / 'refresh'）。
export function keyToAction(key) {
  switch (key) {
    case '\x1b[A': case '\x1bOA': return { type: 'up' }
    case '\x1b[B': case '\x1bOB': return { type: 'down' }
    case '\x1b[5~': return { type: 'top' }
    case '\x1b[6~': return { type: 'bottom' }
    case 'k': case 'K': return { type: 'up' }
    case 'j': case 'J': return { type: 'down' }
    case 'g': return { type: 'top' }
    case 'G': return { type: 'bottom' }
    case 'enter': return { type: 'enter' }
    case '\x1b': return { type: 'back' }
    case 'q': case 'Q': case 'ctrl-c': return { type: 'quit' }
    case 'r': case 'R': return { type: 'refresh' }
    case '1': case '2': case '3': case '4': case '5': return { type: 'screen', value: Number(key) }
    default: return null
  }
}

// ---------------------------------------------------------------------------
// 运行时：raw 模式键盘循环 + 自适应 resize。非 TTY 时只渲染一帧纯文本后退出
// （方便脚本 / 截图捕获，也保证 NO_COLOR 分支可验证）。
// ---------------------------------------------------------------------------
function termSize(stream = process.stdout) {
  const cols = Number(stream?.columns) || Number(process.stdout.columns) || Number(process.env.COLUMNS) || 80
  const rows = Number(stream?.rows) || Number(process.stdout.rows) || Number(process.env.LINES) || 24
  return { width: Math.max(20, cols), height: Math.max(6, rows) }
}

function navContext(view) {
  return { accounts: view.accounts, positions: view.positions, flows: view.flows, baseCurrency: view.summary.baseCurrency }
}

// 把一帧行数组渲染成要写出的字符串（清行 + 定位，避免闪烁）。
export function frameToString(lines) {
  return '\x1b[H' + lines.map((l) => l + '\x1b[K').join('\r\n') + '\x1b[J'
}

export async function runTui({ serve = false, dir, input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const isTTY = !!input.isTTY && !!output.isTTY
  const color = colorEnabled({ isTTY, env })

  let { view, notice } = await loadView({ serve, dir })
  let nav = initialNav()

  // 非 TTY：输出一帧纯文本即可（不进入交互循环）。
  if (!isTTY) {
    const { width, height } = termSize(output)
    const lines = renderApp(nav, view, { width, height, color: false, syncedAt: view.syncedAt, notice })
    output.write(lines.join('\n') + '\n')
    return
  }

  input.setRawMode?.(true)
  input.resume?.()
  output.write('\x1b[?1049h') // 进入备用屏幕
  output.write('\x1b[?25l')   // 隐藏光标

  let closed = false
  const draw = () => {
    if (closed) return
    const { width, height } = termSize(output)
    const lines = renderApp(nav, view, { width, height, color, syncedAt: view.syncedAt, notice })
    output.write(frameToString(lines))
  }
  const cleanup = () => {
    if (closed) return
    closed = true
    try { input.setRawMode?.(false) } catch { /* ignore */ }
    output.write('\x1b[?25h\x1b[?1049l') // 恢复光标、离开备用屏幕
    try { input.pause?.() } catch { /* ignore */ }
  }

  draw()

  const onResize = () => draw()
  output.on?.('resize', onResize)

  await new Promise((resolve) => {
    const onSigint = () => finish()
    const finish = () => {
      cleanup()
      input.off?.('data', onData)
      input.off?.('end', finish)
      process.off?.('SIGINT', onSigint)
      resolve()
    }
    const onData = async (chunk) => {
      if (closed) return
      const keys = parseKeys(chunk.toString('utf8'))
      for (const key of keys) {
        if (closed) return
        const action = keyToAction(key)
        if (!action) continue
        if (action.type === 'quit') { finish(); return }
        if (action.type === 'refresh') {
          try {
            const reloaded = await loadView({ serve, dir })
            view = reloaded.view
            notice = reloaded.notice
          } catch (error) {
            notice = '刷新失败：' + String(error?.message || error).slice(0, 40)
          }
          draw()
          continue
        }
        nav = reduceNav(nav, action, navContext(view))
        draw()
      }
    }
    input.on('data', onData)
    input.once('end', finish)
    process.once('SIGINT', onSigint)
  })

  output.off?.('resize', onResize)
}

// CLI 入口：`node cli.mjs tui [--serve] [--dir=...]`
export async function main(args = []) {
  const serve = args.includes('--serve')
  const dirArg = args.find((a) => a.startsWith('--dir='))
  const dir = dirArg ? dirArg.slice('--dir='.length) : undefined
  await runTui({ serve, dir })
}

export { displayWidth }
