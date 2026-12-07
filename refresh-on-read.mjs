// refresh-on-read.mjs — 「读前刷新」钩子。
//
// 有人来读数据时才检查来源数据年龄：MCP 的 state/summary/analysis、HTTP 的
// /portfolio/api/state|summary|analysis 在返回本地账本前，对 lastSuccessAt 超过
// maxAge（默认 60 分钟）的启用来源，复用 sync 服务现成的单来源同步 sync(id)
// 拉一次持仓快照；digest 只触发不等待（后台刷新）。
//
// 等待策略「两者可配」：
// - 默认秒回（wait=false）：读入口立即返回本地账本 + freshness/refreshed（refreshed
//   列出后台触发拉取的来源，freshness 为拉取前口径），拉取在后台异步完成并落盘；
// - 显式等（wait=true）：HTTP ?fresh=1（或 ?wait=1）/ MCP fresh:true 时等拉取完成
//   （总上限 timeoutMs=20s）再返回刷新后口径；
// - 全局默认翻转：环境变量 DSH_WEALTH_REFRESH_WAIT_DEFAULT='1' 把未显式要求的默认改成「等」。
// 这不是定时器：没有读就没有拉取，且受最小间隔与限流退避约束，
// 不会把任何来源变成高频轮询；定时同步（auto-sync）完全不变。
//
// 约束口径：
// ① 同一来源距上次尝试 < minGap（默认 5 分钟）不重复拉；
// ② lastError 含 429/限流 的来源不提前拉（与 sync.mjs tick 的限流退避同口径）；
// ③ 授权已失效（needsReauth）的来源不提前拉——与 tick 同一策略，等重新授权；
// ④ 拉取失败/超时不抛错：照常返回本地数据，freshness[].stale 继续为 true；
// ⑤ 只拉只读持仓快照（走 sync 服务的 fetchSnapshot 路径），不碰凭据、无账户写操作。
//
// 并发安全：多个读同时进来，sync.sync(id) 内部按 inFlight 去重，同一来源只会
// 真正发一次网络拉取，后来的读共享同一次结果。
import { RATE_LIMIT } from './sync.mjs'

const MINUTE = 60_000
export const DEFAULT_MAX_AGE_MINUTES = 60
export const DEFAULT_MIN_GAP_MINUTES = 5
// 等待全部拉取的总上限；到点后不再等（已在跑的拉取继续在后台收尾并照常落盘），
// 读请求照常返回本地数据。
export const DEFAULT_REFRESH_TIMEOUT_MS = 20_000
// 读入口默认是否等待拉取完成：默认 false=「秒回」（立即返回本地账本，后台异步拉）。
// 需要新鲜口径时由请求显式要求（HTTP ?fresh=1 / MCP fresh:true），或用环境变量
// DSH_WEALTH_REFRESH_WAIT_DEFAULT=1 把全局默认翻转为「等」。
export const DEFAULT_WAIT = false

const positiveMinutes = (raw, fallback) => {
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

// '0'/'1'、'false'/'true' 等宽松解析；缺失/非法回落默认值。
const boolEnv = (raw, fallback) => {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const value = String(raw).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(value)) return true
  if (['0', 'false', 'no', 'off'].includes(value)) return false
  return fallback
}

/** 环境变量 → 配置（毫秒）；缺失/非法回落默认值。waitDefault 为读入口未显式要求时的默认等待口径。 */
export function refreshConfigFromEnv(env = process.env) {
  return {
    maxAgeMs: positiveMinutes(env.DSH_WEALTH_REFRESH_MAX_AGE_MINUTES, DEFAULT_MAX_AGE_MINUTES) * MINUTE,
    minGapMs: positiveMinutes(env.DSH_WEALTH_REFRESH_MIN_GAP_MINUTES, DEFAULT_MIN_GAP_MINUTES) * MINUTE,
    waitDefault: boolEnv(env.DSH_WEALTH_REFRESH_WAIT_DEFAULT, DEFAULT_WAIT),
  }
}

/**
 * 创建读前刷新器。sync 是 createSyncService 返回的同步服务；拉取直接复用它的
 * sync(id)（内部已有 inFlight 去重、单次超时、凭据续期与错误脱敏），这里不另写抓取逻辑。
 * 显式传入的 maxAgeMs/minGapMs/waitDefault 优先于环境变量，环境变量优先于内置默认。
 */
export function createReadRefresher({ sync, now = Date.now, maxAgeMs, minGapMs, waitDefault, timeoutMs = DEFAULT_REFRESH_TIMEOUT_MS, env = process.env } = {}) {
  if (!sync || typeof sync.sync !== 'function' || typeof sync.list !== 'function') throw new Error('createReadRefresher 需要一个 createSyncService 返回的同步服务实例')
  const config = () => {
    const fromEnv = refreshConfigFromEnv(env)
    return {
      maxAgeMs: maxAgeMs ?? fromEnv.maxAgeMs,
      minGapMs: minGapMs ?? fromEnv.minGapMs,
      // 显式传入的 waitDefault 优先于环境变量，环境变量优先于内置默认（秒回）。
      waitDefault: waitDefault ?? fromEnv.waitDefault,
    }
  }
  const staleOf = (source, at, limit) => {
    const success = Date.parse(source.lastSuccessAt || '')
    return !Number.isFinite(success) || at - success > limit
  }
  // 读入口返回的 freshness：每个启用来源一条；stale 按 maxAge 口径（与调度期望无关）。
  const snapshotFreshness = (sources, at, limit) => sources.map((s) => ({
    id: s.id, name: s.name || s.id, lastSuccessAt: s.lastSuccessAt || null, lastStatus: s.lastStatus || null, stale: staleOf(s, at, limit),
  }))

  /**
   * 读前刷新。wait 缺省时取配置里的 waitDefault（环境变量 DSH_WEALTH_REFRESH_WAIT_DEFAULT，
   * 内置默认 false=秒回）；请求显式带 wait（HTTP ?fresh=1 / MCP fresh:true）时以请求为准。
   * wait=true：等全部拉取完成（总上限 timeoutMs），返回刷新后的最新 freshness。
   * wait=false：只触发后台拉取，立即返回（freshness 为拉取前口径、refreshed 列出触发来源）。
   * refreshed 列出本次真正触发过拉取的来源 id（拉取失败也在其中，失败见 freshness 的 stale/lastStatus）。
   * @returns {Promise<{freshness: Array<{id,name,lastSuccessAt,lastStatus,stale}>, refreshed: string[]}>}
   */
  async function ensureFresh({ wait } = {}) {
    const { maxAgeMs: limit, minGapMs: gap, waitDefault: dflt } = config()
    const shouldWait = wait === undefined ? dflt : !!wait
    const at = now()
    const sources = sync.list().sources.filter((s) => s.enabled !== false)
    const freshness = snapshotFreshness(sources, at, limit)
    const byId = new Map(sources.map((s) => [s.id, s]))
    const due = freshness
      .filter((f) => f.stale)
      .map((f) => byId.get(f.id))
      .filter((s) => {
        if (s.needsReauth) return false // ③ 授权失效：等重新授权，与 tick 同策略
        const lastAttempt = Date.parse(s.lastAttemptAt || '')
        if (Number.isFinite(lastAttempt) && at - lastAttempt < gap) return false // ① 最小间隔
        if (RATE_LIMIT.test(String(s.lastError || ''))) return false // ② 限流不提前拉
        return true
      })
    const refreshed = due.map((s) => s.id)
    if (!due.length) return { freshness, refreshed }
    // ④ 失败不抛：runSync 已把失败原因脱敏写回来源记录（lastStatus/lastError）。
    const pulls = due.map((s) => sync.sync(s.id).catch(() => ({})))
    if (!shouldWait) {
      for (const pull of pulls) pull.catch(() => {}) // 后台继续；绝不产生未处理拒绝
      return { freshness, refreshed }
    }
    let timer
    try {
      await Promise.race([
        Promise.all(pulls),
        new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref?.() }),
      ])
    } finally { clearTimeout(timer) }
    // 拉取改写了来源记录：重读一次，返回刷新后的口径（成功 → stale=false；失败 → stale 仍为 true）。
    const after = sync.list().sources.filter((s) => s.enabled !== false)
    return { freshness: snapshotFreshness(after, now(), limit), refreshed }
  }

  return { ensureFresh }
}
