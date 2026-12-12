// Pure snapshot schema (v1+v2): validation, allowlisting and normalization.
// Leaf module — no registry, adapter or status imports; connectors.mjs and the
// adapters import from here directly so no import cycle can form.
import { normalizeSymbol } from './symbols.mjs'
const CLASSES = new Set(['stock', 'fund', 'etf', 'cash', 'bond', 'crypto', 'other'])
// v2.3：这些只属于数据质量、不影响同步状态的警告码，由适配器标注 severity 'info'。
export const SAFE_PARTIAL = new Set(['NAME_LOOKUP_UNAVAILABLE', 'UPLOAD_TIME_UNAVAILABLE', 'QUOTE_DATE_UNAVAILABLE', 'QUOTE_TIME_UNAVAILABLE'])
// v2.5：适配器共用的警告构造器。severity 'info' 表示「数据齐全、只是口径提示」
// （本轮没有现价按成本估值、多币种派生合计省略、成本未知等），它不把来源打成 partial；
// 真实缺失/降级（某段 failed、被裁剪、行被跳过且没有替代）继续用纯字符串或显式 degraded。
// message 是该警告的展示文本，适配器保持既有文案不变，避免界面措辞随分级调整而漂移。
export const infoWarning = (code, message) => ({ code, severity: 'info', message })
// v2 分段覆盖：segment 使用资产类别键（etf 归入 stock/fund 由适配器决定，不单列）。
const COVERAGE_SEGMENTS = new Set(['stock', 'fund', 'cash', 'bond', 'crypto', 'other'])
const COVERAGE_STATES = new Set(['full', 'partial', 'failed'])
const WARNING_SEVERITIES = new Set(['info', 'degraded'])
const WARNING_CODE_MAX = 40
const fail = (message) => { throw new Error(message) }
function object(value, field) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${field} must be an object`)
  return value
}
function text(value, field) {
  if (typeof value !== 'string' || !value.trim()) fail(`${field} must be a nonempty string`)
  return value.trim()
}
function number(value, field, signed = false) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) fail(`${field} must be a finite number`)
  const n = Number(value)
  if (!Number.isFinite(n) || (!signed && n < 0)) fail(`${field} must be finite and nonnegative`)
  return n
}
// 数量（qty）对**所有类别**都允许负数：负 = 空头（或现金的融资负债），是合法状态，
// 按真实值入库——「是啥就是啥」，不对某几个类别开后门。价格另算：价格仍须非负。
// 两个 qty 落点（持仓行与成交行）共用这一条规则，不各自发明。
// -0 归一化成 +0：数值上等于 0，但 Object.is(-0, 0) 为 false，按值比对的对账/去重会别扭。
function quantity(value, field) {
  const n = number(value, field, true)
  return n === 0 ? 0 : n
}
// v1 警告是字符串；v2 允许 { code, severity?, message? }。这里同时产出展示字符串与结构化明细。
function warningCode(value) {
  const prefix = value.includes(':') ? value.slice(0, value.indexOf(':')) : value.slice(0, WARNING_CODE_MAX)
  return prefix.trim().toUpperCase() || 'WARNING'
}
function warnings(value, field) {
  if (!Array.isArray(value)) fail(`${field} must be an array of strings`)
  return value.map((item, i) => {
    if (typeof item === 'string') return { text: item, detail: { code: warningCode(item), severity: 'degraded', message: item } }
    const row = object(item, `${field}[${i}]`)
    const code = text(row.code, `${field}[${i}].code`)
    const severity = row.severity === undefined ? 'degraded' : text(row.severity, `${field}[${i}].severity`)
    if (!WARNING_SEVERITIES.has(severity)) fail(`${field}[${i}].severity must be info or degraded`)
    const message = row.message === undefined ? code : text(row.message, `${field}[${i}].message`)
    return { text: row.message === undefined ? code : message, detail: { code, severity, message } }
  })
}
// 已规范化的快照再规范化一次（同花顺适配器内部先跑一次，sync.mjs / 契约工具还会再跑）
// 时以 warningDetails 为准；否则 info 级警告会被当作 v1 字符串压回 degraded，丢失分级。
function normalizedDetails(value) {
  if (!Array.isArray(value)) fail('snapshot.warningDetails must be an array')
  return value.map((item, i) => {
    const field = `snapshot.warningDetails[${i}]`, row = object(item, field)
    const code = text(row.code, `${field}.code`)
    const severity = text(row.severity, `${field}.severity`)
    if (!WARNING_SEVERITIES.has(severity)) fail(`${field}.severity must be info or degraded`)
    const message = text(row.message, `${field}.message`)
    return { text: message, detail: { code, severity, message } }
  })
}
function coverage(value, field) {
  const input = object(value, field), out = {}
  for (const [segment, state] of Object.entries(input)) {
    if (!COVERAGE_SEGMENTS.has(segment)) fail(`${field}.${segment} is an unsupported segment`)
    if (!COVERAGE_STATES.has(state)) fail(`${field}.${segment} must be full, partial or failed`)
    out[segment] = state
  }
  return out
}
function date(value, field, nullable = false) {
  if (nullable && value == null) return null
  const v = text(value, field)
  const match = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(v)
  if (!match || !Number.isFinite(Date.parse(v)) || new Date(match[1] + 'T00:00:00Z').toISOString().slice(0, 10) !== match[1]) fail(`${field} must be a valid ISO date`)
  return v
}
function identity(row, field) {
  // 统一交易代码：各券商对港股/美股的写法不同（2549.HK、HK.02549、02549），
  // 入库前收敛为一种，保证同一只证券只有一条身份、只查一份历史行情。
  const rawSymbol = text(row.symbol, `${field}.symbol`)
  const normalized = normalizeSymbol(rawSymbol, text(row.market, `${field}.market`))
  // 来源原始写法（700.HK / HK.00700 / hk00700）：只用于留档排查，不参与身份匹配。
  // 快照可能被再次归一化（适配器一次、同步一次）；已经带 sourceSymbol 时必须保留，
  // 否则第二次处理会把 700.HK 丢成 00700。
  const declaredSource = row.sourceSymbol === undefined || row.sourceSymbol === null ? '' : text(row.sourceSymbol, `${field}.sourceSymbol`).trim()
  if (declaredSource.length > 64) fail(`${field}.sourceSymbol must be at most 64 characters`)
  const sourceSymbol = declaredSource || (rawSymbol !== normalized.symbol ? rawSymbol : '')
  const result = {
    symbol: normalized.symbol,
    name: text(row.name, `${field}.name`),
    market: normalized.market,
    assetClass: text(row.assetClass, `${field}.assetClass`).toLowerCase(),
    currency: text(row.currency, `${field}.currency`).toUpperCase(),
    ...(sourceSymbol ? { sourceSymbol } : {}),
  }
  if (!CLASSES.has(result.assetClass)) fail(`${field}.assetClass is unsupported`)
  if (!/^[A-Z]{3}$/.test(result.currency)) fail(`${field}.currency must be a three-letter code`)
  if (row.externalId !== undefined) result.externalId = text(row.externalId, `${field}.externalId`)
  // 行内汇率（IBKR Flex fxRateToBase）：券商在持仓/现金行自带的「原币种 → 报表基础币种」折算率。
  // fxRateToBaseCurrency 是它的计价币种（报表基础币种）。账本侧只采信带合法计价币种的行内汇率
  // （见 store.resolveFxRate）：分不清折到哪个币种的汇率当成本位币汇率会差出整段交叉汇率。
  // 有值必须是有限正数；币种必须是三字母码。这两项是估值辅助信息、不是持仓经济内容，
  // 不进内容哈希（哈希口径保持不变）。
  if (row.fxRateToBase !== undefined && row.fxRateToBase !== null) {
    const rate = number(row.fxRateToBase, `${field}.fxRateToBase`)
    if (rate <= 0) fail(`${field}.fxRateToBase must be positive`)
    result.fxRateToBase = rate
  }
  if (row.fxRateToBaseCurrency !== undefined && row.fxRateToBaseCurrency !== null && String(row.fxRateToBaseCurrency).trim() !== '') {
    const ccy = text(row.fxRateToBaseCurrency, `${field}.fxRateToBaseCurrency`).toUpperCase()
    if (!/^[A-Z]{3}$/.test(ccy)) fail(`${field}.fxRateToBaseCurrency must be a three-letter currency`)
    result.fxRateToBaseCurrency = ccy
  }
  return result
}
const TOTAL_KEYS = ['cash', 'totalValue', 'totalAsset', 'netAssets', 'totalCost', 'totalLiability', 'investedPct', 'holdingProfit', 'dayProfit', 'transferIn', 'transferOut', 'assetProfit', 'assetBonus', 'assetStart', 'assetEnd', 'netLiquidation', 'grossValue']
// 允许为负的总额键：现金合计（单币种时）与净资产类总额在融资账户下都是真实负数
// （净清算值可以为负），是啥就是啥；持仓总市值 grossValue 在空头占优时同样可以为负。
const SIGNED_TOTAL_KEYS = new Set(['holdingProfit', 'dayProfit', 'assetProfit', 'cash', 'netLiquidation', 'netAssets', 'totalAsset', 'grossValue'])
// 转账统计的区间说明来自来源接口本身，按文本保留（不是金额字段）。
const TOTAL_TEXT_KEYS = ['transferFrom', 'transferTo', 'currency']

/** 负现金（融资负债）已按真实负数计入现金行的统一口径提示（info 级，数据齐全）。
 * message 刻意避开凭据/授权类措辞，避免被上层误判成认证失败（见 auth-errors.mjs）。 */
export function marginCashWarning(currencies) {
  const list = [...new Set(currencies)].sort().join('、')
  return infoWarning('NEGATIVE_CASH_INCLUDED', `现金余额为负的币种已按负债计入（${list}）：现金合计为净值（含融资负债），总资产相应下降`)
}

const round2 = (n) => Number(n.toFixed(2))

/**
 * 标准 sourceTotals 片段：netLiquidation / grossValue / currency / marginDebtByCurrency。
 * 口径（全仓统一，给下游 family 表 / 日报直接消费）：
 * - grossValue：非现金持仓总市值 Σ qty×(manualPrice ?? avgCost)；券商已在 reporting
 *   币种折算好时由调用方经 `grossValue` 传入（如 IB Flex 按 fxRateToBase 折算到基础货币）。
 * - netLiquidation：扣债后净资产。券商上报了折算总额就用上报值（Tiger/Futu/长桥等），
 *   否则在单币种快照内派生 grossValue + Σ现金（负现金即融资负债，一并冲减）。
 * - currency：上面两个标量总额的计价币种；多币种又没有券商折算总额时不写标量，
 *   绝不跨币种裸加（跨币种净值由账本 summarize() 按汇率折算）。
 * - 币种一致性：派生标量只在不冲突时产生——调用方声明的 `currency` 若与持仓单币种
 *   不一致（券商折算总额的币种 ≠ 持仓原币种），不派生另一标量、也不把派生值贴上
 *   券商币种标签；两个标量只有同币种时才可并存，net 派生要求 gross 本身就是单币种原额。
 * - marginDebtByCurrency：各币种负现金按币种原额记账（负值），多币种下也成立。
 * 调用方把返回值合并进 snapshot.sourceTotals（与既有 totalAsset/netAssets/cash 并存）。
 */
export function marginTotals(holdings, { netLiquidation = null, grossValue = null, currency = null } = {}) {
  const rows = Array.isArray(holdings) ? holdings : []
  const marginDebtByCurrency = {}
  for (const h of rows) {
    if (String(h?.assetClass ?? '').toLowerCase() === 'cash' && typeof h.qty === 'number' && h.qty < 0) {
      marginDebtByCurrency[h.currency] = (marginDebtByCurrency[h.currency] || 0) + h.qty
    }
  }
  const currencies = new Set(rows.map((h) => h?.currency).filter(Boolean))
  const single = currencies.size === 1 ? [...currencies][0] : null
  let gross = grossValue
  // 调用方传入的 grossValue 按其声明的 `currency` 计价（调用方契约）；派生 gross 只在
  // 币种不冲突时产生（未声明币种，或声明币种与持仓单币种一致）。
  let grossCurrency = grossValue != null ? currency : null
  if (gross == null && single && (currency == null || currency === single)) {
    let sum = 0, computable = true
    for (const h of rows) {
      if (String(h?.assetClass ?? '').toLowerCase() === 'cash') continue
      const price = h.manualPrice ?? h.avgCost
      if (price == null || !Number.isFinite(price)) { computable = false; break }
      sum += h.qty * price
    }
    if (computable) { gross = sum; grossCurrency = single }
  }
  // net 派生 = gross + Σ现金：只在 gross 本身就是单币种原额时成立，
  // 券商折算的 gross（另一币种）加上单币种现金是混币种加法，绝不做。
  let net = netLiquidation
  if (net == null && gross != null && single && grossCurrency === single) {
    net = gross + rows.filter((h) => String(h?.assetClass ?? '').toLowerCase() === 'cash').reduce((sum, h) => sum + h.qty, 0)
  }
  const out = {}
  if (gross != null && Number.isFinite(gross)) out.grossValue = round2(gross)
  if (net != null && Number.isFinite(net)) out.netLiquidation = round2(net)
  const ccy = currency ?? single
  if ((out.grossValue !== undefined || out.netLiquidation !== undefined) && ccy) out.currency = ccy
  if (Object.keys(marginDebtByCurrency).length) out.marginDebtByCurrency = marginDebtByCurrency
  return out
}

/** Validate the whole snapshot before returning a detached, allowlisted value. */
export function normalizeSnapshot(snapshot) {
  const input = object(snapshot, 'snapshot')
  if (!Array.isArray(input.holdings)) fail('snapshot.holdings must be an array')
  const hasCoverage = input.coverage !== undefined
  // v1 必须有 complete；v2 给出 coverage 时由分段派生，显式 complete 若存在仍须为布尔值。
  if (!hasCoverage && typeof input.complete !== 'boolean') fail('snapshot.complete must be boolean')
  if (hasCoverage && input.complete !== undefined && typeof input.complete !== 'boolean') fail('snapshot.complete must be boolean')
  const keys = new Set()
  const holdings = input.holdings.map((raw, i) => {
    const field = `holdings[${i}]`, row = object(raw, field), out = identity(row, field)
    const key = JSON.stringify([out.market, out.symbol, out.currency])
    if (keys.has(key)) fail(`duplicate holding: ${out.market}/${out.symbol}/${out.currency}`)
    keys.add(key)
    out.qty = quantity(row.qty, `${field}.qty`)
    // 摊薄成本可为负；null 表示未知成本（v2），与真实的 0 成本区分，绝不伪造。
    out.avgCost = row.avgCost === null ? null : number(row.avgCost, `${field}.avgCost`, true)
    out.manualPrice = row.manualPrice === null ? null : number(row.manualPrice, `${field}.manualPrice`)
    return out
  })
  const warningRows = Array.isArray(input.warningDetails)
    ? normalizedDetails(input.warningDetails)
    : warnings(input.warnings ?? [], 'snapshot.warnings')
  const coverageValue = hasCoverage ? coverage(input.coverage, 'snapshot.coverage') : undefined
  const result = {
    holdings,
    complete: hasCoverage ? Object.values(coverageValue).every((state) => state === 'full') : input.complete,
    warnings: warningRows.map((w) => w.text),
    warningDetails: warningRows.map((w) => w.detail),
    queriedAt: date(input.queriedAt, 'snapshot.queriedAt'),
    uploadedAt: date(input.uploadedAt, 'snapshot.uploadedAt', true),
    quoteDate: date(input.quoteDate, 'snapshot.quoteDate', true),
  }
  if (coverageValue) result.coverage = coverageValue
  if (input.trades !== undefined) {
    if (!Array.isArray(input.trades)) fail('snapshot.trades must be an array')
    result.trades = input.trades.map((raw, i) => {
      const field = `trades[${i}]`, row = object(raw, field), out = identity(row, field)
      out.side = text(row.side, `${field}.side`).toLowerCase()
      if (!['buy', 'sell'].includes(out.side)) fail(`${field}.side must be buy or sell`)
      out.qty = quantity(row.qty, `${field}.qty`)
      out.price = number(row.price, `${field}.price`)
      out.date = date(row.date, `${field}.date`)
      if (row.fee !== undefined) out.fee = number(row.fee, `${field}.fee`)
      return out
    })
  }
  if (input.sourceTotals !== undefined) {
    const totals = object(input.sourceTotals, 'snapshot.sourceTotals')
    result.sourceTotals = {}
    for (const key of TOTAL_KEYS) if (totals[key] !== undefined) {
      result.sourceTotals[key] = totals[key] === null ? null : number(totals[key], `sourceTotals.${key}`, SIGNED_TOTAL_KEYS.has(key))
    }
    for (const key of TOTAL_TEXT_KEYS) if (totals[key] !== undefined) {
      if (key === 'currency') {
        if (totals[key] === null) result.sourceTotals[key] = null
        else {
          const ccy = text(totals[key], `sourceTotals.${key}`).toUpperCase()
          if (!/^[A-Z]{3}$/.test(ccy)) fail(`sourceTotals.${key} must be a three-letter currency`)
          result.sourceTotals[key] = ccy
        }
      } else {
        result.sourceTotals[key] = totals[key] === null ? null : text(totals[key], `sourceTotals.${key}`)
      }
    }
    // 各币种融资负债：键是币种、值是该币种负现金的原额（负值）。多币种下逐币种记账，
    // 不跨币种加总——这是下游区分「持仓总市值」与「扣债后净资产」的权威拆分之一。
    if (totals.marginDebtByCurrency !== undefined) {
      const debts = object(totals.marginDebtByCurrency, 'sourceTotals.marginDebtByCurrency')
      result.sourceTotals.marginDebtByCurrency = {}
      for (const [ccy, value] of Object.entries(debts)) {
        if (!/^[A-Z]{3}$/.test(ccy)) fail(`sourceTotals.marginDebtByCurrency.${ccy} must be a three-letter currency`)
        const n = number(value, `sourceTotals.marginDebtByCurrency.${ccy}`, true)
        if (n > 0) fail(`sourceTotals.marginDebtByCurrency.${ccy} must be negative or zero`)
        result.sourceTotals.marginDebtByCurrency[ccy] = n === 0 ? 0 : n
      }
    }
  }
  return result
}
