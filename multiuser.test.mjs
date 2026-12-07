// 多用户（事项 45）服务集成测试：≥2 用户各自登录只见自己、按会话隔离数据、
// 合并开关改变汇总、单用户回归（Bearer 令牌路径）。全部临时目录，不连券商、不碰 ~/.dsh。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = mkdtempSync(join(tmpdir(), 'wealth-multiuser-'))
process.env.DSH_PORTFOLIO_DIR = root

const { startService } = await import('./service.mjs')
const service = await startService({ port: 0 })
const base = `http://127.0.0.1:${service.port}`

async function call(path, { method = 'GET', token, cookie, body } = {}) {
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  if (cookie) headers.cookie = cookie
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let data = null; try { data = JSON.parse(text) } catch { /* html */ }
  return { status: res.status, data, text, headers: res.headers }
}
const cookieFrom = (setCookie) => { const m = /wealth_session=([a-f0-9]+)/.exec(setCookie || ''); return m ? 'wealth_session=' + m[1] : '' }

test.after(async () => { await service.close(); rmSync(root, { recursive: true, force: true }) })

test('首次启动写入默认用户，旧账本/令牌路径照旧（单用户回归）', async () => {
  assert.ok(existsSync(join(root, 'users.json')), '应建立 users.json')
  const users = await call('/api/users', { token: service.token })
  assert.equal(users.status, 200)
  assert.equal(users.data.users.length, 1)
  assert.equal(users.data.users[0].id, 'owner')

  // Bearer 令牌仍可直接读写默认用户账本（CLI/既有客户端路径不变）
  const op = await call('/portfolio/api/op', { method: 'POST', token: service.token, body: { op: 'account.upsert', name: '默认用户账户', currency: 'CNY' } })
  assert.equal(op.status, 200)
  const state = await call('/portfolio/api/state', { token: service.token })
  assert.ok(state.data.ledger.accounts.some((a) => a.name === '默认用户账户'))
})

test('建号仅默认用户可用；新用户拿不到令牌路径', async () => {
  // 用别人的会话建号被拒（此处尚无别人，先用会话缺失/错误令牌验证 401/403 面）
  const noAuth = await call('/api/users', { method: 'POST', body: { username: 'x', password: 'y' } })
  assert.equal(noAuth.status, 401)

  // 主人建两个用户
  const a = await call('/api/users', { method: 'POST', token: service.token, body: { username: 'alice', password: 'pw-a' } })
  assert.equal(a.status, 200)
  assert.equal(a.data.user.username, 'alice')
  const b = await call('/api/users', { method: 'POST', token: service.token, body: { username: 'bob', password: 'pw-b' } })
  assert.equal(b.status, 200)
  // 重名
  const dup = await call('/api/users', { method: 'POST', token: service.token, body: { username: 'alice', password: 'z' } })
  assert.equal(dup.status, 409)

  // alice 登录 → 会话；alice 用会话访问 /api/users 应 403（非主人）
  const login = await call('/app/session', { method: 'POST', body: { username: 'alice', password: 'pw-a' } })
  assert.equal(login.status, 200)
  const aliceCookie = cookieFrom(login.headers.get('set-cookie'))
  assert.ok(aliceCookie)
  const denied = await call('/api/users', { cookie: aliceCookie })
  assert.equal(denied.status, 403)
})

test('≥2 用户各自登录只见自己的账本；凭据/来源互不可见', async () => {
  const la = await call('/app/session', { method: 'POST', body: { username: 'alice', password: 'pw-a' } })
  const lb = await call('/app/session', { method: 'POST', body: { username: 'bob', password: 'pw-b' } })
  const aliceCookie = cookieFrom(la.headers.get('set-cookie'))
  const bobCookie = cookieFrom(lb.headers.get('set-cookie'))

  // 各自建一个账户
  await call('/portfolio/api/op', { method: 'POST', cookie: aliceCookie, body: { op: 'account.upsert', name: 'Alice 的账户' } })
  await call('/portfolio/api/op', { method: 'POST', cookie: bobCookie, body: { op: 'account.upsert', name: 'Bob 的账户' } })

  const sa = await call('/portfolio/api/state', { cookie: aliceCookie })
  const sb = await call('/portfolio/api/state', { cookie: bobCookie })
  const namesA = sa.data.ledger.accounts.map((x) => x.name)
  const namesB = sb.data.ledger.accounts.map((x) => x.name)
  assert.ok(namesA.includes('Alice 的账户'), 'alice 看到自己的账户')
  assert.ok(!namesA.some((n) => n.includes('Bob')), 'alice 看不到 bob 的账户')
  assert.ok(namesB.includes('Bob 的账户'))
  assert.ok(!namesB.some((n) => n.includes('Alice')), 'bob 看不到 alice 的账户')
  // 默认用户的账户也不该出现在子用户账本里
  assert.ok(!namesA.includes('默认用户账户'))

  // 账本文件按目录分离：子用户各自的 ledger.json 在自己的 users/<id> 下
  const aliceId = service.users.findByUsername('alice').id
  assert.ok(existsSync(join(root, 'users', aliceId, 'ledger.json')), '子用户账本在独立目录')
  // 默认用户账本仍在根目录
  assert.ok(existsSync(join(root, 'ledger.json')))

  // 凭据隔离：alice 的设置/凭据与 bob 的物理隔离——直接查各自保险箱
  const { createCredentialStore } = await import('./credentials.mjs')
  const { userDataDir } = await import('./tenancy.mjs')
  createCredentialStore(userDataDir(root, aliceId)).set('SRC_ALICE', 'longbridge', { appKey: 'k', appSecret: 's', accessToken: '{{SECRET_aabbccdd}}' })
  const bobId = service.users.findByUsername('bob').id
  const bobVault = createCredentialStore(userDataDir(root, bobId))
  assert.deepEqual(bobVault.get('SRC_ALICE'), {}, 'bob 的保险箱读不到 alice 的凭据')
})

test('合并开关改变汇总：子用户账户默认并入，可切到不并入', async () => {
  const login = await call('/app/session', { method: 'POST', body: { username: 'bob', password: 'pw-b' } })
  const cookie = cookieFrom(login.headers.get('set-cookie'))

  // 在 bob 的账本里建两个账户，各放一条持仓
  const a1 = await call('/portfolio/api/op', { method: 'POST', cookie, body: { op: 'account.upsert', name: '并入账户' } })
  const a2 = await call('/portfolio/api/op', { method: 'POST', cookie, body: { op: 'account.upsert', name: '不并入账户', includeInAggregate: false } })
  const id1 = a1.data.result.account.id, id2 = a2.data.result.account.id
  await call('/portfolio/api/op', { method: 'POST', cookie, body: { op: 'holding.upsert', holding: { accountId: id1, symbol: '600000', market: 'CN', assetClass: 'stock', qty: 10, avgCost: 80, manualPrice: 100, currency: 'CNY' } } })
  await call('/portfolio/api/op', { method: 'POST', cookie, body: { op: 'holding.upsert', holding: { accountId: id2, symbol: '600519', market: 'CN', assetClass: 'stock', qty: 5, avgCost: 90, manualPrice: 100, currency: 'CNY' } } })

  let state = await call('/portfolio/api/state', { cookie })
  assert.equal(state.data.summary.totalValueBase, 1000, '默认只并入 id1（id2 显式不并入）')
  const acc2 = state.data.summary.accounts.find((x) => x.accountId === id2)
  assert.ok(acc2, '不并入的账户仍出现在 summary.accounts')
  assert.equal(acc2.valueBase, 0)

  // 打开 id2 的合并开关 → 总额变化
  await call('/portfolio/api/op', { method: 'POST', cookie, body: { op: 'account.upsert', account: { id: id2, name: '不并入账户', includeInAggregate: true } } })
  state = await call('/portfolio/api/state', { cookie })
  assert.equal(state.data.summary.totalValueBase, 1500, '打开开关后 id2 计入总额')
})

test('账户 ownerId 仅在内存标注（供 46 定位），落盘账本不含 ownerId；includeInAggregate 默认落盘为 true', async () => {
  const login = await call('/app/session', { method: 'POST', body: { username: 'alice', password: 'pw-a' } })
  const cookie = cookieFrom(login.headers.get('set-cookie'))
  const aliceId = service.users.findByUsername('alice').id
  const op = await call('/portfolio/api/op', { method: 'POST', cookie, body: { op: 'account.upsert', name: '带归属的账户' } })
  assert.equal(op.status, 200)
  // 重新读取（走 load）后，账户带 ownerId（内存标注，供 46 定位）
  const state = await call('/portfolio/api/state', { cookie })
  assert.equal(state.data.ledger.accounts.find((a) => a.name === '带归属的账户').ownerId, aliceId)
  // 落盘账本不含 ownerId（归属由目录决定），且新账户 includeInAggregate=true 已持久化
  const raw = JSON.parse(readFileSync(join(root, 'users', aliceId, 'ledger.json'), 'utf8'))
  const saved = raw.accounts.find((a) => a.name === '带归属的账户')
  assert.equal(saved.ownerId, undefined, '账本文件不应写入 ownerId')
  assert.equal(saved.includeInAggregate, true, '新账户默认并入=true 已持久化')
})

test('用户管理仅默认账户：默认账户可建用户；非默认身份读写 /api/users 均 403', async () => {
  // 默认账户（Bearer 令牌身份）可建用户
  const create = await call('/api/users', { method: 'POST', token: service.token, body: { username: 'carol', password: 'pw-c' } })
  assert.equal(create.status, 200)
  assert.equal(create.data.user.username, 'carol')
  // carol 登录拿到自己的会话
  const login = await call('/app/session', { method: 'POST', body: { username: 'carol', password: 'pw-c' } })
  const carolCookie = cookieFrom(login.headers.get('set-cookie'))
  assert.ok(carolCookie)
  // 非默认身份：GET 列表、POST 建号 都应 403
  assert.equal((await call('/api/users', { cookie: carolCookie })).status, 403)
  assert.equal((await call('/api/users', { method: 'POST', cookie: carolCookie, body: { username: 'mallory', password: 'pw' } })).status, 403)
  // 默认账户能列出 carol
  const list = await call('/api/users', { token: service.token })
  assert.equal(list.status, 200)
  assert.ok(list.data.users.some((u) => u.username === 'carol'))
  assert.ok(!list.data.users.some((u) => u.username === 'mallory'), '非默认身份未能建出用户')
})

test('CLI `users` 可用：list 自动建默认用户、add 建号、passwd 改口令（临时目录子进程）', async () => {
  const { execFileSync } = await import('node:child_process')
  const cliDir = mkdtempSync(join(tmpdir(), 'wealth-cli-users-'))
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  const run = (args) => JSON.parse(execFileSync(process.execPath, [cli, 'users', ...args], { env: { ...process.env, DSH_PORTFOLIO_DIR: cliDir }, encoding: 'utf8' }))
  try {
    const list0 = run(['list'])
    assert.equal(list0.ok, true)
    assert.equal(list0.users.length, 1, '首次 list 自动建立默认用户')
    assert.equal(list0.users[0].id, 'owner')
    const add = run(['add', 'wife', '--password=pw-wife'])
    assert.equal(add.ok, true)
    assert.equal(add.user.username, 'wife')
    const list1 = run(['list'])
    assert.ok(list1.users.some((u) => u.username === 'wife'))
    const pw = run(['passwd', 'wife', '--password=pw-new'])
    assert.equal(pw.ok, true)
    // 口令确实生效（直接读 users.json 校验）
    const { createUserStore } = await import('./users.mjs')
    const u = createUserStore(cliDir).verify('wife', 'pw-new')
    assert.ok(u && u.username === 'wife')
    assert.equal(createUserStore(cliDir).verify('wife', 'pw-wife'), null)
  } finally { rmSync(cliDir, { recursive: true, force: true }) }
})

test('令牌/口令不进任何响应体：state/login 不回显令牌', async () => {
  const state = await call('/portfolio/api/state', { token: service.token })
  assert.doesNotMatch(state.text, new RegExp(service.token))
  const login = await call('/app/session', { method: 'POST', body: { username: 'alice', password: 'pw-a' } })
  assert.doesNotMatch(login.text, /pw-a/)
})

test('用户名口令错误 → 401，不下发 Cookie', async () => {
  const bad = await call('/app/session', { method: 'POST', body: { username: 'alice', password: 'wrong' } })
  assert.equal(bad.status, 401)
  assert.equal(bad.headers.get('set-cookie'), null)
  const nobody = await call('/app/session', { method: 'POST', body: { username: 'ghost', password: 'x' } })
  assert.equal(nobody.status, 401)
})
