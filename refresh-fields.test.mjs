// 令牌续期的字段不变量。
//
// 澄清：保险库写入是**合并**语义（credentials.mjs 的 set 用 `{...旧, ...新}`），
// 所以 tokenFields 即便漏写 clientId，也不会把已存的 clientId 抹掉——「续期一次就
// 废」的失败模式在这份代码里并不成立（见下方对真实 store 的验证）。
//
// 但 tokenFields 仍是续期后唯一决定「写回哪些字段」的地方，必须满足两条：
//   1. 写回的字段必须能通过凭据白名单校验（否则 vault.set 会抛错，续期失败）；
//   2. 续期响应里若带了**轮换后的** clientId，必须持久化，而不是继续用旧的，
//      否则后续续期可能被授权服务器按旧 clientId 拒绝。
// 这组测试把这两条锁住，并顺带验证真实 store 的合并语义。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getConnector } from './connector-registry.mjs'
import { validateCredentials, createCredentialStore } from './credentials.mjs'

const MCP_CONNECTORS = ['futu', 'tiger', 'qieman', 'ths']
const tokenFieldsOf = (name) => getConnector(name)?.transports?.mcp?.auth?.tokenFields

test('a rotated clientId from the refresh response is persisted, not dropped', () => {
  // 授权服务器若在续期时报了新的 clientId，写回必须以新值为准（旧实现忽略它）。
  const rotated = { accessToken: 'new-access', refreshToken: 'new-refresh', clientId: 'rotated-client' }
  for (const name of MCP_CONNECTORS) {
    const tokenFields = tokenFieldsOf(name)
    if (!tokenFields) continue
    const fields = tokenFields(rotated, { clientId: 'old-client' })
    assert.equal(fields.clientId, 'rotated-client', name + ' must take the rotated clientId')
    assert.ok(fields.refreshToken, name + ' must keep the rotated refresh token')
  }
})

test('a refresh response without clientId keeps the previously stored one', () => {
  const partial = { accessToken: 'a2', refreshToken: 'r2' } // no clientId
  for (const name of MCP_CONNECTORS) {
    const tokenFields = tokenFieldsOf(name)
    if (!tokenFields) continue
    const fields = tokenFields(partial, { clientId: 'kept-from-before' })
    assert.equal(fields.clientId, 'kept-from-before', name + ' must fall back to the previous clientId')
  }
})

test('every tokenFields output stays inside the credential allowlist', () => {
  // vault.set 会先跑 validateCredentials：一旦 tokenFields 吐了白名单外的字段，
  // 写回会直接抛错，续期看似成功却落不了盘。
  const token = { accessToken: 'a', refreshToken: 'r', clientId: 'c' }
  for (const name of MCP_CONNECTORS) {
    const tokenFields = tokenFieldsOf(name)
    if (!tokenFields) continue
    assert.doesNotThrow(() => validateCredentials(name, tokenFields(token, {})), name + ' tokenFields must be within the allowlist')
  }
})

test('the credential store merges on write, so a partial write never erases clientId', () => {
  // 这条正是「续期一次就废」不成立的依据：写回只带 token + refreshToken，
  // 已存的 clientId 依然健在，下一次续期仍有它可用。
  const dir = mkdtempSync(join(tmpdir(), 'cred-merge-'))
  try {
    const store = createCredentialStore(dir)
    store.set('AUTH_1', 'futu', { mcpToken: 'a0', refreshToken: 'r0', clientId: 'c0' })
    store.set('AUTH_1', 'futu', { mcpToken: 'a1', refreshToken: 'r1' }) // 像旧 tokenFields 那样漏掉 clientId
    const persisted = store.get('AUTH_1')
    assert.equal(persisted.clientId, 'c0', 'merge must preserve the old clientId')
    assert.ok(persisted.refreshToken && persisted.clientId, 'still refreshable after a partial write')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
