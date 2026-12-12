// MCP 请求记录：打码单测（敏感字段不落盘）、追加/读取/分页/过滤、
// 写失败不抛，以及经真实服务端口（port 0）的接口集成（/api 与 /portfolio/api 两条路由）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// store.mjs 在模块加载时按 DSH_PORTFOLIO_DIR 定 DATA_DIR：必须在 import 它之前设好临时目录
// （与 mcp-ledger.test.mjs / service.test.mjs 同一口径），绝不碰真实 ~/.dsh 数据目录。
const svcDir = mkdtempSync(join(tmpdir(), 'wealth-mcp-reqlog-svc-'))
process.env.DSH_PORTFOLIO_DIR = svcDir

const { sanitizeParams, appendMcpRequest, readMcpRequests, mcpRequestsFile, summarizeResult } = await import('./mcp-request-log.mjs')

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('sanitizeParams：令牌/密钥/Cookie/账号类字段一律打码，长字符串截断', () => {
  const out = sanitizeParams({
    accessToken: 'tok-live-1234567890abcdef',
    api_key: 'sk-should-not-appear',
    nested: { cookie: 'sess=abc123secret', keep: 7, authorization: 'Bearer xyzsecret' },
    accounts: ['ACC-SECRET-99', 'ACC2'],
    accountId: 'ACC-SECRET-99',
    note: 'Authorization Bearer ' + 'x'.repeat(120),
    days: 7,
    full: true,
    include: ['trades'],
  })
  const flat = JSON.stringify(out)
  assert.ok(!flat.includes('tok-live-1234567890abcdef'), 'accessToken 原文不得出现')
  assert.ok(!flat.includes('sk-should-not-appear'), 'api_key 原文不得出现')
  assert.ok(!flat.includes('abc123secret'), 'cookie 原文不得出现')
  assert.ok(!flat.includes('xyzsecret'), 'authorization 原文不得出现')
  assert.ok(!flat.includes('ACC-SECRET-99'), '账号原文不得出现')
  assert.ok(!flat.includes('ACC2'), '账号数组元素原文不得出现')
  assert.equal(out.accessToken, '***')
  assert.equal(out.nested.keep, 7, '普通数值字段保留')
  assert.deepEqual(out.accounts, ['***', '***'], '账号数组逐项打码、长度保留')
  assert.equal(out.days, 7)
  assert.equal(out.full, true)
  assert.deepEqual(out.include, ['trades'])
  assert.ok(out.note.length <= 82, '长字符串截断（80 + 省略号）')
  assert.ok(!out.note.includes('x'.repeat(100)), '截断后不应保留长尾')
})

test('追加与读取：最近优先、按工具/状态过滤、分页', () => {
  const dir = tempDir('wealth-mcp-reqlog-')
  try {
    appendMcpRequest(dir, { tool: 'state', params: { accounts: ['A1-secret'] }, ok: true, durationMs: 12, resultSummary: summarizeResult({ holdings: [1, 2], accountsBrief: [1] }) })
    appendMcpRequest(dir, { tool: 'summary', params: {}, ok: false, errorCode: 'tool-error', error: 'boom', durationMs: 3 })
    appendMcpRequest(dir, { tool: 'state', params: { full: true }, ok: false, errorCode: 'unknown-tool', error: '未知工具', durationMs: 1 })

    const all = readMcpRequests(dir, {})
    assert.equal(all.total, 3)
    assert.equal(all.entries[0].tool, 'state', '最近一条在最前')
    assert.equal(all.entries[0].ok, false)
    assert.equal(all.entries[0].errorCode, 'unknown-tool')
    assert.equal(all.entries[2].result.holdings, 2)

    const byTool = readMcpRequests(dir, { tool: 'state' })
    assert.equal(byTool.total, 2)
    const byStatus = readMcpRequests(dir, { status: 'error' })
    assert.equal(byStatus.total, 2)
    assert.ok(byStatus.entries.every((e) => e.ok === false))
    const okOnly = readMcpRequests(dir, { status: 'ok' })
    assert.equal(okOnly.total, 1)
    assert.equal(okOnly.entries[0].tool, 'state')
    // 落盘原文也不含账号明文
    assert.ok(!readFileSync(join(dir, 'mcp-requests.jsonl'), 'utf8').includes('A1-secret'))

    const page = readMcpRequests(dir, { limit: 2, offset: 2 })
    assert.equal(page.total, 3)
    assert.equal(page.entries.length, 1)
    assert.equal(page.entries[0].tool, 'state')
    assert.equal(page.entries[0].ok, true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('日志写失败不抛错（根目录是个文件时 append 返回 null，读取为空）', () => {
  const dir = tempDir('wealth-mcp-reqlog-fail-')
  try {
    const fileAsDir = join(dir, 'not-a-dir')
    writeFileSync(fileAsDir, 'x')
    const row = appendMcpRequest(fileAsDir, { tool: 'state', params: {}, ok: true, durationMs: 1 })
    assert.equal(row, null)
    assert.deepEqual(readMcpRequests(fileAsDir, {}), { entries: [], total: 0 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('DSH_MCP_REQUESTS_FILE 覆盖默认路径', () => {
  const dir = tempDir('wealth-mcp-reqlog-env-')
  const custom = join(dir, 'custom-log.jsonl')
  const prev = process.env.DSH_MCP_REQUESTS_FILE
  process.env.DSH_MCP_REQUESTS_FILE = custom
  try {
    assert.equal(mcpRequestsFile(dir), custom)
    appendMcpRequest(dir, { tool: 'digest', params: { days: 3 }, ok: true, durationMs: 5 })
    assert.ok(existsSync(custom))
    const read = readMcpRequests(dir, {})
    assert.equal(read.total, 1)
    assert.equal(read.entries[0].tool, 'digest')
  } finally {
    if (prev === undefined) delete process.env.DSH_MCP_REQUESTS_FILE
    else process.env.DSH_MCP_REQUESTS_FILE = prev
    rmSync(dir, { recursive: true, force: true })
  }
})

test('summarizeResult 只数条数与字节数，不带正文', () => {
  const summary = summarizeResult({ holdings: [{ secretSymbol: 'SHOULD-NOT-LEAK' }], accountsBrief: [], refreshed: ['s1'] })
  assert.equal(summary.holdings, 1)
  assert.equal(summary.accountsBrief, 0)
  assert.equal(summary.refreshed, 1)
  assert.equal(typeof summary.bytes, 'number')
  assert.ok(!JSON.stringify(summary).includes('SHOULD-NOT-LEAK'))
  assert.equal(summarizeResult(null), null)
})

// ---- 经真实服务（临时目录 + 空闲端口 0）的集成：MCP 调用落记录、两条只读接口可查 ----

const { startService } = await import('./service.mjs')
const service = await startService({ port: 0 })
const base = `http://127.0.0.1:${service.port}`

test.after(async () => { await service.close(); rmSync(svcDir, { recursive: true, force: true }) })

async function rpc(body) {
  const r = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + service.token, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: r.status, data: await r.json().catch(() => null) }
}

test('tools/call 成功与失败都落一行，且参数里的账号明文不落盘', async () => {
  const okCall = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'state', arguments: { accounts: ['ACC-SECRET-INTEGRATION'] } } })
  assert.equal(okCall.status, 200)
  assert.equal(okCall.data.result.isError, false)

  const badCall = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'no-such-tool', arguments: {} } })
  assert.equal(badCall.data.result.isError, true)

  const raw = readFileSync(join(svcDir, 'mcp-requests.jsonl'), 'utf8')
  assert.ok(!raw.includes('ACC-SECRET-INTEGRATION'), '日志文件不得包含账号明文')

  const auth = { authorization: 'Bearer ' + service.token, accept: 'application/json' }
  const listR = await fetch(base + '/api/mcp-requests?limit=50', { headers: auth })
  assert.equal(listR.status, 200)
  const list = await listR.json()
  assert.ok(list.ok)
  assert.equal(list.total, 2)
  const stateRow = list.entries.find((e) => e.tool === 'state')
  assert.ok(stateRow, '应有 state 成功行')
  assert.equal(stateRow.ok, true)
  assert.ok(typeof stateRow.durationMs === 'number' && stateRow.durationMs >= 0)
  assert.equal(stateRow.params.accounts[0], '***')
  const errRow = list.entries.find((e) => e.tool === 'no-such-tool')
  assert.ok(errRow, '应有失败行')
  assert.equal(errRow.ok, false)
  assert.equal(errRow.errorCode, 'unknown-tool')

  // 过滤 + 分页（接口层）
  const filtered = await (await fetch(base + '/api/mcp-requests?status=error', { headers: auth })).json()
  assert.equal(filtered.total, 1)
  const paged = await (await fetch(base + '/api/mcp-requests?limit=1&offset=1', { headers: auth })).json()
  assert.equal(paged.total, 2)
  assert.equal(paged.entries.length, 1)

  // /portfolio/api/mcp-requests 同一条接口在插件路由表里同样可用
  const portfolioList = await (await fetch(base + '/portfolio/api/mcp-requests?tool=state', { headers: auth })).json()
  assert.ok(portfolioList.ok)
  assert.equal(portfolioList.total, 1)

  // 鉴权：无令牌 401
  const anon = await fetch(base + '/api/mcp-requests', { headers: { accept: 'application/json' } })
  assert.equal(anon.status, 401)
})
