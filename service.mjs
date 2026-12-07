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
import { DATA_DIR, load, summarize, OpError } from './store.mjs'
import { createPortfolioRouter } from './core-routes.mjs'
import { startAutoSync } from './auto-sync.mjs'
import { acquireLedgerLock, releaseLedgerLock, installWriteGuard, startLockHeartbeat } from './ledger-lock.mjs'
import { DEFAULT_PORT } from './core-client.mjs'
import { createLedgerMcpHandler } from './mcp-ledger.mjs'
import { createWebApp, sessionValid } from './web-app.mjs'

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

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

// Minimal read-only status page. No amounts, no holdings, no token — only whether
// the service is alive and how fresh the data is. Real data stays behind the token.
function statusPage(router) {
  let ledger = { updatedAt: null, accounts: [], holdings: [], trades: [], historyEvents: [] }
  try { ledger = load() } catch { /* unreadable ledger: still show the service is up */ }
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

  // The service is the single writer: hold the ledger lock for its whole life.
  const lock = await acquireLedgerLock({ owner: 'service', waitMs: 30_000 })
  installWriteGuard(lock)
  const heartbeat = startLockHeartbeat(lock)

  const ctx = options.ctx || { get: () => null }
  const router = createPortfolioRouter({ ctx, config: options.config || {} })
  const autoSync = startAutoSync({ sync: router.sync, history: router.history })
  // 只读 MCP 入口：挂在同一端口、同一令牌下（见 mcp-ledger.mjs）。
  const mcpHandler = options.mcpHandler || createLedgerMcpHandler({ router })

  const token = loadOrCreateServiceToken(options.dataDir || DATA_DIR)

  // The web UI (standalone app) is served from this service too. It is the exact
  // same client.js the plugin loads; /app/vendor/* serves the vendored React UMD.
  // The browser authenticates with an httpOnly session cookie (see web-app.mjs),
  // the bearer token is only used once to mint it.
  const app = createWebApp({ verifyToken: (header) => tokenMatches(header, token) })

  const server = createServer((req, res) => {
    const remote = req.socket?.remoteAddress || ''
    if (!LOOPBACK.has(remote)) { sendJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'only loopback clients' } }); return }
    const path = (() => { try { return new URL(req.url || '/', 'http://127.0.0.1').pathname } catch { return '' } })()
    // Public-on-loopback: liveness only. Carries no ledger data.
    if (path === '/api/health') { sendJson(res, 200, { ok: true, version: VERSION, uptimeSec: Math.floor((Date.now() - startedAt) / 1000), pid: process.pid }); return }
    if (path === '/' || path === '/index.html') {
      const body = Buffer.from(statusPage(router))
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store' })
      res.end(body); return
    }
    // Standalone web UI: shell/login/client/vendor assets + the token→session
    // exchange. Public on loopback like the status page — the real data behind it
    // still needs a session cookie (an opaque, server-minted one).
    if (path === '/app' || path.startsWith('/app/')) {
      Promise.resolve(app.handle(req, res)).catch(() => {
        try { if (!res.headersSent) sendJson(res, 500, { ok: false, error: { code: 'internal', message: 'app error' } }); else res.destroy() } catch { /* ignore */ }
      })
      return
    }
    // Everything else needs the token — a Bearer header, or (for the browser UI)
    // a valid session cookie minted from that token.
    if (!tokenMatches(req.headers.authorization, token) && !sessionValid(app.sessions, req)) {
      sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: '缺少或错误的 Bearer 令牌' } })
      return
    }
    if (mcpHandler && path === '/mcp') { Promise.resolve(mcpHandler(req, res)).catch(() => { try { res.destroy() } catch { /* ignore */ } }); return }
    if (path === '/portfolio' || path.startsWith('/portfolio/')) {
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
    autoSync.stop()
    try { router.dispose() } catch { /* best effort */ }
    await new Promise((resolve) => server.close(() => resolve()))
    clearInterval(heartbeat)
    installWriteGuard(null)
    releaseLedgerLock(lock)
  }

  return { server, port: actualPort, host, token, router, close }
}
