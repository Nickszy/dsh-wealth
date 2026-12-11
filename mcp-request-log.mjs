// MCP 请求记录（追加式 JSONL）：MCP 每次 tools/call 落一行摘要。
//
// 路径：默认与 sources.json 同目录（数据目录）下的 mcp-requests.jsonl；
// 环境变量 DSH_MCP_REQUESTS_FILE 可覆盖为任意文件路径（在调用时解析，方便测试隔离）。
// 每行只记摘要：参数经 sanitizeParams 打码/截断（令牌、密钥、Cookie、账号类字段一律
// 打码，长字符串截断），结果只记条数等计数与字节数，不记响应正文。
// 写失败一律吞掉返回 null——日志绝不能让工具调用本身失败。
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DATA_DIR } from './store.mjs'

export const MCP_REQUESTS_FILE = 'mcp-requests.jsonl'
export const MCP_REQUESTS_ENV = 'DSH_MCP_REQUESTS_FILE'

const SENSITIVE_KEY = /(token|secret|password|passwd|api[_-]?key|apikey|cookie|authorization|bearer|private[_-]?key|access[_-]?key|credential|client[_-]?secret)/i
const ACCOUNT_KEY = /(account|broker|portfolioId)/i
const MAX_STRING = 80
const MAX_ARRAY = 5
const MAX_DEPTH = 3
const MAX_ERROR = 200

export function mcpRequestsFile(root) {
  const override = String(process.env[MCP_REQUESTS_ENV] || '').trim()
  if (override) return override
  return join(root || DATA_DIR, MCP_REQUESTS_FILE)
}

function truncate(text, max) {
  const s = String(text)
  return s.length > max ? s.slice(0, max) + '…' : s
}

function scrubString(value) {
  // 值里嵌着的 Bearer <token> 一并打码；其余长字符串截断。
  return truncate(String(value).replace(/(bearer\s+)\S+/gi, '$1***'), MAX_STRING)
}

function maskAccountValue(value) {
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY).map(() => '***')
    if (value.length > MAX_ARRAY) items.push(`…(共 ${value.length} 项)`)
    return items
  }
  if (typeof value === 'string' || typeof value === 'number') return '***'
  return sanitizeValue(value, MAX_DEPTH)
}

function sanitizeEntry(key, value, depth) {
  if (SENSITIVE_KEY.test(key)) return '***'
  if (ACCOUNT_KEY.test(key)) return maskAccountValue(value)
  return sanitizeValue(value, depth)
}

function sanitizeValue(value, depth) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return scrubString(value)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    if (depth > MAX_DEPTH) return '[已截断]'
    const items = value.slice(0, MAX_ARRAY).map((item) => sanitizeValue(item, depth + 1))
    if (value.length > MAX_ARRAY) items.push(`…(共 ${value.length} 项)`)
    return items
  }
  if (typeof value === 'object') {
    if (depth > MAX_DEPTH) return '[已截断]'
    const out = {}
    for (const [key, val] of Object.entries(value)) out[key] = sanitizeEntry(key, val, depth + 1)
    return out
  }
  return truncate(String(value), MAX_STRING)
}

/** 参数摘要：只留键名与打码/截断后的值。非对象入参归一为空对象。 */
export function sanitizeParams(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return {}
  const out = {}
  for (const [key, value] of Object.entries(params)) out[key] = sanitizeEntry(key, value, 1)
  return out
}

/** 结果摘要：只记顶层数组条数与响应字节数，不记正文。 */
export function summarizeResult(data) {
  if (!data || typeof data !== 'object') return null
  const counts = {}
  for (const key of ['holdings', 'accountsBrief', 'trades', 'historyEvents', 'instruments', 'accounts', 'freshness', 'refreshed']) {
    if (Array.isArray(data[key])) counts[key] = data[key].length
  }
  if (Array.isArray(data.summary?.accounts)) counts.summaryAccounts = data.summary.accounts.length
  if (Array.isArray(data.analysis?.accounts)) counts.analysisAccounts = data.analysis.accounts.length
  try { counts.bytes = JSON.stringify(data).length } catch { /* 不可序列化对象：不记字节数 */ }
  return counts
}

/**
 * 追加一行请求记录。成功返回落盘行，写失败返回 null（吞错，绝不抛）。
 * entry: { tool, params, ok, errorCode, error, durationMs, resultSummary, at? }
 */
export function appendMcpRequest(root, entry = {}) {
  const ok = entry.ok !== false
  const row = {
    at: entry.at || new Date().toISOString(),
    tool: String(entry.tool || ''),
    params: sanitizeParams(entry.params || {}),
    ok,
    errorCode: ok ? null : String(entry.errorCode || 'error'),
    error: ok ? null : truncate(String(entry.error || ''), MAX_ERROR),
    durationMs: Number.isFinite(Number(entry.durationMs)) ? Math.max(0, Math.round(Number(entry.durationMs))) : 0,
    result: entry.resultSummary && typeof entry.resultSummary === 'object' ? entry.resultSummary : null,
  }
  try {
    const file = mcpRequestsFile(root)
    const fresh = !existsSync(file)
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 })
    if (fresh) { try { chmodSync(file, 0o600) } catch { /* Windows */ } }
  } catch { return null }
  return row
}

function publicRow(row) {
  // 只透出摘要字段；params 再过一遍打码（防手改日志/旧行泄漏原文）。
  return {
    at: String(row.at || ''),
    tool: String(row.tool || ''),
    params: sanitizeParams(row.params || {}),
    ok: row.ok !== false,
    errorCode: row.errorCode ? String(row.errorCode) : null,
    error: row.error ? truncate(String(row.error), MAX_ERROR) : null,
    durationMs: Number.isFinite(Number(row.durationMs)) ? Number(row.durationMs) : 0,
    result: row.result && typeof row.result === 'object' ? row.result : null,
  }
}

/** 最近优先分页读取；status: 'ok' | 'error'（success/failed 同义），tool 精确匹配。 */
export function readMcpRequests(root, { limit = 50, offset = 0, tool, status } = {}) {
  const file = mcpRequestsFile(root)
  if (!existsSync(file)) return { entries: [], total: 0 }
  let lines = []
  try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { return { entries: [], total: 0 } }
  const wantOk = status === 'ok' || status === 'success' ? true : status === 'error' || status === 'failed' ? false : null
  const rows = []
  for (const line of lines) {
    let row = null
    try { row = JSON.parse(line) } catch { continue }
    if (!row || typeof row !== 'object') continue
    if (tool && String(row.tool || '') !== String(tool)) continue
    if (wantOk !== null && (row.ok !== false) !== wantOk) continue
    rows.push(publicRow(row))
  }
  rows.reverse()
  const total = rows.length
  const start = Math.max(0, Number(offset) || 0)
  const n = Math.min(500, Math.max(1, Number(limit)) || 50)
  return { entries: rows.slice(start, start + n), total }
}
