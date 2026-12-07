// The web UI, served by the standalone service (`GET /app`).
//
// Same interface the plugin shows — there is exactly one client.js. The plugin
// loads it through the Harness module loader; here we load that same file with a
// tiny standalone launcher: we define a shim `window.__ModuleLoader__.load` that
// runs client.js's factory with the global React (vendored UMD in /app/vendor/*),
// then mount the app's own page component with ReactDOM.
//
// Why this shape (cheapest after the repo's no-build reality):
//  - React/ReactDOM come from the already-vendored UMD files in brand/vendor/
//    (react 10.8 KB, react-dom 132 KB, ~143 KB raw). No new dependency, no bundler,
//    no node_modules react. The browser caches them between visits.
//  - client.js is served as-is (no copy). The only transform is a one-line, exact
//    string anchor that also assigns `window.__WealthApp = PortfolioPage`, so the
//    launcher can mount the page directly. The plugin path is unaffected because
//    the original snippet is left in place (the assignment is prepended).
//
// Auth: the page exchanges the service token for an httpOnly session cookie once
// (POST /app/session, bearer token in the body — never the URL, never logged),
// then every /portfolio/api/* call carries the cookie. The token itself is not
// persisted in the browser.
import { readFileSync } from 'node:fs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

// Expose the app's own page component on window without touching plugin behaviour.
// client.js ends its factory with this exact indentation of `return {\n      inject: ['slots'],`;
// we prepend `window.__WealthApp = PortfolioPage` so the launcher can ReactDOM.mount it.
export const PAGE_EXPORT_ANCHOR = "return {\n      inject: ['slots'],"
export const PAGE_EXPORT_REPLACEMENT = "window.__WealthApp = PortfolioPage\n    return {\n      inject: ['slots'],"

export function withStandaloneExport(source) {
  // client.js may be checked out with LF or CRLF (`core.autocrlf` on Windows).
  // Match either, and mirror the incoming newline style in the replacement.
  const crlf = source.includes("return {\r\n      inject: ['slots'],")
  const anchor = crlf ? "return {\r\n      inject: ['slots']," : PAGE_EXPORT_ANCHOR
  if (!source.includes(anchor)) {
    // Loud, not silent: if client.js changes shape we must not serve a page that
    // can't mount. The plugin copy is untouched either way.
    throw new Error('web-app: client.js page-export anchor not found — update PAGE_EXPORT_ANCHOR')
  }
  const replacement = crlf ? PAGE_EXPORT_REPLACEMENT.replace(/\n/g, '\r\n') : PAGE_EXPORT_REPLACEMENT
  return source.replace(anchor, replacement)
}

// The minimal HTML shell. No Harness module loader beyond the shim below, no
// external CDN. The document reset is here; client.js injects its own stylesheet.
export function renderAppShell() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>资产账本</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body,#root{margin:0;height:100%;background:#f7f8fb}*{box-sizing:border-box}button,input,select,textarea{font:inherit}</style>
</head>
<body><div id="root"></div>
<script src="/app/vendor/react.js"></script>
<script src="/app/vendor/react-dom.js"></script>
<script>
// Same contract the Harness provides: run the client factory with global React.
window.__ModuleLoader__ = { load: function (plugin) { return plugin.factory(function () { return window.React }) } }
</script>
<script src="/app/client.js"></script>
<script>
// Mount the page directly. If the session cookie isn't valid yet, show the token
// login (GET /app/login); otherwise mount now.
(function () {
  var mounted = false
  function boot() {
    if (mounted || typeof window.__WealthApp !== 'function') return
    mounted = true
    ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(window.__WealthApp))
  }
  fetch('/portfolio/api/state', { headers: { accept: 'application/json' } })
    .then(function (r) { if (r.status === 401) { location.replace('/app/login') } else { boot() } })
    .catch(function () { boot() })
})()
</script>
</body></html>`
}

// The login page. The token is typed/pasted once, POSTed to /app/session, and
// the browser receives an httpOnly cookie — the token never enters the URL or
// browser storage.
const LOGIN_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>资产账本 · 登录</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;max-width:460px;margin:12vh auto;padding:0 22px;color:#17233a;line-height:1.6}
h1{font-size:19px;margin:0 0 6px}.sub{color:#6b7785;margin:0 0 20px;font-size:13px}
label{display:block;font-size:12px;font-weight:650;color:#475569;margin:0 0 6px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:13px;font-family:ui-monospace,Menlo,monospace}
button{margin-top:14px;width:100%;padding:10px 14px;border:0;border-radius:10px;background:#3b6fe0;color:#fff;font-weight:650;font-size:13px;cursor:pointer}
button:disabled{opacity:.6;cursor:default}.err{color:#c0392b;font-size:12.5px;margin-top:12px;min-height:18px}
.note{margin-top:20px;color:#94a3b8;font-size:11.5px;line-height:1.7}code{background:#f1f5f9;padding:1px 5px;border-radius:4px}</style></head>
<body><h1>资产账本</h1><p class="sub">粘贴本机服务令牌以打开界面。</p>
<form id="f"><label for="tok">服务令牌（<code>service.token</code>）</label>
<input id="tok" type="password" autocomplete="off" spellcheck="false" placeholder="64 位十六进制令牌">
<button id="b" type="submit">打开资产账本</button><div class="err" id="e"></div></form>
<p class="note">令牌仅用于向本机服务换取一个 httpOnly 会话 Cookie，不会写入网址或被保存到浏览器存储。令牌文件在数据目录：<code>~/.dsh/data/dsh-portfolio/service.token</code>。</p>
<script>
var f = document.getElementById('f'), e = document.getElementById('e'), b = document.getElementById('b')
f.addEventListener('submit', function (ev) {
  ev.preventDefault(); e.textContent = ''; b.disabled = true
  var token = document.getElementById('tok').value.trim()
  fetch('/app/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: token }) })
    .then(function (r) { return r.json().then(function (d) { return { ok: r.ok && d.ok, d: d } }) })
    .then(function (res) { if (res.ok) { location.replace('/app') } else { e.textContent = (res.d && res.d.error && res.d.error.message) || '令牌无效'; b.disabled = false } })
    .catch(function () { e.textContent = '无法连接本机服务'; b.disabled = false })
})
</script></body></html>`

// ---------------------------------------------------------------------------
// Session store: short-lived httpOnly bearer sessions backed by the service token.
// ---------------------------------------------------------------------------
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
export const SESSION_COOKIE = 'wealth_session'

export function createSessionStore({ ttlMs = SESSION_TTL_MS, now = () => Date.now() } = {}) {
  const sessions = new Map() // token -> expiresAt
  const purge = () => { const t = now(); for (const [k, exp] of sessions) if (exp <= t) sessions.delete(k) }
  return {
    // Issue a fresh opaque session id, valid for ttlMs from now.
    issue() {
      purge()
      const id = randomBytes(24).toString('hex')
      sessions.set(id, now() + ttlMs)
      return { id, maxAgeSec: Math.floor(ttlMs / 1000) }
    },
    // Is this session id currently valid? A fixed window keeps revocation predictable.
    valid(id) {
      if (typeof id !== 'string' || id.length !== 48) return false
      purge()
      const exp = sessions.get(id)
      if (!exp) return false
      return exp > now()
    },
    size() { purge(); return sessions.size },
  }
}

export function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    if (k) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()) } catch { out[k] = part.slice(i + 1).trim() } }
  }
  return out
}

// Read a small JSON body ({ token }). Capped at 4 KB — it only ever holds a token.
function readTokenBody(req) {
  return new Promise((resolve) => {
    let size = 0
    const chunks = []
    let settled = false
    const done = (v) => { if (!settled) { settled = true; resolve(v) } }
    req.on('data', (c) => {
      if (settled) return
      size += c.length
      if (size > 4096) { done({}); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (settled) return
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text.trim() ? JSON.parse(text) : {})
      } catch { resolve({}) }
    })
    req.on('error', () => done({}))
  })
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store', ...extraHeaders })
  res.end(body)
}

function writeText(res, status, type, text) {
  const body = Buffer.from(text)
  res.writeHead(status, { 'content-type': type, 'content-length': String(body.length), 'cache-control': 'no-store' })
  res.end(body)
}

function writeJs(res, text) {
  const body = Buffer.from(text)
  // Vendor files are immutable; let the browser cache them.
  res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'public, max-age=86400' })
  res.end(body)
}

/**
 * Build the /app handler. Returns `{ handle, sessions, getClient }`.
 * opts:
 *   - verifyToken(bearerHeader): (string) => boolean — the service's constant-time bearer check
 *   - root: repo root (defaults to this module's directory) for client.js + brand/vendor/*
 *   - clientSource: optional string override (tests)
 *
 * Routes (relative to `/app`, the service strips the prefix):
 *   GET  /app, /app/          → app shell HTML (public)
 *   GET  /app/login           → token login HTML (public)
 *   GET  /app/client.js       → transformed client (public: UI code)
 *   GET  /app/vendor/react.js, react-dom.js → vendored UMD (public assets)
 *   POST /app/session         → trade token for an httpOnly session cookie
 */
export function createWebApp({ verifyToken, root, clientSource } = {}) {
  const base = root || dirname(fileURLToPath(import.meta.url))
  const sessions = createSessionStore()
  // Cache the transformed client; it never changes within a process lifetime.
  let cachedClient = null
  const getClient = () => {
    if (!cachedClient) {
      const raw = clientSource != null ? clientSource : readFileSync(join(base, 'client.js'), 'utf8')
      cachedClient = withStandaloneExport(raw)
    }
    return cachedClient
  }
  const readVendor = (name) => readFileSync(join(base, 'brand', 'vendor', name))

  async function handle(req, res) {
    let url
    try { url = new URL(req.url || '/', 'http://app.local') } catch { res.writeHead(400); res.end(); return }
    let sub = url.pathname.replace(/^\/app\/?/, '')
    if (sub === '') sub = '_'
    const method = req.method || 'GET'

    // --- public static assets ---
    if (sub === '_' || sub === 'index.html') {
      if (method !== 'GET') { res.writeHead(405); res.end(); return }
      writeText(res, 200, 'text/html; charset=utf-8', renderAppShell()); return
    }
    if (sub === 'login') {
      if (method !== 'GET') { res.writeHead(405); res.end(); return }
      writeText(res, 200, 'text/html; charset=utf-8', LOGIN_PAGE); return
    }
    if (sub === 'client.js') {
      if (method !== 'GET') { res.writeHead(405); res.end(); return }
      writeText(res, 200, 'application/javascript; charset=utf-8', getClient()); return
    }
    if (sub === 'vendor/react.js') { writeJs(res, readVendor('react.js')); return }
    if (sub === 'vendor/react-dom.js') { writeJs(res, readVendor('react-dom.js')); return }

    // --- token → session exchange ---
    if (sub === 'session') {
      if (method !== 'POST') { res.writeHead(405); res.end(); return }
      const body = await readTokenBody(req)
      const presented = typeof body.token === 'string' ? body.token.trim() : ''
      // Reuse the service's constant-time bearer comparison via verifyToken("Bearer …").
      const ok = presented && verifyToken && verifyToken('Bearer ' + presented)
      if (!ok) { sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: '令牌无效' } }); return }
      const { id, maxAgeSec } = sessions.issue()
      // httpOnly + SameSite=Strict; Secure omitted because the service is http on loopback.
      sendJson(res, 200, { ok: true }, {
        'set-cookie': `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`,
      })
      return
    }

    sendJson(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } })
  }

  return { handle, sessions, getClient }
}

// Does this request carry a currently-valid session cookie? Used by service.mjs
// to let a browser's /portfolio/api/* calls through without a Bearer header.
export function sessionValid(sessions, req) {
  const cookies = parseCookies(req.headers.cookie)
  return sessions.valid(cookies[SESSION_COOKIE])
}
