// freshness.mjs — 统一的「数据新鲜度」口径：按来源类型的合理间隔（休市日不计）判断
// 某来源是否过期，并给出具体原因与下一步。纯函数：只读来源配置，不联网、不写账本。

const MINUTE = 60000, DAY = 86400000
const isWeekend = (ms) => { const day = new Date(ms).getUTCDay(); return day === 0 || day === 6 }

// 休市日不计的分钟数（周末整天跳过）；syncWeekends=true 的加密类来源按自然时间算。
function businessMinutes(fromMs, toMs) {
  if (!(toMs > fromMs)) return 0
  let total = 0, cursor = fromMs
  while (cursor < toMs) {
    const dayEnd = (Math.floor(cursor / DAY) + 1) * DAY
    const end = Math.min(dayEnd, toMs)
    if (!isWeekend(cursor)) total += (end - cursor) / MINUTE
    cursor = end
  }
  return total
}

function scheduleOf(source) {
  const schedule = source.schedule
  if (schedule && schedule.kind === 'daily' && /^\d{2}:\d{2}$/.test(String(schedule.time ?? ''))) return { kind: 'daily', time: String(schedule.time) }
  if (schedule && schedule.kind === 'interval' && Number.isInteger(Number(schedule.minutes)) && Number(schedule.minutes) >= 0) return { kind: 'interval', minutes: Number(schedule.minutes) }
  const legacy = Number(source.intervalMinutes)
  if (source.intervalMinutes !== undefined && Number.isInteger(legacy) && legacy >= 0) return { kind: 'interval', minutes: legacy }
  return { kind: 'daily', time: '21:00' }
}

// 每个来源的期望间隔与判断阈值（分钟，交易日口径）。daily → 每 1 个交易日；固定间隔 → 容忍 2×间隔。
function expectationOf(schedule) {
  if (schedule.kind === 'daily') return { threshold: 1440, description: '每天 ' + schedule.time, manual: false }
  if (schedule.minutes === 0) return { threshold: null, description: '仅手动同步', manual: true }
  return { threshold: Math.max(60, schedule.minutes * 2), description: '每 ' + schedule.minutes + ' 分钟', manual: false }
}

const EMPTY_RESULT_MSG = /没有返回任何持仓|没有持仓|空结果|empty|无资产/i

const nextStepFor = (reasonCode) => ({
  reauth: '在来源卡片点「重新授权」完成一次登录后，自动同步会恢复',
  empty: '确认该账户是否还有资产：没有就停用该来源，选错了就改选账户',
  'sync-error': '按上次失败原因处理后点「立即同步」；认证类失败请重新授权',
  never: '点「立即同步」跑一次，建立第一份基线数据',
  'host-idle': '打开 DSH 后手动同步一次；若长期不运行，检查该来源的同步计划',
  disabled: '需要的话在来源设置里重新启用该来源',
  ok: null,
}[reasonCode] || null)

const REASON_LABEL = {
  reauth: '授权失效', empty: '上次同步返回空结果', 'sync-error': '上次同步失败', never: '从未成功同步', 'host-idle': '长时间没有更新', disabled: '已停用', ok: '正常',
}

/** 单个来源的新鲜度结论。 */
export function freshnessOf(source, { now = Date.now() } = {}) {
  const schedule = scheduleOf(source), expectation = expectationOf(schedule)
  const base = { id: source.id, accountId: source.accountId ?? null, name: source.name || source.id, connector: source.connector || null, enabled: source.enabled !== false, schedule: expectation.description, lastSuccessAt: source.lastSuccessAt || null, lastAttemptAt: source.lastAttemptAt || null }
  const decide = (reasonCode, stale) => ({ ...base, stale, reasonCode, reasonLabel: REASON_LABEL[reasonCode], reason: null, nextStep: nextStepFor(reasonCode) })

  if (!base.enabled) return { ...decide('disabled', false), days: null, reason: '该来源已停用，不参与自动同步' }
  // 授权失效：优先按交易日算「多久没成功」，算不出时给明确原因。
  const reauthDays = (() => { const ref = Date.parse(source.lastSuccessAt || ''); if (!Number.isFinite(ref)) return null; const elapsed = source.syncWeekends === true ? Math.max(0, now - ref) / MINUTE : businessMinutes(ref, now); return Math.floor(elapsed / 1440) })()
  if (source.needsReauth) return { ...decide('reauth', true), days: reauthDays, reason: '授权已失效，自动同步已暂停，需重新授权' }
  // 仅手动同步的来源没有自动期望，不判过期。
  if (expectation.manual) return { ...decide('ok', false), days: null, reason: '仅手动同步' }

  const reference = Date.parse(source.lastSuccessAt || '')
  const succeeded = Number.isFinite(reference)
  // 从没成功但试过：以最后一次尝试为参照，原因看状态。
  const attempted = Date.parse(source.lastAttemptAt || '')
  const anchor = succeeded ? reference : (Number.isFinite(attempted) ? attempted : null)
  if (anchor === null) return { ...decide('never', true), days: null, reason: '该来源还没有成功同步过' }

  const elapsed = source.syncWeekends === true ? Math.max(0, now - anchor) / MINUTE : businessMinutes(anchor, now)
  const days = Math.floor(elapsed / 1440)
  if (elapsed <= expectation.threshold) {
    // 时间没超，但如果上次就是失败，仍如实说明原因，只是不算「过期」。
    if (source.lastStatus === 'error') {
      const message = String(source.lastError || '')
      const code = EMPTY_RESULT_MSG.test(message) ? 'empty' : 'sync-error'
      return { ...decide(code, false), days, reason: describeFailure(code, message) }
    }
    return { ...decide('ok', false), days, reason: null }
  }
  // 超过期望间隔：优先如实给状态原因，否则是「长时间没运行」。
  if (source.lastStatus === 'error') {
    const message = String(source.lastError || '')
    const code = EMPTY_RESULT_MSG.test(message) ? 'empty' : 'sync-error'
    return { ...decide(code, true), days, reason: describeFailure(code, message) }
  }
  return { ...decide('host-idle', true), days, reason: `距上次成功同步已 ${days} 个交易日${source.lastAttemptAt ? '（上次运行 ' + String(source.lastAttemptAt).slice(0, 16).replace('T', ' ') + '）' : ''}` }
}

function describeFailure(code, message) {
  if (code === 'empty') return '上次同步返回空结果：没有返回任何持仓或现金'
  return '上次同步失败：' + (message || '未知错误')
}

/** 批量新鲜度：{items, stale, staleItems}。 */
export function assessFreshness(sources = [], options = {}) {
  const items = (Array.isArray(sources) ? sources : []).map((source) => freshnessOf(source, options))
  const staleItems = items.filter((item) => item.stale)
  return { items, stale: staleItems.length, staleItems }
}

/** 一句话提示：「某账户 N 天没更新，原因是 X，下一步是 Y」。 */
export function freshnessLine(item) {
  if (!item || !item.stale) return null
  const days = item.days === null ? '' : `${item.days} 天没更新，`
  return `${item.name} ${days}原因是${item.reasonLabel}，下一步是${item.nextStep ? item.nextStep.split('；')[0] : '检查同步状态'}`.replace(/\s+/g, ' ').trim()
}

// 授权过期触发横幅的三种信号（与 list() 的 status 口径一致）：授权记录 lastError → 授权异常；
// credentialsConfigured=false → 待重新授权；其下来源 source.needsReauth → 需重新授权。
// 纯函数：不联网、不写状态，供全局横幅与测试共用。
export function reauthReasons(auth, sources = []) {
  const bound = (Array.isArray(sources) ? sources : []).filter(s => (s.authId || s.id) === auth.id)
  const reasons = []
  if (auth.lastError) reasons.push('auth-error')
  if (auth.credentialsConfigured === false) reasons.push('credentials-missing')
  if (bound.some(s => s.needsReauth)) reasons.push('source-needs-reauth')
  return reasons
}

/** 该授权是否需要「重新授权」：true 时附带原因与停放天数（沿用 freshness 的 lastSuccessAt 口径）。 */
export function needsReauth(auth, sources = [], { now = Date.now() } = {}) {
  const reasons = reauthReasons(auth, sources)
  if (!reasons.length) return { needs: false, reasons, days: null }
  const bound = (Array.isArray(sources) ? sources : []).filter(s => (s.authId || s.id) === auth.id)
  // 「数据已停放 N 天」取最久没成功的那条来源，沿用 freshnessOf 的休市日口径。
  let days = null
  for (const source of bound) {
    const own = freshnessOf(source, { now }).days
    if (own != null && (days == null || own > days)) days = own
  }
  return { needs: true, reasons, days }
}
