// Pure, Electron-free helpers for the desktop shell.
//
// Everything the desktop App needs to do *around* the window — probe the local
// service, attach to an already-running one or auto-start our own, exchange the
// service token for an httpOnly session cookie, and clean up on quit — lives here
// as plain functions with injected side effects (probe / spawn / http / clock).
// That keeps the "服务未起则起、起了则附着、退出只清理自己起的" lifecycle fully
// unit-testable without Electron, without a real port, and without touching ~/.dsh.
//
// No React, no client.js is re-implemented here: the window simply loads the same
// /app the standalone service already serves. This file only handles the plumbing.

import { readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { request as httpRequest } from 'node:http'
import { spawn as nodeSpawn } from 'node:child_process'

// The loopback service the desktop App talks to. Fixed by the core service
// (core-client.mjs DEFAULT_PORT = 5962). Overridable for tests via the base URL.
export const DEFAULT_PORT = 5962
export const DEFAULT_BASE_URL = `http://127.0.0.1:${DEFAULT_PORT}`

// The session cookie the web-app mints (users.mjs SESSION_COOKIE). Mirrored here so
// this module stays independent of the service internals.
export const SESSION_COOKIE = 'wealth_session'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

// WHATWG URL keeps IPv6 brackets in hostname ("[::1]"); strip them for the check.
function hostnameOf(url) {
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
}

// Build the base URL for a port (loopback only).
export function baseUrlFor(port = DEFAULT_PORT) {
  return `http://127.0.0.1:${Number(port) || DEFAULT_PORT}`
}

// Only ever accept a loopback http(s) URL. The desktop App must never be pointed at
// a remote host: the token lives on this machine and rides on these requests.
export function isLoopbackUrl(raw) {
  try {
    const url = new URL(raw)
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(hostnameOf(url))
  } catch {
    return false
  }
}

// Port from a base URL, defaulting to 5962.
export function portFromBaseUrl(baseUrl) {
  try { return Number(new URL(baseUrl).port) || DEFAULT_PORT } catch { return DEFAULT_PORT }
}

// Read service.token from a data dir. Returns '' when missing/unreadable — never throws.
// The value is never logged by any caller; it only becomes an httpOnly cookie.
export function readServiceToken(dataDir) {
  if (!dataDir) return ''
  try { return readFileSync(join(dataDir, 'service.token'), 'utf8').trim() } catch { return '' }
}

// Probe GET /api/health once. Up only on a 200 whose JSON says {ok:true} — the same
// envelope the service's /api/health returns. Never throws; loopback only.
export async function probeHealth(baseUrl, { timeoutMs = 800, fetchImpl = globalThis.fetch } = {}) {
  if (!isLoopbackUrl(baseUrl) || typeof fetchImpl !== 'function') return { up: false, version: '' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(baseUrl + '/api/health', { signal: controller.signal })
    let body = null
    try { body = await res.json() } catch { /* empty / non-JSON */ }
    if (res.ok && body && body.ok === true) return { up: true, version: body.version || '' }
    return { up: false, version: '' }
  } catch {
    return { up: false, version: '' }
  } finally {
    clearTimeout(timer)
  }
}

// Poll health until up or the deadline passes. Clock/sleep/probe injectable for tests.
export async function waitForHealth(baseUrl, {
  timeoutMs = 20_000,
  intervalMs = 250,
  probe = (url) => probeHealth(url),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => Date.now(),
} = {}) {
  const deadline = now() + timeoutMs
  for (;;) {
    const result = await probe(baseUrl)
    if (result && result.up) return result
    const remaining = deadline - now()
    if (remaining <= 0) return { up: false, version: '' }
    await sleep(Math.min(intervalMs, remaining))
  }
}

// Spawn `node cli.mjs serve --port=<port>` as a detached-from-us child process.
// On Electron, pass nodePath = process.execPath and extraEnv = {ELECTRON_RUN_AS_NODE:'1'}
// so the Electron binary behaves as plain Node for the child.
// Returns a handle whose stop() terminates only this child (and its tree on Windows).
export function spawnService(baseUrl, {
  cliPath,
  dataDir,
  nodePath = process.execPath,
  extraEnv = {},
  env = process.env,
  spawn = nodeSpawn,
  logger = () => {},
} = {}) {
  if (!cliPath) throw Object.assign(new Error('spawnService: cliPath is required'), { code: 'cli-path-missing' })
  const port = portFromBaseUrl(baseUrl)
  const args = [cliPath, 'serve', `--port=${port}`]
  const childEnv = { ...env, ...extraEnv }
  if (dataDir) childEnv.DSH_PORTFOLIO_DIR = dataDir

  const child = spawn(nodePath, args, {
    // Only set cwd when it is a real directory on disk. If the repo is packed inside
    // app.asar there is no such directory; spawn would fail with ENOENT on the cwd.
    cwd: existsSync(dirname(cliPath)) ? dirname(cliPath) : undefined,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  // Drain stdio so the child never blocks on a full pipe. Keep a small ring buffer
  // for diagnosis; forward nothing to the console (the service already avoids
  // printing the token, but we stay defensive here).
  const recent = []
  const collect = (chunk) => {
    const line = String(chunk).trimEnd()
    if (!line) return
    recent.push(line)
    if (recent.length > 50) recent.shift()
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  child.on('error', (error) => logger('service child error: ' + String(error?.message || error)))

  return {
    started: true,
    pid: child.pid,
    child,
    recentOutput: () => recent.slice(),
    stop: () => stopChild(child, logger),
  }
}

// Terminate a child process and wait for it to exit (best effort, never throws).
export function stopChild(child, logger = () => {}) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode) { resolve({ stopped: false }); return }
    let settled = false
    const done = (r) => { if (!settled) { settled = true; resolve(r) } }
    child.once('exit', () => done({ stopped: true }))
    try {
      if (process.platform === 'win32' && child.pid) {
        // SIGTERM is not reliably delivered on Windows; kill the whole tree.
        nodeSpawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true })
          .on('error', () => { try { child.kill() } catch { /* ignore */ } })
      } else {
        child.kill('SIGTERM')
      }
    } catch (error) {
      logger('stop child failed: ' + String(error?.message || error))
    }
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } ; done({ stopped: true }) }, 5_000)
    timer.unref?.()
  })
}

// Ensure a service is reachable at baseUrl, attaching if it is already up and
// starting one otherwise. Returns:
//   { mode: 'attached', version, stopUpstream: async () => ({stopped:false}) }
//   { mode: 'started',  version, stopUpstream: async () => ({stopped:true}) }
// Crucially, stopUpstream is a no-op in attach mode — we never kill a service the
// desktop App did not start (e.g. one the user launched via mnt-wealth-serve.bat).
// All side effects are injected so the whole lifecycle is unit-testable.
export async function ensureService(baseUrl, opts = {}) {
  const {
    probe = (url) => probeHealth(url),
    spawnService: doSpawn = spawnService,
    wait = (url) => waitForHealth(url, { probe }),
    logger = () => {},
  } = opts

  const first = await probe(baseUrl)
  if (first && first.up) {
    return { mode: 'attached', version: first.version || '', stopUpstream: async () => ({ stopped: false }) }
  }

  const handle = doSpawn(baseUrl, opts)
  logger('service not reachable; started a child process to serve it')

  const after = await wait(baseUrl)
  if (!after || !after.up) {
    try { await handle.stop() } catch { /* best effort */ }
    throw Object.assign(new Error('本机服务未能在预期时间内就绪（端口可能被非本服务进程占用）'), { code: 'service-start-timeout' })
  }
  return { mode: 'started', version: after.version || '', stopUpstream: () => handle.stop(), handle }
}

// Minimal JSON POST over loopback (used for the token→session exchange). Returns
// { status, ok, setCookie, body }. Rejects only on transport errors.
export function httpPostJson(url, body, { timeoutMs = 5_000 } = {}) {
  return new Promise((resolve, reject) => {
    let target
    try { target = new URL(url) } catch (error) { reject(error); return }
    if (!isLoopbackUrl(url)) { reject(Object.assign(new Error('refused non-loopback url'), { code: 'non-loopback' })); return }
    const payload = Buffer.from(JSON.stringify(body))
    const req = httpRequest({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': payload.length },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        ok: res.statusCode >= 200 && res.statusCode < 300,
        setCookie: res.headers['set-cookie'],
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { code: 'timeout' })))
    req.write(payload)
    req.end()
  })
}

// Pull the session cookie {name, value} out of a Set-Cookie header (string or array).
export function extractSessionCookie(setCookie) {
  const list = Array.isArray(setCookie) ? setCookie : (setCookie ? [setCookie] : [])
  for (const cookie of list) {
    const match = new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([^;]+)').exec(cookie)
    if (match && match[1]) return { name: SESSION_COOKIE, value: decodeURIComponent(match[1]) }
  }
  return null
}

// Exchange the service token for an httpOnly session cookie: POST /app/session
// with {token}. Returns {name, value}. httpPost injectable for tests against a fake
// service. The token is only ever in the POST body — never a URL, never a log line.
export async function exchangeTokenForSession(baseUrl, token, { httpPost = httpPostJson } = {}) {
  if (!token) throw Object.assign(new Error('未找到 service.token，先把本机服务启动起来'), { code: 'token-missing' })
  const res = await httpPost(baseUrl + '/app/session', { token })
  if (!res || res.status !== 200 || !res.ok) {
    throw Object.assign(new Error('令牌换会话失败（HTTP ' + (res && res.status) + '）'), { code: 'session-exchange-failed' })
  }
  const cookie = extractSessionCookie(res.setCookie)
  if (!cookie) throw Object.assign(new Error('服务未下发会话 Cookie'), { code: 'session-cookie-missing' })
  return cookie
}
