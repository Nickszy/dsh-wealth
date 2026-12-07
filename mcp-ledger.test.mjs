// 只读 MCP 入口的测试：走真实 Streamable-HTTP 客户端（仓库自带 mcp-http.mjs），
// 覆盖工具清单（只有四个只读）、四个工具的字段与 api/state 一致、令牌校验、
// 拒绝写操作、GET 不支持。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'wealth-mcp-'))
process.env.DSH_PORTFOLIO_DIR = dir

const { startService } = await import('./service.mjs')
const { createMcpHttpClient } = await import('./mcp-http.mjs')

const service = await startService({ port: 0 })
const base = `http://127.0.0.1:${service.port}`

function client(token) {
  return createMcpHttpClient({ endpoint: base + '/mcp', headers: { authorization: 'Bearer ' + token }, protocolVersion: '2025-06-18', deps: { timeoutMs: 8000 } })
}

test.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })

test('先经 HTTP 路由写一条账户，供只读工具读取', async () => {
  const r = await fetch(base + '/portfolio/api/op', { method: 'POST', headers: { authorization: 'Bearer ' + service.token, 'content-type': 'application/json' }, body: JSON.stringify({ op: 'account.upsert', name: 'MCP 测试账户', currency: 'CNY' }) })
  assert.equal(r.status, 200)
})

test('工具清单只有四个只读工具，没有写操作', async () => {
  const tools = await client(service.token).listTools()
  const names = tools.map((t) => t.name).sort()
  assert.deepEqual(names, ['analysis', 'digest', 'state', 'summary'])
  // 确认没有 write/op 类工具
  for (const word of ['write', 'op', 'upsert', 'trade', 'holding', 'account']) {
    assert.ok(!names.includes(word), '不应暴露写工具: ' + word)
  }
})

test('state 工具字段与 api/state 一致、不多给（读前刷新新增 freshness/refreshed）', async () => {
  const mcp = client(service.token)
  const state = await mcp.call('state')
  const keys = Object.keys(state).sort()
  assert.deepEqual(keys, ['analysis', 'freshness', 'ledger', 'refreshed', 'summary', 'version'])
  // 读前刷新新增字段：无来源配置时 freshness 为空数组，refreshed 也是空数组
  assert.deepEqual(state.freshness, [])
  assert.deepEqual(state.refreshed, [])
  assert.ok(state.ledger.accounts.some((a) => a.name === 'MCP 测试账户'))
  // 与 HTTP api/state 的 ledger 一致
  const http = await fetch(base + '/portfolio/api/state', { headers: { authorization: 'Bearer ' + service.token } }).then((x) => x.json())
  assert.equal(state.ledger.updatedAt, http.ledger.updatedAt)
})

test('summary / analysis / digest 三个只读工具都可用', async () => {
  const mcp = client(service.token)
  const summary = await mcp.call('summary')
  assert.ok(summary.summary && typeof summary.summary === 'object')
  const analysis = await mcp.call('analysis', { accounts: [] })
  assert.ok(analysis.analysis && typeof analysis.analysis === 'object')
  const digest = await mcp.call('digest', { days: 5 })
  assert.ok(digest && typeof digest === 'object')
})

test('工具调用不会写账本（只读）', async () => {
  const before = await fetch(base + '/portfolio/api/state', { headers: { authorization: 'Bearer ' + service.token } }).then((x) => x.json())
  const mcp = client(service.token)
  await mcp.call('state'); await mcp.call('summary'); await mcp.call('analysis', {}); await mcp.call('digest', {})
  const after = await fetch(base + '/portfolio/api/state', { headers: { authorization: 'Bearer ' + service.token } }).then((x) => x.json())
  assert.equal(before.ledger.updatedAt, after.ledger.updatedAt, '只读工具不应改动账本')
})

test('未知工具（含写操作名）返回错误，不执行', async () => {
  const mcp = client(service.token)
  await assert.rejects(() => mcp.call('op', { op: 'account.upsert', name: 'x' }))
  await assert.rejects(() => mcp.call('account.upsert', {}))
})

test('令牌校验：无/错令牌 401；GET /mcp 不支持', async () => {
  const noToken = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  assert.equal(noToken.status, 401)
  const badToken = await fetch(base + '/mcp', { method: 'POST', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  assert.equal(badToken.status, 401)
  const get = await fetch(base + '/mcp', { headers: { authorization: 'Bearer ' + service.token } })
  assert.equal(get.status, 405)
})
