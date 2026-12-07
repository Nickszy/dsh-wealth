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
const { buildCompactState } = await import('./mcp-ledger.mjs')
const { summarize } = await import('./store.mjs')

const service = await startService({ port: 0 })
const base = `http://127.0.0.1:${service.port}`
let seedAccountId = null
let seedInstrumentId = null

function client(token) {
  return createMcpHttpClient({ endpoint: base + '/mcp', headers: { authorization: 'Bearer ' + token }, protocolVersion: '2025-06-18', deps: { timeoutMs: 8000 } })
}

test.after(async () => { await service.close(); rmSync(dir, { recursive: true, force: true }) })

test('先经 HTTP 路由写账户/持仓/流水，供只读工具读取', async () => {
  const op = async (body) => {
    const r = await fetch(base + '/portfolio/api/op', { method: 'POST', headers: { authorization: 'Bearer ' + service.token, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal(r.status, 200, JSON.stringify(body))
    return r.json()
  }
  const acc = await op({ op: 'account.upsert', name: 'MCP 测试账户', currency: 'CNY' })
  seedAccountId = acc.result.account.id
  const hold = await op({ op: 'holding.upsert', accountId: seedAccountId, symbol: '600000', market: 'CN', assetClass: 'stock', name: '测试标的', qty: 100, avgCost: 10, manualPrice: 12, currency: 'CNY' })
  seedInstrumentId = hold.result.holding.instrumentId
  // applyHoldings:false → 只归档流水，不改写上面的持仓数量，便于断言。
  await op({ op: 'trade.add', accountId: seedAccountId, symbol: '600000', market: 'CN', side: 'buy', qty: 10, price: 11, currency: 'CNY', applyHoldings: false })
  await op({ op: 'historyEvent.add', accountId: seedAccountId, kind: 'dividend', date: '2026-01-05', cashAmount: 50, symbol: '600000', market: 'CN', currency: 'CNY' })
})

test('工具清单只有四个只读工具，没有写操作', async () => {
  const tools = await client(service.token).listTools()
  const names = tools.map((t) => t.name).sort()
  assert.deepEqual(names, ['analysis', 'digest', 'state', 'summary'])
  // 确认没有 write/op 类工具
  for (const word of ['write', 'op', 'upsert', 'trade', 'holding', 'account']) {
    assert.ok(!names.includes(word), '不应暴露写工具: ' + word)
  }
  // state 的参数透出在 schema 里：full / accounts / include（明细按需）+ fresh / wait（读刷新，工具数不变=4）
  const state = tools.find((t) => t.name === 'state')
  assert.deepEqual(Object.keys(state.inputSchema.properties).sort(), ['accounts', 'fresh', 'full', 'include', 'wait'])
  assert.deepEqual(state.inputSchema.properties.include.items.enum.sort(), ['history', 'instruments', 'trades'])
})

test('state 默认紧凑：只给 summary/holdings/accountsBrief/metrics，不含 ledger/historyEvents/trades/instruments', async () => {
  const mcp = client(service.token)
  const state = await mcp.call('state')
  const keys = Object.keys(state).sort()
  assert.deepEqual(keys, ['accountsBrief', 'freshness', 'holdings', 'metrics', 'refreshed', 'summary', 'version'])
  // 默认绝不含整本 ledger 与流水/标的明细（这些是大头）
  for (const big of ['ledger', 'historyEvents', 'trades', 'instruments', 'analysis']) {
    assert.ok(!(big in state), '默认紧凑不应含 ' + big)
  }
  assert.deepEqual(state.freshness, [])
  assert.deepEqual(state.refreshed, [])
  // holdings 是归一化后的数组，带标的与账户名，无需再拉 instruments
  assert.ok(Array.isArray(state.holdings) && state.holdings.length >= 1)
  const h = state.holdings.find((x) => x.instrumentId === seedInstrumentId)
  assert.ok(h, '应含种子持仓')
  assert.equal(h.symbol, '600000')
  assert.equal(h.name, '测试标的')
  assert.equal(h.accountName, 'MCP 测试账户')
  assert.equal(h.qty, 100)
  assert.equal(h.price, 12) // 手填价优先
  assert.equal(h.value, 1200)
  // accountsBrief：账户 id/name/type/币种/是否合并
  const acc = state.accountsBrief.find((a) => a.id === seedAccountId)
  assert.ok(acc)
  assert.equal(acc.name, 'MCP 测试账户')
  assert.equal(acc.currency, 'CNY')
  assert.equal(acc.includeInAggregate, true)
  // metrics：总资产/成本/浮动盈亏/配置占比
  assert.equal(state.metrics.baseCurrency, 'CNY')
  assert.equal(state.metrics.totalValueBase, 1200)
  assert.ok(Array.isArray(state.metrics.allocation.byAssetClass))
  assert.ok('change7d' in state.metrics)
})

test('state full:true 与旧结构一致（ledger/summary/analysis + freshness/refreshed），ledger 与 HTTP api/state 一致', async () => {
  const mcp = client(service.token)
  const full = await mcp.call('state', { full: true })
  assert.deepEqual(Object.keys(full).sort(), ['analysis', 'freshness', 'ledger', 'refreshed', 'summary', 'version'])
  assert.ok(full.ledger.accounts.some((a) => a.name === 'MCP 测试账户'))
  assert.ok(full.ledger.historyEvents.length >= 1, 'full 应含流水明细')
  const http = await fetch(base + '/portfolio/api/state', { headers: { authorization: 'Bearer ' + service.token } }).then((x) => x.json())
  assert.equal(full.ledger.updatedAt, http.ledger.updatedAt)
  // 紧凑 < 完整：同等数据下默认 state 显著更小
  const compact = await mcp.call('state')
  assert.ok(JSON.stringify(compact).length < JSON.stringify(full).length)
})

test('state include 指定才带明细：history/trades/instruments 默认都不带', async () => {
  const mcp = client(service.token)
  const base0 = await mcp.call('state')
  assert.ok(!('historyEvents' in base0) && !('trades' in base0) && !('instruments' in base0))
  const withHistory = await mcp.call('state', { include: ['history'] })
  assert.ok(Array.isArray(withHistory.historyEvents) && withHistory.historyEvents.length >= 1)
  assert.ok(!('trades' in withHistory))
  const withTrades = await mcp.call('state', { include: ['trades', 'instruments'] })
  assert.ok(Array.isArray(withTrades.trades) && withTrades.trades.length >= 1)
  assert.ok(Array.isArray(withTrades.instruments) && withTrades.instruments.length >= 1)
  assert.ok(!('historyEvents' in withTrades))
  // holdings 行在 include instruments 时附带整条标的信息
  const h = withTrades.holdings.find((x) => x.instrumentId === seedInstrumentId)
  assert.ok(h && h.instrument && h.instrument.symbol === '600000')
})

test('state accounts:[ids] 只返回指定账户的数据', async () => {
  const mcp = client(service.token)
  const scoped = await mcp.call('state', { accounts: [seedAccountId] })
  assert.ok(scoped.accountsBrief.every((a) => a.id === seedAccountId))
  assert.ok(scoped.holdings.every((h) => h.accountId === seedAccountId))
  // 不存在的账户 → 空视图，不报错
  const none = await mcp.call('state', { accounts: ['ACC_NOT_EXIST'] })
  assert.deepEqual(none.accountsBrief, [])
  assert.deepEqual(none.holdings, [])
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

// ---------- 边界：空账本 / 大账本（直接打纯函数 buildCompactState，不新增工具） ----------

test('紧凑 state 边界：空账本不崩，给出空数组与零指标', () => {
  const empty = { version: 1, baseCurrency: 'CNY', fx: { CNY: 1 }, accounts: [], instruments: [], holdings: [], trades: [], historyEvents: [], historyBatches: [], budgets: [], snapshots: [], updatedAt: null }
  const s = buildCompactState(empty)
  assert.deepEqual(Object.keys(s).sort(), ['accountsBrief', 'holdings', 'metrics', 'summary', 'version'])
  assert.deepEqual(s.holdings, [])
  assert.deepEqual(s.accountsBrief, [])
  assert.equal(s.metrics.totalValueBase, 0)
  assert.equal(s.metrics.change7d, null) // 无快照样本
  assert.deepEqual(s.metrics.allocation.byAssetClass, [])
})

test('紧凑 state 边界：大账本仍不含明细、字节量远小于整本', () => {
  const accounts = [], instruments = [], holdings = [], trades = [], historyEvents = [], snapshots = []
  for (let i = 0; i < 200; i++) instruments.push({ id: 'INS' + i, symbol: String(600000 + i), name: '标的' + i, market: 'CN', assetClass: i % 2 ? 'stock' : 'fund', currency: 'CNY' })
  for (let a = 0; a < 8; a++) {
    const aid = 'ACC' + a
    accounts.push({ id: aid, name: '账户' + a, type: 'broker', currency: 'CNY' })
    for (let h = 0; h < 20; h++) holdings.push({ id: 'POS' + a + '_' + h, accountId: aid, instrumentId: instruments[(a * 20 + h) % 200].id, qty: 100, avgCost: 10, manualPrice: 11, currency: 'CNY' })
    for (let t = 0; t < 200; t++) trades.push({ id: 'TRD' + a + '_' + t, accountId: aid, instrumentId: instruments[t % 200].id, side: 'buy', qty: 1, price: 10, fee: 0, currency: 'CNY', date: '2026-01-01' })
    for (let e = 0; e < 800; e++) historyEvents.push({ id: 'EVT' + a + '_' + e, accountId: aid, kind: 'dividend', date: '2025-06-01', cashAmount: 10, currency: 'CNY', note: 'n' + e })
  }
  for (let s = 0; s < 260; s++) snapshots.push({ date: new Date(Date.UTC(2026, 0, 1) + s * 86400000).toISOString().slice(0, 10), baseCurrency: 'CNY', totalValueBase: 100000 + s, totalCostBase: 90000, totalPnlBase: 10000 + s, accounts: accounts.map((x) => ({ accountId: x.id, valueBase: 1000, costBase: 900, pnlBase: 100, weight: 0.125 })) })
  const db = { version: 1, baseCurrency: 'CNY', fx: { CNY: 1 }, accounts, instruments, holdings, trades, historyEvents, historyBatches: [], budgets: [], snapshots, updatedAt: '2026-12-07T00:00:00.000Z' }
  const compact = buildCompactState(db)
  assert.ok(!('historyEvents' in compact) && !('trades' in compact) && !('instruments' in compact))
  assert.equal(compact.holdings.length, 160)
  assert.equal(compact.accountsBrief.length, 8)
  // 净值Trend 保留但每条不再带逐账户明细
  assert.equal(compact.summary.history.length, 260)
  assert.ok(!('accounts' in compact.summary.history[0]), '快照只留趋势，不含逐账户明细')
  const compactBytes = Buffer.byteLength(JSON.stringify(compact))
  const fullBytes = Buffer.byteLength(JSON.stringify({ ledger: db, summary: summarize(db) }))
  // 默认紧凑比整本至少小一个数量级（>10x）
  assert.ok(fullBytes / compactBytes > 10, `紧凑应比整本小一个数量级以上：compact=${compactBytes} full=${fullBytes}`)
})
