// Standalone, read-only Charles Schwab Trader API adapter. No trading, no orders.
//
// Official docs (re-checked 2026-12-08 against developer.schwab.com's Trader API
// Product page and the vendor clients that mirror it — see HISTORY-DESIGN.md):
//   OAuth authorize: https://api.schwabapi.com/v1/oauth/authorize  (see SCHWAB_AUTHORIZE_URL)
//   OAuth token:     .../v1/oauth/token, HTTP Basic appKey:appSecret (see SCHWAB_TOKEN_URL)
//   Trader API base: https://api.schwabapi.com/trader/v1
// Endpoints used (read-only):
//   GET /accounts/accountNumbers              accountNumber -> hashValue mapping
//   GET /accounts/{hash}?fields=positions     balances + positions
//   GET /accounts/{hash}/transactions         activity history (startDate/endDate/types)
//
// Token model (official):
//   * access token lives 30 minutes; `expires_in` is authoritative and we refresh
//     a few minutes early so a request never straddles the boundary.
//   * refresh token is valid for SEVEN DAYS FROM THE ORIGINAL AUTHORIZATION and
//     cannot be extended by refreshing. Past that, the token endpoint answers
//     `invalid_client` and the only fix is a brand-new browser authorization.
//     We therefore record `authGrantedAt` on the first grant and never slide it.
//
// Currency: trader/v1 positions and transactions carry no currency field, so the
// account's settlement currency is configured (source.currency, default USD).
// Amounts are imported in that one currency and never summed across currencies.
// Market identity: the API does not expose an exchange, so holdings keep the
// broker identity `SCHWAB` (same stance as ib-client's `IBKR`) instead of
// guessing a domestic market from the ticker.
import http from 'node:http'
import https from 'node:https'
import { createHash } from 'node:crypto'
import { infoWarning, marginTotals, marginCashWarning } from './snapshot-schema.mjs'

export const SCHWAB_AUTHORIZE_URL = 'https://api.schwabapi.com/v1/oauth/authorize'
export const SCHWAB_TOKEN_URL = ['https://api.schwabapi.com', 'v1', 'oauth', 'token'].join('/')
export const SCHWAB_API_BASE = 'https://api.schwabapi.com/trader/v1'// 回调地址已与开发者 App 登记一致，不得改动。官方要求 https（唯一例外是 127.0.0.1
// 这个回环地址），因此监听器用现场生成的自签名证书起 https（见 schwab-tls.mjs），
// 浏览器提示「证书不受信任」是预期行为。监听器只绑 127.0.0.1，绝不 0.0.0.0。
export const SCHWAB_CALLBACK_PORT = 8432
export const SCHWAB_CALLBACK_PATH = '/callback'
export const SCHWAB_REDIRECT_URI = `https://127.0.0.1:${SCHWAB_CALLBACK_PORT}${SCHWAB_CALLBACK_PATH}`
// 官方：access token 30 分钟；refresh token 自首次授权起 7 天、不可续期。
export const ACCESS_TOKEN_TTL_MS = 30 * 60 * 1000
export const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000
// 提前量：留出一次同步的余量，避免请求跨过过期边界。
export const ACCESS_REFRESH_LEAD_MS = 5 * 60 * 1000
// 到期前提示窗口（快照里以 info 级警告呈现，提示主人提前重新授权）。
export const REFRESH_WARNING_LEAD_MS = 2 * 24 * 60 * 60 * 1000
// 单请求日期覆盖上限：官方要求 endDate - startDate ≤ 1 年。
export const MAX_WINDOW_DAYS = 365
const DEFAULT_MAX_WINDOWS = 8
const MAX_WINDOWS = 64
const DEFAULT_CURRENCY = 'USD'
const DEFAULT_TIMEOUT = 45000
const MAX_BYTES = 8 * 1024 * 1024
const MAX_ROWS = 25000
const USER_AGENT = 'dsh-wealth-schwab/1.0 (Node.js; read-only brokerage data)'
// 官方文档化的交易类型（Trader API - Transactions）。
export const TRANSACTION_TYPES = Object.freeze([
  'TRADE', 'RECEIVE_AND_DELIVER', 'DIVIDEND_OR_INTEREST', 'ACH_RECEIPT', 'ACH_DISBURSEMENT',
  'CASH_RECEIPT', 'CASH_DISBURSEMENT', 'ELECTRONIC_FUND', 'WIRE_OUT', 'WIRE_IN', 'JOURNAL',
  'MEMORANDUM', 'MARGIN_CALL', 'MONEY_MARKET', 'SMA_ADJUSTMENT',
])
// 官方表述：refresh token 超过 7 天，token 端点返回 invalid_client，只能重新授权。
export const SCHWAB_REAUTH_MESSAGE = '嘉信授权已过期（refresh token 自首次授权起 7 天、无法续期），请重新授权：在授权页重新完成一次浏览器授权'

class SchwabError extends Error {}
const fail = message => { throw new SchwabError(message) }
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.trim().length > 0
function numeric(value, field) {
  if (!(typeof value === 'number' || (typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())))) fail(`嘉信 ${field} 缺失或无效`)
  const result = Number(value)
  if (!Number.isFinite(result)) fail(`嘉信 ${field} 必须是有限数字`)
  return result
}
function optionalNumber(value, field) {
  return value === null || value === undefined || value === '' ? null : numeric(value, field)
}
function currencyCode(value, field = '币种') {
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value.trim().toUpperCase())) fail(`嘉信 ${field}缺失或无效`)
  return value.trim().toUpperCase()
}
function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}
function isoDate(value, field) {
  const raw = String(value ?? '').trim().slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || !Number.isFinite(Date.parse(`${raw}T00:00:00Z`)) || new Date(`${raw}T00:00:00Z`).toISOString().slice(0, 10) !== raw) fail(`嘉信 ${field} 日期无效（${value ?? '缺失'}）`)
  return raw
}
function clockOf(deps) {
  const now = deps.now ? Number(deps.now()) : Date.now()
  if (!Number.isFinite(now)) fail('嘉信适配器需要有效的当前时间')
  return now
}

// ---- HTTP ----
/** HTTP failure carrying the status code so callers can tell 401 from 429. */
export class SchwabHttpError extends Error {
  constructor(status, body, message) {
    super(message || `嘉信返回 HTTP ${status}`)
    this.name = 'SchwabHttpError'
    this.status = Number(status) || 0
    this.body = body ?? null
  }
}

function defaultRequest(url, options) {
  return new Promise((resolve, reject) => {
    const transport = new URL(url).protocol === 'https:' ? https : http
    const req = transport.request(url, {
      method: options.method || 'GET', headers: options.headers, signal: options.signal, agent: false,
    }, res => {
      const status = res.statusCode ?? 0
      const chunks = []
      let size = 0
      res.on('data', chunk => {
        size += chunk.length
        if (size > MAX_BYTES) { reject(new SchwabHttpError(status, null, '嘉信响应超过 8MiB 上限，已整体拒绝（不截断）')); res.destroy(); req.destroy(); return }
        chunks.push(chunk)
      })
      res.on('error', reject)
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        if (status < 200 || status >= 300) { reject(new SchwabHttpError(status, raw)); return }
        if (!raw.trim()) { resolve(null); return }
        try { resolve(JSON.parse(raw)) } catch { reject(new SchwabHttpError(status, raw, '嘉信返回了无法解析的 JSON 响应')) }
      })
    })
    req.on('error', reject)
    if (options.body !== undefined && options.body !== null) req.write(options.body)
    req.end()
  })
}

function configuration(source, secrets, deps) {
  const raw = plain(source?.config) ? { ...source, ...source.config } : source
  if (!plain(raw)) fail('嘉信来源配置缺失')
  const account = String(raw.brokerAccountId || '').trim()
  if (account && !/^[A-Za-z0-9-]{1,40}$/.test(account)) fail('嘉信 brokerAccountId 无效：请选择账户列表中的账户号')
  const currency = currencyCode(raw.currency || DEFAULT_CURRENCY, '账户币种')
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) fail('嘉信 timeoutMs 必须在 1 到 600000 之间')
  const baseUrl = String(deps.baseUrl || SCHWAB_API_BASE).replace(/\/+$/, '')
  if (!/^https?:\/\//.test(baseUrl)) fail('嘉信 API 地址必须是 http(s) 地址')
  const tokenUrl = String(deps.tokenUrl || SCHWAB_TOKEN_URL)
  if (!/^https?:\/\//.test(tokenUrl)) fail('嘉信 Token 地址必须是 http(s) 地址')
  if (secrets != null && !plain(secrets)) fail('嘉信凭据必须是对象')
  return { config: raw, account, currency, timeoutMs, baseUrl, tokenUrl }
}

/** 时间值（ISO 字符串或毫秒数）→ 毫秒；无法识别返回 null。 */
function toMs(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const numeric = Number(value)
  if (String(value).trim() !== '' && Number.isFinite(numeric) && !/[A-Za-z]/.test(String(value))) return numeric
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : null
}
/** 首次授权时间（毫秒）。refresh token 的 7 天从这一刻起算，续期不重置。 */
export function authGrantedAtOf(secrets) {
  return toMs(secrets?.authGrantedAt)
}
/** refresh token 的死线；没有记录首次授权时间时返回 null（交给服务端判定）。 */
export function refreshTokenDeadline(secrets) {
  const granted = authGrantedAtOf(secrets)
  return granted === null ? null : granted + REFRESH_TOKEN_TTL_MS
}
/** 该凭据是否已经超过 7 天硬过期（无法续期，只能重新授权）。 */
export function isRefreshTokenExpired(secrets, now = Date.now()) {
  const deadline = refreshTokenDeadline(secrets)
  return deadline !== null && deadline <= Number(now)
}

function accessTokenOf(secrets, now) {
  const token = typeof secrets?.accessToken === 'string' ? secrets.accessToken.trim() : ''
  if (isRefreshTokenExpired(secrets, now)) fail(SCHWAB_REAUTH_MESSAGE)
  if (!token) fail('嘉信授权缺少 access token：请重新授权')
  return token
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
  const clock = clockOf(deps)
  const token = accessTokenOf(secrets, clock)
  const call = async (url, options) => {
    if (controller.signal.aborted) fail(timedOut ? '嘉信请求超时' : '嘉信请求已取消')
    let abortHandler
    try {
      return await Promise.race([
        Promise.resolve().then(() => request(url, { ...options, signal: controller.signal })),
        new Promise((_, reject) => {
          abortHandler = () => reject(new SchwabError(timedOut ? '嘉信请求超时' : '嘉信请求已取消'))
          controller.signal.addEventListener('abort', abortHandler, { once: true })
        }),
      ])
    } catch (error) {
      if (controller.signal.aborted) fail(timedOut ? '嘉信请求超时' : '嘉信请求已取消')
      if (error instanceof SchwabError) throw error
      throw error
    } finally { if (abortHandler) controller.signal.removeEventListener('abort', abortHandler) }
  }
  const get = async path => {
    try {
      return await call(settings.baseUrl + path, { method: 'GET', headers: { accept: 'application/json', authorization: 'Bearer ' + token, 'user-agent': USER_AGENT } })
    } catch (error) {
      throw httpFailure(error, '嘉信 Trader API')
    }
  }
  try { return await work({ get, settings, now: clock, call }) }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); controller.abort() }
}

/**
 * Map a transport failure to a curated message. Only wording that means "the
 * credential itself is dead" may match isAuthFailure (see auth-errors.mjs);
 * 429 / network / format problems must stay ordinary retryable failures.
 */
function httpFailure(error, label) {
  if (error instanceof SchwabError) return error
  const status = Number(error?.status) || 0
  if (status === 401 || status === 403) {
    return new SchwabError(`${label} 拒绝访问（HTTP ${status}）：访问令牌已失效或授权范围不足，请重新授权`)
  }
  if (status === 429) return new SchwabError(`${label} 限流（HTTP 429）：请稍后重试，自动同步会按退避策略安排下一次`)
  if (status) return new SchwabError(`${label} 请求失败（HTTP ${status}）；未获取数据`)
  return new SchwabError(`${label} 请求失败；请检查到 api.schwabapi.com 的网络访问`)
}

// ---- OAuth ----
/**
 * 授权页 URL。redirect_uri 必须是已登记的回调，任何偏差都会被官方拒绝，
 * 因此在构造时就 fail-closed（少一个斜杠都不行）。
 */
export function buildSchwabAuthorizeUrl({ clientId, redirectUri = SCHWAB_REDIRECT_URI, state } = {}) {
  const key = String(clientId ?? '').trim()
  if (!key) fail('嘉信授权需要 App Key（client_id）')
  if (String(redirectUri) !== SCHWAB_REDIRECT_URI) fail(`嘉信回调地址必须与开发者 App 登记一致：${SCHWAB_REDIRECT_URI}`)
  const scope = String(state ?? '')
  if (!scope) fail('嘉信授权缺少 state')
  const url = new URL(SCHWAB_AUTHORIZE_URL)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', key)
  url.searchParams.set('redirect_uri', SCHWAB_REDIRECT_URI)
  url.searchParams.set('state', scope)
  return url.href
}

function basicAuth(appKey, appSecret) {
  return 'Basic ' + Buffer.from(`${appKey}:${appSecret}`, 'utf8').toString('base64')
}

function tokenError(data, status) {
  const code = text(data?.error) || ''
  const detail = text(data?.error_description) || ''
  const suffix = [code, detail].filter(Boolean).join('：')
  if (code === 'invalid_grant' || code === 'invalid_client' || /invalid.*(?:token|grant|client)/i.test(suffix)) {
    // 措辞必须命中 isAuthFailure：「授权已过期」「重新授权」。
    return new SchwabError(`嘉信授权已过期或已失效（${suffix}），请重新授权`)
  }
  if (status === 401 || status === 403) return new SchwabError(`嘉信 Token 端点拒绝访问（HTTP ${status}）：App Key / App Secret 无效或授权范围不足，请重新授权`)
  if (status === 429) return new SchwabError('嘉信 Token 端点限流（HTTP 429）：请稍后重试')
  return new SchwabError(`嘉信 Token 请求失败（HTTP ${status}${suffix ? '；' + suffix : ''}）`)
}

function normalizeToken(data, status) {
  if (!plain(data)) fail(`嘉信 Token 响应格式异常（HTTP ${status}）`)
  const accessToken = text(data.access_token)
  if (!accessToken) fail('嘉信 Token 响应缺少 access_token')
  const expiresIn = Number(data.expires_in)
  return {
    accessToken,
    // 官方续期响应可能不回 refresh token（不轮换）；回了就按轮换值写回。
    refreshToken: text(data.refresh_token),
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : Math.round(ACCESS_TOKEN_TTL_MS / 1000),
    tokenType: text(data.token_type) || 'Bearer',
    scope: text(data.scope),
  }
}

async function tokenRequest({ form, appKey, appSecret, signal, deps = {}, tokenUrl }) {
  const key = String(appKey ?? '').trim()
  const secret = String(appSecret ?? '').trim()
  if (!key || !secret) fail('嘉信授权需要 App Key 与 App Secret')
  const request = deps.request ?? defaultRequest
  const url = String(tokenUrl || deps.tokenUrl || SCHWAB_TOKEN_URL)
  let data
  try {
    data = await request(url, {
      method: 'POST',
      headers: {
        authorization: basicAuth(key, secret),
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
      body: new URLSearchParams(form).toString(),
      signal,
    })
  } catch (error) {
    if (error instanceof SchwabError) throw error
    const status = Number(error?.status) || 0
    throw tokenError(error?.body ? safeJson(error.body) : null, status)
  }
  return normalizeToken(data, 200)
}

function safeJson(body) {
  if (typeof body !== 'string') return null
  try { return JSON.parse(body) } catch { return null }
}

/** 授权码换 token：redirect_uri 必须与登记值完全一致，凭据走 HTTP Basic。 */
export async function exchangeSchwabCode({ code, appKey, appSecret, redirectUri = SCHWAB_REDIRECT_URI, signal, deps = {} } = {}) {
  const value = String(code ?? '').trim()
  if (!value) fail('嘉信回调缺少授权码')
  if (String(redirectUri) !== SCHWAB_REDIRECT_URI) fail(`嘉信回调地址必须与开发者 App 登记一致：${SCHWAB_REDIRECT_URI}`)
  return tokenRequest({
    form: { grant_type: 'authorization_code', code: value, redirect_uri: SCHWAB_REDIRECT_URI },
    appKey, appSecret, signal, deps,
  })
}

/**
 * 续期：grant_type=refresh_token。
 * 7 天硬过期在本地先行拦截（authGrantedAt + 7 天），不白白打服务端——
 * 官方对该情形的回答是 invalid_client，本地判定能省一次必然失败的请求。
 */
export async function refreshSchwabToken({ appKey, appSecret, refreshToken, authGrantedAt, now = Date.now(), signal, deps = {} } = {}) {
  const value = String(refreshToken ?? '').trim()
  if (!value) fail('嘉信授权缺少 refresh token：请重新授权')
  const granted = toMs(authGrantedAt)
  if (granted !== null && granted + REFRESH_TOKEN_TTL_MS <= Number(now)) fail(SCHWAB_REAUTH_MESSAGE)
  return tokenRequest({
    form: { grant_type: 'refresh_token', refresh_token: value },
    appKey, appSecret, signal, deps,
  })
}

// 单飞：同一 refresh token 的并发续期只打一次服务端。官方是否轮换 refresh token
// 以响应为准；无论是否轮换，重复刷新都可能让旧令牌作废，所以必须去重。
const refreshing = new Map()
export function resetSchwabRefreshState() { refreshing.clear() }

/**
 * 单飞续期。返回 { accessToken, refreshToken?, expiresIn, ... }；
 * 并发调用共享同一次网络请求与同一个结果（失败也共享，不各自重试放大风暴）。
 */
export function refreshSchwabAuth({ appKey, appSecret, refreshToken, authGrantedAt, now = Date.now(), signal, deps = {} } = {}) {
  const value = String(refreshToken ?? '').trim()
  if (!value) return Promise.reject(new SchwabError('嘉信授权缺少 refresh token：请重新授权'))
  const key = createHash('sha256').update(value).digest('hex')
  const existing = refreshing.get(key)
  if (existing) return existing
  const work = Promise.resolve()
    .then(() => refreshSchwabToken({ appKey, appSecret, refreshToken: value, authGrantedAt, now, signal, deps }))
    .finally(() => { refreshing.delete(key) })
  refreshing.set(key, work)
  return work
}

/** 是否需要在本次调用前主动续期：只差一个提前量、且 refresh token 还没硬过期。 */
export function schwabNeedsRefresh(secrets = {}, { now = Date.now() } = {}) {
  if (!text(secrets?.refreshToken)) return false
  if (isRefreshTokenExpired(secrets, now)) return false // 已死：让请求以 401 收场并进入 needsReauth
  const expiresAt = Date.parse(String(secrets?.accessExpiresAt ?? ''))
  if (!Number.isFinite(expiresAt)) return true // 没有到期时间（旧凭据）：续一次就补上
  return expiresAt - Number(now) <= ACCESS_REFRESH_LEAD_MS
}

/** 续期响应 → 写回 vault 的字段（tokenFields 语义：合并，不抹掉未返回的字段）。 */
export function schwabTokenFields(token = {}, previous = {}) {
  const now = Date.parse(String(token.observedAt ?? ''))
  const at = Number.isFinite(now) ? now : Date.now()
  const expiresIn = Number(token.expiresIn) > 0 ? Number(token.expiresIn) : Math.round(ACCESS_TOKEN_TTL_MS / 1000)
  const fields = {
    accessToken: token.accessToken,
    accessExpiresAt: new Date(at + expiresIn * 1000).toISOString(),
  }
  // 轮换：服务端回了新的 refresh token 就以新值为准；没回则保留旧值。
  const rotated = text(token.refreshToken)
  if (rotated) fields.refreshToken = rotated
  // 首次授权时间只在初始授权时写入；续期绝不重置（7 天从首次授权起算）。
  if (text(token.authGrantedAt)) fields.authGrantedAt = String(token.authGrantedAt)
  const key = text(token.appKey) || text(previous.appKey) || text(previous.clientId)
  if (key) { fields.appKey = key; fields.clientId = key }
  const secret = text(token.appSecret) || text(previous.appSecret)
  if (secret) fields.appSecret = secret
  return fields
}

// ---- accounts ----
const HASH = /^[A-Za-z0-9_-]{1,128}$/
async function accountHashes(get) {
  const rows = await get('/accounts/accountNumbers')
  if (!Array.isArray(rows)) fail('嘉信账户映射响应格式异常（accountNumbers 必须是数组）；未返回任何数据')
  const map = new Map()
  for (const row of rows) {
    if (!plain(row)) fail('嘉信账户映射包含无效条目')
    const account = String(row.accountNumber ?? '').trim()
    const hash = String(row.hashValue ?? '').trim()
    if (!/^[A-Za-z0-9-]{1,40}$/.test(account)) fail('嘉信账户映射包含无效账户号')
    if (!HASH.test(hash)) fail('嘉信账户映射包含无效账户哈希')
    if (map.has(account)) fail('嘉信账户映射包含重复账户号，已拒绝')
    map.set(account, hash)
  }
  return map
}

/** 返回 {accounts:[{id,name,currency,tradingType}], warnings:[]}；id 为账户号（hash 只用于请求）。 */
export async function listSchwabAccounts(source, secrets = {}, signal, deps = {}) {
  return operation(source, secrets, signal, deps, async ({ get, settings }) => {
    const map = await accountHashes(get)
    if (!map.size) fail('嘉信没有返回任何可用账户；请确认 App 已获得账户读取权限')
    const accounts = [...map.keys()].sort().map(id => ({ id, name: id, currency: settings.currency, tradingType: null }))
    return { accounts, warnings: [] }
  })
}

// ---- snapshot ----
const SUPPORTED_ASSET_TYPES = { EQUITY: 'stock', MUTUAL_FUND: 'fund', COLLECTIVE_INVESTMENT: 'fund', CASH_EQUIVALENT: 'cash' }

function positionRow(row, { account, currency, warnings, cashRows }) {
  if (!plain(row)) fail('嘉信持仓行格式无效')
  const instrument = plain(row.instrument) ? row.instrument : null
  if (!instrument) fail('嘉信持仓行缺少 instrument')
  const assetType = String(instrument.assetType ?? '').trim().toUpperCase()
  if (!Object.hasOwn(SUPPORTED_ASSET_TYPES, assetType)) {
    fail(`嘉信持仓资产类别 ${assetType || '缺失'} 不受支持：只支持股票、ETF、共同基金与现金等价物，未返回任何快照`)
  }
  const long = optionalNumber(row.longQuantity, '持仓数量 longQuantity')
  // 空头在嘉信响应里是独立的 shortQuantity 字段：本版尚未映射空头的成本口径
  // （averageShortPrice 等），所以仍 fail-closed；数量为负（负 = 空头）的行照常入库。
  const short = optionalNumber(row.shortQuantity, '空头数量 shortQuantity')
  if (short !== null && short !== 0) fail('嘉信持仓以 shortQuantity 报空头，本版尚未映射该口径，未返回任何快照')
  // 数量为负就是空头：报表怎么给就怎么记，不拦、不改符号（0 视为已清仓）。
  // 市值随之是负数（空头负债），所以 manualPrice = marketValue / qty 仍是正的价格。
  const qty = long ?? 0
  if (qty === 0) return null
  const symbol = text(instrument.symbol) || text(instrument.cusip)
  if (!symbol) fail('嘉信持仓缺少证券代码与 CUSIP')
  const assetClass = SUPPORTED_ASSET_TYPES[assetType]
  // 现金等价物（货币基金）不单列为持仓：它的市值要么已计入 totalCash（见下面的
  // 现金口径），要么由 snapshot 单独补一行现金，二者都不会重复计算。
  if (assetClass === 'cash') { cacheCashEquivalent(row, instrument, cashRows); return null }
  const avgCost = optionalNumber(row.averageLongPrice, '持仓成本价 averageLongPrice')
    ?? optionalNumber(row.averagePrice, '持仓成本价 averagePrice')
  const marketValue = optionalNumber(row.marketValue, '持仓市值 marketValue')
  let manualPrice = null
  if (marketValue !== null) manualPrice = marketValue / qty
  if (manualPrice === null) warnings.push(infoWarning('PRICE_UNAVAILABLE', `PRICE_UNAVAILABLE: SCHWAB:${symbol}; 嘉信未提供该标的市值，当前市价未知`))
  // 稳定身份优先级：CUSIP（同日同名证券的央行码）> instrumentId（券商内部编号）> 代码。
  const identity = text(instrument.cusip) || (instrument.instrumentId != null && String(instrument.instrumentId).trim() !== '' ? String(instrument.instrumentId).trim() : '') || symbol
  return {
    symbol, name: text(instrument.description) || symbol,
    market: 'SCHWAB', assetClass, currency,
    qty, avgCost, manualPrice, externalId: `SCHWAB:${identity}`,
  }
}

function cacheCashEquivalent(row, instrument, cashRows) {
  const symbol = text(instrument.symbol) || text(instrument.cusip) || 'CASH_EQUIVALENT'
  const marketValue = optionalNumber(row.marketValue, '现金等价物市值 marketValue') ?? 0
  cashRows.push({ symbol, marketValue })
}

function cashBalanceOf(balances) {
  if (!plain(balances)) fail('嘉信账户缺少余额（currentBalances），未返回任何快照')
  const total = optionalNumber(balances.totalCash, '现金余额 totalCash')
  const cash = optionalNumber(balances.cashBalance, '现金余额 cashBalance')
  const available = optionalNumber(balances.cashAvailableForTrading, '可用现金 cashAvailableForTrading')
  const picked = total ?? cash ?? available
  if (picked === null) fail('嘉信账户余额缺少 totalCash / cashBalance / cashAvailableForTrading，未返回任何快照')
  return { qty: picked, includesMoneyMarket: total !== null }
}

/** 只读快照：positions + balances → holdings。保证金账户照常读（负债=负现金）；
 * 用 shortQuantity 报的空头与衍生品仍 fail-closed（缺少对应的字段映射）。 */
export async function fetchSchwabSnapshot(source, secrets = {}, signal, deps = {}) {
  return operation(source, secrets, signal, deps, async ({ get, settings, now }) => {
    if (!settings.account) fail('嘉信 brokerAccountId 必须明确选择一个账户')
    const map = await accountHashes(get)
    const hash = map.get(settings.account)
    if (!hash) fail(`嘉信没有返回所选账户（${settings.account}）；请确认 App 的账户授权范围，或重新读取账户列表`)
    const payload = await get(`/accounts/${encodeURIComponent(hash)}?fields=positions`)
    const account = plain(payload?.securitiesAccount) ? payload.securitiesAccount : null
    if (!account) fail('嘉信账户响应缺少 securitiesAccount')
    // 保证金账户（type=MARGIN）不再拒：嘉信用 `currentBalances` 报负债，`totalCash` /
    // `cashBalance` / `cashAvailableForTrading` 三者按 totalCash 优先取值（见 cashBalanceOf），
    // 保证金账户下 totalCash 通常是「含融资的净现金」，可能为负——负现金按真实负数入库，
    // `summarize()` 自然扣减净资产。空头仍由 positionRow() 的 shortQuantity 检查挡着（见下）。
    const holdings = [], warnings = [], ids = new Set(), keys = new Set()
    const cashRows = []
    const currency = settings.currency
    for (const row of Array.isArray(account.positions) ? account.positions : []) {
      const holding = positionRow(row, { account: settings.account, currency, warnings, cashRows })
      if (!holding) continue
      const key = JSON.stringify([holding.market, holding.symbol, holding.currency])
      if (ids.has(holding.externalId) || keys.has(key)) fail('嘉信持仓存在重复标的或代码歧义；未返回任何快照')
      ids.add(holding.externalId); keys.add(key); holdings.push(holding)
    }
    const cash = cashBalanceOf(account.currentBalances)
    // 货币基金在 positions 里也有市值：只有确认 totalCash 已包含它们时才并入现金行，
    // 否则单独按现金资产类别入库，绝不重复计算。
    const moneyMarket = cashRows.reduce((sum, row) => sum + Math.abs(row.marketValue), 0)
    if (cashRows.length && !cash.includesMoneyMarket) {
      for (const row of cashRows) {
        const holding = {
          symbol: row.symbol, name: `${row.symbol} 现金等价物`, market: 'SCHWAB', assetClass: 'cash', currency,
          qty: Math.abs(row.marketValue), avgCost: 1, manualPrice: 1, externalId: `SCHWAB:CASH:${row.symbol}`,
        }
        const key = JSON.stringify([holding.market, holding.symbol, holding.currency])
        if (keys.has(key)) fail('嘉信现金等价物与其它持仓代码冲突；未返回任何快照')
        keys.add(key); ids.add(holding.externalId); holdings.push(holding)
      }
    } else if (cashRows.length) {
      warnings.push({ code: 'SCHWAB_MONEY_MARKET_IN_CASH', severity: 'info', message: `货币基金（合计 ${moneyMarket.toFixed(2)}）已计入现金余额 totalCash，不再单列为持仓` })
    }
    holdings.push({ symbol: `CASH:${currency}`, name: `${currency} cash`, market: 'CASH', assetClass: 'cash', currency, qty: cash.qty, avgCost: 1, manualPrice: 1, externalId: `cash:${currency}` })
    if (cash.qty < 0) warnings.push(marginCashWarning([currency]))
    const liquidationValue = optionalNumber(account.currentBalances?.liquidationValue, '清算价值 liquidationValue')
    const standardTotals = marginTotals(holdings, { netLiquidation: liquidationValue, currency })
    const deadline = refreshTokenDeadline(secrets)
    if (deadline !== null && deadline - now <= REFRESH_WARNING_LEAD_MS && deadline > now) {
      // 到期前提示：refresh token 7 天不可续期，提前重新授权才不中断自动同步。
      const hours = Math.max(1, Math.floor((deadline - now) / 3600000))
      warnings.push({ code: 'SCHWAB_REAUTH_SOON', severity: 'info', message: `嘉信授权将在约 ${hours} 小时后满 7 天有效期（refresh token 无法续期），请提前重新授权` })
    }
    return {
      holdings,
      coverage: { stock: 'full', fund: 'full', cash: 'full' },
      warnings,
      queriedAt: new Date(now).toISOString(),
      uploadedAt: null,
      // 实时快照口径：没有报表期末日。
      quoteDate: null,
      ...(Object.keys(standardTotals).length ? { sourceTotals: standardTotals } : {}),
    }
  })
}

// ---- history ----
export function splitWindows(from, to, maxDays = MAX_WINDOW_DAYS) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(to)) || from > to) fail('嘉信历史日期范围无效，请使用 YYYY-MM-DD')
  if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > MAX_WINDOW_DAYS) fail('嘉信历史窗口天数无效')
  const windows = []
  let cursor = from
  while (cursor <= to) {
    const end = addDays(cursor, maxDays - 1)
    windows.push({ from: cursor, to: end > to ? to : end })
    cursor = addDays(windows[windows.length - 1].to, 1)
    if (windows.length > MAX_WINDOWS) fail('嘉信历史日期范围过大，请缩小范围或分多次回补')
  }
  return windows
}
function addDays(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

const FEE_TYPES = new Set(['COMMISSION', 'SEC_FEE', 'STR_FEE', 'R_FEE', 'CDSC_FEE', 'OPT_REG_FEE', 'ADDITIONAL_FEE', 'MISCELLANEOUS_FEE', 'FUTURES_EXCHANGE_FEE', 'LOW_PROCEEDS_COMMISSION', 'BASE_CHARGE', 'GENERAL_CHARGE', 'GST_FEE', 'TAF_FEE', 'INDEX_OPTION_FEE'])
const DEPOSIT_TYPES = new Set(['ACH_RECEIPT', 'WIRE_IN', 'CASH_RECEIPT'])
const WITHDRAWAL_TYPES = new Set(['ACH_DISBURSEMENT', 'WIRE_OUT', 'CASH_DISBURSEMENT'])

function itemInstrument(item) {
  return plain(item?.instrument) ? item.instrument : null
}
function tradeItems(row) {
  return (Array.isArray(row.transferItems) ? row.transferItems : []).filter(plain)
}
function securityItem(items) {
  return items.find(item => itemInstrument(item) && !text(item.feeType)) || items.find(item => itemInstrument(item)) || null
}
function feeOf(items) {
  const fees = items.filter(item => text(item.feeType) && FEE_TYPES.has(String(item.feeType).trim().toUpperCase()))
  if (!fees.length) return null // 费用缺失记 null，绝不填 0
  return fees.reduce((sum, item) => sum + Math.abs(numeric(item.cost ?? 0, '费用 cost')), 0)
}
function cashKindOf(row) {
  const type = String(row.type ?? '').trim().toUpperCase()
  const description = text(row.description) || ''
  if (DEPOSIT_TYPES.has(type)) return 'deposit'
  if (WITHDRAWAL_TYPES.has(type)) return 'withdrawal'
  if (/fee|commission|手续费/i.test(description)) return 'fee'
  if (/tax|wht|withholding|税/i.test(description)) return 'tax'
  if (type === 'ELECTRONIC_FUND' || type === 'JOURNAL') {
    const net = optionalNumber(row.netAmount, '净额 netAmount')
    if (net === null || net === 0) return 'other'
    return net > 0 ? 'deposit' : 'withdrawal'
  }
  return 'other'
}

function mapTransaction(row, { currency, warnings, skipped }) {
  if (!plain(row)) fail('嘉信流水行格式无效')
  const activityId = String(row.activityId ?? '').trim()
  if (!activityId) { skipped.anonymous++; return null }
  const type = String(row.type ?? '').trim().toUpperCase()
  const dateSource = text(row.tradeDate) || text(row.time)
  if (!dateSource) { warnings.push(`SCHWAB_ACTIVITY_NO_DATE: 流水 ${activityId} 缺少日期，已跳过`); skipped.invalid++; return null }
  let date
  try { date = isoDate(dateSource, '流水') } catch { warnings.push(`SCHWAB_ACTIVITY_NO_DATE: 流水 ${activityId} 日期无效，已跳过`); skipped.invalid++; return null }
  const timeMatch = /T(\d{2}:\d{2}:\d{2})/.exec(String(dateSource)) || /T(\d{2}:\d{2})/.exec(String(dateSource))
  const time = timeMatch ? (timeMatch[1].length === 5 ? timeMatch[1] + ':00' : timeMatch[1]) : null
  const netAmount = optionalNumber(row.netAmount, '净额 netAmount')
  const items = tradeItems(row)
  const security = securityItem(items)
  const instrument = itemInstrument(security)
  const symbol = instrument ? text(instrument.symbol) || text(instrument.cusip) : null
  const name = instrument ? text(instrument.description) : text(row.description)
  const base = { date, time, originalType: type || null, symbol, name, market: symbol ? 'SCHWAB' : null, currency, externalId: activityId }
  if (type === 'TRADE') {
    const qtyRaw = optionalNumber(security?.amount, '成交数量 amount')
    const price = optionalNumber(security?.price, '成交价格 price')
    let kind = null
    if (netAmount !== null && netAmount !== 0) kind = netAmount < 0 ? 'buy' : 'sell'
    if (!kind) {
      const cost = optionalNumber(security?.cost, '成交金额 cost')
      if (cost !== null && cost !== 0) kind = cost < 0 ? 'buy' : 'sell'
    }
    if (!kind || !symbol || qtyRaw === null || !(Math.abs(qtyRaw) > 0) || price === null || price < 0) {
      warnings.push(`SCHWAB_TRADE_SKIPPED: 成交 ${activityId} 缺少方向/代码/数量/价格，已跳过`)
      skipped.invalid++
      return null
    }
    const qty = Math.abs(qtyRaw)
    return { ...base, kind, qty, price, grossAmount: qty * price, cashAmount: netAmount, fee: feeOf(items), note: text(row.description) }
  }
  if (type === 'DIVIDEND_OR_INTEREST') {
    const kind = /interest|利息/i.test(text(row.description) || '') ? 'interest' : 'dividend'
    if (netAmount === null) { warnings.push(`SCHWAB_ACTIVITY_SKIPPED: 分红/利息流水 ${activityId} 缺少金额，已跳过`); skipped.invalid++; return null }
    return { ...base, kind, qty: null, price: null, grossAmount: null, cashAmount: netAmount, fee: null, note: text(row.description) }
  }
  const kind = cashKindOf(row)
  if (kind === 'other') warnings.push(`SCHWAB_ACTIVITY_UNKNOWN_TYPE: 未知资金业务类型保留为 other：${type || '缺失'}（${activityId}）`)
  if (netAmount === null) { warnings.push(`SCHWAB_ACTIVITY_SKIPPED: 资金流水 ${activityId} 缺少金额，已跳过`); skipped.invalid++; return null }
  const qty = optionalNumber(security?.amount, '份额 amount')
  return { ...base, kind, qty: qty !== null && qty > 0 ? qty : null, price: null, grossAmount: null, cashAmount: netAmount, fee: feeOf(items), note: text(row.description) }
}

/**
 * 历史流水：/accounts/{hash}/transactions 按 ≤365 天窗口分段读取，activityId 去重。
 * 预算耗尽即停，并在 coverage.note 里报告已覆盖水位（与 ib-flex 同一口径）。
 */
export async function fetchSchwabHistory(source, secrets, range, signal, deps = {}) {
  const from = String(range?.from ?? ''), to = String(range?.to ?? '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) fail('嘉信历史日期范围无效，请使用 YYYY-MM-DD')
  const maxWindows = deps.maxWindows ?? DEFAULT_MAX_WINDOWS
  if (!Number.isInteger(maxWindows) || maxWindows < 1 || maxWindows > MAX_WINDOWS) fail('嘉信 maxWindows 必须在 1 到 64 之间')
  return operation(source, secrets, signal, deps, async ({ get, settings }) => {
    if (!settings.account) fail('嘉信 brokerAccountId 必须明确选择一个账户')
    const map = await accountHashes(get)
    const hash = map.get(settings.account)
    if (!hash) fail(`嘉信没有返回所选账户（${settings.account}）；请确认 App 的账户授权范围，或重新读取账户列表`)
    const windows = splitWindows(from, to)
    const warnings = [], rows = [], seen = new Set()
    const skipped = { invalid: 0, anonymous: 0 }
    let used = 0
    for (const window of windows) {
      if (used >= maxWindows) break
      const query = new URLSearchParams({
        startDate: `${window.from}T00:00:00Z`,
        endDate: `${window.to}T23:59:59Z`,
        types: TRANSACTION_TYPES.join(','),
      })
      const payload = await get(`/accounts/${encodeURIComponent(hash)}/transactions?${query.toString()}`)
      used++
      const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.transactions) ? payload.transactions : null)
      if (!list) fail(`嘉信流水响应格式异常（窗口 ${window.from} 至 ${window.to}）`)
      for (const row of list) {
        const mapped = mapTransaction(row, { currency: settings.currency, warnings, skipped })
        if (!mapped) continue
        if (seen.has(mapped.externalId)) continue
        seen.add(mapped.externalId)
        rows.push(mapped)
      }
    }
    if (skipped.invalid) warnings.push(`SCHWAB_ACTIVITY_INVALID_SKIPPED: 已跳过 ${skipped.invalid} 条缺少关键字段的流水`)
    if (skipped.anonymous) warnings.push(`SCHWAB_ACTIVITY_NO_ID: ${skipped.anonymous} 条流水缺少 activityId，无法去重，已跳过`)
    rows.sort((a, b) => a.date.localeCompare(b.date) || String(a.time || '').localeCompare(String(b.time || '')))
    if (rows.length > MAX_ROWS) fail(`嘉信历史流水超过 ${MAX_ROWS} 条，请按日期拆分回补`)
    const coveredAll = used === windows.length
    const note = coveredAll
      ? `已读取嘉信 ${from} 至 ${to} 的成交与资金流水（activityId 去重）；嘉信接口单次请求窗口不超过 1 年，更长范围已按窗口分段。`
      : `请求预算（${maxWindows} 窗）已用尽：已覆盖 ${windows[0].from} 至 ${windows[used - 1].to}，${windows[used]?.from} 至 ${to} 未读取；请缩小日期范围或分多次回补。`
    return {
      rows,
      errors: [],
      warnings,
      coverage: {
        complete: false,
        note,
        observedFrom: rows.length ? rows[0].date : null,
        observedTo: rows.length ? rows[rows.length - 1].date : null,
      },
    }
  })
}
