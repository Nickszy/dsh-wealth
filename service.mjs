// The standalone core service: `dsh-wealth serve`.
//
// One Node process that owns the ledger. It mounts the exact route table the
// plugin uses (core-routes.mjs), runs the timed sync itself, and is the only
// writer while it is up (it holds the cross-process write lock for its lifetime).
// Listens on 127.0.0.1 only; every data route needs the bearer token.
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR, load as loadDir, summarize, OpError } from './store.mjs'
import { createPortfolioRouter } from './core-routes.mjs'
import { startAutoSync } from './auto-sync.mjs'
import { acquireLedgerLock, releaseLedgerLock, installWriteGuard, startLockHeartbeat } from './ledger-lock.mjs'
import { DEFAULT_PORT } from './core-client.mjs'
import { createLedgerMcpHandler } from './mcp-ledger.mjs'
import { createWebApp } from './web-app.mjs'
import { createUserStore, createUserSessionStore, sessionUser } from './users.mjs'
import { userDataDir, DEFAULT_OWNER_ID } from './tenancy.mjs'
import { createGrant, revokeGrant, listGrantsForOwner, listGrantsForGrantee, isActive } from './grants.mjs'
import { readAudit } from './audit.mjs'

const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '0.0.0' }
})()

const TOKEN_FILE = 'service.token'
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

// Read or create the bearer token in the data dir (0600). Never logged.
export function loadOrCreateServiceToken(dir = DATA_DIR) {
  const file = join(dir, TOKEN_FILE)
  if (existsSync(file)) {
    const token = readFileSync(file, 'utf8').trim()
    if (token) return token
  }
  mkdirSync(dir, { recursive: true })
  const token = randomBytes(32).toString('hex')
  writeFileSync(file, token, { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch { /* Windows: inherits the data dir's ACL */ }
  return token
}

function tokenMatches(header, token) {
  const raw = String(header || '')
  const bearer = raw.startsWith('Bearer ') ? raw.slice(7).trim() : ''
  if (!bearer || bearer.length !== token.length) return false
  // Constant-time compare without a length-dependent early exit.
  let diff = 0
  for (let i = 0; i < token.length; i++) diff |= bearer.charCodeAt(i) ^ token.charCodeAt(i)
  return diff === 0
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store', ...extraHeaders })
  res.end(body)
}

// Small JSON body reader for the service-level (cross-user) endpoints.
function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }
    req.on('data', (c) => {
      if (settled) return
      size += c.length
      if (size > limit) { done({}); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => { if (settled) return; try { const t = Buffer.concat(chunks).toString('utf8'); done(t.trim() ? JSON.parse(t) : {}) } catch { done({}) } })
    req.on('error', () => done({}))
  })
}

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

// Minimal read-only status page. No amounts, no holdings, no token — only whether
// the service is alive and how fresh the data is. Real data stays behind the token.
function statusPage(router, dir = DATA_DIR) {
  let ledger = { updatedAt: null, accounts: [], holdings: [], trades: [], historyEvents: [] }
  try { ledger = loadDir(dir) } catch { /* unreadable ledger: still show the service is up */ }
  let sources = []
  try { sources = router.sync.list().sources } catch { /* sources.json may be absent */ }
  const rows = sources.map((s) => `<tr><td>${escapeHtml(s.name || s.id)}</td><td>${escapeHtml(s.lastStatus || '未同步')}</td><td>${escapeHtml(s.lastSuccessAt || '—')}</td></tr>`).join('')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>dsh-wealth 服务</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;max-width:720px;margin:48px auto;padding:0 20px;color:#17233a;line-height:1.5}
h1{font-size:20px;margin:0 0 4px}.sub{color:#6b7785;margin:0 0 24px}
dl{display:grid;grid-template-columns:auto 1fr;gap:8px 20px;margin:0 0 24px}dt{color:#6b7785}dd{margin:0;font-variant-numeric:tabular-nums}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #e6e9ef}th{color:#6b7785;font-weight:500}
.note{margin-top:28px;color:#8a94a1;font-size:12.5px}code{background:#f3f5f8;padding:1px 5px;border-radius:4px}</style></head>
<body><h1>dsh-wealth 本机服务</h1><p class="sub">核心账本服务正在运行。此页只读，不含任何持仓或金额。</p>
<dl><dt>版本</dt><dd>${escapeHtml(VERSION)}</dd><dt>监听</dt><dd>127.0.0.1（回环）</dd>
<dt>账本更新时间</dt><dd>${escapeHtml(ledger.updatedAt || '尚未写入')}</dd>
<dt>账户 / 持仓 / 流水</dt><dd>${ledger.accounts.length} / ${ledger.holdings.length} / ${(ledger.trades.length + (ledger.historyEvents || []).length)}</dd></dl>
<h2 style="font-size:15px">来源同步状态</h2>
${sources.length ? `<table><thead><tr><th>来源</th><th>状态</th><th>上次成功</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="sub">还没有配置来源。</p>'}
<p class="note">数据与写操作走 <code>/portfolio/api/*</code>，需要 <code>service.token</code> 里的 Bearer 令牌。</p></body></html>`
}

/**
 * Start the service. Resolves once it is listening.
 * options: { port, host, config, dataDir, mcpHandler }
 */
export async function startService(options = {}) {
  const port = Number(options.port ?? process.env.DSH_WEALTH_PORT ?? DEFAULT_PORT)
  const host = options.host || '127.0.0.1'
  const startedAt = Date.now()
  const root = options.dataDir || DATA_DIR

  // The service is the single writer: hold the ledger lock for its whole life.
  // (One process owns every user's ledger; the guard is process-wide.)
  const lock = await acquireLedgerLock({ owner: 'service', waitMs: 30_000 })
  installWriteGuard(lock)
  const heartbeat = startLockHeartbeat(lock)

  const ctx = options.ctx || { get: () => null }
  // 多用户：每个用户一个 router，绑定到自己的数据目录（默认用户 = 根目录）。
  // router 首次被访问时惰性构建并启动它自己的定时同步；关闭时统一 dispose。
  const baseConfig = options.config || {}
  const routers = new Map() // userId -> { router, autoSync }
  const autoSyncs = new Set()
  const routerFor = (userId) => {
    let entry = routers.get(userId)
    if (!entry) {
      const dir = userDataDir(root, userId)
      const router = createPortfolioRouter({ ctx, config: { ...baseConfig, dataDir: dir, ownerId: userId, grantsDir: root, userDataDirOf: (oid) => userDataDir(root, oid) } })
      const autoSync = startAutoSync({ sync: router.sync, history: router.history, load: () => loadDir(dir) })
      autoSyncs.add(autoSync)
      entry = { router, autoSync }
      routers.set(userId, entry)
    }
    return entry.router
  }
  // 预建默认用户：与今天一致——服务启动即有一个可用账本，定时同步照旧跑。
  const ownerRouter = routerFor(DEFAULT_OWNER_ID)

  // 本地账号与会话。首次启动没有用户时写入默认用户（历史数据归它所有，不搬文件）。
  const userStore = createUserStore(root)
  try { userStore.ensureDefaultOwner() } catch { /* 只读磁盘：仍可用令牌进入 */ }
  const sessions = createUserSessionStore()

  // 只读 MCP 入口：绑定默认用户账本（令牌身份），挂在同一端口（见 mcp-ledger.mjs）。
  const mcpHandler = options.mcpHandler || createLedgerMcpHandler({ router: ownerRouter })

  const token = loadOrCreateServiceToken(options.dataDir || DATA_DIR)
  const isToken = (req) => tokenMatches(req.headers.authorization, token)

  // The web UI (standalone app) is served from this service too. It is the exact
  // same client.js the plugin loads; /app/vendor/* serves the vendored React UMD.
  // Two login paths (service token → default user; username+password → local
  // account) both mint an httpOnly session cookie (see web-app.mjs).
  const app = createWebApp({
    verifyToken: (header) => tokenMatches(header, token),
    userStore,
    sessions,
    defaultUserId: DEFAULT_OWNER_ID,
  })

  // Resolve the acting identity for a request: a valid bearer token is always the
  // default owner; otherwise the session cookie's user. Returns null when neither.
  const identityOf = (req) => (isToken(req) ? DEFAULT_OWNER_ID : sessionUser(sessions, req))

  const server = createServer((req, res) => {
    const remote = req.socket?.remoteAddress || ''
    if (!LOOPBACK.has(remote)) { sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'only loopback clients' } }); return }
    const path = (() => { try { return new URL(req.url || '/', 'http://127.0.0.1').pathname } catch { return '' } })()
    // Public-on-loopback: liveness only. Carries no ledger data.
    if (path === '/api/health') { sendJson(res, 200, { ok: true, version: VERSION, uptimeSec: Math.floor((Date.now() - startedAt) / 1000), pid: process.pid }); return }
    if (path === '/' || path === '/index.html') {
      const body = Buffer.from(statusPage(ownerRouter, root))
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store' })
      res.end(body); return
    }
    // Standalone web UI: shell/login/client/vendor assets + the login→session
    // exchange. Public on loopback like the status page — the real data behind it
    // still needs a session cookie (an opaque, server-minted one, owned by a user).
    if (path === '/app' || path.startsWith('/app/')) {
      Promise.resolve(app.handle(req, res)).catch(() => {
        try { if (!res.headersSent) sendJson(res, 500, { ok: false, error: { code: 'internal', message: 'app error' } }); else res.destroy() } catch { /* ignore */ }
      })
      return
    }
    // Everything else needs an identity — a Bearer token (default owner) or a valid
    // session cookie (a specific user).
    const userId = identityOf(req)
    if (!userId) {
      sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: '缺少或错误的 Bearer 令牌' } })
      return
    }
    // 当前登录身份（前端据此决定是否显示「成员」「共享」「审计」区块）。
    if (path === '/api/me') {
      const me = userStore.findById(userId)
      sendJson(res, 200, { ok: true, user: me ? { id: me.id, username: me.username, displayName: me.displayName || me.username, isDefault: !!me.isDefault } : { id: userId, username: userId, isDefault: userId === DEFAULT_OWNER_ID } })
      return
    }
    // --- 多用户账户管理：仅默认账户（令牌身份）可建号 / 改口令 / 列用户 ---
    if (path === '/api/users' || path.startsWith('/api/users/')) {
      if (userId !== DEFAULT_OWNER_ID) { sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: '仅默认账户可管理本地用户' } }); return }
      const run = async () => {
        if (path === '/api/users') {
          if (req.method === 'GET') { sendJson(res, 200, { ok: true, users: userStore.list() }); return }
          if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
          const body = await readJson(req)
          try {
            const user = userStore.createUser({ username: body.username, password: body.password, displayName: body.displayName })
            sendJson(res, 200, { ok: true, user })
          } catch (error) {
            const msg = String(error?.message || error)
            sendJson(res, /已存在/.test(msg) ? 409 : 400, { ok: false, error: { code: 'bad-request', message: msg } })
          }
          return
        }
        // /api/users/<id>/password
        const m = /^\/api\/users\/([^/]+)\/password$/.exec(path)
        if (m && req.method === 'POST') {
          const body = await readJson(req)
          try { const user = userStore.setPassword(decodeURIComponent(m[1]), body.password); sendJson(res, 200, { ok: true, user }) }
          catch (error) { sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: String(error?.message || error) } }) }
          return
        }
        sendJson(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } })
      }
      Promise.resolve(run()).catch((error) => { try { sendJson(res, 500, { ok: false, error: { code: 'internal', message: String(error?.message || error) } }) } catch { res.destroy() } })
      return
    }
    // --- 授权管理（事项 46）--- owner 才能建/撤自己账户的授权；grantee 可列「授给我的」。
    if (path === '/api/grants' || path === '/api/grants/incoming' || path.startsWith('/api/grants/')) {
      const run = async () => {
        // GET /api/grants：我授出的；GET /api/grants/incoming：授给我的。
        if (req.method === 'GET') {
          if (path === '/api/grants/incoming') { const incoming = listGrantsForGrantee(root, userId).map((g) => ({ ...g, active: isActive(g) })); sendJson(res, 200, { ok: true, grants: incoming }); return }
          if (path === '/api/grants') { const granted = listGrantsForOwner(root, userId).map((g) => ({ ...g, active: isActive(g) })); sendJson(res, 200, { ok: true, grants: granted }); return }
          sendJson(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } }); return
        }
        // POST /api/grants：建授权（owner 把自己名下某账户授给某人）。
        if (req.method === 'POST' && path === '/api/grants') {
          const body = await readJson(req)
          const grantee = body.granteeId ? userStore.findById(String(body.granteeId)) : body.grantee ? userStore.findByUsername(String(body.grantee)) : null
          if (!grantee) { sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '被授权用户不存在' } }); return }
          if (grantee.id === userId) { sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '不能授权给自己' } }); return }
          // accountId 必须属于 owner（读 owner 自己的账本核对）。
          let accounts = []
          try { accounts = loadDir(userDataDir(root, userId)).accounts || [] } catch { accounts = [] }
          const accountId = String(body.accountId || '')
          if (!accounts.some((a) => a.id === accountId)) { sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '只能授权自己名下的账户' } }); return }
          try {
            const grant = await createGrant(root, { ownerId: userId, granteeId: grantee.id, accountId, from: body.from, to: body.to, readOnly: body.readOnly, expiresAt: body.expiresAt, includeInAggregate: body.includeInAggregate, note: body.note })
            sendJson(res, 200, { ok: true, grant })
          } catch (error) { sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: String(error?.message || error) } }) }
          return
        }
        // POST /api/grants/:id/revoke：撤授权（幂等，仅 owner 能撤自己授出的）。
        const m = /^\/api\/grants\/([^/]+)\/revoke$/.exec(path)
        if (m && req.method === 'POST') {
          try {
            const grant = await revokeGrant(root, decodeURIComponent(m[1]), userId)
            if (!grant) { sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '授权不存在' } }); return }
            sendJson(res, 200, { ok: true, grant })
          } catch (error) {
            const code = error?.code === 'forbidden' ? 403 : 400
            sendJson(res, code, { ok: false, error: { code: error?.code || 'bad-request', message: String(error?.message || error) } })
          }
          return
        }
        sendJson(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } })
      }
      Promise.resolve(run()).catch((error) => { try { sendJson(res, 500, { ok: false, error: { code: 'internal', message: String(error?.message || error) } }) } catch { res.destroy() } })
      return
    }
    // --- 审计（事项 46）：owner 查自己账户被谁访问。分页 ?limit&offset，可按 ?accountId 过滤。
    if (path === '/api/audit') {
      if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
      const q = new URL(req.url || '/', 'http://127.0.0.1').searchParams
      const limit = Math.min(500, Math.max(1, Number(q.get('limit')) || 50))
      const offset = Math.max(0, Number(q.get('offset')) || 0)
      const accountId = q.get('accountId') || undefined
      const result = readAudit(root, { ownerId: userId, accountId, limit, offset })
      sendJson(res, 200, { ok: true, entries: result.entries, total: result.total, limit, offset })
      return
    }
    // Read-only MCP is bound to the default owner's ledger; only the owner may use it.
    if (mcpHandler && path === '/mcp') {
      if (userId !== DEFAULT_OWNER_ID) { sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'MCP 仅默认账户可用' } }); return }
      Promise.resolve(mcpHandler(req, res)).catch(() => { try { res.destroy() } catch { /* ignore */ } }); return
    }
    if (path === '/portfolio' || path.startsWith('/portfolio/')) {
      const router = routerFor(userId)
      Promise.resolve(router.handler(req, res)).catch((error) => {
        const code = error instanceof OpError ? error.code : 'internal'
        try { sendJson(res, code === 'bad-request' ? 400 : 500, { ok: false, error: { code, message: String(error?.message || error) } }) } catch { res.destroy() }
      })
      return
    }
    sendJson(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => { server.off('error', reject); resolve() })
  })
  const actualPort = server.address().port

  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    for (const autoSync of autoSyncs) { try { autoSync.stop() } catch { /* best effort */ } }
    for (const { router } of routers.values()) { try { router.dispose() } catch { /* best effort */ } }
    await new Promise((resolve) => server.close(() => resolve()))
    clearInterval(heartbeat)
    installWriteGuard(null)
    releaseLedgerLock(lock)
  }

  // `router` / `sessions` / `users` are exposed for tests and tooling; `router` is
  // the default owner's router (the primary ledger the token addresses).
  return { server, port: actualPort, host, token, router: ownerRouter, routerFor, sessions, users: userStore, close }
}
