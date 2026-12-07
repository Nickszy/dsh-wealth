// 对外 MCP 接入密钥（Agent API Key）。
//
// owner 为「某个 Agent / 某个用途」签发一把独立于 service.token 的接入 key：
//   { id, name, scopes, accountFilter, expiresAt, note, createdAt, revokedAt, keyHash, keyPrefix }
// key 本体只在签发时返回一次（dwhk_ 前缀 + 随机数），落盘的只有 sha256 哈希——
// 泄露 mcp-keys.json 也拿不到可用的 key；撤销/过期后立即失效。
// scopes ⊆ 四个只读工具（默认全给）；accountFilter 限定只暴露哪些账户（空 = 全部）。
//
// 存储：<root>/mcp-keys.json（0600，原子写 + 独立文件锁，与账本锁互不竞争），
// 与 grants.json 同一套纪律。lastUsedAt 不写主表（避免与撤销竞争「复活」旧记录），
// 放在旁车 <root>/mcp-keys-usage.json（0600），list 时合并进记录。
//
// 审计：每次 agent key 调用 /mcp 的 tools/call 追加一行到 <root>/mcp-audit.jsonl
// （0600，append-only）：{ at, keyId, keyName, tool, accounts, loopback, ip }。
// key 本体与 keyHash 绝不进审计行。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, chmodSync,
  openSync, writeSync, closeSync, unlinkSync, appendFileSync,
} from 'node:fs'
import { join } from 'node:path'

export const MCP_KEYS_FILE = 'mcp-keys.json'
export const MCP_KEYS_USAGE_FILE = 'mcp-keys-usage.json'
export const MCP_AUDIT_FILE = 'mcp-audit.jsonl'
export const MCP_TOOLS = ['state', 'summary', 'analysis', 'digest']

const KEYS_LOCK_FILE = 'mcp-keys.write.lock'
const STALE_MS = 30_000
const POLL_MS = 50
const DEFAULT_WAIT_MS = 5_000
const KEY_PREFIX = 'dwhk_'

const badRequest = (message) => { const e = new Error(message); e.code = 'bad-request'; return e }
const nowISO = () => new Date().toISOString()

function ensureRoot(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try { chmodSync(root, 0o700) } catch { /* Windows: ACL inherited */ }
}

function keysFile(root) { return join(root, MCP_KEYS_FILE) }
function usageFile(root) { return join(root, MCP_KEYS_USAGE_FILE) }
function auditFile(root) { return join(root, MCP_AUDIT_FILE) }

// ---- 存取（原子写 + 独立文件锁，同 grants.mjs 纪律） ----

function readState(root) {
  const file = keysFile(root)
  if (!existsSync(file)) return { version: 1, keys: [] }
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return { version: 1, keys: Array.isArray(data?.keys) ? data.keys : [] }
  } catch { return { version: 1, keys: [] } }
}

function writeState(root, state) {
  ensureRoot(root)
  const file = keysFile(root)
  writeFileSync(file + '.tmp', JSON.stringify({ version: 1, keys: state.keys }, null, 2), { mode: 0o600 })
  renameSync(file + '.tmp', file)
  try { chmodSync(file, 0o600) } catch { /* Windows: ACL inherited from the data dir */ }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

let procChain = Promise.resolve()
async function acquireLock(root, { waitMs = DEFAULT_WAIT_MS } = {}) {
  ensureRoot(root)
  const path = join(root, KEYS_LOCK_FILE)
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
    if (Date.now() >= deadline) throw badRequest('密钥表正被其他进程写入，请稍后重试')
    await sleep(POLL_MS)
  }
}

function releaseLock(handle) {
  let held = null
  try { held = JSON.parse(readFileSync(handle.path, 'utf8')) } catch { held = null }
  if (held && held.id === handle.id) { try { unlinkSync(handle.path) } catch { /* already gone */ } }
}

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
  const next = procChain.then(run, run)
  procChain = next.then(() => undefined, () => undefined)
  return next
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- 校验与规范化 ----

// scopes ⊆ 四个只读工具；空/缺省 = 全部（默认只读四工具）。返回 null 表示不限制。
export function normalizeScopes(value) {
  if (value === undefined || value === null) return null
  const list = Array.isArray(value) ? value : String(value).split(',')
  const cleaned = [...new Set(list.map((s) => String(s).trim()).filter(Boolean))]
  if (!cleaned.length) return null
  const unknown = cleaned.filter((s) => !MCP_TOOLS.includes(s))
  if (unknown.length) throw badRequest('scopes 只支持只读工具: ' + MCP_TOOLS.join('/') + '（未知: ' + unknown.join(',') + '）')
  return cleaned
}

// accountFilter：账户 id 数组；空/缺省 = 全部。返回 null 表示不限制。
export function normalizeAccountFilter(value) {
  if (value === undefined || value === null) return null
  const list = Array.isArray(value) ? value : String(value).split(',')
  const cleaned = [...new Set(list.map((s) => String(s).trim()).filter(Boolean))]
  return cleaned.length ? cleaned : null
}

function normExpires(value) {
  if (value === undefined || value === null || value === '') return null
  const s = String(value).trim()
  if (!Number.isFinite(Date.parse(s))) throw badRequest('expiresAt 必须是有效的 ISO 时间')
  return s
}

// 判定 key 是否可用：未撤销 &&（expiresAt 空 或 now < expiresAt）。
export function isKeyActive(record, now = Date.now()) {
  if (!record || record.revokedAt) return false
  if (record.expiresAt) {
    const at = Date.parse(String(record.expiresAt))
    if (Number.isFinite(at) && now >= at) return false
  }
  return true
}

const hashKey = (key) => createHash('sha256').update(String(key), 'utf8').digest('hex')
const maskOf = (record) => ({ ...record, keyHash: undefined, active: isKeyActive(record) })

// ---- 签发 / 列表 / 撤销 ----

// 签发。返回 { record, key }；key 本体只在这一次返回，之后只有哈希。
export async function issueMcpKey(root, input = {}) {
  const name = String(input.name || '').trim()
  if (!name) throw badRequest('name 必填（这个 key 给哪个 Agent / 什么用途）')
  const scopes = normalizeScopes(input.scopes)
  const accountFilter = normalizeAccountFilter(input.accountFilter)
  const expiresAt = normExpires(input.expiresAt)
  const note = input.note === undefined ? '' : String(input.note).slice(0, 200)
  const key = KEY_PREFIX + randomBytes(24).toString('hex')
  const record = {
    id: 'mk_' + randomBytes(6).toString('hex'),
    name: name.slice(0, 80),
    keyHash: hashKey(key),
    keyPrefix: key.slice(0, KEY_PREFIX.length + 4) + '…',
    scopes,
    accountFilter,
    createdAt: nowISO(),
    expiresAt,
    revokedAt: null,
    note,
  }
  await withLock(root, (state) => { state.keys.push(record); state.__dirty = true })
  return { record, key }
}

// 撤销（幂等）。id 精确匹配，或用唯一 name 兜底。返回撤销后的记录（或 null）。
export async function revokeMcpKey(root, idOrName) {
  const target = String(idOrName || '').trim()
  if (!target) throw badRequest('需要 key id 或 name')
  return withLock(root, (state) => {
    let record = state.keys.find((k) => k.id === target)
    if (!record) {
      const byName = state.keys.filter((k) => k.name === target)
      if (byName.length === 1) record = byName[0]
    }
    if (!record) return null
    if (!record.revokedAt) { record.revokedAt = nowISO(); state.__dirty = true }
    return record
  })
}

function readUsage(root) {
  try {
    const data = JSON.parse(readFileSync(usageFile(root), 'utf8'))
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch { return {} }
}

// 列表（脱敏：无 keyHash；合并 lastUsedAt 旁车 + active 标记）。
export function listMcpKeys(root) {
  const usage = readUsage(root)
  return readState(root).keys.map((record) => {
    const u = usage[record.id] || {}
    return { ...maskOf(record), keyHash: undefined, lastUsedAt: u.lastUsedAt || null, lastUsedLoopback: u.loopback ?? null }
  })
}

// ---- 鉴权（/mcp 每次调用走这里） ----

// 用 key 本体找可用（未撤销未过期）的记录：sha256 后与 keyHash 常量时间比较。
export function findActiveMcpKey(root, presentedKey) {
  const presented = String(presentedKey || '')
  if (!presented) return null
  const digest = Buffer.from(hashKey(presented), 'hex')
  for (const record of readState(root).keys) {
    const stored = typeof record.keyHash === 'string' ? Buffer.from(record.keyHash, 'hex') : null
    if (!stored || stored.length !== digest.length) continue
    if (!timingSafeEqual(stored, digest)) continue
    return isKeyActive(record) ? record : null
  }
  return null
}

// lastUsedAt 旁车更新（best-effort，绝不影响主请求；与主表无写竞争）。
export function touchMcpKeyUsage(root, keyId, { loopback = true } = {}) {
  try {
    const usage = readUsage(root)
    usage[keyId] = { lastUsedAt: nowISO(), loopback: Boolean(loopback) }
    ensureRoot(root)
    const file = usageFile(root)
    writeFileSync(file + '.tmp', JSON.stringify(usage, null, 2), { mode: 0o600 })
    renameSync(file + '.tmp', file)
    try { chmodSync(file, 0o600) } catch { /* Windows */ }
  } catch { /* 旁车写失败不影响请求 */ }
}

// ---- 审计（mcp-audit.jsonl，append-only；绝不记 key 本体/哈希） ----

export function appendMcpAudit(root, entry = {}) {
  const row = {
    at: entry.at || nowISO(),
    keyId: String(entry.keyId || ''),
    keyName: String(entry.keyName || ''),
    tool: String(entry.tool || ''),
    accounts: Array.isArray(entry.accounts) ? entry.accounts.map(String) : null, // null = 全部账户
    loopback: entry.loopback !== false,
    ip: entry.ip ? String(entry.ip) : null,
    via: 'mcp',
  }
  try {
    ensureRoot(root)
    const file = auditFile(root)
    const fresh = !existsSync(file)
    appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 })
    if (fresh) { try { chmodSync(file, 0o600) } catch { /* Windows */ } }
  } catch { /* 审计写失败绝不能阻断主流程 */ }
  return row
}

export function readMcpAudit(root, { keyId, limit = 50, offset = 0 } = {}) {
  const file = auditFile(root)
  if (!existsSync(file)) return { entries: [], total: 0 }
  let lines = []
  try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { return { entries: [], total: 0 } }
  const rows = []
  for (const line of lines) {
    let row = null
    try { row = JSON.parse(line) } catch { continue }
    if (!row) continue
    if (keyId && row.keyId !== keyId) continue
    rows.push(row)
  }
  rows.reverse()
  const total = rows.length
  const start = Math.max(0, Number(offset) || 0)
  const n = Math.min(500, Math.max(1, Number(limit)) || 50)
  return { entries: rows.slice(start, start + n), total }
}

// ---- 注册 JSON（一键化：stdio 桥 / Streamable HTTP） ----

// cliPath：安装目录下的 cli.mjs 绝对路径（给 mcpServers 的 args 用）。
export function buildRegistration({ key, cliPath, baseUrl, name = 'dsh-wealth' }) {
  const stdioJson = { mcpServers: { [name]: { command: 'node', args: [cliPath, 'mcp-stdio', '--key=' + String(key)] } } }
  const httpJson = { mcpServers: { [name]: { url: baseUrl, headers: { authorization: 'Bearer ' + String(key) } } } }
  return { stdioJson: JSON.stringify(stdioJson, null, 2), httpJson: JSON.stringify(httpJson, null, 2), httpUrl: baseUrl }
}
