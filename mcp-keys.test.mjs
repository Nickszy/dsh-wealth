// 对外 MCP（agent key）测试：签发/撤销/过期、key 只能访问 /mcp 且仅四个只读工具、
// accountFilter 服务端强制（限 A 就绝不含 B，含 full:true / 空交集）、scopes 限制、
// service.token 行为不变、stdio 桥 --key、绑 0.0.0.0 时仍要求鉴权且状态页不含账本、
// 审计（mcp-audit.jsonl 不含 key 本体）。全部临时目录，不连券商、不碰 ~/.dsh。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'wealth-mcp-keys-'))
process.env.DSH_PORTFOLIO_DIR = dir

const { startService, isLoopbackHost, renderStatusPage } = await import('./service.mjs')
const { createMcpHttpClient } = await import('./mcp-http.mjs')
const { issueMcpKey, listMcpKeys, revokeMcpKey, findActiveMcpKey, isKeyActive, readMcpAudit } = await import('./mcp-keys.mjs')
const { runStdioBridge } = await import('./mcp-stdio.mjs')

let service = await startService({ port: 0 })
const base = () => `http://127.0.0.1:${service.port}`

async function http(path, { method = 'GET', token, key, body } = {}) {
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  if (key) headers.authorization = 'Bearer ' + key
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(base() + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let data = null; try { data = JSON.parse(text) } catch { /* html */ }
  return { status: res.status, data, text, headers: res.headers }
}

const mcp = (credential) => createMcpHttpClient({ endpoint: base() + '/mcp', headers: { authorization: 'Bearer ' + credential }, protocolVersion: '2025-06-18', deps: { timeoutMs: 8000 } })

async function seed() {
  const op = async (body) => {
    const r = await http('/portfolio/api/op', { method: 'POST', token: service.token, body })
    assert.equal(r.status, 200, JSON.stringify(body))
    return r.data
  }
  const a = await op({ op: 'account.upsert', name: 'Key 测试 A 账户', currency: 'CNY' })
  const b = await op({ op: 'account.upsert', name: 'Key 测试 B 账户', currency: 'CNY' })
  await op({ op: 'holding.upsert', accountId: a.result.account.id, symbol: '600000', market: 'CN', assetClass: 'stock', name: 'A股标的', qty: 100, avgCost: 10, manualPrice: 12, currency: 'CNY' })
  await op({ op: 'holding.upsert', accountId: b.result.account.id, symbol: '000001', market: 'CN', assetClass: 'stock', name: 'B股标的', qty: 10, avgCost: 5, manualPrice: 10, currency: 'CNY' })
  return { accA: a.result.account.id, accB: b.result.account.id }
}
const seeded = await seed()
const issuedViaApi = []
const MCP_TOOL_NAMES = ['state', 'summary', 'analysis', 'digest']

// 经管理 API 签发一条并登记（撤销用例用）
async function issueApi(input) {
  const r = await http('/api/mcp-keys', { method: 'POST', token: service.token, body: input })
  assert.equal(r.status, 200, JSON.stringify(input))
  issuedViaApi.push(r.data.key)
  return r.data
}

test.after(async () => { if (service) await service.close(); rmSync(dir, { recursive: true, force: true }) })

// ---------- 存储层：签发 / 列表 / 撤销 / 过期 ----------

test('签发：key 只返回一次，落盘只有 sha256 哈希；list 脱敏', async () => {
  const { record, key } = await issueMcpKey(dir, { name: '单测 key', accountFilter: ['ACC_X'], expiresAt: '2030-01-01T00:00:00Z', note: 'n' })
  assert.match(key, /^dwhk_[0-9a-f]{48}$/)
  assert.equal(record.name, '单测 key')
  assert.deepEqual(record.accountFilter, ['ACC_X'])
  assert.equal(record.revokedAt, null)
  assert.ok(record.keyHash && record.keyHash.length === 64)
  // 文件里没有 key 明文，只有哈希
  const raw = readFileSync(join(dir, 'mcp-keys.json'), 'utf8')
  assert.ok(!raw.includes(key), 'key 明文绝不能落盘')
  assert.ok(raw.includes(record.keyHash))
  // 列表脱敏：无 keyHash，带 active 标记
  const listed = listMcpKeys(dir).find((k) => k.id === record.id)
  assert.equal(listed.keyHash, undefined)
  assert.equal(listed.active, true)
  assert.equal(listed.keyPrefix.startsWith('dwhk_'), true)
})

test('校验：scopes 只认四个只读工具；expiresAt 必须可解析；name 必填', async () => {
  await assert.rejects(() => issueMcpKey(dir, { name: 'x', scopes: ['state', 'trade.add'] }), /只读工具/)
  await assert.rejects(() => issueMcpKey(dir, { name: 'x', expiresAt: 'not-a-date' }), /expiresAt/)
  await assert.rejects(() => issueMcpKey(dir, {}), /name/)
  // 空数组/缺省 = 全部（null 表示不限制）
  const { record } = await issueMcpKey(dir, { name: '默认全工具', scopes: [] })
  assert.equal(record.scopes, null)
})

test('撤销与过期：立即失效，findActiveMcpKey 不再返回', async () => {
  const { record, key } = await issueMcpKey(dir, { name: '待撤销' })
  assert.equal(isKeyActive(record), true)
  assert.equal((findActiveMcpKey(dir, key) || {}).id, record.id)
  const revoked = await revokeMcpKey(dir, record.id)
  assert.ok(revoked.revokedAt)
  assert.equal(isKeyActive(revoked), false)
  assert.equal(findActiveMcpKey(dir, key), null)
  // 幂等撤销；name 兜底
  const again = await revokeMcpKey(dir, record.id)
  assert.equal(again.id, record.id)
  const { record: r2, key: k2 } = await issueMcpKey(dir, { name: '按名撤销' })
  await revokeMcpKey(dir, '按名撤销')
  assert.equal(findActiveMcpKey(dir, k2), null)
  // 过期：expiresAt 在过去
  const { record: r3, key: k3 } = await issueMcpKey(dir, { name: '已过期', expiresAt: new Date(Date.now() - 1000).toISOString() })
  assert.equal(isKeyActive(r3), false)
  assert.equal(findActiveMcpKey(dir, k3), null)
  assert.equal(await revokeMcpKey(dir, '不存在'), null)
})

// ---------- service.token 行为不变 ----------

test('service.token 行为不变：/mcp 四工具全量，/portfolio/api/* 照常', async () => {
  const tools = await mcp(service.token).listTools()
  assert.deepEqual(tools.map((t) => t.name).sort(), ['analysis', 'digest', 'state', 'summary'])
  const state = await mcp(service.token).call('state')
  assert.ok(state.accountsBrief.some((a) => a.id === seeded.accA))
  assert.ok(state.accountsBrief.some((a) => a.id === seeded.accB))
  assert.equal(state.summary.totalValueBase, 1300)
  const api = await http('/portfolio/api/state', { token: service.token })
  assert.equal(api.status, 200)
})

// ---------- key 只能访问 /mcp，且仅四个只读工具 ----------

test('经 /api/mcp-keys 签发：key 只显示一次 + 注册 JSON（stdio/HTTP 两种）', async () => {
  const r = await issueApi({ name: '全量只读 key' })
  assert.match(r.key, /^dwhk_/)
  assert.equal(r.record.keyHash, undefined)
  assert.equal(r.note.includes('只'), true)
  const reg = r.registration
  const stdio = JSON.parse(reg.stdioJson)
  const entry = stdio.mcpServers['dsh-wealth']
  assert.equal(entry.command, 'node')
  assert.equal(entry.args[1], 'mcp-stdio')
  assert.equal(entry.args[2], '--key=' + r.key)
  assert.match(entry.args[0], /cli\.mjs$/)
  const httpReg = JSON.parse(reg.httpJson)
  assert.equal(httpReg.mcpServers['dsh-wealth'].url, 'http://127.0.0.1:' + service.port + '/mcp')
  assert.equal(httpReg.mcpServers['dsh-wealth'].headers.authorization, 'Bearer ' + r.key)
})

test('agent key 能走通 /mcp（四工具），但进不了任何非 /mcp 路由', async () => {
  const { key } = await issueApi({ name: '越权探针' })
  const tools = await mcp(key).listTools()
  assert.deepEqual(tools.map((t) => t.name).sort(), ['analysis', 'digest', 'state', 'summary'])
  const state = await mcp(key).call('state', { accounts: [seeded.accA] })
  assert.ok(state.accountsBrief.length >= 1)
  // 非 /mcp 路由：key 一律 401（数据 API、管理 API、审计 API、用户 API）
  assert.equal((await http('/portfolio/api/state', { key })).status, 401)
  assert.equal((await http('/portfolio/api/op', { method: 'POST', key, body: { op: 'account.upsert', name: '不该存在' } })).status, 401)
  assert.equal((await http('/api/audit', { key })).status, 401)
  assert.equal((await http('/api/mcp-keys', { key })).status, 401)
  assert.equal((await http('/api/mcp-audit', { key })).status, 401)
  assert.equal((await http('/api/users', { key })).status, 401)
})

// ---------- accountFilter 服务端强制 ----------

test('accountFilter：限 A 的 key，state/summary/analysis/digest 都不含 B', async () => {
  const { key } = await issueApi({ name: '只看A', accountFilter: [seeded.accA] })
  const c = mcp(key)
  const state = await c.call('state')
  assert.deepEqual(state.accountsBrief.map((a) => a.id), [seeded.accA])
  assert.ok(state.holdings.every((h) => h.accountId === seeded.accA))
  assert.equal(state.summary.totalValueBase, 1200)
  assert.equal(state.metrics.totalValueBase, 1200)
  // full:true 也只在过滤后的账本里展开
  const full = await c.call('state', { full: true })
  assert.deepEqual(full.ledger.accounts.map((a) => a.id), [seeded.accA])
  assert.ok(!JSON.stringify(full).includes('Key 测试 B'))
  // 请求里点名要 B：服务端强制取交集（只给 A），绝不下发 B
  const forced = await c.call('state', { accounts: [seeded.accB, seeded.accA] })
  assert.deepEqual(forced.accountsBrief.map((a) => a.id), [seeded.accA])
  // 交集为空（只请求 B）→ 空视图，不回落全量
  const none = await c.call('state', { accounts: [seeded.accB] })
  assert.deepEqual(none.accountsBrief, [])
  assert.deepEqual(none.holdings, [])
  assert.equal(none.summary.totalValueBase, 0)
  const summary = await c.call('summary')
  assert.equal(summary.summary.totalValueBase, 1200)
  const analysis = await c.call('analysis', { accounts: [seeded.accB, seeded.accA] })
  assert.deepEqual(analysis.accounts, [seeded.accA])
  assert.ok(!JSON.stringify(analysis).includes('Key 测试 B'))
  const digest = await c.call('digest', { days: 7 })
  assert.equal(digest.netWorth, 1200)
  assert.ok(!JSON.stringify(digest).includes('Key 测试 B'))
})

test('accountFilter 限 B 的 key 只见 B；无过滤的 key 见全部', async () => {
  const { key } = await issueApi({ name: '只看B', accountFilter: [seeded.accB] })
  const state = await mcp(key).call('state')
  assert.deepEqual(state.accountsBrief.map((a) => a.id), [seeded.accB])
  assert.equal(state.summary.totalValueBase, 100)
  const { key: allKey } = await issueApi({ name: '全账户只读' })
  const all = await mcp(allKey).call('state')
  assert.equal(all.summary.totalValueBase, 1300)
})

// ---------- scopes ----------

test('scopes：summary-only 的 key，tools/list 只透出 summary，调用范围外工具被拒', async () => {
  const { key } = await issueApi({ name: '只要汇总', scopes: ['summary'] })
  const tools = await mcp(key).listTools()
  assert.deepEqual(tools.map((t) => t.name), ['summary'])
  const summary = await mcp(key).call('summary')
  assert.equal(summary.summary.totalValueBase, 1300)
  // 客户端把 isError 结果转成异常：范围外工具被拒且不执行
  await assert.rejects(() => mcp(key).call('state'), /无权/)
  await assert.rejects(() => mcp(key).call('analysis'), /无权/)
})

// ---------- 撤销 / 过期（HTTP 层） ----------

test('撤销与过期的 key 调 /mcp 一律 401', async () => {
  const first = issuedViaApi[0]
  assert.match(first, /^dwhk_/)
  const tools = await mcp(first).listTools() // 撤销前可用
  assert.equal(tools.length, 4)
  const listR = await http('/api/mcp-keys', { token: service.token })
  const rec = listR.data.keys.find((k) => k.name === '全量只读 key')
  const rev = await http('/api/mcp-keys/' + encodeURIComponent(rec.id) + '/revoke', { method: 'POST', token: service.token })
  assert.equal(rev.status, 200)
  assert.ok(rev.data.record.revokedAt)
  await assert.rejects(() => mcp(first).listTools())
  const raw401 = await http('/mcp', { method: 'POST', key: first, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
  assert.equal(raw401.status, 401)
  // 过期 key
  const { key: expired } = await issueApi({ name: '昨天的 key', expiresAt: new Date(Date.now() - 60_000).toISOString() })
  const rawExpired = await http('/mcp', { method: 'POST', key: expired, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
  assert.equal(rawExpired.status, 401)
})

// ---------- 管理面权限 ----------

test('密钥管理面：无凭据 401；成员会话 403；只有 owner（令牌）可操作', async () => {
  assert.equal((await http('/api/mcp-keys')).status, 401)
  await http('/api/users', { method: 'POST', token: service.token, body: { username: 'mcpview', password: 'pw-1' } })
  const login = await http('/app/session', { method: 'POST', body: { username: 'mcpview', password: 'pw-1' } })
  assert.equal(login.status, 200)
  const cookie = (/wealth_session=([a-f0-9]+)/.exec(login.headers.get('set-cookie') || '') || [])[1]
  assert.ok(cookie, '登录应换回会话 Cookie')
  const cookieHeader = 'wealth_session=' + cookie
  const memberList = await fetch(base() + '/api/mcp-keys', { headers: { cookie: cookieHeader } })
  assert.equal(memberList.status, 403)
  const memberIssue = await fetch(base() + '/api/mcp-keys', { method: 'POST', headers: { cookie: cookieHeader, 'content-type': 'application/json' }, body: JSON.stringify({ name: '成员不该能签发' }) })
  assert.equal(memberIssue.status, 403)
  const ownerList = await http('/api/mcp-keys', { token: service.token })
  assert.equal(ownerList.status, 200)
  assert.ok(Array.isArray(ownerList.data.keys))
  assert.equal(ownerList.data.tools.join(','), 'state,summary,analysis,digest')
})

// ---------- 审计 ----------

test('审计：keyName/工具/账户范围/回环 都记录；key 本体与令牌绝不进审计', async () => {
  const result = readMcpAudit(dir, {})
  assert.ok(result.total >= 3, '应已有多次 tools/call 审计')
  const row = result.entries[0]
  assert.equal(row.via, 'mcp')
  assert.equal(row.loopback, true)
  assert.ok(MCP_TOOL_NAMES.includes(row.tool))
  const allKeys = issuedViaApi.concat('dwhk_notreal')
  const auditRaw = readFileSync(join(dir, 'mcp-audit.jsonl'), 'utf8')
  for (const k of allKeys) assert.ok(!auditRaw.includes(k), '审计不得含 key 明文')
  assert.ok(!auditRaw.includes(service.token), '审计不得含 service.token')
  assert.ok(!auditRaw.includes('keyHash'))
  // lastUsedAt 旁车已更新
  const listed = listMcpKeys(dir).find((k) => k.name === '只看A')
  assert.ok(listed.lastUsedAt, 'list 应合并 lastUsedAt')
  // HTTP 审计接口（owner）+ keyId 过滤
  const api = await http('/api/mcp-audit?limit=10', { token: service.token })
  assert.equal(api.status, 200)
  assert.ok(api.data.total >= 1)
  const target = api.data.entries[0]
  const filtered = await http('/api/mcp-audit?keyId=' + encodeURIComponent(target.keyId), { token: service.token })
  assert.ok(filtered.data.entries.every((e) => e.keyId === target.keyId))
})

// ---------- stdio 桥 --key ----------

test('stdio 桥：--key 走受限路径（accountFilter 生效）；错 key 明确报鉴权错误', async () => {
  const { key } = await issueApi({ name: 'stdio key', accountFilter: [seeded.accB] })
  async function bridge(messages, credential) {
    const { PassThrough } = await import('node:stream')
    const input = new PassThrough()
    const output = new PassThrough()
    const out = []
    output.on('data', (chunk) => { for (const line of String(chunk).split('\n')) { if (line.trim()) { try { out.push(JSON.parse(line)) } catch { /* ignore */ } } } })
    const done = runStdioBridge({ port: service.port, key: credential, input, output })
    for (const m of messages) input.write(JSON.stringify(m) + '\n')
    input.end()
    await done
    return out
  }
  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'state', arguments: {} } },
  ]
  const good = await bridge(msgs, key)
  const state = good.find((m) => m.id === 2)
  assert.equal(state.result.structuredContent.summary.totalValueBase, 100)
  assert.deepEqual(state.result.structuredContent.accountsBrief.map((a) => a.id), [seeded.accB])
  const bad = await bridge([{ jsonrpc: '2.0', id: 9, method: 'tools/list' }], 'dwhk_' + '0'.repeat(48))
  const reply = bad.find((m) => m.id === 9)
  assert.ok(reply.error)
  assert.match(reply.error.message, /鉴权/)
})

// ---------- 绑 0.0.0.0：鉴权仍强制、状态页不含账本 ----------

test('绑 0.0.0.0（lanOpen）：状态页不含账本轮廓、/mcp 仍要求 key、key 进不了数据路由', async () => {
  await service.close()
  service = await startService({ port: 0, host: '0.0.0.0' })
  assert.equal(service.lanOpen, true)
  // 经 127.0.0.1 连进来也拿的是局域网版状态页（按绑定模式选页，绝不按客户端挑）
  const page = await fetch(base() + '/').then((x) => x.text())
  assert.match(page, /对局域网开放/)
  assert.match(page, /SSH/)
  assert.ok(!page.includes('Key 测试 A'), '状态页不得含账户名')
  assert.ok(!page.includes('账户 / 持仓'), '状态页不得含账本计数')
  assert.ok(!page.includes('来源同步状态'))
  assert.ok(!page.includes(service.token))
  // health 仍只有存活信息
  const health = await http('/api/health')
  assert.equal(health.status, 200)
  assert.ok(!('accounts' in health.data))
  // /mcp：无凭据/错凭据 401；有效 key 照常可用
  assert.equal((await http('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 401)
  assert.equal((await http('/mcp', { method: 'POST', key: 'dwhk_' + '1'.repeat(48), body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })).status, 401)
  const { key } = await issueApi({ name: '局域网 key' })
  const tools = await mcp(key).listTools()
  assert.equal(tools.length, 4)
  // key 依旧进不了数据路由；token 照常
  assert.equal((await http('/portfolio/api/state', { key })).status, 401)
  assert.equal((await http('/portfolio/api/state', { token: service.token })).status, 200)
  await service.close()
  service = await startService({ port: 0 }) // 回到回环，供后续用例
})

test('DSH_WEALTH_HOST 环境变量等效 --host', async () => {
  await service.close()
  process.env.DSH_WEALTH_HOST = '0.0.0.0'
  try {
    service = await startService({ port: 0 })
    assert.equal(service.host, '0.0.0.0')
    assert.equal(service.lanOpen, true)
  } finally {
    delete process.env.DSH_WEALTH_HOST
  }
  await service.close()
  service = await startService({ port: 0 })
  assert.equal(service.lanOpen, false)
})

// ---------- 纯函数边界 ----------

test('isLoopbackHost 与 renderStatusPage（局域网版不含账本；回环版保持原样）', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('::1'), true)
  assert.equal(isLoopbackHost('127.9.9.9'), true)
  assert.equal(isLoopbackHost('0.0.0.0'), false)
  assert.equal(isLoopbackHost('192.168.1.10'), false)
  assert.equal(isLoopbackHost(''), true)
  const ledger = { updatedAt: '2026-12-08T00:00:00Z', accounts: [{ id: 'ACC', name: '秘密账户' }], holdings: [{}], trades: [], historyEvents: [] }
  const lan = renderStatusPage({ version: '9.9.9', ledger, sources: [{ name: '同花顺', lastStatus: 'ok' }], lanOpen: true })
  assert.match(lan, /对局域网开放/)
  assert.match(lan, /SSH 隧道/)
  assert.ok(!lan.includes('秘密账户'))
  assert.ok(!lan.includes('同花顺'))
  assert.ok(!lan.includes('账户 / 持仓'))
  const loop = renderStatusPage({ version: '9.9.9', ledger, sources: [{ name: '同花顺', lastStatus: 'ok', lastSuccessAt: '2026-12-08' }], lanOpen: false })
  assert.match(loop, /dsh-wealth 本机服务/)
  assert.match(loop, /账户 \/ 持仓/)
  assert.match(loop, /同花顺/)
  assert.ok(!loop.includes('对局域网开放'))
})

test('readMcpAudit 分页与 keyId 过滤', () => {
  const all = readMcpAudit(dir, { limit: 2, offset: 0 })
  assert.equal(all.entries.length, 2)
  const next = readMcpAudit(dir, { limit: 2, offset: 2 })
  assert.ok(next.entries[0].at <= all.entries[all.entries.length - 1].at, '分页应按时间倒序推进')
})
