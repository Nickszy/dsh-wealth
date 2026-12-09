import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createSyncService } from './sync.mjs'
import { needsReauth, reauthReasons } from './freshness.mjs'
import { isAuthFailure } from './auth-errors.mjs'

// 券商 MCP（老虎等）授权过期后的体验修复：全局「重新授权」横幅 + 原地换凭据不重导。
// 后端为主：授权过期标记、同 authId 重新授权不改 id/绑定/账本、新登录不含已绑定子账户必须报错。

const NOW = Date.parse('2026-12-07T00:00:00Z')

// 真实的 futu mcp 授权：凭据里带 mcpToken，绑定的来源指向本地账户 ACC1，账本里已有 1 个账户与 1 条持仓。
function fixture({ listAccounts, snapshot, authorizations: seedAuths = [], sources: seedSources = [] } = {}) {
  let ledger = {
    version: 1, baseCurrency: 'CNY', fx: { CNY: 1 },
    accounts: [{ id: 'ACC1', name: '富途主账户', currency: 'CNY' }],
    instruments: [{ id: 'IN1', symbol: '000001', name: '平安银行', market: 'CN', assetClass: 'stock', currency: 'CNY' }],
    holdings: [{ id: 'H1', accountId: 'ACC1', instrumentId: 'IN1', qty: 100, avgCost: 10, currency: 'CNY', manualPrice: 11, syncSourceId: 'SRC_1' }],
    trades: [], snapshots: [], updatedAt: null,
  }
  let sources = structuredClone(seedSources)
  let authorizations = structuredClone(seedAuths)
  const secrets = {}
  const vault = {
    get: (id) => structuredClone(secrets[id] || {}),
    set: (id, _kind, value) => { secrets[id] = { ...(secrets[id] || {}), ...value } },
    remove: (id) => { delete secrets[id] },
    configured: (id) => Object.keys(secrets[id] || {}).length > 0,
  }
  const config = {
    read: () => structuredClone(sources),
    write: (rows) => { sources = structuredClone(rows) },
    readAuths: () => structuredClone(authorizations),
    writeAuths: (rows) => { authorizations = structuredClone(rows) },
  }
  const service = createSyncService({ get: () => null }, {
    credentials: vault, config, now: () => NOW,
    load: () => structuredClone(ledger), save: (db) => { ledger = structuredClone(db) },
    listAccounts: listAccounts || (async () => ({ accounts: [{ id: 'A1', name: '富途证券 · 主账户' }], warnings: [] })),
    fetchSnapshot: snapshot || (async () => ({
      holdings: [{ symbol: '000001', name: '平安银行', market: 'CN', assetClass: 'stock', currency: 'CNY', qty: 200, avgCost: 10, manualPrice: 11 }],
      complete: true, warnings: [], queriedAt: '2026-12-06T00:00:00Z', uploadedAt: null, quoteDate: null,
    })),
    catalogFetch: async () => { throw new Error('catalog offline') },
  })
  return { service, config, vault, secrets, sources: () => structuredClone(sources), authorizations: () => structuredClone(authorizations), db: () => structuredClone(ledger) }
}

// 一条过期授权（lastError）+ 其绑定来源（needsReauth）的通用种子。
function seededExpired() {
  const auth = {
    id: 'AUTH_X', connector: 'futu', transport: 'mcp', label: '富途 · 主账户', config: {},
    accounts: [{ id: 'A1', name: '富途证券 · 主账户' }], authorizedAt: '2026-11-01T00:00:00Z',
    lastError: '富途 MCP 授权已失效，请重新授权',
  }
  const source = {
    id: 'SRC_1', name: '主账户', connector: 'futu', transport: 'mcp', authId: 'AUTH_X',
    brokerAccountId: 'A1', accountId: 'ACC1', schedule: { kind: 'daily', time: '21:00' }, enabled: true,
    lastSuccessAt: '2026-12-01T00:00:00Z', needsReauth: true,
  }
  return { auth, source }
}

// ---- 6a：过期后 sources/authorizations 暴露「需重新授权」标记 ----

test('6a: an expired authorization is flagged for re-authorization in sources and authorizations', () => {
  const { auth, source } = seededExpired()
  const f = fixture({ authorizations: [auth], sources: [source] })
  f.vault.set('AUTH_X', 'futu', { mcpToken: 'stale' })
  const listed = f.service.list()
  const a = listed.authorizations[0]
  assert.equal(a.requiresReauth, true, '授权记录带 requiresReauth 标记')
  assert.ok(a.reauthReasons.includes('auth-error'), 'lastError 计为授权异常')
  assert.ok(a.reauthReasons.includes('source-needs-reauth'), '绑定来源 needsReauth 也计入')
  assert.equal(typeof a.reauthDays, 'number', '停放天数用 lastSuccessAt 算出')
  // 来源侧：needsReauth → freshness 口径为 reauth（供来源卡/横幅复用）。
  assert.equal(listed.sources[0].freshness.reasonCode, 'reauth')
  assert.equal(listed.sources[0].needsReauth, true)
})

test('6a: pending re-auth (credentialsConfigured=false) and source needsReauth each trigger the flag via the pure helper', () => {
  // 三种信号各自独立触发（与 list() 的 status 口径一致）。
  assert.deepEqual(reauthReasons({ id: 'A', lastError: 'x' }, []), ['auth-error'])
  assert.deepEqual(reauthReasons({ id: 'A', credentialsConfigured: false }, []), ['credentials-missing'])
  assert.deepEqual(reauthReasons({ id: 'A', credentialsConfigured: true }, [{ authId: 'A', needsReauth: true }]), ['source-needs-reauth'])
  // 干净授权不触发。
  assert.equal(needsReauth({ id: 'A', credentialsConfigured: true }, [{ authId: 'A' }], { now: NOW }).needs, false)
  // 停放天数取绑定来源里最久没成功的一条。
  const r = needsReauth({ id: 'A', lastError: 'x' }, [
    { authId: 'A', lastSuccessAt: '2026-12-05T00:00:00Z', schedule: { kind: 'daily', time: '21:00' } },
    { authId: 'A', lastSuccessAt: '2026-11-25T00:00:00Z', schedule: { kind: 'daily', time: '21:00' } },
  ], { now: NOW })
  assert.equal(r.needs, true)
  assert.ok(r.days >= 7, '取最久未成功的那条来源的天数')
})

// ---- 6b + 6e：同 authId 重新授权只换凭据，不重导；成功后恢复 ----

test('6b/6e: re-authorizing with the same authId keeps id, keeps bound source, clears needsReauth, and reuses the ledger (no re-import)', async () => {
  const { auth, source } = seededExpired()
  const f = fixture({ authorizations: [auth], sources: [source] })
  f.vault.set('AUTH_X', 'futu', { mcpToken: 'stale' })
  // 浏览器授权把新凭据写进本授权 scoped 暂存槽；重新授权会消费它并覆盖旧 token。
  f.vault.set('pending-futu-mcp:AUTH_X', 'futu', { mcpToken: 'fresh', refreshToken: 'refresh-1', clientId: 'client-1' })
  const beforeAccounts = f.db().accounts.length
  const beforeHoldings = f.db().holdings.length
  const beforeSourceAuthId = f.sources()[0].authId

  const out = await f.service.createAuthorization({ authId: 'AUTH_X', connector: 'futu', transport: 'mcp' })

  // 同 id、同绑定：不新增授权、不改来源指向。
  assert.equal(out.auth.id, 'AUTH_X', 'auth.id 不变')
  assert.equal(f.sources().length, 1, '不新增来源')
  assert.equal(f.sources()[0].authId, beforeSourceAuthId, '已导入来源的 authId 不变')
  assert.equal(f.sources()[0].accountId, 'ACC1', '来源仍绑定原账户')
  // needsReauth 被清、lastError 清空、凭据换新。
  assert.equal(f.sources()[0].needsReauth, undefined, 'needsReauth 被清除')
  assert.equal(f.authorizations()[0].lastError, null, 'lastError 清空')
  assert.equal(f.vault.get('AUTH_X').mcpToken, 'fresh', '凭据换新')
  // 账本原样：账户与持仓数量不变（没有重新导入）。
  assert.equal(f.db().accounts.length, beforeAccounts, '账本账户数不变')
  assert.equal(f.db().holdings.length, beforeHoldings, '账本持仓数不变')
  // 横幅消失：不再需要重新授权。
  assert.equal(f.service.list().authorizations[0].requiresReauth, false)

  // 下次同步（手动/tick）数据恢复：来源回到 ok，needsReauth 仍为假。
  const synced = await f.service.sync('SRC_1')
  assert.equal(synced.source.lastStatus, 'ok')
  assert.equal(synced.source.lastError, null)
  assert.notEqual(synced.source.needsReauth, true)
  assert.equal(f.service.list().sources[0].freshness.reasonCode !== 'reauth', true, '同步恢复后不再是 reauth 口径')
})

// ---- 6c：新登录不含已绑定子账户必须明确报错，不静默改绑 ----

test('6c: a fresh login that lacks the bound sub-account fails loudly and does not silently rebind', async () => {
  const { auth, source } = seededExpired()
  // 新登录只看到 A9，不含已绑定的 A1。
  const f = fixture({
    authorizations: [auth], sources: [source],
    listAccounts: async () => ({ accounts: [{ id: 'A9', name: '富途证券 · 其他账户' }], warnings: [] }),
  })
  f.vault.set('AUTH_X', 'futu', { mcpToken: 'stale' })
  f.vault.set('pending-futu-mcp:AUTH_X', 'futu', { mcpToken: 'fresh', refreshToken: 'r', clientId: 'c' })

  await assert.rejects(
    f.service.createAuthorization({ authId: 'AUTH_X', connector: 'futu', transport: 'mcp' }),
    /不包含已绑定的账户/,
  )
  // 失败后不静默改绑：来源仍指向原授权与账户，旧凭据未被覆盖。
  assert.equal(f.sources()[0].authId, 'AUTH_X')
  assert.equal(f.sources()[0].accountId, 'ACC1')
  assert.equal(f.vault.get('AUTH_X').mcpToken, 'stale', '报错时不写入未经核验的新凭据')
})

// ---- 授权 lastError 的写入与清理口径 ----
// 它同时是全局「授权已过期」横幅的触发信号（reauthReasons → auth-error），所以
// 「只有认证类失败才写」「成功同步就清」两条都必须成立，否则一次网络抖动就能把横幅永久钉住。

// 干净的授权 + 绑定来源：没有 lastError、没有 needsReauth。
function cleanAuth() {
  return {
    id: 'AUTH_X', connector: 'futu', transport: 'mcp', label: '富途 · 主账户', config: {},
    accounts: [{ id: 'A1', name: '富途证券 · 主账户' }], authorizedAt: '2026-11-01T00:00:00Z', lastError: null,
  }
}
function cleanSource() {
  return {
    id: 'SRC_1', name: '主账户', connector: 'futu', transport: 'mcp', authId: 'AUTH_X',
    brokerAccountId: 'A1', accountId: 'ACC1', schedule: { kind: 'daily', time: '21:00' }, enabled: true,
    lastSuccessAt: '2026-12-06T00:00:00Z',
  }
}

test('非认证类读取失败不写授权 lastError，因此不会拉起「授权已过期」横幅', async () => {
  for (const message of ['IB Flex 请求失败；请检查到官方 Flex 服务的网络访问', 'fetch failed', 'MCP 返回 HTTP 429']) {
    const f = fixture({ authorizations: [cleanAuth()], sources: [cleanSource()], listAccounts: async () => { throw new Error(message) } })
    f.vault.set('AUTH_X', 'futu', { mcpToken: 'secret-token-value' })
    // 报错原文照样抛给调用方：当次操作界面看得到原因，只是不进授权记录。
    const error = await f.service.listAuthAccounts('AUTH_X').then(() => null, (e) => e)
    assert.equal(error?.message, message, '读取失败的原文仍抛给调用方：' + message)
    assert.equal(f.authorizations()[0].lastError, null, '非认证失败不写授权 lastError：' + message)
    const auth = f.service.list().authorizations[0]
    assert.equal(auth.requiresReauth, false, '非认证失败不触发重新授权横幅：' + message)
    assert.deepEqual(auth.reauthReasons, [], '没有任何 reauth 理由：' + message)
  }
})

test('认证类读取失败写授权 lastError，并让该授权进入 requiresReauth', async () => {
  for (const message of ['MCP 返回 HTTP 401', 'MCP 认证失败：凭据无效或已过期', '富途 MCP 授权已失效，请重新授权']) {
    const f = fixture({ authorizations: [cleanAuth()], sources: [cleanSource()], listAccounts: async () => { throw new Error(message) } })
    f.vault.set('AUTH_X', 'futu', { mcpToken: 'secret-token-value' })
    await assert.rejects(f.service.listAuthAccounts('AUTH_X'))
    assert.equal(f.authorizations()[0].lastError, message, '认证失败写进授权 lastError：' + message)
    const auth = f.service.list().authorizations[0]
    assert.equal(auth.requiresReauth, true, '认证失败触发重新授权横幅：' + message)
    assert.ok(auth.reauthReasons.includes('auth-error'), '理由为 auth-error：' + message)
  }
})

test('同步的认证类失败仍然标记来源 needsReauth（停止自动轮询）', async () => {
  const f = fixture({
    authorizations: [cleanAuth()], sources: [cleanSource()],
    snapshot: async () => { throw new Error('富途 MCP 授权已失效或未授权，请重新进行浏览器授权') },
  })
  f.vault.set('AUTH_X', 'futu', { mcpToken: 'secret-token-value' })
  await assert.rejects(f.service.sync('SRC_1'))
  const listed = f.service.list()
  assert.equal(listed.sources[0].needsReauth, true, '来源打上 needsReauth')
  assert.equal(listed.sources[0].lastStatus, 'error')
  assert.equal(listed.authorizations[0].requiresReauth, true, '授权也随来源一起进入需重新授权')
})

test('失败后再成功同步：授权 lastError 被清空、requiresReauth 回到 false', async () => {
  // 前置：授权上挂着一次失败留下的 lastError（横幅正在显示），来源也标着 needsReauth。
  const { auth, source } = seededExpired()
  const f = fixture({ authorizations: [auth], sources: [source] })
  f.vault.set('AUTH_X', 'futu', { mcpToken: 'secret-token-value' })
  assert.equal(f.service.list().authorizations[0].requiresReauth, true, '前置：横幅在')

  const synced = await f.service.sync('SRC_1')
  assert.equal(synced.source.lastStatus, 'ok')
  assert.equal(synced.source.lastError, null)
  assert.equal(f.authorizations()[0].lastError, null, '成功同步清掉授权 lastError')
  const listed = f.service.list().authorizations[0]
  assert.equal(listed.requiresReauth, false, '横幅随之消失')
  assert.deepEqual(listed.reauthReasons, [], '不再有任何 reauth 理由')
  assert.equal(f.sources()[0].needsReauth, false, '来源同步成功后 needsReauth 归位')
})

// ---- 6d：前端横幅由可测字段驱动（组件存在 / 文案 / 回调） ----

function scan(src, i, onCode) {
  let mode = 'code', quote = ''
  for (; i < src.length; i++) {
    const c = src[i], next = src[i + 1]
    if (mode === 'line') { if (c === '\n') mode = 'code'; continue }
    if (mode === 'block') { if (c === '*' && next === '/') { mode = 'code'; i++ } continue }
    if (mode === 'string') { if (c === '\\') { i++; continue } if (c === quote) mode = 'code'; continue }
    if (c === '/' && next === '/') { mode = 'line'; i++; continue }
    if (c === '/' && next === '*') { mode = 'block'; i++; continue }
    if (c === '"' || c === "'" || c === '`') { mode = 'string'; quote = c; continue }
    const jump = onCode(c, i)
    if (jump != null) return jump
  }
  return -1
}
function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `missing function ${name}`)
  const parenAt = src.indexOf('(', start)
  let paren = 0
  const paramsEnd = scan(src, parenAt, (c, i) => { if (c === '(') paren++; else if (c === ')') { paren--; if (paren === 0) return i } return null })
  const bodyAt = src.indexOf('{', paramsEnd)
  let depth = 0
  const bodyEnd = scan(src, bodyAt, (c, i) => { if (c === '{') depth++; else if (c === '}') { depth--; if (depth === 0) return i } return null })
  assert.notEqual(bodyEnd, -1, `unclosed function ${name}`)
  return src.slice(start, bodyEnd + 1)
}
function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}
function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { node.forEach((c) => walk(c, visit)); return }
  visit(node)
  walk(node.children, visit)
}

function loadBannerComponents() {
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const h = (type, props, ...children) => ({ type, props: props || {}, children })
  const T = { btn: () => ({}) }
  const CONNECTOR_LABEL = { futu: '富途', tiger: '老虎证券', ths: '同花顺投资账本' }
  // 传入真实 needsReauth，覆盖「字段缺失时按同一口径现算」的回退分支。
  const freshnessCjs = { needsReauth }
  const body = `${extractFunction(src, 'authNeedsReauth')}
${extractFunction(src, 'reauthBanners')}
${extractFunction(src, 'ReauthBanner')}
return { authNeedsReauth, reauthBanners, ReauthBanner }`
  return new Function('h', 'T', 'CONNECTOR_LABEL', 'freshnessCjs', body)(h, T, CONNECTOR_LABEL, freshnessCjs)
}

test('6d: the banner is driven by requiresReauth fields, lists every expired broker, and its button calls back', () => {
  const { reauthBanners, ReauthBanner } = loadBannerComponents()
  const sources = [
    { id: 'S1', authId: 'AUTH_X', connector: 'futu' },
    { id: 'S2', authId: 'AUTH_Y', connector: 'tiger' },
    { id: 'S3', authId: 'AUTH_Z', connector: 'ths' },
  ]
  // 后端已算好 requiresReauth 字段（正常路径）；第三个是干净授权。
  const authorizations = [
    { id: 'AUTH_X', connector: 'futu', requiresReauth: true, reauthDays: 3 },
    { id: 'AUTH_Y', connector: 'tiger', requiresReauth: true, reauthDays: 0 },
    { id: 'AUTH_Z', connector: 'ths', requiresReauth: false, reauthDays: null },
  ]
  const items = reauthBanners(authorizations, sources)
  assert.equal(items.length, 2, '只列出需要重新授权的两条')
  assert.deepEqual(items.map((i) => i.connectorName), ['富途', '老虎证券'])
  assert.equal(items[0].days, 3)

  // 回退分支：字段缺失时用真实 needsReauth 现算（lastError → 需要）。
  const fallback = reauthBanners([{ id: 'AUTH_W', connector: 'futu', lastError: 'token 过期' }], [{ id: 'S9', authId: 'AUTH_W', connector: 'futu' }])
  assert.equal(fallback.length, 1, '后端字段缺失时仍按 lastError 现算出横幅')

  // 渲染组件：文案 + 逐条 + 按钮回调携带 authId。
  const fired = []
  const t = { red: '#c00', card: '#fff', sub: '#888', border: '#ddd' }
  const tree = ReauthBanner({ t, items, onReauth: (item) => fired.push(item.authId) })
  const text = textOf(tree)
  assert.ok(text.includes('券商授权已过期'), '整体标题文案存在')
  assert.ok(text.includes('富途 授权已过期，数据已停放 3 天'), '每条含券商名、停放天数与提示')
  assert.ok(text.includes('重新授权'), '横幅内含重新授权按钮')
  const buttons = []
  walk(tree, (node) => { if (node.type === 'button' && textOf(node).includes('重新授权')) buttons.push(node) })
  assert.equal(buttons.length, 2, '每个过期授权一个按钮')
  buttons[0].props.onClick()
  assert.deepEqual(fired, ['AUTH_X'], '按钮以该授权的 authId 触发原地重新授权')

  // 无过期授权时横幅不渲染。
  assert.equal(ReauthBanner({ t, items: [], onReauth: () => {} }), null, '无过期时不显示横幅')
})

test('停放时长文案：0 天说「今天起暂停自动同步」，null 说「已暂停自动同步」，N 天照旧', () => {
  const { ReauthBanner } = loadBannerComponents()
  const t = { red: '#c00', card: '#fff', sub: '#888', border: '#ddd' }
  const lineOf = (days) => {
    const tree = ReauthBanner({ t, items: [{ authId: 'AUTH_X', connector: 'futu', connectorName: '富途', days }], onReauth: () => {} })
    return textOf(tree)
  }
  // 0 天不再输出「数据已停放 0 天」这种自相矛盾的写法。
  assert.ok(lineOf(0).includes('富途 授权已过期，今天起暂停自动同步，请重新授权'), '0 天文案，实际：' + lineOf(0))
  assert.doesNotMatch(lineOf(0), /停放 0 天/, '不出现「停放 0 天」')
  // 天数未知（来源从未成功同步过）时仍是「已暂停自动同步」，不编造天数。
  assert.ok(lineOf(null).includes('富途 授权已过期，已暂停自动同步，请重新授权'), 'null 文案，实际：' + lineOf(null))
  // 其余天数保持原样。
  assert.ok(lineOf(3).includes('富途 授权已过期，数据已停放 3 天，请重新授权'), 'N 天文案，实际：' + lineOf(3))
})

// ---- 事项：认证失败就在「上次同步失败」行里给「重新授权」，不必回头找顶部横幅 ----

// 抽出 client.js 顶部的认证判定块（AUTH_FAILURE_PATTERNS + clientIsAuthFailure +
// authErrorsCjs + sourceErrorText）与它下游的两个纯函数。宿主 require 在测试里不存在，
// authErrorsCjs 会落回 clientIsAuthFailure——正是独立页面（web-app）走的那条兜底路径。
// client.js 顶部连续的一段：AUTH_FAILURE_PATTERNS + clientIsAuthFailure +
// authErrorsCjs + sourceErrorText。测试里没有宿主 require，authErrorsCjs 会落回
// clientIsAuthFailure——正是独立页面（web-app 的 require 只回 React）走的那条兜底路径。
function loadInlineReauthPrelude(src) {
  const start = src.indexOf('const AUTH_FAILURE_PATTERNS =')
  assert.notEqual(start, -1, 'client.js 缺少 AUTH_FAILURE_PATTERNS')
  const textLine = src.indexOf('const sourceErrorText =')
  assert.notEqual(textLine, -1, 'client.js 缺少 sourceErrorText')
  return src.slice(start, src.indexOf('\n', textLine))
}

function loadInlineReauthHelpers() {
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const body = `${loadInlineReauthPrelude(src)}
${extractFunction(src, 'isReauthError')}
${extractFunction(src, 'inlineReauthTarget')}
return { clientIsAuthFailure, isReauthError, inlineReauthTarget, sourceErrorText }`
  return new Function(body)()
}

function loadSyncFailureAlert() {
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  // 直接复用真实源码里的判定块，避免测试自造一份口径。
  const prelude = loadInlineReauthPrelude(src)
  const h = (type, props, ...children) => ({ type, props: props || {}, children })
  const T = { btn: () => ({ padding: 0 }) }
  const body = `${prelude}
${extractFunction(src, 'isReauthError')}
${extractFunction(src, 'inlineReauthTarget')}
${extractFunction(src, 'SyncFailureAlert')}
return { SyncFailureAlert }`
  return new Function('h', 'T', body)(h, T)
}

test('前端认证判定与后端 isAuthFailure 逐条同口径（真失效命中，空结果/限流/网络不命中）', () => {
  const { clientIsAuthFailure } = loadInlineReauthHelpers()
  // 直接拿后端那份真实的文案语料对拍，措辞口径漂移会立刻在这里炸出来。
  const MUST_BE_AUTH = [
    '富途 MCP 授权已失效或未授权，请重新进行浏览器授权',
    '富途 MCP 拒绝访问：权限范围不足（需 trade:read 与 quote:read），请在富途开放平台重新授权',
    '长桥 MCP 授权已失效，请重新生成授权码兑换 Token：token expired',
    '老虎 MCP 未授权，请先完成浏览器授权',
    '401 unauthorized', 'MCP 返回 HTTP 403', 'invalid token',
    'MCP 认证失败：凭据无效或已过期',
    '同花顺登录已失效，请重新登录或更新 Cookie',
    '长桥授权码兑换返回 HTTP 400（授权码可能已过期，请重新生成）',
  ]
  for (const message of MUST_BE_AUTH) {
    assert.equal(clientIsAuthFailure(message), true, '应判为认证失败：' + message)
    assert.equal(clientIsAuthFailure(message), isAuthFailure(message), '与后端口径一致：' + message)
  }
  const MUST_NOT_BE_AUTH = [
    '老虎 MCP 没有返回任何持仓或现金；请确认授权账户内有资产',
    '富途 MCP 没有返回任何持仓或现金；请确认账户内有资产或已授权 trade:read 权限',
    'MCP 返回 HTTP 429', '富途 MCP 请求超时', 'network down', 'fetch failed',
    '', '   ', '同步失败，请检查连接、授权及快照格式',
  ]
  for (const message of MUST_NOT_BE_AUTH) {
    assert.equal(clientIsAuthFailure(message), false, '不应判为认证失败：' + message)
    assert.equal(clientIsAuthFailure(message), isAuthFailure(message), '与后端口径一致：' + message)
  }
  // 非字符串输入安全返回 false（不抛）。
  for (const value of [null, undefined, 0, false, {}, []]) assert.equal(clientIsAuthFailure(value), false, String(value))
})

test('inlineReauthTarget 只对认证类失败给出该来源绑定授权的 authId', () => {
  const { inlineReauthTarget } = loadInlineReauthHelpers()
  const authorizations = [
    { id: 'AUTH_THS', connector: 'ths', label: '同花顺投资账本' },
    { id: 'AUTH_FUTU', connector: 'futu', label: '富途 · 尾号 8821' },
  ]
  // 同花顺登录失效（反馈里的原文）：给出绑定授权，按钮据此原地换凭据。
  assert.deepEqual(
    inlineReauthTarget({ id: 'SRC_1', authId: 'AUTH_THS', connector: 'ths', lastStatus: 'error', lastError: '同花顺登录已失效，请重新登录或更新 Cookie' }, authorizations),
    { authId: 'AUTH_THS', connector: 'ths', label: '同花顺投资账本' },
  )
  // legacy 来源（没有 authId）：回退到来源自身 id，与后端 (authId || id) 的口径一致。
  assert.deepEqual(
    inlineReauthTarget({ id: 'SRC_LEGACY', connector: 'futu', lastError: '富途 MCP 授权已失效，请重新授权' }, []),
    { authId: 'SRC_LEGACY', connector: 'futu', label: null },
  )
  // 非认证类失败：超时 / 限流 / 网络 / 空结果都不给「重新授权」。
  for (const message of ['富途 MCP 请求超时', 'MCP 返回 HTTP 429', 'fetch failed', '老虎 MCP 没有返回任何持仓或现金；请确认授权账户内有资产']) {
    assert.equal(inlineReauthTarget({ id: 'SRC_1', authId: 'AUTH_FUTU', connector: 'futu', lastError: message }, authorizations), null, message)
  }
  // 缺输入不炸。
  assert.equal(inlineReauthTarget(null, authorizations), null)
  assert.equal(inlineReauthTarget({ id: 'S', lastError: '' }, authorizations), null)
})

test('SyncFailureAlert：认证失败行内带「重新授权」并可点，非认证失败行不带', () => {
  const { SyncFailureAlert } = loadSyncFailureAlert()
  const t = { red: '#c00', card: '#fff', sub: '#888', border: '#ddd' }
  const authorizations = [{ id: 'AUTH_THS', connector: 'ths', label: '同花顺投资账本' }]
  const authSource = { id: 'SRC_1', authId: 'AUTH_THS', connector: 'ths', lastStatus: 'error', lastError: '同花顺登录已失效，请重新登录或更新 Cookie' }

  const fired = []
  const alertTree = SyncFailureAlert({ t, source: authSource, authorizations, onReauth: (target) => fired.push(target.authId) })
  assert.ok(textOf(alertTree).includes('上次同步失败：同花顺登录已失效，请重新登录或更新 Cookie'), '原报错文案仍然完整显示')
  const buttons = []
  walk(alertTree, (node) => { if (node.type === 'button' && textOf(node) === '重新授权') buttons.push(node) })
  assert.equal(buttons.length, 1, '认证失败：行内正好一个重新授权按钮')
  buttons[0].props.onClick()
  assert.deepEqual(fired, ['AUTH_THS'], '点击以该来源绑定授权的 authId 触发原地重新授权')

  // 非认证失败：文案照常显示，但没有按钮（重试走同一张卡上已有的「立即同步」）。
  const rateLimited = SyncFailureAlert({ t, source: { id: 'SRC_2', authId: 'AUTH_THS', connector: 'ths', lastError: 'MCP 返回 HTTP 429' }, authorizations, onReauth: () => { throw new Error('不应触发重新授权') } })
  assert.ok(textOf(rateLimited).includes('上次同步失败：MCP 返回 HTTP 429'))
  const noButtons = []
  walk(rateLimited, (node) => { if (node.type === 'button') noButtons.push(node) })
  assert.equal(noButtons.length, 0, '非认证失败不给重新授权按钮')

  // 没有 lastError 时不渲染整行。
  assert.equal(SyncFailureAlert({ t, source: { id: 'SRC_3', lastStatus: 'ok' }, authorizations }), null)
})

test('两处「上次同步失败」展示位都走同一告警组件，不再各写一行纯文案', () => {
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  // 旧写法（纯告警行、没有就地按钮）必须彻底消失，否则某一处会悄悄退回「有报错无按钮」。
  assert.doesNotMatch(src, /'上次同步失败：'\s*\+\s*sourceErrorText/, '不允许再有裸的「上次同步失败」文案行')
  const uses = src.match(/h\(SyncFailureAlert,/g) || []
  assert.equal(uses.length, 2, '账户详情 + 数据源连接卡片两处都用 SyncFailureAlert，实际 ' + uses.length)
  // 账户详情把自己那行的卡片样式交给组件，不再自己拼 role=alert。
  assert.match(src, /h\(SyncFailureAlert, \{ t, source, authorizations, onReauth, style: \{ \.\.\.T\.card\(t\), marginBottom: 14 \} \}\)/)
  assert.match(src, /h\(SyncFailureAlert, \{ t, source, authorizations, onReauth, style: \{ marginTop: 10 \} \}\)/)
})
