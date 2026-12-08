// 且慢 / 盈米 MCP adapter (Streamable HTTP, read-only).
// Docs: https://qieman.com/mcp/mcp-market
//   OAuth endpoint  https://stargate-partner.yingmi.com/mcp/v2/oauth/qieman
//   API key endpoint https://stargate.yingmi.com/mcp/v2   header x-api-key
// The API key is long-lived (applied once at ai.yingmi.com); no refresh needed.
//
// 且慢 is a fund/投顾 platform, so this is a snapshot-only source: funds under one
// account, no trade ledger. The MCP tool names are resolved at runtime because the
// market exposes Chinese names while the docs list the English function names.
import { createHash, randomBytes } from 'node:crypto'
import { createMcpHttpClient, mcpAuthHeaders, pickTool } from './mcp-http.mjs'
import { infoWarning } from './snapshot-schema.mjs'

export const QIEMAN_DEFAULT_ENDPOINT = 'https://stargate.yingmi.com/mcp/v2'
export const QIEMAN_OAUTH_ENDPOINT = 'https://stargate-partner.yingmi.com/mcp/v2/oauth/qieman'

const ACCOUNT_TOOLS = ['GetUserAccountsAndProducts', 'get_user_accounts_and_products']
const FUND_DETAIL_TOOLS = ['GetUserM4FundDetail', 'get_user_m4_fund_detail']
const ASSET_TREE_TOOLS = ['GetUserAssetTree', 'get_user_asset_tree']
const ASSET_ANALYSIS_TOOLS = ['GetUserAssetAnalysis', 'get_user_asset_analysis']

const CODE_FIELDS = ['fundCode', 'fund_code', 'fundcode', 'code', 'productCode', 'product_code', 'symbol']
const NAME_FIELDS = ['fundName', 'fund_name', 'productName', 'product_name', 'name', 'shortName']
const SHARE_FIELDS = ['staticShare', 'holdShare', 'holdShares', 'hold_shares', 'shares', 'share', 'totalShare', 'totalShares', 'quantity', 'holdQuantity', 'units', 'holdUnits']
const AMOUNT_FIELDS = ['staticShareAsset', 'holdAmount', 'hold_amount', 'amount', 'marketValue', 'market_value', 'assetAmount', 'asset_amount', 'totalAmount', 'totalAsset', 'value', 'holdValue']
const PROFIT_FIELDS = ['holdingProfit', 'holdProfit', 'hold_profit', 'profit', 'totalProfit', 'total_profit', 'accumProfit', 'accumulatedProfit', 'income', 'holdIncome']
const NAV_FIELDS = ['nav', 'netValue', 'net_value', 'unitNav', 'unit_nav', 'unitNetValue', 'latestNav', 'price']
const CURRENCY_FIELDS = ['currency', 'currencyCode', 'currency_code']
const TOTAL_FIELDS = ['totalAsset', 'total_asset', 'totalAssets', 'totalAmount', 'assetAmount', 'netAsset', 'netAssets', 'totalValue', 'total_value']
const DAY_PROFIT_FIELDS = ['latestDailyProfit', 'dayProfit', 'day_profit', 'todayProfit', 'today_profit', 'dailyProfit']
const ACCOUNT_ID_FIELDS = ['serviceAccountId', 'accountId', 'account_id', 'id', 'nodeId']
const ACCOUNT_NAME_FIELDS = ['accountName', 'account_name', 'assetName', 'name']
const NESTED_ROW_KEYS = ['fund', 'fundInfo', 'fund_info', 'product', 'productInfo', 'product_info', 'asset', 'item']

const fail = (message) => { throw new Error(message) }
const MAX_DEPTH = 12

function text(value) {
  if (value == null) return null
  const s = String(value).trim()
  return s ? s : null
}

function number(value) {
  if (value == null) return null
  if (typeof value === 'object') {
    // Some responses wrap scalars: { value: 12.3 } or { amount: '12.3' }.
    for (const key of ['value', 'amount', 'num', 'val']) if (value[key] != null) return number(value[key])
    return null
  }
  const raw = String(value).trim().replace(/[,%¥$元份]/g, '')
  if (!raw) return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

function pick(row, fields) {
  for (const field of fields) {
    if (row && Object.prototype.hasOwnProperty.call(row, field)) {
      const value = row[field]
      if (value !== null && value !== undefined && value !== '') return value
    }
  }
  return null
}

/** Flatten one level of common wrappers so field lookup works on either shape. */
function flatten(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row
  let out = row
  for (const key of NESTED_ROW_KEYS) {
    const nested = row[key]
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) out = { ...nested, ...out }
  }
  return out
}

/** Visit every array inside a response, at most MAX_DEPTH deep. */
function eachArray(value, visit, depth = 0) {
  if (value == null || depth > MAX_DEPTH) return
  if (Array.isArray(value)) {
    if (value.length) visit(value)
    for (const item of value) eachArray(item, visit, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  for (const child of Object.values(value)) eachArray(child, visit, depth + 1)
}

function looksLikeFund(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false
  const flat = flatten(row)
  return !!text(pick(flat, CODE_FIELDS)) && (
    number(pick(flat, SHARE_FIELDS)) !== null ||
    number(pick(flat, AMOUNT_FIELDS)) !== null ||
    number(pick(flat, NAV_FIELDS)) !== null
  )
}

function collectFundRows(payload) {
  const rows = []
  eachArray(payload, (list) => {
    for (const item of list) if (looksLikeFund(item)) rows.push(flatten(item))
  })
  return rows
}

/** Find the largest plausible total asset value in the response tree. */
function findTotalAsset(payload) {
  let best = null
  const walk = (value, depth) => {
    if (value == null || depth > MAX_DEPTH) return
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return }
    if (typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (TOTAL_FIELDS.includes(key)) {
        const n = number(child)
        if (n !== null && n >= 0 && (best === null || n > best)) best = n
      }
      walk(child, depth + 1)
    }
  }
  walk(payload, 0)
  return best
}

function findDayProfit(payload) {
  let total = 0, found = false
  const walk = (value, depth) => {
    if (value == null || depth > MAX_DEPTH) return
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return }
    if (typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (DAY_PROFIT_FIELDS.includes(key)) {
        const n = number(child)
        if (n !== null) { total += n; found = true }
      }
      walk(child, depth + 1)
    }
  }
  walk(payload, 0)
  return found ? total : null
}

function createClient(source, secrets, signal, deps) {
  // API keys reach the research platform only; account tools live behind the
  // OAuth endpoint. An explicit mcpEndpoint always wins.
  const endpoint = source?.mcpEndpoint || (secrets.apiKey ? QIEMAN_DEFAULT_ENDPOINT : QIEMAN_OAUTH_ENDPOINT)
  const auth = mcpAuthHeaders({ apiKey: secrets.apiKey, bearerToken: secrets.bearerToken })
  return createMcpHttpClient({ endpoint, headers: auth, signal, deps })
}

async function resolveTool(mcp, candidates, label, warnings) {
  const tools = await mcp.listTools()
  const found = pickTool(tools, candidates)
  if (found) return found.name
  const available = tools.map((t) => t?.name).filter(Boolean).slice(0, 12).join(', ')
  warnings.push(`且慢 MCP 未找到「${label}」工具；账户可能未开通该权限。可用工具：${available || '无'}`)
  return null
}

async function callWithArgs(mcp, tool, argsCandidates) {
  let lastError = null
  for (const args of argsCandidates) {
    try { return await mcp.call(tool, args) } catch (error) {
      lastError = error
      // Only parameter/argument errors are worth retrying with another shape.
      if (!/参数|parameter|argument|missing|required|invalid/i.test(String(error?.message || error))) throw error
    }
  }
  throw lastError
}

const authError = (error) => /认证|授权|401|403|expired|unauthor/i.test(String(error?.message || error))

/** Read one tool; a non-auth failure degrades coverage instead of dropping the snapshot. */
async function readTool(mcp, tool, argsCandidates, code, warnings) {
  try {
    return { payload: await callWithArgs(mcp, tool, argsCandidates), ok: true }
  } catch (error) {
    if (authError(error)) throw error
    warnings.push(`${code}:${String(error?.message || error)}`)
    return { payload: null, ok: false }
  }
}

function fundRowToHolding(row, warnings) {
  const code = text(pick(row, CODE_FIELDS))
  if (!code) return { holding: null }
  const name = text(pick(row, NAME_FIELDS)) || code
  const currency = (text(pick(row, CURRENCY_FIELDS)) || 'CNY').toUpperCase()
  let shares = number(pick(row, SHARE_FIELDS))
  let amount = number(pick(row, AMOUNT_FIELDS))
  let profit = number(pick(row, PROFIT_FIELDS))
  let nav = number(pick(row, NAV_FIELDS))

  if ((shares === null || shares <= 0) && amount !== null && nav !== null && nav > 0) shares = amount / nav
  // 零份额是已清仓的正常状态（不影响覆盖，info）；份额缺失是真的看不到仓位规模（degraded）。
  if (shares === null) { warnings.push(`QIEMAN_MISSING_SHARES:${code} 份额缺失，已跳过`); return { holding: null } }
  if (!(shares > 0)) { warnings.push(infoWarning('QIEMAN_ZERO_SHARES', `QIEMAN_ZERO_SHARES:${code} 份额为 0，视为已清仓`)); return { holding: null } }
  if (nav === null && amount !== null) nav = amount / shares
  if (nav !== null && !(nav > 0)) nav = null

  // 未知成本保留为 null，不伪造、也不跳过该行。
  let avgCost = null
  if (amount !== null && profit !== null) avgCost = (amount - profit) / shares

  return {
    holding: {
      symbol: code,
      name,
      market: 'FUND',
      assetClass: 'fund',
      currency,
      qty: shares,
      avgCost,
      manualPrice: nav,
      externalId: code,
    },
  }
}

/** Account catalogue: root account plus the 且慢 sub-accounts (四笔钱/盈米宝). */
function accountCatalog(payload) {
  const data = payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? payload.data : payload
  const root = data?.rootAccount && typeof data.rootAccount === 'object' ? data.rootAccount : null
  const subAccounts = Array.isArray(data?.subAccounts) ? data.subAccounts : []
  const accounts = [{
    id: 'main',
    name: text(pick(root || {}, ACCOUNT_NAME_FIELDS)) || '且慢总账户',
    currency: 'CNY',
    broker: '且慢',
  }]
  const byName = new Map()
  for (const sub of subAccounts) {
    const id = text(pick(sub, ACCOUNT_ID_FIELDS))
    if (!id) continue
    const name = text(pick(sub, ACCOUNT_NAME_FIELDS)) || id
    byName.set(id, name)
    accounts.push({ id, name, currency: 'CNY', broker: '且慢', accountType: text(pick(sub, ['accountType', 'account_type'])) || null })
  }
  return { accounts, subAccounts, byName }
}

export async function listQiemanAccounts(source, secrets, signal, deps = {}) {
  const mcp = createClient(source, secrets, signal, deps)
  try {
    const warnings = []
    // tools/list doubles as the credential check; a bad key fails here loudly.
    const tool = await resolveTool(mcp, ACCOUNT_TOOLS, '获取账户与产品清单', warnings)
    if (!tool) return { accounts: [{ id: 'main', name: '且慢总账户', currency: 'CNY' }], warnings }
    let payload
    try { payload = await callWithArgs(mcp, tool, [{}, { accountId: 'main' }]) } catch (error) {
      if (/认证|授权|401|403|expired|unauthor/i.test(String(error?.message || error))) throw error
      warnings.push('且慢账户清单接口返回错误：' + String(error?.message || error))
      return { accounts: [{ id: 'main', name: '且慢总账户', currency: 'CNY' }], warnings }
    }
    const catalog = accountCatalog(payload)
    return { accounts: catalog.accounts, warnings }
  } finally { await mcp.dispose() }
}

/** Flatten one sub-account's strategies into fund rows (tree shape). */
function accountFundRows(tree, subName) {
  const data = tree?.data && typeof tree.data === 'object' && !Array.isArray(tree.data) ? tree.data : tree
  const nodes = Array.isArray(data?.accounts) ? data.accounts : []
  const node = nodes.find((entry) => text(pick(entry || {}, ACCOUNT_NAME_FIELDS)) === subName)
  if (!node) return { rows: [], total: null }
  const rows = []
  for (const strategy of Array.isArray(node.strategies) ? node.strategies : []) {
    for (const fund of Array.isArray(strategy?.funds) ? strategy.funds : []) {
      if (fund && typeof fund === 'object') rows.push(fund)
    }
  }
  return { rows, total: number(node.totalAsset) }
}

export async function fetchQiemanSnapshot(source, secrets, signal, deps = {}) {
  const mcp = createClient(source, secrets, signal, deps)
  try {
    const warnings = []
    const target = String(source?.brokerAccountId || 'main')
    const isSubAccount = target !== 'main'
    const accountTool = await resolveTool(mcp, ACCOUNT_TOOLS, '获取账户与产品清单', warnings)
    const fundTool = await resolveTool(mcp, FUND_DETAIL_TOOLS, '查看四笔钱持仓明细', warnings)
    const treeTool = await resolveTool(mcp, ASSET_TREE_TOOLS, '获取用户资产树', warnings)
    const analysisTool = await resolveTool(mcp, ASSET_ANALYSIS_TOOLS, '获取资产分析结果', warnings)
    if (!fundTool && !treeTool) fail('且慢 MCP 没有提供持仓读取工具，请确认授权包含「账户与资产」权限')

    let payload = null, rows = [], accountTotal = null
    // v2 分段覆盖：且慢只有基金资产，没有现金段。缺净值/缺成本只影响展示，不影响覆盖。
    const coverage = { fund: 'full' }
    if (isSubAccount) {
      // A single 且慢 sub-account only exists in the asset tree (accounts -> strategies -> funds).
      if (!accountTool || !treeTool) fail('读取且慢子账户需要「账户与产品清单」与「资产树」工具，请重新授权')
      const catalog = accountCatalog(await callWithArgs(mcp, accountTool, [{}]))
      const subName = catalog.byName.get(target)
      if (!subName) fail('所选且慢子账户不在当前授权账号中，请重新读取来源账户')
      const read = await readTool(mcp, treeTool, [{}], 'QIEMAN_ASSET_TREE_UNAVAILABLE', warnings)
      if (read.ok) {
        const flat = accountFundRows(read.payload, subName)
        rows = flat.rows
        accountTotal = flat.total
        payload = read.payload
        if (!rows.length) warnings.push(`QIEMAN_SUB_ACCOUNT_EMPTY:${subName}`)
        // 成本未知只影响收益展示口径（v2.1 起缺成本行照常入库），基金份额本身是完整的：info。
        if (rows.length) warnings.push(infoWarning('QIEMAN_SUB_ACCOUNT_COST_UNAVAILABLE', '且慢子账户视图不含成本与收益，成本未知，收益显示为空；总账户视图才有完整成本'))
      } else {
        coverage.fund = 'failed'
      }
    } else {
      if (fundTool) {
        const read = await readTool(mcp, fundTool, [{}, { accountId: 'main' }], 'QIEMAN_FUND_DETAIL_UNAVAILABLE', warnings)
        payload = read.payload
        rows = payload ? collectFundRows(payload) : []
        if (!read.ok) coverage.fund = 'failed'
      } else {
        // 主持仓工具缺失，只能用降级的资产树视图。
        coverage.fund = 'failed'
      }
      if (treeTool) {
        const read = await readTool(mcp, treeTool, [{}], 'QIEMAN_ASSET_TREE_UNAVAILABLE', warnings)
        if (read.ok) {
          payload = payload ? [payload, read.payload] : read.payload
          if (!rows.length) rows = collectFundRows(read.payload)
        } else {
          coverage.fund = 'failed'
        }
      }
      if (!rows.length && analysisTool) {
        const read = await readTool(mcp, analysisTool, [{}], 'QIEMAN_ASSET_ANALYSIS_UNAVAILABLE', warnings)
        if (read.ok) {
          const analyzed = collectFundRows(read.payload)
          if (analyzed.length) rows = analyzed
          else warnings.push('且慢资产分析接口没有返回可识别的基金持仓')
        } else {
          coverage.fund = 'failed'
        }
      }
    }

    const seen = new Set()
    const holdings = []
    for (const row of rows) {
      const { holding } = fundRowToHolding(row, warnings)
      if (!holding) continue
      const key = holding.symbol + ':' + holding.currency
      if (seen.has(key)) continue
      seen.add(key)
      holdings.push(holding)
    }
    if (!holdings.length) fail('且慢 MCP 没有返回任何基金持仓；请确认账户内有资产且授权包含「账户与资产」权限')

    const reportedTotal = isSubAccount ? accountTotal : findTotalAsset(payload)
    // 未知成本（avgCost null）不参与成本/盈亏计算，避免把市值整段算成收益。
    const priceOf = (h) => h.manualPrice != null ? h.manualPrice : h.avgCost
    const holdingsTotal = holdings.reduce((sum, h) => {
      const price = priceOf(h)
      return price == null ? sum : sum + price * h.qty
    }, 0)
    const totalAsset = reportedTotal ?? (holdingsTotal || null)
    const dayProfit = findDayProfit(payload)
    const holdingProfit = holdings.reduce((sum, h) => {
      if (h.avgCost == null) return sum
      const price = priceOf(h)
      return sum + (price - h.avgCost) * h.qty
    }, 0)
    const sourceTotals = {}
    if (totalAsset !== null) sourceTotals.totalAsset = totalAsset
    if (holdingProfit) sourceTotals.holdingProfit = holdingProfit
    if (dayProfit !== null) sourceTotals.dayProfit = dayProfit

    // 且慢 tracks fund shares, not a cash account; 盈米宝 is itself a fund product.
    if (holdings.some((h) => h.manualPrice == null)) warnings.push(infoWarning('PRICE_UNAVAILABLE', '部分基金缺少最新净值，按要求成本暂估'))

    return {
      holdings,
      coverage,
      warnings,
      queriedAt: new Date(deps.now?.() ?? Date.now()).toISOString(),
      uploadedAt: null,
      quoteDate: null,
      ...(Object.keys(sourceTotals).length ? { sourceTotals } : {}),
    }
  } finally { await mcp.dispose() }
}

/** 且慢 MCP exposes no per-trade ledger; history must come from statement files. */
export async function fetchQiemanHistory() {
  fail('且慢 MCP 不提供逐笔交易流水，请使用账单文件补录历史记录')
}

export function qiemanMcpFingerprintPart(secrets = {}) {
  const value = String(secrets.apiKey || secrets.bearerToken || '')
  return value ? createHash('sha256').update(value).digest('hex').slice(0, 16) : ''
}

// ---------- OAuth (the only route to 账户与资产 tools; long-lived via refresh token) ----------
// Authorization server metadata: https://stargate-partner.yingmi.com/.well-known/openid-configuration
// Protected resource scopes: oapqieman:level1 (research) / level2 (账户与资产) / level3.
export const QIEMAN_OAUTH_ISSUER = 'https://stargate-partner.yingmi.com'
export const QIEMAN_OAUTH_SCOPES = 'openid offline_access oapqieman:level1 oapqieman:level2'
const OAUTH_REGISTER_URL = QIEMAN_OAUTH_ISSUER + '/oauth/register'
const OAUTH_AUTHORIZE_URL = QIEMAN_OAUTH_ISSUER + '/oauth/authorize'
const OAUTH_TOKEN_URL = QIEMAN_OAUTH_ISSUER + '/oauth/token'

function base64url(buffer) { return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') }

export function createQiemanPkce() {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge, method: 'S256' }
}

export async function registerQiemanClient({ redirectUri, clientName = 'dsh-wealth', signal, deps = {} } = {}) {
  const fetchImpl = deps.fetch || globalThis.fetch
  const response = await fetchImpl(OAUTH_REGISTER_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [String(redirectUri || '').trim() || fail('redirect_uri is required')],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: QIEMAN_OAUTH_SCOPES,
    }),
    signal,
    redirect: 'error',
  })
  if (!response.ok) fail('盈米客户端注册失败：HTTP ' + response.status)
  const data = await response.json().catch(() => null)
  if (!data?.client_id) fail('盈米客户端注册失败：响应缺少 client_id')
  return { clientId: data.client_id, scope: data.scope || QIEMAN_OAUTH_SCOPES }
}

export function buildQiemanAuthorizeUrl({ clientId, redirectUri, challenge, state } = {}) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: QIEMAN_OAUTH_SCOPES,
    resource: QIEMAN_OAUTH_ENDPOINT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  if (state) params.set('state', String(state))
  return OAUTH_AUTHORIZE_URL + '?' + params.toString()
}

async function oauthToken(params, signal, deps) {
  const fetchImpl = deps.fetch || globalThis.fetch
  const response = await fetchImpl(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
    signal,
    redirect: 'error',
  })
  const raw = await response.text()
  let data
  try { data = JSON.parse(raw) } catch { data = null }
  if (!response.ok) {
    const detail = data?.error_description || data?.error || ('HTTP ' + response.status)
    fail('盈米 Token 请求失败：' + detail)
  }
  if (!data?.access_token) fail('盈米 Token 响应缺少 access_token')
  return { accessToken: data.access_token, refreshToken: data.refresh_token || null, expiresIn: Number(data.expires_in) || null, scope: data.scope || QIEMAN_OAUTH_SCOPES }
}

export async function exchangeQiemanCode({ code, clientId, redirectUri, verifier, signal, deps = {} } = {}) {
  return oauthToken({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    resource: QIEMAN_OAUTH_ENDPOINT,
  }, signal, deps)
}

export async function refreshQiemanToken({ refreshToken, clientId, signal, deps = {} } = {}) {
  return oauthToken({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, resource: QIEMAN_OAUTH_ENDPOINT }, signal, deps)
}
