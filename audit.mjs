// 审计（事项 46）——跨用户访问的 append-only 审计日志。
//
// 每次「跨用户访问」追加一行到 <root>/audit.jsonl（0600，服务所有）：
//   { at, actorId, ownerId, accountId, action:'read'|'write', via:'http'|'mcp'|'cli', grantId, ip? }
// 令牌/口令/凭据绝不进审计行——这里只记「谁、访问了谁的哪个账户、何时、读还是写、经由哪条授权」。
//
// append-only：只追加、不重写；写入是异步 fire-and-forget（不阻塞主请求）。并发追加用
// `a` 模式（每次 write 都是 O_APPEND 原子追加，单行 JSON 足够小，不与其他写者交错）。
import { appendFileSync, readFileSync, existsSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const AUDIT_FILE = 'audit.jsonl'

function ensureRoot(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try { chmodSync(root, 0o700) } catch { /* Windows */ }
}

function auditFile(root) { return join(root, AUDIT_FILE) }

// 追加一条审计。只保留白名单字段，避免任何凭据/令牌漏进日志。
// 同步写（append 模式），但调用点放在响应发出之后，主流程不等它。
export function appendAudit(root, entry = {}) {
  const row = {
    at: entry.at || new Date().toISOString(),
    actorId: String(entry.actorId || ''),
    ownerId: String(entry.ownerId || ''),
    accountId: String(entry.accountId || ''),
    action: entry.action === 'write' ? 'write' : 'read',
    via: ['http', 'mcp', 'cli'].includes(entry.via) ? entry.via : 'http',
    grantId: entry.grantId ? String(entry.grantId) : null,
  }
  if (entry.ip) row.ip = String(entry.ip)
  try {
    ensureRoot(root)
    const file = auditFile(root)
    const fresh = !existsSync(file)
    appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 })
    if (fresh) { try { chmodSync(file, 0o600) } catch { /* Windows */ } }
  } catch { /* 审计写失败绝不能阻断主流程 */ }
  return row
}

// 读审计（owner 查自己账户被谁访问）。过滤 ownerId，倒序（最新在前），分页。
export function readAudit(root, { ownerId, accountId, limit = 50, offset = 0 } = {}) {
  const file = auditFile(root)
  if (!existsSync(file)) return { entries: [], total: 0 }
  let lines = []
  try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { return { entries: [], total: 0 } }
  const rows = []
  for (const line of lines) {
    let row = null
    try { row = JSON.parse(line) } catch { continue } // 损坏行跳过，不影响其余
    if (!row) continue
    if (ownerId && row.ownerId !== ownerId) continue
    if (accountId && row.accountId !== accountId) continue
    rows.push(row)
  }
  rows.reverse() // 最新在前
  const total = rows.length
  const start = Math.max(0, Number(offset) || 0)
  const n = Math.min(500, Math.max(1, Number(limit) || 50))
  return { entries: rows.slice(start, start + n), total }
}

export const AUDIT_PATH = AUDIT_FILE
