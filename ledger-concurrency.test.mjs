// 真实的跨进程并发写测试：起多个子进程，各自拿锁做多轮「读-改-写」，插不同的账户。
// 断言：全部改动都在账本里（没有任何一方被静默覆盖）；且全程只靠文件锁串行化。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'wealth-concurrency-'))
process.env.DSH_PORTFOLIO_DIR = dir
const here = fileURLToPath(new URL('.', import.meta.url))
const lockUrl = pathToFileURL(join(here, 'ledger-lock.mjs')).href
const storeUrl = pathToFileURL(join(here, 'store.mjs')).href

// 子进程脚本：每轮 withLedgerLock 下 load → account.upsert → save。
const WORKER = `
import { withLedgerLock } from ${JSON.stringify(lockUrl)}
import { load, save, applyOp } from ${JSON.stringify(storeUrl)}
const [owner, count] = [process.argv[2], Number(process.argv[3])]
for (let i = 0; i < count; i++) {
  await withLedgerLock(async () => {
    const db = load()
    applyOp(db, 'account.upsert', { name: owner + '-' + i, currency: 'CNY' })
    await new Promise(r => setTimeout(r, 2))
    save(db)
  }, { owner, waitMs: 30000 })
}
process.exit(0)
`

const WORKER_FILE = join(dir, 'worker.mjs')

function runWorker(owner, count) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WORKER_FILE, owner, String(count)], { cwd: here, env: { ...process.env, DSH_PORTFOLIO_DIR: dir }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (c) => { stderr += c })
    child.on('error', reject)
    child.on('exit', (code) => code === 0 ? resolve() : reject(new Error('worker ' + owner + ' exited ' + code + ': ' + stderr)))
  })
}

test.after(() => { try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ } })

test('多个真实子进程并发写同一账本：所有改动都在，没有静默丢账', async () => {
  writeFileSync(WORKER_FILE, WORKER)
  const PER = 12
  await Promise.all([runWorker('甲', PER), runWorker('乙', PER), runWorker('丙', PER)])
  const { load } = await import('./store.mjs')
  const db = load()
  assert.equal(db.accounts.length, PER * 3, '期望 ' + PER * 3 + ' 个账户，实际 ' + db.accounts.length)
  for (const owner of ['甲', '乙', '丙']) {
    for (let i = 0; i < PER; i++) {
      assert.ok(db.accounts.some((a) => a.name === owner + '-' + i), '丢失了 ' + owner + '-' + i)
    }
  }
})

test('一个进程持锁时另一个进程明确报错（带 pid），而不是静默覆盖', async () => {
  const lockDir = mkdtempSync(join(tmpdir(), 'wealth-held-'))
  try {
    const holderFile = join(lockDir, 'holder.mjs')
    writeFileSync(holderFile, `
import { acquireLedgerLock } from ${JSON.stringify(lockUrl)}
await acquireLedgerLock({ owner: 'holder', waitMs: 100 })
console.log('HELD')
await new Promise(r => setTimeout(r, 5000))
`)
    const held = spawn(process.execPath, [holderFile], { cwd: here, env: { ...process.env, DSH_PORTFOLIO_DIR: lockDir }, stdio: ['ignore', 'pipe', 'pipe'] })
    await new Promise((resolve) => held.stdout.on('data', (c) => { if (String(c).includes('HELD')) resolve() }))
    try {
      const loserFile = join(lockDir, 'loser.mjs')
      writeFileSync(loserFile, `
import { withLedgerLock } from ${JSON.stringify(lockUrl)}
try { await withLedgerLock(async () => {}, { owner: 'loser', waitMs: 250 }); console.log('WROTE'); process.exit(0) }
catch (e) { console.log('ERR:' + e.code + ':' + /pid=\\d+/.test(e.message)); process.exit(3) }
`)
      const child = spawn(process.execPath, [loserFile], { cwd: here, env: { ...process.env, DSH_PORTFOLIO_DIR: lockDir }, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      child.stdout.on('data', (c) => { out += c })
      const code = await new Promise((resolve) => child.on('exit', resolve))
      assert.equal(code, 3, '另一进程必须失败退出而不是写入')
      assert.match(out, /ERR:ledger-lock:true/)
    } finally { held.kill('SIGKILL') }
  } finally { try { rmSync(lockDir, { recursive: true, force: true }) } catch { /* ignore */ } }
})
