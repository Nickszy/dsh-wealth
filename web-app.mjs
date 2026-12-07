// The web UI, served by the standalone service (`GET /app`).
//
// Same interface the plugin shows — there is exactly one client.js. The plugin
// loads it through the Harness module loader; here we load that same file with a
// tiny standalone launcher: we define a shim `window.__ModuleLoader__.load` that
// runs client.js's factory with the global React (vendored UMD in /app/vendor/*),
// then mount the app's own page component with ReactDOM.
//
// 多用户（事项 45）：登录支持两种入口——
//   1) 默认用户（历史数据所有者）：粘贴 service.token（Bearer）进入，与今天一致，
//      单人使用时零额外负担；
//   2) 其他本地用户：用户名 + 口令登录。
// 两者都换成一个 httpOnly 会话 Cookie，会话「属于某个用户」，服务据此选择数据目录。
// 令牌/口令只在 POST 体里出现一次，从不进 URL、不进浏览器存储、不进日志。
import { readFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { parseCookies, SESSION_COOKIE } from './users.mjs'

export { SESSION_COOKIE }

// Expose the app's own page component on window without touching plugin behaviour.
export const PAGE_EXPORT_ANCHOR = "return {\n      inject: ['slots'],"
export const PAGE_EXPORT_REPLACEMENT = "window.__WealthApp = PortfolioPage\n    return {\n      inject: ['slots'],"

export function withStandaloneExport(source) {
  const crlf = source.includes("return {\r\n      inject: ['slots'],")
  const anchor = crlf ? "return {\r\n      inject: ['slots']," : PAGE_EXPORT_ANCHOR
  if (!source.includes(anchor)) {
    throw new Error('web-app: client.js page-export anchor not found — update PAGE_EXPORT_ANCHOR')
  }
  const replacement = crlf ? PAGE_EXPORT_REPLACEMENT.replace(/\n/g, '\r\n') : PAGE_EXPORT_REPLACEMENT
  return source.replace(anchor, replacement)
}

// The minimal HTML shell. No external CDN. If the session cookie isn't valid yet,
// the boot redirects to the login page; otherwise it mounts the app.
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
window.__ModuleLoader__ = { load: function (plugin) { return plugin.factory(function () { return window.React }) } }
</script>
<script src="/app/client.js"></script>
<script>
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

// The login page. Two entry points on one form: username + password for a local
// account, or a service token for the default (first) user. Both POST to
// /app/session and receive an httpOnly cookie.
const LOGIN_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>资产账本 · 登录</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;max-width:460px;margin:10vh auto;padding:0 22px;color:#17233a;line-height:1.6}
h1{font-size:19px;margin:0 0 6px}.sub{color:#6b7785;margin:0 0 20px;font-size:13px}
label{display:block;font-size:12px;font-weight:650;color:#475569;margin:12px 0 6px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:13px}
input.mono{font-family:ui-monospace,Menlo,monospace}
button{margin-top:16px;width:100%;padding:10px 14px;border:0;border-radius:10px;background:#3b6fe0;color:#fff;font-weight:650;font-size:13px;cursor:pointer}
button:disabled{opacity:.6;cursor:default}.err{color:#c0392b;font-size:12.5px;margin-top:12px;min-height:18px}
hr{border:0;border-top:1px solid #e6e9ef;margin:22px 0 4px}
.note{margin-top:14px;color:#94a3b8;font-size:11.5px;line-height:1.7}code{background:#f1f5f9;padding:1px 5px;border-radius:4px}
.mode{font-size:11.5px;color:#6b7785;margin-top:6px}</style></head>
<body><h1>资产账本</h1><p class="sub">本机账本 · 登录你的账户。</p>
<form id="f">
  <label for="u">用户名</label>
  <input id="u" type="text" autocomplete="username" spellcheck="false" placeholder="默认账户可用 owner">
  <label for="p">口令</label>
  <input id="p" type="password" autocomplete="current-password" placeholder="输入口令">
  <button id="b" type="submit">登录</button>
  <div class="err" id="e"></div>
</form>
<hr>
<form id="tf">
  <label for="tok">或用服务令牌进入（默认账户）</label>
  <input id="tok" type="password" autocomplete="off" spellcheck="false" class="mono" placeholder="service.token（64 位十六进制）">
  <button id="tb" type="submit">用令牌打开</button>
  <div class="err" id="te"></div>
</form>
<p class="note">口令仅用于本机校验（scrypt 加盐哈希），登录后换成一个 httpOnly 会话 Cookie，不会写入网址或被保存到浏览器存储。令牌文件在数据目录：<code>~/.dsh/data/dsh-portfolio/service.token</code>。</p>
<script>
function wire(formId, errId, btnId, build) {
  var f = document.getElementById(formId), e = document.getElementById(errId), b = document.getElementById(btnId)
  f.addEventListener('submit', function (ev) {
    ev.preventDefault(); e.textContent = ''; b.disabled = true
    fetch('/app/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(build()) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok && d.ok, d: d } }) })
      .then(function (res) { if (res.ok) { location.replace('/app') } else { e.textContent = (res.d && res.d.error && res.d.error.message) || '登录失败'; b.disabled = false } })
      .catch(function () { e.textContent = '无法连接本机服务'; b.disabled = false })
  })
}
wire('f', 'e', 'b', function () { return { username: document.getElementById('u').value.trim(), password: document.getElementById('p').value } })
wire('tf', 'te', 'tb', function () { return { token: document.getElementById('tok').value.trim() } })
</script></body></html>`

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
  res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'public, max-age=86400' })
  res.end(body)
}

// Read a small JSON body. Capped at 4 KB — it only ever holds a token or {username,password}.
function readSmallBody(req) {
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

/**
 * Build the /app handler. Returns `{ handle, sessions, getClient }`.
 * opts:
 *   - verifyToken(bearerHeader): (string) => boolean — the service's constant-time bearer check
 *   - userStore: createUserStore(...) — local accounts (username+password)
 *   - sessions: createUserSessionStore(...) — sessionId -> userId
 *   - defaultUserId: id of the user the service token authenticates as
 *   - root: repo root (defaults to this module's directory) for client.js + brand/vendor/*
 *   - clientSource: optional string override (tests)
 */
export function createWebApp({ verifyToken, userStore, sessions, defaultUserId = 'owner', root, clientSource } = {}) {
  const base = root || dirname(fileURLToPath(import.meta.url))
  let cachedClient = null
  const getClient = () => {
    if (!cachedClient) {
      const raw = clientSource != null ? clientSource : readFileSync(join(base, 'client.js'), 'utf8')
      cachedClient = withStandaloneExport(raw)
    }
    return cachedClient
  }
  const readVendor = (name) => readFileSync(join(base, 'brand', 'vendor', name))

  function mintSession(res, userId) {
    const { id, maxAgeSec } = sessions.issue(userId)
    // httpOnly + SameSite=Strict; Secure omitted because the service is http on loopback.
    sendJson(res, 200, { ok: true }, {
      'set-cookie': `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`,
    })
  }

  async function handle(req, res) {
    let url
    try { url = new URL(req.url || '/', 'http://app.local') } catch { res.writeHead(400); res.end(); return }
    let sub = url.pathname.replace(/^\/app\/?/, '')
    if (sub === '') sub = '_'
    const method = req.method || 'GET'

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

    // --- login → session exchange ---
    if (sub === 'session') {
      if (method !== 'POST') { res.writeHead(405); res.end(); return }
      const body = await readSmallBody(req)
      // 1) Service token → default user (the historical single-user path).
      const presented = typeof body.token === 'string' ? body.token.trim() : ''
      if (presented) {
        const ok = verifyToken && verifyToken('Bearer ' + presented)
        if (!ok) { sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: '令牌无效' } }); return }
        mintSession(res, defaultUserId); return
      }
      // 2) Username + password → a local account.
      const username = typeof body.username === 'string' ? body.username : ''
      const password = typeof body.password === 'string' ? body.password : ''
      if (!username || !password) { sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '请输入用户名和口令' } }); return }
      const user = userStore && userStore.verify(username, password)
      if (!user) { sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: '用户名或口令错误' } }); return }
      mintSession(res, user.id); return
    }

    // --- logout ---
    if (sub === 'logout') {
      if (method !== 'POST') { res.writeHead(405); res.end(); return }
      const cookies = parseCookies(req.headers.cookie)
      if (cookies[SESSION_COOKIE]) sessions.revoke(cookies[SESSION_COOKIE])
      sendJson(res, 200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` })
      return
    }

    sendJson(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } })
  }

  return { handle, sessions, getClient }
}
