// 多用户（事项 45）基础件测试：口令哈希、账号存储、凭据按用户目录隔离、合并开关。
// 全部用临时目录，不碰真实 ~/.dsh，不连任何券商。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { hashPassword, verifyPassword, createUserStore } from './users.mjs'
import { userDataDir, DEFAULT_OWNER_ID } from './tenancy.mjs'
import { createCredentialStore } from './credentials.mjs'
import { summarize } from './store.mjs'

test('口令用 scrypt 加盐哈希：同口令不同盐、落盘不含明文、校验常量时间且拒绝篡改', () => {
  const a = hashPassword('correct horse')
  const b = hashPassword('correct horse')
  assert.equal(a.algo, 'scrypt')
  assert.notEqual(a.salt, b.salt, '每次应用新盐')
  assert.notEqual(a.hash, b.hash, '相同口令因盐不同而哈希不同')
  assert.ok(!JSON.stringify(a).includes('correct horse'), '记录里不应出现明文')
  assert.equal(verifyPassword('correct horse', a), true)
  assert.equal(verifyPassword('wrong', a), false)
  assert.equal(verifyPassword('correct horse', { ...a, hash: a.hash.slice(0, -2) + 'zz' }), false, '被篡改的哈希视为不匹配')
  assert.equal(verifyPassword('x', null), false)
})

test('账号存储：默认用户幂等建立、用户名唯一（大小写不敏感）、口令校验、改口令', () => {
  const root = mkdtempSync(join(tmpdir(), 'wealth-users-'))
  try {
    const store = createUserStore(root)
    assert.equal(store.hasUsers(), false)
    const owner = store.ensureDefaultOwner()
    assert.equal(owner.id, DEFAULT_OWNER_ID)
    assert.equal(owner.isDefault, true)
    // 幂等：再调用不会重复建
    store.ensureDefaultOwner()
    assert.equal(store.list().length, 1)

    const alice = store.createUser({ username: 'Alice', password: 'pw-alice' })
    assert.equal(alice.username, 'Alice')
    assert.equal(alice.isDefault, false)
    assert.equal(store.list().length, 2)
    // 大小写不敏感唯一
    assert.throws(() => store.createUser({ username: 'alice', password: 'x' }), /已存在/)
    // 非法用户名
    assert.throws(() => store.createUser({ username: 'bad name!', password: 'x' }), /用户名/)
    assert.throws(() => store.createUser({ username: 'bob', password: '' }), /口令/)

    // 校验：对/错/不存在都返回期望结果（不存在与口令错都不回具体原因）
    assert.equal(store.verify('alice', 'pw-alice')?.id, alice.id)
    assert.equal(store.verify('Alice', 'nope'), null)
    assert.equal(store.verify('ghost', 'x'), null)

    // 改口令
    store.setPassword(alice.id, 'new-pw')
    assert.equal(store.verify('alice', 'pw-alice'), null)
    assert.equal(store.verify('alice', 'new-pw')?.id, alice.id)

    // users.json 权限受限（非 Windows），且不含明文口令
    if (process.platform !== 'win32') assert.equal(statSync(join(root, 'users.json')).mode & 0o777, 0o600)
    const raw = readFileSync(join(root, 'users.json'), 'utf8')
    assert.ok(!raw.includes('new-pw') && !raw.includes('pw-alice'), 'users.json 不应含明文口令')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('凭据按用户目录隔离：A 的 token 在 B 的保险箱里读不到', () => {
  const root = mkdtempSync(join(tmpdir(), 'wealth-cred-iso-'))
  try {
    const ownerDir = userDataDir(root, DEFAULT_OWNER_ID)
    const bobDir = userDataDir(root, 'usr_bob12345678')
    assert.equal(ownerDir, root, '默认用户目录就是根目录')
    assert.notEqual(ownerDir, bobDir)

    const a = createCredentialStore(ownerDir)
    a.set('SRC_A', 'longbridge', { appKey: 'A-key', appSecret: 'A-secret', accessToken: 'A-token' })
    assert.equal(a.configured('SRC_A', 'longbridge'), true)

    // B 用自己目录的保险箱：看不到 A 的任何凭据（文件、密钥都在各自目录）
    const b = createCredentialStore(bobDir)
    assert.deepEqual(b.get('SRC_A'), {})
    assert.equal(b.configured('SRC_A', 'longbridge'), false)
    // B 写自己的凭据后，文件里只有 B 的，绝无 A 的 token（物理隔离）
    b.set('SRC_B', 'longbridge', { appKey: 'B-key', appSecret: 'B-secret', accessToken: 'B-token' })
    const bFiles = readFileSync(join(bobDir, 'credentials.enc.json'), 'utf8')
    assert.ok(!bFiles.includes('A-token') && !bFiles.includes('A-secret'), 'B 的保险箱文件不应包含 A 的凭据')
    assert.equal(b.get('SRC_B').accessToken, 'B-token')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('合并开关：includeInAggregate=false 的账户仍出现但不计入总额/分类，打开后计入', () => {
  const mk = (id, include) => ({ id, name: id, type: 'broker', currency: 'CNY', includeInAggregate: include })
  const ins = (id) => ({ id, symbol: id, market: 'CN', currency: 'CNY', assetClass: 'stock' })
  const db = {
    version: 1, baseCurrency: 'CNY', fx: { CNY: 1 },
    accounts: [mk('a', true), mk('b', false)],
    instruments: [ins('i' + 'a'), ins('ib')],
    holdings: [
      { id: 'ha', accountId: 'a', instrumentId: 'ia', qty: 10, manualPrice: 100, avgCost: 80, currency: 'CNY' },
      { id: 'hb', accountId: 'b', instrumentId: 'ib', qty: 5, manualPrice: 100, avgCost: 90, currency: 'CNY' },
    ],
    trades: [], historyEvents: [], historyBatches: [], snapshots: [], updatedAt: null,
  }
  const s1 = summarize(db)
  assert.equal(s1.totalValueBase, 1000, '只并入 a 的持仓（b 未并入）')
  const accB = s1.accounts.find((x) => x.accountId === 'b')
  assert.ok(accB, '未并入的账户仍出现在 summary.accounts，供界面显示')
  assert.equal(accB.valueBase, 0)
  assert.equal(accB.includeInAggregate, false)

  // 打开合并开关后计入
  db.accounts[1].includeInAggregate = true
  const s2 = summarize(db)
  assert.equal(s2.totalValueBase, 1500)
  assert.equal(s2.accounts.find((x) => x.accountId === 'b').valueBase, 500)
})
