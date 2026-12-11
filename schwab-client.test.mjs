// 嘉信理财 Trader API 连接器测试。
//
// 全部使用注入的假 HTTP（deps.request）：没有真实网络、没有真实凭据。
// 夹具里的 App Key / Secret / token / 账户号 / activityId 都是明显虚构的示例值。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSchwabAuthorizeUrl, exchangeSchwabCode, refreshSchwabToken, refreshSchwabAuth, resetSchwabRefreshState,
  schwabTokenFields, schwabNeedsRefresh, isRefreshTokenExpired, authGrantedAtOf, refreshTokenDeadline,
  listSchwabAccounts, fetchSchwabSnapshot, fetchSchwabHistory, splitWindows,
  SchwabHttpError, SCHWAB_AUTHORIZE_URL, SCHWAB_TOKEN_URL, SCHWAB_REDIRECT_URI,
  SCHWAB_REAUTH_MESSAGE, ACCESS_TOKEN_TTL_MS, REFRESH_TOKEN_TTL_MS, TRANSACTION_TYPES,
} from './schwab-client.mjs'
import { createSchwabLogin } from './schwab-login.mjs'
import { createLoopbackCertificate } from './schwab-tls.mjs'
import { X509Certificate } from 'node:crypto'
import { assertSnapshotContract, assertNoCrossCurrencySum } from './snapshot-contract.mjs'
import { isAuthFailure } from './auth-errors.mjs'
import { getConnector } from './connector-registry.mjs'
import { validateCredentials } from './credentials.mjs'

const NOW = Date.parse('2026-12-08T12:00:00Z')
const GRANTED = '2026-12-06T12:00:00.000Z' // 两天前授权：refresh token 还在有效期内
const source = { connector: 'schwab', transport: 'native', brokerAccountId: '12345678', currency: 'USD' }
const secrets = { appKey: 'FAKE_APP_KEY', appSecret: 'FAKE_APP_SECRET', accessToken: 'FAKE_ACCESS', refreshToken: 'FAKE_REFRESH', clientId: 'FAKE_APP_KEY', authGrantedAt: GRANTED }
const tokenEnvelope = (over = {}) => ({ access_token: 'ACCESS_NEW', refresh_token: 'REFRESH_NEW', expires_in: 1800, token_type: 'Bearer', scope: 'readonly', ...over })

/** 假 HTTP：按路径出队脚本；未脚本化的路径回落默认成功响应。 */
function fixture({ numbers = [{ accountNumber: '12345678', hashValue: 'HASH_ABC' }], account = defaultAccount(), transactions = [], tokenScript = [], apiScript = [], now = NOW, timeoutMs = 5000, ...overrides } = {}) {
  const calls = []
  const take = list => list.length ? list.shift() : undefined
  const deps = {
    request: async (url, options = {}) => {
      const parsed = new URL(url)
      calls.push({ url: parsed, options })
      if (parsed.pathname.endsWith('/oauth/token')) {
        const scripted = take(tokenScript)
        if (scripted instanceof Error) throw scripted
        return scripted ?? tokenEnvelope()
      }
      const scripted = take(apiScript)
      if (scripted instanceof Error) throw scripted
      if (scripted !== undefined) return scripted
      if (parsed.pathname.endsWith('/accounts/accountNumbers')) return numbers
      if (parsed.pathname.endsWith('/transactions')) return transactions
      if (/\/accounts\/[^/]+$/.test(parsed.pathname)) return { securitiesAccount: account }
      throw new Error('unexpected request ' + parsed.pathname)
    },
    now: () => now,
    timeoutMs,
    ...overrides,
  }
  return { calls, deps }
}

function defaultAccount(over = {}) {
  return {
    type: 'CASH', accountNumber: '12345678',
    currentBalances: { totalCash: 1500.25, cashBalance: 1500.25, cashAvailableForTrading: 1200, liquidationValue: 6500 },
    positions: [
      { longQuantity: 10, averagePrice: 100, averageLongPrice: 100, marketValue: 1200, instrument: { assetType: 'EQUITY', symbol: 'ABC', description: 'Fixture Corp', instrumentId: 111 } },
      { longQuantity: 5, averagePrice: 20, averageLongPrice: 20, marketValue: 130, instrument: { assetType: 'MUTUAL_FUND', symbol: 'FUNDX', description: 'Fixture Fund', instrumentId: 222 } },
    ],
    ...over,
  }
}

// ---- OAuth: authorize URL / state ----

test('authorize URL carries the client_id, the registered 8432 redirect and the session state', () => {
  const url = new URL(buildSchwabAuthorizeUrl({ clientId: 'FAKE_APP_KEY', state: 'state-123' }))
  assert.equal(url.origin + url.pathname, SCHWAB_AUTHORIZE_URL)
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('client_id'), 'FAKE_APP_KEY')
  // 回调地址已登记到开发者 App：少一个斜杠、换一个端口都不行。
  assert.equal(url.searchParams.get('redirect_uri'), 'https://127.0.0.1:8432/callback')
  assert.equal(url.searchParams.get('redirect_uri'), SCHWAB_REDIRECT_URI)
  assert.equal(url.searchParams.get('state'), 'state-123')
  // 没有 scope 参数（官方不要求）；不携带任何密钥。
  assert.equal(url.searchParams.get('scope'), null)
  assert.ok(!url.href.includes('FAKE_APP_SECRET'))
})

test('authorize URL and code exchange fail closed on a wrong redirect_uri or missing state', async () => {
  // https 是官方要求；换成 http 一律拒绝（回环也走 TLS）。
  assert.throws(() => buildSchwabAuthorizeUrl({ clientId: 'K', state: 's', redirectUri: 'http://127.0.0.1:8432/callback' }), /回调地址/)
  // 尾斜杠不能多也不能少：必须与 App 里填的完全一致。
  assert.throws(() => buildSchwabAuthorizeUrl({ clientId: 'K', state: 's', redirectUri: 'https://127.0.0.1:8432/callback/' }), /回调地址/)
  assert.throws(() => buildSchwabAuthorizeUrl({ clientId: 'K', state: 's', redirectUri: 'http://127.0.0.1:8182' }), /回调地址/)
  assert.throws(() => buildSchwabAuthorizeUrl({ clientId: 'K' }), /state/)
  assert.throws(() => buildSchwabAuthorizeUrl({ state: 's' }), /App Key/)
  await assert.rejects(exchangeSchwabCode({ code: 'c', appKey: 'K', appSecret: 'S', redirectUri: 'http://localhost:8432/callback' }), /回调地址/)
})

// ---- OAuth: code exchange ----

test('code exchange posts the authorization_code grant with HTTP Basic and the exact redirect_uri', async () => {
  const f = fixture()
  const token = await exchangeSchwabCode({ code: 'CODE_1', appKey: 'FAKE_APP_KEY', appSecret: 'FAKE_APP_SECRET', deps: f.deps })
  const call = f.calls[0]
  assert.equal(call.url.href, SCHWAB_TOKEN_URL)
  assert.equal(call.options.method, 'POST')
  const expected = 'Basic ' + Buffer.from('FAKE_APP_KEY:FAKE_APP_SECRET', 'utf8').toString('base64')
  assert.equal(call.options.headers.authorization, expected)
  assert.match(call.options.headers['content-type'], /application\/x-www-form-urlencoded/)
  const form = new URLSearchParams(call.options.body)
  assert.equal(form.get('grant_type'), 'authorization_code')
  assert.equal(form.get('code'), 'CODE_1')
  assert.equal(form.get('redirect_uri'), SCHWAB_REDIRECT_URI)
  // 授权码换 token 不需要 client_secret 字段：凭据只在 Basic 头里，不进请求体。
  assert.equal(form.get('client_secret'), null)
  assert.equal(token.accessToken, 'ACCESS_NEW')
  assert.equal(token.refreshToken, 'REFRESH_NEW')
  assert.equal(token.expiresIn, 1800)
})

// ---- OAuth: refresh, 30-minute lead, single-flight ----

test('refresh uses grant_type=refresh_token and keeps the same Basic credentials', async () => {
  const f = fixture({ tokenScript: [{ access_token: 'A2', expires_in: 1800 }] })
  const token = await refreshSchwabToken({ appKey: 'FAKE_APP_KEY', appSecret: 'FAKE_APP_SECRET', refreshToken: 'R1', deps: f.deps })
  const form = new URLSearchParams(f.calls[0].options.body)
  assert.equal(form.get('grant_type'), 'refresh_token')
  assert.equal(form.get('refresh_token'), 'R1')
  assert.equal(token.accessToken, 'A2')
  // 响应没回 refresh_token：不伪造，交给 tokenFields 沿用旧值。
  assert.equal(token.refreshToken, null)
})

test('concurrent refreshes are coalesced into a single token request', async () => {
  resetSchwabRefreshState()
  let resolveFirst
  const gate = new Promise(resolve => { resolveFirst = resolve })
  const calls = []
  const deps = {
    request: async (url, options) => {
      calls.push({ url, options })
      await gate
      return { access_token: 'A_COALESCED', refresh_token: 'R_COALESCED', expires_in: 1800 }
    },
  }
  const a = refreshSchwabAuth({ appKey: 'K', appSecret: 'S', refreshToken: 'R1', deps })
  const b = refreshSchwabAuth({ appKey: 'K', appSecret: 'S', refreshToken: 'R1', deps })
  const c = refreshSchwabAuth({ appKey: 'K', appSecret: 'S', refreshToken: 'R1', deps })
  resolveFirst()
  const [ta, tb, tc] = await Promise.all([a, b, c])
  assert.equal(calls.length, 1, 'a refresh storm must not burn the rotating refresh token')
  assert.equal(ta.accessToken, 'A_COALESCED')
  assert.equal(tb.accessToken, 'A_COALESCED')
  assert.equal(tc.accessToken, 'A_COALESCED')
  resetSchwabRefreshState()
})

test('a failed refresh is shared by waiters and removed from the single-flight table', async () => {
  resetSchwabRefreshState()
  let calls = 0
  const deps = { request: async () => { calls++; throw new SchwabHttpError(400, JSON.stringify({ error: 'invalid_grant', error_description: 'expired' })) } }
  const a = refreshSchwabAuth({ appKey: 'K', appSecret: 'S', refreshToken: 'R_BAD', deps })
  const b = refreshSchwabAuth({ appKey: 'K', appSecret: 'S', refreshToken: 'R_BAD', deps })
  await assert.rejects(a, /重新授权/)
  await assert.rejects(b, /重新授权/)
  assert.equal(calls, 1)
  // 失败后不留在表里：下一次是新的尝试（不是永远复用同一次失败）。
  await assert.rejects(refreshSchwabAuth({ appKey: 'K', appSecret: 'S', refreshToken: 'R_BAD', deps }), /重新授权/)
  assert.equal(calls, 2)
  resetSchwabRefreshState()
})

test('a rotated refresh token is written back; an omitted one keeps the previous value', () => {
  const rotated = schwabTokenFields(
    { accessToken: 'A2', refreshToken: 'R2', expiresIn: 1800, observedAt: '2026-12-08T12:00:00Z' },
    { refreshToken: 'R1', appKey: 'K', appSecret: 'S', authGrantedAt: GRANTED },
  )
  assert.equal(rotated.accessToken, 'A2')
  assert.equal(rotated.refreshToken, 'R2', 'rotated refresh token must be persisted')
  assert.equal(rotated.accessExpiresAt, '2026-12-08T12:30:00.000Z', 'expires_in=1800 is honoured')
  // 续期绝不重置首次授权时间（7 天从首次授权起算）。
  assert.equal(rotated.authGrantedAt, undefined, 'refresh must not move authGrantedAt')
  assert.equal(rotated.appKey, 'K')
  assert.equal(rotated.appSecret, 'S')

  const partial = schwabTokenFields({ accessToken: 'A3', observedAt: '2026-12-08T12:00:00Z' }, { refreshToken: 'R2', appKey: 'K' })
  assert.equal(partial.refreshToken, undefined, 'no rotation → field omitted so the vault merge keeps the old one')
  assert.equal(partial.appKey, 'K', 'appKey falls back to the previous value')
  // 写回字段必须都在凭据白名单里，否则 vault.set 会抛错、续期白跑。
  assert.doesNotThrow(() => validateCredentials('schwab', rotated))
  assert.doesNotThrow(() => validateCredentials('schwab', partial))
})

test('the access token is refreshed five minutes early by expires_in, and never after the 7-day hard expiry', () => {
  const granted = '2026-12-08T00:00:00.000Z'
  const base = { refreshToken: 'R', accessToken: 'A', authGrantedAt: granted }
  const at = ms => ({ now: ms })
  // 刚拿到：还剩 30 分钟 → 不续期。
  const fresh = { ...base, accessExpiresAt: new Date(Date.parse(granted) + ACCESS_TOKEN_TTL_MS).toISOString() }
  assert.equal(schwabNeedsRefresh(fresh, at(Date.parse(granted))), false)
  // 还剩 4 分钟 → 落在提前量里，续期。
  assert.equal(schwabNeedsRefresh(fresh, at(Date.parse(granted) + ACCESS_TOKEN_TTL_MS - 4 * 60000)), true)
  // 已过期 → 续期。
  assert.equal(schwabNeedsRefresh(fresh, at(Date.parse(granted) + ACCESS_TOKEN_TTL_MS + 1000)), true)
  // 没有到期时间（旧凭据）→ 续一次补上。
  assert.equal(schwabNeedsRefresh(base, at(Date.parse(granted))), true)
  // 7 天已满：本地不再「续期」，交给请求以认证失败收场并进入 needsReauth。
  const stale = { ...base, accessExpiresAt: new Date(Date.parse(granted)).toISOString() }
  assert.equal(schwabNeedsRefresh(stale, at(Date.parse(granted) + REFRESH_TOKEN_TTL_MS)), false)
  assert.equal(isRefreshTokenExpired(stale, Date.parse(granted) + REFRESH_TOKEN_TTL_MS), true)
})

test('the 7-day refresh deadline counts from the first grant, not from the last refresh', async () => {
  assert.equal(authGrantedAtOf({ authGrantedAt: GRANTED }), Date.parse(GRANTED))
  assert.equal(refreshTokenDeadline({ authGrantedAt: GRANTED }), Date.parse(GRANTED) + REFRESH_TOKEN_TTL_MS)
  assert.equal(refreshTokenDeadline({}), null)
  // 续期写回后 authGrantedAt 仍是首次授权时间 → 死线不动。
  const refreshed = schwabTokenFields({ accessToken: 'A2', refreshToken: 'R2', observedAt: '2026-12-11T00:00:00Z' }, { authGrantedAt: GRANTED })
  assert.equal(refreshTokenDeadline({ ...refreshed, authGrantedAt: GRANTED }), Date.parse(GRANTED) + REFRESH_TOKEN_TTL_MS)
  // 已满 7 天：本地直接拒绝续期，不发必然失败的请求。
  const calls = []
  await assert.rejects(
    refreshSchwabToken({ appKey: 'K', appSecret: 'S', refreshToken: 'R', authGrantedAt: GRANTED, now: Date.parse(GRANTED) + REFRESH_TOKEN_TTL_MS, deps: { request: async (...args) => { calls.push(args); return tokenEnvelope() } } }),
    new RegExp('重新授权'),
  )
  assert.equal(calls.length, 0, 'no request after the 7-day hard expiry')
})

test('the 7-day expiry wording matches isAuthFailure, and 429 / network errors do not', async () => {
  assert.equal(isAuthFailure(SCHWAB_REAUTH_MESSAGE), true)
  // 401：令牌失效必须命中。
  const unauthorised = new SchwabHttpError(401, '')
  const f401 = fixture({ apiScript: [unauthorised] })
  await assert.rejects(fetchSchwabSnapshot(source, secrets, undefined, f401.deps), (error) => {
    assert.equal(isAuthFailure(error.message), true, 'HTTP 401 must be an auth failure: ' + error.message)
    return true
  })
  // invalid_grant / invalid_client：refresh token 用尽，必须命中。
  for (const body of [{ error: 'invalid_grant' }, { error: 'invalid_client', error_description: 'Refresh token expired' }]) {
    const f = fixture({ tokenScript: [new SchwabHttpError(400, JSON.stringify(body))] })
    await assert.rejects(refreshSchwabAuth({ appKey: 'K', appSecret: 'S', refreshToken: 'R' + body.error, deps: f.deps }), (error) => {
      assert.equal(isAuthFailure(error.message), true, body.error + ' must be an auth failure: ' + error.message)
      return true
    })
    resetSchwabRefreshState()
  }
  // 429 限流：不是认证失败，必须继续退避重试。
  const f429 = fixture({ apiScript: [new SchwabHttpError(429, '')] })
  await assert.rejects(fetchSchwabSnapshot(source, secrets, undefined, f429.deps), (error) => {
    assert.match(error.message, /429/)
    assert.equal(isAuthFailure(error.message), false, '429 must not be treated as an auth failure: ' + error.message)
    return true
  })
  // 网络错误：同样不能误判。
  const fNet = fixture({ apiScript: [new Error('fetch failed')] })
  await assert.rejects(fetchSchwabSnapshot(source, secrets, undefined, fNet.deps), (error) => {
    assert.equal(isAuthFailure(error.message), false, 'network errors must not be an auth failure: ' + error.message)
    return true
  })
  resetSchwabRefreshState()
})

// ---- accounts ----

test('listSchwabAccounts maps accountNumbers to account ids and never leaks hashes as ids', async () => {
  const f = fixture({ numbers: [{ accountNumber: '12345678', hashValue: 'HASH_ABC' }, { accountNumber: '87654321', hashValue: 'HASH_XYZ' }] })
  const result = await listSchwabAccounts(source, secrets, undefined, f.deps)
  assert.deepEqual(result.accounts.map(a => a.id), ['12345678', '87654321'])
  assert.deepEqual(result.accounts.map(a => a.currency), ['USD', 'USD'])
  assert.ok(result.accounts.every(a => a.name === a.id))
  // hash 只用于请求，不出现在返回的账户标识里。
  assert.ok(!JSON.stringify(result).includes('HASH_ABC'))
  assert.equal(f.calls[0].options.headers.authorization, 'Bearer FAKE_ACCESS')
  assert.equal(f.calls[0].options.method, 'GET')
})

test('the snapshot uses the hash for the request while the selected id stays the account number', async () => {
  const f = fixture()
  await fetchSchwabSnapshot(source, secrets, undefined, f.deps)
  const paths = f.calls.map(c => c.url.pathname)
  assert.deepEqual(paths, ['/trader/v1/accounts/accountNumbers', '/trader/v1/accounts/HASH_ABC'])
  assert.equal(f.calls[1].url.searchParams.get('fields'), 'positions')
  // 选择不存在的账户：明确报错，不静默取第一个。
  const missing = fixture()
  await assert.rejects(fetchSchwabSnapshot({ ...source, brokerAccountId: '99999999' }, secrets, undefined, missing.deps), /没有返回所选账户/)
  // 未选择账户同样拒绝。
  await assert.rejects(fetchSchwabSnapshot({ ...source, brokerAccountId: '' }, secrets, undefined, fixture().deps), /brokerAccountId/)
})

// ---- snapshot ----

test('positions and balances become a contract-valid snapshot in the account currency', async () => {
  const f = fixture()
  const raw = await fetchSchwabSnapshot(source, secrets, undefined, f.deps)
  assert.deepEqual(raw.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  assert.equal(raw.uploadedAt, null)
  // 实时快照：没有报表期末日。
  assert.equal(raw.quoteDate, null)
  assert.ok(Number.isFinite(Date.parse(raw.queriedAt)))
  assert.equal(raw.queriedAt, new Date(NOW).toISOString())
  const snapshot = assertSnapshotContract(raw, { complete: true })
  const stock = snapshot.holdings.find(h => h.symbol === 'ABC')
  assert.equal(stock.assetClass, 'stock')
  assert.equal(stock.qty, 10)
  assert.equal(stock.avgCost, 100)
  assert.equal(stock.manualPrice, 120) // marketValue / qty
  assert.equal(stock.currency, 'USD')
  assert.equal(stock.externalId, 'SCHWAB:111')
  const fund = snapshot.holdings.find(h => h.symbol === 'FUNDX')
  assert.equal(fund.assetClass, 'fund')
  const cash = snapshot.holdings.find(h => h.assetClass === 'cash')
  assert.equal(cash.symbol, 'CASH:USD')
  assert.equal(cash.qty, 1500.25) // totalCash
  // 币种不是地理：Trader API 不暴露交易所，适配器输出券商身份 SCHWAB（与 IB 的 IBKR 同口径），
  // 由 symbols.normalizeSymbol 统一收敛为 OTHER，绝不猜成某个国内市场。
  assert.equal(raw.holdings.find(h => h.symbol === 'ABC').market, 'SCHWAB')
  assert.equal(snapshot.holdings.find(h => h.symbol === 'ABC').market, 'OTHER')
  // 标准 sourceTotals：清算净值取券商 liquidationValue，毛市值由单币种持仓派生。
  assert.deepEqual(raw.sourceTotals, { grossValue: 1330, netLiquidation: 6500, currency: 'USD' })
})

test('multiple currencies are never summed into one total', async () => {
  const f = fixture()
  const raw = await fetchSchwabSnapshot(source, secrets, undefined, f.deps)
  // 简单保证：现金只有账户币种这一行，且没有 sourceTotals.cash 这类跨币种加总。
  assertNoCrossCurrencySum(raw, ['cash', 'totalValue'])
  assert.equal(raw.sourceTotals?.cash, undefined)
  assert.equal(raw.sourceTotals?.netLiquidation, 6500)
})

test('a missing market price is a warning, never a fabricated zero', async () => {
  const f = fixture({ account: defaultAccount({ positions: [{ longQuantity: 3, averagePrice: 10, instrument: { assetType: 'EQUITY', symbol: 'NOPRICE', description: 'No Price', instrumentId: 9 } }] }) })
  const raw = await fetchSchwabSnapshot(source, secrets, undefined, f.deps)
  const snapshot = assertSnapshotContract(raw)
  const row = snapshot.holdings.find(h => h.symbol === 'NOPRICE')
  assert.equal(row.manualPrice, null)
  assert.ok(raw.warnings.some(w => String(w.code || w).includes('PRICE_UNAVAILABLE')))
})

test('a negative quantity is a short and imports as-is; derivatives, shortQuantity and missing balances still fail closed', async () => {
  // 期权持仓
  const options = fixture({ account: defaultAccount({ positions: [{ longQuantity: 1, instrument: { assetType: 'OPTION', symbol: 'ABC 260116C00100000', instrumentId: 7 } }] }) })
  await assert.rejects(fetchSchwabSnapshot(source, secrets, undefined, options.deps), /不受支持/)
  // 期货
  const futures = fixture({ account: defaultAccount({ positions: [{ longQuantity: 1, instrument: { assetType: 'FUTURE', symbol: '/ESZ6', instrumentId: 8 } }] }) })
  await assert.rejects(fetchSchwabSnapshot(source, secrets, undefined, futures.deps), /不受支持/)
  // 数量为负（负 = 空头）：照常入库，不取绝对值、不整份失败。
  const negative = fixture({ account: defaultAccount({ positions: [
    { longQuantity: -50, averagePrice: 60, averageLongPrice: 60, marketValue: -3000, instrument: { assetType: 'EQUITY', symbol: 'SHORT', description: 'Short Co', instrumentId: 9 } },
  ] }) })
  const raw = await fetchSchwabSnapshot(source, secrets, undefined, negative.deps)
  const shortRow = raw.holdings.find(h => h.symbol === 'SHORT')
  assert.equal(shortRow.qty, -50)
  assert.equal(shortRow.avgCost, 60)
  // 空头市值是负数（负债），manualPrice = marketValue / qty 仍是正的价格。
  assert.equal(shortRow.manualPrice, 60)
  const normalized = assertSnapshotContract(raw, { complete: true })
  assert.equal(normalized.holdings.find(h => h.symbol === 'SHORT').qty, -50)
  // 用 shortQuantity 报空头的行仍未映射（成本口径不同），继续 fail-closed。
  const shorts = fixture({ account: defaultAccount({ positions: [{ shortQuantity: 5, longQuantity: 0, instrument: { assetType: 'EQUITY', symbol: 'SHORT', instrumentId: 9 } }] }) })
  await assert.rejects(fetchSchwabSnapshot(source, secrets, undefined, shorts.deps), /空头/)
  // 缺余额
  const noBalances = fixture({ account: defaultAccount({ currentBalances: undefined }) })
  await assert.rejects(fetchSchwabSnapshot(source, secrets, undefined, noBalances.deps), /余额/)
  // 重复标的（歧义）
  const duplicate = fixture({ account: defaultAccount({ positions: [
    { longQuantity: 1, marketValue: 10, instrument: { assetType: 'EQUITY', symbol: 'DUP', instrumentId: 1 } },
    { longQuantity: 2, marketValue: 20, instrument: { assetType: 'EQUITY', symbol: 'DUP', instrumentId: 2 } },
  ] }) })
  await assert.rejects(fetchSchwabSnapshot(source, secrets, undefined, duplicate.deps), /重复标的/)
})

// 保证金账户是正常使用场景，不再整条拒掉：嘉信把它报在 currentBalances 里，
// totalCash 可能是「含融资的净现金」并因此为负——负现金按真实负数入库。
test('a MARGIN account is read instead of rejected, and negative totalCash is kept as a real liability', async () => {
  const f = fixture({ account: defaultAccount({
    type: 'MARGIN',
    currentBalances: { totalCash: -30000, cashBalance: -30000, cashAvailableForTrading: 0 },
    positions: [{ longQuantity: 10, averagePrice: 10000, averageLongPrice: 10000, marketValue: 100000, instrument: { assetType: 'EQUITY', symbol: 'BIG', description: 'Big Co', instrumentId: 333 } }],
  }) })
  const raw = await fetchSchwabSnapshot(source, secrets, undefined, f.deps)
  const snapshot = assertSnapshotContract(raw, { complete: true })
  assert.equal(snapshot.holdings.find(h => h.symbol === 'BIG').qty, 10)
  assert.equal(snapshot.holdings.find(h => h.assetClass === 'cash').qty, -30000, '融资负债就是负现金')
  assert.deepEqual(raw.coverage, { stock: 'full', fund: 'full', cash: 'full' })
  // 空头（shortQuantity）仍是能力缺口而不是策略：保留 fail-closed。
  const shorts = fixture({ account: defaultAccount({ type: 'MARGIN', positions: [{ shortQuantity: 5, longQuantity: 0, instrument: { assetType: 'EQUITY', symbol: 'SHORT', instrumentId: 9 } }] }) })
  await assert.rejects(fetchSchwabSnapshot(source, secrets, undefined, shorts.deps), /空头/)
})

test('money market positions are not double counted against totalCash', async () => {
  const account = defaultAccount({
    currentBalances: { totalCash: 100, cashBalance: 100 },
    positions: [{ longQuantity: 100, marketValue: 100, instrument: { assetType: 'CASH_EQUIVALENT', symbol: 'MMKT', description: 'Money Market', instrumentId: 5 } }],
  })
  const f = fixture({ account })
  const raw = await fetchSchwabSnapshot(source, secrets, undefined, f.deps)
  const cash = raw.holdings.filter(h => h.assetClass === 'cash')
  assert.equal(cash.length, 1, 'totalCash already includes the money market balance')
  assert.equal(cash[0].qty, 100)
  assert.ok(raw.warnings.some(w => String(w.code || w).includes('SCHWAB_MONEY_MARKET_IN_CASH')))
})

test('an expiring refresh token raises an info warning before the 7-day deadline', async () => {
  const soon = { ...secrets, authGrantedAt: new Date(NOW - (REFRESH_TOKEN_TTL_MS - 3600000)).toISOString() }
  const raw = await fetchSchwabSnapshot(source, soon, undefined, fixture().deps)
  assert.ok(raw.warnings.some(w => String(w.code || w).includes('SCHWAB_REAUTH_SOON')))
  // 刚授权的凭据不打扰。
  const quiet = await fetchSchwabSnapshot(source, secrets, undefined, fixture().deps)
  assert.ok(!quiet.warnings.some(w => String(w.code || w).includes('SCHWAB_REAUTH_SOON')))
})

// ---- history ----

function tx(over = {}) {
  return {
    activityId: 1001, time: '2026-01-05T14:30:00+0000', type: 'TRADE',
    description: 'BUY TRADE', netAmount: -1250.5, tradeDate: '2026-01-05',
    transferItems: [
      { instrument: { assetType: 'EQUITY', symbol: 'ABC', description: 'Fixture Corp' }, amount: 10, price: 125, cost: 1250 },
      { feeType: 'COMMISSION', cost: 4.95 },
      { feeType: 'SEC_FEE', cost: 0.08 },
    ],
    ...over,
  }
}

test('transactions map to normalized events keyed by activityId', async () => {
  const rows = [
    tx(),
    tx({ activityId: 1002, netAmount: 1250, tradeDate: '2026-01-06', transferItems: [
      { instrument: { assetType: 'EQUITY', symbol: 'ABC', description: 'Fixture Corp' }, amount: 10, price: 125, cost: 1250 },
      { feeType: 'COMMISSION', cost: 4.95 },
    ] }),
    tx({ activityId: 1003, type: 'DIVIDEND_OR_INTEREST', description: 'CASH DIVIDEND', netAmount: 12.5, tradeDate: '2026-01-07', transferItems: [] }),
    tx({ activityId: 1004, type: 'ACH_RECEIPT', description: 'FUNDS RECEIVED', netAmount: 5000, tradeDate: '2026-01-08', transferItems: [] }),
    tx({ activityId: 1005, type: 'ACH_DISBURSEMENT', description: 'FUNDS PAID', netAmount: -1000, tradeDate: '2026-01-09', transferItems: [] }),
    tx({ activityId: 1006, type: 'SMA_ADJUSTMENT', description: 'SOMETHING ELSE', netAmount: -3, tradeDate: '2026-01-10', transferItems: [] }),
  ]
  const f = fixture({ transactions: rows })
  const result = await fetchSchwabHistory(source, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, f.deps)
  const byId = Object.fromEntries(result.rows.map(r => [r.externalId, r]))
  assert.equal(byId['1001'].kind, 'buy')
  assert.equal(byId['1001'].qty, 10)
  assert.equal(byId['1001'].price, 125)
  assert.equal(byId['1001'].grossAmount, 1250)
  assert.equal(byId['1001'].cashAmount, -1250.5)
  assert.equal(byId['1001'].fee, 4.95 + 0.08, 'fees are summed from the fee items')
  assert.equal(byId['1001'].currency, 'USD')
  assert.equal(byId['1001'].market, 'SCHWAB')
  assert.equal(byId['1002'].kind, 'sell')
  assert.equal(byId['1003'].kind, 'dividend')
  assert.equal(byId['1003'].cashAmount, 12.5)
  assert.equal(byId['1004'].kind, 'deposit')
  assert.equal(byId['1005'].kind, 'withdrawal')
  assert.equal(byId['1006'].kind, 'other')
  assert.equal(byId['1006'].originalType, 'SMA_ADJUSTMENT')
  assert.ok(result.warnings.some(w => /SCHWAB_ACTIVITY_UNKNOWN_TYPE/.test(String(w))))
  // 排序稳定：按日期升序。
  assert.deepEqual(result.rows.map(r => r.date), [...result.rows.map(r => r.date)].sort())
})

test('a missing fee stays null instead of being filled with zero', async () => {
  const f = fixture({ transactions: [tx({ transferItems: [{ instrument: { assetType: 'EQUITY', symbol: 'ABC' }, amount: 1, price: 10, cost: 10 }] })] })
  const result = await fetchSchwabHistory(source, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, f.deps)
  assert.equal(result.rows[0].fee, null)
})

test('activityId deduplicates rows that appear in overlapping windows', async () => {
  // 两个窗口各自返回同一条 activityId：只保留一条。
  const f = fixture({ transactions: [tx()], maxWindows: 8 })
  const result = await fetchSchwabHistory(source, secrets, { from: '2025-01-01', to: '2026-06-01' }, undefined, f.deps)
  const ids = result.rows.map(r => r.externalId)
  assert.equal(new Set(ids).size, ids.length)
  // 同一条 activityId 会被去重（两个窗口都返回它）。
  assert.equal(result.rows.filter(r => r.externalId === '1001').length, 1)
})

test('the date range is split into ≤365-day windows and the request budget reports its watermark', async () => {
  // 一段两年多的范围：必须拆成多个 ≤365 天的窗口。
  const windows = splitWindows('2023-01-01', '2025-12-31')
  assert.ok(windows.length >= 3)
  for (const window of windows) {
    const days = (Date.parse(window.to + 'T00:00:00Z') - Date.parse(window.from + 'T00:00:00Z')) / 86400000 + 1
    assert.ok(days <= 365, `${window.from}..${window.to} spans ${days} days`)
  }
  assert.equal(windows[0].from, '2023-01-01')
  assert.equal(windows.at(-1).to, '2025-12-31')
  // 预算耗尽：只打 maxWindows 个请求，note 说明已覆盖到哪、还剩哪段。
  const f = fixture({ transactions: [], maxWindows: 1 })
  const result = await fetchSchwabHistory(source, secrets, { from: '2023-01-01', to: '2025-12-31' }, undefined, f.deps)
  const txCalls = f.calls.filter(c => c.url.pathname.endsWith('/transactions'))
  assert.equal(txCalls.length, 1)
  assert.equal(result.coverage.complete, false)
  assert.match(result.coverage.note, /预算/)
  assert.match(result.coverage.note, /2023-01-01/)
  // 日期窗口参数是官方要求的 ISO 时间戳，且带上全部交易类型。
  const query = txCalls[0].url.searchParams
  assert.match(query.get('startDate'), /^2023-01-01T00:00:00Z$/)
  assert.match(query.get('endDate'), /T23:59:59Z$/)
  assert.deepEqual(query.get('types').split(','), [...TRANSACTION_TYPES])
})

test('history rejects an unknown account and an invalid range before any request', async () => {
  const f = fixture()
  await assert.rejects(fetchSchwabHistory(source, secrets, { from: '2026-02-01', to: '2026-01-01' }, undefined, f.deps), /日期范围/)
  await assert.rejects(fetchSchwabHistory(source, secrets, { from: '2026-01-01', to: '2026-01-31' }, undefined, fixture({ numbers: [{ accountNumber: '00000000', hashValue: 'H' }] }).deps), /没有返回所选账户/)
})

test('the callback page escapes broker-supplied error text instead of reflecting it as HTML', async () => {
  const http = fakeHttps()
  const login = createSchwabLogin({
    https: http,
    tls: fakeTls,
    spawn: () => ({ unref() {} }),
    getCredentials: () => ({ appKey: 'K', appSecret: 'S' }),
    onToken: () => {},
    timeoutMs: 5000,
    sleep: () => new Promise(resolve => setImmediate(resolve)),
  })
  await login.start()
  const server = http.created[0]
  const res = fakeResponse()
  // 回调参数任何人都能拼：error_description 必须转义，不能在 8432 这个源上执行脚本。
  server.emit('request', { url: '/callback?error=access_denied&error_description=' + encodeURIComponent('<img src=x onerror=alert(1)>') }, res)
  for (let i = 0; i < 50 && !['error', 'ready', 'timeout'].includes(login.status().status); i++) await new Promise(r => setImmediate(r))
  assert.equal(res.status, 200)
  assert.ok(!res.body.includes('<img src=x'), 'the reflected error text must not become markup: ' + res.body)
  assert.ok(res.body.includes('&lt;img'), 'it should be escaped, not dropped: ' + res.body)
  await login.dispose()
})

// ---- loopback TLS certificate ----

test('the loopback certificate is a parseable 127.0.0.1 self-signed cert that CAB does not trust', () => {
  const { key, cert, expiresAt } = createLoopbackCertificate({ now: NOW })
  const parsed = new X509Certificate(cert)
  assert.equal(parsed.checkIP('127.0.0.1'), '127.0.0.1', 'SAN must carry the IP literal; CN alone is not enough')
  assert.equal(parsed.ca, false, 'a server cert must not claim to be a CA')
  assert.match(cert, /^-----BEGIN CERTIFICATE-----/)
  assert.match(key, /^-----BEGIN PRIVATE KEY-----/)
  assert.equal(expiresAt, new Date(NOW + 86400000).toISOString())
  // 有效期短：这张证书只活一个交互授权窗口。
  assert.ok(Date.parse(parsed.validTo) - Date.parse(parsed.validFrom) <= 2 * 86400000)
  // 每次生成都是新密钥（不落盘、不复用）。
  const second = createLoopbackCertificate({ now: NOW })
  assert.notEqual(second.key, key)
})

test('certificate generation rejects hosts and validity windows it cannot vouch for', () => {
  // 只签回环：对外地址一律拒绝，这张证书绝不用于监听 0.0.0.0 或局域网 IP。
  assert.throws(() => createLoopbackCertificate({ host: '0.0.0.0' }), /loopback/)
  assert.throws(() => createLoopbackCertificate({ host: '192.168.1.10' }), /loopback/)
  assert.throws(() => createLoopbackCertificate({ host: 'example.com' }), /loopback/)
  assert.throws(() => createLoopbackCertificate({ validityDays: 365 }), /validityDays/)
  assert.throws(() => createLoopbackCertificate({ validityDays: 0 }), /validityDays/)
})

// ---- login flow: fixed 8432 callback, state binding, listener lifetime ----

/** 可控的假 https 模块：只实现 createServer，记录 listen 参数、TLS 选项与关闭状态。 */
function fakeHttps() {
  const created = []
  return {
    created,
    createServer(tlsOptions) {
      const listeners = {}
      let closed = false
      const srv = {
        tlsOptions,
        on(event, fn) { listeners[event] = fn; return srv },
        listen(port, host, cb) {
          // 端口冲突判定只看「别的」监听器：自己还没占上端口。
          if (created.some(entry => entry !== srv && entry.port === port && !entry.closed)) {
            listeners.error?.({ code: 'EADDRINUSE' }); return
          }
          srv.port = port; srv.host = host
          setImmediate(() => cb())
        },
        close() { closed = true; srv.closed = true },
        get closed() { return closed },
        emit(event, ...args) { listeners[event]?.(...args) },
      }
      created.push(srv)
      return srv
    },
  }
}
/** 假证书：只要形态对（有 key/cert），TLS 细节由 schwab-tls 的单测覆盖。 */
const fakeTls = () => ({ key: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n', cert: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n', expiresAt: '2026-12-09T12:00:00.000Z' })

function fakeResponse() {
  const res = { status: 0, body: '', writeHead(status) { res.status = status }, end(body) { res.body += body || '' } }
  return res
}

test('the callback listener binds 127.0.0.1:8432 only and closes as soon as the code arrives', async () => {
  const http = fakeHttps()
  const tokens = []
  const login = createSchwabLogin({
    https: http,
    tls: fakeTls,
    spawn: () => ({ unref() {} }),
    getCredentials: () => ({ appKey: 'FAKE_APP_KEY', appSecret: 'FAKE_APP_SECRET' }),
    onToken: t => { tokens.push(t) },
    now: () => NOW,
    deps: { request: async () => ({ access_token: 'A', refresh_token: 'R', expires_in: 1800 }) },
    timeoutMs: 5000,
    sleep: () => new Promise(resolve => setImmediate(resolve)),
  })
  const started = await login.start()
  assert.equal(started.status, 'waiting', JSON.stringify(started))
  assert.match(started.authorizeUrl, /api\.schwabapi\.com\/v1\/oauth\/authorize/)
  assert.equal(started.redirectUri, 'https://127.0.0.1:8432/callback')
  const server = http.created[0]
  assert.equal(server.port, 8432, 'the registered callback port is fixed, never random')
  assert.equal(server.host, '127.0.0.1', 'the listener must never bind 0.0.0.0')
  // 官方只接受 https 回调：监听器必须带 TLS 密钥/证书（回环自签名）。
  assert.ok(server.tlsOptions?.key && server.tlsOptions?.cert, 'the loopback listener must serve TLS with a self-signed certificate')
  const state = new URL(started.authorizeUrl).searchParams.get('state')
  assert.ok(state && state.length > 10, 'state is generated per session')
  // 回调带着正确的 state：兑换成功、监听器立刻关闭。
  const res = fakeResponse()
  server.emit('request', { url: `/callback?code=CODE_OK&state=${encodeURIComponent(state)}` }, res)
  for (let i = 0; i < 50 && login.status().status !== 'ready' && login.status().status !== 'error'; i++) await new Promise(r => setImmediate(r))
  assert.equal(login.status().status, 'ready', JSON.stringify(login.status()))
  assert.equal(server.closed, true, 'the callback listener must be closed after the code is captured')
  assert.equal(tokens.length, 1)
  assert.equal(tokens[0].accessToken, 'A')
  assert.equal(tokens[0].appKey, 'FAKE_APP_KEY')
  assert.equal(tokens[0].authGrantedAt, new Date(NOW).toISOString(), 'the first grant time is recorded for the 7-day deadline')
  await login.dispose()
})

test('a callback with a foreign state is rejected and never exchanged', async () => {
  const http = fakeHttps()
  const exchanges = []
  const login = createSchwabLogin({
    https: http,
    tls: fakeTls,
    spawn: () => ({ unref() {} }),
    getCredentials: () => ({ appKey: 'FAKE_APP_KEY', appSecret: 'FAKE_APP_SECRET' }),
    onToken: () => { throw new Error('must not be called') },
    now: () => NOW,
    deps: { request: async (url) => { exchanges.push(url); return { access_token: 'A', expires_in: 1800 } } },
    timeoutMs: 5000,
    sleep: () => new Promise(resolve => setImmediate(resolve)),
  })
  await login.start()
  const server = http.created[0]
  const res = fakeResponse()
  server.emit('request', { url: '/callback?code=CODE_FORGED&state=not-the-session-state' }, res)
  for (let i = 0; i < 50 && !['error', 'ready', 'timeout'].includes(login.status().status); i++) await new Promise(r => setImmediate(r))
  assert.equal(login.status().status, 'error')
  assert.match(login.status().message, /state/)
  assert.equal(exchanges.length, 0, 'a forged callback must never reach the token endpoint')
  await login.dispose()
})

test('the listener is not left running when the port is taken, and the error names the fixed callback', async () => {
  const http = fakeHttps()
  const occupied = http.createServer(() => {})
  occupied.listen(8432, '127.0.0.1', () => {})
  const login = createSchwabLogin({
    https: http,
    tls: fakeTls,
    spawn: () => ({ unref() {} }),
    getCredentials: () => ({ appKey: 'K', appSecret: 'S' }),
    onToken: () => {},
    timeoutMs: 5000,
    sleep: () => new Promise(resolve => setImmediate(resolve)),
  })
  await login.start()
  for (let i = 0; i < 50 && !['error', 'ready', 'timeout'].includes(login.status().status); i++) await new Promise(r => setImmediate(r))
  assert.equal(login.status().status, 'error')
  assert.match(login.status().message, /8432/)
  assert.match(login.status().message, /127\.0\.0\.1:8432\/callback/)
  await login.dispose()
})

test('missing App Key/Secret fails before the listener opens', async () => {
  const http = fakeHttps()
  const login = createSchwabLogin({
    https: http,
    tls: fakeTls,
    spawn: () => ({ unref() {} }),
    getCredentials: () => ({}),
    onToken: () => {},
    timeoutMs: 5000,
    sleep: () => new Promise(resolve => setImmediate(resolve)),
  })
  await login.start()
  for (let i = 0; i < 50 && !['error', 'ready', 'timeout'].includes(login.status().status); i++) await new Promise(r => setImmediate(r))
  assert.equal(login.status().status, 'error')
  assert.match(login.status().message, /App Key/)
  assert.equal(http.created.length, 0, 'no listener is opened without credentials')
  await login.dispose()
})

test('the credential allowlist covers every Schwab field and nothing else', () => {
  // validateCredentials 只放行白名单字段；App Key/Secret 是否「成对」由授权路由校验，
  // 保证不会把新钥匙配旧令牌写进已有授权（那会让下一次续期必然 invalid_client）。
  const allowed = ['appKey', 'appSecret', 'accessToken', 'refreshToken', 'clientId', 'authGrantedAt', 'accessExpiresAt']
  for (const field of allowed) assert.doesNotThrow(() => validateCredentials('schwab', { [field]: 'x' }), field)
  assert.throws(() => validateCredentials('schwab', { password: 'not-allowed' }), /认证字段不支持/)
  assert.throws(() => validateCredentials('schwab', { cookie: 'nope' }), /认证字段不支持/)
  // 令牌写回与授权落地都构造在同一白名单内。
  assert.doesNotThrow(() => validateCredentials('schwab', { appKey: 'K', appSecret: 'S', accessToken: 'A', refreshToken: 'R', authGrantedAt: 'x', accessExpiresAt: 'y', clientId: 'c' }))
})

// ---- registry wiring ----

test('the registry entry wires Schwab as its own connector with the futu/tiger refresh pattern', async () => {
  const entry = getConnector('schwab')
  assert.ok(entry, 'schwab must be a first-class connector')
  assert.equal(entry.label, '嘉信理财')
  assert.equal(entry.defaultTransport, 'native')
  assert.equal(entry.accountIdField, 'brokerAccountId')
  assert.equal(entry.connectCurrency({}, { currency: 'USD' }, 'CNY'), 'USD')
  // ib 条目不受影响：schwab 不是 ib 的传输通道。
  assert.deepEqual(Object.keys(getConnector('ib').transports).sort(), ['flex', 'native'])
  const native = entry.transports.native
  assert.equal(typeof native.listAccounts, 'function')
  assert.equal(typeof native.fetchSnapshot, 'function')
  assert.equal(typeof native.fetchHistory, 'function')
  assert.equal(typeof native.auth.validate, 'function')
  assert.equal(typeof native.auth.refresh, 'function')
  assert.equal(typeof native.auth.tokenFields, 'function')
  assert.equal(typeof native.auth.needsRefresh, 'function')
  assert.equal(typeof native.auth.historyGuard, 'function')
  // 指纹含 appKey（应用身份）但不含令牌：重新授权不会让已导入账户变成新来源。
  assert.deepEqual(entry.fingerprintParts({ brokerAccountId: '12345678' }, { appKey: 'K1', accessToken: 'A' }), ['schwab', '12345678', '', '', '', '', 'K1'])
  assert.deepEqual(entry.fingerprintParts({ brokerAccountId: '12345678' }, { appKey: 'K2' }), ['schwab', '12345678', '', '', '', '', 'K2'])
  // validate：缺应用钥匙 / 缺令牌都有明确文案。
  assert.match(native.auth.validate({}), /App Key/)
  assert.match(native.auth.validate({ appKey: 'K', appSecret: 'S' }), /授权/)
  assert.equal(native.auth.validate({ appKey: 'K', appSecret: 'S', accessToken: 'A', refreshToken: 'R' }), null)
  assert.match(native.auth.historyGuard({}), /未授权/)
  assert.equal(native.auth.historyGuard({ accessToken: 'A', refreshToken: 'R' }), null)
  // 主动续期与硬过期判定按 7 天/30 分钟口径接线（sync.mjs 的 list() 与 withAuthRefresh 依赖它们）。
  assert.equal(native.auth.needsRefresh({ refreshToken: 'R', accessToken: 'A', authGrantedAt: new Date(Date.now()).toISOString(), accessExpiresAt: new Date(Date.now() + 20 * 60000).toISOString() }), false)
  assert.equal(native.auth.needsRefresh({ refreshToken: 'R', accessToken: 'A', authGrantedAt: new Date(Date.now()).toISOString(), accessExpiresAt: new Date(Date.now() + 60000).toISOString() }), true)
  const eightDaysAgo = new Date(Date.now() - 8 * 86400000).toISOString()
  assert.equal(native.auth.expired({ refreshToken: 'R', authGrantedAt: eightDaysAgo }), true, 'a refresh token past 7 days must surface needsReauth before any sync')
  assert.equal(native.auth.expired({ refreshToken: 'R', authGrantedAt: new Date().toISOString() }), false)
  assert.equal(native.auth.expired({}), false, 'no grant time → not judged expired locally')
  // 7 天已满时续期直接给出命中 isAuthFailure 的文案，且不发请求。
  await assert.rejects(
    native.auth.refresh({ refreshToken: 'R', secrets: { refreshToken: 'R', authGrantedAt: eightDaysAgo, appKey: 'K', appSecret: 'S' } }),
    (error) => { assert.equal(isAuthFailure(error.message), true, error.message); return true },
  )
})
