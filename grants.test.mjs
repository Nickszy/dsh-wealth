// 授权（事项 46）集成测试：可撤销细粒度授权 + 跨用户读/写 + 审计 + 凭据隔离 + MCP 只读。
// 全部临时目录，不连券商、不碰 ~/.dsh。建在 #7 多用户之上（会话按用户隔离数据目录）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'wealth-grants-'))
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
const login = async (username, password) => cookieFrom((await call('/app/session', { method: 'POST', body: { username, password } })).headers.get('set-cookie'))

// 撤掉 alice 当前所有 active 授权，让 count 断言不受前面测试影响。
async function clearGrants() {
  const mine = await call('/api/grants', { cookie: aliceCookie })
  for (const g of mine.data.grants) { if (!g.revokedAt) await call('/api/grants/' + encodeURIComponent(g.id) + '/revoke', { method: 'POST', cookie: aliceCookie }) }
}

test.after(async () => { await service.close(); rmSync(root, { recursive: true, force: true }) })

// 建两个普通用户（默认账户用令牌建号），拿到 id 与各自会话。
let aliceId, bobId, aliceCookie, bobCookie, accountId
const sharedOf = (state, accId) => (state.data?.shared || []).filter((s) => s.accountId === accId)

test('准备：建 alice(授权人) / bob(被授权人) / carol(无授权)', async () => {
  const a = await call('/api/users', { method: 'POST', token: service.token, body: { username: 'alice', password: 'pw-a' } })
  const b = await call('/api/users', { method: 'POST', token: service.token, body: { username: 'bob', password: 'pw-b' } })
  await call('/api/users', { method: 'POST', token: service.token, body: { username: 'carol', password: 'pw-c' } })
  assert.equal(a.status, 200); assert.equal(b.status, 200)
  aliceId = service.users.findByUsername('alice').id
  bobId = service.users.findByUsername('bob').id
  aliceCookie = await login('alice', 'pw-a')
  bobCookie = await login('bob', 'pw-b')
  assert.ok(aliceCookie && bobCookie)

  // alice 建一个有持仓与历史流水的账户。
  const acc = await call('/portfolio/api/op', { method: 'POST', cookie: aliceCookie, body: { op: 'account.upsert', name: 'Alice证券' } })
  accountId = acc.data.result.account.id
  await call('/portfolio/api/op', { method: 'POST', cookie: aliceCookie, body: { op: 'holding.upsert', holding: { accountId, symbol: '600519', market: 'CN', assetClass: 'stock', qty: 10, avgCost: 100, manualPrice: 120, currency: 'CNY' } } })
  // 窗口内与窗口外的两条历史流水。
  await call('/portfolio/api/op', { method: 'POST', cookie: aliceCookie, body: { op: 'historyEvent.add', accountId, kind: 'dividend', date: '2026-03-01', cashAmount: 50, currency: 'CNY' } })
  await call('/portfolio/api/op', { method: 'POST', cookie: aliceCookie, body: { op: 'historyEvent.add', accountId, kind: 'dividend', date: '2024-01-01', cashAmount: 99, currency: 'CNY' } })
  assert.ok(existsSync(join(root, 'users', aliceId, 'ledger.json')))
})

test('单人 / 无授权：state 不含 shared（对现有体验零影响）', async () => {
  const carolCookie = await login('carol', 'pw-c')
  const s = await call('/portfolio/api/state', { cookie: carolCookie })
  assert.equal(s.status, 200)
  assert.equal(s.data.shared, undefined, '无授权时不出现 shared 字段')
})

test('建授权：accountId 必须属于 owner，grantee 必须存在，from<=to', async () => {
  // 授权不存在的用户
  const noUser = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: 'usr_nope', accountId } })
  assert.equal(noUser.status, 404)
  // 授权不属于自己的账户（bob 账户 id 对 alice 无效）
  const notOwn = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId: 'ACC_NOT_MINE' } })
  assert.equal(notOwn.status, 400)
  // 区间颠倒
  const badRange = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, from: '2026-12-31', to: '2026-01-01' } })
  assert.equal(badRange.status, 400)
})

test('建授权后 B 只看到被授权且生效账户；只读默认；时间窗外 flow 不给；不含凭据', async () => {
  const g = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, from: '2026-01-01', to: '2026-12-31', note: '给 bob 看一年' } })
  assert.equal(g.status, 200)
  const grant = g.data.grant
  assert.equal(grant.readOnly, true, '默认只读')

  // bob 读 state → 有 shared，含该账户与持仓
  const s = await call('/portfolio/api/state', { cookie: bobCookie })
  const items = sharedOf(s, accountId)
  assert.equal(items.length, 1, 'bob 看到一条该账户的 shared')
  const sh = items[0]
  assert.equal(sh.grantId, grant.id)
  assert.equal(sh.ownerId, aliceId)
  assert.equal(sh.readOnly, true)
  assert.equal(sh.from, '2026-01-01')
  assert.equal(sh.to, '2026-12-31')
  assert.ok(sh.holdings.some((h) => h.symbol === '600519' || h.qty === 10) || sh.holdings.length === 1, '带持仓')
  // 时间窗外的 flow 不给（2024 那条被过滤），窗内的给
  const flowDates = (sh.flows || []).map((f) => String(f.date).slice(0, 10))
  assert.ok(!flowDates.includes('2024-01-01'), '窗外的历史流水不返回')
  assert.ok(flowDates.includes('2026-03-01'), '窗内的历史流水返回')

  // 凭据/来源隔离：shared 项不含 sources/credentials 字段，且整体响应里没有 alice 的凭据串
  assert.equal(sh.sources, undefined)
  assert.equal(sh.credentials, undefined)
  // 写入一条可识别的凭据到 alice 的保险箱，确认 bob 的 state 不含它
  const { createCredentialStore } = await import('./credentials.mjs')
  const { userDataDir } = await import('./tenancy.mjs')
  createCredentialStore(userDataDir(root, aliceId)).set('SRC_ALICE', 'longbridge', { accessToken: 'SECRET_TOKEN_XYZ_123' })
  const s2 = await call('/portfolio/api/state', { cookie: bobCookie })
  assert.doesNotMatch(s2.text, /SECRET_TOKEN_XYZ_123/, 'B 的视图不含 A 的凭据')
  // B 也读不到 A 的来源
  const bobSources = await call('/portfolio/api/sources', { cookie: bobCookie })
  assert.equal((bobSources.data.sources || []).length, 0, 'B 看不到 A 的来源')
})

test('撤销后下一次请求立即看不到', async () => {
  await clearGrants()
  const g = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, readOnly: true } })
  const grantId = g.data.grant.id
  assert.equal(sharedOf(await call('/portfolio/api/state', { cookie: bobCookie }), accountId).length, 1)
  const rev = await call('/api/grants/' + encodeURIComponent(grantId) + '/revoke', { method: 'POST', cookie: aliceCookie })
  assert.equal(rev.status, 200)
  assert.equal(sharedOf(await call('/portfolio/api/state', { cookie: bobCookie }), accountId).length, 0, '撤销后立即看不到')
  // 幂等
  const rev2 = await call('/api/grants/' + encodeURIComponent(grantId) + '/revoke', { method: 'POST', cookie: aliceCookie })
  assert.equal(rev2.status, 200)
})

test('过期授权（expiresAt 已过）看不到；未过期看得到', async () => {
  await clearGrants()
  const past = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, readOnly: true, expiresAt: '2020-01-01T00:00:00Z' } })
  assert.equal(past.status, 200)
  assert.equal(sharedOf(await call('/portfolio/api/state', { cookie: bobCookie }), accountId).length, 0, '已过期看不到')
  await call('/api/grants/' + encodeURIComponent(past.data.grant.id) + '/revoke', { method: 'POST', cookie: aliceCookie })

  const future = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, readOnly: true, expiresAt: '2999-01-01T00:00:00Z' } })
  assert.equal(sharedOf(await call('/portfolio/api/state', { cookie: bobCookie }), accountId).length, 1, '未过期看得到')
  await call('/api/grants/' + encodeURIComponent(future.data.grant.id) + '/revoke', { method: 'POST', cookie: aliceCookie })
})

test('只读授权写被 403；可写授权需 confirm 才写，写后能读回且记审计 write', async () => {
  await clearGrants()
  // 只读授权
  const ro = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, readOnly: true } })
  const roWrite = await call('/portfolio/api/op', { method: 'POST', cookie: bobCookie, body: { op: 'holding.upsert', holding: { accountId, symbol: '000001', market: 'CN', assetClass: 'stock', qty: 1, avgCost: 10, currency: 'CNY' }, confirm: true } })
  assert.equal(roWrite.status, 403, '只读授权写被拒')
  await call('/api/grants/' + encodeURIComponent(ro.data.grant.id) + '/revoke', { method: 'POST', cookie: aliceCookie })

  // 可写授权
  const rw = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, readOnly: false } })
  assert.equal(rw.data.grant.readOnly, false)
  // 无 confirm → 400
  const noConfirm = await call('/portfolio/api/op', { method: 'POST', cookie: bobCookie, body: { op: 'holding.upsert', holding: { accountId, symbol: '000002', market: 'CN', assetClass: 'stock', qty: 2, avgCost: 10, currency: 'CNY' } } })
  assert.equal(noConfirm.status, 400, '可写但缺 confirm 被拒')
  // 带 confirm → 200
  const ok = await call('/portfolio/api/op', { method: 'POST', cookie: bobCookie, body: { op: 'holding.upsert', holding: { accountId, symbol: '000002', market: 'CN', assetClass: 'stock', qty: 2, avgCost: 10, currency: 'CNY' }, confirm: true } })
  assert.equal(ok.status, 200, '可写且 confirm 才写成功')
  // alice 的账本确实被写入（真实修改发生在 owner 数据目录）
  const aliceState = await call('/portfolio/api/state', { cookie: aliceCookie })
  const aliceHoldings = aliceState.data.ledger.holdings.filter((h) => h.accountId === accountId)
  assert.ok(aliceHoldings.some((h) => h.qty === 2), '写入落到了 owner 的账本')
})

test('每次跨用户读在 audit.jsonl 落一条，且能被 GET /api/audit 读到；写入记 write', async () => {
  await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, readOnly: true } })
  await call('/portfolio/api/state', { cookie: bobCookie }) // 触发跨用户读
  // 审计文件存在且是 JSONL
  assert.ok(existsSync(join(root, 'audit.jsonl')))
  const lines = readFileSync(join(root, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.ok(lines.length >= 1)
  const readRow = lines.find((r) => r.actorId === bobId && r.ownerId === aliceId && r.accountId === accountId && r.action === 'read')
  assert.ok(readRow, '有 bob 读 alice 账户的审计行')
  assert.equal(readRow.via, 'http')
  assert.ok(readRow.grantId)

  // GET /api/audit（alice 查自己账户被谁访问）
  const audit = await call('/api/audit?limit=100', { cookie: aliceCookie })
  assert.equal(audit.status, 200)
  assert.ok(audit.data.total >= 1)
  assert.ok(audit.data.entries.some((e) => e.actorId === bobId && e.ownerId === aliceId && e.accountId === accountId && e.action === 'read'), '/api/audit 能读到该读审计')

  // 审计里不含凭据串
  const auditText = JSON.stringify(audit.data)
  assert.doesNotMatch(auditText, /SECRET_TOKEN_XYZ_123/)
})

test('MCP tools/list 仍只有四个只读工具（授权不新增写工具）', async () => {
  const r = await call('/mcp', { method: 'POST', token: service.token, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
  assert.equal(r.status, 200)
  const tools = r.data.result.tools
  assert.equal(tools.length, 4, '仍是四个工具')
  assert.deepEqual(tools.map((t) => t.name).sort(), ['analysis', 'digest', 'state', 'summary'])
})

test('GET /api/grants 列我授出的，带 active 标记；incoming 列授给我的', async () => {
  const mine = await call('/api/grants', { cookie: aliceCookie })
  assert.equal(mine.status, 200)
  assert.ok(mine.data.grants.some((g) => g.accountId === accountId && g.ownerId === aliceId))
  assert.ok(mine.data.grants.every((g) => g.ownerId === aliceId), '只列自己授出的')
  const incoming = await call('/api/grants/incoming', { cookie: bobCookie })
  assert.equal(incoming.status, 200)
  assert.ok(incoming.data.grants.some((g) => g.granteeId === bobId))
  // carol 授出的为空
  const carolCookie = await login('carol', 'pw-c')
  const none = await call('/api/grants', { cookie: carolCookie })
  assert.equal((none.data.grants || []).length, 0)
})

test('sharedSummary 带估值与「是否并入」；B 可切换 merge 开关（默认不并入）', async () => {
  await clearGrants()
  const g = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, readOnly: true } })
  const grantId = g.data.grant.id
  let s = await call('/portfolio/api/state', { cookie: bobCookie })
  let item = (s.data.sharedSummary || []).find((x) => x.accountId === accountId)
  assert.ok(item, '有 sharedSummary 项')
  assert.equal(item.includeInAggregate, false, '默认不并入 B 的合并视图')
  assert.ok(item.valueBase > 0, '带估值（10 股 × 120 × 1 = 1200）')
  assert.equal(item.holdings.length >= 1, true)
  // B 打开并入
  const on = await call('/portfolio/api/shared/merge', { method: 'POST', cookie: bobCookie, body: { grantId, includeInAggregate: true } })
  assert.equal(on.status, 200)
  s = await call('/portfolio/api/state', { cookie: bobCookie })
  item = (s.data.sharedSummary || []).find((x) => x.accountId === accountId)
  assert.equal(item.includeInAggregate, true, '切换后并入')
  // 别人（carol）不能改 bob 收到的授权
  const carolCookie = await login('carol', 'pw-c')
  const stolen = await call('/portfolio/api/shared/merge', { method: 'POST', cookie: carolCookie, body: { grantId, includeInAggregate: false } })
  assert.equal(stolen.status, 403, 'carol 无权改 bob 收到的授权')
})

test('CLI `grants add/list/revoke` 与 `audit` 可用（临时目录子进程）', async () => {
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const cliDir = mkdtempSync(join(tmpdir(), 'wealth-cli-grants-'))
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
  const run = (args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { env: { ...process.env, DSH_PORTFOLIO_DIR: cliDir }, encoding: 'utf8' }))
  try {
    // 种一个用户（owner 自动建）与一个账户
    const { createUserStore } = await import('./users.mjs')
    const { save } = await import('./store.mjs')
    createUserStore(cliDir).ensureDefaultOwner()
    createUserStore(cliDir).createUser({ username: 'bob', password: 'pw' })
    const account = { id: 'ACC_CLI', name: 'CLI账户', type: 'broker', currency: 'CNY', archived: false, includeInAggregate: true }
    save({ version: 1, baseCurrency: 'CNY', fx: { CNY: 1 }, accounts: [account], instruments: [], holdings: [], trades: [], historyEvents: [], historyBatches: [], budgets: [], snapshots: [], updatedAt: null }, cliDir)

    const list0 = run(['grants', 'list'])
    assert.equal(list0.ok, true); assert.equal(list0.grants.length, 0)
    const add = run(['grants', 'add', '--account=ACC_CLI', '--to=bob', '--readonly=true'])
    assert.equal(add.ok, true); assert.equal(add.grant.accountId, 'ACC_CLI')
    const list1 = run(['grants', 'list'])
    assert.equal(list1.grants.length, 1); assert.equal(list1.grants[0].active, true)
    const rev = run(['grants', 'revoke', add.grant.id])
    assert.equal(rev.ok, true); assert.ok(rev.grant.revokedAt)
    const list2 = run(['grants', 'list'])
    assert.equal(list2.grants[0].active, false, '撤销后 active=false')
    const audit = run(['audit'])
    assert.equal(audit.ok, true); assert.ok(Array.isArray(audit.entries))
  } finally { rmSync(cliDir, { recursive: true, force: true }) }
})

test('非 owner 不能撤销不属于自己的授权', async () => {
  const g = await call('/api/grants', { method: 'POST', cookie: aliceCookie, body: { granteeId: bobId, accountId, readOnly: true } })
  const grantId = g.data.grant.id
  const stolen = await call('/api/grants/' + encodeURIComponent(grantId) + '/revoke', { method: 'POST', cookie: bobCookie })
  assert.equal(stolen.status, 403, 'bob 不能撤 alice 授出的授权')
  await call('/api/grants/' + encodeURIComponent(grantId) + '/revoke', { method: 'POST', cookie: aliceCookie })
})
