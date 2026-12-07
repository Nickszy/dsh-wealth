// Tests for the desktop shell's pure helpers (electron/lib.mjs).
//
// These cover the "服务未起则起、起了则附着、退出只清理自己起的" lifecycle and the
// token→session exchange without Electron, without a real port fight, and without
// touching ~/.dsh. All side effects (probe / spawn / http / clock) are injected; the
// token→session test drives a throwaway fake service over a real loopback socket.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const {
  DEFAULT_PORT,
  SESSION_COOKIE,
  baseUrlFor,
  isLoopbackUrl,
  portFromBaseUrl,
  readServiceToken,
  probeHealth,
  waitForHealth,
  ensureService,
  exchangeTokenForSession,
  extractSessionCookie,
  httpPostJson,
} = await import('./electron/lib.mjs')

// ---- URL / loopback guards -------------------------------------------------

test('isLoopbackUrl accepts only loopback http(s) and rejects everything else', () => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:5962'), true)
  assert.equal(isLoopbackUrl('http://localhost:5962'), true)
  assert.equal(isLoopbackUrl('http://[::1]:5962'), true)
  assert.equal(isLoopbackUrl('https://127.0.0.1'), true)
  // Security: never let the token ride to a remote host.
  assert.equal(isLoopbackUrl('http://example.com'), false)
  assert.equal(isLoopbackUrl('http://10.0.0.1:5962'), false)
  assert.equal(isLoopbackUrl('ftp://127.0.0.1'), false)
  assert.equal(isLoopbackUrl('not a url'), false)
})

test('baseUrlFor / portFromBaseUrl round-trip and default to 5962', () => {
  assert.equal(DEFAULT_PORT, 5962)
  assert.equal(baseUrlFor(5963), 'http://127.0.0.1:5963')
  assert.equal(portFromBaseUrl('http://127.0.0.1:5963'), 5963)
  assert.equal(portFromBaseUrl('http://127.0.0.1'), DEFAULT_PORT) // no explicit port
  assert.equal(portFromBaseUrl('garbage'), DEFAULT_PORT)
})

// ---- token file ------------------------------------------------------------

test('readServiceToken trims the file and returns empty string when missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-desktop-token-'))
  try {
    assert.equal(readServiceToken(dir), '')
    assert.equal(readServiceToken(''), '')
    writeFileSync(join(dir, 'service.token'), '  deadbeef\n', 'utf8')
    assert.equal(readServiceToken(dir), 'deadbeef')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- health probe + wait ---------------------------------------------------

test('waitForHealth resolves as soon as probe reports up', async () => {
  let calls = 0
  const result = await waitForHealth('http://127.0.0.1:5962', {
    probe: async () => { calls += 1; return { up: calls >= 2, version: '1.2.3' } },
    sleep: async () => {},
    now: () => 0,
    timeoutMs: 1000,
    intervalMs: 10,
  })
  assert.equal(result.up, true)
  assert.equal(result.version, '1.2.3')
  assert.equal(calls, 2)
})

test('waitForHealth gives up at the deadline when the service never comes up', async () => {
  let clock = 0
  const result = await waitForHealth('http://127.0.0.1:5962', {
    probe: async () => ({ up: false }),
    sleep: async () => {},
    now: () => { clock += 250; return clock },
    timeoutMs: 500,
    intervalMs: 100,
  })
  assert.equal(result.up, false)
})

// ---- service lifecycle: attach vs. start -----------------------------------

function fakeHandle() {
  const state = { stopped: 0 }
  return {
    started: true, pid: 4242,
    recentOutput: () => [],
    stop: async () => { state.stopped += 1; return { stopped: true } },
    _state: state,
  }
}

test('ensureService ATTACHES when the service is already up — never spawns, never kills it', async () => {
  let spawnCalls = 0
  const result = await ensureService('http://127.0.0.1:5962', {
    probe: async () => ({ up: true, version: '9.9.9' }),
    spawnService: () => { spawnCalls += 1; return fakeHandle() },
    wait: async () => ({ up: true }),
    logger: () => {},
  })
  assert.equal(result.mode, 'attached')
  assert.equal(result.version, '9.9.9')
  assert.equal(spawnCalls, 0, 'must not start a second service when one is running')
  // stopUpstream is a no-op for an attached service (we did not start it).
  assert.deepEqual(await result.stopUpstream(), { stopped: false })
})

test('ensureService STARTS a child when the service is down, then reports started', async () => {
  let spawned = null
  const handle = fakeHandle()
  const result = await ensureService('http://127.0.0.1:5962', {
    probe: async () => ({ up: false }),
    spawnService: (baseUrl) => { spawned = baseUrl; return handle },
    wait: async () => ({ up: true, version: '2.0.0' }),
    logger: () => {},
  })
  assert.equal(result.mode, 'started')
  assert.equal(result.version, '2.0.0')
  assert.equal(spawned, 'http://127.0.0.1:5962')
  // stopUpstream stops only our own child.
  assert.deepEqual(await result.stopUpstream(), { stopped: true })
  assert.equal(handle._state.stopped, 1)
})

test('ensureService cleans up the child and throws when it never becomes ready', async () => {
  const handle = fakeHandle()
  await assert.rejects(
    ensureService('http://127.0.0.1:5962', {
      probe: async () => ({ up: false }),
      spawnService: () => handle,
      wait: async () => ({ up: false }),
      logger: () => {},
    }),
    (error) => error.code === 'service-start-timeout',
  )
  assert.equal(handle._state.stopped, 1, 'a child that never got ready must be stopped')
})

// ---- token → session exchange against a fake service -----------------------

// A throwaway fake of the real service's login endpoint + health endpoint.
function startFakeService(expectedToken) {
  const seen = { paths: [], bodies: [] }
  const server = createServer((req, res) => {
    seen.paths.push(req.url)
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      seen.bodies.push(raw)
      if (req.method === 'POST' && req.url === '/app/session') {
        let body = {}
        try { body = JSON.parse(raw || '{}') } catch { /* ignore */ }
        if (body.token === expectedToken) {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': `${SESSION_COOKIE}=abc123def456; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600`,
          })
          res.end('{"ok":true}')
        } else {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end('{"ok":false,"error":{"code":"unauthorized"}}')
        }
        return
      }
      if (req.method === 'GET' && req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true,"version":"3.1.4"}')
        return
      }
      res.writeHead(404); res.end()
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`
      resolve({ server, base, seen })
    })
  })
}

test('exchangeTokenForSession swaps the token for an httpOnly session cookie (fake service)', async () => {
  const token = 'the-real-service-token-value'
  const { server, base, seen } = await startFakeService(token)
  try {
    const cookie = await exchangeTokenForSession(base, token)
    assert.equal(cookie.name, SESSION_COOKIE)
    assert.equal(cookie.value, 'abc123def456')
    // Security: the token never appears in the request path — only the POST body.
    assert.deepEqual(seen.paths, ['/app/session'])
    assert.ok(!seen.paths.join(' ').includes(token), 'token must not be in the URL')
    assert.ok(seen.bodies[0].includes(token), 'token travels in the POST body')
  } finally {
    server.close()
  }
})

test('exchangeTokenForSession rejects a wrong token and a missing token', async () => {
  const { server, base } = await startFakeService('right-token')
  try {
    await assert.rejects(exchangeTokenForSession(base, 'wrong-token'), (e) => e.code === 'session-exchange-failed')
    await assert.rejects(exchangeTokenForSession(base, ''), (e) => e.code === 'token-missing')
  } finally {
    server.close()
  }
})

test('probeHealth recognizes the service health envelope and rejects a foreign 404', async () => {
  const { server, base } = await startFakeService('x')
  try {
    const ok = await probeHealth(base)
    assert.equal(ok.up, true)
    assert.equal(ok.version, '3.1.4')
    // A port holding something that is not our service must not read as "up".
    const foreign = await probeHealth(base + '/nope') // 404 from the fake
    assert.equal(foreign.up, false)
  } finally {
    server.close()
  }
})

test('httpPostJson refuses a non-loopback URL', async () => {
  await assert.rejects(httpPostJson('http://example.com/app/session', {}), (e) => e.code === 'non-loopback')
})

test('extractSessionCookie parses string and array Set-Cookie values', () => {
  assert.deepEqual(
    extractSessionCookie('other=1; Path=/\nwealth_session=xyz; HttpOnly; Path=/'.split('\n')[1]),
    { name: SESSION_COOKIE, value: 'xyz' },
  )
  assert.deepEqual(
    extractSessionCookie(['a=1; Path=/', 'wealth_session=arr99; HttpOnly']),
    { name: SESSION_COOKIE, value: 'arr99' },
  )
  assert.equal(extractSessionCookie('nothing-here=1'), null)
  assert.equal(extractSessionCookie(undefined), null)
})
