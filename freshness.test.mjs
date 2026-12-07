import test from 'node:test'
import assert from 'node:assert/strict'
import { freshnessOf, assessFreshness, freshnessLine } from './freshness.mjs'

// 2026-06-05 是周五；2026-06-06 周六、06-07 周日、06-08 周一。
const FRIDAY_21 = Date.parse('2026-06-05T21:00:00Z')
const at = (dateString) => Date.parse(dateString)
const source = (patch = {}) => ({ id: 'S', name: '示例券商', accountId: 'A', connector: 'futu', transport: 'mcp', enabled: true, lastStatus: 'ok', lastSuccessAt: '2026-06-05T21:00:00Z', lastAttemptAt: '2026-06-05T21:00:00Z', schedule: { kind: 'daily', time: '21:00' }, ...patch })

test('a weekday daily source that succeeded Friday is not stale over the weekend', () => {
  const saturday = freshnessOf(source(), { now: at('2026-06-06T10:00:00Z') })
  assert.equal(saturday.stale, false)
  // 周日也不计交易日。
  assert.equal(freshnessOf(source(), { now: at('2026-06-07T23:00:00Z') }).stale, false)
  // 周一晚上已经错过每天 21:00 的同步，交易日累计超过 1 天 → 过期。
  assert.equal(freshnessOf(source(), { now: at('2026-06-09T09:00:00Z') }).stale, true)
})

test('auth failure is reported as reauth with the concrete next step', () => {
  const item = freshnessOf(source({ needsReauth: true, lastStatus: 'error', lastError: '登录已过期' }), { now: at('2026-06-08T09:00:00Z') })
  assert.equal(item.stale, true)
  assert.equal(item.reasonCode, 'reauth')
  assert.match(item.reason, /授权已失效/)
  assert.match(item.nextStep, /重新授权/)
})

test('empty result and sync error stay specific even before the threshold', () => {
  const empty = freshnessOf(source({ lastStatus: 'error', lastError: '没有返回任何持仓或现金', lastSuccessAt: '2026-06-05T21:00:00Z', lastAttemptAt: '2026-06-05T23:00:00Z' }), { now: at('2026-06-06T01:00:00Z') })
  assert.equal(empty.stale, false) // 还没超过间隔，但如实给出原因
  assert.equal(empty.reasonCode, 'empty')
  assert.match(empty.reason, /空结果/)
  const failed = freshnessOf(source({ lastStatus: 'error', lastError: 'HTTP 500', lastAttemptAt: '2026-06-05T23:00:00Z' }), { now: at('2026-06-06T01:00:00Z') })
  assert.equal(failed.reasonCode, 'sync-error')
  assert.match(failed.reason, /HTTP 500/)
})

test('never-synced, disabled and manual-only sources are handled explicitly', () => {
  const never = freshnessOf(source({ lastSuccessAt: null, lastAttemptAt: null, lastStatus: 'never' }), { now: FRIDAY_21 })
  assert.equal(never.stale, true)
  assert.equal(never.reasonCode, 'never')
  assert.match(never.nextStep, /立即同步/)
  const disabled = freshnessOf(source({ enabled: false }), { now: FRIDAY_21 })
  assert.equal(disabled.stale, false)
  assert.equal(disabled.reasonCode, 'disabled')
  const manual = freshnessOf(source({ schedule: { kind: 'interval', minutes: 0 }, intervalMinutes: 0 }), { now: FRIDAY_21 })
  assert.equal(manual.stale, false)
  assert.equal(manual.schedule, '仅手动同步')
})

test('a long idle account is flagged as host-idle with the last run time', () => {
  const item = freshnessOf(source({ lastSuccessAt: '2026-05-29T21:00:00Z', lastAttemptAt: '2026-05-29T21:00:00Z' }), { now: at('2026-06-10T09:00:00Z') })
  assert.equal(item.stale, true)
  assert.equal(item.reasonCode, 'host-idle')
  assert.ok(item.days >= 5)
  assert.match(item.reason, /上次运行/)
})

test('interval sources become stale after twice their interval; crypto sources count weekends', () => {
  const hourly = freshnessOf(source({ schedule: { kind: 'interval', minutes: 60 } }), { now: at('2026-06-05T23:30:00Z') })
  assert.equal(hourly.stale, true)
  const crypto = freshnessOf(source({ schedule: { kind: 'interval', minutes: 60 }, syncWeekends: true }), { now: at('2026-06-06T03:30:00Z') })
  assert.equal(crypto.days, 0)
  assert.equal(freshnessOf(source({ syncWeekends: true, lastSuccessAt: '2026-06-05T21:00:00Z' }), { now: at('2026-06-07T09:00:00Z') }).stale, true)
})

test('assessFreshness aggregates and freshnessLine reads like a sentence', () => {
  const result = assessFreshness([source(), source({ id: 'S2', name: '示例银行', needsReauth: true, lastStatus: 'error' })], { now: at('2026-06-09T09:00:00Z') })
  assert.equal(result.stale, 2)
  assert.equal(result.items.length, 2)
  const line = freshnessLine(result.items.find((item) => item.id === 'S2'))
  assert.match(line, /示例银行/)
  assert.match(line, /授权失效/)
  assert.match(line, /下一步是/)
  assert.equal(freshnessLine(null), null)
})
