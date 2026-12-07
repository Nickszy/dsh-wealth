// 复星扫码开通的路由级测试：把 index.js 的 onboard 状态机整体跑起来，覆盖
// 「绑定 → APIKeyCheck → 握手 → 入库」的完整轮询路径，以及两个标签页并发开通时
// 会话被顶掉的语义。
//
// 网关用假的：TicketCreate/APIKeyCheck 返回真实信封形状，握手与业务请求用
// fosun-client.test.mjs 同一套 ECDH + ECDSA + HMAC + AES-GCM 复刻，所以
// 客户端侧「签名会被拒」的分支也能真实触发。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey,
  diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign,
} from 'node:crypto'
import {
  fosunTicketCreate, checkFosunApiKey, verifyFosunCredentials,
  generateFosunClientKey, fosunClientKeyFromPrivate,
} from './fosun-client.mjs'

const GATEWAY = 'https://gateway.test'

const identity = (() => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey,
  }
})()

const jwkPoint = (jwk) => Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])
const pointToJwk = (point) => {
  const body = point[0] === 0x04 ? point.subarray(1) : point
  return { kty: 'EC', crv: 'P-384', x: body.subarray(0, 48).toString('base64url'), y: body.subarray(48).toString('base64url') }
}
const encryptBody = (key, payload, aad) => {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const content = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')), cipher.final()])
  return { encrypted: true, iv: iv.toString('base64'), content: content.toString('base64'), tag: cipher.getAuthTag().toString('base64') }
}
const decryptBody = (key, body, aad) => {
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(body.iv, 'base64'))
  decipher.setAAD(aad)
  decipher.setAuthTag(Buffer.from(body.tag, 'base64'))
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body.content, 'base64')), decipher.final()]).toString('utf8'))
}

/**
 * 假网关：按 clientPubKey 记住绑定状态。未绑定的 Key 返回空发票（无 apiKey），
 * 已绑定的返回 apiKey + serverPubKey（= 我们登记的客户端公钥对应的服务端身份）。
 * APIKeyCheck 对未绑定的 Key 返回 status:0（实测与乱造 key 一致），绑定后 status:1。
 */
function createGateway() {
  const state = { bound: new Map(), calls: [], sessions: new Map(), registeredPubKey: null, failHandshake: false }
  const reply = (payload, headers = {}) => ({
    ok: true, status: 200,
    headers: { get: (h) => (h === 'content-type' ? 'application/json' : (headers[h] ?? null)) },
    text: async () => JSON.stringify(payload),
  })

  const fetch = async (url, init) => {
    const path = new URL(url).pathname
    const body = init.body ? JSON.parse(init.body) : {}
    state.calls.push({ path, body })

    if (path === '/api/v1/auth/TicketCreate') {
      // 未绑定的 Key 只发 ticket/url；绑定后同一 clientPubKey 再调用才返回 apiKey。
      // expireTime 用「当前时间 + 10 分钟」（秒），跟真实网关一致，避免测试被过期判定拦住。
      const pubKey = body.clientPubKey
      state.lastPubKey = pubKey
      const bound = state.bound.get(pubKey)
      const expireTime = Math.floor(Date.now() / 1000) + 600
      const data = bound
        ? { apiKey: bound.apiKey, serverPubKey: identity.publicPem, ticket: 'T-' + body.macId, url: GATEWAY + '/h5/open', expireTime }
        : { ticket: 'T-' + body.macId, url: GATEWAY + '/h5/open', expireTime }
      return reply({ code: 0, message: 'ok', data })
    }
    if (path === '/api/v1/auth/APIKeyCheck') {
      const known = [...state.bound.values()].some((b) => b.apiKey === body.apiKey)
      return reply({ ok: true, status: 200, encrypted: false, content: { code: 0, message: 'success', data: { status: known ? 1 : 0, expiresAt: 0 } } })
    }
    if (path === '/api/v1/auth/SessionCreate') {
      const clientNonce = init.headers['X-Nonce']
      const temp = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
      const serverPoint = jwkPoint(temp.publicKey.export({ format: 'jwk' }))
      const serverNonce = randomBytes(32).toString('base64')
      const signature = sign('sha256', Buffer.concat([serverPoint, Buffer.from(serverNonce, 'base64')]), identity.privateKey).toString('base64')
      const shared = diffieHellman({ privateKey: temp.privateKey, publicKey: createPublicKey({ key: pointToJwk(Buffer.from(body.clientTempPublicKey, 'base64')), format: 'jwk' }) })
      const derived = Buffer.from(hkdfSync('sha256', shared, Buffer.concat([Buffer.from(clientNonce, 'base64'), Buffer.from(serverNonce, 'base64')]), Buffer.from('session-derivation'), 64))
      const sessionId = 'sess-' + randomBytes(4).toString('hex')
      state.sessions.set(sessionId, { macKey: derived.subarray(0, 32), encKey: derived.subarray(32) })
      return reply({ encrypted: false, content: { code: 0, message: 'ok', data: { sessionId, serverTempPublicKey: serverPoint.toString('base64'), expiresAt: Date.now() + 300000 } } }, { 'x-signature': signature, 'x-nonce': serverNonce })
    }

    // 业务端点：签名与加密都要过。failHandshake 模拟「网关登记的是别的客户端公钥」。
    const sessionId = init.headers['X-session']
    const keys = state.sessions.get(sessionId)
    if (!keys) return reply({ code: 40100, message: 'unknown session' })
    if (state.failHandshake) return reply({ code: 40101, message: 'Handshake signature verification failed' })
    const timestamp = init.headers['X-Timestamp'], nonce = init.headers['X-Nonce']
    const aad = Buffer.from(`X-session:${sessionId}|X-timestamp:${timestamp}|X-nonce:${nonce}`, 'utf8')
    decryptBody(keys.encKey, JSON.parse(init.body), aad)
    const expected = createHmac('sha256', keys.macKey)
      .update(`POST\n${path}\n\n${timestamp}\n${nonce}\n${createHash('sha256').update(init.body).digest('hex')}`, 'utf8')
      .digest('base64')
    if (init.headers['X-Signature'] !== expected) return reply({ code: 40101, message: 'Handshake signature verification failed' })
    const data = { accounts: [{ subAccountId: 'S1', accountName: '环球账户', currency: 'HKD' }] }
    return reply(encryptBody(keys.encKey, { code: 0, message: 'ok', data }, aad))
  }
  return { fetch, state }
}

/** 假网关版的 client API：签名与 deps 形状与真实现一致。 */
function gatewayApi(gateway) {
  const deps = { fetch: gateway.fetch, timeoutMs: 5000 }
  return {
    fosunTicketCreate: (args) => fosunTicketCreate({ ...args, deps }),
    checkFosunApiKey: (args) => checkFosunApiKey({ ...args, deps }),
    verifyFosunCredentials: (source, secrets) => verifyFosunCredentials(source, secrets, { deps }),
    generateFosunClientKey,
    fosunClientKeyFromPrivate,
  }
}

const dir = mkdtempSync(join(tmpdir(), 'wealth-fosun-onboard-'))
process.env.DSH_PORTFOLIO_DIR = dir
const { apply } = await import('./index.js')

/** 挂载插件；每次都能拿到自己的 handler、vault 与假网关。 */
function mount() {
  const gateway = createGateway()
  let handler
  const entries = {}
  const credentials = {
    get: (id) => structuredClone(entries[id] || {}),
    set: (id, _kind, value) => { entries[id] = { ...(entries[id] || {}), ...value } },
    remove: (id) => { delete entries[id] },
    configured: (id) => Object.keys(entries[id] || {}).length > 0,
  }
  apply(
    { effect: (fn) => fn(), get: () => null, webServer: { register: (route) => { handler = route.handler; return () => {} } } },
    {
      syncOptions: { credentials, listAccounts: async () => ({ accounts: [], warnings: [] }) },
      fosunOptions: gatewayApi(gateway),
    },
  )
  return { handler, gateway, entries, credentials }
}

async function call(handler, path, body) {
  const req = new EventEmitter()
  req.headers = { host: '127.0.0.1:58938' }
  req.url = '/portfolio/api/' + path
  req.method = body === undefined ? 'GET' : 'POST'
  req.destroy = () => {}
  let status, text = ''
  const res = { writeHead: (s) => { status = s; }, end: (s) => { text += s || ''; }, destroy: () => {} }
  const promise = handler(req, res)
  if (body !== undefined) { req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))); req.emit('end') }
  await promise
  let data
  try { data = JSON.parse(text) } catch { /* keep text */ }
  return { status, data, text }
}

test.after(() => rmSync(dir, { recursive: true, force: true }))

test('onboard start returns a session id and a scannable link', async () => {
  const { handler } = mount()
  const r = await call(handler, 'sources/fosun/onboard/start', {})
  assert.equal(r.status, 200)
  assert.equal(r.data.status, 'waiting')
  assert.ok(r.data.sessionId, 'session id must be exposed')
  assert.match(String(r.data.openUrl), /ticket=/)
  assert.match(String(r.data.qrDataUrl), /^data:image\//)
})

test('two tabs opening onboarding: the older session is superseded instead of silently replaced', async () => {
  // TODOS 的并发问题：fosunOnboard 是模块级单变量，两个标签页同时点「扫码开通」
  // 时后者静默顶掉前者，先发起的二维码/macId 失效但页面还在轮询。
  // 修法：每轮 start 换发 sessionId，旧会话的完成/取消请求拿到 409 而不是
  // 把结果写进新一轮。
  const { handler, gateway } = mount()
  const first = await call(handler, 'sources/fosun/onboard/start', {})
  const second = await call(handler, 'sources/fosun/onboard/start', {})
  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.notEqual(first.data.sessionId, second.data.sessionId, 'each start needs its own session id')

  // 私钥按「未完成的开通」复用（网关按第一次绑定的公钥校验，换钥会让已扫码的
  // 那台手机失效），所以两轮用同一把 clientPubKey 是刻意行为；关键是会话身份
  // 与 macId 必须分开，旧会话不能再改写新会话。
  const macIds = gateway.state.calls.filter((c) => c.path === '/api/v1/auth/TicketCreate').map((c) => c.body.macId)
  assert.equal(new Set(macIds).size, 2, 'each session must get its own macId')

  // 旧标签页取消：不能清掉新一轮的二维码。
  const cancelOld = await call(handler, 'sources/fosun/onboard/cancel', { sessionId: first.data.sessionId })
  assert.equal(cancelOld.status, 409)
  assert.equal(cancelOld.data.error.code, 'session-superseded')
  const stillWaiting = await call(handler, 'sources/fosun/onboard/status')
  assert.equal(stillWaiting.data.status, 'waiting')
  assert.equal(stillWaiting.data.sessionId, second.data.sessionId)

  // 旧标签页粘贴凭据：同样拒绝，不能把凭据写进新一轮的槽。
  const oldComplete = await call(handler, 'sources/fosun/onboard/complete', { sessionId: first.data.sessionId, apiKey: 'ak_old', serverPublicKey: '-----BEGIN PUBLIC KEY-----\nX\n-----END PUBLIC KEY-----' })
  assert.equal(oldComplete.status, 409)
})

test('poll reaches ready, persists credentials, and is idempotent afterwards', async () => {
  const { handler, gateway, entries } = mount()
  const start = await call(handler, 'sources/fosun/onboard/start', {})
  assert.equal(start.data.status, 'waiting')

  // 手机端还没绑定：轮询保持 waiting，并提示 Key 未激活。
  let status = await call(handler, 'sources/fosun/onboard/status')
  assert.equal(status.data.status, 'waiting')

  // 手机端完成绑定（同一 clientPubKey）。
  const pubKey = gateway.state.lastPubKey
  gateway.state.bound.set(pubKey, { apiKey: 'ak_live_' + randomBytes(4).toString('hex') })

  // 轮询有 5 秒节流：跨过去再轮询。
  const realNow = Date.now
  Date.now = () => realNow() + 6000
  try {
    status = await call(handler, 'sources/fosun/onboard/status')
  } finally { Date.now = realNow }
  assert.equal(status.data.status, 'ready')
  assert.match(String(status.data.message), /开通完成/)

  // 凭据入库：apiKey + privateKey + serverPublicKey 三件套齐全。
  const saved = entries['pending-fosun']
  assert.ok(saved, 'credentials must be stored under pending-fosun')
  assert.match(saved.apiKey, /^ak_live_/)
  assert.match(saved.privateKey, /BEGIN PRIVATE KEY/)
  assert.match(saved.serverPublicKey, /BEGIN PUBLIC KEY/)

  // 已完成的会话不再轮询网关。
  const before = gateway.state.calls.length
  const again = await call(handler, 'sources/fosun/onboard/status')
  assert.equal(again.data.status, 'ready')
  assert.equal(gateway.state.calls.length, before, 'a finished session must not hit the gateway again')
})

test('a handshake rejected by the gateway surfaces an actionable error instead of storing credentials', async () => {
  const { handler, gateway, entries } = mount()
  await call(handler, 'sources/fosun/onboard/start', {})
  const pubKey = gateway.state.lastPubKey
  gateway.state.bound.set(pubKey, { apiKey: 'ak_other_' + randomBytes(4).toString('hex') })
  gateway.state.failHandshake = true

  const realNow = Date.now
  Date.now = () => realNow() + 6000
  let status
  try { status = await call(handler, 'sources/fosun/onboard/status') } finally { Date.now = realNow }
  assert.equal(status.data.status, 'error')
  assert.match(String(status.data.message), /握手校验未通过/)
  assert.match(String(status.data.message), /重新扫码|重置/)
  // start 时就会把待用私钥留在 pending 里（便于重试时复用同一把），
  // 所以「没落库」的准确含义是没有 apiKey —— 有 apiKey 才代表开通成功。
  assert.equal(entries['pending-fosun']?.apiKey, undefined, 'a rejected handshake must not persist an apiKey')
})

test('manual completion validates the key and stores it for the current session only', async () => {
  const { handler, entries, gateway } = mount()
  const start = await call(handler, 'sources/fosun/onboard/start', {})
  const pubKey = gateway.state.lastPubKey
  const apiKey = 'ak_manual_' + randomBytes(4).toString('hex')
  gateway.state.bound.set(pubKey, { apiKey })

  // 前缀不对：明确拒绝。
  let r = await call(handler, 'sources/fosun/onboard/complete', { sessionId: start.data.sessionId, apiKey: 'fsk_platform', serverPublicKey: '-----BEGIN PUBLIC KEY-----\nX\n-----END PUBLIC KEY-----' })
  assert.equal(r.status, 400)
  assert.match(String(r.data.error.message), /ak_/)

  // 未激活的 Key：拒绝，且不会把 apiKey 写进保险库（pending 里只有 start 时
  // 留下的 privateKey，没有 apiKey 就代表这条凭据还没开通成功）。
  r = await call(handler, 'sources/fosun/onboard/complete', { sessionId: start.data.sessionId, apiKey: 'ak_not_bound', serverPublicKey: '-----BEGIN PUBLIC KEY-----\nX\n-----END PUBLIC KEY-----' })
  assert.equal(r.status, 400)
  assert.match(String(r.data.error.message), /未激活/)
  assert.equal(entries['pending-fosun']?.apiKey, undefined)

  // 正确的 Key + 服务端公钥：握手通过后入库并进入 ready。
  r = await call(handler, 'sources/fosun/onboard/complete', { sessionId: start.data.sessionId, apiKey, serverPublicKey: identity.publicPem })
  assert.equal(r.status, 200)
  assert.equal(r.data.status, 'ready')
  assert.equal(entries['pending-fosun'].apiKey, apiKey)
})

test('status and complete do not start work before any session exists', async () => {
  const { handler } = mount()
  const idle = await call(handler, 'sources/fosun/onboard/status')
  assert.equal(idle.data.status, 'idle')
  const complete = await call(handler, 'sources/fosun/onboard/complete', { apiKey: 'ak_x', serverPublicKey: '-----BEGIN PUBLIC KEY-----\nX\n-----END PUBLIC KEY-----' })
  assert.equal(complete.status, 400)
})

test('a request without a sessionId cannot touch the current session', async () => {
  // 旧页面 / 读体失败会让 body 缺 sessionId。若把「没带 id」当成「就是当前会话」，
  // 被顶掉的标签页就能把凭据写进新一轮、或把新一轮的二维码取消掉。
  const { handler, entries } = mount()
  const start = await call(handler, 'sources/fosun/onboard/start', {})
  const apiKey = 'ak_late_' + randomBytes(4).toString('hex')

  // 不带 sessionId 的 complete：拒绝，不写凭据。（不预先绑定，避免 status 轮询
  // 顺带把会话推进到 ready，掩盖了「缺 sessionId 被拒」这一断言。）
  let r = await call(handler, 'sources/fosun/onboard/complete', { apiKey, serverPublicKey: identity.publicPem })
  assert.equal(r.status, 409)
  assert.equal(r.data.error.code, 'session-superseded')
  assert.equal(entries['pending-fosun']?.apiKey, undefined)

  // 不带 sessionId 的 cancel：拒绝，会话仍在。
  r = await call(handler, 'sources/fosun/onboard/cancel', {})
  assert.equal(r.status, 409)
  const still = await call(handler, 'sources/fosun/onboard/status')
  assert.equal(still.data.status, 'waiting')
  assert.equal(still.data.sessionId, start.data.sessionId)
})
