// Read-only MCP entry for agents, mounted by the standalone service at /mcp.
//
// Transport: Streamable HTTP on the same loopback port and the same bearer token as
// the rest of the service. Chosen over stdio because the MCP then has no second
// long-lived process to keep alive or authenticate: one core, one port, one token,
// and the later "revocable fine-grained authorization" can live at this one place.
//
// Tools are read-only and mirror the existing HTTP endpoints (no write ops): state /
// summary / analysis / digest. Since refresh-on-read, each read first refreshes stale
// sources through the same hook as the HTTP routes (router.refresh) and the responses
// gain freshness/refreshed alongside the unchanged ledger/summary/analysis fields.
// Default is fast: return the local ledger at once and pull stale sources in the
// background; pass { fresh: true } (alias { wait: true }) to wait for the pull to finish.
//
// state is compact by default: it returns only a normalized summary (holdings, account
// briefs, metrics) — never historyEvents / trades / instruments, which are the bulk of a
// real ledger (multi-MB). Full detail is opt-in via full:true (byte-for-byte the old
// shape) or include:['trades'|'history'|'instruments']; accounts:[ids] narrows the scope.
// The HTTP /portfolio/api/state keeps returning the full ledger unchanged (the UI needs it).
//
// 对外接入（agent key）：handler 的第三个参数是可选的 auth 上下文——service.token 走 owner
// 全量路径（auth 为 null，行为与从前逐字节一致）；agent key 走受限路径：scopes 决定
// tools/list 透出哪些工具、tools/call 拒绝范围外的工具；accountFilter 由服务端强制
// （请求里的 accounts 与 key 的过滤取交集，full:true 也只在过滤后的账本里展开），
// 并把每次 tools/call 写进 mcp-audit（keyName / 工具 / 账户范围 / 回环或局域网）。
import { readFileSync } from 'node:fs'
import { load, summarize, resolveFxRate, adjustmentSum } from './store.mjs'
import { analyze, scopeLedger } from './analytics.mjs'
import { buildDigest } from './digest.mjs'
import { valuationPrice } from './quotes.mjs'
import { MCP_TOOLS } from './mcp-keys.mjs'
import { appendMcpRequest, summarizeResult } from './mcp-request-log.mjs'

const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version } catch { return '0.0.0' }
})()

const DEFAULT_PROTOCOL = '2025-06-18'

// 三个读工具的「显式等刷新」入参：fresh（或 wait）为 true 时读前刷新会等拉取完成再返回最新口径；
// 默认 false=秒回（立即返回本地账本，后台异步拉）。digest 始终后台、不等待，故不加此入参。
const FRESH_PROP = { fresh: { type: 'boolean', description: 'true=等读前刷新拉取完成再返回最新口径（最多 20s）；默认 false=秒回、后台拉取' }, wait: { type: 'boolean', description: 'fresh 的别名，二者取其一即可' } }

const TOOLS = [
  {
    name: 'state',
    description: '账本紧凑摘要（默认）：summary + holdings（归一化持仓）+ accountsBrief + metrics（总资产/成本/浮动盈亏/近7天变化/配置占比），不含流水与标的明细，体积极小。可选参数：full:true 返回与 /portfolio/api/state 一致的完整 ledger（旧行为）；accounts:[id] 限定账户范围；include:[\'trades\'|\'history\'|\'instruments\'] 在紧凑模式下附带指定明细（默认都不带）。默认秒回，fresh=true 时等刷新完成。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        full: { type: 'boolean', description: 'true=返回完整账本（与旧版一致）；默认 false=紧凑摘要' },
        accounts: { type: 'array', items: { type: 'string' }, description: '仅包含这些账户 id 的数据' },
        include: { type: 'array', items: { type: 'string', enum: ['trades', 'history', 'instruments'] }, description: '紧凑模式下附带指定明细；默认都不带' },
        ...FRESH_PROP,
      },
      additionalProperties: false,
    },
  },
  { name: 'summary', description: '按基准币种计价的持仓/资产汇总（与 api/state 的 summary 一致，只读）；默认秒回，fresh=true 时等刷新完成', inputSchema: { type: 'object', properties: { ...FRESH_PROP }, additionalProperties: false } },
  { name: 'analysis', description: '组合分析（TWR/XIRR/回撤/资金流等）；accounts 可限定账户范围（与 api/analysis 一致，只读）；默认秒回，fresh=true 时等刷新完成', inputSchema: { type: 'object', properties: { accounts: { type: 'array', items: { type: 'string' } }, ...FRESH_PROP }, additionalProperties: false } },
  { name: 'digest', description: '每日摘要：净资产、近期账单、数据提醒；days 1-30 默认 7（与 api/digest 一致，只读）；始终后台刷新、不等待', inputSchema: { type: 'object', properties: { days: { type: 'integer' } }, additionalProperties: false } },
]

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0, settled = false
    const chunks = []
    const fail = (e) => { if (settled) return; settled = true; reject(e) }
    req.on('data', (c) => { if (settled) return; size += c.length; if (size > limit) { fail(new Error('请求体过大')); req.destroy(); return } chunks.push(c) })
    req.on('end', () => { if (settled) return; settled = true; resolve(Buffer.concat(chunks).toString('utf8')) })
    req.on('error', fail)
    req.on('aborted', () => fail(new Error('请求已中断')))
  })
}

// 读前刷新的兜底口径：路由没挂 refresh（极端情况）或刷新本身抛错时，
// 只读路径照常返回本地账本——刷新永远不能阻断读。
const NO_REFRESH = Object.freeze({ freshness: Object.freeze([]), refreshed: Object.freeze([]) })
async function readRefresh(router, wait) {
  try { return (await router?.refresh?.ensureFresh?.({ wait })) || NO_REFRESH } catch { return NO_REFRESH }
}

const round2 = (n) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(2)) : null)

// 归一化持仓：把 holdings + instruments 压成一行可读的持仓，价格口径与账本估值一致
// （valuationPrice：手填 > 行情 > 券商快照 > 平均成本）。币种、原币市值与基准币市值都带上，
// 让 agent 不必再拉 instruments / 自己算汇率。纯函数、只读。
function buildHoldings(db, { accounts = [], includeInstruments = false } = {}) {
  const base = db.baseCurrency || 'CNY'
  const scope = new Set(accounts)
  const inScope = (accountId) => !scope.size || scope.has(accountId)
  const instruments = new Map((db.instruments || []).map((i) => [i.id, i]))
  const accountsById = new Map((db.accounts || []).map((a) => [a.id, a]))
  return (db.holdings || [])
    .filter((h) => inScope(String(h.accountId)))
    .map((h) => {
      const ins = instruments.get(h.instrumentId) || null
      const cur = h.currency || ins?.currency || base
      // 与 summarize 同一折算率解析：行内 fxRateToBase 优先于手工表（SEK 负现金等无手工汇率的行按行内纳入）
      const rate = resolveFxRate(db, h, cur)
      const price = valuationPrice(h) ?? null
      const hasCost = h.avgCost != null
      const value = price != null ? h.qty * price : null
      const cost = hasCost ? h.qty * h.avgCost : null
      const pnl = value != null && cost != null ? value - cost : null
      const priceSource = h.manualPrice != null ? 'manual' : h.quotePrice != null ? 'quote' : h.sourcePrice != null ? 'source' : hasCost ? 'avgCost' : null
      const row = {
        accountId: h.accountId, accountName: accountsById.get(h.accountId)?.name || null,
        instrumentId: h.instrumentId, symbol: ins?.symbol ?? null, name: ins?.name ?? null,
        market: ins?.market ?? null, assetClass: ins?.assetClass ?? null, currency: cur,
        qty: h.qty, avgCost: hasCost ? h.avgCost : null, price, priceSource,
        value: round2(value), cost: round2(cost), pnl: round2(pnl),
        valueBase: value != null && rate != null ? round2(value * rate) : null,
        pnlBase: pnl != null && rate != null ? round2(pnl * rate) : null,
      }
      if (includeInstruments && ins) row.instrument = ins // 显式要求时才带整条标的信息
      return row
    })
}

// 账户简报：id/name/type/币种/是否合并 + 该账户的基准币市值/成本/盈亏，够 agent 定位账户即可。
function buildAccountsBrief(db) {
  const base = db.baseCurrency || 'CNY'
  const instruments = new Map((db.instruments || []).map((i) => [i.id, i]))
  const valueByAccount = new Map()
  for (const h of db.holdings || []) {
    const ins = instruments.get(h.instrumentId)
    const cur = h.currency || ins?.currency || base
    const rate = resolveFxRate(db, h, cur)
    const price = valuationPrice(h)
    const agg = valueByAccount.get(h.accountId) || { valueBase: 0, costBase: 0, pnlBase: 0, grossValueBase: 0, cashValueBase: 0, marginDebtBase: 0, marginDebtByCurrency: {}, holdings: 0 }
    if (price != null && rate != null) {
      const v = h.qty * price * rate
      agg.valueBase += v; agg.holdings++
      // 与 summarize() 同口径拆分：毛市值只含非现金行，负现金（融资负债）单列 marginDebt，
      // marginDebtByCurrency 是各币种负现金的原额（qty 本身即金额，单价为 1）。
      const isCash = String(ins?.assetClass ?? '').toLowerCase() === 'cash'
      if (isCash) {
        agg.cashValueBase += v
        if (h.qty < 0) {
          agg.marginDebtBase += v
          agg.marginDebtByCurrency[cur] = (agg.marginDebtByCurrency[cur] || 0) + h.qty
        }
      } else agg.grossValueBase += v
      if (h.avgCost != null) { const c = h.qty * h.avgCost * rate; agg.costBase += c; agg.pnlBase += v - c }
    }
    valueByAccount.set(h.accountId, agg)
  }
  return (db.accounts || []).map((a) => {
    const agg = valueByAccount.get(a.id) || { valueBase: 0, costBase: 0, pnlBase: 0, grossValueBase: 0, cashValueBase: 0, marginDebtBase: 0, marginDebtByCurrency: {}, holdings: 0 }
    return {
      id: a.id, name: a.name, type: a.type || null, currency: a.currency || base,
      includeInAggregate: a.includeInAggregate !== false, archived: !!a.archived,
      holdings: agg.holdings, valueBase: round2(agg.valueBase), netValueBase: round2(agg.valueBase),
      grossValueBase: round2(agg.grossValueBase), cashValueBase: round2(agg.cashValueBase), marginDebtBase: round2(agg.marginDebtBase),
      marginDebtByCurrency: Object.fromEntries(Object.entries(agg.marginDebtByCurrency).map(([k, v]) => [k, round2(v)])),
      sourceTotals: a.sourceTotals || null,
      costBase: round2(agg.costBase), pnlBase: round2(agg.pnlBase),
    }
  })
}

// 简单指标：总资产/持仓成本/浮动盈亏/近 7 天变化/配置占比（按资产类、按账户）。
// 近 7 天变化取 snapshots 里最近一条 <= 7 天前的快照做差；样本不足则为 null 并说明。
function buildMetrics(db, summary, accountsBrief) {
  const base = db.baseCurrency || 'CNY'
  const snapshots = (summary.history || []).filter((s) => (s.baseCurrency || base) === base && Number.isFinite(s.totalValueBase))
  const latest = snapshots.at(-1) || null
  let change7d = null, change7dPct = null, change7dFrom = null
  if (latest && latest.date) {
    const latestMs = Date.parse(String(latest.date) + 'T00:00:00Z')
    let ref = null
    for (const s of snapshots) {
      const ms = Date.parse(String(s.date) + 'T00:00:00Z')
      if (Number.isFinite(ms) && latestMs - ms >= 7 * 86400000) ref = s // 最近一条至少 7 天前的
    }
    if (ref) {
      // 近 7 天变化剔除区间内的口径断点调整（登记在 ref 之后快照的 adjustments 上）
      const jump = snapshots.filter((s) => String(s.date) > String(ref.date) && String(s.date) <= String(latest.date)).reduce((sum, s) => sum + adjustmentSum(s), 0)
      const rawChange = latest.totalValueBase - ref.totalValueBase
      change7d = round2(rawChange - jump)
      change7dPct = ref.totalValueBase > 0 ? round2((change7d / ref.totalValueBase) * 100) : null
      change7dFrom = ref.date
    }
  }
  const total = summary.totalValueBase || 0
  const share = (arr) => (arr || []).map((x) => ({ key: x.assetClass ?? x.accountId ?? x.name, label: x.accountId ? (accountsBrief.find((a) => a.id === x.accountId)?.name || x.accountId) : (x.assetClass || x.name), valueBase: x.valueBase, weight: x.weight }))
  return {
    baseCurrency: base,
    totalValueBase: summary.totalValueBase, totalNetValueBase: summary.totalNetValueBase ?? summary.totalValueBase,
    totalGrossValueBase: summary.totalGrossValueBase ?? null, totalCashBase: summary.totalCashBase ?? null,
    totalMarginDebtBase: summary.totalMarginDebtBase ?? null, totalMarginDebtByCurrencyBase: summary.totalMarginDebtByCurrencyBase ?? null,
    totalCostBase: summary.totalCostBase, totalPnlBase: summary.totalPnlBase,
    pnlPct: summary.totalCostBase ? round2((summary.totalPnlBase / summary.totalCostBase) * 100) : null,
    holdingsWithoutCost: summary.holdingsWithoutCost || 0, excludedCount: summary.excludedCount || 0,
    change7d, change7dPct, change7dFrom, change7dSampleN: change7dFrom ? 2 : 0,
    allocation: {
      byAssetClass: share(summary.assetClasses),
      byAccount: share(summary.accounts),
      byCurrency: share(summary.currencies),
    },
    totalWeightNote: total ? null : '总市值为 0，占比为空',
  }
}

// 紧凑 state 主体：只含 summary/holdings/accountsBrief/metrics + 可选明细；默认无 history/trades/instruments。
// summary.history 只保留净值趋势（日期+总额/成本/盈亏），去掉每条快照里的逐账户明细——那是历史明细的大头，
// 完整历史仍在专门的 summary 工具里（保持原样）。
// （导出仅为单测边界：空账本 / 大账本，不新增任何 MCP 工具。）
export function buildCompactState(db, { accounts = [], include = [] } = {}) {
  const fullSummary = summarize(db)
  const accountsBrief = buildAccountsBrief(db)
  const includeInstruments = include.includes('instruments')
  const historySeries = (fullSummary.history || []).map((s) => ({ date: s.date, baseCurrency: s.baseCurrency, totalValueBase: s.totalValueBase, totalCostBase: s.totalCostBase, totalPnlBase: s.totalPnlBase, excludedCount: s.excludedCount ?? 0 }))
  const out = {
    version: VERSION,
    summary: { ...fullSummary, history: historySeries },
    holdings: buildHoldings(db, { accounts, includeInstruments }),
    accountsBrief,
    metrics: buildMetrics(db, fullSummary, accountsBrief),
  }
  if (include.includes('history')) out.historyEvents = (db.historyEvents || []).filter((e) => !accounts.length || accounts.includes(String(e.accountId)))
  if (include.includes('trades')) out.trades = (db.trades || []).filter((t) => !accounts.length || accounts.includes(String(t.accountId)))
  if (include.includes('instruments')) out.instruments = db.instruments || []
  return out
}

// 三读工具的可选入参：fresh（或 wait）为 true 时显式等拉取完成；缺省交给 refresh 默认（秒回）。
// 返回 undefined 表示「未显式要求」，让 ensureFresh 走配置默认（含 DSH_WEALTH_REFRESH_WAIT_DEFAULT）。
function freshArg(args = {}) {
  const raw = args.fresh !== undefined ? args.fresh : args.wait
  if (raw === undefined || raw === null) return undefined
  return raw === true || String(raw).trim().toLowerCase() === 'true' || raw === 1 || String(raw).trim() === '1'
}

// —— agent key 的服务端强制过滤（导出仅为单测边界）——

// scopes → tools/list 应透出的工具。null/缺省 = 全部四个只读工具。
export function toolsForScopes(scopes) {
  if (!Array.isArray(scopes) || !scopes.length) return TOOLS
  const allowed = new Set(scopes)
  return TOOLS.filter((t) => allowed.has(t.name))
}

// 请求里的 accounts 与 key 的 accountFilter 取交集（服务端强制：key 限 A 就绝不含 B）。
// 未指定 accounts 时看到的是整个过滤范围（限 A → 就是 A）；restricted=true 时即使交集
// 为空也不得回落全量（返回空视图，而不是整本账本）。
export function resolveMcpAccounts(args, auth) {
  const requested = Array.isArray(args?.accounts) ? args.accounts.map((s) => String(s).trim()).filter(Boolean) : []
  const filter = auth && Array.isArray(auth.accountIds) ? auth.accountIds.map(String).filter(Boolean) : null
  if (!filter || !filter.length) return { ids: requested, restricted: false }
  if (!requested.length) return { ids: filter.slice(), restricted: true }
  const allowed = new Set(filter)
  return { ids: requested.filter((id) => allowed.has(id)), restricted: true }
}

// 账本按解析出的账户范围收窄。scopeLedger 对空集合会原样返回整本——受限 key 必须
// 显式造一个空账本，绝不允许「过滤后为空 → 看到全部」的回落。
function scopedDb(db, { ids, restricted }) {
  if (!restricted) return ids.length ? scopeLedger(db, ids) : db
  if (!ids.length) {
    return { ...db, accounts: [], holdings: [], trades: [], historyEvents: [], historyBatches: [], snapshots: [] }
  }
  return scopeLedger(db, ids)
}

async function runTool(router, name, args = {}, auth = null) {
  const scope = resolveMcpAccounts(args, auth)
  if (name === 'state') {
    const r = await readRefresh(router, freshArg(args))
    const include = Array.isArray(args.include) ? args.include.map((s) => String(s).trim().toLowerCase()).filter((s) => ['trades', 'history', 'instruments'].includes(s)) : []
    const db = scopedDb(load(), scope)
    // full:true → 与旧版完全一致的完整账本（向后兼容）；受限 key 只能在过滤后的账本里展开。
    if (args.full === true) return { version: VERSION, ledger: db, summary: summarize(db), analysis: analyze(db), freshness: r.freshness, refreshed: r.refreshed }
    // 默认紧凑：summary/holdings/accountsBrief/metrics（+ 可选明细），绝不含整本账本。
    return { ...buildCompactState(db, { accounts: scope.ids, include }), freshness: r.freshness, refreshed: r.refreshed }
  }
  if (name === 'summary') {
    const r = await readRefresh(router, freshArg(args))
    return { summary: summarize(scopedDb(load(), scope)), freshness: r.freshness, refreshed: r.refreshed }
  }
  if (name === 'analysis') {
    const r = await readRefresh(router, freshArg(args))
    const db = scopedDb(load(), scope)
    return { accounts: scope.ids, analysis: analyze(db), freshness: r.freshness, refreshed: r.refreshed }
  }
  if (name === 'digest') {
    // digest 只触发后台刷新、不等待；digest 自带的 freshness 字段语义不变，这里只补 refreshed。
    const r = await readRefresh(router, false)
    const horizon = Math.min(30, Math.max(1, Number(args.days) || 7))
    let sources = []
    try { sources = router?.sync?.list?.().sources || [] } catch { /* sources.json may be absent */ }
    return { ...buildDigest(scopedDb(load(), scope), { horizonDays: horizon, sources }), refreshed: r.refreshed }
  }
  throw Object.assign(new Error('未知工具: ' + name), { code: 'unknown-tool' })
}

// Minimal Streamable-HTTP MCP server (JSON responses; no server-initiated SSE).
// Read-only: exposes only the four tools above and no write method.
//
// 第三参 auth（可选）：service.token / owner 会话不传（null，全量路径，行为不变）；
// agent key 时由 service.mjs 传入 { keyId, keyName, scopes, accountIds, loopback, ip, audit }。
// dataDir（可选）：MCP 请求记录（mcp-requests.jsonl）的目录，缺省走数据目录约定
// （见 mcp-request-log.mjs；可用 DSH_MCP_REQUESTS_FILE 覆盖）。记录只记摘要，写失败不影响工具调用。
export function createLedgerMcpHandler({ router, version = VERSION, dataDir } = {}) {
  const sessions = new Map() // sessionId -> lastSeen
  const touch = (id) => { if (id) sessions.set(id, Date.now()) }

  const json = (res, status, obj, headers = {}) => {
    const body = Buffer.from(JSON.stringify(obj))
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store', ...headers })
    res.end(body)
  }
  const rpcError = (res, id, code, message, headers) => json(res, 200, { jsonrpc: '2.0', id: id ?? null, error: { code, message } }, headers)

  const handleRpc = async (res, msg, sessionHeaders, auth) => {
    const { id, method, params } = msg || {}
    const isNotification = id === undefined || id === null
    if (method === 'initialize') {
      const sid = 'sess_' + Math.random().toString(36).slice(2) + Date.now().toString(36)
      sessions.set(sid, Date.now())
      return json(res, 200, {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: (params && params.protocolVersion) || DEFAULT_PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'dsh-wealth', version },
        },
      }, { 'mcp-session-id': sid })
    }
    if (method === 'notifications/initialized' || (isNotification && method)) { res.writeHead(202); res.end(); return }
    if (method === 'ping') return json(res, 200, { jsonrpc: '2.0', id, result: {} }, sessionHeaders)
    if (method === 'tools/list') return json(res, 200, { jsonrpc: '2.0', id, result: { tools: toolsForScopes(auth?.scopes) } }, sessionHeaders)
    if (method === 'tools/call') {
      const name = params && params.name
      const args = (params && params.arguments) || {}
      const startedAt = Date.now()
      // 请求记录（只记摘要，见 mcp-request-log.mjs）：每次 tools/call 都落一行，
      // 写失败在记录模块内部吞掉，绝不影响工具调用成败。
      const logCall = (ok, errorCode, error, data) => {
        try { appendMcpRequest(dataDir, { tool: String(name || ''), params: args, ok, errorCode, error, durationMs: Date.now() - startedAt, resultSummary: data ? summarizeResult(data) : null }) } catch { /* 记录失败不阻断响应 */ }
      }
      // key 的 scopes 只允许四个只读工具的子集；范围外的工具一律拒绝（不执行）。
      if (auth && Array.isArray(auth.scopes) && !auth.scopes.includes(name)) {
        logCall(false, 'forbidden-scope', '该接入密钥无权调用工具 ' + name)
        return json(res, 200, {
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: '该接入密钥无权调用工具 ' + name + '（授权范围: ' + auth.scopes.join('/') + '）' }], isError: true },
        }, sessionHeaders)
      }
      const scope = resolveMcpAccounts(args, auth)
      try {
        const data = await runTool(router, name, args, auth)
        logCall(true, null, null, data)
        // 审计只在响应发出前写：哪个 key、哪个工具、账户范围（null=全部）、回环还是局域网。
        if (auth && typeof auth.audit === 'function') {
          auth.audit({ keyId: auth.keyId, keyName: auth.keyName, tool: String(name || ''), accounts: scope.restricted ? scope.ids : null, loopback: auth.loopback !== false, ip: auth.ip })
        }
        return json(res, 200, {
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: false },
        }, sessionHeaders)
      } catch (error) {
        logCall(false, String(error?.code || 'tool-error'), String(error?.message || error))
        if (auth && typeof auth.audit === 'function') {
          auth.audit({ keyId: auth.keyId, keyName: auth.keyName, tool: String(name || ''), accounts: scope.restricted ? scope.ids : null, loopback: auth.loopback !== false, ip: auth.ip, error: String(error?.message || error).slice(0, 200) })
        }
        return json(res, 200, {
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: String(error?.message || error) }], isError: true },
        }, sessionHeaders)
      }
    }
    return rpcError(res, id, -32601, '未知方法: ' + method, sessionHeaders)
  }

  return async (req, res, auth = null) => {
    if (req.method === 'GET' || req.method === 'DELETE') {
      // No server-initiated SSE stream; stateless JSON responses only.
      res.writeHead(405, { allow: 'POST' }); res.end(); return
    }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
    let text
    try { text = await readBody(req) } catch (error) { json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: String(error?.message || error) } }); return }
    let parsed
    try { parsed = JSON.parse(text) } catch { json(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return }
    const sid = req.headers['mcp-session-id']
    touch(sid)
    const sessionHeaders = sid ? { 'mcp-session-id': sid } : {}
    if (Array.isArray(parsed)) return rpcError(res, null, -32600, '不支持批量请求', sessionHeaders)
    if (!parsed || typeof parsed !== 'object' || parsed.jsonrpc !== '2.0') return rpcError(res, null, -32600, 'Invalid Request', sessionHeaders)
    // await：handleRpc 已是异步（读前刷新要等拉取），必须在这里接住它的异常，
    // 否则 tools/call 的失败会变成未处理拒绝、响应悬挂。
    try { return await handleRpc(res, parsed, sessionHeaders, auth) }
    catch (error) { return rpcError(res, parsed.id, -32603, String(error?.message || error), sessionHeaders) }
  }
}
