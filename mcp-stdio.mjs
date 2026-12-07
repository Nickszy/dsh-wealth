// stdio↔HTTP bridge for agents that only speak MCP over stdio.
//
// The single source of truth is the HTTP MCP at the service's /mcp (same bearer
// auth). This bridge speaks the stdio transport (newline-delimited JSON-RPC) to
// the calling agent and forwards each message to /mcp, so both transports hit the
// exact same read-only tool set and the same auth — no second tool implementation.
//
// 凭据两条路：--key=<agent key>（对外 MCP 专用接入密钥，受限范围 + 审计）；
// 不给 key 时沿用数据目录里的 service.token（owner 全量，行为与从前一致）。
import { createInterface } from 'node:readline'
import { readServiceToken, serviceBaseUrl } from './core-client.mjs'

export async function runStdioBridge({ port, key, input = process.stdin, output = process.stdout } = {}) {
  const token = String(key || '').trim() || readServiceToken()
  let sessionId = null
  const write = (obj) => output.write(JSON.stringify(obj) + '\n')
  const rl = createInterface({ input, crlfDelay: Infinity })
  for await (const line of rl) {
    const text = line.trim()
    if (!text) continue
    let msg
    try { msg = JSON.parse(text) } catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue }
    const hasId = msg && msg.id !== undefined && msg.id !== null
    const headers = { 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer ' + token }
    if (sessionId) headers['mcp-session-id'] = sessionId
    try {
      const response = await fetch(serviceBaseUrl(port) + '/mcp', { method: 'POST', headers, body: JSON.stringify(msg) })
      const sid = response.headers.get('mcp-session-id')
      if (sid) sessionId = sid
      const body = await response.text()
      if (response.status === 401) { if (hasId) write({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'MCP 鉴权失败：令牌缺失或错误' } }); continue }
      // Notifications (no id) return 202 with an empty body — nothing to relay.
      if (body && body.trim()) output.write(body.trim() + '\n')
    } catch (error) {
      if (hasId) write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: '无法连接 dsh-wealth 服务：' + String(error?.message || error) } })
    }
  }
}
