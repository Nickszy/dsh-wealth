// 独立界面的测试：静态入口/资源、令牌→会话 Cookie 鉴权、以及用全局 React 把
// client.js 的 factory 跑起来并渲染出界面（轻量 DOM 断言，不引重型浏览器）。
// 全部用临时目录账本，不连真实券商、不读 ~/.dsh。
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'wealth-webapp-'))
process.env.DSH_PORTFOLIO_DIR = dir

const { startService } = await import('./service.mjs')
const { withStandaloneExport, PAGE_EXPORT_ANCHOR, SESSION_COOKIE } = await import('./web-app.mjs')

const service = await startService({ port: 0 })
const base = `http://127.0.0.1:${service.port}`

async function call(path, { method = 'GET', token, cookie, body, headers = {} } = {}) {
  const h = { accept: '*/*', ...headers }
  if (token) h.authorization = 'Bearer ' + token
  if (cookie) h.cookie = cookie
  if (body !== undefined) h['content-type'] = 'application/json'
  const res = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let data = null; try { data = JSON.parse(text) } catch { /* html/js */ }
  return { status: res.status, data, text, headers: res.headers }
}

// Pull the session cookie value out of a set-cookie header.
function cookieFrom(setCookie) {
  const m = /wealth_session=([a-f0-9]+)/.exec(setCookie || '')
  return m ? `${SESSION_COOKIE}=${m[1]}` : ''
}

test.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })

test('GET /app 返回最小 HTML 外壳，引用本地 vendor 与同一份 client.js，不依赖 Harness 加载器', async () => {
  const page = await call('/app')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type') || '', /text\/html/)
  assert.match(page.text, /<div id="root"><\/div>/)
  assert.match(page.text, /\/app\/vendor\/react\.js/)   // 本地打包的 React
  assert.match(page.text, /\/app\/vendor\/react-dom\.js/)
  assert.match(page.text, /\/app\/client\.js/)          // 界面只有一份，直接引用
  assert.match(page.text, /__ModuleLoader/)             // 极简 shim，不是宿主加载器
})

test('GET /app/login 是令牌登录页；静态资源可公开获取', async () => {
  const login = await call('/app/login')
  assert.equal(login.status, 200)
  assert.match(login.text, /service\.token/)

  const react = await call('/app/vendor/react.js')
  assert.equal(react.status, 200)
  assert.match(react.headers.get('content-type') || '', /javascript/)
  assert.ok(react.text.length > 5000, 'react UMD 应被原样返回')

  const reactDom = await call('/app/vendor/react-dom.js')
  assert.equal(reactDom.status, 200)
  assert.ok(reactDom.text.length > 50000, 'react-dom UMD 应被原样返回')

  const client = await call('/app/client.js')
  assert.equal(client.status, 200)
  assert.match(client.headers.get('content-type') || '', /javascript/)
  assert.match(client.text, /window\.__WealthApp = PortfolioPage/) // 外科式导出
  assert.match(client.text, /__ModuleLoader__\.load\(\{/)          // 仍是插件那份 client.js 的加载调用
})

test('未鉴权访问数据端点被拒：无令牌 401，错误令牌换会话 401 且不下发 Cookie', async () => {
  assert.equal((await call('/portfolio/api/state')).status, 401)
  const bad = await call('/app/session', { method: 'POST', body: { token: 'nope' } })
  assert.equal(bad.status, 401)
  assert.equal(bad.headers.get('set-cookie'), null)
})

test('令牌换 httpOnly 会话 Cookie：之后浏览器凭 Cookie 读取 state 并完成手工记账', async () => {
  const ok = await call('/app/session', { method: 'POST', body: { token: service.token } })
  assert.equal(ok.status, 200)
  const setCookie = ok.headers.get('set-cookie') || ''
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Strict/)
  assert.doesNotMatch(setCookie, /Secure/) // loopback http
  const cookie = cookieFrom(setCookie)
  assert.ok(cookie, '应下发会话 Cookie')

  // 带 Cookie 就能读 state（浏览器路径），且令牌本身不在任何响应头/体里。
  const state = await call('/portfolio/api/state', { cookie })
  assert.equal(state.status, 200)
  assert.equal(state.data.ok, true)
  assert.ok(state.data.ledger && state.data.summary)
  assert.doesNotMatch(state.text, new RegExp(service.token))

  // 手工记账：写一个账户，再读回来。
  const op = await call('/portfolio/api/op', { method: 'POST', cookie, body: { op: 'account.upsert', name: '独立界面测试账户', currency: 'CNY' } })
  assert.equal(op.status, 200)
  assert.equal(op.data.ok, true)
  const after = await call('/portfolio/api/state', { cookie })
  assert.ok(after.data.ledger.accounts.some((a) => a.name === '独立界面测试账户'))

  // 回归：Bearer 令牌路径照旧可用（CLI 等非浏览器客户端）。
  assert.equal((await call('/portfolio/api/state', { token: service.token })).status, 200)
})

test('服务端不硬编码/打印令牌：client.js 与 HTML 外壳都不含 service.token 值', async () => {
  for (const p of ['/app', '/app/client.js', '/app/login']) {
    const r = await call(p)
    assert.doesNotMatch(r.text, new RegExp(service.token), `${p} 不应含令牌`)
  }
})

// ---- 渲染冒烟：用全局 React 把 client.js 的 factory 跑起来并渲染出界面 --------
// 不起 Harness：只提供 __ModuleLoader__.load 的极简 shim 与全局 React（含 useState
// 等最小 hook）。effect 被收集但不执行，因此页面停在「首次加载」态，只渲染外壳，
// 不触发任何子页面或网络请求——这正是「打开即见界面」的最小证据。
function makeReactStub() {
  const slot = { hi: 0, state: [] }
  const React = {
    createElement(type, props, ...children) {
      props = props || {}
      if (type === 'style') return { __style: true, props, children }
      if (typeof type === 'function') return type(props)
      return { tag: type, props, children: children.flat(Infinity) }
    },
    useState(init) {
      const i = slot.hi++
      if (!(i in slot.state)) slot.state[i] = typeof init === 'function' ? init() : init
      return [slot.state[i], (next) => { slot.state[i] = typeof next === 'function' ? next(slot.state[i]) : next }]
    },
    useEffect(fn) { slot.hi++; return fn },       // 收集但不执行
    useCallback(fn) { slot.hi++; return fn },
    useRef(v) { slot.hi++; return { current: v } },
    reset() { slot.hi = 0; slot.state = [] },
  }
  return React
}

function inspect(node, acc) {
  if (node == null || typeof node === 'boolean') return acc
  if (typeof node === 'string' || typeof node === 'number') { acc.text += String(node); return acc }
  if (Array.isArray(node)) { for (const n of node) inspect(n, acc); return acc }
  if (typeof node === 'object') {
    if (node.__style) return acc
    const cn = node.props && node.props.className
    if (typeof cn === 'string') acc.classes.push(cn)
    if (node.children) inspect(node.children, acc)
  }
  return acc
}

test('用全局 React 跑 client.js factory 并渲染出与插件一致的界面外壳', () => {
  const raw = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const served = withStandaloneExport(raw)
  assert.notEqual(served, raw, '应注入 window.__WealthApp 导出')

  const React = makeReactStub()
  const win = { React }
  win.__ModuleLoader__ = { load: (plugin) => plugin.factory(() => win.React) }
  const sandbox = {
    window: win,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { hidden: false },
    fetch: async () => ({ status: 401, ok: false, json: async () => ({ ok: false }) }),
    setInterval: () => 0,
    clearInterval: () => {},
    queueMicrotask: () => {},
    console,
  }
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })

  vm.createContext(sandbox)
  vm.runInContext(served, sandbox)

  assert.equal(typeof win.__WealthApp, 'function', 'factory 跑完后应导出页面组件')

  React.reset()
  const tree = React.createElement(win.__WealthApp, {})
  const acc = { text: '', classes: [] }
  inspect(tree, acc)

  assert.ok(acc.classes.includes('wealth-shell'), '应渲染出 .wealth-shell 外壳')
  // 三块一级区 + 数据子标签（Slate Ops Hub IA）；首屏落在仪表盘。
  for (const label of ['dsh-wealth', '数据', '补录', '授权与设置', '仪表盘', '账户', '持仓', '流水', '分析']) {
    assert.ok(acc.text.includes(label), `界面应包含「${label}」`)
  }
  assert.ok(acc.text.includes('正在整理数据中枢'), '首次加载态占位应存在')
})

test('withStandaloneExport 在锚点缺失时明确报错，不静默产出无法挂载的页面', () => {
  assert.throws(() => withStandaloneExport('const x = 1'), /anchor not found/)
  const sample = `body\n    ${PAGE_EXPORT_ANCHOR}\n      apply() {}\n    }\n`
  assert.ok(withStandaloneExport(sample).includes('window.__WealthApp = PortfolioPage'))
})
