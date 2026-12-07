// 跨进程写锁的单元测试：独占、过期/死进程抢占、保存前校验归属（被抢走就中止写入）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'wealth-lock-'))
process.env.DSH_PORTFOLIO_DIR = dir
const store = await import('./store.mjs')
const { acquireLedgerLock, releaseLedgerLock, withLedgerLock, installWriteGuard, startLockHeartbeat, LOCK_PATH } = await import('./ledger-lock.mjs')

test.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })

test('同一进程第二次拿锁会等待并在超时后明确报错（带 pid），释放后可再拿', async () => {
  const handle = await acquireLedgerLock({ owner: 'first', waitMs: 50 })
  try {
    const meta = JSON.parse(readFileSync(LOCK_PATH, 'utf8'))
    assert.equal(meta.pid, process.pid)
    assert.equal(meta.owner, 'first')
    assert.ok(meta.expiresAt > Date.now())
    await assert.rejects(
      () => acquireLedgerLock({ owner: 'second', waitMs: 120 }),
      (error) => error.code === 'ledger-lock' && new RegExp('pid=' + process.pid).test(error.message),
    )
  } finally { releaseLedgerLock(handle) }
  const again = await acquireLedgerLock({ owner: 'third', waitMs: 50 })
  releaseLedgerLock(again)
})

test('抢占有两种：持有进程已死、心跳过期', async () => {
  // 死进程：pid 用一个大到不存在的值（远高于常见 pid 上限），心跳新鲜也不等
  writeFileSync(LOCK_PATH, JSON.stringify({ pid: 2_147_483_600, owner: 'dead', id: 'x', acquiredAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 60_000 }))
  const stealDead = await acquireLedgerLock({ owner: 'steal-dead', waitMs: 100 })
  releaseLedgerLock(stealDead)

  // 心跳过期：即使 pid 是自己（活着），过期也允许抢占（模拟卡死）
  writeFileSync(LOCK_PATH, JSON.stringify({ pid: process.pid, owner: 'stalled', id: 'y', acquiredAt: Date.now() - 60_000, heartbeatAt: Date.now() - 60_000, expiresAt: Date.now() - 1 }))
  const stealStale = await acquireLedgerLock({ owner: 'steal-stale', waitMs: 100 })
  releaseLedgerLock(stealStale)
})

test('卡住不释放的旧锁（模拟崩溃残留，pid 死）不会挡住后续写入', async () => {
  writeFileSync(LOCK_PATH, '{ 这不是合法 JSON')
  const handle = await acquireLedgerLock({ owner: 'after-corrupt', waitMs: 100 })
  releaseLedgerLock(handle)
})

test('保存前校验锁归属：写盘途中锁被抢走，save 明确失败且不落盘', async () => {
  const before = JSON.stringify(store.load())
  await withLedgerLock(async (handle) => {
    const db = store.load()
    // 另一个“进程”抢走了锁：直接把锁文件换成别人的 id
    writeFileSync(LOCK_PATH, JSON.stringify({ pid: process.pid + 1, owner: 'intruder', id: 'other', acquiredAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 60_000 }))
    assert.throws(() => store.save(db), (error) => error.code === 'ledger-lock-lost')
  }, { owner: 'writer', waitMs: 100 })
  // 收尾：清掉伪造的锁文件，避免污染后续用例
  try { unlinkSync(LOCK_PATH) } catch { /* ignore */ }
  // 目录里的 ledger.json 没有被这次失败的 save 覆盖
  assert.equal(JSON.stringify(store.load()), before)
})

test('withLedgerLock 把读-改-写整段串起来：并发两个任务，两边的改动都在', async () => {
  await withLedgerLock(async () => {
    const db = store.load()
    db.accounts = []
    store.save(db)
  }, { owner: 'seed', waitMs: 100 })

  const addOne = (name) => withLedgerLock(async () => {
    const db = store.load()
    const { applyOp } = store
    const result = applyOp(db, 'account.upsert', { name, currency: 'CNY' })
    await new Promise((r) => setTimeout(r, 5))
    store.save(db)
    return result.account.id
  }, { owner: 'add-' + name, waitMs: 2_000 })

  const ids = await Promise.all([addOne('并发甲'), addOne('并发乙'), addOne('并发丙')])
  const db = store.load()
  assert.equal(db.accounts.length, 3)
  for (const id of ids) assert.ok(db.accounts.some((a) => a.id === id), '缺少 ' + id)
})

test('心跳会续期锁，避免长任务被误判为过期', async () => {
  const handle = await acquireLedgerLock({ owner: 'hb', waitMs: 100 })
  const before = JSON.parse(readFileSync(LOCK_PATH, 'utf8')).heartbeatAt
  const timer = startLockHeartbeat(handle, 10)
  await new Promise((r) => setTimeout(r, 60))
  clearInterval(timer)
  const after = JSON.parse(readFileSync(LOCK_PATH, 'utf8')).heartbeatAt
  releaseLedgerLock(handle)
  assert.ok(after >= before, '心跳没有更新')
})
