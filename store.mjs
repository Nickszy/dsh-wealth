// dsh-portfolio — shared data store (used by host plugin index.js and by cli.mjs)
// Plain JSON file, atomic writes, keeps a .bak of the previous version.
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { isFlowKind, KIND_NAMES, normalizeStyle, isLifeCategory, LIFE_CATEGORIES, canonicalMarket } from './model.mjs'
import { normalizeSymbol, identityKey, isFundLike } from './symbols.mjs'
import { valuationPrice } from './quotes.mjs'

export const DATA_DIR = process.env.DSH_PORTFOLIO_DIR || join(homedir(), '.dsh', 'data', 'dsh-portfolio')
export const DATA_FILE = join(DATA_DIR, 'ledger.json')

// 多用户：账本文件按用户分目录存放。load/save 接受一个可选的 dir，默认仍是进程级的
// DATA_DIR（插件、CLI、测试照旧），多用户服务按会话身份传入该用户的数据目录。
// 只改文件路径、不改账本结构——store 的账本格式保持不变，只在账户上加两个字段。
const ledgerFile = (dir) => join(dir, 'ledger.json')

const EMPTY = () => ({
  version: 1,
  baseCurrency: 'CNY',
  fx: { CNY: 1 },
  accounts: [],
  instruments: [],
  holdings: [],
  trades: [],
  historyEvents: [],
  historyBatches: [],
  budgets: [],
  snapshots: [],
  updatedAt: null,
})

function ensureDir(dir = DATA_DIR) { mkdirSync(dir, { recursive: true }) }

// Optional write guard, installed by ledger-lock.mjs while this process holds the
// cross-process write lock. It runs right before the rename so a lock stolen from a
// stalled holder aborts the save loudly instead of overwriting another writer.
let _writeGuard = null
export function setWriteGuard(fn) { _writeGuard = typeof fn === 'function' ? fn : null }

export function load(dir = DATA_DIR) {
  const file = ledgerFile(dir)
  ensureDir(dir)
  if (!existsSync(file)) return EMPTY()
  try {
    const db = JSON.parse(readFileSync(file, 'utf8'))
    // Never invent default rates for currencies absent from an existing ledger.
    return { ...EMPTY(), ...db, fx: db.fx || { [db.baseCurrency || 'CNY']: 1 }, snapshots: db.snapshots || [] }
  } catch (error) {
    // keep the broken file for inspection, start clean
    try { copyFileSync(file, file + '.corrupt-' + Date.now()) } catch { /* ignore */ }
    return EMPTY()
  }
}

// ── 快照口径指纹与断点调整（snapshot schema v2）────────────────────────────────
// 老快照没有这些字段（schemaVersion 缺失、adjustments 缺失）时一律按「无指纹、无调整」
// 向后兼容处理：不报错、不改写历史快照（见 snapshotFingerprintOf / adjustmentsOf）。
export const SNAPSHOT_SCHEMA_VERSION = 2

/** 把一条已存快照的口径指纹归一出来；老快照能从 accounts/warnings 推导的尽量推导，
 * 推导不出的分量为 null（调用方据此跳过对应断点登记，而不是猜）。 */
export function snapshotFingerprintOf(snapshot) {
  const empty = { schemaVersion: null, includedAccountIds: null, excludedCurrencies: null, marginDebtCurrencies: null }
  if (!snapshot || typeof snapshot !== 'object') return empty
  const currenciesOf = (list) => [...new Set(list.map((c) => String(c).toUpperCase()))].sort()
  if (typeof snapshot.schemaVersion === 'number' && snapshot.schemaVersion >= 2 && Array.isArray(snapshot.includedAccountIds)) {
    return {
      schemaVersion: snapshot.schemaVersion,
      includedAccountIds: snapshot.includedAccountIds.map(String).sort(),
      excludedCurrencies: Array.isArray(snapshot.excludedCurrencies) ? currenciesOf(snapshot.excludedCurrencies) : null,
      marginDebtCurrencies: Array.isArray(snapshot.marginDebtCurrencies) ? currenciesOf(snapshot.marginDebtCurrencies) : null,
    }
  }
  const accounts = Array.isArray(snapshot.accounts) ? snapshot.accounts : null
  const includedAccountIds = accounts
    ? accounts.filter((a) => a && typeof a === 'object' && a.includeInAggregate !== false).map((a) => String(a.accountId || a.id || '')).filter(Boolean).sort()
    : null
  const excludedCurrencies = Array.isArray(snapshot.warnings)
    ? [...new Set(snapshot.warnings.filter((w) => w && w.code === 'missing-fx' && w.currency).map((w) => String(w.currency).toUpperCase()))].sort()
    : null
  // 已计入总额的负债币种：老快照的账户行带 marginDebtByCurrencyBase（负现金拆分上线后才有），
  // 全部账户行都带该字段时按「值为负的币种」推导——与新快照同一判据；任一账户行缺字段则
  // 无从判断（null），对应断点跳过。布尔值 marginDebtIncluded 只用于展示，不在这里推导、不驱动断点：
  // 它把「部分币种的负现金没计入」与「负债整体没计入」混在一起，老新两种写法的判据也对不上。
  const marginDebtCurrencies = accounts && accounts.every((a) => a && typeof a === 'object' && a.marginDebtByCurrencyBase && typeof a.marginDebtByCurrencyBase === 'object' && !Array.isArray(a.marginDebtByCurrencyBase))
    ? currenciesOf(accounts.flatMap((a) => Object.entries(a.marginDebtByCurrencyBase).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v < 0).map(([c]) => c)))
    : null
  return { schemaVersion: typeof snapshot.schemaVersion === 'number' ? snapshot.schemaVersion : 1, includedAccountIds, excludedCurrencies, marginDebtCurrencies }
}

/** 快照上的断点调整条目（老快照没有该字段时视为空数组）。条目形状见 computeSnapshotAdjustments 头注释。 */
export function adjustmentsOf(snapshot) {
  if (!Array.isArray(snapshot?.adjustments)) return []
  return snapshot.adjustments.filter((e) => e && typeof e.amountBase === 'number' && Number.isFinite(e.amountBase))
}
/** 单张快照的断点调整合计（本位币口径，已折算，见条目规范）。 */
export function adjustmentSum(snapshot) {
  return adjustmentsOf(snapshot).reduce((sum, e) => sum + e.amountBase, 0)
}

/**
 * 由相邻两张快照的指纹差登记口径断点调整条目。条目规范（与投资顾问脚本对齐的接口）：
 *   { type, amountBase, currency, accountId, note }
 * - type ∈ account-included | account-removed | currency-included | currency-excluded |
 *          margin-debt-included | margin-debt-excluded
 * - amountBase：有符号金额，单位为快照本位币（baseCurrency），已按当日折算率折好（不要再乘汇率）；
 *   它是「相对上一张快照、使总净值变化中不属于投资盈亏的那部分」——当日变化扣掉它才是经济变化。
 * - currency：currency-* / margin-debt-* 条目为持仓原币种；account-* 条目为本位币。
 * - accountId：account-* 条目为对应账户；汇总型条目（currency/margin）聚合在持续纳入账户上，为 null。
 * - 同一跳变只登记一次：账户进出按整户价值登记，其后币种/负债条目只算持续纳入账户的部分，
 *   避免账户并入与币种纳入对同一笔资产重复登记；已由 currency-* 条目承载的币种不再登记 margin-debt-*。
 * - 负债口径按「已计入总额的负债币种集合」（marginDebtCurrencies）的差登记，不看布尔值：
 *   集合新增的币种若已由 currency-included 承载（币种整体纳入）则跳过；集合移除的币种若已由
 *   currency-excluded 承载（币种整体被排除）则跳过，且只在「该币种有负现金行本次确实被排除」
 *   时登记 margin-debt-excluded——负债还清、持仓行被移除是真实业务，不是口径变化。
 * curr 为本次 summarize 的结果（save 传入，带 rowDetail 行级明细）；prev 为已存的上一张同本位币
 * 快照（可为老格式）。无上一张、或 prev 指纹分量不可判定时对应条目跳过，返回空数组/部分条目，不猜金额。
 */
export function computeSnapshotAdjustments(prevSnapshot, curr) {
  if (!prevSnapshot || !curr) return []
  const prev = snapshotFingerprintOf(prevSnapshot)
  const round2 = (n) => Number(n.toFixed(2))
  const entries = []
  const push = (type, amountBase, currency, accountId, note) => {
    const amt = round2(amountBase)
    if (!Number.isFinite(amt) || Math.abs(amt) < 0.005) return false
    entries.push({ type, amountBase: amt, currency: currency ?? null, accountId: accountId ?? null, note })
    return true
  }
  const base = curr.baseCurrency || prevSnapshot.baseCurrency || 'CNY'
  const currIncluded = Array.isArray(curr.includedAccountIds) ? curr.includedAccountIds.map(String) : []
  const prevIncluded = prev.includedAccountIds
  const continuing = new Set(prevIncluded ? currIncluded.filter((id) => prevIncluded.includes(id)) : currIncluded)
  const inContinuing = (id) => continuing.has(String(id))
  const accountValue = (snapshot, id) => (snapshot.accounts || []).find((a) => String(a.accountId || a.id) === String(id))?.valueBase
  // 1) 账户进出（整户口径）
  if (prevIncluded) {
    for (const id of currIncluded.filter((x) => !prevIncluded.includes(x))) {
      const v = accountValue(curr, id)
      if (typeof v === 'number' && Number.isFinite(v)) push('account-included', v, base, id, '账户首次并入合并计算，其资产为资本存量而非当日盈亏')
    }
    for (const id of prevIncluded.filter((x) => !currIncluded.includes(x))) {
      const v = accountValue(prevSnapshot, id)
      if (typeof v === 'number' && Number.isFinite(v)) push('account-removed', -v, base, id, '账户退出合并计算，其存量资产离场而非当日亏损')
    }
  }
  // 持续账户 × 币种交叉贡献（curr 由 summarize 给出）
  const cross = Array.isArray(curr.byAccountCurrency) ? curr.byAccountCurrency : []
  const sumCross = (currency, field) => cross
    .filter((r) => r.currency === currency && continuing.has(String(r.accountId)))
    .reduce((s, r) => s + (typeof r[field] === 'number' && Number.isFinite(r[field]) ? r[field] : 0), 0)
  // 行级口径：行内汇率可以逐行生效，同一币种里可能一部分行已计入、另一部分行仍因缺汇率被排除。
  // 「本次新纳入」的准确范围 = 上一张快照因缺汇率被排除（warnings 带 holdingId）、本次已计入的那些行；
  // 同币种此前已计入的行与今天新买入的行都不是口径跳变。行级明细由 summarize({ rowDetail: true })
  // 给出（save 传入）；没有明细时退回整币种口径（币种级汇率下两者等价）。
  const rows = Array.isArray(curr.includedRows) ? curr.includedRows : null
  const excludedDebtRows = Array.isArray(curr.excludedNegativeCash) ? curr.excludedNegativeCash : null
  const currExcluded = Array.isArray(curr.excludedCurrencies) ? curr.excludedCurrencies : null
  const prevExcludedIds = (ccy) => new Set((Array.isArray(prevSnapshot.warnings) ? prevSnapshot.warnings : [])
    .filter((w) => w && w.code === 'missing-fx' && String(w.currency).toUpperCase() === ccy && w.holdingId != null).map((w) => String(w.holdingId)))
  const rowsOf = (ccy) => (rows || []).filter((r) => r.currency === ccy && inContinuing(r.accountId))
  const wasExcluded = (r) => prevExcludedIds(r.currency).has(String(r.id))
  // 已计入总额的负债币种集合差
  const debtAdded = [], debtRemoved = []
  if (prev.marginDebtCurrencies && Array.isArray(curr.marginDebtCurrencies)) {
    for (const c of curr.marginDebtCurrencies) if (!prev.marginDebtCurrencies.includes(c)) debtAdded.push(c)
    for (const c of prev.marginDebtCurrencies) if (!curr.marginDebtCurrencies.includes(c)) debtRemoved.push(c)
  }
  const carried = new Set() // 本次纳入/排除跳变已整币种由 currency-* 条目承载的币种
  // 2) 纳入方向：上一张因缺汇率被排除、本次已计入的行（有行级明细时逐行；没有则按整币种）
  if (prev.excludedCurrencies && currExcluded) {
    const currencies = rows
      ? [...new Set([...rows.filter((r) => wasExcluded(r)).map((r) => r.currency), ...prev.excludedCurrencies.filter((c) => !currExcluded.includes(c) && !prevExcludedIds(c).size)])]
      : prev.excludedCurrencies.filter((c) => !currExcluded.includes(c))
    for (const ccy of currencies) {
      const jumped = rowsOf(ccy).filter(wasExcluded)
      // 上一张的警告没带行 id 时无从逐行判断，退回整币种口径（币种级汇率下等价）
      const whole = rows && !prevExcludedIds(ccy).size && !currExcluded.includes(ccy)
      // 币种整体纳入时 currency-included 承载全部新纳入的行（含负现金行），margin-debt-included 不再重复；
      // 币种只是部分纳入（仍在排除名单）时，新纳入的负现金行留给 margin-debt-included，这里只登记其余行。
      const forMargin = (r) => r.negativeCash && debtAdded.includes(ccy) && currExcluded.includes(ccy)
      const amount = !rows || whole ? sumCross(ccy, 'valueBase') : jumped.filter((r) => !forMargin(r)).reduce((s, r) => s + r.valueBase, 0)
      if (push('currency-included', amount, ccy, null, '此前缺汇率被排除的持仓已纳入折算，其存量价值为口径补全而非当日盈亏') && !currExcluded.includes(ccy)) carried.add(ccy)
    }
    // 排除方向：币种新进入排除名单。该币种已没有任何行计入时，上一张的币种价值就是离开的那部分；
    // 仍有行计入（行内汇率逐行生效）时，快照里拆不出离开的那些行上一张的价值，不猜、不登记。
    for (const ccy of currExcluded.filter((c) => !prev.excludedCurrencies.includes(c))) {
      if (rows && rowsOf(ccy).length) continue
      const prevValue = (prevSnapshot.currencies || []).find((c) => String(c.currency).toUpperCase() === ccy)?.valueBase
      if (typeof prevValue === 'number' && Number.isFinite(prevValue) && push('currency-excluded', -prevValue, ccy, null, '持仓因缺汇率被排除，其此前计入的价值移出总额而非当日亏损')) carried.add(ccy)
    }
  }
  // 3) 已计入总额的负债币种集合差（marginDebtCurrencies）
  if (prev.marginDebtCurrencies && Array.isArray(curr.marginDebtCurrencies)) {
    // 新增币种：只剩「币种仍只是部分纳入、其负现金行靠行级汇率先计入」的情形（整币种纳入已由
    // currency-included 承载）。币种此前从未被排除时，新增负现金是新借的融资（真实业务），不登记。
    for (const ccy of debtAdded) {
      if (!currExcluded?.includes(ccy) || !prevExcludedIds(ccy).size) continue
      const amount = rows
        ? rowsOf(ccy).filter((r) => wasExcluded(r) && r.negativeCash).reduce((s, r) => s + r.valueBase, 0)
        : sumCross(ccy, 'marginDebtBase')
      push('margin-debt-included', amount, ccy, null, '融资负债此前因缺汇率未计入总额、本次首次确认入账，其金额为口径补全而非当日亏损')
    }
    // 移除币种：整币种被排除的情况已由 currency-excluded 承载；其余只在「该币种的负现金行本次
    // 确实被排除」时登记。负债还清、持仓行被移除会让币种自然离开集合，那是真实业务，不登记。
    for (const ccy of debtRemoved) {
      if (carried.has(ccy)) continue
      const excludedNow = excludedDebtRows
        ? excludedDebtRows.some((r) => r.currency === ccy && inContinuing(r.accountId))
        : Boolean(currExcluded?.includes(ccy))
      if (!excludedNow) continue
      const debt = (prevSnapshot.accounts || [])
        .filter((a) => inContinuing(a.accountId || a.id))
        .reduce((s, a) => s + Object.entries(a.marginDebtByCurrencyBase || {})
          .filter(([c, v]) => c === ccy && typeof v === 'number' && Number.isFinite(v) && v < 0)
          .reduce((t, [, v]) => t + v, 0), 0)
      push('margin-debt-excluded', -debt, ccy, null, '融资负债本次起被排除在总额之外，其此前已计入的负债移出而非当日盈利')
    }
  }
  return entries
}

/**
 * 折算率解析（summarize 与各口径共用）。优先级：
 * 行内 fxRateToBase（券商持仓行自带；fxRateToBaseCurrency 是它的计价币种，必须带且合法，
 * 否则不采信；计价币种不是本位币时用手工表把该币种折到本位币作第二段）> 手工 db.fx 表 >
 * 自动汇率表插槽 db.fxAuto（预留：手工值优先于自动值见下）> 缺失（返回 null，整行排除）。
 * 本位币本身恒为 1。注意行内汇率是同步时刻的报表汇率，只适用于当前持仓行。
 */
export function resolveFxRate(db, holding, currency) {
  const base = (db && db.baseCurrency) || 'CNY'
  const cur = String(currency || '').trim().toUpperCase()
  if (!cur) return null
  if (cur === base) return 1
  const valid = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null)
  const inlineRaw = holding?.fxRateToBase
  const inline = inlineRaw == null || (typeof inlineRaw === 'string' && inlineRaw.trim() === '') ? null : valid(Number(inlineRaw))
  // 行内汇率必须带合法的计价币种才采信：没有它分不清折到哪个币种，当成本位币汇率会差出
  // 整段交叉汇率（如 SEK→USD 的 0.097 被当成 SEK→CNY），不采信、回落手工表。
  const inlineBase = String(holding?.fxRateToBaseCurrency || '').trim().toUpperCase()
  if (inline != null && /^[A-Z]{3}$/.test(inlineBase)) {
    if (inlineBase === base) return inline
    const leg = valid(db.fx?.[inlineBase])
    if (leg != null) return inline * leg
    // 第二段汇率缺失则行内汇率不可用，回落手工表（不猜测跨币种链路）
  }
  const manual = valid(db.fx?.[cur])
  if (manual != null) return manual
  // 自动更新汇率的接口位置：未来接入外部汇率源时写入 db.fxAuto（币种→本位币折算率），
  // 时机须在手工表之后、缺失排除之前——即手工值优先于自动更新值。当前无现成汇率获取路径，不发明外部服务。
  return valid(db.fxAuto?.[cur])
}

export function save(db, dir = DATA_DIR) {
  const file = ledgerFile(dir)
  ensureDir(dir)
  db.updatedAt = new Date().toISOString()
  const summary = summarize(db, { rowDetail: true })
  const snapshot = {
    date: db.updatedAt.slice(0, 10), recordedAt: db.updatedAt, baseCurrency: summary.baseCurrency,
    totalValueBase: summary.totalValueBase, totalCostBase: summary.totalCostBase,
    totalPnlBase: summary.totalPnlBase, excludedCount: summary.excludedCount,
    warnings: summary.warnings, accounts: summary.accounts,
    assetClasses: summary.assetClasses, currencies: summary.currencies,
    sectors: summary.sectors, styles: summary.styles,
    // 口径指纹 + 断点调整（schema v2）：当日相对上一张同本位币快照的口径切换登记在 adjustments，
    // 供 digest/analytics 计算日变化时扣减，避免把补计负债/新纳入币种误读为盈亏。
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    includedAccountIds: summary.includedAccountIds,
    // marginDebtIncluded 仅供展示（纳入范围内的负现金是否全部计入）；断点登记看 marginDebtCurrencies。
    marginDebtIncluded: summary.marginDebtIncluded,
    marginDebtCurrencies: summary.marginDebtCurrencies,
    excludedCurrencies: summary.excludedCurrencies,
    totalGrossValueBase: summary.totalGrossValueBase,
    totalCashBase: summary.totalCashBase,
    totalMarginDebtBase: summary.totalMarginDebtBase,
    adjustments: [],
  }
  // A day can contain different reporting currencies; never overwrite another unit.
  db.snapshots ||= []
  const priors = db.snapshots.filter((s) => s.date < snapshot.date && s.baseCurrency === snapshot.baseCurrency)
  const prevSnapshot = priors.length ? [...priors].sort((a, b) => String(a.date).localeCompare(String(b.date))).at(-1) : null
  snapshot.adjustments = computeSnapshotAdjustments(prevSnapshot, {
    baseCurrency: snapshot.baseCurrency,
    includedAccountIds: snapshot.includedAccountIds,
    excludedCurrencies: snapshot.excludedCurrencies,
    marginDebtCurrencies: snapshot.marginDebtCurrencies,
    accounts: summary.accounts, currencies: summary.currencies,
    byAccountCurrency: summary.byAccountCurrency,
    includedRows: summary.includedRows, excludedNegativeCash: summary.excludedNegativeCash,
  })
  const previous = db.snapshots.findIndex((s) => s.date === snapshot.date && s.baseCurrency === snapshot.baseCurrency)
  if (previous < 0) db.snapshots.push(snapshot)
  else db.snapshots[previous] = snapshot
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8')
  if (_writeGuard) _writeGuard(db)
  try { if (existsSync(file)) copyFileSync(file, file + '.bak') } catch { /* ignore */ }
  renameSync(tmp, file)
  return db
}

const uid = (prefix) => prefix + '_' + randomUUID().slice(0, 8).toUpperCase()
function numeric(value, field, { optional = false, nullable = false, positive = false, signed = false } = {}) {
  if (value === undefined && optional) return undefined
  if (value === null && nullable) return null
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') {
    throw new OpError('bad-request', field + ' 必须是有效数字')
  }
  const number = Number(value)
  if (!Number.isFinite(number) || (positive ? number <= 0 : !signed && number < 0)) {
    throw new OpError('bad-request', field + (positive ? ' 必须是有限正数' : signed ? ' 必须是有限数字' : ' 必须是有限非负数'))
  }
  return number
}
const ASSET_CLASSES = new Set(['stock', 'fund', 'etf', 'cash', 'bond', 'crypto', 'other'])
function assetClass(value) {
  const normalized = String(value).trim().toLowerCase()
  if (!ASSET_CLASSES.has(normalized)) throw new OpError('bad-request', '不支持的 assetClass: ' + value)
  return normalized
}
function requiredCurrency(value) {
  if (typeof value !== 'string' || !value.trim()) throw new OpError('bad-request', '缺少 currency')
  return value.trim().toUpperCase()
}
function tradeKey(trade) {
  if (trade.externalId !== undefined && trade.externalId !== null && trade.externalId !== '') {
    return JSON.stringify(['external', trade.accountId, trade.source || '', String(trade.externalId)])
  }
  return JSON.stringify(['trade', trade.accountId, trade.instrumentId, trade.side, Number(trade.qty), Number(trade.price), Number(trade.fee || 0), trade.currency, trade.date, trade.source || ''])
}
const nowISO = () => new Date().toISOString()

function normCurrency(c, fallback) {
  const v = typeof c === 'string' && c.trim() !== '' ? c.trim().toUpperCase() : fallback
  return v || 'CNY'
}

function findAccount(db, id) { return db.accounts.find((a) => a.id === id) }
function findInstrument(db, id) { return db.instruments.find((i) => i.id === id) }
function findHolding(db, accountId, instrumentId) {
  return db.holdings.find((h) => h.accountId === accountId && h.instrumentId === instrumentId)
}

// 按「统一代码 + 基金位」做纯查找（不创建）：catalog.mjs 的入库核验与
// resolveInstrument 共用同一套身份判定，保证两条路径不会对同一只证券得出不同结论。
// ref.matchAliases 开启后，还会命中「曾被人工确认成另一身份」的别名
// （confirmedAliases，见 instrument.confirm）——只有同步入库路径开启，
// 手工录入不得借别名吸附到别的证券上。
export function findInstrumentByIdentity(db, ref) {
  if (!ref) return undefined
  if (ref.instrumentId) return findInstrument(db, ref.instrumentId)
  const rawSymbol = String(ref.symbol || '').trim()
  if (!rawSymbol) return undefined
  // 统一交易代码：同一只证券在各来源的写法（2549.HK / HK.02549 / 02549、600519.SH / SH.600519、
  // AAPL.US / US.AAPL）收敛为一种，否则历史行情与估值会按不同身份各查一次，产生重复持仓。
  const normalized = normalizeSymbol(rawSymbol, ref.market || '')
  const symbol = normalized.symbol || rawSymbol
  const rawMarket = String(ref.market || '').trim().toUpperCase()
  const market = normalized.market
  const wantFund = isFundLike({ market, assetClass: ref.assetClass })
  if (ref.matchAliases) {
    // 基金身份的 CN/FUND 两种写法等价（与 store 匹配、目录折叠同构）：
    // 别名存的是确认当时的写法，来源换一种市场输出时也要能命中。
    const refKeys = new Set([identityKey(normalized) + '|' + (wantFund ? 'F' : 'S')])
    // 只有 CN/FUND 市场的六位基金才做两种写法折叠（与目录层一致）；
    // 其他市场（SG 等）同代码是另一个身份，不能借别名吸附到国内基金上。
    if (/^\d{6}$/.test(symbol) && wantFund && ['CN', 'FUND'].includes(canonicalMarket(market))) {
      for (const m of ['CN', 'FUND']) refKeys.add(m + '|' + symbol + '|F')
    }
    const aliasHit = db.instruments.find((i) => Array.isArray(i.confirmedAliases) && i.confirmedAliases.some((a) => refKeys.has(a)))
    if (aliasHit) return aliasHit
  }
  // 股票与场外基金的六位代码会撞（000001 平安银行 / 000001.OF 华夏成长）：
  // 只有六位代码的 CN/FUND 标的才区分「是不是基金」，其余市场（港股五位、美股字母）
  // 不存在这种撞号，不能因为历史数据里 assetClass 缺失而误判成两只。
  const compareFund = /^\d{6}$/.test(symbol) && (market === 'FUND' || market === 'CN' || rawMarket === '')
  const fundMarket = (m) => canonicalMarket(m) === 'FUND' || canonicalMarket(m) === 'CN'
  return db.instruments.find((i) => {
    const n = normalizeSymbol(i.symbol, i.market)
    if (n.symbol !== symbol) return false
    const iFund = isFundLike(i)
    // 场外基金的历史身份可能是 CN 或 FUND（同花顺 MCP 仍输出 CN）：
    // 两个方向都视为同一只基金，否则先后导入顺序不同会各建一条。
    if (compareFund && wantFund && iFund) return rawMarket === '' || fundMarket(i.market)
    return (rawMarket === '' || n.market === market) && (!compareFund || iFund === wantFund)
  })
}

// 身份键含基金位：目录别名与「来源身份 → 已确认条目」映射都用它。
function identityKeyOf(instrument) {
  return identityKey({ symbol: instrument.symbol, market: instrument.market }) + '|' + (isFundLike(instrument) ? 'F' : 'S')
}

// Resolve an instrument by id, or by symbol+market (creating it if allowed).
function resolveInstrument(db, ref, { create = true } = {}) {
  if (!ref) throw new OpError('bad-request', '缺少标的')
  const rawSymbol = String(ref.symbol || '').trim()
  if (!ref.instrumentId && !rawSymbol) throw new OpError('bad-request', '缺少标的代码 symbol')
  const existing = findInstrumentByIdentity(db, ref)
  if (existing) return rememberSourceCode(ref, existing)
  if (ref.instrumentId && !existing) throw new OpError('not-found', '标的不存在: ' + ref.instrumentId)
  if (!create) throw new OpError('not-found', '标的不存在: ' + rawSymbol)
  const normalized = normalizeSymbol(rawSymbol, ref.market || '')
  const market = normalized.market
  const symbol = normalized.symbol || rawSymbol
  const instrument = {
    id: uid('INS'),
    symbol,
    name: String(ref.name || rawSymbol).trim(),
    market: canonicalMarket(market || 'CN'),
    assetClass: assetClass(ref.assetClass || guessAssetClass(symbol)),
    currency: normCurrency(ref.currency, defaultCurrencyOfMarket(market)),
    note: String(ref.note || ''),
    createdAt: nowISO(),
  }
  db.instruments.push(instrument)
  return rememberSourceCode(ref, instrument)
}

function rememberSourceCode(ref, instrument) {
  const source = String((ref && ref.source) || '').trim().toLowerCase()
  const code = String((ref && ref.sourceCode) || '').trim()
  if (!source || !code || !/^[a-z0-9_-]{1,24}$/.test(source)) return instrument
  instrument.sourceCodes = { ...(instrument.sourceCodes || {}), [source]: code.slice(0, 80) }
  return instrument
}

// 把 drop 的全部持仓、交易、归档流水迁移到 keep 后删除 drop。
// 同一账户同币种持仓撞车时拒绝（可能重复导入，需人工核对），避免数量被覆盖。
// instrument.merge 与 instrument.confirm（确认后撞身份自动并账）共用。
function mergeInstrumentInto(db, keep, drop) {
  const moved = db.holdings.filter((h) => h.instrumentId === drop.id)
  for (const holding of moved) {
    const clash = db.holdings.find((h) => h.accountId === holding.accountId && h.instrumentId === keep.id && h.currency === holding.currency)
    if (clash) throw new OpError('bad-request', '账户「' + holding.accountId + '」同时持有两个重复标的，请先人工核对再合并')
  }
  for (const holding of moved) holding.instrumentId = keep.id
  // 交易与归档流水也引用 instrumentId；只迁移持仓会把它们留成悬空引用。
  const movedTrades = (db.trades || []).filter((t) => t.instrumentId === drop.id)
  for (const trade of movedTrades) trade.instrumentId = keep.id
  const movedEvents = (db.historyEvents || []).filter((e) => e.instrumentId === drop.id)
  for (const event of movedEvents) event.instrumentId = keep.id
  db.instruments = db.instruments.filter((i) => i.id !== drop.id)
  if (!keep.name && drop.name) keep.name = drop.name
  if (!keep.sector && drop.sector) keep.sector = drop.sector
  if (!keep.style && drop.style) keep.style = drop.style
  if (!keep.fullName && drop.fullName) keep.fullName = drop.fullName
  if (!keep.securityType && drop.securityType) keep.securityType = drop.securityType
  if (drop.sourceCodes) keep.sourceCodes = { ...drop.sourceCodes, ...(keep.sourceCodes || {}) }
  if (Array.isArray(drop.confirmedAliases)) keep.confirmedAliases = [...new Set([...(drop.confirmedAliases), ...(keep.confirmedAliases || [])])]
  keep.updatedAt = nowISO()
  return { movedHoldings: moved.length, movedTrades: movedTrades.length, movedEvents: movedEvents.length }
}

function guessAssetClass(symbol, given) {
  if (given) return given
  if (/^\d{6}$/.test(symbol)) return 'stock'
  if (/^[A-Z]{1,5}$/.test(symbol)) return 'stock'
  return 'fund'
}
function defaultCurrencyOfMarket(market) {
  if (market === 'HK') return 'HKD'
  if (market === 'US') return 'USD'
  return 'CNY'
}

// Apply a trade to the matching holding (buy = increase qty & weighted avg cost; sell = decrease qty).
function applyTradeToHolding(db, trade) {
  let holding = findHolding(db, trade.accountId, trade.instrumentId)
  const { qty, price } = trade
  if (trade.side === 'sell' && (!holding || qty > holding.qty)) throw new OpError('bad-request', '卖出数量超过持仓')
  if (holding && holding.currency !== trade.currency) throw new OpError('bad-request', '流水币种必须与持仓币种一致')
  const currentQty = holding ? numeric(holding.qty, 'holding.qty') : 0
  const currentCost = holding ? numeric(holding.avgCost, 'holding.avgCost', { signed: true }) : 0
  const totalQty = currentQty + qty
  const totalCost = currentQty * currentCost + qty * price
  if (trade.side === 'buy' && (!Number.isFinite(totalQty) || !Number.isFinite(totalCost))) throw new OpError('bad-request', '买入后持仓数值超出可计算范围')
  if (!holding) {
    holding = {
      id: uid('POS'), accountId: trade.accountId, instrumentId: trade.instrumentId,
      qty: 0, avgCost: 0, currency: trade.currency, manualPrice: null, note: '', updatedAt: nowISO(),
    }
    db.holdings.push(holding)
  }
  if (trade.side === 'buy') {
    if (totalQty > 0) holding.avgCost = totalCost / totalQty
    holding.qty = totalQty
  } else if (trade.side === 'sell') {
    holding.qty = Math.max(0, holding.qty - qty)
    if (holding.qty === 0) holding.avgCost = 0
  }
  holding.updatedAt = nowISO()
  return holding
}

export class OpError extends Error {
  constructor(code, message) { super(message); this.code = code }
}

// Single dispatcher. Each op mutates `db` and returns a plain result object.
export function applyOp(db, op, payload = {}) {
  switch (op) {
    case 'state':
      return { ledger: db }

    case 'account.upsert': {
      const p = payload.account || payload
      if (!p.name) throw new OpError('bad-request', '账户需要 name')
      // 合并开关：是否并入合并计算（summarize/analyze/总览）。缺省 true——自己的账户
      // 默认并入；别人授权来的账户由 46 在创建时显式置 false（授权是下一个事项）。
      const includeInAggregate = p.includeInAggregate === undefined ? undefined : Boolean(p.includeInAggregate)
      let acc = p.id ? findAccount(db, p.id) : null
      if (acc) {
        acc.name = String(p.name)
        acc.type = String(p.type || acc.type || 'broker')
        acc.currency = normCurrency(p.currency, acc.currency)
        if (p.note !== undefined) acc.note = String(p.note)
        if (includeInAggregate !== undefined) acc.includeInAggregate = includeInAggregate
        else if (acc.includeInAggregate === undefined) acc.includeInAggregate = true
      } else {
        acc = { id: uid('ACC'), name: String(p.name), type: String(p.type || 'broker'), currency: normCurrency(p.currency, 'CNY'), note: String(p.note || ''), archived: false, includeInAggregate: includeInAggregate !== false, createdAt: nowISO() }
        db.accounts.push(acc)
      }
      return { account: acc }
    }

    case 'account.remove': {
      const id = payload.id
      if (!findAccount(db, id)) throw new OpError('not-found', '账户不存在: ' + id)
      db.accounts = db.accounts.filter((a) => a.id !== id)
      db.holdings = db.holdings.filter((h) => h.accountId !== id)
      db.trades = db.trades.filter((t) => t.accountId !== id)
      if (Array.isArray(db.historyEvents)) db.historyEvents = db.historyEvents.filter(e => e.accountId !== id)
      if (Array.isArray(db.historyBatches)) db.historyBatches = db.historyBatches.filter(b => b.accountId !== id)
      if (db.historySync && typeof db.historySync === 'object') delete db.historySync[id]
      return { removed: id }
    }

    case 'instrument.upsert': {
      const p = payload.instrument || payload
      const changes = {}
      if (p.assetClass !== undefined) changes.assetClass = assetClass(p.assetClass)
      if (p.currency !== undefined) changes.currency = requiredCurrency(p.currency)
      if (p.sector !== undefined) {
        // 行业是自由文本（各市场行业表不同），仅做长度与空白约束；空字符串表示清除。
        const sector = String(p.sector).trim()
        if (sector.length > 24) throw new OpError('bad-request', '行业名称过长（≤24 字）')
        changes.sector = sector || null
      }
      if (p.style !== undefined) {
        const style = normalizeStyle(p.style)
        if (p.style && !style) throw new OpError('bad-request', 'style 须为 growth|value|blend|other（成长/价值/均衡/其他）')
        changes.style = style
      }
      for (const key of ['symbol', 'name', 'market', 'note']) {
        if (p[key] !== undefined) {
          const value = String(p[key]).trim()
          if (!value && key !== 'note') throw new OpError('bad-request', key + ' 不能为空')
          changes[key] = key === 'market' ? value.toUpperCase() : value
        }
      }
      // 产品表维度：全称与分类（A股/港股/基金·混合型…）。null 表示清除，留空值视为清除。
      for (const [key, max] of [['fullName', 80], ['securityType', 24]]) {
        if (p[key] !== undefined) {
          const value = p[key] === null ? '' : String(p[key]).trim()
          if (value.length > max) throw new OpError('bad-request', key + ' 过长（≤' + max + ' 字）')
          changes[key] = value || null
        }
      }
      // 各数据源的原始代码（longbridge: 700.HK / tencent: hk00700 …），只做展示与排查，不参与身份匹配。
      let sourceCodes = null
      if (p.sourceCodes !== undefined) {
        if (!p.sourceCodes || typeof p.sourceCodes !== 'object' || Array.isArray(p.sourceCodes)) throw new OpError('bad-request', 'sourceCodes 必须是对象')
        sourceCodes = {}
        for (const [rawKey, rawValue] of Object.entries(p.sourceCodes)) {
          const key = String(rawKey).trim().toLowerCase()
          if (!/^[a-z0-9_-]{1,24}$/.test(key)) throw new OpError('bad-request', '来源名称不合法: ' + rawKey)
          const value = String(rawValue ?? '').trim()
          if (value) sourceCodes[key] = value.slice(0, 80)
        }
      }
      const instrument = resolveInstrument(db, { ...p, instrumentId: p.id || p.instrumentId }, { create: true })
      const symbol = changes.symbol ?? instrument.symbol
      const market = canonicalMarket(changes.market ?? instrument.market)
      // 股票与场外基金允许同代码同市场共存（000001 vs 000001.OF），只有同类身份才算冲突；
      // 其他代码（港股五位 / 美股字母）沿用原来的严格查重。碰撞按「本次修改之后」的
      // 基金位判定——升级旧 cash 货币基金为 fund 时，cash 与股票都不是基金，
      // 用改前的类别会误报碰撞。
      const compareFund = /^\d{6}$/.test(symbol) && ['CN', 'FUND'].includes(canonicalMarket(market))
      const targetFund = isFundLike({ market, assetClass: changes.assetClass !== undefined ? changes.assetClass : instrument.assetClass })
      if (db.instruments.some((i) => i.id !== instrument.id && i.symbol === symbol && i.market === market && (!compareFund || isFundLike(i) === targetFund))) throw new OpError('bad-request', '相同市场已有此标的代码')
      Object.assign(instrument, changes)
      if (sourceCodes) instrument.sourceCodes = { ...(instrument.sourceCodes || {}), ...sourceCodes }
      instrument.updatedAt = nowISO()
      return { instrument }
    }

    case 'holding.upsert': {
      const p = payload.holding || payload
      if (!p.accountId) throw new OpError('bad-request', '缺少 accountId')
      if (!findAccount(db, p.accountId)) throw new OpError('not-found', '账户不存在: ' + p.accountId)
      // 数量对所有类别都允许负数：负 = 空头（现金则可能是融资负债），是合法状态，按真实值入库。
      // 价格（manualPrice/quotePrice）仍须非负；成交数量的正负由 trade.add 自己管，与这里无关。
      const qty = numeric(p.qty, 'qty', { optional: true, signed: true })
      // 摊薄成本可以为负（分红超过投入）；null 表示成本未知（v2），与真实的 0 成本区分。
      const avgCost = numeric(p.avgCost, 'avgCost', { optional: true, nullable: true, signed: true })
      const manualPrice = numeric(p.manualPrice, 'manualPrice', { optional: true, nullable: true })
      // 行情价由「更新行情」写入；模型与手工路径不应伪造，允许显式清除。
      const quotePrice = numeric(p.quotePrice, 'quotePrice', { optional: true, nullable: true })
      // 行内汇率（券商行自带 fxRateToBase）：落盘到持仓行；null 表示清除（如同步快照不再给出该行汇率）。
      const fxRateToBase = numeric(p.fxRateToBase, 'fxRateToBase', { optional: true, nullable: true, positive: true })
      let fxRateToBaseCurrency = p.fxRateToBaseCurrency === undefined ? undefined
        : p.fxRateToBaseCurrency === null || String(p.fxRateToBaseCurrency).trim() === '' ? null
          : String(p.fxRateToBaseCurrency).trim().toUpperCase()
      if (fxRateToBaseCurrency != null && !/^[A-Z]{3}$/.test(fxRateToBaseCurrency)) throw new OpError('bad-request', 'fxRateToBaseCurrency 必须是三字母币种代码')
      const quoteSource = p.quoteSource === undefined ? undefined : String(p.quoteSource).slice(0, 40) || null
      let quoteAt = p.quoteAt === undefined ? undefined : p.quoteAt === null ? null : String(p.quoteAt)
      if (quoteAt !== undefined && quoteAt !== null && !/^\d{4}-\d{2}-\d{2}(T[\d:.]+Z?)?$/.test(quoteAt)) throw new OpError('bad-request', 'quoteAt 必须是 ISO 时间或日期')
      if (quotePrice === null && quoteAt === undefined) quoteAt = null
      const instrument = resolveInstrument(db, p, { create: true })
      let holding = p.id ? db.holdings.find((h) => h.id === p.id) : findHolding(db, p.accountId, instrument.id)
      if (p.id && (!holding || holding.accountId !== p.accountId || holding.instrumentId !== instrument.id)) throw new OpError('bad-request', '持仓 id 与账户或标的不匹配')
      if (holding) {
        if (qty !== undefined) holding.qty = qty
        if (avgCost !== undefined) holding.avgCost = avgCost
        if (manualPrice !== undefined) holding.manualPrice = manualPrice
        if (quotePrice !== undefined) holding.quotePrice = quotePrice
        if (quoteAt !== undefined) holding.quoteAt = quoteAt
        if (quoteSource !== undefined) holding.quoteSource = quoteSource
        if (fxRateToBase !== undefined) holding.fxRateToBase = fxRateToBase
        if (fxRateToBaseCurrency !== undefined) holding.fxRateToBaseCurrency = fxRateToBaseCurrency
        if (p.currency !== undefined) holding.currency = normCurrency(p.currency, holding.currency)
        if (p.note !== undefined) holding.note = String(p.note)
        holding.updatedAt = nowISO()
      } else {
        holding = {
          id: uid('POS'), accountId: p.accountId, instrumentId: instrument.id,
          qty: qty ?? 0, avgCost: avgCost === undefined ? 0 : avgCost,
          currency: normCurrency(p.currency, instrument.currency),
          manualPrice: manualPrice ?? null, quotePrice: quotePrice ?? null, quoteAt: quoteAt ?? null, quoteSource: quoteSource ?? null,
          fxRateToBase: fxRateToBase ?? null, fxRateToBaseCurrency: fxRateToBaseCurrency ?? null,
          note: String(p.note || ''), updatedAt: nowISO(),
        }
        db.holdings.push(holding)
      }
      return { holding }
    }

    case 'holding.remove': {
      const id = payload.id
      if (!db.holdings.some((h) => h.id === id)) throw new OpError('not-found', '持仓不存在: ' + id)
      db.holdings = db.holdings.filter((h) => h.id !== id)
      return { removed: id }
    }

    case 'trade.add': {
      const p = payload.trade || payload
      if (!p.accountId) throw new OpError('bad-request', '缺少 accountId')
      if (!findAccount(db, p.accountId)) throw new OpError('not-found', '账户不存在: ' + p.accountId)
      const side = p.side === undefined ? 'buy' : p.side
      if (side !== 'buy' && side !== 'sell') throw new OpError('bad-request', 'side 必须是 buy 或 sell')
      const qty = numeric(p.qty, 'qty', { positive: true })
      const price = numeric(p.price, 'price')
      const fee = numeric(p.fee === undefined ? 0 : p.fee, 'fee')
      if (!Number.isFinite(qty * price + fee)) throw new OpError('bad-request', '流水金额超出可计算范围')
      if (payload.applyHoldings !== undefined && typeof payload.applyHoldings !== 'boolean') throw new OpError('bad-request', 'applyHoldings 必须为布尔值')
      const date = String(p.date || new Date().toISOString().slice(0, 10))
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw new OpError('bad-request', 'date 必须为有效 YYYY-MM-DD 日期')
      const instrument = resolveInstrument(db, p, { create: side !== 'sell' || payload.applyHoldings === false })
      const trade = {
        id: uid('TRD'), accountId: p.accountId, instrumentId: instrument.id, side, qty, price, fee,
        currency: normCurrency(p.currency, instrument.currency), date,
        note: String(p.note || ''), createdAt: nowISO(),
        source: String(p.source || ''), ...(p.externalId == null ? {} : { externalId: String(p.externalId) }),
        appliedToHoldings: payload.applyHoldings !== false,
      }
      if (payload.deduplicate) {
        const duplicate = db.trades.find((t) => tradeKey(t) === tradeKey(trade))
        if (duplicate) return { trade: duplicate, holding: findHolding(db, duplicate.accountId, duplicate.instrumentId) || null, duplicate: true }
      }
      const holding = trade.appliedToHoldings ? applyTradeToHolding(db, trade) : null
      db.trades.push(trade)
      return { trade, holding }
    }

    case 'trade.remove': {
      const id = payload.id
      if (!db.trades.some((t) => t.id === id)) throw new OpError('not-found', '流水不存在: ' + id)
      db.trades = db.trades.filter((t) => t.id !== id)
      return { removed: id, note: '已删除流水；持仓数量未自动回算，请手动核对' }
    }

    // 归档一条不改变当前持仓的资金流水：出入金、分红、利息、费税、证券划转，
    // 以及后续的生活账单收支。买卖成交请用 trade.add。
    case 'historyEvent.add': {
      const p = payload.event || payload
      if (!p.accountId) throw new OpError('bad-request', '缺少 accountId')
      const account = findAccount(db, p.accountId)
      if (!account) throw new OpError('not-found', '账户不存在: ' + p.accountId)
      const kind = String(p.kind || '').trim()
      if (!isFlowKind(kind)) throw new OpError('bad-request', 'kind 须为以下之一: ' + KIND_NAMES.join('/'))
      if (['buy', 'sell', 'repo_open', 'repo_close'].includes(kind)) throw new OpError('bad-request', '买卖与回购请用 trade.add 记账；historyEvent.add 只归档不影响持仓的流水')
      const date = String(p.date || '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) throw new OpError('bad-request', 'date 必须为有效 YYYY-MM-DD 日期')
      // 账户视角带符号：入金为正、出金为负（文档契约），因此允许负数。
      const cashAmount = numeric(p.cashAmount === undefined ? null : p.cashAmount, 'cashAmount', { nullable: true, signed: true })
      const fee = p.fee === undefined || p.fee === null ? null : numeric(p.fee, 'fee')
      const qty = p.qty === undefined || p.qty === null ? null : numeric(p.qty, 'qty', { positive: true })
      const price = p.price === undefined || p.price === null ? null : numeric(p.price, 'price')
      const currency = normCurrency(p.currency, account.currency || db.baseCurrency)
      // 生活账单分类：只接受注册表内的值；null/空串表示不归类。
      const category = p.category === undefined || p.category === null || p.category === '' ? null : String(p.category).trim()
      if (category !== null && !isLifeCategory(category)) throw new OpError('bad-request', '未知的生活账单分类: ' + category + '（可用: ' + Object.keys(LIFE_CATEGORIES).join('/') + '）')
      const externalId = p.externalId === undefined || p.externalId === null || p.externalId === '' ? null : String(p.externalId)
      db.historyEvents ||= []
      if (externalId) {
        const duplicate = db.historyEvents.find((e) => e.accountId === p.accountId && e.externalId === externalId && (e.kind || '') === kind)
        if (duplicate) return { event: duplicate, duplicate: true }
      }
      let instrumentId = null
      if (p.symbol || p.instrumentId) {
        const instrument = resolveInstrument(db, { ...p, instrumentId: p.instrumentId || undefined }, { create: false })
        instrumentId = instrument.id
      }
      const batchId = uid('HIST')
      const importedAt = nowISO()
      const event = {
        id: uid('EVT'), accountId: p.accountId, kind, date, cashAmount, fee,
        currency, ...(qty != null ? { qty } : {}), ...(price != null ? { price } : {}),
        ...(instrumentId ? { instrumentId } : {}),
        ...(category ? { category } : {}),
        note: String(p.note || ''), source: String(p.source || 'model'),
        ...(externalId ? { externalId } : {}),
        batchId, importedAt, archiveOnly: true, observedAt: importedAt,
      }
      db.historyEvents.push(event)
      db.historyBatches ||= []
      db.historyBatches.push({ id: batchId, accountId: p.accountId, importedAt, imported: 1, duplicates: 0, outside: 0, method: 'model', coverage: { method: 'model', requestedFrom: date, requestedTo: date, complete: false, note: '手工 / AI 逐条录入，不代表完整流水区间。' }, byKind: { [kind]: 1 } })
      return { event, batchId }
    }

    // 修正已归档流水的分类与备注：导入的银行/支付账单可以事后归类，AI 也能纠正错分。
    case 'historyEvent.update': {
      const p = payload.event || payload
      const id = String(p.id || '').trim()
      if (!id) throw new OpError('bad-request', '缺少流水 id')
      db.historyEvents ||= []
      const event = db.historyEvents.find((e) => e.id === id)
      if (!event) throw new OpError('not-found', '流水不存在: ' + id)
      if (p.category !== undefined) {
        const category = p.category === null || p.category === '' ? null : String(p.category).trim()
        if (category !== null && !isLifeCategory(category)) throw new OpError('bad-request', '未知的生活账单分类: ' + category + '（可用: ' + Object.keys(LIFE_CATEGORIES).join('/') + '）')
        if (category === null) delete event.category
        else event.category = category
      }
      if (p.note !== undefined) event.note = String(p.note || '')
      event.updatedAt = nowISO()
      return { event }
    }

    // 重写标的代码：用于把历史导入的旧写法（2549.HK）收敛到统一代码（02549）。
    case 'instrument.rename': {
      const p = payload
      const instrument = findInstrument(db, String(p.id || ''))
      if (!instrument) throw new OpError('not-found', '标的不存在: ' + p.id)
      const symbol = p.symbol !== undefined ? normalizeSymbol(String(p.symbol), p.market || instrument.market).symbol : instrument.symbol
      const market = p.market !== undefined ? canonicalMarket(String(p.market)) : instrument.market
      if (!symbol) throw new OpError('bad-request', '缺少标的代码 symbol')
      if (db.instruments.some((i) => i.id !== instrument.id && i.symbol === symbol && i.market === market)) {
        throw new OpError('bad-request', '统一代码冲突：已存在 ' + market + '|' + symbol)
      }
      instrument.symbol = symbol
      instrument.market = market
      if (p.name !== undefined && p.name !== null) instrument.name = String(p.name)
      return { instrument }
    }

    // 合并同一只证券的重复标的记录：把 dropId 的持仓改挂到 keepId 后删除 dropId。
    // 同一账户下已有同币种持仓时拒绝（可能重复导入，需人工核对），避免数量被覆盖。
    case 'instrument.merge': {
      const p = payload
      const keep = findInstrument(db, String(p.keepId || ''))
      const drop = findInstrument(db, String(p.dropId || ''))
      if (!keep || !drop) throw new OpError('not-found', '标的不存在')
      if (keep.id === drop.id) throw new OpError('bad-request', 'keepId 与 dropId 不能相同')
      const moved = mergeInstrumentInto(db, keep, drop)
      return { instrument: keep, ...moved, removed: drop.id }
    }

    // 入库核验的用户确认：把「待确认」标的（或任何标的）的身份钉死为用户选择的
    // 代码/市场/类别，并记为已核验；若确认后的身份与另一条标的撞车，自动把本条
    // 并入那条（持仓、流水、来源代码随之迁移），避免确认动作本身制造重复。
    case 'instrument.confirm': {
      const p = payload
      const instrument = findInstrument(db, String(p.id || ''))
      if (!instrument) throw new OpError('not-found', '标的不存在: ' + p.id)
      if (p.confirm !== true) throw new OpError('bad-request', '确认标的身份会影响全部持仓与流水，必须先向用户确认，并在 op 上携带 confirm:true')
      const changes = {}
      if (p.symbol !== undefined) {
        const symbol = normalizeSymbol(String(p.symbol), p.market !== undefined ? p.market : instrument.market).symbol
        if (!symbol) throw new OpError('bad-request', 'symbol 不能为空')
        changes.symbol = symbol
      }
      if (p.market !== undefined) changes.market = canonicalMarket(String(p.market))
      if (p.assetClass !== undefined) changes.assetClass = assetClass(p.assetClass)
      if (p.name !== undefined) {
        const name = String(p.name).trim()
        if (!name) throw new OpError('bad-request', 'name 不能为空')
        changes.name = name
      }
      if (p.fullName !== undefined) {
        const fullName = p.fullName === null ? '' : String(p.fullName).trim()
        if (fullName.length > 80) throw new OpError('bad-request', 'fullName 过长（≤80 字）')
        changes.fullName = fullName || null
      }
      if (p.securityType !== undefined) {
        const securityType = p.securityType === null ? '' : String(p.securityType).trim()
        if (securityType.length > 24) throw new OpError('bad-request', 'securityType 过长（≤24 字）')
        changes.securityType = securityType || null
      }
      const symbol = changes.symbol ?? instrument.symbol
      const market = canonicalMarket(changes.market ?? instrument.market)
      const compareFund = /^\d{6}$/.test(symbol) && ['CN', 'FUND'].includes(market)
      const wantFund = isFundLike({ market, assetClass: changes.assetClass ?? instrument.assetClass })
      // 撞身份的已有标的：确认 = 两只其实是同一只，把待确认那条并进去。
      const clash = db.instruments.find((i) => {
        if (i.id === instrument.id) return false
        const n = normalizeSymbol(i.symbol, i.market)
        if (n.symbol !== symbol || n.market !== market) return false
        return !compareFund || isFundLike(i) === wantFund
      })
      if (clash) {
        // 元数据按「只填空位」补到保留方，再迁移持仓与流水。两个分支都必须把
        // 「本次确认前的身份」记为别名：并账分支里被并条目的旧身份同样是来源
        // 仍在用的身份，否则下一次同步会按它重建一条待确认。
        for (const [key, value] of Object.entries(changes)) {
          if (key === 'symbol' || key === 'market') continue
          if (value != null && value !== '' && !clash[key]) clash[key] = value
        }
        if (!clash.verification || clash.verification.status !== 'verified') {
          clash.verification = { status: 'verified', source: String(p.source || 'user'), at: nowISO() }
        }
        const dropKey = identityKeyOf(instrument)
        if (dropKey !== identityKeyOf(clash)) {
          clash.confirmedAliases = [...new Set([...(clash.confirmedAliases || []), dropKey])]
        }
        if (Array.isArray(instrument.confirmedAliases)) {
          clash.confirmedAliases = [...new Set([...(clash.confirmedAliases || []), ...instrument.confirmedAliases])]
        }
        const moved = mergeInstrumentInto(db, clash, instrument)
        return { instrument: clash, mergedInto: clash.id, ...moved, removed: instrument.id }
      }
      // 确认把身份改掉了：旧身份记为别名，后续同步仍按来源原来的代码/市场找到本条目，
      // 否则下一次同步会当作陌生身份重新建一条待确认。
      const previousKey = identityKeyOf(instrument)
      Object.assign(instrument, changes)
      if (identityKeyOf(instrument) !== previousKey) {
        instrument.confirmedAliases = [...new Set([...(instrument.confirmedAliases || []), previousKey])]
      }
      instrument.verification = { status: 'verified', source: String(p.source || 'user'), at: nowISO() }
      instrument.updatedAt = nowISO()
      return { instrument }
    }

    // 月度生活预算：每个分类一条；monthly 为 null 表示删除该分类预算。
    case 'budget.set': {
      const p = payload
      const category = String(p.category || '').trim()
      if (!isLifeCategory(category)) throw new OpError('bad-request', '未知的生活账单分类: ' + category + '（可用: ' + Object.keys(LIFE_CATEGORIES).join('/') + '）')
      db.budgets ||= []
      const index = db.budgets.findIndex((b) => b.category === category)
      if (p.monthly === null || p.monthly === undefined || p.monthly === '') {
        if (index >= 0) db.budgets.splice(index, 1)
        return { removed: true, category }
      }
      const monthly = numeric(p.monthly, 'monthly', { positive: true })
      const budget = { id: db.budgets[index]?.id || uid('BUD'), category, monthly, updatedAt: nowISO() }
      if (index >= 0) db.budgets[index] = budget
      else db.budgets.push(budget)
      return { budget }
    }

    // 批量归档微信 / 支付宝账单：一文件一批次，按 externalId 去重，未识别行如实计数。
    case 'bills.import': {
      const p = payload
      if (!p.accountId) throw new OpError('bad-request', '缺少 accountId')
      const account = findAccount(db, p.accountId)
      if (!account) throw new OpError('not-found', '账户不存在: ' + p.accountId)
      if (!Array.isArray(p.rows) || !p.rows.length) throw new OpError('bad-request', '没有可导入的账单行')
      if (p.rows.length > 5000) throw new OpError('bad-request', '单次最多导入 5000 行')
      db.historyEvents ||= []
      const existing = new Set(db.historyEvents.filter((e) => e.accountId === p.accountId && e.externalId).map((e) => e.externalId))
      const batchId = uid('HIST'), importedAt = nowISO()
      const provider = String(p.provider || p.source || 'bill').slice(0, 32)
      const added = []
      let duplicates = 0, skipped = 0
      for (const row of p.rows) {
        const date = String(row?.date || '')
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) { skipped++; continue }
        const amount = numeric(row.amount, 'amount', { positive: true })
        const direction = row.direction
        if (direction !== 'out' && direction !== 'in') { skipped++; continue }
        const category = row.category === undefined || row.category === null || row.category === '' ? null : String(row.category).trim()
        if (category !== null && !isLifeCategory(category)) throw new OpError('bad-request', '未知的生活账单分类: ' + category)
        const externalId = row.externalId ? String(row.externalId) : null
        if (externalId && existing.has(externalId)) { duplicates++; continue }
        const event = {
          id: uid('EVT'), accountId: account.id, kind: direction === 'in' ? 'deposit' : 'withdrawal',
          date, cashAmount: direction === 'in' ? amount : -amount,
          currency: normCurrency(row.currency, account.currency || db.baseCurrency),
          ...(category ? { category } : {}),
          ...(row.time ? { time: String(row.time) } : {}),
          note: String(row.note || ''), source: 'bill-import:' + provider,
          ...(externalId ? { externalId } : {}),
          batchId, importedAt, archiveOnly: true, observedAt: importedAt,
        }
        if (externalId) existing.add(externalId)
        db.historyEvents.push(event)
        added.push(event)
      }
      if (added.length) {
        db.historyBatches ||= []
        db.historyBatches.push({
          id: batchId, accountId: account.id, importedAt, imported: added.length, duplicates, skipped, outside: 0,
          method: 'bills', provider,
          coverage: { method: 'bills', complete: false, note: '微信 / 支付宝账单导入，仅覆盖文件内可见记录。' },
          byKind: added.reduce((acc, e) => { acc[e.kind] = (acc[e.kind] || 0) + 1; return acc }, {}),
        })
      }
      return { batchId, imported: added.length, duplicates, skipped }
    }

    // 批量归档银证转账（来源：asset_change 按日回扫）。一扫描一批次；同一账户里
    // 已有同日同方向同金额的记录（手工补录 / 券商导入）一律跳过，避免重复计数。
    case 'transfers.import': {
      const p = payload
      if (!p.accountId) throw new OpError('bad-request', '缺少 accountId')
      const account = findAccount(db, p.accountId)
      if (!account) throw new OpError('not-found', '账户不存在: ' + p.accountId)
      if (!Array.isArray(p.rows) || !p.rows.length) throw new OpError('bad-request', '没有可归档的转账行')
      if (p.rows.length > 2000) throw new OpError('bad-request', '单次最多归档 2000 行')
      db.historyEvents ||= []
      const existingIds = new Set(db.historyEvents.filter((e) => e.accountId === p.accountId && e.externalId).map((e) => e.externalId))
      const existingDay = new Set(db.historyEvents.filter((e) => e.accountId === p.accountId && (e.kind === 'deposit' || e.kind === 'withdrawal')).map((e) => [e.date, e.kind, e.cashAmount].join('|')))
      const batchId = uid('HIST'), importedAt = nowISO()
      const added = []
      let duplicates = 0, skipped = 0
      for (const row of p.rows) {
        const date = String(row?.date || '')
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) { skipped++; continue }
        const direction = row.direction
        if (direction !== 'in' && direction !== 'out') { skipped++; continue }
        const amount = numeric(row.amount, 'amount', { positive: true })
        const kind = direction === 'in' ? 'deposit' : 'withdrawal'
        const externalId = `ths-ac:${date}:${direction}`
        if (existingIds.has(externalId) || existingDay.has([date, kind, direction === 'in' ? amount : -amount].join('|'))) { duplicates++; continue }
        const event = {
          id: uid('EVT'), accountId: account.id, kind, date,
          cashAmount: direction === 'in' ? amount : -amount,
          currency: normCurrency(row.currency, account.currency || db.baseCurrency),
          note: String(row.note || '同花顺资金流动按日回扫（区间总额定位到日）'), source: 'ths-asset-change',
          externalId, batchId, importedAt, archiveOnly: true, observedAt: importedAt,
        }
        existingIds.add(externalId)
        existingDay.add([date, kind, event.cashAmount].join('|'))
        db.historyEvents.push(event)
        added.push(event)
      }
      // 扫描游标：coveredFrom 取更早者（覆盖面只增不减），complete 一旦成立保持成立。
      const cursor = p.cursor && typeof p.cursor === 'object' ? p.cursor : {}
      const prev = account.transferScan || {}
      account.transferScan = {
        coveredFrom: [prev.coveredFrom, cursor.coveredFrom].filter(Boolean).sort()[0] || cursor.coveredFrom || null,
        complete: Boolean(prev.complete || cursor.complete),
        lastScannedAt: cursor.scannedAt || importedAt,
        lastRequests: Number(cursor.requests) || 0,
        lastImported: added.length,
      }
      if (added.length) {
        db.historyBatches ||= []
        db.historyBatches.push({
          id: batchId, accountId: account.id, importedAt, imported: added.length, duplicates, skipped, outside: 0,
          method: 'transfer-scan',
          coverage: { method: 'transfer-scan', complete: Boolean(cursor.complete), note: '同花顺「资金流动」区间总额按二分定位到日；金额与方向为券商口径，不含单笔流水号。' },
          byKind: added.reduce((acc, e) => { acc[e.kind] = (acc[e.kind] || 0) + 1; return acc }, {}),
        })
      }
      return { batchId, imported: added.length, duplicates, skipped, transferScan: account.transferScan }
    }

    case 'price.set': {
      const p = payload
      const price = numeric(p.price, 'price', { nullable: true })
      if (p.holdingId) {
        const h = db.holdings.find((x) => x.id === p.holdingId)
        if (!h) throw new OpError('not-found', '持仓不存在: ' + p.holdingId)
        h.manualPrice = price; h.updatedAt = nowISO()
        return { holding: h }
      }
      if (p.instrumentId) {
        let n = 0
        for (const h of db.holdings) if (h.instrumentId === p.instrumentId) { h.manualPrice = price; h.updatedAt = nowISO(); n++ }
        if (n === 0) throw new OpError('not-found', '该标的没有持仓')
        return { updated: n }
      }
      throw new OpError('bad-request', 'price.set 需要 holdingId 或 instrumentId')
    }

    case 'fx.set': {
      const cur = requiredCurrency(payload.currency)
      const rate = numeric(payload.rate, 'rate', { positive: true })
      if (cur === db.baseCurrency && rate !== 1) throw new OpError('bad-request', '本位币汇率必须为 1')
      db.fx ||= {}
      db.fx[cur] = rate
      return { fx: db.fx }
    }

    case 'base.set': {
      const cur = requiredCurrency(payload.currency)
      const oldBase = db.baseCurrency || 'CNY'
      const divisor = cur === oldBase ? 1 : db.fx?.[cur]
      if (typeof divisor !== 'number' || !Number.isFinite(divisor) || divisor <= 0) throw new OpError('bad-request', '新本位币缺少有效汇率: ' + cur)
      const rebased = {}
      for (const [currency, rate] of Object.entries({ ...db.fx, [oldBase]: 1 })) {
        const converted = rate / divisor
        if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || !Number.isFinite(converted) || converted <= 0) throw new OpError('bad-request', '无法重设本位币，汇率无效: ' + currency)
        rebased[currency] = converted
      }
      rebased[cur] = 1
      db.fx = rebased
      db.baseCurrency = cur
      return { baseCurrency: cur, fx: db.fx }
    }

    case 'import.holdings': {
      if (!Array.isArray(payload.rows)) throw new OpError('bad-request', 'rows 必须为数组')
      const staged = structuredClone(db)
      const out = payload.rows.map((row) => applyOp(staged, 'holding.upsert', { holding: row }).holding)
      Object.assign(db, staged)
      return { imported: out.length, holdings: out }
    }

    case 'import.trades': {
      if (!Array.isArray(payload.rows)) throw new OpError('bad-request', 'rows 必须为数组')
      if (payload.applyHoldings !== undefined && typeof payload.applyHoldings !== 'boolean') throw new OpError('bad-request', 'applyHoldings 必须为布尔值')
      const staged = structuredClone(db)
      const out = []
      let skipped = 0
      for (const row of payload.rows) {
        const result = applyOp(staged, 'trade.add', { trade: { ...row, source: row.source ?? payload.source }, applyHoldings: payload.applyHoldings, deduplicate: true })
        if (result.duplicate) skipped++
        else out.push(result.trade)
      }
      Object.assign(db, staged)
      return { imported: out.length, skipped, trades: out, applyHoldings: payload.applyHoldings !== false }
    }

    default:
      throw new OpError('bad-request', '未知操作 op: ' + op)
  }
}

// Valuation helper shared by the dashboard and CLI. Only known conversions enter totals.
// rowDetail=true 时额外带行级明细（includedRows / excludedNegativeCash），只供 save 登记断点用；
// 默认不带，避免每次状态读取都多出一份逐行载荷。
export function summarize(db, { rowDetail = false } = {}) {
  const base = db.baseCurrency || 'CNY'
  const fx = { ...db.fx, [base]: 1 }
  // 每个聚合同时拆「持仓总市值 / 现金 / 融资负债」三项（基准币折算后）：
  // grossValueBase = 非现金持仓市值合计；cashValueBase = 现金行合计（含负现金）；
  // marginDebtBase = 负现金行合计（≤0，即融资负债被扣减的那部分）；
  // 恒有 netValueBase(=valueBase) = grossValueBase + cashValueBase。
  const aggregate = (metadata) => ({ ...metadata, valueBase: 0, costBase: 0, pnlBase: 0, grossValueBase: 0, cashValueBase: 0, marginDebtBase: 0, marginDebtByCurrencyBase: {}, holdings: 0, excludedHoldings: 0 })
  // 合并开关：includeInAggregate === false 的账户不并入合并计算（默认 true）。
  // 该账户在 byAccount 里仍出现（供界面显示「未并入」），但它的持仓不计入总市值/
  // 分类/币种合计，也不产生估值警告。授权账户（46）默认置 false。
  const excludedAccountIds = new Set(db.accounts.filter((a) => a.includeInAggregate === false).map((a) => a.id))
  const byAccount = new Map(db.accounts.map((a) => [a.id, aggregate({ ...a, accountId: a.id, includeInAggregate: a.includeInAggregate !== false })]))
  const byClass = new Map()
  const byCurrency = new Map()
  const bySector = new Map()
  const byStyle = new Map()
  const warnings = [], excludedHoldings = []
  let totalBase = 0, totalCost = 0, totalPnl = 0, totalGrossBase = 0, totalCashBase = 0, totalMarginDebtBase = 0, holdingsWithoutCost = 0
  const totalMarginDebtByCurrencyBase = {}
  // 同一只证券可能存在多条历史记录（每个来源一条）：统计按统一身份取首条元数据，
  // 记录本身保持分开，汇总与分类归并到同一身份下。
  const canonicalKey = (ins) => (isFundLike(ins) ? 'F|' : '') + identityKey(ins)
  const canonical = new Map()
  for (const ins of db.instruments) {
    const key = canonicalKey(ins)
    if (!canonical.has(key)) canonical.set(key, ins)
  }
  const instrumentOf = (id) => {
    const ins = db.instruments.find((i) => i.id === id)
    return ins ? (canonical.get(canonicalKey(ins)) || ins) : null
  }
  // 口径指纹原料：缺汇率排除的币种集合、是否有「纳入范围内的负现金被排除」（仅供展示的
  // marginDebtIncluded）、账户×币种交叉贡献（断点金额按持续账户归集用），以及 rowDetail 下的行级明细。
  const excludedCurrenciesSet = new Set()
  let hasExcludedNegativeCash = false
  const byAccountCurrencyMap = new Map()
  const includedRows = [], excludedNegativeCash = []
  const exclude = (h, currency, reason, message) => {
    excludedHoldings.push({ holdingId: h.id, accountId: h.accountId, instrumentId: h.instrumentId, currency, reason })
    warnings.push({ code: reason, message, holdingId: h.id, currency })
    const account = byAccount.get(h.accountId)
    if (account) account.excludedHoldings++
    if (reason === 'missing-fx') excludedCurrenciesSet.add(String(currency).toUpperCase())
    if (!excludedAccountIds.has(h.accountId) && byAccount.has(h.accountId) && Number(h.qty) < 0) {
      const ins = db.instruments.find((i) => i.id === h.instrumentId)
      if (String(ins?.assetClass || '').toLowerCase() === 'cash') {
        hasExcludedNegativeCash = true
        if (rowDetail && reason === 'missing-fx') excludedNegativeCash.push({ id: h.id, accountId: h.accountId, currency: String(currency).toUpperCase() })
      }
    }
  }
  for (const h of db.holdings) {
    const ins = instrumentOf(h.instrumentId)
    const cur = h.currency || ins?.currency || base
    if (!ins) { exclude(h, cur, 'missing-instrument', '持仓标的不存在'); continue }
    if (!byAccount.has(h.accountId)) { exclude(h, cur, 'missing-account', '持仓账户不存在'); continue }
    // 未并入合并计算的账户：持仓仍可单独查看，但不计入任何汇总。
    if (excludedAccountIds.has(h.accountId)) continue
    // 估值优先级：手填价 > 行情价 > 券商快照价 > 平均成本；与券商价相同的手填价视为同步写入，不挡行情。
    const price = valuationPrice(h)
    if (price == null) { exclude(h, cur, 'no-price', '没有价格且成本未知，无法估值'); continue }
    // 折算率优先级：行内 fxRateToBase > 手工 db.fx > 自动表插槽 > 缺失排除（resolveFxRate）。
    const rate = resolveFxRate(db, h, cur)
    if (rate === null) {
      exclude(h, cur, 'missing-fx', '缺少有效汇率: ' + cur); continue
    }
    const cls = ins.assetClass || 'other'
    const valueBase = h.qty * price * rate
    // 成本未知（null）时只计入市值，不进入成本与盈亏；0 是真实的零成本。
    const hasCost = h.avgCost != null
    const costBase = hasCost ? h.qty * h.avgCost * rate : null
    const pnlBase = hasCost ? valueBase - costBase : null
    // 负平均成本是合法状态（累计分红超过投入），仅要求有限数值；价格仍须非负。
    // 数量对所有类别都可以为负（负 = 空头）：valueBase/costBase/pnlBase 的符号随之自洽——
    // 空头跌价 pnlBase 为正，总资产相应扣减，这是真实持仓而不是错误数据。
    const finiteNonNegative = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0
    if (!Number.isFinite(h.qty) || !finiteNonNegative(price) || (hasCost && !Number.isFinite(h.avgCost)) || !Number.isFinite(valueBase) || (hasCost && (!Number.isFinite(costBase) || !Number.isFinite(totalPnl + pnlBase))) || !Number.isFinite(totalBase + valueBase) || (hasCost && !Number.isFinite(totalCost + costBase))) {
      exclude(h, cur, 'invalid-valuation', '持仓数值无效或超出可计算范围'); continue
    }
    if (h.manualPrice == null && h.quotePrice == null && h.sourcePrice == null && h.qty > 0) warnings.push({ code: 'cost-estimate-price', message: '未设置现价，使用平均成本估值（点「⟳ 更新行情」补现价后此提示自动消失）', holdingId: h.id, currency: cur })
    totalBase += valueBase
    // 现金行（assetClass=cash，含旧账本大写写法）：负数量 = 融资负债，从净值里扣，
    // 不进持仓总市值 gross——下游要能区分「总市值」与「扣债后净资产」。
    const isCashRow = String(cls).toLowerCase() === 'cash'
    const grossPart = isCashRow ? 0 : valueBase
    const cashPart = isCashRow ? valueBase : 0
    const marginPart = isCashRow && h.qty < 0 ? valueBase : 0
    totalGrossBase += grossPart; totalCashBase += cashPart; totalMarginDebtBase += marginPart
    if (marginPart) totalMarginDebtByCurrencyBase[cur] = (totalMarginDebtByCurrencyBase[cur] || 0) + marginPart
    if (hasCost) {
      totalCost += costBase
      totalPnl += pnlBase
    } else {
      holdingsWithoutCost++
      warnings.push({ code: 'unknown-cost', message: '成本未知，未计入成本与盈亏', holdingId: h.id, currency: cur })
    }
    if (!byClass.has(cls)) byClass.set(cls, aggregate({ assetClass: cls }))
    if (!byCurrency.has(cur)) byCurrency.set(cur, aggregate({ currency: cur }))
    // 行业 / 风格：缺失时归入「未分类」，分类数据只来自用户或来源，不猜测。
    const sectorKey = String(ins.sector || '').trim() || '未分类'
    const styleKey = ins.style || '未分类'
    if (!bySector.has(sectorKey)) bySector.set(sectorKey, aggregate({ sector: sectorKey }))
    if (!byStyle.has(styleKey)) byStyle.set(styleKey, aggregate({ style: styleKey }))
    for (const agg of [byAccount.get(h.accountId), byClass.get(cls), byCurrency.get(cur), bySector.get(sectorKey), byStyle.get(styleKey)]) {
      agg.valueBase += valueBase; agg.grossValueBase += grossPart; agg.cashValueBase += cashPart; agg.marginDebtBase += marginPart; agg.holdings++
      if (marginPart) agg.marginDebtByCurrencyBase[cur] = (agg.marginDebtByCurrencyBase[cur] || 0) + marginPart
      if (hasCost) { agg.costBase += costBase; agg.pnlBase += pnlBase }
    }
    const crossKey = h.accountId + '|' + cur
    if (!byAccountCurrencyMap.has(crossKey)) byAccountCurrencyMap.set(crossKey, { accountId: h.accountId, currency: cur, valueBase: 0, marginDebtBase: 0 })
    const cross = byAccountCurrencyMap.get(crossKey)
    cross.valueBase += valueBase; cross.marginDebtBase += marginPart
    if (rowDetail) includedRows.push({ id: h.id, accountId: h.accountId, currency: cur, valueBase, negativeCash: marginPart < 0 })
  }
  const round = (n) => Number(n.toFixed(2))
  const roundMap = (map) => Object.fromEntries(Object.entries(map || {}).map(([k, v]) => [k, round(v)]))
  const finish = (agg) => ({ ...agg, valueBase: round(agg.valueBase), netValueBase: round(agg.valueBase), grossValueBase: round(agg.grossValueBase), cashValueBase: round(agg.cashValueBase), marginDebtBase: round(agg.marginDebtBase), marginDebtByCurrencyBase: roundMap(agg.marginDebtByCurrencyBase), costBase: round(agg.costBase), pnlBase: round(agg.pnlBase), weight: totalBase ? agg.valueBase / totalBase : 0 })
  const roundedMarginByCurrency = roundMap(totalMarginDebtByCurrencyBase)
  return {
    baseCurrency: base, fx, totalValueBase: round(totalBase), totalNetValueBase: round(totalBase), totalGrossValueBase: round(totalGrossBase), totalCashBase: round(totalCashBase), totalMarginDebtBase: round(totalMarginDebtBase), totalMarginDebtByCurrencyBase: roundedMarginByCurrency, totalCostBase: round(totalCost), totalPnlBase: round(totalPnl), holdingsWithoutCost,
    accounts: [...byAccount.values()].map(finish), assetClasses: [...byClass.values()].map(finish), currencies: [...byCurrency.values()].map(finish),
    sectors: [...bySector.values()].map(finish), styles: [...byStyle.values()].map(finish),
    // 口径指纹（供 save 写快照与断点登记）：纳入合并计算的账户、缺汇率排除的币种、
    // 已计入总额的负债币种（取与快照账户行同一份四舍五入后的逐币种负债，值为负的币种）；
    // marginDebtIncluded 仅供展示。账户×币种交叉值只服务于断点金额归集。
    includedAccountIds: db.accounts.filter((a) => a.includeInAggregate !== false).map((a) => String(a.id)).sort(),
    excludedCurrencies: [...excludedCurrenciesSet].sort(),
    marginDebtIncluded: !hasExcludedNegativeCash,
    marginDebtCurrencies: Object.keys(roundedMarginByCurrency).filter((c) => roundedMarginByCurrency[c] < 0).sort(),
    byAccountCurrency: [...byAccountCurrencyMap.values()].map((r) => ({ ...r, valueBase: round(r.valueBase), marginDebtBase: round(r.marginDebtBase) })),
    ...(rowDetail ? { includedRows, excludedNegativeCash } : {}),
    history: [...(db.snapshots || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.baseCurrency).localeCompare(String(b.baseCurrency))),
    warnings, excludedHoldings, excludedCount: excludedHoldings.length,
  }
}
