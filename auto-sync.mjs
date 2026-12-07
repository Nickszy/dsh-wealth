// Timed sync loop, extracted from index.js so the standalone service and the
// plugin fallback share one implementation instead of two copies.
import { load } from './store.mjs'

// One round: refresh holdings for due sources, then incrementally backfill history
// for sources that are healthy and not refreshed in the last 6h. Per-source failures
// are persisted by the sync service and never abort the round.
export async function runSyncRound(sync, history, { load: loadFn = load } = {}) {
  const state = loadFn().historySync || {}
  const historyDue = () => sync.list().sources.filter((s) =>
    s.enabled !== false && s.accountId && s.lastStatus === 'ok'
    && (!state[s.accountId]?.at || Date.now() - Date.parse(state[s.accountId].at) > 6 * 3600 * 1000))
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
