// 授权（事项 46）——可撤销的细粒度授权。
//
// A（owner，数据所有者）把名下「某个账户」授权给 B（grantee，被授权人），可限定：
//   ① 可看的数据区间 from/to（历史 flow/history 的时间窗，空 = 不限）；
//   ② 有效期 expiresAt（到期自动失效，空 = 长期）；
//   ③ 只读 / 可写（readOnly，默认只读）。
// B 只能看到「被授权且未过期且未撤销」的账户，且只能在该授权的时间窗/权限内；
// 撤销后立即失效（下一次请求就看不到、也写不了）。凭据隔离：授权只转移「读/写被授权
// 账户数据」的权利，绝不转移 A 的 sources/credentials。
//
// 存储：数据根目录 <root>/grants.json（0600，服务/进程所有）。写它时持一把**独立的**
// 文件锁 grants.write.lock（不与 ledger 的写锁竞争）——账本走 ledger-lock，授权表走这里，
// 两者互不阻塞；同一进程内串行（每进程仍只有一个写者，沿用单写者纪律）。
import { randomBytes } from 'node:crypto'
import {
  readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, chmodSync,
  openSync, writeSync, closeSync, unlinkSync,
} from 'node:fs'
import { join } from 'node:path'

const GRANTS_FILE = 'grants.json'
const LOCK_FILE = 'grants.write.lock'
const STALE_MS = 30_000
const POLL_MS = 50
const DEFAULT_WAIT_MS = 5_000
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const badRequest = (message) => { const e = new Error(message); e.code = 'bad-request'; return e }
const nowISO = () => new Date().toISOString()
const newId = () => 'grant_' + randomBytes(6).toString('hex')

function ensureRoot(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try { chmodSync(root, 0o700) } catch { /* Windows: ACL inherited */ }
}

function grantsFile(root) { return join(root, GRANTS_FILE) }

function readState(root) {
  const file = grantsFile(root)
  if (!existsSync(file)) return { version: 1, grants: [] }
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return { version: 1, grants: Array.isArray(data?.grants) ? data.grants : [] }
  } catch { return { version: 1, grants: [] } }
}

function writeState(root, state) {
  ensureRoot(root)
  const file = grantsFile(root)
  writeFileSync(file + '.tmp', JSON.stringify({ version: 1, grants: state.grants }, null, 2), { mode: 0o600 })
  renameSync(file + '.tmp', file)
  try { chmodSync(file, 0o600) } catch { /* Windows: ACL inherited from the data dir */ }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

// 独立文件锁：只在「读-改-写 grants.json」的那一小段持有；不与账本写锁竞争。
// 同一进程内用一把进程级 promise 串行化，避免两个异步写并发抢同一把文件锁。
let procChain = Promise.resolve()
async function acquireLock(root, { waitMs = DEFAULT_WAIT_MS } = {}) {
  ensureRoot(root)
  const path = join(root, LOCK_FILE)
  const id = randomBytes(8).toString('hex')
  const deadline = Date.now() + waitMs
  for (;;) {
    let fd = null
    try {
      fd = openSync(path, 'wx')
      writeSync(fd, JSON.stringify({ id, pid: process.pid, at: Date.now() }))
      closeSync(fd)
      try { chmodSync(path, 0o600) } catch { /* Windows */ }
      return { id, path }
    } catch (error) {
      if (fd !== null) { try { closeSync(fd) } catch { /* ignore */ } }
      if (error.code !== 'EEXIST') throw error
    }
    let held = null
    try { held = JSON.parse(readFileSync(path, 'utf8')) } catch { held = null }
    const stale = !held || (Date.now() - Number(held?.at || 0)) > STALE_MS || !pidAlive(Number(held?.pid))
    if (stale) { try { unlinkSync(path) } catch { /* another stole it; retry */ } continue }
    if (Date.now() >= deadline) throw badRequest('授权表正被其他进程写入，请稍后重试')
    await sleep(POLL_MS)
  }
}

function releaseLock(handle) {
  let held = null
  try { held = JSON.parse(readFileSync(handle.path, 'utf8')) } catch { held = null }
  if (held && held.id === handle.id) { try { unlinkSync(handle.path) } catch { /* already gone */ } }
}

// 读-改-写落在同一把锁内。fn(state) 修改 state 并返回结果；返回非 undefined 时落盘。
async function withLock(root, fn) {
  const run = async () => {
    const handle = await acquireLock(root)
    try {
      const state = readState(root)
      const result = await fn(state)
      if (result !== undefined || state.__dirty) writeState(root, state)
      return result
    } finally { releaseLock(handle) }
  }
  // 进程内串行：链到上一段之后，保证同一进程的并发写不互相抢文件锁。
  const next = procChain.then(run, run)
  procChain = next.then(() => undefined, () => undefined)
  return next
}

// 判定授权是否生效：未撤销 &&（expiresAt 空 或 now < expiresAt）。
export function isActive(grant, now = Date.now()) {
  if (!grant || grant.revokedAt) return false
  if (grant.expiresAt) {
    const at = Date.parse(String(grant.expiresAt))
    if (Number.isFinite(at) && now >= at) return false
  }
  return true
}

function normRange(value, field) {
  if (value === undefined || value === null || value === '') return null
  const s = String(value).trim()
  if (!DATE_RE.test(s) || !Number.isFinite(Date.parse(s))) throw badRequest(field + ' 必须是有效 YYYY-MM-DD 日期')
  return s
}

function normExpires(value) {
  if (value === undefined || value === null || value === '') return null
  const s = String(value).trim()
  if (!Number.isFinite(Date.parse(s))) throw badRequest('expiresAt 必须是有效的 ISO 时间')
  return s
}

// 建授权。校验 from<=to、日期/有效期格式；owner/account/grantee 的归属与存在性由
// 调用方（路由层，能访问用户表与账本）负责。幂等：每次生成新的 id（同一账户可被
// 多次/多人授权，取并集；重复授权以最新一条为准，id 区分）。
export async function createGrant(root, input = {}) {
  const ownerId = input.ownerId ? String(input.ownerId) : ''
  const granteeId = input.granteeId ? String(input.granteeId) : ''
  const accountId = input.accountId ? String(input.accountId) : ''
  if (!ownerId || !granteeId || !accountId) throw badRequest('ownerId / granteeId / accountId 均必填')
  const from = normRange(input.from, 'from')
  const to = normRange(input.to, 'to')
  if (from && to && from > to) throw badRequest('起始日期 from 不能晚于结束日期 to')
  const expiresAt = normExpires(input.expiresAt)
  const readOnly = input.readOnly === undefined ? true : Boolean(input.readOnly)
  const includeInAggregate = input.includeInAggregate === undefined || input.includeInAggregate === null ? null : Boolean(input.includeInAggregate)
  const note = input.note === undefined ? '' : String(input.note).slice(0, 200)
  const grant = {
    id: newId(),
    ownerId, granteeId, accountId,
    from, to, readOnly, includeInAggregate,
    createdAt: nowISO(),
    expiresAt,
    revokedAt: null,
    note,
  }
  await withLock(root, (state) => { state.grants.push(grant); state.__dirty = true })
  return grant
}

// 撤销授权（幂等）。只有 owner 能撤自己授出的。返回撤销后的 grant（或 null）。
export async function revokeGrant(root, id, ownerId) {
  const grantId = String(id || '')
  return withLock(root, (state) => {
    const grant = state.grants.find((g) => g.id === grantId)
    if (!grant) return null
    if (ownerId && grant.ownerId !== ownerId) { const e = new Error('无权撤销他人的授权'); e.code = 'forbidden'; throw e }
    if (!grant.revokedAt) { grant.revokedAt = nowISO(); state.__dirty = true }
    return grant
  })
}

// 设置某 grantee 对某条授权的「是否并入 B 的合并视图」开关（grantee 自己可切，沿用 #7 语义）。
// 目前 includeInAggregate===null 表示沿用默认（不并入）。返回更新后的 grant（或 null）。
export async function setGrantInclude(root, id, granteeId, includeInAggregate) {
  const grantId = String(id || '')
  return withLock(root, (state) => {
    const grant = state.grants.find((g) => g.id === grantId)
    if (!grant) return null
    if (granteeId && grant.granteeId !== granteeId) { const e = new Error('无权修改他人收到的授权'); e.code = 'forbidden'; throw e }
    grant.includeInAggregate = includeInAggregate === null || includeInAggregate === undefined ? null : Boolean(includeInAggregate)
    state.__dirty = true
    return grant
  })
}

// —— 同步读（返回副本，调用方不可改到存储）——
export function listAll(root) { return readState(root).grants }
export function getGrant(root, id) { return readState(root).grants.find((g) => g.id === id) || null }
export function listGrantsForOwner(root, ownerId) { return readState(root).grants.filter((g) => g.ownerId === ownerId) }
export function listGrantsForGrantee(root, granteeId) { return readState(root).grants.filter((g) => g.granteeId === granteeId) }
export function activeGrantsForGrantee(root, granteeId, now = Date.now()) {
  return listGrantsForGrantee(root, granteeId).filter((g) => isActive(g, now))
}

export const GRANTS_PATH = GRANTS_FILE
