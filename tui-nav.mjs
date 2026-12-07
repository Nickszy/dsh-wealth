// tui-nav.mjs — 纯导航状态机：给定当前状态 + 动作 → 返回新状态（不改旧状态）。
//
// 状态：{ screen, index, detail }
//   screen  当前屏：overview | accounts | positions | flows | analysis
//   index   当前可导航列表里选中的行（总览/分析没有列表，恒为 0）
//   detail  详情视图：null 或 { type, index, title, fields }
//
// 单测只关心「切屏 / 上下移动并夹取边界 / 进详情 / 退出详情 / 退出」这些纯逻辑，
// 不依赖终端、不读盘，因此可以把各屏的列表以 ctx 传入。

import { SCREENS, formatMoney, formatAmount, formatPct } from './tui-render.mjs'

export const SCREEN_KEYS = SCREENS.map((s) => s.key)

export function initialNav() {
  return { screen: 'overview', index: 0, detail: null }
}

// 第 n 个屏（1-5，越界忽略）→ 屏 key；非数字返回 null。
export function screenByNumber(n) {
  const idx = Number(n) - 1
  if (!Number.isInteger(idx) || idx < 0 || idx >= SCREENS.length) return null
  return SCREENS[idx].key
}

// 该屏的可导航列表；总览/分析没有行级导航。
function listFor(screen, ctx = {}) {
  switch (screen) {
    case 'accounts': return ctx.accounts || []
    case 'positions': return ctx.positions || []
    case 'flows': return ctx.flows || []
    default: return []
  }
}

function clamp(value, lo, hi) {
  if (hi < lo) return lo
  return Math.max(lo, Math.min(hi, value))
}

// 从选中行构造详情视图。字段名与正文表格保持一致；值走与正文相同的格式化。
function buildDetail(screen, row, index, ctx = {}) {
  const cur = ctx.baseCurrency || 'CNY'
  if (screen === 'accounts') {
    return {
      type: 'account', index, title: '账户详情 · ' + (row.name || row.id),
      fields: [
        ['名称', row.name || row.id],
        ['类型', row.type || '—'],
        ['币种', row.currency || cur],
        ['市值', formatMoney(row.valueBase, { currency: cur })],
        ['成本', formatMoney(row.costBase, { currency: cur })],
        ['浮动盈亏', formatMoney(row.pnlBase, { currency: cur, signed: true })],
        ['占比', formatPct((row.weight || 0) * 100, 1)],
        ['持仓数', String(row.holdings ?? 0)],
        ['并入合并', row.includeInAggregate === false ? '否（单独显示）' : '是'],
        ['备注', row.note || '—'],
      ],
    }
  }
  if (screen === 'positions') {
    return {
      type: 'position', index, title: '持仓详情 · ' + (row.symbol || row.instrumentId || ''),
      fields: [
        ['账户', row.accountName || row.accountId || '—'],
        ['标的', row.symbol || row.instrumentId || '—'],
        ['名称', row.name || '—'],
        ['市场', row.market || '—'],
        ['数量', formatAmount(row.qty)],
        ['成本价', row.avgCost == null ? '—' : formatAmount(row.avgCost)],
        ['现价', row.price == null ? '—' : formatAmount(row.price)],
        ['市值', formatMoney(row.valueBase, { currency: cur })],
        ['浮动盈亏', row.pnlBase == null ? '—' : formatMoney(row.pnlBase, { currency: cur, signed: true })],
      ],
    }
  }
  if (screen === 'flows') {
    return {
      type: 'flow', index, title: '流水详情 · ' + (row.date || ''),
      fields: [
        ['日期', row.date || '—'],
        ['类型', row.kindLabel || row.kind || '—'],
        ['账户', row.accountName || row.accountId || '—'],
        ['金额', row.cashAmount == null ? '—' : formatMoney(row.cashAmount, { currency: row.currency || cur })],
        ['币种', row.currency || '—'],
        ['备注', row.note || '—'],
        ['记录ID', row.id || '—'],
      ],
    }
  }
  return null
}

// 单个动作的纯归约。ctx: { accounts, positions, flows, baseCurrency }。
export function reduceNav(state, action, ctx = {}) {
  switch (action.type) {
    case 'screen': {
      const key = typeof action.value === 'number' ? screenByNumber(action.value) : action.value
      if (!SCREEN_KEYS.includes(key)) return state
      return { screen: key, index: 0, detail: null }
    }
    case 'up':
    case 'down': {
      if (state.detail) return state // 详情态上下不移动选择
      const list = listFor(state.screen, ctx)
      if (!list.length) return state
      const delta = action.type === 'up' ? -1 : 1
      return { ...state, index: clamp(state.index + delta, 0, list.length - 1) }
    }
    case 'top':
      return state.detail ? state : { ...state, index: 0 }
    case 'bottom': {
      if (state.detail) return state
      const list = listFor(state.screen, ctx)
      return { ...state, index: Math.max(0, list.length - 1) }
    }
    case 'select':
    case 'enter': {
      if (state.detail) return state
      const list = listFor(state.screen, ctx)
      if (!list.length) return state
      const index = clamp(state.index, 0, list.length - 1)
      const detail = buildDetail(state.screen, list[index], index, ctx)
      return detail ? { ...state, detail } : state
    }
    case 'back':
    case 'escape':
      return state.detail ? { ...state, detail: null } : state
    default:
      return state
  }
}
