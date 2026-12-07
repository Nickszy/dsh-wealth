// 券商登录/开通路由的请求体健壮性。
//
// TODOS 的「宿主路由健壮性」原本的描述是「坏 JSON 体会抛未捕获异常，desktop 宿主
// unhandledRejection 会杀进程」。实测并非如此：坏 JSON 一直被路由最外层的
// catch 转成 400 bad-json，进程不会死。
//
// 真正的问题是另一半——`readBody(req).catch(() => '{}')`：请求体**读取失败**
// （超过体积上限、连接中途断开）被静默当成空对象，于是坏请求照样把真实的登录/
// 开通流程起起来（opens a browser window, allocates a gateway ticket），
// 用户看到「授权中」，却不知道自己的请求其实已经被丢弃。
//
// 这些测试锁住三点：
//   1. 坏 JSON → 400，且不启动登录流程；
//   2. 读失败（超限）→ 400，且不启动登录流程；
//   3. 正常空体 / 空对象 → 仍然能启动（前端就是不带 body 调这些端点的）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'

const dir = mkdtempSync(join(tmpdir(), 'wealth-login-routes-'))
process.env.DSH_PORTFOLIO_DIR = dir
const { apply } = await import('./index.js')

/** 记录每个登录流程被启动了几次；路由只应该在这些桩上启动流程。 */
function mount({ accounts = [] } = {}) {
  const started = []
  let handler
  // 这些桩替代真实登录服务：真实实现会开浏览器/回环端口，测试里绝不能碰。
  const loginApp = { effect: (fn) => fn(), get: () => null, webServer: { register: (route) => { handler = route.handler; return () => {} } } }
  apply(loginApp, {
    syncOptions: {
      credentials: { get: () => ({}), set: () => {}, remove: () => {}, configured: () => false },
      listAccounts: async () => ({ accounts, warnings: [] }),
    },
    fosunOptions: {
      // start 路由走到 TicketCreate 就说明流程被启动了；这里记录并给一个最小票据。
      fosunTicketCreate: async () => { started.push('fosun'); return { ticket: 'T', url: 'https://gw.test/h5', expireTime: Math.floor(Date.now() / 1000) + 600 } },
      checkFosunApiKey: async () => ({ status: 'invalid' }),
      verifyFosunCredentials: async () => { throw new Error('unexpected') },
      generateFosunClientKey: () => ({ privatePem: '-----BEGIN PRIVATE KEY-----\nX\n-----END PRIVATE KEY-----', publicPem: '-----BEGIN PUBLIC KEY-----\nX\n-----END PUBLIC KEY-----' }),
      fosunClientKeyFromPrivate: () => ({ privatePem: '-----BEGIN PRIVATE KEY-----\nX\n-----END PRIVATE KEY-----', publicPem: '-----BEGIN PUBLIC KEY-----\nX\n-----END PUBLIC KEY-----' }),
    },
  })
  return { handler, started }
}

async function post(handler, path, { body, failWith } = {}) {
  const req = new EventEmitter()
  req.headers = { host: '127.0.0.1:58938' }
  req.url = '/portfolio/api/' + path
  req.method = 'POST'
  req.destroy = () => { req.__destroyed = true }
  let status, text = ''
  const res = { writeHead: (s) => { status = s; }, end: (s) => { text += s || ''; }, destroy: () => {} }
  const promise = handler(req, res)
  if (failWith) req.emit('error', new Error(failWith))
  else if (body !== undefined) { req.emit('data', Buffer.from(body)); req.emit('end') }
  else req.emit('end')
  await promise
  let data
  try { data = JSON.parse(text) } catch { /**/ }
  return { status, data, text }
}

test.after(() => rmSync(dir, { recursive: true, force: true }))

const LOGIN_ROUTES = [
  'sources/qieman/mcp/start',
  'sources/tiger/login/start',
  'sources/tiger/oauth/start',
  'sources/futu/mcp/start',
]

test('malformed JSON is rejected as 400 and never starts a login flow', async () => {
  for (const route of LOGIN_ROUTES) {
    const { handler } = mount()
    const r = await post(handler, route, { body: '{broken' })
    assert.equal(r.status, 400, route)
    assert.equal(r.data.error.code, 'bad-json', route)
  }
  // 复星开通同样：坏 JSON 不能开出一个真实会话。
  const { handler, started } = mount()
  const r = await post(handler, 'sources/fosun/onboard/start', { body: '{broken' })
  assert.equal(r.status, 400)
  assert.deepEqual(started, [], 'a malformed body must not allocate a gateway ticket')
})

test('a body read failure is a 400, not a silent empty body that starts the flow', async () => {
  // 这是本次修的那一半：读失败曾回落成 {}，于是坏请求照样把 OAuth 窗口开出来。
  for (const route of LOGIN_ROUTES) {
    const { handler } = mount()
    const r = await post(handler, route, { failWith: 'connection reset' })
    assert.equal(r.status, 400, route)
    assert.equal(r.data.error.code, 'bad-json', route)
    assert.match(String(r.data.error.message), /请求体读取失败/, route)
  }
  const { handler, started } = mount()
  const r = await post(handler, 'sources/fosun/onboard/start', { failWith: 'connection reset' })
  assert.equal(r.status, 400)
  assert.deepEqual(started, [], 'a failed body read must not allocate a gateway ticket')
})

test('non-object JSON is rejected instead of being handed to the route', async () => {
  for (const route of LOGIN_ROUTES) {
    for (const body of ['[]', '"text"', '42', 'null']) {
      const { handler } = mount()
      const r = await post(handler, route, { body })
      assert.equal(r.status, 400, route + ' ' + body)
      assert.equal(r.data.error.code, 'bad-json', route + ' ' + body)
    }
  }
})

test('an empty body or empty object still works, because the UI sends no fields', async () => {
  // 这些端点本来就不需要字段：空体必须继续可用，否则前端点「授权」会 400。
  const { handler } = mount()
  for (const route of ['sources/tiger/login/status', 'sources/qieman/mcp/status', 'sources/futu/mcp/status']) {
    const r = await post(handler, route, {})
    assert.notEqual(r.status, 400, route)
  }
  // 空体走通到「流程已启动」：用复星验证（它的 start 逻辑在测试里是纯桩）。
  const fresh = mount()
  const started = await post(fresh.handler, 'sources/fosun/onboard/start', {})
  assert.equal(started.status, 200)
  assert.deepEqual(fresh.started, ['fosun'])
})

test('an oversized body fails fast instead of being treated as an empty request', async () => {
  const { handler, started } = mount()
  const huge = 'x'.repeat(6 * 1024 * 1024)
  const r = await post(handler, 'sources/fosun/onboard/start', { body: '"' + huge + '"' })
  assert.equal(r.status, 400)
  assert.deepEqual(started, [])
})

test('a client abort mid-body settles the request instead of hanging the route', async () => {
  // 读不到 'end' 时旧实现永远不 settle：路由 Promise 挂着、连接不释放。
  const { handler } = mount()
  const req = new EventEmitter()
  req.headers = { host: '127.0.0.1:58938' }
  req.url = '/portfolio/api/sources/fosun/onboard/start'
  req.method = 'POST'
  req.destroy = () => {}
  req.complete = false
  let status, text = ''
  const res = { writeHead: (s) => { status = s; }, end: (s) => { text += s || ''; }, destroy: () => {} }
  const promise = handler(req, res)
  req.emit('data', Buffer.from('{"a":'))
  req.emit('aborted')
  const outcome = await Promise.race([promise.then(() => 'settled'), new Promise((r) => setTimeout(() => r('hang'), 300))])
  assert.equal(outcome, 'settled', 'an aborted request must not hang the handler')
  assert.equal(status, 400)
})
