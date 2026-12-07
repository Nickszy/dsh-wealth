// 插件变薄壳（第二块）的测试：
//   - 服务不在：插件走进程内旧路径，写请求拿跨进程锁后落本地账本。
//   - 服务在：插件的 /portfolio/api/* 被代理给服务（带令牌），写落到服务那份账本，
//     插件本地账本不被直接改写——即「服务在时插件不写」。
//   - 插件定时器：shouldRun 为假时让位（服务在就不跑自己的 timer、不并发 save）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const pluginDir = mkdtempSync(join(tmpdir(), 'wealth-plugin-'))
process.env.DSH_PORTFOLIO_DIR = pluginDir
const here = fileURLToPath(new URL('.', import.meta.url))
const CLI = join(here, 'cli.mjs')

const { apply } = await import('./index.js')
const { startAutoSync } = await import('./auto-sync.mjs')

let handler
const disposers = []
apply({
  effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  get: () => null,
  webServer: { register: (route) => { handler = route.handler; return () => {} } },
}, {
  syncOptions: {
    listAccounts: async () => ({ accounts: [{ id: 'test-book', name: '测试账本', currency: 'CNY' }], warnings: [] }),
    fetchSnapshot: async () => ({ holdings: [], complete: true, warnings: [], queriedAt: '2026-11-07T00:00:00Z', uploadedAt: null, quoteDate: null }),
  },
})

// 同步挂 data/end（与现有测试一致），让路由的监听器一定先挂上。
function drive({ method = 'GET', path, body, headers = { host: '127.0.0.1:58938' } }) {
  const req = new EventEmitter()
  req.headers = headers
  req.url = '/portfolio/api/' + path
  req.method = method
  req.socket = { remoteAddress: '127.0.0.1', localPort: 58938 }
  req.destroy = () => {}
  let status = 0, text = ''
  const res = { headersSent: false, writeHead(s) { status = s; this.headersSent = true }, end(s) { text += Buffer.isBuffer(s) ? s.toString() : (s || '') }, destroy() {} }
  const p = handler(req, res)
  if (method === 'POST') { if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))); req.emit('end') }
  return p.then(() => { let data = null; try { data = JSON.parse(text) } catch { /**/ } return { status, text, data } })
}

const pluginLedger = () => { try { return JSON.parse(readFileSync(join(pluginDir, 'ledger.json'), 'utf8')) } catch { return null } }

function startServiceProcess(dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'serve', '--port=0'], { cwd: here, env: { ...process.env, DSH_PORTFOLIO_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
    let buf = ''
    const timer = setTimeout(() => reject(new Error('serve 未就绪：' + buf)), 6000)
    child.stdout.on('data', (c) => { buf += c; const m = buf.match(/"port":\s*(\d+)/); if (m) { clearTimeout(timer); resolve({ child, port: Number(m[1]) }) } })
    child.on('error', reject)
  })
}

test.after(() => { for (const d of disposers) { try { d() } catch { /* ignore */ } } try { rmSync(pluginDir, { recursive: true, force: true }) } catch { /* ignore */ } })

test('服务不在：插件走进程内路径，写请求拿锁落本地账本', async () => {
  process.env.DSH_WEALTH_PORT = '1' // 一个必然没人监听的端口 → 服务视为不在
  const r = await drive({ method: 'POST', path: 'op', body: { op: 'account.upsert', name: '离线插件账户', currency: 'CNY' } })
  assert.equal(r.status, 200, r.text)
  const ledger = pluginLedger()
  assert.ok(ledger && ledger.accounts.some((a) => a.name === '离线插件账户'), '插件应本地写入')
  assert.ok(!existsSync(join(pluginDir, 'ledger.write.lock')), '写完应释放锁')
})

test('服务在：插件把写请求代理给服务，插件本地账本不被直接改写', async () => {
  const serviceDir = mkdtempSync(join(tmpdir(), 'wealth-plugin-svc-'))
  const { child, port } = await startServiceProcess(serviceDir)
  // 真实部署里插件与服务共用同一个数据目录（同一份 service.token）。这里两个目录
  // 分开是为了断言「写落在服务那份、插件本地没写」，所以把令牌对齐以模拟共享。
  writeFileSync(join(pluginDir, 'service.token'), readFileSync(join(serviceDir, 'service.token')))
  const prevPort = process.env.DSH_WEALTH_PORT
  process.env.DSH_WEALTH_PORT = String(port)
  try {
    const before = pluginLedger()
    const beforeCount = before ? before.accounts.length : 0

    const r = await drive({ method: 'POST', path: 'op', body: { op: 'account.upsert', name: '代理给服务的账户', currency: 'CNY' } })
    assert.equal(r.status, 200, r.text)

    // 服务的账本里有这条；插件本地账本没有新增（证明是服务写的，插件没直接写）
    const svcLedger = JSON.parse(readFileSync(join(serviceDir, 'ledger.json'), 'utf8'))
    assert.ok(svcLedger.accounts.some((a) => a.name === '代理给服务的账户'), '服务账本应含该账户')
    const after = pluginLedger()
    const afterCount = after ? after.accounts.length : 0
    assert.equal(afterCount, beforeCount, '插件本地账本不应被直接改写')
    assert.ok(!(after && after.accounts.some((a) => a.name === '代理给服务的账户')), '该账户不应出现在插件本地账本')

    // 读请求也代理给服务：state 返回的是服务那份
    const state = await drive({ path: 'state' })
    assert.equal(state.status, 200)
    assert.ok(state.data.ledger.accounts.some((a) => a.name === '代理给服务的账户'))
  } finally {
    child.kill('SIGKILL')
    if (prevPort === undefined) delete process.env.DSH_WEALTH_PORT; else process.env.DSH_WEALTH_PORT = prevPort
    rmSync(serviceDir, { recursive: true, force: true })
  }
})

test('共享数据目录（真实令牌路径）：插件代理不复制令牌也能写入，口令读的是 service DATA_DIR 的 service.token', async () => {
  // 部署里插件与服务共用同一个 DATA_DIR（默认 ~/.dsh/data/dsh-portfolio）。这里让服务
  // 直接跑在插件同一个目录上，且不复制任何令牌——用来锁死「readServiceToken 读的是服务
  // 真实数据目录」，避免像测试分目录那样靠复制令牌掩盖 401。
  const { child, port } = await startServiceProcess(pluginDir)
  const prevPort = process.env.DSH_WEALTH_PORT
  process.env.DSH_WEALTH_PORT = String(port)
  try {
    const r = await drive({ method: 'POST', path: 'op', body: { op: 'account.upsert', name: '共享目录账户', currency: 'CNY' } })
    assert.equal(r.status, 200, '代理应带对令牌成功写入（不是 401）：' + r.text)
    const ledger = pluginLedger()
    assert.ok(ledger.accounts.some((a) => a.name === '共享目录账户'), '写应落到服务那份（共享）账本')
    // 服务持有写锁 → 插件没有在本地另起写入方
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'ledger.write.lock'), 'utf8')).owner, 'service')
  } finally {
    child.kill('SIGKILL')
    if (prevPort === undefined) delete process.env.DSH_WEALTH_PORT; else process.env.DSH_WEALTH_PORT = prevPort
  }
})

test('服务端口被别的进程占用：明确拒绝写，不偷偷起第二个写入方', async () => {
  const { createServer } = await import('node:http')
  const foreign = createServer((_req, res) => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not the service') })
  await new Promise((r) => foreign.listen(0, '127.0.0.1', r))
  const port = foreign.address().port
  const prevPort = process.env.DSH_WEALTH_PORT
  process.env.DSH_WEALTH_PORT = String(port)
  try {
    const before = pluginLedger()
    const beforeCount = before ? before.accounts.length : 0
    const r = await drive({ method: 'POST', path: 'op', body: { op: 'account.upsert', name: '不该落地的账户', currency: 'CNY' } })
    assert.equal(r.status, 503, r.text)
    assert.equal(r.data.error.code, 'service-port-occupied')
    const after = pluginLedger()
    assert.equal(after ? after.accounts.length : 0, beforeCount, '占用端口时不得偷偷本地写')
  } finally {
    foreign.close()
    if (prevPort === undefined) delete process.env.DSH_WEALTH_PORT; else process.env.DSH_WEALTH_PORT = prevPort
  }
})

test('插件定时器：shouldRun 为假时让位，一轮都不跑（不并发 save）', async () => {
  let ticked = 0
  let yielded = 0
  const fakeSync = { list: () => [], tick: async () => { ticked += 1 }, dispose() {} }
  const fakeHistory = { syncAccount: async () => {} }
  const timer = startAutoSync({
    sync: fakeSync, history: fakeHistory, intervalMs: 15,
    shouldRun: async () => false,
    onYield: () => { yielded += 1 },
  })
  await new Promise((r) => setTimeout(r, 90))
  timer.stop()
  assert.equal(ticked, 0, '服务在时不应跑自己的同步轮次')
  assert.ok(yielded >= 1, '应调用 onYield 让位')
  assert.equal(timer.stopped, true, '让位后 timer 应停止')
})
