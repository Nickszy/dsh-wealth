import test from 'node:test'
import assert from 'node:assert/strict'
import { runSyncRound, historySyncDue, historyBackoffMs, HISTORY_INTERVAL_MS, HISTORY_BACKOFF_BASE_MS, HISTORY_BACKOFF_MAX_MS } from './auto-sync.mjs'
import { createHistoryService } from './history.mjs'

const MIN = 60000, HOUR = 3600000
const at = Date.parse('2026-12-09T13:00:00Z')
const iso = ms => new Date(ms).toISOString()

test('history backoff: 5 分钟 × 2^(n-1)，封顶 6 小时（与 sync.mjs 里来源同步的退避同形）', () => {
  assert.deepEqual([HISTORY_INTERVAL_MS, HISTORY_BACKOFF_BASE_MS, HISTORY_BACKOFF_MAX_MS], [6 * HOUR, 5 * MIN, 6 * HOUR])
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 20, undefined].map(historyBackoffMs), [5, 5, 10, 20, 40, 80, 160, 320, 360, 360, 5].map(m => m * MIN))
})

test('historySyncDue：成功后 6 小时一次；失败后按退避等到点再试，而不是每 60 秒撞一次', () => {
  assert.equal(historySyncDue(undefined, at), true, 'never synced → due')
  assert.equal(historySyncDue({}, at), true)
  assert.equal(historySyncDue({ at: iso(at) }, at), false)
  assert.equal(historySyncDue({ at: iso(at - 6 * HOUR + 1) }, at), false)
  assert.equal(historySyncDue({ at: iso(at - 6 * HOUR - 1) }, at), true)
  assert.equal(historySyncDue({ at: 'not a date' }, at), true)
  // 第一次失败：5 分钟内不重试，满 5 分钟重试。
  const failed = (count, minutesAgo) => ({ at: iso(at - 7 * HOUR), lastAttemptAt: iso(at - minutesAgo * MIN), failCount: count, lastError: { message: 'IB Flex 报表尚不可用（错误码 1003）', at: iso(at - minutesAgo * MIN) } })
  assert.equal(historySyncDue(failed(1, 4), at), false)
  assert.equal(historySyncDue(failed(1, 5), at), true)
  // 连续失败越多次退避越长：第 3 次失败后要等 20 分钟。
  assert.equal(historySyncDue(failed(3, 19), at), false)
  assert.equal(historySyncDue(failed(3, 20), at), true)
  // 失败记录缺尝试时间 / 时间读不出来：按到点处理——宁可多试一次，也不永远卡死。
  assert.equal(historySyncDue({ lastError: { message: 'x' } }, at), true)
  assert.equal(historySyncDue({ lastError: { message: 'x' }, lastAttemptAt: 'garbage' }, at), true)
})

// 真实的 history.mjs 服务 + 假的来源列表：验证「失败记账 → 退避 → 成功后回到 6 小时」整条链路。
function setup({ message = '' } = {}) {
  let db = { accounts: [{ id: 'A', name: 'IBKR', currency: 'USD' }], instruments: [], holdings: [], trades: [], historyEvents: [], historyBatches: [], snapshots: [] }
  let clock = at
  const fail = { message }
  const sources = [{ id: 'S1', accountId: 'A', enabled: true, lastStatus: 'ok' }]
  const history = createHistoryService({
    load: () => structuredClone(db), save: s => { db = structuredClone(s) },
    sources: () => sources.map(s => ({ ...s, connector: 'ib', transport: 'flex' })),
    readSourceHistory: async () => { if (fail.message) throw new Error(fail.message); return { rows: [], errors: [], warnings: [], coverage: { note: 'ok' } } },
    now: () => clock,
  })
  const sync = { list: () => ({ sources }), tick: async () => {} }
  return { sources, fail, state: () => db.historySync?.A, advance: ms => { clock += ms }, round: () => runSyncRound(sync, history, { load: () => db, now: () => clock }) }
}

test('runSyncRound：历史回补失败后按退避重试（原来每 60 秒撞一次），成功后回到 6 小时节奏', async () => {
  const h = setup({ message: '历史成交读取失败：IB Flex 报表尚不可用（错误码 1003）' })
  assert.deepEqual(await h.round(), { historyAttempted: ['A'] })
  assert.deepEqual([h.state().failCount, h.state().lastError.message], [1, '历史成交读取失败：IB Flex 报表尚不可用（错误码 1003）'])
  assert.equal(h.state().lastTo, undefined, 'a failed round never moves the watermark')
  assert.deepEqual(await h.round(), { historyAttempted: [] }, '1 minute later: still backing off')
  h.advance(5 * MIN)
  assert.deepEqual(await h.round(), { historyAttempted: ['A'] })
  assert.equal(h.state().failCount, 2)
  h.advance(9 * MIN)
  assert.deepEqual(await h.round(), { historyAttempted: [] }, 'second failure: 10 minutes of backoff')
  h.advance(MIN)
  h.fail.message = ''
  assert.deepEqual(await h.round(), { historyAttempted: ['A'] })
  assert.deepEqual([h.state().failCount, h.state().lastError, h.state().lastTo], [0, null, '2026-12-09'])
  h.advance(6 * HOUR - 1000)
  assert.deepEqual(await h.round(), { historyAttempted: [] })
  h.advance(1001)
  assert.deepEqual(await h.round(), { historyAttempted: ['A'] })
})

test('runSyncRound：停用或上次同步不健康的来源不回补历史（原有口径不变）', async () => {
  const h = setup()
  h.sources[0].lastStatus = 'error'
  assert.deepEqual(await h.round(), { historyAttempted: [] })
  h.sources[0].lastStatus = 'ok'; h.sources[0].enabled = false
  assert.deepEqual(await h.round(), { historyAttempted: [] })
  h.sources[0].enabled = true
  assert.deepEqual(await h.round(), { historyAttempted: ['A'] })
})
