// Cross-process write lock for the ledger.
//
// store.mjs's save() is atomic within one process (tmp + .bak + rename); it has no
// cross-process mutex. Two processes doing load → mutate → save at the same time
// silently drop one side's change. This module provides the mutex: whoever writes
// (the service for its whole life, or a CLI/plugin write when the service is down)
// holds the lock across the whole read-modify-write, and save() verifies ownership
// right before writing (setWriteGuard in store.mjs) so a stolen lock aborts the
// write loudly instead of overwriting another writer.
import { openSync, writeSync, closeSync, ftruncateSync, readFileSync, unlinkSync, chmodSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DATA_DIR, setWriteGuard, OpError } from './store.mjs'

const LOCK_FILE = join(DATA_DIR, 'ledger.write.lock')
const HEARTBEAT_MS = 10_000 // how often a holder re-stamps the lock
const STALE_MS = 30_000 // heartbeat older than this → the holder is presumed gone
const POLL_MS = 150
const DEFAULT_WAIT_MS = 8_000

const lockError = (message) => new OpError('ledger-lock', message)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return error.code === 'EPERM' } // exists but owned by another user
}

function readLock(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function stamp() {
  const now = Date.now()
  return { heartbeatAt: now, expiresAt: now + STALE_MS }
}

function describe(meta) {
  if (!meta) return '未知持有者'
  const age = Math.max(0, Date.now() - Number(meta.heartbeatAt || 0))
  return `${meta.owner || 'other'} 进程 pid=${meta.pid}（心跳 ${Math.round(age / 1000)}s 前）`
}

// Take the lock or throw. Wait up to waitMs for a busy-but-live holder; steal a
// stale one (dead pid or expired heartbeat).
export async function acquireLedgerLock({ owner = 'process', waitMs = DEFAULT_WAIT_MS, path = LOCK_FILE } = {}) {
  const id = randomUUID()
  const deadline = Date.now() + waitMs
  for (;;) {
    const meta = { pid: process.pid, owner, id, acquiredAt: Date.now(), ...stamp() }
    let fd = null
    try {
      fd = openSync(path, 'wx')
      writeSync(fd, JSON.stringify(meta))
      closeSync(fd)
      try { chmodSync(path, 0o600) } catch { /* Windows: ACLs inherited from the data dir */ }
      return { owner, id, pid: process.pid, path }
    } catch (error) {
      if (fd !== null) { try { closeSync(fd) } catch { /* ignore */ } }
      if (error.code !== 'EEXIST') throw lockError('无法创建账本写锁：' + String(error?.message || error))
    }
    const held = readLock(path)
    const heldExpired = !held || Number(held.expiresAt || 0) < Date.now()
    const heldDead = !!held && !pidAlive(Number(held.pid))
    if (heldExpired || heldDead) {
      try { unlinkSync(path) } catch { /* another process stole it first; retry */ }
      continue
    }
    if (Date.now() >= deadline) {
      throw lockError(
        `账本正被${describe(held)}写入。如果这是上次崩溃留下的锁，请稍后重试或删除 ${path}`,
      )
    }
    await sleep(POLL_MS)
  }
}

export function releaseLedgerLock(handle) {
  const held = readLock(handle?.path || LOCK_FILE)
  if (held && held.id === handle?.id) { try { unlinkSync(handle.path) } catch { /* already gone */ } }
}

export class LedgerLockLostError extends OpError {
  constructor() { super('ledger-lock-lost', '账本写锁已不被本进程持有（可能被抢占或已释放），已中止写入以免覆盖他人改动') }
}

// Throws unless `handle` is still the current lock holder. Used as the process's
// save guard so a stolen lock aborts the write instead of silently overwriting.
export function assertLockHeld(handle) {
  const held = readLock(handle?.path || LOCK_FILE)
  if (!held || held.id !== handle?.id) throw new LedgerLockLostError()
}

// Install store.mjs's save guard for this process: every save() while `handle` is
// held verifies we still own the lock. `handle === null` clears the guard.
export function installWriteGuard(handle) {
  setWriteGuard(handle ? () => assertLockHeld(handle) : null)
}

// Heartbeat so a long-running holder (the service) is never mistaken for a dead
// process while it is still working.
export function startLockHeartbeat(handle, intervalMs = HEARTBEAT_MS) {
  const timer = setInterval(() => {
    const held = readLock(handle.path)
    if (!held || held.id !== handle.id) return // stolen; the write guard aborts writes
    try {
      // Rewrite in place. Expiry/heartbeat are fixed-width numbers so the JSON never
      // shrinks — but truncate to the new length anyway so a shorter write can never
      // leave a stale tail that makes the next readLock() fail to parse (which the
      // steal path would mistake for an expired lock).
      const json = JSON.stringify({ ...held, ...stamp() })
      const fd = openSync(handle.path, 'r+')
      try { writeSync(fd, json, 0); ftruncateSync(fd, Buffer.byteLength(json)) } finally { closeSync(fd) }
    } catch { /* transient; the next tick retries */ }
  }, intervalMs)
  timer.unref?.()
  return timer
}

// Acquire → arm the guard → run → release. The unit every writer uses for its whole
// read-modify-write so no reader ever sees a half-applied change.
//
// Same-process re-entrancy: the plugin holds the lock for a whole request, and that
// request's handler may call a sync routine that also wants the lock. A second file
// lock in the same process would deadlock against ourselves, so a nested call reuses
// the handle already held (one process = still one writer).
let heldDepth = 0
let heldHandle = null
export async function withLedgerLock(fn, opts = {}) {
  if (heldDepth > 0) {
    heldDepth += 1
    try { return await fn(heldHandle) } finally { heldDepth -= 1 }
  }
  const handle = await acquireLedgerLock(opts)
  heldHandle = handle
  heldDepth = 1
  installWriteGuard(handle)
  try {
    return await fn(handle)
  } finally {
    installWriteGuard(null)
    heldDepth = 0
    heldHandle = null
    releaseLedgerLock(handle)
  }
}

export const LOCK_PATH = LOCK_FILE
