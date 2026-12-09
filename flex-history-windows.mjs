// IBKR Flex 历史回补的分窗读取。只管「按日期顺序把 [from, to] 读完、遇到可退让的错误怎么退、
// 请求预算怎么算」，看不懂 Flex 报文：发请求（run）与错误分类（isOversized / isUnavailable）
// 由 ib-flex.mjs 的 fetchIbFlexHistory 注入。零依赖；日期一律 YYYY-MM-DD（UTC）。
//
// 为什么默认 180 天而不是官方单请求上限 365 天：2026-12-09 实测一年的报表超过 8MiB（体积来自
// 按天累积的章节，与成交多少无关），183 天的窗口能过。仍然超限的窗再对半切开分别请求。
//
// 水位口径是「连续读完的最后一天」：窗口按日期顺序读，预算用尽或中途某段失败时，调用方只能把
// 水位记到最后一个连续读完的段的结束日，不能越过没读到的日期——这里的 parts / failure /
// budgetExhausted 就是为如实报出这一点而设计的。

// 默认窗口天数：730 天 = 5 窗。
export const WINDOW_DAYS = 180
// 对半切的下限：再短就不切了，按「响应超过 8MiB」如实失败。
export const MIN_SPLIT_DAYS = 7
// 结束日的报表尚不可用（IBKR 1003）时最多退几天重试。
export const MAX_STEP_BACK_DAYS = 3

export function addDays(iso, days) {
  const date = new Date(iso + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}
/** [from, to] 含首尾一共多少天。 */
export function daySpan(from, to) {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1
}
/** 历史读取的总超时随请求预算增长：实测一窗约 13–16 秒（主要是取报表前固定的 10 秒轮询间隔）。
 *  第一窗沿用调用方的单次超时 baseMs，之后每多一窗请求预算给 extraMs（约 4 轮轮询的余量），封顶 maxMs。
 *  取舍：固定 180 秒只够 5 窗里最顺的情况，一次结束日退让或对半切就会撞上「请求超时」；封顶又不能
 *  到 600 秒——那是外层 sync.readHistory 的中止时限，要让适配器自己的超时先触发、报出准确原因。 */
export function historyTimeoutMs(requests, baseMs, { extraMs = 60000, maxMs = 570000 } = {}) {
  const extra = Math.max(0, (Number.isInteger(requests) && requests > 0 ? requests : 1) - 1)
  return Math.min(maxMs, baseMs + extra * extraMs)
}
const earliest = (a, b) => (a < b ? a : b)

/** 按日期顺序读取 [from, to]，一窗最多 windowDays 天。
 *  run({ from, to }) 发一次请求、返回一份报表文档，失败时抛错。
 *  · isOversized(error)：这一段的报表太大 → 对半切开分别读（递归；短于 minSplitDays 就不再切）。
 *  · isUnavailable(error)：这一段结束日的报表尚不可用 → 结束日退一天重试，最多 maxStepBackDays 天。
 *  · periodEnd(doc)：报表自己声明的期末（YYYY-MM-DD 或 null）；早于请求的结束日时以它为准，
 *    没覆盖到的日期不算已读。
 *  · maxRequests：整个操作最多发起多少次请求——退让重试与对半切出来的请求都算。
 *  onSplit / onStepBack / onPeriodEnd 只是通知，调用方用来记警告。
 *  自己不抛错：已经读到的部分要留给调用方归档。返回 {
 *    parts:          按时间顺序实际读到的段 [{ doc, from, to, requestedTo, stepped }]，to 是实际读到的结束日；
 *    budgetExhausted: 是否因请求预算用尽而停下（此时请求终点没读到）;
 *    failure:        中途某段没读完的原因；null = 能读的都读完了;
 *    tailGap:        最后一窗没读到 to 的原因：'unavailable'（结束日退让过）| 'period'（报表期末更早）| null,
 *  } */
export async function readDateRange({ from, to }, run, options = {}) {
  const windowDays = options.windowDays ?? WINDOW_DAYS
  const minSplitDays = options.minSplitDays ?? MIN_SPLIT_DAYS
  const maxStepBackDays = options.maxStepBackDays ?? MAX_STEP_BACK_DAYS
  const maxRequests = options.maxRequests
  const isOversized = options.isOversized || (() => false)
  const isUnavailable = options.isUnavailable || (() => false)
  const budget = { used: 0 }
  const result = { parts: [], budgetExhausted: false, failure: null, tailGap: null }

  // 读 [segFrom, segTo] 这一段；退让后的子段直接追加进 result.parts。
  async function readSegment(segFrom, segTo) {
    let end = segTo
    for (let backed = 0;;) {
      if (budget.used >= maxRequests) { result.budgetExhausted = true; return }
      budget.used++
      let doc
      try { doc = await run({ from: segFrom, to: end }) }
      catch (error) {
        const span = daySpan(segFrom, end)
        if (isOversized(error) && span > minSplitDays) {
          const middle = addDays(segFrom, Math.floor(span / 2) - 1)
          options.onSplit?.(segFrom, end, middle)
          await readSegment(segFrom, middle)
          if (result.failure || result.budgetExhausted) return
          return readSegment(addDays(middle, 1), end)
        }
        if (isUnavailable(error) && backed < maxStepBackDays && addDays(end, -1) >= segFrom) {
          backed++
          end = addDays(end, -1)
          options.onStepBack?.(segTo, end)
          continue
        }
        result.failure = error
        return
      }
      const period = options.periodEnd?.(doc) || null
      // 报表期末只在「落在这一段之内、且早于请求的结束日」时可信：读不懂或早于起点就无从判断，按请求区间算。
      const readTo = period && period >= segFrom && period < end ? period : end
      result.parts.push({ doc, from: segFrom, to: readTo, requestedTo: end, stepped: end < segTo })
      return
    }
  }

  let cursor = from
  while (cursor <= to) {
    const end = earliest(addDays(cursor, windowDays - 1), to)
    const before = result.parts.length
    await readSegment(cursor, end)
    if (result.failure || result.budgetExhausted) break
    const last = result.parts[result.parts.length - 1]
    if (result.parts.length === before) break // 这一段一个请求都没发出去：防住空转
    cursor = addDays(last.to, 1)
    // 最后一窗的结束日退让过：让出的 (last.to, to] 刚被拒过，不再单独去要——去了只会把一次成功的
    // 退让变成失败；下次回补从水位往前 30 天自然会补上。中间的窗没有这个问题：下一窗从让出的
    // 那天起读，结束日是更晚的日期（别的项目实测周六做结束日会被拒、周日就能过）。
    if (last.to < end && end === to) { result.tailGap = last.stepped ? 'unavailable' : 'period'; break }
  }
  return result
}
