// reconcile.mjs — 只读对账报告：把「来源官方总额 / 账单期末余额」「持仓求和」「流水累计」
// 三组数字摆在一起，列出对不上的区间和可能原因。纯函数：不联网、不改账、不猜数。
//
// 设计原则（与 DATA-MODEL 两条铁律一致）：
// - 只做展示与提示，绝不自动改账或反推金额；差异用「可能原因」标注，不当结论。
// - 来源总额、现金、流水各按原币对齐；需要换算时才用账本已有汇率，缺汇率就标 unknown。
// - 容差沿用 sync.mjs 的来源对账口径（绝对值 1 + 相对 0.5%），只用来区分「对得上/对不上」。

import { summarize } from './store.mjs'

const round = (n, digits = 2) => (typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(digits)) : null)
const num = (n) => (typeof n === 'number' && Number.isFinite(n) ? n : null)
const tolerance = (expected) => Math.max(1, Math.abs(expected) * 0.005)

// 可能原因的统一措辞；界面与 AI 都引用这里的 code，不各自造词。
export const RECONCILE_CAUSES = Object.freeze({
  'bank-transfer-missing': '缺银证转账（同花顺接口不含银行侧记录，需券商账单补）',
  'amount-missing': '部分流水没有金额，累计只能算到下限',
  'unarchived-range': '存在未归档区间（历史流水只覆盖一段，之前或之后的记录没有补齐）',
  'fx-missing': '缺少该币种汇率，无法换算成本位币',
  'excluded-holdings': '部分持仓缺价格或汇率，未计入持仓求和',
  'stale-source': '来源官方总额与当前持仓不同步（同步时间早于最近流水/快照）',
  'cash-not-recorded': '账户没有现金持仓行，无法与现金余额核对',
})

function causeList(codes) {
  return [...new Set(codes)].map((code) => ({ code, label: RECONCILE_CAUSES[code] || code }))
}

function fxRate(db, currency) {
  if (!currency) return null
  if (currency === (db.baseCurrency || 'CNY')) return 1
  const rate = Number(db.fx?.[currency])
  return Number.isFinite(rate) && rate > 0 ? rate : null
}

// 账户现金持仓：按币种汇总 CASH 行的 qty（现金行的 qty 就是金额）。
function cashPositionsOf(db, accountId) {
  const byCurrency = new Map()
  for (const holding of db.holdings || []) {
    if (holding.accountId !== accountId) continue
    const instrument = (db.instruments || []).find((row) => row.id === holding.instrumentId)
    if (!instrument || (instrument.market !== 'CASH' && instrument.assetClass !== 'cash')) continue
    const currency = holding.currency || instrument.currency || null
    const qty = num(holding.qty)
    if (qty === null) continue
    byCurrency.set(currency, (byCurrency.get(currency) || 0) + qty)
  }
  return byCurrency
}

// 账户已归档流水的现金影响（按币种）：每类金额保留来源符号，cashNet 是全类型净额。
function flowLedgerOf(db, accountId) {
  const byCurrency = new Map()
  const bucket = (currency) => {
    if (!byCurrency.has(currency)) byCurrency.set(currency, { currency, cashNet: 0, externalIn: 0, externalOut: 0, dividends: 0, interest: 0, fees: 0, taxes: 0, buys: 0, sells: 0, count: 0, unknownCash: 0, firstDate: null, lastDate: null })
    return byCurrency.get(currency)
  }
  const touch = (row, currency) => {
    const item = bucket(currency)
    item.count++
    if (row.date && (!item.firstDate || row.date < item.firstDate)) item.firstDate = row.date
    if (row.date && (!item.lastDate || row.date > item.lastDate)) item.lastDate = row.date
    return item
  }
  for (const event of db.historyEvents || []) {
    if (event.accountId !== accountId) continue
    const item = touch(event, event.currency || null), amount = num(event.cashAmount)
    if (amount === null) { item.unknownCash++; continue }
    item.cashNet += amount
    if (event.kind === 'deposit') item.externalIn += amount
    else if (event.kind === 'withdrawal') item.externalOut += amount
    else if (event.kind === 'dividend') item.dividends += amount
    else if (event.kind === 'interest') item.interest += amount
    else if (event.kind === 'fee') item.fees += amount
    else if (event.kind === 'tax') item.taxes += amount
  }
  // 手工买卖（trades）没有 cashAmount，按 数量×价格 计现金影响（买入 −，卖出 +），费用单列。
  for (const trade of db.trades || []) {
    if (trade.accountId !== accountId) continue
    const instrument = (db.instruments || []).find((row) => row.id === trade.instrumentId) || {}
    const side = String(trade.side || '').toLowerCase()
    if (side !== 'buy' && side !== 'sell') continue
    const item = touch({ date: String(trade.date || '').slice(0, 10) }, trade.currency || instrument.currency || null)
    const gross = num(trade.qty) !== null && num(trade.price) !== null ? trade.qty * trade.price : null
    if (gross === null) { item.unknownCash++; continue }
    const fee = num(trade.fee) || 0
    if (side === 'buy') { item.buys += gross; item.cashNet += -(gross + fee) }
    else { item.sells += gross; item.cashNet += gross - fee }
  }
  return [...byCurrency.values()].map((item) => ({
    currency: item.currency, cashNet: round(item.cashNet), externalIn: round(item.externalIn), externalOut: round(item.externalOut),
    dividends: round(item.dividends), interest: round(item.interest), fees: round(item.fees), taxes: round(item.taxes),
    buys: round(item.buys), sells: round(item.sells), count: item.count, unknownCash: item.unknownCash,
    firstDate: item.firstDate, lastDate: item.lastDate,
  }))
}

// 账单期末余额：取每个账户最近一批带 statement 元数据的批次，按币种给「最新一条」。
function statementBalancesOf(db, accountId) {
  const batches = (db.historyBatches || []).filter((batch) => batch.accountId === accountId && batch.statement?.closingBalance?.length)
  if (!batches.length) return null
  batches.sort((a, b) => String(a.importedAt || '').localeCompare(String(b.importedAt || '')))
  const latest = new Map()
  const all = []
  for (const batch of batches) for (const balance of batch.statement.closingBalance) {
    if (num(balance.amount) === null) continue
    const entry = { currency: balance.currency || null, amount: round(balance.amount), batchId: batch.id, importedAt: batch.importedAt || null }
    all.push(entry)
    latest.set(entry.currency, entry)
  }
  return { latest: [...latest.values()], all, statementType: batches.at(-1).statement.statementType || null, provider: batches.at(-1).statement.provider || null }
}

function sourceOfficialOf(db, account) {
  const totals = account.sourceTotals
  if (!totals) return null
  const keys = ['totalAsset', 'netAssets', 'totalValue', 'totalCost']
  const key = keys.find((name) => num(totals[name]) !== null)
  if (!key) return null
  const total = num(totals[key]), currency = account.currency || db.baseCurrency || 'CNY', rate = fxRate(db, currency)
  return { key, total: round(total), currency, valueBase: rate ? round(total * rate) : null, fxMissing: rate === null, queriedAt: account.sourceQueriedAt || null }
}

/**
 * reconcile(db, {sources}) → 只读对账报告。sources 用来识别来源类型（判断缺银证转账等可能原因），
 * 缺省时按账户 id 找不到来源，仅少列一种可能原因，不影响数字。
 */
export function reconcile(db, { sources = [] } = {}) {
  const summary = summarize(db)
  const baseCurrency = db.baseCurrency || 'CNY'
  const accounts = (db.accounts || []).map((account) => {
    const aggregate = summary.accounts.find((row) => row.accountId === account.id) || null
    const source = sources.find((row) => row.accountId === account.id) || null
    const connector = source?.connector || account.connector || null
    const cash = cashPositionsOf(db, account.id)
    const flows = flowLedgerOf(db, account.id)
    const statement = statementBalancesOf(db, account.id)
    const sourceOfficial = sourceOfficialOf(db, account)
    const checks = []

    // 校验 1：来源官方总额 vs 持仓求和（都换算成本位币）。
    if (sourceOfficial) {
      if (sourceOfficial.valueBase === null || aggregate === null) {
        checks.push({ id: 'source-vs-holdings', status: 'unknown', detail: `来源总额 ${sourceOfficial.total} ${sourceOfficial.currency} 无法与持仓求和对比`, possibleCauses: causeList([sourceOfficial.fxMissing ? 'fx-missing' : 'excluded-holdings']) })
      } else {
        const diff = round(sourceOfficial.valueBase - aggregate.valueBase)
        const status = Math.abs(diff) <= tolerance(sourceOfficial.valueBase) ? 'match' : 'mismatch'
        const causes = []
        if (status === 'mismatch') {
          if ((aggregate.excludedHoldings || 0) > 0) causes.push('excluded-holdings')
          if (sourceOfficial.queriedAt && flows.some((row) => row.lastDate && sourceOfficial.queriedAt.slice(0, 10) < row.lastDate)) causes.push('stale-source')
          if (!causes.length) causes.push('stale-source')
        }
        checks.push({ id: 'source-vs-holdings', status, detail: `来源官方总额 ${sourceOfficial.total} ${sourceOfficial.currency}（≈${sourceOfficial.valueBase} ${baseCurrency}） vs 持仓求和 ${aggregate.valueBase} ${baseCurrency}`, left: sourceOfficial.valueBase, right: aggregate.valueBase, diff, possibleCauses: causeList(causes) })
      }
    }

    // 校验 2：账单期末余额 vs 当前现金（按币种，原币直接比）。
    for (const balance of statement?.latest || []) {
      const actual = cash.has(balance.currency) ? round(cash.get(balance.currency)) : null
      if (actual === null) {
        checks.push({ id: 'statement-vs-cash', status: 'unknown', currency: balance.currency, detail: `账单期末余额 ${balance.amount} ${balance.currency}，账户没有对应现金行`, left: balance.amount, right: null, possibleCauses: causeList(['cash-not-recorded']) })
        continue
      }
      const diff = round(actual - balance.amount)
      const status = Math.abs(diff) <= tolerance(balance.amount) ? 'match' : 'mismatch'
      // 缺银证转账的判断不依赖来源类型：流水覆盖区间里完全没有出入金、现金却非零，
      // 就是「银行侧记录没补进来」的典型特征；来源是 ths 时更直接命中。
      const noExternal = flows.every((row) => !row.externalIn && !row.externalOut)
      const causes = status === 'mismatch' ? causeList(['unarchived-range', ...(noExternal || connector === 'ths' ? ['bank-transfer-missing'] : [])]) : []
      checks.push({ id: 'statement-vs-cash', status, currency: balance.currency, detail: `账单期末余额 ${balance.amount} ${balance.currency} vs 当前现金 ${actual} ${balance.currency}`, left: balance.amount, right: actual, diff, possibleCauses: causes })
    }

    // 校验 3：流水累计净现金流 vs 当前现金（按币种）。只覆盖已归档区间，差异列可能原因。
    for (const row of flows) {
      const actual = cash.has(row.currency) ? round(cash.get(row.currency)) : null
      if (actual === null) {
        if (row.count) checks.push({ id: 'flows-vs-cash', status: 'unknown', currency: row.currency, detail: `流水覆盖 ${row.firstDate || '?'} 起，但账户没有现金行可核对`, left: row.cashNet, right: null, possibleCauses: causeList(['cash-not-recorded']) })
        continue
      }
      const diff = round(actual - row.cashNet)
      const status = Math.abs(diff) <= tolerance(actual) ? 'match' : row.unknownCash ? 'unknown' : 'mismatch'
      const causes = status === 'match' ? [] : causeList([
        ...(row.unknownCash ? ['amount-missing'] : []),
        ...(!row.externalIn && !row.externalOut || connector === 'ths' ? ['bank-transfer-missing'] : []),
        'unarchived-range',
      ])
      checks.push({ id: 'flows-vs-cash', status, currency: row.currency, detail: `流水累计净现金流 ${row.cashNet} ${row.currency || ''}（覆盖 ${row.firstDate || '?'} 至 ${row.lastDate || '?'}） vs 现金 ${actual}`, left: row.cashNet, right: actual, diff, range: { from: row.firstDate, to: row.lastDate }, possibleCauses: causes })
    }

    return {
      accountId: account.id, name: account.name || account.id, connector,
      holdings: { valueBase: aggregate?.valueBase ?? null, excludedHoldings: aggregate?.excludedHoldings ?? 0 },
      sourceOfficial,
      statement: statement ? { balances: statement.latest, provider: statement.provider, statementType: statement.statementType } : null,
      flows: { byCurrency: flows, earliest: flows.reduce((min, row) => (row.firstDate && (!min || row.firstDate < min) ? row.firstDate : min), null), latest: flows.reduce((max, row) => (row.lastDate && (!max || row.lastDate > max) ? row.lastDate : max), null), unknownCash: flows.reduce((sum, row) => sum + row.unknownCash, 0) },
      checks,
    }
  })
  const mismatched = accounts.filter((account) => account.checks.some((check) => check.status === 'mismatch'))
  const unchecked = accounts.filter((account) => !account.checks.length)
  return {
    checkedAt: new Date().toISOString(),
    baseCurrency,
    accounts,
    summary: { accounts: accounts.length, mismatched: mismatched.length, unchecked: unchecked.length },
  }
}

/** 精简版：供 analyze() quality、每日摘要与账本 AI 上下文使用（去掉逐笔数字，只留结论与原因）。 */
export function reconcileSummary(db, options = {}) {
  const report = reconcile(db, options)
  return {
    checkedAt: report.checkedAt,
    baseCurrency: report.baseCurrency,
    summary: report.summary,
    accounts: report.accounts.map((account) => ({
      accountId: account.accountId, name: account.name, connector: account.connector,
      status: account.checks.some((check) => check.status === 'mismatch') ? 'mismatch' : account.checks.some((check) => check.status === 'unknown') ? 'unknown' : account.checks.length ? 'match' : 'no-data',
      checks: account.checks.map((check) => ({ id: check.id, status: check.status, currency: check.currency ?? null, detail: check.detail, diff: check.diff ?? null, possibleCauses: check.possibleCauses })),
    })),
  }
}
