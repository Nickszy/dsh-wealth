// Standalone, read-only IBKR Flex Web Service adapter. No trading, no orders.
// Official v3 docs (re-verified 2026-12-08):
//   Endpoints & parameters: https://www.ibkrguides.com/clientportal/performanceandstatements/flex3.htm
//   Error codes & per-token rate limit: https://www.ibkrguides.com/clientportal/performanceandstatements/flex3error.htm
//   Trade fields / Levels of Detail: https://ibkrguides.com/reportingreference/reportguide/tradesfq.htm
// Flow: SendRequest(t=token&q=queryId[&fd&td]) -> ReferenceCode -> GetStatement(t=token&q=referenceCode).
// HTTP 200 can still carry a Fail control document (embedded errors / "statement
// generation in progress"), so status comes from the XML body, never the HTTP code alone.
// Flex cannot reuse the native Gateway cookie/session; it needs its own Flex token.
// Reports are END-OF-DAY data; snapshot quoteDate is the report period end.
// XML parsing is a small strict scanner instead of a dependency: Flex rows are pure
// attribute key/value elements and the control document is flat child elements, so a
// ~80-line tokenizer covers the whole documented shape. Attribute values must be quoted
// (single OR double: the real FlexStatementResponse control document uses single quotes)
// and paired; anything unexpected (DTD, CDATA, unquoted attributes, unknown entities,
// unbalanced tags) fails closed rather than being guessed at. Zero new dependencies,
// no native compilation.
import http from 'node:http'
import https from 'node:https'
import { infoWarning, marginTotals, marginCashWarning } from './snapshot-schema.mjs'
import { WINDOW_DAYS, MIN_SPLIT_DAYS, MAX_STEP_BACK_DAYS, addDays, daySpan, readDateRange, historyTimeoutMs } from './flex-history-windows.mjs'

const FLEX_BASE_URL = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService'
const USER_AGENT = 'dsh-wealth-flex/1.0 (Node.js; read-only statements)'
const MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_TIMEOUT = 180000
const DEFAULT_POLL_INTERVAL_MS = 10000
const DEFAULT_MAX_POLLS = 12
// 官方单请求上限（flex3.htm：From Date / to Date Override「up to 365 days」）。这是发请求前的
// 一道硬校验，不是我们切窗的大小——历史回补默认按 180 天切窗（见 flex-history-windows.mjs）：
// 2026-12-09 实测一年的报表超过 MAX_BYTES（8MiB），183 天的窗口能过。
const MAX_WINDOW_DAYS = 365
// 1003「Statement is not available」：报表尚不可用。历史读取把结束日退一天重试（有封顶），见 controlFailure。
const UNAVAILABLE_CODE = '1003'
// 默认请求预算：730 天 5 窗，加上结束日退让的余量（每次退让重试、对半切开的一次请求都计入预算）。
const DEFAULT_MAX_WINDOWS = 10
const MAX_WINDOWS = 64
// 现金行：真实报表用 CashReport > CashReportCurrency；CurrencySummary 是早期夹具/旧文档
// 里的写法，保留为别名，两种都收（见 CASH_ROW_TAGS）。
const CASH_ROW_TAGS = ['CashReportCurrency', 'CurrencySummary']
const ROW_TAGS = ['OpenPosition', ...CASH_ROW_TAGS, 'Trade', 'CashTransaction', 'CorporateAction', 'AccountInformation', 'FxRate', 'ConversionRate']
// 现金章节的折算汇总行（BASE_SUMMARY / BaseCurrency）不是真币种，跳过不记账也不告警。
const BASE_SUMMARY_CURRENCIES = new Set(['BASE_SUMMARY'])
const BASE_SUMMARY_LOD = 'basecurrency'
// Retryable per flex3error.htm: generation/settlement/P&L not ready, heavy load,
// rate limited (1018) and "generation in progress" (1019) are transient.
const RETRYABLE_CODES = new Set(['1001', '1004', '1005', '1006', '1007', '1008', '1009', '1018', '1019', '1021'])
// 1011 (service account inactive), 1012 (token expired), 1015 (token invalid): the
// credential itself is broken - re-pasting the token is the only fix, so the message
// must match isAuthFailure (see auth-errors.mjs). Never let transient or empty-result
// wording drift into these phrases.
const AUTH_CODES = new Set(['1011', '1012', '1015'])
class IbFlexError extends Error {}
// 历史读取按错误类型决定退让方式，所以两类错误单独建类（都仍是 IbFlexError，调用方不用改）：
// 响应超过 8MiB → 这一窗对半再切；1003 报表尚不可用 → 结束日退一天重试。其它调用照常失败。
class IbFlexOversizedError extends IbFlexError {}
class IbFlexUnavailableError extends IbFlexError {}
const fail = message => { throw new IbFlexError(message) }
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.trim().length > 0
// 真实报文里未填的字段是被省略（缺失）或写成 attr=""，两种都按「没给」处理：
// `??` 只兜缺失不兜空串，会让 assetCategory="" 挡住兼容别名 assetClass，
// 拼出「资产类别 不受支持」这种没有名字的报错。
const given = value => (typeof value === 'string' && value.trim() ? value.trim() : null)
function numeric(value, field) {
  if (!(typeof value === 'number' || (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(String(value).trim())))) fail(`IB Flex ${field} 缺失或无效`)
  const result = Number(value)
  if (!Number.isFinite(result)) fail(`IB Flex ${field} 必须是有限数字`)
  return result
}
function currency(value) {
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) fail('IB Flex 币种缺失或无效')
  return value
}
function accountId(value) {
  if (!nonempty(value) || !/^[A-Za-z0-9_-]{1,80}$/.test(value.trim())) fail('IB Flex 账户号缺失或无效')
  return value.trim()
}

// ---- per-token rate limit: >=1s between requests, <=10 per rolling minute ----
const realSleep = ms => new Promise(resolve => setTimeout(resolve, ms))
/** Injectable clock/sleep keep tests off the real clock. The default instance shares
 * one state map across all adapter calls so two sources on the same token cannot
 * jointly exceed the documented limit. */
export function createFlexRateLimiter({ now = Date.now, sleep = realSleep } = {}) {
  const state = new Map()
  return {
    async throttle(token) {
      const key = String(token || '')
      const entry = state.get(key) || { lastAt: -Infinity, window: [] }
      let at = now()
      entry.window = entry.window.filter(ts => ts > at - 60000)
      let wait = 0
      if (entry.lastAt > -Infinity && at - entry.lastAt < 1000) wait = Math.max(wait, 1000 - (at - entry.lastAt))
      if (entry.window.length >= 10) wait = Math.max(wait, entry.window[0] + 60000 - at)
      if (wait > 0) await sleep(wait)
      at = now() // re-read: fake clocks advance inside sleep; real clocks may have drifted
      entry.window = entry.window.filter(ts => ts > at - 60000)
      entry.window.push(at)
      entry.lastAt = at
      state.set(key, entry)
      return at
    },
  }
}
const defaultRateLimiter = createFlexRateLimiter()

// ---- HTTP ----
function defaultRequest(url, options) {
  return new Promise((resolve, reject) => {
    const transport = new URL(url).protocol === 'https:' ? https : http
    const req = transport.request(url, { method: 'GET', headers: options.headers, signal: options.signal, agent: false }, res => {
      const status = res.statusCode ?? 0
      if (status < 200 || status >= 300) {
        res.resume()
        reject(new IbFlexError(status === 401 || status === 403
          ? `IB Flex 服务拒绝访问（HTTP ${status}）；请检查 Flex Token 与网络`
          : `IB Flex 请求失败（HTTP ${status}）；未获取报表`))
        return
      }
      const chunks = []
      let size = 0
      res.on('data', chunk => {
        size += chunk.length
        if (size > MAX_BYTES) { reject(new IbFlexOversizedError('IB Flex 响应超过 8MiB 上限，已整体拒绝（不截断）')); res.destroy(); req.destroy(); return }
        chunks.push(chunk)
      })
      res.on('error', reject)
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    })
    req.on('error', reject)
    req.end()
  })
}

function configuration(source, secrets, deps) {
  const config = plain(source?.config) ? source.config : source
  if (!plain(config)) fail('IB Flex 来源配置缺失')
  const token = typeof secrets?.flexToken === 'string' ? secrets.flexToken.trim() : ''
  if (!token) fail('IB Flex 缺少 Flex Token（凭据无效或尚未保存）：请在授权处粘贴 Portal 生成的 Flex Token 后重新授权')
  if (token.length > 512 || /\s/.test(token)) fail('IB Flex Token 格式无效：请整段粘贴 Portal 生成的令牌')
  if (plain(secrets) && Object.keys(secrets).some(key => key !== 'flexToken')) fail('IB Flex 只接受 flexToken 一项凭据；Gateway 会话凭据不适用于 Flex')
  const queryId = Number(config.queryId)
  if (!Number.isSafeInteger(queryId) || queryId < 1) fail('IB Flex Query ID 必须是正整数：请在来源配置填写 Portal 中 Flex 查询的 ID')
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) fail('IB Flex timeoutMs 必须在 1 到 600000 之间')
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 0 || pollIntervalMs > 60000) fail('IB Flex pollIntervalMs 必须在 0 到 60000 之间')
  const maxPolls = deps.maxPolls ?? DEFAULT_MAX_POLLS
  if (!Number.isInteger(maxPolls) || maxPolls < 1 || maxPolls > 100) fail('IB Flex maxPolls 必须在 1 到 100 之间')
  const baseUrl = String(deps.flexBaseUrl || FLEX_BASE_URL).replace(/\/+$/, '')
  if (!/^https?:\/\//.test(baseUrl)) fail('IB Flex endpoint 必须是 http(s) 地址')
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : realSleep
  return { config, token, queryId, timeoutMs, pollIntervalMs, maxPolls, baseUrl, sleep }
}

async function operation(source, secrets, signal, deps, work) {
  const settings = configuration(source, secrets, deps)
  const controller = new AbortController()
  let timedOut = false
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  if (signal?.aborted) controller.abort()
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, settings.timeoutMs)
  const request = deps.request ?? defaultRequest
  const limiter = deps.rateLimiter ?? defaultRateLimiter
  const get = async url => {
    if (controller.signal.aborted) fail(timedOut ? 'IB Flex 请求超时' : 'IB Flex 请求已取消')
    let abortHandler
    try {
      return await Promise.race([
        Promise.resolve().then(() => request(url, {
          method: 'GET', headers: { Accept: 'application/xml,text/xml,*/*;q=0.8', 'User-Agent': USER_AGENT }, signal: controller.signal,
        })),
        new Promise((_, reject) => {
          abortHandler = () => reject(new IbFlexError(timedOut ? 'IB Flex 请求超时' : 'IB Flex 请求已取消'))
          controller.signal.addEventListener('abort', abortHandler, { once: true })
        }),
      ])
    } catch (error) {
      if (controller.signal.aborted) fail(timedOut ? 'IB Flex 请求超时' : 'IB Flex 请求已取消')
      if (error instanceof IbFlexError) throw error
      fail('IB Flex 请求失败；请检查到官方 Flex 服务的网络访问')
    } finally { if (abortHandler) controller.signal.removeEventListener('abort', abortHandler) }
  }
  const run = async (range) => retrieveStatement({ settings, limiter, get, range: range || null })
  try { return await work(run, settings) }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); controller.abort() }
}

// ---- strict Flex XML scanner ----
function decodeEntities(value) {
  return value.replace(/&(?:#[0-9]+|#[xX][0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/g, match => {
    if (match === '&amp;') return '&'
    if (match === '&lt;') return '<'
    if (match === '&gt;') return '>'
    if (match === '&quot;') return '"'
    if (match === '&apos;') return "'"
    const code = /^&#x/i.test(match) ? parseInt(match.slice(3, -1), 16) : parseInt(match.slice(2, -1), 10)
    if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) fail('IB Flex XML 包含无效的数字实体')
    return String.fromCodePoint(code)
  })
}
// 控制文档字段：真实报文里是 <Status>/<ReferenceCode>/<ErrorCode>/<ErrorMessage>/<Url>
// （Url 首字母大写，官方文档写法），这里按小写键匹配，两种大小写都认。
const CONTROL_TEXT_TAGS = new Set(['status', 'referencecode', 'errorcode', 'errormessage', 'url'])

/** Parse a Flex Web Service response (control document or statement document).
 * Returns { root, control, statements: [{ attrs, rows: {OpenPosition: [...], ...} }] }.
 * Row elements are attributed to the FlexStatement they appear under, so
 * multi-account queries keep their per-account sections separate. */
export function parseFlexXml(text) {
  if (typeof text !== 'string' || !text.trim()) fail('IB Flex 返回了空响应，无法解析 XML')
  const root = { tag: null, attrs: null }
  const control = { status: null, referenceCode: null, url: null, errorCode: null, errorMessage: null }
  const statements = []
  const rows = () => Object.fromEntries(ROW_TAGS.map(tag => [tag, []]))
  let current = null
  let containerCount = null
  const stack = []
  let pos = 0
  const pushStatement = attrs => {
    if (statements.length >= 1000) fail('IB Flex 报表包含过多账户，已拒绝')
    current = { attrs, rows: rows() }
    statements.push(current)
  }
  const pushRow = (tag, attrs) => {
    if (!current) fail('IB Flex XML 结构异常：报表行出现在 FlexStatement 之外')
    current.rows[tag].push(attrs)
  }
  while (pos < text.length) {
    const lt = text.indexOf('<', pos)
    if (lt < 0) break
    if (lt > pos) {
      const chunk = text.slice(pos, lt)
      if (stack.length && chunk.trim()) stack[stack.length - 1].text += decodeEntities(chunk)
    }
    if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt)
      if (end < 0) fail('IB Flex XML 声明未闭合')
      pos = end + 2
      continue
    }
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt)
      if (end < 0) fail('IB Flex XML 注释未闭合')
      pos = end + 3
      continue
    }
    if (text.startsWith('<!', lt)) fail('IB Flex XML 包含 DTD/CDATA 等未支持结构，已拒绝解析')
    if (text.startsWith('</', lt)) {
      const end = text.indexOf('>', lt)
      if (end < 0) fail('IB Flex XML 结束标签未闭合')
      const tag = text.slice(lt + 2, end).trim()
      const open = stack.pop()
      if (!open || open.tag !== tag) fail('IB Flex XML 标签不匹配，已拒绝解析')
      // 控制文档字段（Status/ReferenceCode/…）是根元素的直接子节点：
      // 弹出后栈里只剩根元素时才记录，更深处的同名元素一律不算数。
      const controlTag = tag.toLowerCase()
      if (stack.length === 1 && CONTROL_TEXT_TAGS.has(controlTag)) {
        const value = open.text.trim()
        if (controlTag === 'status') control.status = value.toLowerCase()
        else if (controlTag === 'referencecode') control.referenceCode = value
        else if (controlTag === 'errorcode') control.errorCode = value
        else if (controlTag === 'errormessage') control.errorMessage = value
        else if (controlTag === 'url') control.url = value
      }
      pos = end + 1
      continue
    }
    // 属性值单引号、双引号都接受（IBKR 的 FlexStatementResponse 控制报文实测用单引号），
    // 但仍要求每个属性都是「键 = 带引号的值」成对出现；未加引号或引号未闭合一律拒绝。
    const match = /^<([A-Za-z][\w.-]*)((?:\s+[\w.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/.exec(text.slice(lt, lt + 65536))
    if (!match) fail('IB Flex XML 标签无法解析（属性必须是成对的带引号键值），已拒绝解析')
    const attrs = {}
    for (const attribute of match[2].matchAll(/([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[attribute[1]] = decodeEntities(attribute[2] ?? attribute[3])
    const tag = match[1]
    if (!root.tag) { root.tag = tag; root.attrs = attrs }
    if (tag === 'FlexStatement') pushStatement(attrs)
    else if (tag === 'FlexStatements') containerCount = attrs.count
    else if (ROW_TAGS.includes(tag)) pushRow(tag, attrs)
    pos = lt + match[0].length
    if (match[3] !== '/') stack.push({ tag, text: '' })
  }
  if (!root.tag) fail('IB Flex XML 没有根元素')
  if (stack.length) fail('IB Flex XML 标签未闭合，已拒绝解析')
  if (containerCount != null && Number(containerCount) !== statements.length) fail('IB Flex 报表数量与声明不符，已拒绝解析')
  return { root: root.tag, control, statements }
}

// Flex 报文里的日期是压缩格式 YYYYMMDD（如 20261207）；whenGenerated / dateTime 还会带
// 「YYYYMMDD;HHMMSS」。这里统一归一化成 YYYY-MM-DD，并且必须是真实存在的日历日
// （2026-02-31 这类会被 Date 顺延的写法判无效）。用户侧入参（splitWindows / 历史范围）
// 仍然只认 YYYY-MM-DD，不放宽。
function flexDate(value) {
  const raw = String(value ?? '').trim()
  // 只认两种完整写法：压缩的 YYYYMMDD（真实报文）与带横线的 YYYY-MM-DD（文档/夹具）。
  // 混写（202601-30）不算有效日期，宁可判无效也不猜。
  const match = /^(?:(\d{4})(\d{2})(\d{2})|(\d{4})-(\d{2})-(\d{2}))$/.exec(raw)
  if (!match) return null
  const [, y1, m1, d1, y2, m2, d2] = match
  const iso = `${y1 ?? y2}-${m1 ?? m2}-${d1 ?? d2}`
  const parsed = Date.parse(iso + 'T00:00:00Z')
  // 回读比对拦住 2026-02-31 这类会被 Date 静默顺延成 2026-03-03 的假日期。
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === iso ? iso : null
}
function flexTime(value) {
  const raw = String(value ?? '').trim()
  let match = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?$/.exec(raw)
  if (match) return `${match[1]}:${match[2]}:${match[3] ?? '00'}`
  match = /^(\d{2})(\d{2})(\d{2})$/.exec(raw)
  return match ? `${match[1]}:${match[2]}:${match[3]}` : null
}
/** 用户侧入参（splitWindows / 历史回补区间）只认 YYYY-MM-DD，与报文侧的压缩日期分开。 */
function isoDate(value) {
  const raw = String(value ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null
  return flexDate(raw)
}
function flexDateTime(value) {
  const raw = String(value ?? '').trim()
  // 兼容 20261208;092639（真实报文）与 2026-01-02, 09:00:00（文档示例）两种写法。
  const match = /^(\d{4}-\d{2}-\d{2}|\d{8})(.*)$/.exec(raw)
  if (!match) return { date: null, time: null }
  return { date: flexDate(match[1]), time: flexTime(match[2].replace(/^[,\s;T]+/, '')) }
}

// ---- two-step query with polling ----
function controlFailure(control) {
  const code = String(control.errorCode ?? '').trim()
  const detail = control.errorMessage ? String(control.errorMessage).trim().slice(0, 120) : ''
  if (AUTH_CODES.has(code)) {
    // 措辞必须命中 isAuthFailure（「凭据无效」/「重新授权」）；不要在这里写
    // 限流或空结果类文案，避免误判口径污染（见 auth-errors.mjs 头注释）。
    fail(`IB Flex 凭据无效（错误码 ${code}${detail ? '：' + detail : ''}）：Flex Token 可能已过期或在 Portal 重新生成过，请重新粘贴 Flex Token 后重新授权`)
  }
  // 1003「Statement is not available」：既不归到「核对 Query ID、IP 限制」，也不进可轮询的暂时性错误。
  // 2026-12-09 实测：结束日 = 当天的区间一律 1003，改成前一天就成功（Flex 是日终报表）；别的项目
  // 实测区间整段早于开户日、或结束日落在周六也会 1003——所以它也可能是真的区间/配置问题，不能
  // 当成全局可重试。历史读取收到它会把结束日退一天重试（有封顶）；快照没有日期可退，直接报错。
  // 文案控制在 200 字内（外层 sync.readHistory 只保留前 200 字），且不能沾上凭据类措辞。
  if (code === UNAVAILABLE_CODE) {
    throw new IbFlexUnavailableError(`IB Flex 报表尚不可用（错误码 ${code}${detail ? '：' + detail : ''}）；通常是当天的报表还没生成，也可能是该区间没有报表。历史回补时结束日期请选更早的日期`)
  }
  if (RETRYABLE_CODES.has(code)) return code
  fail(`IB Flex 请求被拒绝（错误码 ${code}${detail ? '：' + detail : ''}）：请核对 Query ID、IP 限制与 Portal 中的 Flex 查询配置`)
}
function requireStatementDocument(doc, step) {
  if (doc.root !== 'FlexQueryResponse') fail(`IB Flex ${step} 返回了无法识别的 XML 根元素（${doc.root || '空'}）`)
  if (!doc.statements.length) fail('IB Flex 报表没有包含任何账户数据（FlexStatements 为空）；请确认查询已生成且包含账户')
  return doc
}
async function retrieveStatement({ settings, limiter, get, range }) {
  const window = range ? dayWindow(range) : null
  const sendUrl = `${settings.baseUrl}/SendRequest?t=${encodeURIComponent(settings.token)}&q=${encodeURIComponent(settings.queryId)}&v=3`
    + (window ? `&fd=${window.from.replaceAll('-', '')}&td=${window.to.replaceAll('-', '')}` : '')
  const statementUrl = reference => `${settings.baseUrl}/GetStatement?t=${encodeURIComponent(settings.token)}&q=${encodeURIComponent(reference)}&v=3`
  let reference = null
  let lastRetryable = null
  for (let attempt = 0; attempt <= settings.maxPolls; attempt++) {
    if (attempt) await settings.sleep(settings.pollIntervalMs)
    await limiter.throttle(settings.token)
    const doc = parseFlexXml(await get(reference === null ? sendUrl : statementUrl(reference)))
    const step = reference === null ? 'SendRequest' : 'GetStatement'
    if (doc.root === 'FlexStatementResponse') {
      const control = doc.control
      if (control.status === 'success' && control.referenceCode) {
        if (reference === null) reference = control.referenceCode
        else fail(`IB Flex ${step} 返回了新的 ReferenceCode，响应结构异常，已拒绝`)
        continue
      }
      if (control.status === 'success') fail(`IB Flex ${step} 返回 Success 但缺少 ReferenceCode`)
      const code = controlFailure(control)
      lastRetryable = `错误码 ${code}${control.errorMessage ? '：' + String(control.errorMessage).trim().slice(0, 80) : ''}`
      continue
    }
    if (reference !== null) return requireStatementDocument(doc, step)
    fail(`IB Flex ${step} 在获得 ReferenceCode 之前返回了报表文档，已拒绝`)
  }
  fail(`IB Flex 报表仍在生成或暂时不可用（${lastRetryable || '多次重试未成功'}），已到轮询上限；请稍后重试`)
}
function dayWindow({ from, to }) {
  if (!isoDate(from) || !isoDate(to) || from > to) fail('IB Flex 日期范围无效，请使用 YYYY-MM-DD')
  const days = Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000) + 1
  if (days > MAX_WINDOW_DAYS) fail('IB Flex 单次请求日期覆盖不能超过 365 天')
  return { from, to, days }
}
/** 把 [from, to] 切成不超过 maxDays 天的窗。默认 WINDOW_DAYS（180），不是官方的 365 天上限。 */
export function splitWindows(from, to, maxDays = WINDOW_DAYS) {
  if (!isoDate(from) || !isoDate(to) || from > to) fail('IB Flex 历史日期范围无效，请使用 YYYY-MM-DD')
  if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > MAX_WINDOW_DAYS) fail(`IB Flex 历史窗口天数必须在 1 到 ${MAX_WINDOW_DAYS} 之间`)
  const windows = []
  let cursor = from
  while (cursor <= to) {
    const end = addDays(cursor, maxDays - 1)
    windows.push({ from: cursor, to: end > to ? to : end })
    cursor = addDays(windows[windows.length - 1].to, 1)
    if (windows.length > MAX_WINDOWS) fail('IB Flex 历史日期范围过大，请缩小范围或分多次回补')
  }
  return windows
}

// ---- accounts ----
export async function listIbFlexAccounts(source, secrets = {}, signal, deps = {}) {
  return operation(source, secrets, signal, deps, async run => {
    const doc = await run()
    const seen = new Map()
    for (const statement of doc.statements) {
      const id = accountId(statement.attrs.accountId)
      if (seen.has(id)) continue
      const information = statement.rows.AccountInformation.find(row => /^[A-Z]{3}$/.test(String(row.currency ?? '').trim()))
      seen.set(id, { id, name: id, currency: information ? String(information.currency).trim() : null, tradingType: null })
    }
    const accounts = [...seen.values()]
    if (!accounts.length) fail('IB Flex 报表没有返回任何账户；请确认 Query ID 对应的查询已生成且包含账户')
    return { accounts, warnings: [] }
  })
}

// ---- market ----
// 市场判定：把券商自己的交易所枚举映射成标准市场，与富途 FT_MARKETS、长桥 {1:'US',2:'HK',…}
// 同一做法。依据是报表行自带的 listingExchange（真实 Flex 报文：SEHK / NASDAQ / NYSE）；
// 不拿 isin 国别猜（港股常见 KY/CN 前缀），也不再写死 market='IBKR'——它会被 canonicalMarket
// 归一成 OTHER，港股代码不补五位、公开目录按 OTHER 查不到，持仓整批落「待确认」。
const LISTING_EXCHANGE_MARKETS = new Map([
  ['SEHK', 'HK'],
  ['NYSE', 'US'], ['NASDAQ', 'US'], ['ARCA', 'US'], ['AMEX', 'US'], ['BATS', 'US'], ['IEX', 'US'], ['OTC', 'US'], ['PINK', 'US'],
  ['SGX', 'SG'],
  // 沪股通 / 深股通（北向的 A 股，币种 CNH）在 IB 的交易所枚举是 SEHKNTL / SEHKSZSE。
  ['SSE', 'CN'], ['SZSE', 'CN'], ['SEHKNTL', 'CN'], ['SEHKSZSE', 'CN'],
])
const CURRENCY_MARKETS = new Map([['HKD', 'HK'], ['USD', 'US'], ['SGD', 'SG'], ['CNH', 'CN'], ['CNY', 'CN']])
/** 交易所枚举 → 标准市场（大小写不敏感）；表里没有的交易所返回 null，不猜。 */
export function marketFromListingExchange(exchange) {
  return LISTING_EXCHANGE_MARKETS.get(String(exchange ?? '').trim().toUpperCase()) ?? null
}
/** 币种 → 市场。只作 listingExchange 缺失/未识别时的兜底（同一币种可以在别的市场交易），
 *  调用方必须附 MARKET_INFERRED_FROM_CURRENCY 提示；表里没有的币种返回 null。 */
export function marketFromCurrency(code) {
  return CURRENCY_MARKETS.get(String(code ?? '').trim().toUpperCase()) ?? null
}
/** 持仓/成交行的市场判定，Flex 与 Gateway 共用：交易所能认就按交易所；认不出或缺失才按币种
 *  兜底并附一条 info 提示（数据齐全，只是市场是推断出来的）。两者都判不出返回 null，
 *  由调用方决定是整份快照失败还是跳过该行。 */
export function resolveIbMarket({ listingExchange, currency: code, symbol }) {
  const listed = marketFromListingExchange(listingExchange)
  if (listed) return { market: listed, warning: null }
  const inferred = marketFromCurrency(code)
  if (!inferred) return null
  const exchange = String(listingExchange ?? '').trim()
  return {
    market: inferred,
    warning: infoWarning('MARKET_INFERRED_FROM_CURRENCY', `MARKET_INFERRED_FROM_CURRENCY:${symbol}; listingExchange ${exchange ? `${exchange} 未识别` : '缺失'}，按币种 ${code} 判为 ${inferred}`),
  }
}

// ---- snapshot ----
function brokerAccount(config) {
  const raw = typeof config.brokerAccountId === 'string' ? config.brokerAccountId.trim() : ''
  if (!raw || !/^[A-Za-z0-9_-]{1,80}$/.test(raw)) fail('IB Flex brokerAccountId 必须明确选择一个账户')
  return raw
}
// 真实报表的 Positions 章节 levelOfDetail="SUMMARY"（按合约汇总，position/costBasisPrice/
// markPrice 都在行里）；Positions 是逐持仓明细口径。两个都按逐持仓处理，只有 SymbolSummary
// 这类聚合度更高的口径才拒绝——那种行会给错数量。
const POSITION_LODS = new Set(['summary', 'positions'])
// SUMMARY 口径下成本字段（costBasisPrice / costBasisMoney / openPrice / fifoPnlUnrealized）
// 带标签但恒为 0（实机报文核实），不是真实的零成本；当 0 采信会让成本基数变 0、盈亏等于全部市值。
const COST_UNAVAILABLE_SUMMARY_LOD = 'COST_UNAVAILABLE_SUMMARY_LOD'
/** 行内汇率：Flex 行自带的 fxRateToBase（原币种 → 报表基础币种）。非法/缺失返回 null，不猜。 */
function positiveRate(raw) {
  if (raw == null || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(String(raw).trim())) return null
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}
function fxRateOf(row) {
  return positiveRate(row?.fxRateToBase)
}
/** 报表内汇率表：把同一份报表里带明确币种与方向的汇率收成「原币种 → 报表基础币种」。
 * 现金章节（CashReportCurrency）常常不带 fxRateToBase，但报表的 FxRates / ConversionRates
 * 章节会给同一份报表的折算率——此前扫描器不收集这两类行，于是这批汇率被丢弃、现金行落成
 * null。只接受币种合法、日期与报表期末一致（缺省视为报表当期）、方向指向报表基础币种的行；
 * 不猜反向汇率、不跨报表、不引外部数据。优先 FxRate（currency→base），其次
 * ConversionRate（fromCurrency→toCurrency，仅当 toCurrency 就是基础币种），最后用同币种
 * OpenPosition 行自带的行内汇率兜底。多账户报表里只采信本次同步账户的行：带其它 accountId
 * 的汇率会与目标账户的本位币口径无关，一律不采信。 */
function reportFxMap(statement, toDate, baseCurrency, account) {
  const base = String(baseCurrency ?? '').trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(base)) return new Map()
  const map = new Map()
  const sameAccount = row => row?.accountId == null || String(row.accountId).trim() === '' || String(row.accountId).trim() === account
  const samePeriod = row => {
    const raw = row?.reportDate
    if (raw == null || String(raw).trim() === '') return true
    return flexDate(raw) === toDate
  }
  const usable = row => sameAccount(row) && samePeriod(row)
  const put = (code, rate) => {
    const ccy = String(code ?? '').trim().toUpperCase()
    // 本位币恒为 1，既不写进行的 fxRateToBase，也不收进兜底表：报表若给了 base→base 的
    // 非 1 值（如 USD→USD=2）一律忽略，避免污染净值。
    if (!/^[A-Z]{3}$/.test(ccy) || ccy === base || rate === null || map.has(ccy)) return
    map.set(ccy, rate)
  }
  for (const row of statement.rows.FxRate || []) {
    // 官方文档未证实 FxRate 的属性名，currency / fromCurrency 两种写法都接受；currency 优先。
    if (usable(row)) put(row.currency ?? row.fromCurrency, fxRateOf(row))
  }
  for (const row of statement.rows.ConversionRate || []) {
    if (!usable(row)) continue
    const to = String(row.toCurrency ?? '').trim().toUpperCase()
    if (to !== base) continue
    put(row.fromCurrency, positiveRate(row.rate))
  }
  for (const row of statement.rows.OpenPosition || []) {
    if (usable(row)) put(row.currency, fxRateOf(row))
  }
  return map
}
/** 落盘到持仓行的行内汇率字段（fxRateToBase + 计价的报表基础币种）。行里没有汇率时用同一份
 * 报表的汇率表兜底；报表基础币种拿不到时都不写：分不清折到哪个币种的汇率账本侧不采信，
 * 不落盘、回落手工表。本位币行永远不写（账本侧按 1 处理），行内给了 base→base 也一样忽略。 */
function fxFieldsOf(row, baseCurrency, rowCurrency, fallbackRate = null) {
  const base = String(baseCurrency ?? '').trim().toUpperCase()
  const cur = String(rowCurrency ?? '').trim().toUpperCase()
  if (!base || cur === base) return {}
  const fx = fxRateOf(row) ?? (typeof fallbackRate === 'number' && Number.isFinite(fallbackRate) && fallbackRate > 0 ? fallbackRate : null)
  if (fx === null) return {}
  return { fxRateToBase: fx, fxRateToBaseCurrency: base }
}
function position(row, account, warnings, baseCurrency = null, fallbackRate = null) {
  if (!plain(row)) fail('IB Flex 持仓行格式无效')
  if (row.accountId != null && String(row.accountId).trim() !== account) fail('IB Flex 持仓行账户与所选账户不一致')
  const lod = (given(row.levelOfDetail) ?? 'SUMMARY').toLowerCase()
  if (!POSITION_LODS.has(lod)) fail(`IB Flex Positions 章节的 Level of Detail 是 ${given(row.levelOfDetail) ?? '缺失'}（聚合口径）；只接受 SUMMARY 或 Positions 的逐合约明细，请在 Portal 调整该章节 LoD`)
  // 数量为负就是空头：报表怎么给就怎么记，不拦、不改符号（负 = 空头，是合法状态）。
  // 数量为 0 视为已清仓，不生成持仓行。
  const qty = numeric(row.position, '持仓数量')
  if (qty === 0) return null
  const conid = numeric(row.conid, '持仓 conid')
  // side（Long/Short）与 position 的符号是两个独立来源，符号以 position 为准：
  // IBKR 自己报的 positionValue / costBasisMoney / fifoPnlUnrealized 三项都按
  // qty×price、qty×avgCost 及其差额对得上，所以 side 只做一致性校验，绝不改符号。
  // 缺失或其它值（""、未知字符串）不告警——有些查询配置本来就不带这个属性。
  const side = (given(row.side) ?? '').toLowerCase()
  const sideSaysShort = side === 'short'
  const sideSaysLong = side === 'long'
  if ((sideSaysShort && qty > 0) || (sideSaysLong && qty < 0)) {
    warnings.push(infoWarning('SIDE_SIGN_MISMATCH',
      `SIDE_SIGN_MISMATCH: IBKR:${conid}; 报表的 side=${given(row.side)} 与持仓数量符号（${qty}）不一致，已按数量符号入账；若方向有误请核对该合约`))
  }
  if (!Number.isSafeInteger(conid) || conid < 1) fail('IB Flex 持仓 conid 必须是正整数')
  const classes = { STK: 'stock', ETF: 'etf', FUND: 'fund' }
  // 真实字段是 assetCategory（STK/ETF/FUND）；assetClass 是早期夹具写法的兼容别名。
  const category = given(row.assetCategory) ?? given(row.assetClass)
  if (!Object.hasOwn(classes, category)) fail(`IB Flex 持仓资产类别 ${category ?? '缺失'} 不受支持；只支持现金账户的股票、ETF 与基金，未返回任何快照`)
  if (row.multiplier != null && numeric(row.multiplier, '持仓 multiplier') !== 1) fail('IB Flex 持仓 multiplier 不为 1，不受支持')
  const symbol = nonempty(row.symbol) ? row.symbol.trim() : `CONID-${conid}`
  const ccy = currency(row.currency)
  // 市场按 listingExchange 判定，币种只是兜底；两边都判不出就整份失败，与富途
  // "market is unknown or unsupported" 同口径——宁可不出快照，也不把 OTHER 身份写进账本。
  const market = resolveIbMarket({ listingExchange: row.listingExchange, currency: ccy, symbol })
  if (!market) fail(`IB Flex 持仓 ${symbol} 无法判定市场（listingExchange=${text(row.listingExchange) || '缺失'}, currency=${ccy}）`)
  if (market.warning) warnings.push(market.warning)
  // SUMMARY 口径的成本恒为 0，整列都不解析（不采信、也不因畸形值报错），一律按「成本未知」处理（null）；
  // Positions 口径才按数值采信（包括真实的 0）。整份快照只提示一次：这是数据口径提示
  // （持仓与市值完整，只缺成本），用 info 而不是 degraded。
  const summaryLod = lod === 'summary'
  if (summaryLod && !warnings.some(warning => warning && warning.code === COST_UNAVAILABLE_SUMMARY_LOD)) {
    warnings.push(infoWarning(COST_UNAVAILABLE_SUMMARY_LOD, 'Flex 查询的 Open Positions 级别是 Summary，成本字段恒为 0，已按成本未知处理；在 IBKR Portal 把该章节 Level of Detail 改为 Positions 后重新同步即可补齐成本'))
  }
  const avgCost = summaryLod || row.costBasisPrice == null || row.costBasisPrice === '' ? null : numeric(row.costBasisPrice, '持仓成本价')
  const manualPrice = row.markPrice == null || row.markPrice === '' ? null : numeric(row.markPrice, '持仓市价')
  if (manualPrice === null) warnings.push(infoWarning('PRICE_UNAVAILABLE', `PRICE_UNAVAILABLE: IBKR:${conid}; Flex 报表未提供该合约市价`))
  // symbol 保持券商原样（港股 678 不在这里补零）：补五位是目录层 normalizeSymbol 的职责。
  return {
    symbol, name: [row.description, row.symbol, symbol].find(nonempty)?.trim() || symbol,
    market: market.market, assetClass: classes[category], currency: ccy,
    qty, avgCost, manualPrice, externalId: `IBKR:${conid}`, ...fxFieldsOf(row, baseCurrency, ccy, fallbackRate),
  }
}
/** 现金章节的折算汇总行（currency="BASE_SUMMARY" / levelOfDetail="BaseCurrency"）不是真币种：
 * 跳过不记账、不告警、不算错。 */
function isBaseSummaryRow(row) {
  const code = String(row.currency ?? '').trim().toUpperCase()
  const lod = String(row.levelOfDetail ?? '').trim().toLowerCase()
  return BASE_SUMMARY_CURRENCIES.has(code) || lod === BASE_SUMMARY_LOD
}
/** 现金汇总行 → 现金持仓行（qty 即期末余额，可为负）。
 * 保证金账户的负现金是融资负债，按真实负数入账：现金合计就是净值（含融资负债），
 * 总资产相应下降是预期口径。数量允许负号对所有类别都成立（snapshot-schema.mjs 的
 * quantity() 与 store.mjs holding.upsert 同一口径），股票空头行同理。 */
function cashRow(row, account, baseCurrency = null, fallbackRate = null) {
  if (!plain(row)) fail('IB Flex 现金汇总行格式无效')
  const code = currency(String(row.currency ?? '').trim())
  // 多账户查询下汇总行必须带账户号且一致，避免把别的账户现金记进本账户。
  if (row.accountId != null && String(row.accountId).trim() !== account) fail('IB Flex 现金汇总行账户与所选账户不一致')
  const ending = numeric(row.endingCash, '期末现金 endingCash')
  // ending 可能是 -0：数值上等于 0，但 Object.is(-0, 0) 为 false，会让按值比对的对账逻辑别扭
  // ——归一化成 +0（schema 层的 quantity() 是第二道闸，两处都归一化）。
  const balance = ending === 0 ? 0 : ending
  return { symbol: `CASH:${code}`, name: `${code} cash`, market: 'CASH', assetClass: 'cash', currency: code, qty: balance, avgCost: 1, manualPrice: 1, externalId: `cash:${code}`, ...fxFieldsOf(row, baseCurrency, code, fallbackRate) }
}
export async function fetchIbFlexSnapshot(source, secrets = {}, signal, deps = {}) {
  return operation(source, secrets, signal, deps, async (run, settings) => {
    const account = brokerAccount(settings.config)
    const doc = await run()
    const matches = doc.statements.filter(statement => statement.attrs.accountId === account)
    if (matches.length !== 1) fail(matches.length ? 'IB Flex 报表中出现重复账户报表，已拒绝' : 'IB Flex 报表不包含所选账户；请确认 Portal 查询的账户范围与 brokerAccountId 一致')
    const statement = matches[0]
    // 真实报文的 fromDate/toDate 是压缩格式 20260712；flexDate 归一化成 ISO 后
    // quoteDate 才符合 snapshot-schema 的日期校验。
    const toDate = flexDate(statement.attrs.toDate)
    if (!toDate) fail('IB Flex 报表缺少有效的期末日期（toDate）')
    const holdings = [], warnings = [], ids = new Set(), keys = new Set()
    // 报表基础货币先定出来：行内 fxRateToBase 是「原币种 → 这个基础币种」，落盘字段必须带上它，
    // 否则账本侧分不清该汇率折到哪个币种（见 fxFieldsOf / store.resolveFxRate）。
    // 基础货币优先 AccountInformation 的 reporting currency，其次来源配置里显式填的币种。
    const information = statement.rows.AccountInformation.find(row => /^[A-Z]{3}$/.test(String(row.currency ?? '').trim()))
    const configured = typeof settings.config?.currency === 'string' && /^[A-Z]{3}$/.test(settings.config.currency.trim().toUpperCase()) ? settings.config.currency.trim().toUpperCase() : null
    const baseCurrency = information ? String(information.currency).trim().toUpperCase() : configured
    // 同一份报表里的折算率表（FxRates / ConversionRates / 同币种持仓行）。现金行常常不带
    // fxRateToBase，靠这张表补齐；没有对应币种就留空，仍由账本侧按缺汇率排除，不硬编码。
    const reportFx = reportFxMap(statement, toDate, baseCurrency, account)
    // 标准 sourceTotals 的基础货币口径：持仓总市值按行内 fxRateToBase 折到基础货币，
    // 现金用 BASE_SUMMARY 折算行（券商已算好的总现金，含各币种正负额折算）。任一
    // 必要折算缺失就只写 marginDebtByCurrency（逐币种原额），不写标量总额、不猜汇率。
    let grossInBase = 0, grossComputable = true
    for (const row of statement.rows.OpenPosition) {
      const code = String(row.currency ?? '').trim().toUpperCase()
      const holding = position(row, account, warnings, baseCurrency, reportFx.get(code) ?? null)
      if (!holding) continue
      const key = JSON.stringify([holding.market, holding.symbol, holding.currency])
      if (ids.has(holding.externalId) || keys.has(key)) fail('IB Flex 持仓存在重复合约或代码歧义；未返回任何快照')
      ids.add(holding.externalId); keys.add(key); holdings.push(holding)
      const fx = holding.fxRateToBase ?? (holding.currency === baseCurrency ? 1 : null), price = holding.manualPrice ?? holding.avgCost
      if (fx === null || price == null) grossComputable = false
      else grossInBase += holding.qty * price * fx
    }
    const negativeCash = []
    let baseSummaryCash = null, cashInBase = 0, cashFxComplete = true
    // 两种现金标签都收：真实报表只有 CashReportCurrency。真的两种同时出现时以真实标签为准，
    // 不要把同一批币种算两遍、更不要因为「重复币种行」整轮失败。
    const cashRows = CASH_ROW_TAGS.map(tag => statement.rows[tag]).find(rows => rows.length) ?? []
    for (const row of cashRows) {
      if (isBaseSummaryRow(row)) {
        // 折算汇总行不入账，但它的 endingCash 是基础货币口径的总现金（含负币种折算），
        // 正是 netLiquidation 派生需要的现金项。读不到就退逐币种 fxRateToBase 折算。
        const raw = row?.endingCash
        if (raw != null && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(String(raw).trim()) && Number.isFinite(Number(raw))) baseSummaryCash = Number(raw)
        continue // 折算汇总行不是真币种，跳过
      }
      const holdingCurrency = String(row.currency ?? '').trim().toUpperCase()
      const holding = cashRow(row, account, baseCurrency, reportFx.get(holdingCurrency) ?? null)
      const key = JSON.stringify([holding.market, holding.symbol, holding.currency])
      if (ids.has(holding.externalId) || keys.has(key)) fail('IB Flex 现金存在重复币种行；未返回任何快照')
      ids.add(holding.externalId); keys.add(key); holdings.push(holding)
      if (holding.qty < 0) negativeCash.push(holding.currency)
      const fx = holding.fxRateToBase ?? (holding.currency === baseCurrency ? 1 : null)
      if (fx === null) cashFxComplete = false
      else cashInBase += holding.qty * fx
    }
    // 负现金是保证金/融资负债，按真实负数入账（现金合计即净值），逐币种点名是哪几个。
    // 数据是完整的（负数也是真实读到的），所以是 info 而不是 degraded；文案不要命中
    // isAuthFailure 的认证措辞（不写凭据/授权类字眼）。
    if (negativeCash.length) warnings.push(marginCashWarning(negativeCash))
    if (!holdings.length) fail('IB Flex 报表没有返回任何持仓或现金；请确认查询包含 Positions 与 Cash Report 章节、报告已生成且账户内有资产')
    const baseCash = baseSummaryCash ?? (cashFxComplete ? cashInBase : null)
    const standardTotals = marginTotals(holdings, {
      grossValue: grossComputable && baseCurrency && baseCash !== null ? grossInBase : null,
      netLiquidation: grossComputable && baseCurrency && baseCash !== null ? grossInBase + baseCash : null,
      currency: baseCurrency,
    })
    // Flex 是日终数据：quoteDate 用报告期末日，并用 info 级警告明示非实时。
    warnings.push({ code: 'FLEX_EOD_DATA', severity: 'info', message: `Flex 报表为日终数据（截至 ${toDate}），非实时` })
    return {
      holdings,
      // 现金段保持 full：每个币种行的期末余额都读到了（负数也是真实读到的，按负债入账），
      // 不是「读不到」。sync.mjs 的 prunable() 只在 full 段删除已消失持仓；改标 partial
      // 会把已消失的正余额旧行留在账本里，与「不填零」同一取向冲突。
      // （brokers-sdk 在读不到现金时标 partial 不删旧行，那是「未知」，与这里「已知」不同。）
      coverage: { stock: 'full', fund: 'full', cash: 'full' },
      warnings,
      queriedAt: new Date(deps.now?.() ?? Date.now()).toISOString(),
      uploadedAt: null,
      quoteDate: toDate,
      ...(Object.keys(standardTotals).length ? { sourceTotals: standardTotals } : {}),
    }
  })
}

// ---- history ----
function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}
function optionalNumber(row, field) {
  return row[field] == null || row[field] === '' ? null : numeric(row[field], field)
}
function rowCurrency(row) {
  return currency(String(row.currency ?? '').trim())
}
function tradeFee(row) {
  const parts = ['ibCommission', 'fees', 'taxes'].map(field => optionalNumber(row, field)).filter(value => value !== null)
  return parts.length ? parts.reduce((sum, value) => sum + Math.abs(value), 0) : null
}
// 真实报表的逐笔成交 LoD 是 EXECUTION（单数、大写）；Executions 是文档/夹具写法。
const EXECUTION_LODS = new Set(['execution', 'executions'])
function mapTrade(row, warnings, skipped) {
  const lod = String(row.levelOfDetail ?? 'EXECUTION').trim().toLowerCase()
  if (!EXECUTION_LODS.has(lod)) { skipped.orders++; return null }
  if (/\bCa\b/.test(String(row.code ?? ''))) { skipped.cancelled++; return null }
  const side = String(row.buySell ?? row.tradeType ?? '').trim().toLowerCase()
  const kind = side === 'buy' || side === 'b' ? 'buy' : side === 'sell' || side === 's' ? 'sell' : null
  const date = flexDate(row.tradeDate)
  const symbol = text(row.symbol)
  const tradeId = text(row.tradeID) || text(row.transactionID) || '无编号'
  let qty = null, price = null
  try {
    if (kind) {
      qty = optionalNumber(row, 'quantity')
      if (qty != null) qty = Math.abs(qty)
      price = optionalNumber(row, 'tradePrice')
    }
    if (!kind || !date || !symbol || qty == null || qty <= 0 || price == null || !/^[A-Z]{3}$/.test(String(row.currency ?? '').trim())) {
      warnings.push(`FLEX_TRADE_SKIPPED: 成交行缺少方向/日期/代码/数量/价格/币种，已跳过（${tradeId}）`)
      return null
    }
    const ccy = rowCurrency(row)
    // 成交行与持仓同一口径：listingExchange 优先、币种兜底。判不出市场的行按既有
    // FLEX_TRADE_SKIPPED 路径跳过并点名原因——流水逐行归档，一行判不出不该拖垮整段回补。
    const market = resolveIbMarket({ listingExchange: row.listingExchange, currency: ccy, symbol })
    if (!market) {
      warnings.push(`FLEX_TRADE_SKIPPED: 成交行 ${symbol} 无法判定市场（listingExchange=${text(row.listingExchange) || '缺失'}, currency=${ccy}），已跳过（${tradeId}）`)
      return null
    }
    if (market.warning) warnings.push(market.warning)
    const proceeds = optionalNumber(row, 'proceeds')
    return {
      date, time: flexTime(row.tradeTime), kind, originalType: text(row.tradeType) || side || null,
      symbol, name: text(row.description), market: market.market, currency: ccy,
      qty, price, grossAmount: qty * price, cashAmount: proceeds, fee: tradeFee(row),
      externalId: text(row.tradeID) || text(row.transactionID) || null,
      note: text(row.notes) ? `Flex notes: ${text(row.notes)}` : null,
    }
  } catch (error) {
    warnings.push(`FLEX_TRADE_SKIPPED: ${(error?.message || '成交行数据无效').slice(0, 80)}`)
    return null
  }
}
function cashKind(type) {
  if (/deposit|入金/i.test(type)) return 'deposit'
  if (/withdraw|出金/i.test(type)) return 'withdrawal'
  if (/dividend|in lieu/i.test(type)) return 'dividend'
  if (/interest/i.test(type)) return 'interest'
  if (/fee|commission/i.test(type)) return 'fee'
  if (/tax|wht|withholding/i.test(type)) return 'tax'
  return 'other'
}
function mapCashTransaction(row, warnings) {
  const type = text(row.type)
  const kind = cashKind(type || '')
  if (kind === 'other') warnings.push(`FLEX_CASH_UNKNOWN_TYPE: 未知 Flex 资金业务类型保留为 other：${type || '缺失'}`)
  let amount = null
  try { amount = optionalNumber(row, 'amount') } catch { amount = null }
  const { date, time } = flexDateTime(row.dateTime)
  if (!date || amount == null || !/^[A-Z]{3}$/.test(String(row.currency ?? '').trim())) {
    warnings.push(`FLEX_CASH_SKIPPED: 资金流水行缺少日期/金额/币种，已跳过（${type || '无类型'}）`)
    return null
  }
  const symbol = text(row.symbol)
  return {
    date, time, kind, originalType: type, symbol, name: text(row.description), market: symbol ? 'IBKR' : null,
    currency: rowCurrency(row), qty: null, price: null, grossAmount: null, cashAmount: amount, fee: null,
    externalId: text(row.transactionID) || null,
    note: text(row.description) ? `${type || 'Cash Transaction'}: ${text(row.description)}` : type,
  }
}
function mapCorporateAction(row, warnings) {
  const type = text(row.type)
  const known = type && /split|dividend|merger|acquisition|spin|right|reorganiz|redemption|change of|warrant/i.test(type)
  if (type && !known) warnings.push(`FLEX_CORP_UNKNOWN_TYPE: 未知 Flex 公司行动类型保留为 other：${type}`)
  const { date, time } = flexDateTime(row.dateTime)
  const symbol = text(row.symbol)
  // 归一化契约要求每条流水带币种：缺币种/币种无效的公司行动行整行跳过并告警，
  // 不生成会在导入时被判冲突的半截记录。
  let currencyCode = null
  try { currencyCode = rowCurrency(row) } catch { currencyCode = null }
  let qty = null
  if (known && !/change of/i.test(type || '')) {
    try { const amount = optionalNumber(row, 'amount'); qty = amount != null && amount > 0 ? amount : null } catch { qty = null }
  }
  if (!date || !currencyCode) {
    warnings.push(`FLEX_CORP_SKIPPED: 公司行动行缺少日期或币种，已跳过（${type || '无类型'}）`)
    return null
  }
  return {
    date, time, kind: 'other', originalType: type || 'Corporate Action', symbol, name: text(row.description), market: symbol ? 'IBKR' : null,
    currency: currencyCode,
    qty, price: null, grossAmount: null, cashAmount: null, fee: null,
    externalId: text(row.transactionID) || null,
    note: text(row.description) ? `${type || 'Corporate Action'}: ${text(row.description)}` : '公司行动（仅留档：不影响现金与持仓，现金部分以 Cash Transactions 为准）',
  }
}
function rowKey(row) {
  return row.externalId || JSON.stringify([row.date, row.time, row.kind, row.symbol, row.currency, row.qty, row.price, row.cashAmount])
}
/** 历史读取的总超时随请求预算增长，见 flex-history-windows.mjs 的 historyTimeoutMs。 */
export { historyTimeoutMs }
export async function fetchIbFlexHistory(source, secrets, range, signal, deps = {}) {
  const from = isoDate(range?.from), to = isoDate(range?.to)
  if (!from || !to || from > to) fail('IB Flex 历史日期范围无效，请使用 YYYY-MM-DD')
  const maxWindows = deps.maxWindows ?? DEFAULT_MAX_WINDOWS
  if (!Number.isInteger(maxWindows) || maxWindows < 1 || maxWindows > MAX_WINDOWS) fail('IB Flex maxWindows 必须在 1 到 64 之间')
  // 总超时按计划要发的请求数增长；调用方显式给了 timeoutMs 就用它的。
  const planned = Math.min(maxWindows, Math.ceil(daySpan(from, to) / WINDOW_DAYS))
  return operation(source, secrets, signal, { ...deps, timeoutMs: deps.timeoutMs ?? historyTimeoutMs(planned, DEFAULT_TIMEOUT) }, async (run, settings) => {
    const account = brokerAccount(settings.config)
    const warnings = [], rows = []
    const seen = new Set()
    const skipped = { orders: 0, cancelled: 0 }
    let corporateNote = false
    const statementOf = doc => doc.statements.find(item => item.attrs.accountId === account)
    // 按日期顺序分窗读取：1003 → 结束日退一天重试（封顶 3 天）；超过 8MiB → 对半切开；
    // 每次请求（含退让重试、切出来的半窗）都计入 maxWindows 预算。
    const read = await readDateRange({ from, to }, run, {
      windowDays: WINDOW_DAYS, minSplitDays: MIN_SPLIT_DAYS, maxStepBackDays: MAX_STEP_BACK_DAYS, maxRequests: maxWindows,
      isOversized: error => error instanceof IbFlexOversizedError,
      isUnavailable: error => error instanceof IbFlexUnavailableError,
      periodEnd: doc => flexDate(statementOf(doc)?.attrs.toDate) || null,
      onSplit: (from_, to_, middle) => warnings.push(`FLEX_WINDOW_SPLIT: ${from_} 至 ${to_} 的报表超过 8MiB，已对半分开读取（${from_} 至 ${middle}、${addDays(middle, 1)} 至 ${to_}）`),
      onStepBack: (requested, end) => warnings.push(`FLEX_END_DATE_STEPPED_BACK: ${requested} 的报表尚不可用（错误码 ${UNAVAILABLE_CODE}），这一窗的结束日已退至 ${end}；让出的日期由后续窗口或下次回补补上`),
    })
    // 把一份报表里的行并进结果。水位只认连续读完的段：中途出错时，之前读完的段照常保留。
    let readTo = null
    for (const part of read.parts) {
      const statement = statementOf(part.doc)
      if (!statement) { read.failure = new IbFlexError(`IB Flex 报表不包含所选账户（窗口 ${part.from} 至 ${part.requestedTo}）；请确认 Portal 查询的账户范围与 brokerAccountId 一致`); break }
      if (part.to < part.requestedTo) warnings.push(`FLEX_PERIOD_END_EARLIER: 请求 ${part.from} 至 ${part.requestedTo}，报表期末是 ${part.to}；按报表期末记为实际读到的结束日`)
      for (const row of statement.rows.Trade) {
        const mapped = mapTrade(row, warnings, skipped)
        if (mapped && !seen.has(rowKey(mapped))) { seen.add(rowKey(mapped)); rows.push(mapped) }
      }
      for (const row of statement.rows.CashTransaction) {
        const mapped = mapCashTransaction(row, warnings)
        if (mapped && !seen.has(rowKey(mapped))) { seen.add(rowKey(mapped)); rows.push(mapped) }
      }
      for (const row of statement.rows.CorporateAction) {
        const mapped = mapCorporateAction(row, warnings)
        if (mapped) {
          corporateNote = true
          if (!seen.has(rowKey(mapped))) { seen.add(rowKey(mapped)); rows.push(mapped) }
        }
      }
      readTo = part.to
    }
    if (skipped.orders) warnings.push(`FLEX_TRADE_LOD_SKIPPED: Trades 章节含 ${skipped.orders} 行非逐笔成交数据（Orders/Closed Lots 订单与批次汇总），已跳过；请在 Portal 将 Trades 的 Level of Detail 设为 Executions（逐笔成交，报表里显示为 EXECUTION）`)
    if (skipped.cancelled) warnings.push(`FLEX_TRADE_CANCELLED_SKIPPED: 已跳过 ${skipped.cancelled} 行标记为撤销（Ca）的成交`)
    if (corporateNote) warnings.push('FLEX_CORP_ARCHIVE_ONLY: 公司行动行仅留档，不改动现金与持仓；现金部分以 Cash Transactions 为准')
    rows.sort((a, b) => a.date.localeCompare(b.date) || String(a.time || '').localeCompare(String(b.time || '')))
    if (rows.length > 25000) fail('IB Flex 历史流水超过 25000 条，请按日期拆分回补')
    // 一窗都没读到：整次失败，保留原始错误（1003 的原始码与文案、超限、超时……都原样往上传）。
    // 预算在发出任何请求前就用尽同理——「读到了 0 天」不能当成成功，否则水位会越过整个区间。
    if (readTo === null) {
      if (read.failure) throw read.failure
      fail(`请求预算（${maxWindows} 窗）已用尽：${from} 至 ${to} 未读取`)
    }
    const unreadFrom = addDays(readTo, 1)
    const head = `已读取 IBKR Flex ${from} 至 ${readTo} 的成交（Executions）、资金流水与公司行动`
    const trailer = 'Flex 为日终报表，当日业务须等报表生成，可用官方对账单补充。'
    let note
    if (read.failure) note = `${head}；${unreadFrom} 至 ${to} 未读取：${read.failure.message}。${trailer}`
    else if (readTo === to) note = `${head}；${trailer}`
    else if (read.tailGap === 'unavailable') note = `${head}；结束日期 ${to} 的报表尚不可用（错误码 ${UNAVAILABLE_CODE}），已自动退至 ${readTo}，${unreadFrom} 至 ${to} 未读取，下次回补会补上。${trailer}`
    else if (read.tailGap === 'period') note = `${head}；报表期末是 ${readTo}，早于请求的结束日期 ${to}，${unreadFrom} 至 ${to} 未读取，下次回补会补上。${trailer}`
    else note = `请求预算（${maxWindows} 窗）已用尽：已覆盖 ${from} 至 ${readTo}，${unreadFrom} 至 ${to} 未读取；自动回补下一轮从这里接着读，手动回补请缩小日期范围或分多次回补。`
    return {
      rows,
      errors: [],
      warnings,
      coverage: {
        complete: false,
        note,
        // 连续读到的最后一天（ISO）：history.mjs 的水位只认它，没报的连接器才沿用请求的结束日。
        readTo,
        // 没读到请求终点的原因（中途某段失败）：已读部分照常返回，调用方据此按失败退避。
        failure: read.failure ? { message: read.failure.message } : null,
        observedFrom: rows.length ? rows[0].date : null,
        observedTo: rows.length ? rows[rows.length - 1].date : null,
      },
    }
  })
}
