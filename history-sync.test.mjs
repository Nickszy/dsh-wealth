import test from 'node:test'
import assert from 'node:assert/strict'
import { createHistoryService } from './history.mjs'

const row = (patch = {}) => ({ date: '2026-01-05', time: '09:30:01', kind: 'buy', originalType: '买入', symbol: '000001', name: '示例', market: 'CN', currency: 'CNY', qty: 100, price: 10, grossAmount: null, cashAmount: -1005, fee: 5, externalId: 'v1', ...patch })
const ledger = () => ({ version: 1, baseCurrency: 'CNY', fx: { CNY: 1 }, accounts: [{ id: 'A', name: '同花顺', currency: 'CNY' }, { id: 'M', name: '手动', currency: 'CNY' }], instruments: [], holdings: [{ id: 'H', accountId: 'A', instrumentId: 'I', qty: 1, avgCost: 1, currency: 'CNY' }], trades: [], historyEvents: [], historyBatches: [], snapshots: [], updatedAt: null })

/** fail.message 非空时读取直接抛错；coverage 可以是固定值，也可以是 (range, 第几次调用) => coverage。 */
function harness(rows, { connector = 'ths', transport = 'native', sourceId = 'S1', coverage = { note: '测试来源' }, fail = { message: '' } } = {}) {
  let db = ledger(), writes = 0, clock = Date.parse('2026-11-07T08:00:00Z')
  const calls = []
  const service = createHistoryService({
    load: () => structuredClone(db), save: s => { db = structuredClone(s); writes++ },
    sources: () => [{ id: sourceId, accountId: 'A', connector, transport }],
    readSourceHistory: async (accountId, range) => {
      calls.push({ accountId, ...range })
      if (fail.message) throw new Error(fail.message)
      return { rows: typeof rows === 'function' ? rows() : rows, errors: [], warnings: [], coverage: typeof coverage === 'function' ? coverage(range, calls.length) : coverage }
    },
    now: () => clock,
  })
  return { service, calls, fail, get db() { return db }, set db(value) { db = value }, get writes() { return writes }, tick: ms => { clock += ms } }
}

test('one-click history sync reads from the earliest date to today, archives new rows and keeps holdings', async () => {
  const h = harness([row(), row({ externalId: 'v2', kind: 'dividend', symbol: '000001', qty: null, price: null, cashAmount: 30, fee: null }), row({ externalId: 'v3', kind: 'security_in', originalType: '送股', qty: 200, price: null, cashAmount: 0, fee: null })])
  const r = await h.service.syncAccount('A')
  assert.deepEqual(h.calls[0], { accountId: 'A', from: '2000-01-01', to: '2026-11-07' })
  assert.equal(r.imported, 3); assert.equal(r.duplicates, 0)
  assert.equal(h.db.historyEvents.length, 3); assert.equal(h.db.holdings.length, 1)
  assert.equal(h.db.historySync.A.lastTo, '2026-11-07')
  assert.equal(h.db.historyBatches[0].method, 'auto')
})

test('repeat sync is incremental (30-day lookback) and idempotent; full=true rereads from the beginning', async () => {
  const h = harness([row({ date: '2026-11-01' })])
  await h.service.syncAccount('A')
  const again = await h.service.syncAccount('A')
  assert.equal(h.calls[1].from, '2026-10-08')
  assert.equal(again.imported, 0); assert.equal(again.duplicates, 1)
  assert.equal(h.db.historyEvents.length, 1); assert.equal(h.db.historyBatches.length, 1)
  await h.service.syncAccount('A', { full: true })
  assert.equal(h.calls[2].from, '2000-01-01')
})

test('invalid rows are skipped and reported instead of blocking the whole sync', async () => {
  const h = harness([row(), row({ externalId: 'bad', kind: 'buy', price: null })])
  const r = await h.service.syncAccount('A')
  assert.equal(r.imported, 1); assert.equal(r.skipped, 1)
  assert.ok(r.warnings.some(w => /已跳过/.test(w)))
})

test('manual or file-only accounts are skipped without network calls; concurrent calls share one run', async () => {
  const h = harness([row()], { connector: 'ib', transport: 'native' })
  const r = await h.service.syncAccount('A')
  assert.equal(r.skipped, true); assert.equal(h.calls.length, 0); assert.equal(h.writes, 0)
  const m = await h.service.syncAccount('M')
  assert.equal(m.skipped, true)
  const t = harness([row()])
  const [a, b] = await Promise.all([t.service.syncAccount('A'), t.service.syncAccount('A')])
  assert.equal(t.calls.length, 1); assert.equal(a, b)
})

// ---- 水位只记「连续读完的最后一天」；失败记账（auto-sync.mjs 据此退避） ----
const flex = { connector: 'ib', transport: 'flex' }
const AT = '2026-11-07T08:00:00.000Z'

test('连接器报了实际读到的结束日（coverage.readTo）：水位停在那天，不越过没读到的日期；下一轮从水位往前 30 天接着读', async () => {
  // IB Flex 的结束日退让 / 预算用尽 / 报表期末更早都会让实际读到的结束日早于请求的「今天」。
  const h = harness([row()], { ...flex, coverage: { note: '结束日期 2026-11-07 的报表尚不可用，已退至 2026-11-06', readTo: '2026-11-06' } })
  const r = await h.service.syncAccount('A')
  assert.deepEqual(h.calls[0], { accountId: 'A', from: '2024-11-07', to: '2026-11-07' }) // IB Flex 首次只回看 730 天
  assert.equal(r.readTo, '2026-11-06')
  assert.equal(h.db.historySync.A.lastTo, '2026-11-06')
  assert.equal(h.db.historySync.A.lastError, null) // 退让后读成功不算失败
  await h.service.syncAccount('A')
  assert.equal(h.calls[1].from, '2026-10-07')
})

test('预算用尽：水位记在连续读完的最后一天并写下，下一轮从水位处继续而不是从 730 天前重读；全是重复记录时水位照样更新', async () => {
  let round = 0
  const h = harness([row()], { ...flex, coverage: () => (++round === 1
    ? { note: '请求预算（10 窗）已用尽：已覆盖 2024-11-07 至 2025-06-01，2025-06-02 至 2026-11-07 未读取', readTo: '2025-06-01' }
    : { note: '已读取' }) })
  const first = await h.service.syncAccount('A')
  assert.deepEqual([first.imported, first.readTo], [1, '2025-06-01'])
  assert.equal(h.db.historySync.A.lastTo, '2025-06-01')
  assert.match(h.db.historySync.A.note, /预算.*已用尽/)
  // 第二轮：从 2025-05-02（水位往前 30 天）读到今天；同一条记录已是重复 → imported 0、不新增批次，水位推进到今天。
  const second = await h.service.syncAccount('A')
  assert.deepEqual([h.calls[1].from, h.calls[1].to], ['2025-05-02', '2026-11-07'])
  assert.deepEqual([second.imported, second.duplicates, second.readTo], [0, 1, '2026-11-07'])
  assert.equal(h.db.historyEvents.length, 1); assert.equal(h.db.historyBatches.length, 1)
  assert.equal(h.db.historySync.A.lastTo, '2026-11-07')
  assert.equal(h.db.historySync.A.imported, 0)
})

test('全是重复记录的成功回补：imported 0、没有新批次，水位和同步时间照常更新', async () => {
  const h = harness([row({ date: '2026-11-01' })])
  await h.service.syncAccount('A')
  h.tick(3600000)
  const again = await h.service.syncAccount('A')
  assert.deepEqual([again.imported, again.duplicates, again.readTo], [0, 1, '2026-11-07'])
  assert.equal(h.db.historyBatches.length, 1)
  assert.equal(h.db.historySync.A.at, '2026-11-07T09:00:00.000Z')
  assert.equal(h.db.historySync.A.lastTo, '2026-11-07')
})

test('读取失败：账本记 lastError / lastAttemptAt / 连续失败次数，水位原地不动，错误照常抛出；成功后清掉并恢复推进', async () => {
  const message = '历史成交读取失败：IB Flex 报表尚不可用（错误码 1003：Statement is not available.）'
  const h = harness([row()], { ...flex, fail: { message } })
  await assert.rejects(h.service.syncAccount('A'), /1003/)
  assert.deepEqual(h.db.historySync.A, { sourceId: 'S1', lastAttemptAt: AT, failCount: 1, lastError: { message, at: AT } })
  assert.equal(h.db.historyEvents.length, 0); assert.equal(h.db.historyBatches.length, 0)
  h.tick(5 * 60000)
  await assert.rejects(h.service.syncAccount('A'), /1003/)
  assert.deepEqual([h.db.historySync.A.failCount, h.db.historySync.A.lastAttemptAt, h.db.historySync.A.lastError.at], [2, '2026-11-07T08:05:00.000Z', '2026-11-07T08:05:00.000Z'])
  h.fail.message = ''
  const ok = await h.service.syncAccount('A')
  assert.deepEqual([ok.imported, ok.readTo, ok.error], [1, '2026-11-07', undefined])
  assert.deepEqual([h.db.historySync.A.lastError, h.db.historySync.A.failCount, h.db.historySync.A.lastTo, h.db.historySync.A.at], [null, 0, '2026-11-07', '2026-11-07T08:05:00.000Z'])
})

test('读到一半出错（coverage.failure）：已读部分照常归档，水位停在连续读完的最后一天，同时按失败记账；下一轮补完后清掉', async () => {
  let partial = true
  const h = harness([row({ date: '2025-01-05' })], { ...flex, coverage: () => partial
    ? { note: '已读取 IBKR Flex 2024-11-07 至 2025-06-01 的成交；2025-06-02 至 2026-11-07 未读取：IB Flex 报表尚不可用（错误码 1003）。', readTo: '2025-06-01', failure: { message: 'IB Flex 报表尚不可用（错误码 1003：Statement is not available.）' } }
    : { note: '已读取' } })
  const r = await h.service.syncAccount('A')
  assert.deepEqual([r.imported, r.readTo], [1, '2025-06-01'])
  assert.match(r.error, /^IB Flex 报表尚不可用（错误码 1003/)
  assert.match(r.error, /已读到 2025-06-01，2025-06-02 至 2026-11-07 未读到/)
  assert.deepEqual([h.db.historyEvents.length, h.db.historyBatches.length], [1, 1])
  assert.equal(h.db.historySync.A.lastTo, '2025-06-01')
  assert.deepEqual([h.db.historySync.A.failCount, h.db.historySync.A.lastError.message], [1, r.error])
  partial = false
  const done = await h.service.syncAccount('A')
  assert.deepEqual([h.calls[1].from, done.readTo, done.error], ['2025-05-02', '2026-11-07', undefined])
  assert.deepEqual([h.db.historySync.A.failCount, h.db.historySync.A.lastError, h.db.historySync.A.lastTo], [0, null, '2026-11-07'])
})

test('连接器报的实际结束日不可信（格式错、越过请求区间）时按失败处理：记一次失败，水位不推进', async () => {
  for (const readTo of ['2026-02-30', '20261107', '2026-11-08', '1999-12-31']) {
    const h = harness([row()], { coverage: { note: 'x', readTo } })
    await assert.rejects(h.service.syncAccount('A'), /实际读到的结束日/, readTo)
    assert.equal(h.db.historySync.A.lastTo, undefined, readTo)
    assert.equal(h.db.historySync.A.failCount, 1, readTo)
    assert.equal(h.db.historyEvents.length, 0)
  }
})

test('旧账本的 historySync 没有新字段：照常按水位增量读取；失败时补上新字段并保留原水位', async () => {
  const h = harness([row()])
  h.db.historySync = { A: { sourceId: 'S1', lastFrom: '2020-01-01', lastTo: '2026-10-01' } }
  const r = await h.service.syncAccount('A')
  assert.equal(h.calls[0].from, '2026-09-01')
  assert.equal(r.readTo, '2026-11-07')
  const g = harness([row()], { fail: { message: 'x' } })
  g.db.historySync = { A: { sourceId: 'S1', lastFrom: '2020-01-01', lastTo: '2026-10-01' } }
  await assert.rejects(g.service.syncAccount('A'), error => error.message === 'x')
  assert.deepEqual(g.db.historySync.A, { sourceId: 'S1', lastFrom: '2020-01-01', lastTo: '2026-10-01', lastAttemptAt: AT, failCount: 1, lastError: { message: 'x', at: AT } })
})

test('换绑来源后的失败不沿用旧来源的水位和失败计数；账户已删除时不给已删除的账户记账', async () => {
  const h = harness([row()], { sourceId: 'S2', fail: { message: 'x' } })
  h.db.historySync = { A: { sourceId: 'S1', lastTo: '2026-10-01', failCount: 4, lastError: { message: 'old', at: 't' } } }
  await assert.rejects(h.service.syncAccount('A'), error => error.message === 'x')
  assert.equal(h.calls[0].from, '2000-01-01')
  assert.deepEqual([h.db.historySync.A.sourceId, h.db.historySync.A.failCount, h.db.historySync.A.lastTo], ['S2', 1, undefined])
  // 读取期间账户被删：失败记录不能把已删除账户的 historySync 条目又写回去。
  const g = harness([row()], { fail: { message: 'x' } })
  const pending = g.service.syncAccount('A')
  g.db = { ...g.db, accounts: [] }
  await assert.rejects(pending, error => error.message === 'x')
  assert.equal(g.db.historySync, undefined)
})

test('capabilities 带上 transport（界面据此给 IB Flex 预填更早的结束日），IB Flex 的说明改口到 180 天窗口', () => {
  const h = harness([], { ...flex })
  const cap = h.service.capabilities().accounts.find(a => a.accountId === 'A')
  assert.deepEqual([cap.connector, cap.transport, cap.apiAvailable], ['ib', 'flex', true])
  assert.match(cap.description, /180 天/)
  assert.doesNotMatch(cap.description, /超过 365 天/)
})
