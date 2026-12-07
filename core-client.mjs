// Client helpers for talking to the standalone `dsh-wealth serve` process.
// Used by cli.mjs (write forwarding) and, from the next PR, by the plugin proxy.
// Loopback + bearer token only; the token is read from the data dir and never logged.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './store.mjs'

export const DEFAULT_PORT = 5962
const PROBE_TTL_MS = 2500

export function servicePort(explicit) {
  return Number(explicit || process.env.DSH_WEALTH_PORT || DEFAULT_PORT)
}

export function serviceBaseUrl(port) {
  return `http://127.0.0.1:${servicePort(port)}`
}

export function readServiceToken(dir = DATA_DIR) {
  try { return readFileSync(join(dir, 'service.token'), 'utf8').trim() } catch { return '' }
}

let probeCache = { at: 0, port: 0, up: false, version: '' }
// A 404/401 from the health path still means *something* is listening on the port,
// which matters when the plugin proxies to a foreign process that isn't our service.
let seen = null

// Is a service listening right now? A 200 from the loopback health endpoint means
// yes; connection refused / timeout / odd status means no. Cached briefly so a page
// full of requests doesn't probe on every call.
export async function probeService({ port, timeoutMs = 400, fresh = false } = {}) {
  const p = servicePort(port)
  if (!fresh && p === probeCache.port && Date.now() - probeCache.at < PROBE_TTL_MS) return probeCache
  let up = false
  let version = ''
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const response = await fetch(`${serviceBaseUrl(p)}/api/health`, { signal: controller.signal })
    clearTimeout(timer)
    let body = null
    try { body = await response.json() } catch { /* empty/non-JSON */ }
    // Only a 200 *with our health envelope* counts — a foreign process on the port
    // must not be mistaken for the service.
    if (response.ok && body && body.ok === true) { up = true; version = body.version || '' }
    seen = { port: p, at: Date.now(), listens: true }
  } catch { up = false; seen = { port: p, at: Date.now(), listens: false } }
  probeCache = { at: Date.now(), port: p, up, version }
  return probeCache
}

export function invalidateServiceProbe() { probeCache = { at: 0, port: 0, up: false, version: '' } }

// Did we recently see *anything* listening on the port (even a non-service answer)?
// Used to tell "service down → fall back in-process" apart from "port taken by a
// foreign process → don't silently spin up a second writer".
export function servicePortInUse(port) {
  const p = servicePort(port)
  return !!seen && seen.port === p && seen.listens && Date.now() - seen.at < PROBE_TTL_MS
}

// One authenticated JSON request to the service. Returns { ok, status, data }.
export async function serviceRequest(path, { method = 'GET', body, port, timeoutMs = 30_000 } = {}) {
  const token = readServiceToken()
  if (!token) throw Object.assign(new Error('未找到服务令牌（service.token 缺失），先把服务启动起来'), { code: 'service-token-missing' })
  const headers = { authorization: 'Bearer ' + token, accept: 'application/json' }
  const init = { method, headers }
  if (body !== undefined) { headers['content-type'] = 'application/json'; init.body = JSON.stringify(body) }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try { response = await fetch(serviceBaseUrl(port) + path, { ...init, signal: controller.signal }) }
  finally { clearTimeout(timer) }
  let data = null
  try { data = await response.json() } catch { /* empty/non-JSON */ }
  return { ok: response.ok && !!data?.ok, status: response.status, data }
}

// Forward one ledger operation to the service (the sole writer). Throws a clear
// error the CLI can print when the service refuses.
export async function forwardOp(op, payload = {}, { port } = {}) {
  const { ok, status, data } = await serviceRequest('/portfolio/api/op', { method: 'POST', body: { op, ...payload }, port })
  if (status === 401) throw Object.assign(new Error('服务拒绝了请求：令牌不匹配（service.token 可能已轮换），请重启服务或重新部署'), { code: 'service-unauthorized' })
  if (!ok) {
    const error = data?.error || { code: 'service-error', message: '服务返回 HTTP ' + status }
    throw Object.assign(new Error(error.message || '服务写入失败'), { code: error.code || 'service-error' })
  }
  return data
}

export async function forwardSyncAll({ port } = {}) {
  const { ok, status, data } = await serviceRequest('/portfolio/api/sources/sync-all', { method: 'POST', body: {}, port })
  if (status === 401) throw Object.assign(new Error('服务拒绝了请求：令牌不匹配'), { code: 'service-unauthorized' })
  if (!ok) throw Object.assign(new Error(data?.error?.message || '服务同步失败'), { code: data?.error?.code || 'service-error' })
  return data
}
