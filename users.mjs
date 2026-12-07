// 多用户（事项 45）——本地账号与会话。
//
// 账号：用户名 + 口令，口令用 scrypt 加盐哈希（绝不存明文、不进日志）。
// 账户文件 rootDir/users.json（0600）。默认用户（历史数据所有者）用固定 id 'owner'，
// 平时靠 service.token（Bearer）进入，不强制设口令；其余用户用用户名 + 口令登录。
//
// 会话：服务内存里 sessionId → { userId, expiresAt }，经 httpOnly Cookie 下发。
// 会话本质上「属于某个用户」，服务据此把每个请求路由到该用户的数据目录。
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_OWNER_ID } from './tenancy.mjs'

const USERS_FILE = 'users.json'
const SCRYPT_KEYLEN = 64

// scrypt 加盐哈希。返回可直接落盘的记录（salt/hash 均为 hex）。
export function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = scryptSync(String(password), salt, SCRYPT_KEYLEN)
  return { algo: 'scrypt', salt: salt.toString('hex'), hash: hash.toString('hex') }
}

// 常量时间校验；salt/hash 缺失或长度不符一律判否，不抛异常。
export function verifyPassword(password, record) {
  if (!record || !record.salt || !record.hash) return false
  let stored
  try { stored = Buffer.from(record.hash, 'hex') } catch { return false }
  if (stored.length !== SCRYPT_KEYLEN) return false
  let candidate
  try { candidate = scryptSync(String(password), Buffer.from(record.salt, 'hex'), SCRYPT_KEYLEN) } catch { return false }
  return timingSafeEqual(stored, candidate)
}

const publicUser = (u) => ({ id: u.id, username: u.username, displayName: u.displayName || u.username, isDefault: !!u.isDefault, createdAt: u.createdAt || null })

export function createUserStore(rootDir) {
  const file = join(rootDir, USERS_FILE)
  const ensure = () => { mkdirSync(rootDir, { recursive: true, mode: 0o700 }); try { chmodSync(rootDir, 0o700) } catch { /* Windows: ACL inherited */ } }
  const read = () => {
    if (!existsSync(file)) return { version: 1, users: [] }
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const users = Array.isArray(data?.users) ? data.users : []
    return { version: 1, users }
  }
  const persist = (state) => {
    ensure()
    writeFileSync(file + '.tmp', JSON.stringify({ version: 1, users: state.users }, null, 2), { mode: 0o600 })
    renameSync(file + '.tmp', file)
    try { chmodSync(file, 0o600) } catch { /* Windows */ }
  }
  // 用户名唯一（大小写不敏感），只允许字母数字与 _ . -，长度 1..32。
  const normName = (s) => String(s || '').trim().toLowerCase()
  const validName = (s) => /^[a-zA-Z0-9_.-]{1,32}$/.test(String(s || '').trim())

  const api = {
    list() { return read().users.map(publicUser) },
    findByUsername(username) {
      const target = normName(username)
      return read().users.find((u) => normName(u.username) === target) || null
    },
    findById(id) { return read().users.find((u) => u.id === id) || null },
    hasUsers() { return read().users.length > 0 },
    // 迁移入口：首次启动若还没有任何用户，写入默认用户（历史数据归它所有，
    // 数据目录就是根目录本身，不做任何文件搬移）。幂等。
    ensureDefaultOwner() {
      const state = read()
      if (state.users.some((u) => u.id === DEFAULT_OWNER_ID)) return api.findById(DEFAULT_OWNER_ID)
      if (state.users.length > 0) {
        // 已有其他用户但没有默认用户：仍补一个默认用户，避免根目录数据无主。
      }
      const owner = { id: DEFAULT_OWNER_ID, username: 'owner', displayName: '本机账户', isDefault: true, password: null, createdAt: new Date().toISOString() }
      state.users.unshift(owner)
      persist(state)
      return owner
    },
    createUser({ username, password, displayName } = {}) {
      if (!validName(username)) throw new Error('用户名须为 1-32 位字母、数字或 _ . -')
      if (typeof password !== 'string' || password.length < 1) throw new Error('口令不能为空')
      const state = read()
      const target = normName(username)
      if (state.users.some((u) => normName(u.username) === target)) throw new Error('用户名已存在')
      const user = {
        id: 'usr_' + randomBytes(6).toString('hex'),
        username: String(username).trim(),
        displayName: String(displayName || username).trim(),
        isDefault: false,
        password: hashPassword(password),
        createdAt: new Date().toISOString(),
      }
      state.users.push(user)
      persist(state)
      return publicUser(user)
    },
    setPassword(userId, password) {
      if (typeof password !== 'string' || password.length < 1) throw new Error('口令不能为空')
      const state = read()
      const u = state.users.find((x) => x.id === userId)
      if (!u) throw new Error('用户不存在')
      u.password = hashPassword(password)
      persist(state)
      return publicUser(u)
    },
    // 用户名 + 口令校验：成功返回 public user，失败返回 null（不区分「无此用户」与「口令错」，避免枚举）。
    verify(username, password) {
      const u = api.findByUsername(username)
      if (!u || !verifyPassword(password, u.password)) return null
      return publicUser(u)
    },
  }
  return api
}

// ---------------------------------------------------------------------------
// 用户会话存储：sessionId → { userId, expiresAt }。
// ---------------------------------------------------------------------------
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const SESSION_COOKIE = 'wealth_session'

export function createUserSessionStore({ ttlMs = SESSION_TTL_MS, now = () => Date.now() } = {}) {
  const sessions = new Map() // id -> { userId, expiresAt }
  const purge = () => { const t = now(); for (const [k, v] of sessions) if (v.expiresAt <= t) sessions.delete(k) }
  return {
    issue(userId) {
      purge()
      const id = randomBytes(24).toString('hex')
      sessions.set(id, { userId, expiresAt: now() + ttlMs })
      return { id, maxAgeSec: Math.floor(ttlMs / 1000) }
    },
    userOf(id) {
      if (typeof id !== 'string' || id.length !== 48) return null
      purge()
      const rec = sessions.get(id)
      if (!rec || rec.expiresAt <= now()) return null
      return rec.userId
    },
    revoke(id) { sessions.delete(id) },
    size() { purge(); return sessions.size },
  }
}

export function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    const k = part.slice(0, i).trim()
    if (k) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()) } catch { out[k] = part.slice(i + 1).trim() } }
  }
  return out
}

// 从请求里读出会话 Cookie，返回其 userId（无有效会话返回 null）。
export function sessionUser(sessions, req) {
  const cookies = parseCookies(req.headers.cookie)
  return sessions.userOf(cookies[SESSION_COOKIE])
}
