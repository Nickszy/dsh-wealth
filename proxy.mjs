// Plugin-side glue for proxying /portfolio/api/* to the standalone service.
//
// Why buffer + replay instead of a pipe: the plugin must still work when the
// service is down (fall back to in-process), and the harness route handler must
// attach its body listeners synchronously (the existing tests drive req events
// synchronously). So every request body is read into a buffer up front; then we
// either forward the buffer to the service or replay it into a synthetic request
// for the in-process router.
import { EventEmitter } from 'node:events'
import { readServiceToken, serviceBaseUrl } from './core-client.mjs'

const BODY_LIMIT = 8 * 1024 * 1024

export function bufferRequestBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => { if (settled) return; settled = true; reject(error) }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > limit) { fail(new Error('请求体过大')); req.destroy?.(); return }
      chunks.push(chunk)
    })
    req.on('end', () => { if (settled) return; settled = true; resolve(Buffer.concat(chunks)) })
    req.on('error', fail)
    req.on('aborted', () => fail(new Error('请求已中断')))
  })
}

// A fresh request object that replays `body` after the current tick, so the route
// handler can attach its listeners first. Mirrors just the surface core-routes uses.
export function syntheticReq(template, body) {
  const req = new EventEmitter()
  req.headers = template.headers || {}
  req.url = template.url
  req.method = template.method
  req.complete = true
  req.destroy = () => {}
  setImmediate(() => {
    if (body && body.length) req.emit('data', body)
    req.emit('end')
  })
  return req
}

// A response sink that captures what the route handler wrote, so a proxy failure
// can be discarded and the request re-run in-process.
export function captureRes() {
  return {
    status: 0,
    headers: {},
    body: Buffer.alloc(0),
    headersSent: false,
    writeHead(status, headers) { this.status = status; this.headers = headers || {}; this.headersSent = true },
    end(body) { this.body = body ? Buffer.from(body) : Buffer.alloc(0) },
    destroy() {},
  }
}

// Forward a buffered request to the service; resolves with { status, contentType, body }.
export async function proxyBuffered(req, body, { port, timeoutMs = 30_000 } = {}) {
  const token = readServiceToken()
  const headers = { accept: 'application/json' }
  if (token) headers.authorization = 'Bearer ' + token
  const init = { method: req.method, headers }
  if (body && body.length) { headers['content-type'] = req.headers['content-type'] || 'application/json'; init.body = body }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try { response = await fetch(serviceBaseUrl(port) + req.url, { ...init, signal: controller.signal }) }
  finally { clearTimeout(timer) }
  const buf = Buffer.from(await response.arrayBuffer())
  const contentType = response.headers.get('content-type') || 'application/json'
  return { status: response.status, contentType, body: buf }
}

export function writeUpstream(res, upstream) {
  res.writeHead(upstream.status, { 'content-type': upstream.contentType, 'content-length': String(upstream.body.length), 'cache-control': 'no-store' })
  res.end(upstream.body)
}

export function writeCaptured(res, captured) {
  res.writeHead(captured.status || 500, captured.headers || {})
  res.end(captured.body)
}

export function errorReply(res, status, error) {
  try {
    if (res.headersSent) { res.destroy(); return }
    const body = Buffer.from(JSON.stringify({ ok: false, error }))
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store' })
    res.end(body)
  } catch { try { res.destroy() } catch { /* ignore */ } }
}
