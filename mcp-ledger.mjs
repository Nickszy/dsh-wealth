// Read-only MCP entry for agents, mounted by the standalone service at /mcp.
//
// Transport: Streamable HTTP on the same loopback port and the same bearer token as
// the rest of the service. Chosen over stdio because the MCP then has no second
// long-lived process to keep alive or authenticate: one core, one port, one token,
// and the later "revocable fine-grained authorization" can live at this one place.
//
// Tools are read-only and mirror the existing HTTP endpoints (no write ops): state /
// summary / analysis / digest. Since refresh-on-read, each read first refreshes stale
// sources through the same hook as the HTTP routes (router.refresh) and the responses
// gain freshness/refreshed alongside the unchanged ledger/summary/analysis fields.
// Default is fast: return the local ledger at once and pull stale sources in the
// background; pass { fresh: true } (alias { wait: true }) to wait for the pull to finish.
import { readFileSync } from 'node:fs'
import { load, summarize } from './store.mjs'
import { analyze, scopeLedger } from './analytics.mjs'
import { buildDigest } from './digest.mjs'

const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '0.0.0' }
})()

const DEFAULT_PROTOCOL = '2025-06-18'

// 三个读工具的「显式等刷新」入参：fresh（或 wait）为 true 时读前刷新会等拉取完成再返回最新口径；
// 默认 false=秒回（立即返回本地账本，后台异步拉）。digest 始终后台、不等待，故不加此入参。
const FRESH_PROP = { fresh: { type: 'boolean', description: 'true=等读前刷新拉取完成再返回最新口径（最多 20s）；默认 false=秒回、后台拉取' }, wait: { type: 'boolean', description: 'fresh 的别名，二者取其一即可' } }

const TOOLS = [
  { name: 'state', description: '完整账本 + 汇总 + 分析（与 /portfolio/api/state 的 ledger/summary/analysis 字段一致，只读）；默认秒回，fresh=true 时等刷新完成', inputSchema: { type: 'object', properties: { ...FRESH_PROP }, additionalProperties: false } },
  { name: 'summary', description: '按基准币种计价的持仓/资产汇总（与 api/state 的 summary 一致，只读）；默认秒回，fresh=true 时等刷新完成', inputSchema: { type: 'object', properties: { ...FRESH_PROP }, additionalProperties: false } },
  { name: 'analysis', description: '组合分析（TWR/XIRR/回撤/资金流等）；accounts 可限定账户范围（与 api/analysis 一致，只读）；默认秒回，fresh=true 时等刷新完成', inputSchema: { type: 'object', properties: { accounts: { type: 'array', items: { type: 'string' } }, ...FRESH_PROP }, additionalProperties: false } },
  { name: 'digest', description: '每日摘要：净资产、近期账单、数据提醒；days 1-30 默认 7（与 api/digest 一致，只读）；始终后台刷新、不等待', inputSchema: { type: 'object', properties: { days: { type: 'integer' } }, additionalProperties: false } },
]

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0, settled = false
    const chunks = []
    const fail = (e) => { if (settled) return; settled = true; reject(e) }
    req.on('data', (c) => { if (settled) return; size += c.length; if (size > limit) { fail(new Error('请求体过大')); req.destroy(); return } chunks.push(c) })
    req.on('end', () => { if (settled) return; settled = true; resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', fail)
    req.on('aborted', () => fail(new Error('请求已中断')))
  })
}

// 读前刷新的兜底口径：路由没挂 refresh（极端情况）或刷新本身抛错时，
// 只读路径照常返回本地账本——刷新永远不能阻断读。
const NO_REFRESH = Object.freeze({ freshness: Object.freeze([]), refreshed: Object.freeze([]) })
async function readRefresh(router, wait) {
  try { return (await router?.refresh?.ensureFresh?.({ wait })) || NO_REFRESH } catch { return NO_REFRESH }
}

// 三读工具的可选入参：fresh（或 wait）为 true 时显式等拉取完成；缺省交给 refresh 默认（秒回）。
// 返回 undefined 表示「未显式要求」，让 ensureFresh 走配置默认（含 DSH_WEALTH_REFRESH_WAIT_DEFAULT）。
function freshArg(args = {}) {
  const raw = args.fresh !== undefined ? args.fresh : args.wait
  if (raw === undefined || raw === null) return undefined
  return raw === true || String(raw).trim().toLowerCase() === 'true' || raw === 1 || String(raw).trim() === '1'
}

async function runTool(router, name, args = {}) {
  if (name === 'state') {
    const r = await readRefresh(router, freshArg(args))
    const db = load()
    return { version: VERSION, ledger: db, summary: summarize(db), analysis: analyze(db), freshness: r.freshness, refreshed: r.refreshed }
  }
  if (name === 'summary') {
    const r = await readRefresh(router, freshArg(args))
    return { summary: summarize(load()), freshness: r.freshness, refreshed: r.refreshed }
  }
  if (name === 'analysis') {
    const ids = Array.isArray(args.accounts) ? args.accounts.map((s) => String(s).trim()).filter(Boolean) : []
    const r = await readRefresh(router, freshArg(args))
    const db = load()
    return { accounts: ids, analysis: analyze(ids.length ? scopeLedger(db, ids) : db), freshness: r.freshness, refreshed: r.refreshed }
  }
  if (name === 'digest') {
    // digest 只触发后台刷新、不等待；digest 自带的 freshness 字段语义不变，这里只补 refreshed。
    const r = await readRefresh(router, false)
    const horizon = Math.min(30, Math.max(1, Number(args.days) || 7))
    let sources = []
    try { sources = router?.sync?.list?.().sources || [] } catch { /* sources.json may be absent */ }
    return { ...buildDigest(load(), { horizonDays: horizon, sources }), refreshed: r.refreshed }
  }
  throw Object.assign(new Error('未知工具: ' + name), { code: 'unknown-tool' })
}

// Minimal Streamable-HTTP MCP server (JSON responses; no server-initiated SSE).
// Read-only: exposes only the four tools above and no write method.
export function createLedgerMcpHandler({ router, version = VERSION } = {}) {
  const sessions = new Map() // sessionId -> lastSeen
  const touch = (id) => { if (id) sessions.set(id, Date.now()) }

  const json = (res, status, obj, headers = {}) => {
    const body = Buffer.from(JSON.stringify(obj))
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store', ...headers })
    res.end(body)
  }
  const rpcError = (res, id, code, message, headers) => json(res, 200, { jsonrpc: '2.0', id: id ?? null, error: { code, message } }, headers)

  const handleRpc = async (res, msg, sessionHeaders) => {
    const { id, method, params } = msg || {}
    const isNotification = id === undefined || id === null
    if (method === 'initialize') {
      const sid = 'sess_' + Math.random().toString(36).slice(2) + Date.now().toString(36)
      sessions.set(sid, Date.now())
      return json(res, 200, {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: (params && params.protocolVersion) || DEFAULT_PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'dsh-wealth', version },
        },
      }, { 'mcp-session-id': sid })
    }
    if (method === 'notifications/initialized' || (isNotification && method)) { res.writeHead(202); res.end(); return }
    if (method === 'ping') return json(res, 200, { jsonrpc: '2.0', id, result: {} }, sessionHeaders)
    if (method === 'tools/list') return json(res, 200, { jsonrpc: '2.0', id, result: { tools: TOOLS } }, sessionHeaders)
    if (method === 'tools/call') {
      const name = params && params.name
      const args = (params && params.arguments) || {}
      try {
        const data = await runTool(router, name, args)
        return json(res, 200, {
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false },
        }, sessionHeaders)
      } catch (error) {
        return json(res, 200, {
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: String(error?.message || error) }], isError: true },
        }, sessionHeaders)
      }
    }
    return rpcError(res, id, -32601, '未知方法: ' + method, sessionHeaders)
  }

  return async (req, res) => {
    if (req.method === 'GET' || req.method === 'DELETE') {
      // No server-initiated SSE stream; stateless JSON responses only.
      res.writeHead(405, { allow: 'POST' }); res.end(); return
    }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
    let text
    try { text = await readBody(req) } catch (error) { json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(error?.message || error) } }); return }
    let parsed
    try { parsed = JSON.parse(text) } catch { json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return }
    const sid = req.headers['mcp-session-id']
    touch(sid)
    const sessionHeaders = sid ? { 'mcp-session-id': sid } : {}
    if (Array.isArray(parsed)) return rpcError(res, null, -32600, '不支持批量请求', sessionHeaders)
    if (!parsed || typeof parsed !== 'object' || parsed.jsonrpc !== '2.0') return rpcError(res, null, -32600, 'Invalid Request', sessionHeaders)
    // await：handleRpc 已是异步（读前刷新要等拉取），必须在这里接住它的异常，
    // 否则 tools/call 的失败会变成未处理拒绝、响应悬挂。
    try { return await handleRpc(res, parsed, sessionHeaders) }
    catch (error) { return rpcError(res, parsed.id, -32603, String(error?.message || error), sessionHeaders) }
  }
}
