// Timed sync loop, extracted from index.js so the standalone service and the
// plugin fallback share one implementation instead of two copies.
import { load } from './store.mjs'

// 历史回补的节奏：成功后每 6 小时一次；失败后指数退避 5 分钟 × 2^(n-1)，封顶 6 小时（与 sync.mjs 里
// 来源同步的退避同形），成功即清零、回到 6 小时。失败由 history.mjs 记在账本 historySync[accountId]
// 上（lastAttemptAt / failCount / lastError），这里只读不写。
export const HISTORY_INTERVAL_MS = 6 * 3600 * 1000
export const HISTORY_BACKOFF_BASE_MS = 5 * 60 * 1000
export const HISTORY_BACKOFF_MAX_MS = 6 * 3600 * 1000
export function historyBackoffMs(failCount) {
  const count = Number.isInteger(failCount) && failCount > 0 ? failCount : 1
  return Math.min(HISTORY_BACKOFF_MAX_MS, HISTORY_BACKOFF_BASE_MS * 2 ** (count - 1))
}
/** 账本里这条账户的 historySync 记录，到 now 这一刻该不该跑历史回补。 */
export function historySyncDue(entry, now) {
  // 上次失败：等到退避时间过去再试。缺尝试时间或时间读不出来时按到点处理——宁可多试一次，也不永远卡死。
  if (entry?.lastError) {
    const last = Date.parse(entry.lastAttemptAt || entry.lastError.at || '')
    return !Number.isFinite(last) || now - last >= historyBackoffMs(entry.failCount)
  }
  const at = Date.parse(entry?.at || '')
  return !Number.isFinite(at) || now - at > HISTORY_INTERVAL_MS
}

// One round: refresh holdings for due sources, then incrementally backfill history
// for sources that are healthy and due (6h after the last success, or once the
// failure backoff has elapsed). Per-source failures are persisted by the sync
// service / history ledger and never abort the round.
export async function runSyncRound(sync, history, { load: loadFn = load, now = Date.now } = {}) {
  const state = loadFn().historySync || {}
  const at = now()
  const historyDue = () => sync.list().sources.filter((s) =>
    s.enabled !== false && s.accountId && s.lastStatus === 'ok' && historySyncDue(state[s.accountId], at))
  await sync.tick()
  const attempted = []
  for (const s of historyDue()) {
    attempted.push(s.accountId)
    await history.syncAccount(s.accountId).catch(() => {})
  }
  return { historyAttempted: attempted }
}

// Start the 60s loop. `shouldRun` is consulted before each tick so a fallback
// (plugin) instance can yield to the service the moment it comes up: returning
// false skips the tick and stops the timer (the sync service itself is owned by
// the caller's router and disposed when the router is disposed).
// `exclusive` (optional) wraps the whole round — the plugin passes the cross-process
// lock so its timer never races a CLI or another process; the service passes nothing
// because it already holds the lock for its whole lifetime.
export function startAutoSync({ sync, history, intervalMs = 60_000, shouldRun = () => true, onYield = () => {}, onError = () => {}, exclusive = null, load: loadFn = load }) {
  let stopped = false
  let timer = null
  const run = async () => {
    if (stopped) return
    let allowed = true
    try { allowed = await shouldRun() } catch { allowed = false }
    if (!allowed) { onYield(); stop(); return }
    try {
      const round = () => runSyncRound(sync, history, { load: loadFn })
      if (exclusive) await exclusive(round, { owner: 'plugin-sync' })
      else await round()
    } catch (error) { onError(error) }
  }
  const stop = () => {
    if (stopped) return
    stopped = true
    if (timer) clearInterval(timer)
  }
  timer = setInterval(run, intervalMs)
  timer.unref?.()
  queueMicrotask(run)
  return { stop, get stopped() { return stopped } }
}
