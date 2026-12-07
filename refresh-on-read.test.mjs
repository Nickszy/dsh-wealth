// 读前刷新（refresh-on-read）的测试。
//
// 单元部分：createSyncService + createReadRefresher，注入时钟与假 fetchSnapshot
//（与 sync.test.mjs 同一套路），不连真实券商、不读 ~/.dsh。
// 集成部分：真实 startService（临时目录账本 + 本机假快照服务），覆盖 HTTP 三个读入口、
// sources.json 直改时间戳模拟「数据变旧」，以及 MCP 工具清单仍只有四个只读工具。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

// 先钉住临时数据目录，再加载任何会静态绑定 DATA_DIR 的仓库模块（store.mjs 在
// import 时读取 DSH_PORTFOLIO_DIR）——与 service.test.mjs / mcp-ledger.test.mjs 同一纪律，
// 保证测试永远不碰真实 ~/.dsh。
const dir = mkdtempSync(join(tmpdir(), 'wealth-refresh-'))
process.env.DSH_PORTFOLIO_DIR = dir

const { createSyncService } = await import('./sync.mjs')
const { createReadRefresher, refreshConfigFromEnv, DEFAULT_MAX_AGE_MINUTES, DEFAULT_MIN_GAP_MINUTES } = await import('./refresh-on-read.mjs')

const MINUTE = 60_000
const row = (symbol = '00700', extra = {}) => ({ symbol, name: '测试标的', market: 'HK', assetClass: 'stock', currency: 'HKD', qty: 100, avgCost: 300, manualPrice: 400, ...extra })
const snapshot = (extra = {}) => ({ holdings: [row()], complete: true, warnings: [], queriedAt: '2026-11-07T00:00:00Z', uploadedAt: null, quoteDate: null, ...extra })

// 与 sync.test.mjs 相同骨架的服务夹具：注入时钟/账本/抓取，返回句柄供断言。
// extra.fetchSnapshot（如给）也会被计数，方便「拉了几次」的断言。
function setup(extra = {}) {
  const ledger = { baseCurrency: 'CNY', fx: { CNY: 1, HKD: 0.9 }, accounts: [{ id: 'a', name: '港股', currency: 'HKD' }, { id: 'b', name: '人民币', currency: 'CNY' }], instruments: [], holdings: [], trades: [], snapshots: [], updatedAt: null }
  const records = []
  let clock = extra.clockStart ?? Date.parse('2026-11-06T02:00:00Z') // 周五，避开 tick 周末规则
  let pulls = 0
  const config = { read: () => structuredClone(records), write: (all) => { records.length = 0; records.push(...structuredClone(all)) } }
  const entries = {}
  const credentials = {
    get: (id) => structuredClone(entries[id] || {}),
    set: (id, _kind, value) => { entries[id] = { ...(entries[id] || {}), ...value } },
    remove: (id) => { delete entries[id] },
    configured: (id) => Object.keys(entries[id] || {}).length > 0,
  }
  const fetchSnapshot = extra.fetchSnapshot
    ? async (...args) => { pulls++; return extra.fetchSnapshot(...args) }
    : async () => { pulls++; return snapshot() }
  const { fetchSnapshot: _ignored, clockStart: _alsoIgnored, ...passthrough } = extra
  const service = createSyncService({ get: () => null }, {
    config, credentials, fetchSnapshot,
    load: () => structuredClone(ledger),
    save: (db) => { Object.assign(ledger, structuredClone(db), { updatedAt: new Date(clock).toISOString() }) },
    now: () => clock,
    catalogFetch: async () => { throw new Error('catalog offline') },
    ...passthrough,
  })
  const source = { name: '来源A', connector: 'custom', transport: 'http', accountId: 'a', url: 'http://127.0.0.1:9/snapshot', schedule: { kind: 'interval', minutes: 0 }, enabled: true }
  const add = (over = {}) => service.saveSource({ ...source, ...over }).sources.at(-1)
  const refresher = (over = {}) => createReadRefresher({ sync: service, now: () => clock, maxAgeMs: 60 * MINUTE, minGapMs: 5 * MINUTE, ...over })
  return {
    service, add, refresher, records,
    pulls: () => pulls,
    advance: (ms) => { clock += ms },
    clock: () => clock,
    record: (index = 0) => records[index],
    patchRecord: (changes, index = 0) => Object.assign(records[index], changes),
  }
}

test('createReadRefresher 需要一个同步服务实例', () => {
  assert.throws(() => createReadRefresher({}), /同步服务/)
})

test('refreshConfigFromEnv：环境变量可覆盖，缺失/非法回落默认值', () => {
  const base = refreshConfigFromEnv({})
  assert.equal(base.maxAgeMs, DEFAULT_MAX_AGE_MINUTES * MINUTE)
  assert.equal(base.minGapMs, DEFAULT_MIN_GAP_MINUTES * MINUTE)
  assert.equal(base.waitDefault, false, '默认秒回（waitDefault=false）')
  assert.deepEqual(refreshConfigFromEnv({ DSH_WEALTH_REFRESH_MAX_AGE_MINUTES: '15', DSH_WEALTH_REFRESH_MIN_GAP_MINUTES: '2' }), { maxAgeMs: 15 * MINUTE, minGapMs: 2 * MINUTE, waitDefault: false })
  assert.deepEqual(refreshConfigFromEnv({ DSH_WEALTH_REFRESH_MAX_AGE_MINUTES: 'abc', DSH_WEALTH_REFRESH_MIN_GAP_MINUTES: '0' }), base, '非法值回落默认')
})

test('DSH_WEALTH_REFRESH_WAIT_DEFAULT：1 翻转为等、0 保持秒回、非法回落默认', () => {
  assert.equal(refreshConfigFromEnv({ DSH_WEALTH_REFRESH_WAIT_DEFAULT: '1' }).waitDefault, true)
  assert.equal(refreshConfigFromEnv({ DSH_WEALTH_REFRESH_WAIT_DEFAULT: 'true' }).waitDefault, true)
  assert.equal(refreshConfigFromEnv({ DSH_WEALTH_REFRESH_WAIT_DEFAULT: '0' }).waitDefault, false)
  assert.equal(refreshConfigFromEnv({ DSH_WEALTH_REFRESH_WAIT_DEFAULT: 'off' }).waitDefault, false)
  assert.equal(refreshConfigFromEnv({ DSH_WEALTH_REFRESH_WAIT_DEFAULT: 'maybe' }).waitDefault, false, '非法值回落内置默认 false')
})

test('超阈值的来源读前拉一次；未超阈值的不拉；freshness 反映刷新后的状态', async () => {
  const f = setup()
  const a = f.add({ name: '来源A', accountId: 'a' })
  await f.service.sync(a.id) // T0：A 上次成功
  f.advance(30 * MINUTE)
  const b = f.add({ name: '来源B', accountId: 'b' })
  await f.service.sync(b.id) // T30：B 上次成功
  f.advance(31 * MINUTE) // T61：A 距上次成功 61 分钟（过期），B 31 分钟（新鲜）
  const r = await f.refresher().ensureFresh({ wait: true })
  assert.equal(f.pulls(), 3, '两次种子同步 + 只补拉过期的 A')
  assert.deepEqual(r.refreshed, [a.id])
  const byId = new Map(r.freshness.map((x) => [x.id, x]))
  assert.equal(byId.get(a.id).stale, false, '刷新成功后 A 不再过期')
  assert.equal(byId.get(b.id).stale, false, '31 分钟的 B 未超阈值')
  assert.equal(byId.get(b.id).lastSuccessAt, new Date(f.clock() - 31 * MINUTE).toISOString())
  assert.deepEqual(Object.keys(byId.get(a.id)).sort(), ['id', 'lastStatus', 'lastSuccessAt', 'name', 'stale'])
  const again = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(again.refreshed, [], '刚刷新过（未超阈值）的来源不再拉')
  assert.equal(f.pulls(), 3)
})

test('距上次尝试不足 minGap 的过期来源不重复拉；过了间隔才拉', async () => {
  const f = setup()
  const a = f.add()
  // 从未成功 + 1 分钟前刚试过：过期，但还在最小间隔内。
  f.patchRecord({ lastStatus: 'error', lastError: '连接超时', lastAttemptAt: new Date(f.clock() - 1 * MINUTE).toISOString(), lastSuccessAt: null })
  const r1 = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r1.refreshed, [], 'minGap 内不重复拉')
  assert.equal(f.pulls(), 0)
  assert.equal(r1.freshness[0].stale, true, '不拉不影响过期判定')
  f.advance(5 * MINUTE)
  const r2 = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r2.refreshed, [a.id], '过了最小间隔才拉')
  assert.equal(f.pulls(), 1)
  assert.equal(r2.freshness[0].stale, false, '这次拉取成功了')
})

test('限流（429/限流字样）的来源不提前拉，即使已过期且过了最小间隔', async () => {
  const f = setup()
  const a = f.add()
  await f.service.sync(a.id)
  f.patchRecord({
    lastStatus: 'error', lastError: '同步失败：HTTP 429 Too Many Requests，请稍后再试',
    lastSuccessAt: new Date(f.clock() - 120 * MINUTE).toISOString(),
    lastAttemptAt: new Date(f.clock() - 60 * MINUTE).toISOString(),
  })
  const r = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r.refreshed, [], '限流来源不因「有人来读」而提前拉')
  assert.equal(f.pulls(), 1, '只有种子那一次')
  assert.equal(r.freshness[0].stale, true)
  // 「限流」中文措辞同口径（与 sync.mjs tick 的退避例外共用同一正则）
  f.patchRecord({ lastError: '来源限流，已暂停自动重试' })
  const r2 = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r2.refreshed, [])
  assert.equal(f.pulls(), 1)
})

test('授权失效（needsReauth）的来源不提前拉，与定时同步同一策略', async () => {
  const f = setup()
  const a = f.add()
  await f.service.sync(a.id)
  f.patchRecord({
    needsReauth: true, lastStatus: 'error', lastError: '凭据已失效，请重新授权',
    lastSuccessAt: new Date(f.clock() - 120 * MINUTE).toISOString(),
    lastAttemptAt: new Date(f.clock() - 60 * MINUTE).toISOString(),
  })
  const r = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r.refreshed, [])
  assert.equal(f.pulls(), 1)
})

test('停用的来源不进入 freshness，也不拉取', async () => {
  const f = setup()
  f.add({ enabled: false })
  const r = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r.freshness, [])
  assert.deepEqual(r.refreshed, [])
  assert.equal(f.pulls(), 0)
})

test('拉取失败不抛错：照常返回，来源标 stale 与 lastStatus=error；随后受 minGap 约束', async () => {
  const f = setup({ fetchSnapshot: async () => { throw new Error('HTTP 503 Service Unavailable') } })
  const a = f.add()
  const r = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r.refreshed, [a.id], '拉过的来源 id 仍在 refreshed 里')
  assert.equal(r.freshness[0].stale, true, '失败后仍标 stale')
  assert.equal(r.freshness[0].lastStatus, 'error')
  assert.equal(r.freshness[0].lastSuccessAt, null)
  assert.equal(f.record().lastError, 'HTTP 503 Service Unavailable', '失败原因写回来源记录（复用 sync 服务行为）')
  const r2 = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r2.refreshed, [], '失败尝试同样进入最小间隔，不连打')
  assert.equal(f.pulls(), 1)
})

test('总超时：拉取卡住时读不再等，照常返回；拉取随后在后台收尾', async () => {
  const f = setup({ fetchSnapshot: async () => { await new Promise((resolve) => { const t = setTimeout(resolve, 300); t.unref?.() }); return snapshot() } })
  const a = f.add()
  const startedAt = Date.now()
  const r = await f.refresher({ timeoutMs: 20 }).ensureFresh({ wait: true })
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 150, '在总超时附近返回，而不是等拉取完成（实际 ' + elapsed + 'ms）')
  assert.deepEqual(r.refreshed, [a.id])
  assert.equal(r.freshness[0].stale, true, '拉取未完成时如实标 stale')
  await new Promise((resolve) => setTimeout(resolve, 400)) // 让后台拉取收尾
  assert.equal(f.record().lastStatus, 'ok', '超时后拉取仍在后台完成并落盘')
  await f.service.dispose()
})

test('环境变量生效：maxAge=1 分钟时 30 分钟前的数据算过期并被拉取', async () => {
  const f = setup()
  const a = f.add()
  await f.service.sync(a.id)
  f.advance(30 * MINUTE)
  const r1 = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r1.refreshed, [], '默认 60 分钟阈值下 30 分钟是新鲜的')
  // maxAgeMs/minGapMs 显式传 undefined 时才让位给环境变量（?? 的语义）。
  const aggressive = f.refresher({ maxAgeMs: undefined, env: { DSH_WEALTH_REFRESH_MAX_AGE_MINUTES: '1' } })
  const r2 = await aggressive.ensureFresh({ wait: true })
  assert.deepEqual(r2.refreshed, [a.id], '环境变量把阈值压到 1 分钟后同一份数据过期')
  assert.equal(f.pulls(), 2)
})

test('digest 后台模式（wait:false）：立即返回触发的来源 id，拉取在后台完成', async () => {
  const f = setup()
  const a = f.add()
  f.patchRecord({ lastSuccessAt: null, lastStatus: 'never' }) // 从未成功 → 过期
  const startedAt = Date.now()
  const r = await f.refresher().ensureFresh({ wait: false })
  assert.ok(Date.now() - startedAt < 100, '不等待拉取完成')
  assert.deepEqual(r.refreshed, [a.id])
  assert.equal(r.freshness[0].stale, true, '返回的是触发时的口径')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(f.record().lastStatus, 'ok', '后台拉取照常落盘')
})

// ---------- 默认秒回 / 显式等 / 环境变量默认翻转 的单元口径 ----------

const slowSnapshot = (ms) => async () => { await new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.() }); return snapshot() }

test('默认（无 wait）秒回：慢拉取不阻塞，立即返回并列出触发来源、freshness 为拉取前口径', async () => {
  const f = setup({ fetchSnapshot: slowSnapshot(300) })
  const a = f.add()
  f.patchRecord({ lastSuccessAt: null, lastStatus: 'never' }) // 从未成功 → 过期
  const startedAt = Date.now()
  const r = await f.refresher().ensureFresh() // 不带 wait → 默认秒回
  const elapsed = Date.now() - startedAt
  assert.ok(elapsed < 150, '默认秒回，不等慢拉取（实际 ' + elapsed + 'ms）')
  assert.deepEqual(r.refreshed, [a.id], '触发来源在 refreshed 里')
  assert.equal(r.freshness[0].stale, true, 'freshness 为拉取前口径（stale=true）')
  await new Promise((resolve) => setTimeout(resolve, 400)) // 让后台拉取收尾
  assert.equal(f.record().lastStatus, 'ok', '后台拉取随后落盘')
  await f.service.dispose()
})

test('显式 wait:true 会等拉取完成，返回刷新后口径（stale 变 false）', async () => {
  const f = setup({ fetchSnapshot: slowSnapshot(80) })
  const a = f.add()
  f.patchRecord({ lastSuccessAt: null, lastStatus: 'never' })
  const r = await f.refresher().ensureFresh({ wait: true })
  assert.deepEqual(r.refreshed, [a.id])
  assert.equal(r.freshness[0].stale, false, '等待拉取完成后 stale=false')
  assert.equal(f.record().lastStatus, 'ok')
  await f.service.dispose()
})

test('DSH_WEALTH_REFRESH_WAIT_DEFAULT=1：不带 wait 也等（全局默认翻转）', async () => {
  const f = setup({ fetchSnapshot: slowSnapshot(80) })
  const a = f.add()
  f.patchRecord({ lastSuccessAt: null, lastStatus: 'never' })
  const r = await f.refresher({ env: { DSH_WEALTH_REFRESH_WAIT_DEFAULT: '1' } }).ensureFresh()
  assert.deepEqual(r.refreshed, [a.id])
  assert.equal(r.freshness[0].stale, false, '默认翻转为等，返回刷新后口径')
  assert.equal(f.record().lastStatus, 'ok')
  await f.service.dispose()
})

test('显式 wait:false 覆盖 DSH_WEALTH_REFRESH_WAIT_DEFAULT=1（请求优先于全局默认）', async () => {
  const f = setup({ fetchSnapshot: slowSnapshot(300) })
  const a = f.add()
  f.patchRecord({ lastSuccessAt: null, lastStatus: 'never' })
  const startedAt = Date.now()
  const r = await f.refresher({ env: { DSH_WEALTH_REFRESH_WAIT_DEFAULT: '1' } }).ensureFresh({ wait: false })
  assert.ok(Date.now() - startedAt < 150, '显式 wait:false 仍秒回（覆盖全局默认）')
  assert.deepEqual(r.refreshed, [a.id])
  assert.equal(r.freshness[0].stale, true)
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(f.record().lastStatus, 'ok')
  await f.service.dispose()
})

// ---------- 集成：真实服务（HTTP 读入口 + MCP 工具清单） ----------

const { startService } = await import('./service.mjs')
const { createMcpHttpClient } = await import('./mcp-http.mjs')

// 本机假快照服务：custom/http 来源走真实 fetch 到这里；可切换为 500 以测失败路径。
let failSnapshots = false
let snapshotPulls = 0
const snapshotServer = createServer((req, res) => {
  snapshotPulls++
  if (failSnapshots) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'boom' })); return }
  const body = JSON.stringify(snapshot({ queriedAt: new Date().toISOString() }))
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
  res.end(body)
})
await new Promise((resolve) => snapshotServer.listen(0, '127.0.0.1', resolve))
const snapUrl = 'http://127.0.0.1:' + snapshotServer.address().port + '/snapshot'

const service = await startService({ port: 0, config: { syncOptions: { catalogFetch: async () => { throw new Error('catalog offline') } } } })
const base = `http://127.0.0.1:${service.port}`

async function call(path, { method = 'GET', token, body } = {}) {
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: response.status, data: await response.json().catch(() => null) }
}

// 轮询等待异步条件成立（例如后台拉取落盘）；超时返回 false，交给断言报错。
async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 40 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { if (await predicate()) return true } catch { /* 文件可能正在重写，重试 */ }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  return false
}

// 直改 sources.json 模拟「数据变旧 / 上次尝试 / 限流」：服务每次都重新读文件，立即生效。
function ageSource({ ageMinutes = 61, attemptMinutes = ageMinutes, lastError = null } = {}) {
  const file = join(dir, 'sources.json')
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const source = data.sources[0]
  source.lastSuccessAt = new Date(Date.now() - ageMinutes * MINUTE).toISOString()
  source.lastAttemptAt = new Date(Date.now() - attemptMinutes * MINUTE).toISOString()
  source.lastStatus = lastError ? 'error' : 'ok'
  if (lastError) source.lastError = lastError
  else delete source.lastError
  writeFileSync(file, JSON.stringify(data, null, 2))
}

const mcp = () => createMcpHttpClient({ endpoint: base + '/mcp', headers: { authorization: 'Bearer ' + service.token }, protocolVersion: '2025-06-18', deps: { timeoutMs: 8000 } })

test.after(async () => {
  await service.close()
  snapshotServer.close()
  rmSync(dir, { recursive: true, force: true })
})

test('前置：建账户、绑来源（仅手动同步）、种子拉取一次', async () => {
  const op = await call('/portfolio/api/op', { method: 'POST', token: service.token, body: { op: 'account.upsert', name: '刷新测试账户', currency: 'HKD' } })
  assert.equal(op.status, 200)
  const saved = await call('/portfolio/api/sources/save', { method: 'POST', token: service.token, body: { source: { name: '刷新来源', connector: 'custom', transport: 'http', url: snapUrl, accountId: op.data.result.account.id, enabled: true, schedule: { kind: 'interval', minutes: 0 } } } })
  assert.equal(saved.status, 200)
  const seeded = await call('/portfolio/api/sources/sync', { method: 'POST', token: service.token, body: { id: saved.data.sources.at(-1).id } })
  assert.equal(seeded.status, 200)
  assert.equal(seeded.data.source.lastStatus, 'ok')
  assert.equal(snapshotPulls, 1)
})

test('api/state：新鲜时不拉，返回 freshness/refreshed 且 refreshed 为空', async () => {
  const state = await call('/portfolio/api/state', { token: service.token })
  assert.equal(state.status, 200)
  assert.deepEqual(state.data.refreshed, [])
  assert.equal(state.data.freshness.length, 1)
  assert.equal(state.data.freshness[0].stale, false)
  assert.equal(state.data.freshness[0].lastStatus, 'ok')
  assert.ok(state.data.freshness[0].lastSuccessAt)
  assert.deepEqual(Object.keys(state.data.freshness[0]).sort(), ['id', 'lastStatus', 'lastSuccessAt', 'name', 'stale'])
  assert.equal(snapshotPulls, 1, '数据新鲜，读前刷新不动')
  // summary 与 analysis 同一口径
  const summary = await call('/portfolio/api/summary', { token: service.token })
  assert.deepEqual(summary.data.refreshed, [])
  const analysis = await call('/portfolio/api/analysis', { token: service.token })
  assert.equal(analysis.data.freshness.length, 1)
  assert.equal(snapshotPulls, 1)
})

test('api/state?fresh=1：来源过期时等待拉取完成再读，stale 变 false', async () => {
  ageSource({ ageMinutes: 61 })
  const state = await call('/portfolio/api/state?fresh=1', { token: service.token })
  assert.equal(state.status, 200)
  assert.equal(snapshotPulls, 2, '读前刷新拉了一次')
  assert.deepEqual(state.data.refreshed, [state.data.freshness[0].id])
  assert.equal(state.data.freshness[0].stale, false, '显式等刷新完成后不再过期')
})

test('api/summary?fresh=1 与 api/analysis?fresh=1 同样显式等刷新完成；?wait=1 与 ?fresh=1 等价', async () => {
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  const s = await call('/portfolio/api/summary?fresh=1', { token: service.token })
  assert.equal(s.status, 200)
  assert.equal(s.data.freshness[0].stale, false, 'summary 等刷新后 stale=false')
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  const a = await call('/portfolio/api/analysis?fresh=1', { token: service.token })
  assert.equal(a.status, 200)
  assert.equal(a.data.freshness[0].stale, false, 'analysis 等刷新后 stale=false')
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  const w = await call('/portfolio/api/state?wait=1', { token: service.token })
  assert.equal(w.data.freshness[0].stale, false, '?wait=1 与 ?fresh=1 等价')
})

test('api/state：默认秒回（不带 fresh）——过期来源后台触发拉取，立即返回、refreshed 列出触发来源、stale 仍 true', async () => {
  // 摆旧：距今 61 分钟 > maxAge、且上次尝试在 10 分钟前（过了 minGap）→ 会真的在后台触发一次拉取。
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  const before = snapshotPulls
  const startedAt = Date.now()
  const state = await call('/portfolio/api/state', { token: service.token }) // 不带 fresh
  const elapsed = Date.now() - startedAt
  assert.equal(state.status, 200)
  assert.ok(elapsed < 1000, '默认秒回，不等 20s 拉取（实际 ' + elapsed + 'ms）')
  assert.equal(state.data.refreshed.length, 1, 'refreshed 列出后台触发拉取的来源')
  assert.equal(state.data.freshness[0].stale, true, '返回的是拉取前口径（stale 仍为 true）')
  // 后台拉取最终落盘：轮询 sources.json 直到 lastSuccessAt 变为「刚刚 / ok」。
  const ok = await waitFor(async () => {
    const d = JSON.parse(readFileSync(join(dir, 'sources.json'), 'utf8'))
    return d.sources[0].lastStatus === 'ok' && snapshotPulls > before
  })
  assert.ok(ok, '后台拉取随后落盘（lastStatus=ok）')
})

test('api/state?fresh=1：刚尝试过（minGap 内）的过期来源不重复拉', async () => {
  ageSource({ ageMinutes: 61, attemptMinutes: 0.1 }) // 上次尝试就在刚才
  const before = snapshotPulls
  const state = await call('/portfolio/api/state?fresh=1', { token: service.token })
  assert.equal(snapshotPulls, before, 'minGap 内不重复拉')
  assert.deepEqual(state.data.refreshed, [])
  assert.equal(state.data.freshness[0].stale, true, '数据仍旧过期，如实标注')
})

test('api/state?fresh=1：限流来源不提前拉', async () => {
  ageSource({ ageMinutes: 61, attemptMinutes: 10, lastError: '同步失败：HTTP 429 Too Many Requests' })
  const before = snapshotPulls
  const state = await call('/portfolio/api/state?fresh=1', { token: service.token })
  assert.equal(snapshotPulls, before)
  assert.deepEqual(state.data.refreshed, [])
  assert.equal(state.data.freshness[0].stale, true)
})

test('api/state?fresh=1：拉取失败照常返回本地旧数据并标 stale', async () => {
  // 基线：把来源摆成「新鲜」再读一次，不会触发拉取，拿到旧账本的 updatedAt。
  ageSource({ ageMinutes: 0.1, attemptMinutes: 0.1 })
  const before = await call('/portfolio/api/state?fresh=1', { token: service.token })
  const ledgerBefore = before.data.ledger.updatedAt
  const pullsBefore = snapshotPulls
  // 再把数据摆旧（间隔已过，会真的去拉），并让快照服务返回 500。
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  failSnapshots = true
  try {
    const state = await call('/portfolio/api/state?fresh=1', { token: service.token })
    assert.equal(state.status, 200, '读前刷新失败不影响响应')
    assert.equal(snapshotPulls, pullsBefore + 1, '真的尝试了一次拉取')
    assert.equal(state.data.refreshed.length, 1, '尝试过的来源在 refreshed 里')
    assert.equal(state.data.freshness[0].stale, true, '失败后仍标 stale')
    assert.equal(state.data.freshness[0].lastStatus, 'error')
    assert.match(state.data.freshness[0].name, /刷新来源/)
    assert.equal(state.data.ledger.updatedAt, ledgerBefore, '返回的是本地旧数据')
  } finally { failSnapshots = false }
})

test('MCP tools/list 仍只有四个只读工具', async () => {
  const tools = await mcp().listTools()
  assert.deepEqual(tools.map((t) => t.name).sort(), ['analysis', 'digest', 'state', 'summary'])
})

test('MCP state/summary/analysis 带 freshness/refreshed；digest 带 refreshed 且 freshness 字段语义不变', async () => {
  const client = mcp()
  const state = await client.call('state')
  assert.deepEqual(Object.keys(state).sort(), ['accountsBrief', 'freshness', 'holdings', 'metrics', 'refreshed', 'summary', 'version'])
  assert.equal(state.freshness.length, 1)
  assert.ok(Array.isArray(state.refreshed))
  const summary = await client.call('summary')
  assert.deepEqual(Object.keys(summary).sort(), ['freshness', 'refreshed', 'summary'])
  const analysis = await client.call('analysis', { accounts: [] })
  assert.ok(analysis.analysis && Array.isArray(analysis.freshness) && Array.isArray(analysis.refreshed))
  const digest = await client.call('digest', { days: 7 })
  assert.ok(Array.isArray(digest.refreshed), 'digest 带 refreshed（后台触发的来源 id）')
  assert.ok(digest.freshness && Array.isArray(digest.freshness.items), 'digest 自带 freshness 的既有结构不变')
  assert.ok(typeof digest.netWorth === 'number')
})

test('MCP：默认快速（state 不带 fresh 不等拉取，freshness 为拉取前口径）；state({fresh:true}) 等刷新完成；digest 始终不等待', async () => {
  const client = mcp()
  const sourceOk = async () => { const d = JSON.parse(readFileSync(join(dir, 'sources.json'), 'utf8')); return d.sources[0].lastStatus === 'ok' }

  // 1) 默认：来源摆旧且过了最小间隔 → 后台触发拉取，但读入口立即返回拉取前口径。
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  const before = snapshotPulls
  const fast = await client.call('state') // 不带 fresh
  assert.equal(fast.refreshed.length, 1, '默认触发后台拉取（refreshed 列出触发来源）')
  assert.equal(fast.freshness[0].stale, true, '默认不等，返回拉取前口径（stale 仍为 true）')
  assert.ok(await waitFor(async () => (snapshotPulls > before) && await sourceOk()), '后台拉取随后落盘')

  // 2) 显式 fresh:true → 等拉取完成，返回刷新后口径。
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  const waited = await client.call('state', { fresh: true })
  assert.equal(waited.refreshed.length, 1)
  assert.equal(waited.freshness[0].stale, false, 'fresh:true 等刷新完成后 stale=false')

  // summary / analysis 同样支持 fresh:true
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  const sum = await client.call('summary', { fresh: true })
  assert.equal(sum.freshness[0].stale, false, 'summary fresh:true 等刷新完成')
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  const ana = await client.call('analysis', { accounts: [], fresh: true })
  assert.equal(ana.freshness[0].stale, false, 'analysis fresh:true 等刷新完成')

  // 3) digest 始终后台、不等待：即便来源过期也只是触发，refreshed 为数组。
  ageSource({ ageMinutes: 61, attemptMinutes: 10 })
  const digest = await client.call('digest', { days: 7 })
  assert.ok(Array.isArray(digest.refreshed), 'digest 始终不等待，只追加 refreshed')
})
