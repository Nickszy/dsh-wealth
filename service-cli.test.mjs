// CLI 与服务协作的端到端测试：
//   - `dsh-wealth sync` 一轮退出码（0 全部成功 / 1 有来源失败）
//   - 服务在：写操作转发给服务（CLI 自己不写盘）
//   - 服务不在：写操作本进程拿锁直接写
//   - `dsh-wealth serve` 子进程：就绪行 / health / Ctrl+C 退出并释放锁
// 全部用临时目录账本与本地假快照，不连真实券商。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const CLI = join(here, 'cli.mjs')

function runCli(args, { dir, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: here, env: { ...process.env, DSH_PORTFOLIO_DIR: dir, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    child.stdout.on('data', (c) => { out += c })
    child.stderr.on('data', (c) => { err += c })
    child.on('error', (e) => resolve({ code: -1, out, err: String(e) }))
    child.on('exit', (code) => resolve({ code, out, err }))
  })
}

function tmp() { return mkdtempSync(join(tmpdir(), 'wealth-cli-')) }

const SNAPSHOT = {
  holdings: [
    { symbol: '600000', name: '假股票', market: 'CN', assetClass: 'stock', currency: 'CNY', qty: 10, avgCost: 5, manualPrice: 6 },
    { symbol: 'CASH:CNY', name: '现金', market: 'CASH', assetClass: 'cash', currency: 'CNY', qty: 100, avgCost: 1, manualPrice: 1 },
  ],
  complete: true, warnings: [], queriedAt: '2026-11-07T00:00:00Z', uploadedAt: null, quoteDate: null,
}

async function snapshotServer() {
  const server = createServer((req, res) => {
    const body = Buffer.from(JSON.stringify(SNAPSHOT))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${server.address().port}/snapshot`, close: () => new Promise((r) => server.close(r)) }
}

function writeSources(dir, sources) {
  writeFileSync(join(dir, 'sources.json'), JSON.stringify({ version: 3, authorizations: [], sources }, null, 2))
}

// 自动同步要求来源绑定一个独立的空账户；用 CLI 先建账户拿到 id。
async function seedAccount(dir, name) {
  const r = await runCli(['account.upsert', 'name=' + name, 'currency=CNY'], { dir, env: { DSH_WEALTH_PORT: '1' } })
  const ledger = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'ledger.json'), 'utf8'))
  const account = ledger.accounts.find((a) => a.name === name)
  assert.ok(account, '没建成账户：' + r.out + r.err)
  return account.id
}

test('sync 一轮退出码：无来源 → 0；成功来源 → 0 且写入持仓；失败来源 → 1', async () => {
  // 无来源
  const empty = tmp()
  let r = await runCli(['sync'], { dir: empty, env: { DSH_WEALTH_PORT: '1' } })
  assert.equal(r.code, 0, r.out + r.err)
  rmSync(empty, { recursive: true, force: true })

  // 成功来源（本地假快照）
  const srv = await snapshotServer()
  const good = tmp()
  try {
    const accountId = await seedAccount(good, '假账户')
    writeSources(good, [{ id: 'SRC_GOOD', name: '假快照', connector: 'custom', transport: 'http', url: srv.url, accountId, enabled: true, schedule: { kind: 'interval', minutes: 1 } }])
    r = await runCli(['sync'], { dir: good, env: { DSH_WEALTH_PORT: '1' } })
    assert.equal(r.code, 0, r.out + r.err)
    const ledger = JSON.parse((await import('node:fs')).readFileSync(join(good, 'ledger.json'), 'utf8'))
    assert.ok(ledger.holdings.length >= 1, '成功来源应写入持仓')
  } finally { await srv.close(); rmSync(good, { recursive: true, force: true }) }

  // 失败来源（连不上的地址）
  const bad = tmp()
  try {
    const accountId = await seedAccount(bad, '坏账户')
    writeSources(bad, [{ id: 'SRC_BAD', name: '坏快照', connector: 'custom', transport: 'http', url: 'http://127.0.0.1:1/snapshot', accountId, enabled: true, schedule: { kind: 'interval', minutes: 1 } }])
    r = await runCli(['sync'], { dir: bad, env: { DSH_WEALTH_PORT: '1' } })
    assert.equal(r.code, 1, '失败来源应退出码 1：' + r.out + r.err)
    assert.match(r.out, /"ok": false/)
  } finally { rmSync(bad, { recursive: true, force: true }) }
})

test('服务不在：CLI 写操作直接拿锁落盘', async () => {
  const dir = tmp()
  try {
    const r = await runCli(['account.upsert', 'name=离线账户', 'currency=CNY'], { dir, env: { DSH_WEALTH_PORT: '1' } })
    assert.equal(r.code, 0, r.out + r.err)
    const ledger = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'ledger.json'), 'utf8'))
    assert.ok(ledger.accounts.some((a) => a.name === '离线账户'))
    assert.ok(!existsSync(join(dir, 'ledger.write.lock')), '写完后应释放锁')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('服务在：CLI 写操作转发给服务（服务持有写锁，数据落盘）', async () => {
  const dir = tmp()
  process.env.DSH_PORTFOLIO_DIR = dir
  const { startService } = await import('./service.mjs')
  const service = await startService({ port: 0 })
  try {
    const r = await runCli(['account.upsert', 'name=转发账户', 'currency=CNY'], { dir, env: { DSH_WEALTH_PORT: String(service.port) } })
    assert.equal(r.code, 0, r.out + r.err)
    // 通过服务读到（而不是直接读文件，确认确实落到了服务那份账本）
    const state = await fetch(`http://127.0.0.1:${service.port}/portfolio/api/state`, { headers: { authorization: 'Bearer ' + service.token } }).then((x) => x.json())
    assert.ok(state.ledger.accounts.some((a) => a.name === '转发账户'))
    // 写锁始终归服务所有，CLI 从不自己持锁
    const meta = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'ledger.write.lock'), 'utf8'))
    assert.equal(meta.owner, 'service')
  } finally { await service.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('serve 子进程：就绪行 / health / 持有写锁；硬崩后残留锁能被下一次 CLI 写自动接管', async () => {
  const dir = tmp()
  const child = spawn(process.execPath, [CLI, 'serve', '--port=0'], { cwd: here, env: { ...process.env, DSH_PORTFOLIO_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
  try {
    const ready = await new Promise((resolve, reject) => {
      let buf = ''
      const timer = setTimeout(() => reject(new Error('serve 未在 5s 内就绪：' + buf)), 5000)
      child.stdout.on('data', (c) => { buf += c; const m = buf.match(/"port":\s*(\d+)/); if (m) { clearTimeout(timer); resolve(Number(m[1])) } })
    })
    const health = await fetch(`http://127.0.0.1:${ready}/api/health`).then((x) => x.json())
    assert.equal(health.ok, true)
    assert.ok(existsSync(join(dir, 'ledger.write.lock')), '服务运行时应持有写锁')
    const meta = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'ledger.write.lock'), 'utf8'))
    assert.equal(meta.owner, 'service')

    // 硬崩（模拟断电 / 强杀）：进程直接消失，锁文件残留但心跳不再更新。
    child.kill('SIGKILL')
    await new Promise((resolve) => child.on('exit', resolve))
    await new Promise((r) => setTimeout(r, 120))

    // 下一次 CLI 写应能在「持有进程已死」时抢占残留锁并成功落盘（不会永久卡死账本）。
    const r = await runCli(['account.upsert', 'name=崩溃恢复账户', 'currency=CNY'], { dir, env: { DSH_WEALTH_PORT: '1' } })
    assert.equal(r.code, 0, r.out + r.err)
    const ledger = JSON.parse((await import('node:fs')).readFileSync(join(dir, 'ledger.json'), 'utf8'))
    assert.ok(ledger.accounts.some((a) => a.name === '崩溃恢复账户'))
    assert.ok(!existsSync(join(dir, 'ledger.write.lock')), '写完后应释放锁')
  } finally { try { child.kill('SIGKILL') } catch { /* ignore */ } rmSync(dir, { recursive: true, force: true }) }
})
