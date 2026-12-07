// 独立服务的测试：启停、令牌校验、路由经 HTTP 可用、状态页与 health、写锁归属。
// 全部用临时目录账本，不连真实券商、不读 ~/.dsh。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'wealth-service-'))
process.env.DSH_PORTFOLIO_DIR = dir

const { startService } = await import('./service.mjs')
const { LOCK_PATH } = await import('./ledger-lock.mjs')

const service = await startService({ port: 0 })
const base = `http://127.0.0.1:${service.port}`

async function call(path, { method = 'GET', token, body } = {}) {
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await response.text()
  let data = null; try { data = JSON.parse(text) } catch { /* html */ }
  return { status: response.status, data, text, headers: response.headers }
}

test.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })

test('health 免令牌、只暴露版本与运行时长；令牌文件权限受限', async () => {
  const health = await call('/api/health')
  assert.equal(health.status, 200)
  assert.equal(health.data.ok, true)
  assert.equal(typeof health.data.version, 'string')
  assert.equal(typeof health.data.uptimeSec, 'number')
  // 令牌文件存在且（非 Windows）权限为 0600
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'service.token')).mode & 0o777, 0o600)
})

test('数据端点必须带正确令牌：缺失/错误 401，正确放行', async () => {
  assert.equal((await call('/portfolio/api/state')).status, 401)
  assert.equal((await call('/portfolio/api/state', { token: 'wrong' })).status, 401)
  const ok = await call('/portfolio/api/state', { token: service.token })
  assert.equal(ok.status, 200)
  assert.equal(ok.data.ok, true)
  assert.ok(ok.data.ledger && ok.data.summary && ok.data.analysis)
})

test('路由经服务可用：写操作落盘，再读能读到', async () => {
  const op = await call('/portfolio/api/op', { method: 'POST', token: service.token, body: { op: 'account.upsert', name: '服务测试账户', currency: 'CNY' } })
  assert.equal(op.status, 200)
  assert.equal(op.data.ok, true)
  const state = await call('/portfolio/api/state', { token: service.token })
  assert.ok(state.data.ledger.accounts.some((a) => a.name === '服务测试账户'))
  // digest / analysis 等只读端点也走同一张路由表
  assert.equal((await call('/portfolio/api/digest?days=7', { token: service.token })).status, 200)
  assert.equal((await call('/portfolio/api/analysis', { token: service.token })).status, 200)
})

test('坏请求体明确回 400（不被静默当成空对象）', async () => {
  const raw = await fetch(base + '/portfolio/api/op', { method: 'POST', headers: { authorization: 'Bearer ' + service.token, 'content-type': 'application/json' }, body: '{不是 JSON' })
  assert.equal(raw.status, 400)
  assert.equal((await raw.json()).error.code, 'bad-json')
})

test('根路径是只读状态页：不含金额与持仓名，也不含令牌', async () => {
  const page = await call('/')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type') || '', /text\/html/)
  assert.match(page.text, /dsh-wealth 本机服务/)
  assert.doesNotMatch(page.text, /服务测试账户/)
  assert.doesNotMatch(page.text, new RegExp(service.token))
})

test('服务持有终身写锁（owner=service）', async () => {
  assert.ok(statSync(LOCK_PATH).isFile(), '服务应在运行时持有写锁')
  const meta = JSON.parse(readFileSync(LOCK_PATH, 'utf8'))
  assert.equal(meta.owner, 'service')
  assert.equal(meta.pid, process.pid)
})
