// stdio↔HTTP 桥的测试：给桥喂 newline-delimited JSON-RPC，验证 initialize / tools/list /
// tools/call 都经服务 /mcp 走通，且令牌错误时明确报错。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

const dir = mkdtempSync(join(tmpdir(), 'wealth-mcp-stdio-'))
process.env.DSH_PORTFOLIO_DIR = dir

const { startService } = await import('./service.mjs')
const { runStdioBridge } = await import('./mcp-stdio.mjs')

const service = await startService({ port: 0 })

// 驱动一次桥：喂一串 JSON-RPC，回收输出的 JSON-RPC 消息。
async function bridge(messages) {
  const input = new PassThrough()
  const output = new PassThrough()
  const out = []
  output.on('data', (chunk) => { for (const line of String(chunk).split('\n')) { if (line.trim()) { try { out.push(JSON.parse(line)) } catch { /* ignore */ } } } })
  const done = runStdioBridge({ port: service.port, input, output })
  for (const m of messages) input.write(JSON.stringify(m) + '\n')
  input.end()
  await done
  return out
}

test.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })

test('stdio 桥：initialize / tools/list / tools/call 都经服务 /mcp 走通', async () => {
  // 先经 HTTP 写一条账户供 state 读取
  await fetch(`http://127.0.0.1:${service.port}/portfolio/api/op`, { method: 'POST', headers: { authorization: 'Bearer ' + service.token, 'content-type': 'application/json' }, body: JSON.stringify({ op: 'account.upsert', name: 'stdio 桥测试账户', currency: 'CNY' }) })

  const out = await bridge([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'state', arguments: {} } },
  ])
  const byId = new Map(out.map((m) => [m.id, m]))
  assert.equal(byId.get(1).result.serverInfo.name, 'dsh-wealth')
  const names = byId.get(2).result.tools.map((t) => t.name).sort()
  assert.deepEqual(names, ['analysis', 'digest', 'state', 'summary'])
  const state = byId.get(3).result.structuredContent
  assert.ok(state.ledger.accounts.some((a) => a.name === 'stdio 桥测试账户'))
})

test('stdio 桥：服务在但令牌不对 → 明确报鉴权错误（不回显令牌）', async () => {
  writeFileSync(join(dir, 'service.token'), 'wrong-token-value')
  try {
    const out = await bridge([{ jsonrpc: '2.0', id: 9, method: 'tools/list' }])
    const reply = out.find((m) => m.id === 9)
    assert.ok(reply.error, '应返回错误')
    assert.match(reply.error.message, /鉴权/)
    assert.doesNotMatch(JSON.stringify(reply), /wrong-token-value/)
  } finally {
    // 复原令牌，避免影响其它用例
    writeFileSync(join(dir, 'service.token'), service.token)
  }
})
