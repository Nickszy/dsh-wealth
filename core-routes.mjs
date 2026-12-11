/**
 * dsh-wealth — core routes.
 *
 * The `/portfolio/api/*` route table lives here so the plugin host (index.js) and
 * the standalone service (service.mjs) run the exact same code instead of two
 * copies. Nothing in this module touches the harness directly: it receives a
 * `ctx` (only used for the AI model in /api/chat and for trusted-host checking)
 * and returns `{ handler, sync, history, dispose }`.
 *
 * `handler(req, res)` expects `req.url` to start with `/portfolio` (same as the
 * harness mount) and strips that prefix the way the plugin always has, so the
 * service can serve the identical URI space.
 */
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { load as loadDir, save as saveDir, applyOp, summarize, OpError, DATA_DIR } from './store.mjs'
import { refreshQuotes } from './quotes.mjs'
import { forecast } from './forecast.mjs'
import { billSummary } from './bills.mjs'
import { parseBillCsv, billPreview } from './bills-import.mjs'
import { buildDigest } from './digest.mjs'
import { computePerformance } from './performance.mjs'
import { inferredTransfers } from './timeline.mjs'
import { previewImport } from './importer.mjs'
import { modelInfo, chatTurn, applyChatOps } from './chat.mjs'
import { createSyncService, sourceStore } from './sync.mjs'
import { createReadRefresher } from './refresh-on-read.mjs'
import { searchCatalog } from './catalog.mjs'
import { startTigerDeviceAuth, pollTigerDeviceToken } from './tiger-mcp.mjs'
import { createTigerLogin } from './tiger-login.mjs'
import { createQiemanLogin } from './qieman-login.mjs'
import { generateFosunClientKey, fosunClientKeyFromPrivate, fosunTicketCreate, checkFosunApiKey, verifyFosunCredentials } from './fosun-client.mjs'
import { checkThsToken, THS_ADMIN_URL } from './ths-data.mjs'
import { refreshWestockToken } from './westock-mcp.mjs'
import { createWestockLogin } from './westock-login.mjs'
import qrcode from 'qrcode-generator'
import { createCredentialStore, validateCredentials } from './credentials.mjs'
import { createThsMcpLogin } from './ths-mcp-login.mjs'
import { createFutuLogin } from './futu-login.mjs'
import { createSchwabLogin } from './schwab-login.mjs'
import { createHistoryService } from './history.mjs'
import { analyze, scopeLedger } from './analytics.mjs'
import { activeGrantsForGrantee, isActive, setGrantInclude } from './grants.mjs'
import { appendAudit } from './audit.mjs'
import { readMcpRequests } from './mcp-request-log.mjs'

const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '0.0.0' }
})()

function readBody(req, limit = 5_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0, settled = false
    const chunks = []
    const fail = (error) => { if (settled) return; settled = true; reject(error) }
    req.on('data', (c) => {
      if (settled) return
      size += c.length
      if (size > limit) { fail(new Error('请求体过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => { if (settled) return; settled = true; resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', fail)
    // 客户端中途断开时 'end' 不会到达：不 settle 会让路由永远挂着（句柄泄漏）。
    req.on('aborted', () => fail(new Error('请求已中断')))
    req.on('close', () => { if (!req.complete) fail(new Error('请求已中断')) })
  })
}

/**
 * 读并解析 JSON 请求体。空体按 {} 处理（这些端点本来就不需要字段）；
 * 读失败或 JSON 非法一律抛 OpError('bad-json')，由路由层的 catch 统一回 400。
 *
 * 早先的写法 `JSON.parse(await readBody(req).catch(() => '{}') || '{}')` 把
 * 「请求体读取失败」（超限、连接中断）静默当成空对象，于是坏请求照样把登录流程
 * 起起来：超限的 body 会开出真实的 OAuth 窗口，用户看到的是「授权中」而不知道
 * 自己的请求其实被截断了。这类错误必须显式失败。
 */
async function readJsonBody(req, limit = 5_000_000) {
  let text
  try { text = await readBody(req, limit) } catch (error) {
    throw new OpError('bad-json', '请求体读取失败：' + String(error?.message || error))
  }
  if (!text.trim()) return {}
  let parsed
  try { parsed = JSON.parse(text) } catch (error) {
    throw new OpError('bad-json', '请求体不是合法 JSON：' + String(error?.message || error))
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OpError('bad-json', '请求体必须是 JSON 对象')
  }
  return parsed
}

function send(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store' })
  res.end(body)
}

function isLoopback(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
}

export function trusted(req, ctx) {
  const raw = req.headers.host
  if (!raw) return false
  let hostUrl
  try { hostUrl = new URL('http://' + raw) } catch { return false }
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin) {
    try { if (new URL(origin).host !== hostUrl.host) return false } catch { return false }
  }
  if (isLoopback(hostUrl.hostname)) return true
  const trustedHosts = ctx.webStartup?.trustedHosts
  if (Array.isArray(trustedHosts)) {
    return trustedHosts.some((entry) => {
      try { const u = new URL(/^https?:\/\//.test(entry) ? entry : 'https://' + entry); return u.hostname === hostUrl.hostname } catch { return false }
    })
  }
  return false
}

export function createPortfolioRouter({ ctx = {}, config = {} } = {}) {
  const disposers = []
  const defineEffect = (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) }

  // 多用户：一个 router 实例绑定「一个用户的数据目录」。默认（插件/CLI/测试）用
  // DATA_DIR；多用户服务为每个用户各建一个 router，账本、来源、凭据、缓存都落在
  // 该用户目录内，互不可见。单租户逻辑本体不变，只是把「目录」变成参数。
  const dataDir = config.dataDir || DATA_DIR
  // 账户归属：config.ownerId 存在时（多用户），读出的每个账户都标注 ownerId，新建的
  // 账户也盖上同一个 ownerId，写回时再剥离（ownerId 由目录隐含，不进账本文件）。
  // 这是给事项 46（授权）留的定位信息，不影响单租户（ownerId 缺省不做任何标注）。
  const ownerId = config.ownerId
  const load = () => {
    const db = loadDir(dataDir)
    if (ownerId && Array.isArray(db.accounts)) db.accounts = db.accounts.map((a) => ({ ...a, ownerId }))
    return db
  }
  const save = (db) => {
    if (ownerId && Array.isArray(db.accounts)) {
      const stripped = { ...db, accounts: db.accounts.map((a) => { const { ownerId: _o, ...rest } = a; return rest }) }
      const saved = saveDir(stripped, dataDir)
      // 让调用方手上的对象也拿到新的 updatedAt / snapshots（写后即返的响应保持一致）。
      if (saved?.updatedAt) db.updatedAt = saved.updatedAt
      return db
    }
    return saveDir(db, dataDir)
  }

  // —— 跨用户授权读视图（事项 46）——
  // 只有在多用户服务里才生效：config.grantsDir 与 config.userDataDirOf 由 service.mjs 注入。
  // 单租户 / 插件 / CLI / 测试都不传，行为与今天完全一致（无 shared，不审计）。
  // 绝不把 owner 的 sources/credentials 带进 shared：只 load 账本、只裁剪账户与区间。
  const grantsDir = config.grantsDir || null
  const userDataDirOf = typeof config.userDataDirOf === 'function' ? config.userDataDirOf : null
  // owner 的账本读取器（不经 router，避免构造/启动 owner 的同步器）：直接 loadDir。
  // ownerId 标注仅用于定位，随账户 copy 带出；落盘时会被 save() 剥离。
  const loadOwnerDb = (oid) => {
    const db = loadDir(userDataDirOf(oid))
    if (Array.isArray(db.accounts)) db.accounts = db.accounts.map((a) => ({ ...a, ownerId: oid }))
    return db
  }
  // 时间窗过滤：flow/history 的时间落在 [from,to] 才给；空 from/to 表示该侧不限。
  const inWindow = (dateStr, from, to) => {
    if (!dateStr) return true // 无日期的元数据行照给（保守：不因缺日期而隐藏）
    const d = String(dateStr).slice(0, 10)
    if (from && d < from) return false
    if (to && d > to) return false
    return true
  }
  // 剪出某授权下可见的账本片段：只含该 accountId 的账户/持仓/流水/成交，flow 按时间窗过滤，
  // 当前持仓快照照给（标注 asOf/只读窗口）。返回 { account, holdings, flows, asOf } 或 null。
  const scopedSlice = (ownerDb, accountId, grant) => {
    const account = (ownerDb.accounts || []).find((a) => a.id === accountId)
    if (!account) return null
    const holdings = (ownerDb.holdings || []).filter((h) => h.accountId === accountId)
    const instruments = (ownerDb.instruments || []).filter((i) => holdings.some((h) => h.instrumentId === i.id))
    const trades = (ownerDb.trades || []).filter((t) => t.accountId === accountId && inWindow(t.date, grant.from, grant.to))
    const history = (ownerDb.historyEvents || []).filter((e) => e.accountId === accountId && inWindow(e.date, grant.from, grant.to))
    return {
      account,
      holdings,
      instruments,
      trades,
      history,
      flows: [...history, ...trades],
      asOf: ownerDb.updatedAt || null,
    }
  }
  // 把每条 active 授权换算成 shared 项（同一 accountId 多条授权取并集去重：更宽的时间窗/可写
  // 权限合并，取最新一条的 grantId 做标注）。逐条审计「读」——调用方在返回后写审计。
  const buildShared = (granteeId, now = Date.now()) => {
    if (!grantsDir || !userDataDirOf || !granteeId) return []
    const grants = activeGrantsForGrantee(grantsDir, granteeId, now)
    const shared = []
    for (const grant of grants) {
      let ownerDb
      try { ownerDb = loadOwnerDb(grant.ownerId) } catch { continue } // owner 账本读不到：跳过，不崩
      for (const accountId of [grant.accountId]) {
        const slice = scopedSlice(ownerDb, accountId, grant)
        if (!slice) continue // 账户已被删除：跳过
        shared.push({
          grantId: grant.id,
          ownerId: grant.ownerId,
          accountId,
          readOnly: grant.readOnly !== false,
          from: grant.from || null,
          to: grant.to || null,
          expiresAt: grant.expiresAt || null,
          includeInAggregate: grant.includeInAggregate === true ? true : grant.includeInAggregate === false ? false : null,
          asOf: slice.asOf,
          account: slice.account,
          holdings: slice.holdings,
          instruments: slice.instruments,
          flows: slice.flows,
          history: slice.history,
          trades: slice.trades,
        })
      }
    }
    return shared
  }
  // 逐条记审计（同一请求多账户各一条），主流程不等它——放在响应发出之后调用即可。
  const auditSharedRead = (actorId, shared, via = 'http', ip = null) => {
    if (!grantsDir || !Array.isArray(shared) || !shared.length) return
    for (const s of shared) {
      appendAudit(grantsDir, { actorId, ownerId: s.ownerId, accountId: s.accountId, action: 'read', via, grantId: s.grantId, ip })
    }
  }
  // shared 账户的「汇总视图项」：把持仓按 B 的估值口径（fx/baseCurrency）算 valueBase，供界面
  // 展示与「并入合并」选择。默认不并入 B 的合并总额（includeInAggregate===true 才并入）。
  const summarizeSharedItem = (s, baseSummary) => {
    const fx = { ...(baseSummary?.fx || {}), [baseSummary?.baseCurrency || 'CNY']: 1 }
    const base = baseSummary?.baseCurrency || 'CNY'
    const insById = new Map((s.instruments || []).map((i) => [i.id, i]))
    let valueBase = 0
    const holdings = (s.holdings || []).map((h) => {
      const ins = insById.get(h.instrumentId) || {}
      const cur = h.currency || ins.currency || base
      const rate = typeof fx[cur] === 'number' ? fx[cur] : (cur === base ? 1 : null)
      // 估值链与 store 一致：手填价 > 行情价 > 券商快照价 > 平均成本。
      const price = h.manualPrice != null ? h.manualPrice : h.quotePrice != null ? h.quotePrice : h.sourcePrice != null ? h.sourcePrice : h.avgCost != null ? h.avgCost : null
      const value = rate != null && price != null && Number.isFinite(h.qty) ? Number((h.qty * price * rate).toFixed(2)) : null
      if (value != null) valueBase += value
      return { ...h, valueBase: value, currency: cur, symbol: ins.symbol, name: ins.name }
    })
    return {
      grantId: s.grantId, ownerId: s.ownerId, accountId: s.accountId, readOnly: s.readOnly,
      from: s.from, to: s.to, expiresAt: s.expiresAt,
      includeInAggregate: s.includeInAggregate === true,
      asOf: s.asOf, account: s.account, holdings, valueBase: Number(valueBase.toFixed(2)),
    }
  }
  // owner 的账户 id 集合（供写入前校验 accountId 归属）。
  const ownsAccount = (oid, accountId) => {
    if (!userDataDirOf) return false
    try { return (loadDir(userDataDirOf(oid)).accounts || []).some((a) => a.id === accountId) } catch { return false }
  }
  // 某 accountId 是否指向「别人授权给我的」账户：不是自己账本里的、且有一条 active 授权指向它。
  // 取并集：只要存在一条可写授权就按可写判定；否则退回第一条（只读）。
  const resolveSharedGrant = (accountId) => {
    if (!grantsDir || !accountId || ownsAccount(ownerId, accountId)) return null
    const active = activeGrantsForGrantee(grantsDir, ownerId).filter((g) => g.accountId === accountId && isActive(g))
    if (!active.length) return null
    return active.find((g) => g.readOnly === false) || active[0]
  }
  // 写前闸门：只读 → 403；已失效 → 403；可写但没 confirm → 400。已响应则返回 true（调用方直接 return）。
  const forbidSharedWrite = (res, grant, confirm) => {
    if (grant.readOnly !== false) { send(res, 403, { ok: false, error: { code: 'forbidden', message: '该授权是只读的，不能写入' } }); return true }
    if (!isActive(grant, Date.now())) { send(res, 403, { ok: false, error: { code: 'forbidden', message: '授权已失效' } }); return true }
    if (confirm !== true) { send(res, 400, { ok: false, error: { code: 'confirm-required', message: '写入别人的账户需要显式确认（confirm: true）' } }); return true }
    return false
  }
  // 把一次写落到 owner 的数据目录（saveDir 剥离内存 ownerId），并记一条 write 审计。返回 result。
  const persistOwnerWrite = (grant, accountId, fn) => {
    const odb = loadOwnerDb(grant.ownerId)
    const result = fn(odb)
    const stripped = { ...odb, accounts: odb.accounts.map((a) => { const { ownerId: _o, ...rest } = a; return rest }) }
    saveDir(stripped, userDataDirOf(grant.ownerId))
    appendAudit(grantsDir, { actorId: ownerId, ownerId: grant.ownerId, accountId, action: 'write', via: 'http', grantId: grant.id })
    return result
  }
  // 在一份账本副本上执行「单账户写操作」，只允许作用于 accountId。
  const applyAccountOp = (db, accountId, op, p) => {
    if (!(db.accounts || []).some((a) => a.id === accountId)) throw new OpError('not-found', '账户不存在: ' + accountId)
    const ensureOwn = (id) => { if (String(id || accountId) !== accountId) throw new OpError('bad-request', '该写操作只能作用于被授权的账户 ' + accountId) }
    switch (op) {
      case 'account.upsert': {
        const inp = p.account || p
        if (inp.id && inp.id !== accountId) throw new OpError('bad-request', '只能修改被授权的账户')
        return applyOp(db, 'account.upsert', { ...p, account: { ...inp, id: accountId } })
      }
      case 'holding.upsert': {
        const inp = p.holding || p
        ensureOwn(inp.accountId)
        return applyOp(db, 'holding.upsert', { ...p, holding: { ...inp, accountId } })
      }
      case 'holding.remove': {
        const h = (db.holdings || []).find((x) => x.id === p.id)
        if (!h || h.accountId !== accountId) throw new OpError('not-found', '持仓不存在于被授权账户')
        return applyOp(db, 'holding.remove', p)
      }
      case 'trade.add': {
        ensureOwn(p.accountId)
        return applyOp(db, 'trade.add', { ...p, accountId })
      }
      case 'trade.remove': {
        const t = (db.trades || []).find((x) => x.id === p.id)
        if (!t || t.accountId !== accountId) throw new OpError('not-found', '流水不存在于被授权账户')
        return applyOp(db, 'trade.remove', p)
      }
      case 'historyEvent.add': {
        ensureOwn(p.accountId)
        return applyOp(db, 'historyEvent.add', { ...p, accountId })
      }
      case 'bills.import': {
        ensureOwn(p.accountId)
        return applyOp(db, 'bills.import', { ...p, accountId })
      }
      default:
        throw new OpError('bad-request', '不支持通过授权写入该操作：' + op)
    }
  }
  // 跨用户写（api/op）：闸门 → 在 owner 账本副本上执行单账户 op → 落盘 + 记 audit。
  const writeToShared = (res, op, payload, accountId, grant) => {
    if (forbidSharedWrite(res, grant, payload.confirm)) return
    try {
      const result = persistOwnerWrite(grant, accountId, (odb) => applyAccountOp(odb, accountId, op, payload))
      const myDb = load()
      send(res, 200, { ok: true, op, result, ledger: myDb, summary: summarize(myDb), analysis: analyze(myDb), sharedAccount: { ownerId: grant.ownerId, accountId, grantId: grant.id } })
    } catch (error) {
      const code = error instanceof OpError ? error.code : 'internal'
      send(res, code === 'not-found' ? 404 : code === 'bad-request' ? 400 : 500, { ok: false, op, error: { code, message: error.message } })
    }
  }
  // 跨用户写（专用端点，如 bills/import）：同样的闸门与落盘/审计，返回响应体由调用方拼。
  const runSharedWrite = (res, grant, accountId, confirm, fn, buildResponse) => {
    if (forbidSharedWrite(res, grant, confirm)) return
    try {
      const result = persistOwnerWrite(grant, accountId, fn)
      send(res, 200, { ok: true, ...buildResponse(result) })
    } catch (error) {
      const code = error instanceof OpError ? error.code : 'internal'
      send(res, code === 'not-found' ? 404 : code === 'bad-request' ? 400 : 500, { ok: false, error: { code, message: error.message } })
    }
  }


  const vault = config.syncOptions?.credentials || createCredentialStore(dataDir)
  // 来源配置（sources.json）也必须随目录走，否则不同用户会共用一份来源。
  const sourceConfig = config.syncOptions?.config || (sourceStore ? sourceStore(dataDir) : undefined)
  const sync = createSyncService(ctx, { ...config.syncOptions, load, save, ...(sourceConfig ? { config: sourceConfig } : {}), credentials: vault, refreshQuotes: config.syncOptions?.refreshQuotes || refreshQuotes })
  // 读前刷新（refresh-on-read）：state/summary/analysis 读账本前，对数据过期的启用来源
  // 先用 sync 现成的单来源同步拉一次快照；digest 只触发不等待。见 refresh-on-read.mjs。
  // 多用户下每个 router 各自的 sync 只看到「该用户目录」的来源，因此新鲜度也按用户隔离。
  const refresh = createReadRefresher({ sync, ...(config.refreshOptions || {}) })
  // 读入口是否等待拉取：请求带 ?fresh=1（或 ?wait=1）→ true（等拉取完成再返回最新口径）；
  // 不带 → undefined（交给 refresh 的默认，即秒回，或 DSH_WEALTH_REFRESH_WAIT_DEFAULT=1 时等）。
  // ?fresh=0 / ?wait=0 可显式强制秒回（覆盖全局默认）。
  const readFreshParam = (url) => {
    const raw = url.searchParams.get('fresh') ?? url.searchParams.get('wait')
    if (raw === null) return undefined
    const v = String(raw).trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(v)) return true
    if (['0', 'false', 'no', 'off'].includes(v)) return false
    return undefined
  }
  // 复星开通流程的依赖注入点：线上用 fosun-client.mjs 的真实实现，
  // 路由级测试换成假网关跑完「绑定 → APIKeyCheck → 握手 → 入库」整条路径。
  const fosunApi = { fosunTicketCreate, checkFosunApiKey, verifyFosunCredentials, generateFosunClientKey, fosunClientKeyFromPrivate, ...config.fosunOptions }
  const history = createHistoryService({ load, save, sources:()=>sync.list().sources,readSourceHistory:sync.readHistory,...config.historyOptions})
  defineEffect(()=>()=>history.dispose())
  const syncHistory = async (accountId, opts) => {
    try {
      const history_ = await history.syncAccount(accountId, opts)
      const db = load()
      return { history: history_, ledger: db, summary: summarize(db), analysis: analyze(db) }
    } catch (error) {
      return { historyError: String(error?.message || error) }
    }
  }
  // 应用级行情数据密钥（同花顺金融数据 API）。不属于任何来源授权，存进同一个加密保险库。
  const DATA_TOKEN_ID = 'app:finapi'
  const dataToken = () => String(vault.get(DATA_TOKEN_ID).token || '')
  // 腾讯自选股 westock-mcp：微信/QQ 扫码授权的行情来源，token 过期前自动续期。
  const WESTOCK_ID = 'app:westock'
  const WESTOCK_CACHE = () => join(dataDir, 'cache')
  let westockLogin = null
  const westockLoginService = () => {
    if (!westockLogin) {
      westockLogin = createWestockLogin({
        onToken: async (token) => {
          vault.set(WESTOCK_ID, 'westock', { accessToken: token.accessToken, refreshToken: token.refreshToken, clientId: token.clientId, expiresAt: String(token.expiresAt || '') })
        },
      })
    }
    return westockLogin
  }
  // 行情查询用的一次性取 token：快过期就用 refresh token 续期，失败回落旧值（行情只降级，不阻断）。
  const westockAuth = async () => {
    const saved = vault.get(WESTOCK_ID)
    if (!saved.accessToken) return ''
    const expiresAt = Number(saved.expiresAt || 0)
    if (expiresAt && expiresAt - 60_000 > Date.now()) return String(saved.accessToken)
    if (!saved.refreshToken || !saved.clientId) return String(saved.accessToken)
    try {
      const token = await refreshWestockToken({ refreshToken: saved.refreshToken, clientId: saved.clientId })
      vault.set(WESTOCK_ID, 'westock', {
        accessToken: token.accessToken,
        refreshToken: token.refreshToken || saved.refreshToken,
        clientId: token.clientId || saved.clientId,
        expiresAt: String(token.expiresAt || ''),
      })
      return String(token.accessToken)
    } catch { return String(saved.accessToken) }
  }
  defineEffect(() => () => { westockLogin?.dispose(); westockLogin = null })
  // 以前接管过 workbuddy:// 的安装，只能从这里按备份还原。新的授权不再注册该协议。
  const WESTOCK_REG_KEY = 'HKCU\\Software\\Classes\\workbuddy'
  const westockProtocolFile = () => join(WESTOCK_CACHE(), 'westock-protocol.json')
  const runReg = (args) => new Promise((resolve) => execFile('reg', args, { windowsHide: true }, (error, stdout) => resolve({ error, stdout: String(stdout || '') })))
  const westockProtocolStatus = () => {
    try { return JSON.parse(readFileSync(westockProtocolFile(), 'utf8')) } catch { return null }
  }
  const dataSourceStatus = () => ({ westock: { configured: vault.configured(WESTOCK_ID, 'westock'), protocol: !!westockProtocolStatus() }, thsData: { configured: vault.configured(DATA_TOKEN_ID, 'finapi'), adminUrl: THS_ADMIN_URL } })
  let loginTarget = null
  const login = createThsMcpLogin({ onToken: token => {
    const fields = { accessToken: token.accessToken }
    if (token.refreshToken) fields.refreshToken = token.refreshToken
    if (token.clientId) fields.clientId = token.clientId
    if (loginTarget && sync.list().authorizations.some(a => a.id === loginTarget && a.connector === 'ths')) vault.set(loginTarget, 'ths', fields)
    // 覆盖而非合并：MCP 令牌不能混进旧的 Cookie 暂存。
    vault.remove('pending-ths')
    vault.set('pending-ths', 'ths', fields)
  } })
  const loginStatus = () => {
    const current = login.status()
    const status = current.status === 'ready' ? 'ready' : ['error','timeout','disposed'].includes(current.status) ? 'error' : ['starting','waiting'].includes(current.status) ? 'waiting' : 'idle'
    return { status, message: current.message, ...(current.authorizeUrl ? { authorizeUrl: current.authorizeUrl } : {}) }
  }
  // Cookie（session）备用方式只保留手动粘贴：不做任何登录流程——独立浏览器窗口会
  // 触发同花顺风控，浏览器侧自动回传也并不比手贴更省事。粘贴走授权创建的
  // credentials 通道，由 validateCredentials / acceptThsLogin 校验。
  const thsLoginBusy = () => ['starting','waiting'].includes(login.status().status)
  defineEffect(() => () => login.dispose())
  // Futu official MCP uses browser OAuth (no auth-code). The loopback listener
  // captures the callback and stores the token set under `pending-futu-mcp`.
  let futuLoginSlot = null, futuLoginTarget = null
  const futuLogin = () => {
    if (!futuLoginSlot) {
      futuLoginSlot = createFutuLogin({ onToken: async t => {
        const fields = { mcpToken: t.mcpToken }
        if (t.refreshToken) fields.refreshToken = t.refreshToken
        if (t.clientId) fields.clientId = t.clientId
        // Scope the captured token to the login it was requested for, so a flow
        // started for one account can never be consumed by another.
        vault.set(futuLoginTarget ? 'pending-futu-mcp:' + futuLoginTarget : 'pending-futu-mcp','futu',fields)
      } })
    }
    return futuLoginSlot
  }
  const futuStatus = () => {
    const current = futuLogin().status()
    const status = current.status === 'ready' ? 'ready' : ['error','timeout','disposed'].includes(current.status) ? 'error' : ['starting','waiting','acquiring'].includes(current.status) ? 'waiting' : 'idle'
    return { status, message:current.message, ...(current.authorizeUrl ? {authorizeUrl:current.authorizeUrl} : {}) }
  }
  defineEffect(() => () => futuLoginSlot?.dispose())
  // 嘉信理财：固定回调端口 8432（已登记到开发者 App）+ OAuth 授权码流。
  // App Key/Secret 是应用级凭据，由前端提交时先落 vault（auth/create 之前），
  // 授权启动时从这里读：本模块从不把钥匙写进日志或返回体。
  let schwabLoginSlot = null, schwabLoginTarget = null
  const schwabLogin = () => {
    if (!schwabLoginSlot) {
      schwabLoginSlot = createSchwabLogin({
        getCredentials: () => {
          const slot = schwabLoginTarget ? 'pending-schwab:' + schwabLoginTarget : 'pending-schwab'
          const pending = vault.get(slot) || {}
          const saved = schwabLoginTarget ? vault.get(schwabLoginTarget) : {}
          return { appKey: pending.appKey || saved.appKey || '', appSecret: pending.appSecret || saved.appSecret || '' }
        },
        onToken: t => {
          // 授权拿到的令牌只进加密 vault；scope 到发起授权的那条记录，
          // 别的授权无法消费（与富途/老虎同一口径）。
          const slot = schwabLoginTarget ? 'pending-schwab:' + schwabLoginTarget : 'pending-schwab'
          const fields = {
            accessToken: t.accessToken, appKey: t.appKey, appSecret: t.appSecret,
            authGrantedAt: t.authGrantedAt, accessExpiresAt: t.accessExpiresAt,
          }
          if (t.refreshToken) fields.refreshToken = t.refreshToken
          if (t.appKey) fields.clientId = t.appKey
          vault.set(slot, 'schwab', fields)
        },
        ...(config.schwabOptions || {}),
      })
    }
    return schwabLoginSlot
  }
  const schwabStatus = () => {
    const current = schwabLogin().status()
    const status = current.status === 'ready' ? 'ready' : ['error','timeout','disposed'].includes(current.status) ? 'error' : ['starting','waiting'].includes(current.status) ? 'waiting' : 'idle'
    return { status, message: current.message, ...(current.authorizeUrl ? { authorizeUrl: current.authorizeUrl } : {}), ...(current.redirectUri ? { redirectUri: current.redirectUri } : {}) }
  }
  defineEffect(() => () => schwabLoginSlot?.dispose())
  // Qieman 账户与资产 tools are user-scoped: browser OAuth (DCR + PKCE + loopback)
  // is the only route. The refresh token is stored under `pending-qieman-mcp`.
  let qiemanLoginSlot = null, qiemanLoginTarget = null
  const qiemanLogin = () => {
    if (!qiemanLoginSlot) {
      qiemanLoginSlot = createQiemanLogin({ onToken: async t => {
        const fields = { bearerToken: t.accessToken }
        if (t.refreshToken) fields.refreshToken = t.refreshToken
        if (t.clientId) fields.clientId = t.clientId
        vault.set(qiemanLoginTarget ? 'pending-qieman-mcp:' + qiemanLoginTarget : 'pending-qieman-mcp', 'qieman', fields)
      } })
    }
    return qiemanLoginSlot
  }
  const qiemanStatus = () => {
    const current = qiemanLogin().status()
    const status = current.status === 'ready' ? 'ready' : ['error', 'timeout', 'disposed'].includes(current.status) ? 'error' : ['starting', 'waiting'].includes(current.status) ? 'waiting' : 'idle'
    return { status, message: current.message, ...(current.authorizeUrl ? { authorizeUrl: current.authorizeUrl } : {}) }
  }
  defineEffect(() => () => qiemanLoginSlot?.dispose())
  // 复星 OpenAPI 扫码开通：本机生成客户端密钥对 -> TicketCreate 签发开通页；
  // H5 完成后再次 TicketCreate（同一 clientPubKey）即返回 apiKey + serverPubKey，
  // 存入 `pending-fosun` 供授权创建消费（照 ths/futu 的 pending 模式）。
  // 开通会话槽。同一时刻只保留一个「当前」会话，但每次 start 都换发新的 sessionId，
  // 轮询与完成请求必须带上自己那一轮的 sessionId；过期的请求一律 409 拒绝，
  // 而不是静默改写到别人的会话上（两个标签页同时点「扫码开通」时，先发起那页的
  // 二维码/macId/私钥三元组必须原子地一起失效，不能出现 A 的二维码配 B 的私钥）。
  let fosunOnboard = null
  let fosunSessionSeq = 0
  const FOSUN_SESSION_TTL_MS = 15 * 60 * 1000
  const appendTicketToUrl = (url, ticket) => {
    if (!ticket || url.includes('ticket=')) return url
    if (url.includes('#')) {
      const [base, fragment] = url.split('#', 2)
      return base + '#' + fragment + (fragment.includes('?') ? '&' : '?') + 'ticket=' + encodeURIComponent(ticket)
    }
    return url + (url.includes('?') ? '&' : '?') + 'ticket=' + encodeURIComponent(ticket)
  }
  const qrDataUrlFor = (url) => {
    const qr = qrcode(0, 'M')
    qr.addData(url)
    qr.make()
    return qr.createDataURL(6, 8)
  }
  const fosunOnboardStatus = () => fosunOnboard ? {
    status: fosunOnboard.status,
    message: fosunOnboard.message,
    openUrl: fosunOnboard.openUrl,
    qrDataUrl: fosunOnboard.qrDataUrl,
    expiresAt: fosunOnboard.expiresAt || null,
    sessionId: fosunOnboard.sessionId,
  } : { status: 'idle', message: '' }
  // 只接受「当前会话」的请求：旧标签页拿着上一轮的 sessionId 过来，明确告知
  // 会话已被新的一轮取代，而不是让它的结果写进别人的槽。
  // sessionId 必须精确等于当前会话；缺省（旧页面/读体失败）一律拒绝，
  // 否则「没有带 id」会被当成「就是当前会话」，旧标签页照样能把凭据写进来。
  const fosunSessionMismatch = (sessionId) => {
    if (!fosunOnboard) return '开通会话已结束，请重新点「扫码开通」'
    if (sessionId !== fosunOnboard.sessionId) return '该开通会话已被新的扫码会话取代，请用当前页面继续'
    return null
  }
  const pollFosunOnboard = async (sessionId) => {
    // 轮询只推进「当前」会话；旧会话（被顶掉的标签页）不许触发网关调用。
    if (!fosunOnboard || fosunOnboard.status !== 'waiting') return
    if (sessionId && sessionId !== fosunOnboard.sessionId) return
    if (fosunOnboard.expiresAt && Date.now() > fosunOnboard.expiresAt) {
      fosunOnboard.status = 'error'
      fosunOnboard.message = '开通链接已过期，请重新点「扫码开通」生成新的二维码'
      return
    }
    // 网关对 TicketCreate 有频率限制（频繁调用会返回 40012），轮询至少间隔 5 秒。
    if (Date.now() - (fosunOnboard.lastPollAt || 0) < 5000) return
    fosunOnboard.lastPollAt = Date.now()
    // 这一轮轮询的归属：await 期间会话可能被新一轮 start 顶掉，回来后必须核对，
    // 否则会把上一把私钥配新的 apiKey 写进凭据库。
    const owner = fosunOnboard
    const stillCurrent = () => fosunOnboard === owner && owner.status === 'waiting'
    try {
      // 注意：TicketCreate 首次调用就会返回 apiKey + serverPubKey，但手机端完成绑定前
      // 这个 Key 是未激活的——只有 APIKeyCheck 明确 valid 才能入库。
      const ticket = await fosunApi.fosunTicketCreate({ gatewayUrl: owner.gatewayUrl, clientPubKey: owner.publicPem, macId: owner.macId })
      if (!stillCurrent()) return
      if (!ticket.apiKey || !ticket.serverPubKey) {
        owner.message = '等待手机端完成绑定…'
        return
      }
      const check = await fosunApi.checkFosunApiKey({ gatewayUrl: owner.gatewayUrl, apiKey: ticket.apiKey }).catch(() => ({ status: 'unknown' }))
      if (!stillCurrent()) return
      if (check.status !== 'valid') {
        owner.message = '等待手机端完成绑定…（当前 API Key 未激活）'
        return
      }
      const secrets = { apiKey: ticket.apiKey, privateKey: owner.privatePem, serverPublicKey: ticket.serverPubKey }
      try {
        await fosunApi.verifyFosunCredentials({ gatewayUrl: owner.gatewayUrl }, secrets)
      } catch (error) {
        if (!stillCurrent()) return
        // 网关登记的客户端公钥不是本次会话这把 → 必须重置开通常数后重新绑定。
        owner.status = 'error'
        owner.message = '握手校验未通过（' + String(error?.message || error).slice(0, 80) + '）：该账户原先绑定过别的客户端公钥，请到开通页点「忘记API参数 / OpenAPI参数重置」，重置后重新扫码或粘贴新的 Key 与公钥'
        return
      }
      if (!stillCurrent()) return
      vault.set(owner.authId ? 'pending-fosun:' + owner.authId : 'pending-fosun', 'fosun', secrets)
      owner.status = 'ready'
      owner.message = '复星开通完成，凭据已保存，可以读取账户'
    } catch (error) {
      // Transient gateway errors (including 40012 rate limiting) must not kill the waiting flow.
      if (stillCurrent()) owner.message = '轮询开通状态失败，稍后自动重试：' + String(error?.message || error)
    }
  }
  // Tiger's remote MCP uses the OAuth 2.1 device flow: no redirect listener, the
  // user enters a short code in the browser. The refresh token is long-lived.
  // 浏览器授权码流（官方 MCP 客户端同款）；设备码流保留作为备用入口。
  let tigerAuthTarget = null, tigerAuthSlot = null
  const tigerAuthLogin = () => {
    if (!tigerAuthSlot) {
      tigerAuthSlot = createTigerLogin({ onToken: t => {
        const owner = tigerAuthTarget ? 'pending-tiger-mcp:' + tigerAuthTarget : 'pending-tiger-mcp'
        const fields = { accessToken: t.accessToken, clientId: t.clientId }
        if (t.refreshToken) fields.refreshToken = t.refreshToken
        vault.set(owner, 'tiger', fields)
      } })
    }
    return tigerAuthSlot
  }
  const tigerAuthStatus = () => {
    const current = tigerAuthLogin().status()
    const status = current.status === 'ready' ? 'ready' : ['error', 'timeout', 'disposed'].includes(current.status) ? 'error' : ['starting', 'waiting'].includes(current.status) ? 'waiting' : 'idle'
    return { status, message: current.message, ...(current.authorizeUrl ? { authorizeUrl: current.authorizeUrl } : {}) }
  }
  defineEffect(() => () => tigerAuthSlot?.dispose())
  let tigerLogin = null
  const tigerStatus = () => tigerLogin ? {
    status: tigerLogin.status,
    message: tigerLogin.message,
    ...(tigerLogin.device ? {
      userCode: tigerLogin.device.userCode,
      verificationUri: tigerLogin.device.verificationUri,
      verificationUriComplete: tigerLogin.device.verificationUriComplete,
      expiresAt: tigerLogin.expiresAt,
    } : {}),
  } : { status: 'idle', message: '' }
  const pollTiger = async () => {
    if (!tigerLogin || tigerLogin.status !== 'waiting') return
    if (Date.now() > tigerLogin.expiresAt) {
      tigerLogin.status = 'error'
      tigerLogin.message = '老虎授权码已过期，请重新发起授权'
      return
    }
    if (Date.now() < tigerLogin.nextPollAt) return
    try {
      const result = await pollTigerDeviceToken(tigerLogin.device)
      if (result.status === 'ready') {
        const owner = tigerLogin.authId ? 'pending-tiger-mcp:' + tigerLogin.authId : 'pending-tiger-mcp'
        const fields = { accessToken: result.token.accessToken }
        if (result.token.refreshToken) fields.refreshToken = result.token.refreshToken
        if (result.token.clientId) fields.clientId = result.token.clientId
        vault.set(owner, 'tiger', fields)
        tigerLogin.status = 'ready'
        tigerLogin.message = '老虎授权已保存，可以读取账户'
      } else if (result.status === 'slow_down') {
        tigerLogin.interval = result.interval || tigerLogin.interval + 5
        tigerLogin.nextPollAt = Date.now() + tigerLogin.interval * 1000
        tigerLogin.message = '请在浏览器完成授权（轮询已放慢）'
      } else {
        tigerLogin.nextPollAt = Date.now() + tigerLogin.interval * 1000
      }
    } catch (error) {
      tigerLogin.status = 'error'
      tigerLogin.message = String(error?.message || error)
    }
  }

  const handler = async (req, res) => {
    if (!trusted(req, ctx)) { res.writeHead(403); res.end('forbidden'); return }
    let url
    try { url = new URL(req.url || '/', 'http://dsh.internal') } catch { res.writeHead(400); res.end(); return }
    const path = url.pathname.replace(/^\/portfolio\/?/, '')
    try {
      if (path === 'api/state' || path === 'api/summary') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        // 读前刷新：默认秒回——过期的来源在后台触发拉取，立即返回本地账本（freshness 为拉取前口径、
        // refreshed 列出触发来源）；带 ?fresh=1 时才等拉取完成再返回最新口径（总上限 20s，失败不抛）。
        const readRefresh = await refresh.ensureFresh({ wait: readFreshParam(url) })
        const db = load()
        // 跨用户读视图：附上「授给我且生效中」的账户片段（只读裁剪），并逐条记审计。
        const dbSummary = summarize(db)
        const shared = buildShared(ownerId)
        const sharedSummary = shared.map((s) => summarizeSharedItem(s, dbSummary))
        send(res, 200, { ok: true, version: VERSION, ledger: db, summary: dbSummary, analysis: analyze(db), dataSource: dataSourceStatus(), freshness: readRefresh.freshness, refreshed: readRefresh.refreshed, ...(shared.length ? { shared, sharedSummary } : {}) })
        auditSharedRead(ownerId, shared, 'http', req.socket?.remoteAddress)
        return
      }
      if (path === 'api/settings/data-source') {
        if (req.method === 'GET') { send(res, 200, { ok: true, ...dataSourceStatus() }); return }
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req, 64 * 1024))
        const token = typeof body.token === 'string' ? body.token.trim() : ''
        if (!token) {
          vault.remove(DATA_TOKEN_ID)
          send(res, 200, { ok: true, ...dataSourceStatus() })
          return
        }
        try {
          await checkThsToken(token)
        } catch (error) {
          send(res, 400, { ok: false, error: { code: 'invalid-token', message: String(error?.message || error) } })
          return
        }
        vault.set(DATA_TOKEN_ID, 'finapi', { token })
        send(res, 200, { ok: true, ...dataSourceStatus() })
        return
      }
      if (path === 'api/settings/westock/start') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const status = await westockLoginService().start()
        if (!status.authorizeUrl) { send(res, 400, { ok: false, error: { code: 'bad-request', message: status.message || '授权未能开始' } }); return }
        send(res, 200, { ok: true, authorizeUrl: status.authorizeUrl, ...dataSourceStatus() })
        return
      }
      if (path === 'api/settings/westock/status') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        const current = westockLogin ? westockLogin.status() : { status: 'idle', message: '' }
        send(res, 200, { ok: true, status: current.status, message: current.message || '', ...dataSourceStatus() })
        return
      }
      if (path === 'api/settings/westock/unregister-protocol') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const backup = westockProtocolStatus()
        if (backup?.previousCommand) {
          const result = await runReg(['add', WESTOCK_REG_KEY + '\\shell\\open\\command', '/ve', '/d', backup.previousCommand, '/f'])
          if (result.error) { send(res, 500, { ok: false, error: { code: 'internal', message: '恢复注册表失败：' + String(result.error.message || result.error).slice(0, 120) } }); return }
        } else {
          await runReg(['delete', WESTOCK_REG_KEY, '/f'])
        }
        rmSync(westockProtocolFile(), { force: true })
        send(res, 200, { ok: true, ...dataSourceStatus() })
        return
      }
      if (path === 'api/settings/westock/disconnect') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        vault.remove(WESTOCK_ID)
        westockLogin?.dispose()
        westockLogin = null
        send(res, 200, { ok: true, ...dataSourceStatus() })
        return
      }
      if (path === 'api/analysis') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        const ids = String(url.searchParams.get('accounts') || '').split(',').map(s => s.trim()).filter(Boolean)
        // 读前刷新：与 api/state 同一钩子、同一 freshness 口径；默认秒回，?fresh=1 时等拉取完成。
        const readRefresh = await refresh.ensureFresh({ wait: readFreshParam(url) })
        const db = load()
        const shared = buildShared(ownerId)
        send(res, 200, { ok: true, accounts: ids, analysis: analyze(ids.length ? scopeLedger(db, ids) : db), freshness: readRefresh.freshness, refreshed: readRefresh.refreshed, ...(shared.length ? { shared } : {}) })
        auditSharedRead(ownerId, shared, 'http', req.socket?.remoteAddress)
        return
      }
      if (path === 'api/forecast') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        const days = Math.min(365, Math.max(7, Number(url.searchParams.get('days')) || 30))
        send(res, 200, { ok: true, ...forecast(load(), { days }) })
        return
      }
      if (path === 'api/digest') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        // 读前刷新：digest 只在后台触发刷新、不等待（摘要照常立即生成）；
        // refreshed 列出本次触发到的来源 id。digest 自带的 freshness 字段语义不变。
        const kicked = refresh.ensureFresh({ wait: false })
        const horizon = Math.min(30, Math.max(1, Number(url.searchParams.get('days')) || 7))
        send(res, 200, { ok: true, ...buildDigest(load(), { horizonDays: horizon, sources: sync.list().sources }), refreshed: (await kicked).refreshed })
        return
      }
      if (path === 'api/mcp-requests') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        // MCP 请求记录（摘要行，见 mcp-request-log.mjs）：分页 + 按工具名/状态过滤；
        // 只返回打码后的摘要字段。记录文件与 sources.json 同目录（本路由的数据目录）。
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50))
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
        const result = readMcpRequests(dataDir, { limit, offset, tool: url.searchParams.get('tool') || undefined, status: url.searchParams.get('status') || undefined })
        send(res, 200, { ok: true, entries: result.entries, total: result.total, limit, offset })
        return
      }
      if (path === 'api/bills') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        const months = Math.min(60, Math.max(1, Number(url.searchParams.get('months')) || 12))
        send(res, 200, { ok: true, ...billSummary(load(), { months }) })
        return
      }
      if (path === 'api/bills/preview') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req, 8 * 1024 * 1024))
        if (typeof body.text !== 'string' || !body.text.trim()) { send(res, 400, { ok: false, error: { code: 'bad-request', message: '请提供账单文件文本' } }); return }
        const parsed = parseBillCsv(body.text)
        send(res, 200, { ok: true, ...billPreview(parsed) })
        return
      }
      if (path === 'api/bills/import') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req, 8 * 1024 * 1024))
        if (!body.accountId) { send(res, 400, { ok: false, error: { code: 'bad-request', message: '请选择入账账户' } }); return }
        if (typeof body.text !== 'string' || !body.text.trim()) { send(res, 400, { ok: false, error: { code: 'bad-request', message: '请提供账单文件文本' } }); return }
        const parsed = parseBillCsv(body.text)
        // 跨用户写：入账账户是别人授权给我的 → 按授权写 owner 账本（只读则 403，需 confirm）。
        const sharedGrant = resolveSharedGrant(body.accountId)
        if (sharedGrant) {
          runSharedWrite(res, sharedGrant, body.accountId, body.confirm, (odb) => applyOp(odb, 'bills.import', { accountId: body.accountId, rows: parsed.rows, provider: parsed.provider }), (result) => ({ ...result, summary: summarize(load()) }))
          return
        }
        const db = load()
        const result = applyOp(db, 'bills.import', { accountId: body.accountId, rows: parsed.rows, provider: parsed.provider })
        if (result.imported) save(db)
        send(res, 200, { ok: true, ...result, summary: summarize(db) })
        return
      }
      if (path === 'api/inferred-flows') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        const ids = String(url.searchParams.get('accounts') || '').split(',').map((s) => s.trim()).filter(Boolean)
        send(res, 200, { ok: true, ...inferredTransfers(load(), { accountIds: ids }) })
        return
      }
      if (path === 'api/performance') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        const ids = String(url.searchParams.get('accounts') || '').split(',').map((s) => s.trim()).filter(Boolean)
        const days = Math.min(3650, Math.max(30, Number(url.searchParams.get('days')) || 1095))
        const result = await computePerformance(load(), { accountIds: ids, days, cachePath: join(dataDir, 'cache', 'klines.json'), dataToken: dataToken(), westockToken: await westockAuth() })
        send(res, 200, { ok: true, ...result })
        return
      }
      if (path === 'api/sources/login/status') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        send(res,200,{ok:true,...loginStatus()}); return
      }
      if (path === 'api/sources/login/start' || path === 'api/sources/accounts') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req))
        if (path.endsWith('/start')) {
          const target = body.authId || body.sourceId || null
          if (body.authId && !sync.list().authorizations.some(a=>a.id === body.authId && a.connector === 'ths')) throw new OpError('bad-request','同花顺授权不存在')
          if (!body.authId && target && !sync.list().sources.some(s=>s.id === target && s.connector === 'ths')) throw new OpError('bad-request','同花顺连接不存在')
          if (thsLoginBusy()) throw new OpError('bad-request','登录正在进行，请先完成当前登录')
          loginTarget = target
          await login.start(); send(res,200,{ok:true,...loginStatus()}); return
        }
        const found = body.authId ? await sync.listAuthAccounts(body.authId, body.credentials) : await sync.listAccounts(body.source,body.credentials)
        send(res,200,{ok:true,...found}); return
      }
      if (['api/sources/auth/create','api/sources/auth/accounts','api/sources/auth/rename','api/sources/auth/remove'].includes(path)) {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req))
        if (path.endsWith('/create')) { send(res,200,{ok:true,...await sync.createAuthorization(body.auth || body.source || body, body.credentials)}); return }
        if (path.endsWith('/accounts')) { send(res,200,{ok:true,...await sync.listAuthAccounts(body.authId, body.credentials)}); return }
        if (path.endsWith('/rename')) { send(res,200,{ok:true,...sync.renameAuthorization(body.authId, body.label)}); return }
        send(res,200,{ok:true,...sync.removeAuthorization(body.authId)}); return
      }
      if (path === 'api/sources' || path === 'api/sources/ths/portfolios') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        send(res, 200, { ok: true, ...(path === 'api/sources' ? sync.list() : await sync.listThsPortfolios()) }); return
      }
      if (path === 'api/sources/fosun/onboard/start') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        // 坏 JSON / 读失败统一回 400（readJsonBody），不再静默回落空对象：
        // 回落会让一次失败的请求照样开出一个真实的开通会话。
        const body = await readJsonBody(req)
        const target = body.authId ? sync.list().authorizations.find(a => a.id === body.authId && a.connector === 'fosun') : null
        // 客户端密钥对按授权隔离：已有授权重新绑定时复用它保存的私钥；
        // 新开通在「pending-fosun」里保留未完成会话的私钥（重试/扫码超时后
        // 再发起仍是同一把，避免绑定与私钥错配——网关按第一次绑定的公钥校验），
        // 一旦完成开通（pending 里已有 apiKey）下一次新开生成全新密钥对，
        // 因此多账户各持各的私钥，删除授权时私钥随保险库一并删除。
        // 私钥损坏（截断/手改）不能把端点打死：pending 会话自愈换新钥；
        // 已绑定授权的私钥坏了换不得（网关登记的还是旧公钥），返回 400 引导重开通。
        let clientPrivatePem = ''
        let key = null
        if (target) clientPrivatePem = vault.get(target.id).privateKey || ''
        if (!clientPrivatePem) {
          const pending = vault.get('pending-fosun')
          if (!pending.apiKey && pending.privateKey) clientPrivatePem = pending.privateKey
        }
        if (clientPrivatePem) {
          try {
            key = fosunApi.fosunClientKeyFromPrivate(clientPrivatePem)
          } catch (error) {
            if (target) {
              send(res, 400, { ok: false, error: { code: 'client-key-invalid', message: '该授权保存的客户端私钥已损坏（' + String(error?.message || error) + '）。网关校验要求与绑定相同的私钥，请删除该授权后重新扫码开通' } })
              return
            }
            clientPrivatePem = '' // pending 会话的私钥还没在网关登记过，坏了直接换新
          }
        }
        if (!key) {
          clientPrivatePem = fosunApi.generateFosunClientKey().privatePem
          vault.set('pending-fosun', 'fosun', { privateKey: clientPrivatePem })
          key = fosunApi.fosunClientKeyFromPrivate(clientPrivatePem)
        }
        const macId = randomUUID().replace(/-/g, '')
        const gatewayUrl = String(body.gatewayUrl || '').trim() || undefined
        const ticket = await fosunApi.fosunTicketCreate({ gatewayUrl, clientPubKey: key.publicPem, macId })
        const openUrl = appendTicketToUrl(ticket.url, ticket.ticket)
        let expiresAt = null
        const expireNumber = Number(ticket.expireTime)
        if (Number.isFinite(expireNumber) && expireNumber > 0) expiresAt = expireNumber > 1e12 ? expireNumber : expireNumber * 1000
        // 新一轮会话：sessionId 换发，旧标签页手里的 id 随即失效（见 fosunSessionMismatch）。
        fosunSessionSeq += 1
        fosunOnboard = {
          sessionId: fosunSessionSeq,
          status: 'waiting',
          message: '请用星财富 App 扫码，或点开链接完成开通',
          openUrl, ticket: ticket.ticket,
          qrDataUrl: qrDataUrlFor(openUrl),
          privatePem: key.privatePem, publicPem: key.publicPem, macId, gatewayUrl,
          authId: target ? target.id : null,
          startedAt: Date.now(),
          expiresAt: expiresAt ?? Date.now() + FOSUN_SESSION_TTL_MS,
        }
        send(res, 200, { ok: true, ...fosunOnboardStatus() }); return
      }
      if (path === 'api/sources/fosun/onboard/status') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        // 轮询带自己的 sessionId；被顶掉的旧页拿到的仍是当前会话状态，不会被改写。
        const sessionId = Number(url.searchParams.get('sessionId')) || null
        await pollFosunOnboard(sessionId)
        send(res, 200, { ok: true, ...fosunOnboardStatus() }); return
      }
      if (path === 'api/sources/fosun/onboard/complete') {
        // 手动完成：手机页面上已显示 Key + 服务端公钥时，配合本会话生成的私钥直接配对入库。
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req, 256 * 1024))
        if (!fosunOnboard || fosunOnboard.status !== 'waiting') { send(res, 400, { ok: false, error: { code: 'bad-request', message: '请先点「扫码开通」生成密钥对后再粘贴凭据' } }); return }
        // 手动完成必须属于当前会话：被顶掉的标签页拿着旧 sessionId 的私钥
        // 不能把凭据写进新一轮的槽。
        const mismatch = fosunSessionMismatch(body.sessionId)
        if (mismatch) { send(res, 409, { ok: false, error: { code: 'session-superseded', message: mismatch } }); return }
        const owner = fosunOnboard
        const apiKey = String(body.apiKey || '').trim()
        const serverPublicKey = String(body.serverPublicKey || '').trim()
        if (!/^ak_/.test(apiKey)) { send(res, 400, { ok: false, error: { code: 'bad-request', message: 'API Key 应以 ak_ 开头（fsk_ 等平台型 Key 不适用于 OpenAPI）' } }); return }
        if (!serverPublicKey.includes('BEGIN PUBLIC KEY')) { send(res, 400, { ok: false, error: { code: 'bad-request', message: '服务端公钥应为 -----BEGIN PUBLIC KEY----- 开头的 PEM 文本' } }); return }
        const check = await fosunApi.checkFosunApiKey({ gatewayUrl: owner.gatewayUrl, apiKey })
        if (fosunOnboard !== owner) { send(res, 409, { ok: false, error: { code: 'session-superseded', message: '该开通会话已被新的扫码会话取代，请用当前页面继续' } }); return }
        if (check.status !== 'valid') {
          send(res, 400, { ok: false, error: { code: 'bad-request', message: '这个 Key 还未激活（校验状态：' + check.status + '）——请在星财富 App 里把开通/绑定流程走完后再试' } })
          return
        }
        // 真正握手一次：网关登记的客户端公钥若不是本次会话这把，签名会被拒
        //（Handshake signature verification failed），此时必须让用户重置开通常数。
        const secrets = { apiKey, privateKey: owner.privatePem, serverPublicKey }
        try {
          await fosunApi.verifyFosunCredentials({ gatewayUrl: owner.gatewayUrl }, secrets)
        } catch (error) {
          if (fosunOnboard !== owner) { send(res, 409, { ok: false, error: { code: 'session-superseded', message: '该开通会话已被新的扫码会话取代，请用当前页面继续' } }); return }
          send(res, 400, { ok: false, error: { code: 'handshake-failed', message: '握手校验未通过：' + String(error?.message || error) + '。该账户原先绑定过别的客户端公钥，请到开通页点「忘记API参数 / OpenAPI参数重置」，重置后把页面显示的新 API Key 和服务端公钥重新粘贴。' } })
          return
        }
        if (fosunOnboard !== owner) { send(res, 409, { ok: false, error: { code: 'session-superseded', message: '该开通会话已被新的扫码会话取代，请用当前页面继续' } }); return }
        vault.set(owner.authId ? 'pending-fosun:' + owner.authId : 'pending-fosun', 'fosun', secrets)
        owner.status = 'ready'
        owner.message = '复星开通完成，凭据已保存，可以读取账户'
        send(res, 200, { ok: true, ...fosunOnboardStatus() })
        return
      }
      if (path === 'api/sources/fosun/onboard/cancel') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        // 只取消自己那一轮：旧标签页的取消不能顺手清掉新一轮的二维码。
        // 读体失败不再回落 {}（否则 sessionId 变 undefined，越过下面的会话校验）。
        let body = {}
        try { body = await readJsonBody(req) } catch { body = {} }
        const mismatch = fosunSessionMismatch(body.sessionId)
        if (mismatch) { send(res, 409, { ok: false, error: { code: 'session-superseded', message: mismatch } }); return }
        fosunOnboard = null
        send(res, 200, { ok: true, ...fosunOnboardStatus() }); return
      }
      if (path === 'api/sources/qieman/mcp/start') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = await readJsonBody(req)
        const target = body.authId ? sync.list().authorizations.find(a => a.id === body.authId && a.connector === 'qieman') : null
        qiemanLoginTarget = target ? target.id : null
        await qiemanLogin().start()
        send(res, 200, { ok: true, ...qiemanStatus() }); return
      }
      if (path === 'api/sources/qieman/mcp/status') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        send(res, 200, { ok: true, ...qiemanStatus() }); return
      }
      if (path === 'api/sources/tiger/login/start') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = await readJsonBody(req)
        const target = body.authId ? sync.list().authorizations.find(a => a.id === body.authId && a.connector === 'tiger') : null
        tigerAuthTarget = target ? target.id : null
        await tigerAuthLogin().start()
        send(res, 200, { ok: true, ...tigerAuthStatus() }); return
      }
      if (path === 'api/sources/tiger/login/status') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        send(res, 200, { ok: true, ...tigerAuthStatus() }); return
      }
      if (path === 'api/sources/tiger/oauth/start') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = await readJsonBody(req)
        const target = body.authId ? sync.list().authorizations.find(a => a.id === body.authId && a.connector === 'tiger') : null
        const device = await startTigerDeviceAuth()
        tigerLogin = {
          device, authId: target ? target.id : null,
          status: 'waiting', message: '请在浏览器输入设备码并完成老虎授权',
          interval: device.interval, nextPollAt: Date.now() + device.interval * 1000,
          expiresAt: Date.now() + device.expiresIn * 1000,
        }
        send(res, 200, { ok: true, ...tigerStatus() }); return
      }
      if (path === 'api/sources/tiger/oauth/status') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        await pollTiger()
        send(res, 200, { ok: true, ...tigerStatus() }); return
      }
      if (path === 'api/sources/futu/mcp/status') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        send(res,200,{ok:true,...futuStatus()}); return
      }
      if (path === 'api/sources/futu/mcp/start') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = await readJsonBody(req)
        // Only a known Futu authorization may claim the captured token.
        const target = body.authId ? sync.list().authorizations.find(a => a.id === body.authId && a.connector === 'futu') : null
        futuLoginTarget = target ? target.id : null
        await futuLogin().start(); send(res,200,{ok:true,...futuStatus()}); return
      }
      // 嘉信授权：发起 → 8432 回跳 → 换 token 存 vault（pending 槽），
      // 再由既有的 sources/auth/create 消费。API 形状与富途/老虎完全一致。
      if (path === 'api/sources/schwab/login/start') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = await readJsonBody(req)
        const target = body.authId ? sync.list().authorizations.find(a => a.id === body.authId && a.connector === 'schwab') : null
        schwabLoginTarget = target ? target.id : null
        // App Key/Secret 可由本次请求带上（首次授权填、或换 App）：只进单个 scoped 槽，
        // 绝不提前写进已有授权——授权没走完就写会让「新钥匙 + 旧令牌」留在记录里，
        // 下一次续期必然 invalid_client，把本来有效的授权误判成需要重新授权。
        // 令牌到手后由 onToken 一起写 pending 槽，授权创建时再合并进授权记录。
        const appKey = String(body.appKey || '').trim(), appSecret = String(body.appSecret || '').trim()
        if (appKey || appSecret) {
          if (!appKey || !appSecret) throw new OpError('bad-request', '嘉信 App Key 与 App Secret 需要同时填写')
          const created = validateCredentials('schwab', { appKey, appSecret })
          vault.set(schwabLoginTarget ? 'pending-schwab:' + schwabLoginTarget : 'pending-schwab', 'schwab', created)
        }
        await schwabLogin().start()
        send(res, 200, { ok: true, ...schwabStatus() }); return
      }
      if (path === 'api/sources/schwab/login/status') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        send(res, 200, { ok: true, ...schwabStatus() }); return
      }
      if (path === 'api/sources/longbridge/mcp/exchange') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req))
        const { exchangeLongbridgeMcpCode } = await import('./lb-mcp.mjs')
        const { token } = await exchangeLongbridgeMcpCode(body.code, { endpoint: body.endpoint })
        // 一码一 Token：不落盘，由前端随 credentials 提交，经 vault 加密保存。
        send(res, 200, { ok: true, token })
        return
      }
      if (path === 'api/sources/sync-all') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        // sync-all 不需要请求体字段；读失败也不影响「同步全部」，仍然丢弃即可，
        // 但不能让读错误变成未捕获异常。
        await readBody(req).catch(() => '')
        const sources = sync.list().sources.filter(s => s.enabled)
        // 与单个同步相同的 inFlight 去重；不同连接器可以并行，失败逐条返回。
        // 同步后照单个 sources/sync 的行为补历史流水（尽力而为，不影响持仓结果）。
        const settled = await Promise.allSettled(sources.map(async (s) => {
          const result = await sync.sync(s.id)
          const accountId = result.account?.id || s.accountId
          const history = accountId ? await syncHistory(accountId) : {}
          return { ...result, ...history }
        }))
        send(res, 200, {
          ok: true,
          results: settled.map((r, i) => ({ id: sources[i].id, name: sources[i].name, ok: r.status === 'fulfilled', error: r.status === 'rejected' ? String(r.reason?.message || r.reason) : r.value?.historyError ?? null })),
          sources: sync.list().sources,
        })
        return
      }
      if (['api/sources/save','api/sources/sync','api/sources/remove','api/sources/connect'].includes(path)) {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req))
        if (path.endsWith('/connect') && body.account?.mode === 'existing') throw new OpError('bad-request','来源账户直接导入，无需绑定其他账户')
        const result = path.endsWith('/connect') ? await sync.connectSource(body.source,body.credentials) : path.endsWith('/save') ? sync.saveSource(body.source,body.credentials) : path.endsWith('/sync') ? await sync.sync(body.id) : sync.removeSource(body.id)
        // 导入或同步后自动把历史流水补到最新（无需选择区间）；流水失败不影响持仓结果。
        if (path.endsWith('/connect') || path.endsWith('/sync')) {
          const accountId = result.account?.id || sync.list().sources.find(s=>s.id===body.id)?.accountId
          if (accountId) Object.assign(result, await syncHistory(accountId))
        }
        send(res, 200, { ok: true, ...result }); return
      }
      if (path === 'api/accounts/sync') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req))
        // 别人的账户：同步要用 owner 自己的来源/凭据，B 无权触发（凭据不转移）→ 403。
        if (resolveSharedGrant(body.accountId)) { send(res, 403, { ok: false, error: { code: 'forbidden', message: '不能同步别人授权的账户（凭据不转移）' } }); return }
        const source = sync.list().sources.find(s=>s.accountId===body.accountId)
        if (!source) throw new OpError('bad-request','该账户是手动账户，没有可同步的来源')
        const result = await sync.sync(source.id)
        Object.assign(result, await syncHistory(body.accountId, { full: body.full === true }))
        send(res, 200, { ok: true, ...result }); return
      }
      // 银证转账深扫：首次全历史可能要几分钟；之后每次同步自动增量收尾。
      if (path === 'api/transfers/scan') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req))
        if (!body.accountId) throw new OpError('bad-request','缺少 accountId')
        if (resolveSharedGrant(body.accountId)) { send(res, 403, { ok: false, error: { code: 'forbidden', message: '不能扫描别人授权账户的转账（凭据不转移）' } }); return }
        send(res, 200, { ok: true, ...(await sync.scanThsTransfers(body.accountId, { maxRequests: body.maxRequests })) }); return
      }
      if (path === 'api/history/capabilities') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        send(res,200,{ok:true,...history.capabilities()});return
      }
      if (path === 'api/history/preview' || path === 'api/history/commit') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req,8*1024*1024))
        const result = path.endsWith('/preview') ? await history.preview(body) : history.commit(body)
        send(res,200,{ok:true,...result});return
      }
      if (path === 'api/model') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        send(res, 200, { ok: true, model: modelInfo(ctx) }); return
      }
      // 被授权人（B）切换「某条授权账户是否并入我的合并视图」（沿用 #7 includeInAggregate 语义）。
      if (path === 'api/shared/merge' && req.method === 'POST') {
        if (!grantsDir) { send(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } }); return }
        const body = await readJsonBody(req)
        try {
          const grant = await setGrantInclude(grantsDir, body.grantId, ownerId, body.includeInAggregate)
          if (!grant) { send(res, 404, { ok: false, error: { code: 'not-found', message: '授权不存在' } }); return }
          send(res, 200, { ok: true, grant })
        } catch (error) {
          send(res, error?.code === 'forbidden' ? 403 : 400, { ok: false, error: { code: error?.code || 'bad-request', message: String(error?.message || error) } })
        }
        return
      }
      if (['api/import/preview', 'api/chat', 'api/chat/apply'].includes(path)) {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req))
        const db = load()
        if (path === 'api/import/preview') { send(res, 200, { ok: true, ...previewImport(body, db) }); return }
        if (path === 'api/chat') { send(res, 200, { ok: true, ...await chatTurn(ctx, body, db) }); return }
        const applied = applyChatOps(db, body)
        save(applied.ledger)
        send(res, 200, { ok: true, ledger: applied.ledger, summary: summarize(applied.ledger), analysis: analyze(applied.ledger), result: applied.result }); return
      }
      if (path === 'api/op') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const text = await readBody(req)
        let req2
        try { req2 = JSON.parse(text) } catch { send(res, 400, { ok: false, error: { code: 'bad-json', message: '请求体不是合法 JSON' } }); return }
        const op = req2.op
        if (!op) { send(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 op' } }); return }
        const payload = { ...req2 }; delete payload.op
        // 跨用户写（可写授权）：请求里明确带了别人的 accountId，且本号并没有该账户、但持有一条
        // 指向它的可写授权——就按授权写 owner 的账本（只读授权则 403）。自己账本上的账户一律走原路径。
        const targetAccountId = payload.accountId || payload.account?.id || payload.holding?.accountId || payload.id
        if (grantsDir && targetAccountId) {
          const grant = resolveSharedGrant(targetAccountId)
          if (grant) { writeToShared(res, op, payload, targetAccountId, grant); return }
        }
        const db = load()
        try {
          const result = applyOp(db, op, payload)
          save(db)
          send(res, 200, { ok: true, op, result, ledger: db, summary: summarize(db), analysis: analyze(db) })
        } catch (error) {
          const code = error instanceof OpError ? error.code : 'internal'
          send(res, code === 'not-found' ? 404 : code === 'bad-request' ? 400 : 500, { ok: false, op, error: { code, message: error.message } })
        }
        return
      }
      // 手工录入辅助：按代码或公司名称查公开目录（东财 suggest），返回带资产类别的候选。
      // 「添加持仓」表单用它一键填入名称/市场/类别；与同步入库核验共用同一数据源。
      if (path === 'api/instruments/search') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        const q = String(url.searchParams.get('q') || '').trim()
        if (!q) { send(res, 200, { ok: true, candidates: [] }); return }
        const candidates = await searchCatalog(q, { timeoutMs: 15000 })
        send(res, 200, { ok: true, candidates })
        return
      }
      // 待确认标的重新核验：联网查公开目录，吻合则补齐维度并转「已核验」，
      // 不吻合则刷新候选。确认动作本身走 api/op 的 instrument.confirm。
      if (path === 'api/instruments/verify') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const body = JSON.parse(await readBody(req))
        if (typeof body.id !== 'string' || !body.id.trim()) throw new OpError('bad-request', '缺少标的 id')
        const { instrument, status } = await sync.verifyInstrument(body.id)
        const db = load()
        send(res, 200, { ok: true, instrument, status, ledger: db, summary: summarize(db), analysis: analyze(db) })
        return
      }
      if (path === 'api/instruments/pending') {
        if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
        send(res, 200, { ok: true, instruments: sync.pendingInstruments() })
        return
      }
      if (path === 'api/quotes/refresh') {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        const db = load()
        // 配了同花顺 Key 时，A股 / 场内基金现价优先走同花顺快照；港股 / 美股 / 场外
        // 净值仍走腾讯。Key 失效只影响现价来源，不影响刷新本身（腾讯照常回落）。
        const token = dataToken()
        const result = await refreshQuotes(db, token ? { ths: { token } } : {})
        if (result.updated) save(db)
        send(res, 200, { ok: true, ...result, summary: summarize(db), analysis: analyze(db) })
        return
      }
      res.writeHead(404); res.end('not found')
    } catch (error) {
      const code = error instanceof OpError ? error.code : error instanceof SyntaxError ? 'bad-json' : 'internal'
      const status = code === 'not-found' ? 404 : ['bad-request', 'bad-json'].includes(code) ? 400 : 500
      try { send(res, status, { ok: false, error: { code, message: String(error && error.message || error) } }) } catch { res.destroy() }
    }
  }

  return {
    handler,
    sync,
    history,
    // 读前刷新器：MCP 入口（mcp-ledger.mjs）经 router.refresh.ensureFresh 使用同一钩子。
    refresh,
    dispose() {
      while (disposers.length) {
        const dispose = disposers.pop()
        try { dispose() } catch { /* one broken lifecycle must not block the rest */ }
      }
    },
  }
}
