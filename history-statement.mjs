// 券商官方账单解析（对账单导入）：富途年度账单 xlsx、富途證券月結單 PDF 文本层、
// 长桥对账单 JSON·CSV·XLSX。纯解析：不读账本、不联网、不落盘，history-file.mjs 负责
// 文件解码与分发，这里不含宿主依赖。字段布局与公开依据见 HISTORY-DESIGN.md
// 「对账单导入」；仓库只提交合成夹具，不提交真实账单。statement 元数据（期初/期末
// 余额与持仓）只进 historyBatches，不生成持仓；见 DATA-MODEL.md §7。

export const MAX_ROWS = 25000

export const normalize = (value) => String(value ?? '').trim().toLowerCase().replace(/[\s_\-()（）]/g, '')

// Shared transaction-type vocabulary with history-file.mjs (single table, two consumers).
export const KIND_ALIASES = {
  buy: ['buy', 'bought', '买入', '证券买入', '买'],
  sell: ['sell', 'sold', '卖出', '证券卖出', '卖'],
  deposit: ['deposit', 'cashdeposit', '银行转证券', '银行转入', '银证转入', '资金转入', '入金', '存入'],
  withdrawal: ['withdrawal', 'withdraw', 'cashwithdrawal', '证券转银行', '银行转出', '银证转出', '资金转出', '出金', '取出'],
  dividend: ['dividend', 'cashdividend', '除权除息', '红利入账', '红利入帐', '股息入账', '股息', '分红', '派息'],
  tax: ['tax', 'dividendtax', 'withholdingtax', '股息个税征收', '股息红利税', '红利税', '代扣税'],
  repo_open: ['repo_open', 'repoopen', '融券回购', '通用回购逆回购', '逆回购', '国债逆回购'],
  repo_close: ['repo_close', 'repoclose', '融券购回', '通用回购逆回购购回', '逆回购到期', '逆回购购回'],
  ipo: ['ipo', '新股入帐', '新股入账', '新股配售', '新股上市'],
  security_out: ['security_out', 'securityout', '股份转出', '证券转出'],
  security_in: ['security_in', 'securityin', '股份转入', '证券转入'],
  other: ['other', '其他'],
}

export const blank = (value) => value === null || value === undefined || (typeof value === 'string' && !value.trim())
export const textOf = (value) => blank(value) ? '' : String(value).trim()
export const issue = (row, sheet, field, message) => ({ row, sheet, field, message })

export function currencyOf(value) {
  const raw = textOf(value).toUpperCase()
  return ({ 人民币: 'CNY', 人民币元: 'CNY', RMB: 'CNY', 港币: 'HKD', 港元: 'HKD', 美元: 'USD', 美金: 'USD', 'US$': 'USD', 'HK$': 'HKD' })[raw] || raw
}
export function marketOf(value) {
  const raw = textOf(value).toUpperCase()
  return ({ 港股: 'HK', 香港: 'HK', HKEX: 'HK', SEHK: 'HK', 美股: 'US', 美国: 'US', NASDAQ: 'US', NYSE: 'US', ARCA: 'US', 沪深: 'CN', 'A股': 'CN', 沪股: 'CN', 深股: 'CN', SH: 'CN', SS: 'CN', SZ: 'CN', SSE: 'CN', SZSE: 'CN' })[raw] || raw || null
}

export function numberOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const raw = textOf(value)
  // Decimal or correctly grouped thousands only; no coercion of blanks, hex or formulas.
  if (!/^[+\-]?(?:\d+(?:\.\d*)?|\.\d+|\d{1,3}(?:,\d{3})+(?:\.\d*)?)$/.test(raw)) return null
  const number = Number(raw.replaceAll(',', ''))
  return Number.isFinite(number) ? number : null
}
export function timeOf(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(11, 19) : null
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0 || value >= 1) return null
    const seconds = Math.round(value * 86400)
    return seconds < 86400 ? [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, '0')).join(':') : null
  }
  const raw = textOf(value)
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(raw) || /^(\d{2})(\d{2})(\d{2})$/.exec(raw)
  if (!match || +match[1] > 23 || +match[2] > 59 || +(match[3] || 0) > 59) return null
  return `${match[1].padStart(2, '0')}:${match[2]}:${match[3] || '00'}`
}
export function dateOf(value, date1904 = false) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? { date: value.toISOString().slice(0, 10), time: value.getUTCHours() || value.getUTCMinutes() || value.getUTCSeconds() ? timeOf(value) : null } : null
  if (typeof value === 'number' && value < 10000000) {
    if (!Number.isFinite(value) || value < (date1904 ? 0 : 1) || value > 2958465 || (!date1904 && Math.floor(value) === 60)) return null
    const days = Math.floor(value), base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days < 60 ? 31 : 30)
    const date = new Date(base + days * 86400000)
    return { date: date.toISOString().slice(0, 10), time: value % 1 ? timeOf(value % 1) : null }
  }
  const match = /^(\d{4})(?:[-/年](\d{1,2})[-/月](\d{1,2})(?:日)?|(\d{2})(\d{2}))(?:[ T](\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?:Z|[+\-]\d{2}:?\d{2})?)?$/.exec(textOf(value))
  if (!match) return null
  const date = `${match[1]}-${(match[2] || match[4]).padStart(2, '0')}-${(match[3] || match[5]).padStart(2, '0')}`
  const parsed = new Date(`${date}T00:00:00Z`), time = match[6] ? timeOf(match[6]) : null
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date && (!match[6] || time) ? { date, time } : null
}

export function recordsOf(rows) {
  return rows.map((record, index) => Array.isArray(record) ? { cells: record, row: index + 1 } : record)
}

// ===== 券商官方账单（对账单导入） =====
// 富途年度账单 xlsx / 富途證券月結單 PDF / 长桥对账单 JSON·CSV·XLSX。字段布局与
// 「数字在哪一段」的公开依据见 HISTORY-DESIGN.md「对账单导入」；本仓库只提交合成夹具，
// 不提交任何真实账单。账单的期初/期末余额与持仓进 statement 元数据（只进批次，
// 不生成持仓），供对账报告使用；见 DATA-MODEL.md §7。
const SECTION_NAME = (value) => String(value ?? '').replace(/^#/, '').trim().toLowerCase()
export const LB_SECTIONS = new Set(['stock_trades', 'corps', 'interests', 'account_balance_changes', 'equity_holdings', 'asset', 'fund_trades'])
// 长桥 account_balance_changes 里的内部资金腾挪（货币基金申赎、新股退款/中签扣款、应计利息），
// 不是外部出入金；中签扣款（LIPOALDR）按公开口径进入成本基础，不作现金流归档。
const LB_INTERNAL_BIZ = new Set(['LMMFP', 'LMMFR', 'LIPOREFD', 'LIPODR', 'LIPOALDR', 'LINTDR'])
const LB_DIV_HINTS = ['股息', '分红', 'dividend', 'i/d', 'f/d']
// 结单常把币种留空，只留 700.HK 一类的后缀；这是长桥结单自己的固定口径，不是推断金额单位。
const LB_MARKET_CCY = { HK: 'HKD', US: 'USD', SG: 'SGD', SH: 'CNY', SZ: 'CNY' }
const LB_SUFFIX = /\b([0-9A-Za-z]{1,10})\.([A-Za-z]{2})\b/
const OPTION_CODE = /^[A-Z]{1,4}\d{6}[CP]\d+$/
const CANON_KINDS = new Set([...Object.keys(KIND_ALIASES), 'interest', 'fee'])
// kind → 现金方向；与 model.mjs FLOW_KINDS 保持一致（仅当来源只给正数金额时用于定向）。
const STATEMENT_CASH_SIGN = { buy: -1, sell: 1, repo_open: -1, repo_close: 1, dividend: 1, interest: 1, deposit: 1, withdrawal: -1, fee: -1, tax: -1 }
const sink = () => ({ rows: [], errors: [], warnings: [] })
const emptyResult = (sheets = [], selected = null) => ({ rows: [], errors: [], warnings: [], sheets, selectedSheet: selected, ignoredSheets: sheets.filter((name) => name !== selected) })

/**
 * Canonicalize one statement line into the shared row shape (same fields as
 * parseHistoryRows). Values only from explicit fields; missing stays null so
 * commit keeps refusing guessed amounts. Returns null after pushing a diagnostic.
 */
function statementRowOf(input, sheet, row, sinkRef, defaultCurrency) {
  const { errors, warnings } = sinkRef
  const out = { date: null, time: null, kind: 'other', originalType: '', symbol: null, name: '', market: null, currency: null, qty: null, price: null, grossAmount: null, cashAmount: null, fee: null, note: '', sheet, row }
  const date = dateOf(input.date)
  if (!date?.date) { errors.push(issue(row, sheet, 'date', `账单行日期无效: ${textOf(input.date) || '(空)'}`)); return null }
  out.date = date.date
  out.time = blank(input.time) ? date.time ?? null : timeOf(input.time)
  if (!blank(input.time) && out.time === null) { errors.push(issue(row, sheet, 'time', `时间无效: ${textOf(input.time)}`)); return null }
  if (!CANON_KINDS.has(input.kind)) { errors.push(issue(row, sheet, 'kind', `内部错误：未知的流水类型 ${input.kind}`)); return null }
  out.kind = input.kind
  out.originalType = textOf(input.originalType) || input.kind
  let symbol = input.symbol == null ? null : textOf(input.symbol)
  if (symbol && /[\s,\r\n=]/.test(symbol)) { errors.push(issue(row, sheet, 'symbol', '标的代码包含无效字符')); return null }
  const suffix = symbol && /\.(HK|US|SH|SZ|SS|SG)$/i.exec(symbol)
  if (suffix) { out.market = marketOf(suffix[1]); symbol = symbol.slice(0, -suffix[0].length) || null }
  else if (textOf(input.market)) out.market = marketOf(input.market)
  if (out.market && !['CN', 'HK', 'US', 'SG'].includes(out.market)) { errors.push(issue(row, sheet, 'market', `无法识别市场: ${textOf(input.market)}`)); return null }
  out.symbol = symbol || null
  out.name = textOf(input.name)
  const currency = currencyOf(blank(input.currency) ? defaultCurrency : input.currency) || null
  if (currency && !/^[A-Z]{3}$/.test(currency)) { errors.push(issue(row, sheet, 'currency', `币种无效: ${textOf(input.currency)}`)); return null }
  out.currency = currency
  if (!currency) warnings.push(issue(row, sheet, 'currency', '未提供币种；请明确选择文件金额单位 defaultCurrency，不能由代码推断币种'))
  for (const field of ['qty', 'price', 'grossAmount', 'cashAmount', 'fee']) {
    if (blank(input[field])) continue
    const number = numberOf(input[field])
    if (number === null || (['qty', 'price'].includes(field) && number < 0)) { errors.push(issue(row, sheet, field, `${field} 必须是有限${['qty', 'price'].includes(field) ? '非负' : ''}十进制数，收到: ${textOf(input[field])}`)); return null }
    out[field] = number
  }
  if ((out.kind === 'buy' || out.kind === 'sell') && (!out.symbol || !(out.qty > 0) || out.price == null)) { errors.push(issue(row, sheet, 'kind', '买卖记录缺少代码、正数量或成交价格')); return null }
  out.note = textOf(input.note)
  return out
}

// ---- 富途年度账单 xlsx ----
function futuTable(rawRows) {
  if (!Array.isArray(rawRows)) return null
  const records = recordsOf(rawRows).filter((record) => Array.isArray(record?.cells) && record.cells.some((cell) => !blank(cell)))
  if (!records.length) return null
  const header = records[0].cells.map((cell) => normalize(cell))
  const indexOf = (...names) => { for (const name of names) { const index = header.indexOf(normalize(name)); if (index >= 0) return index } return -1 }
  return { indexOf, data: records.slice(1) }
}
const cellAt = (record, index) => (index >= 0 ? record.cells[index] : undefined)
// 资金进出的业务类型 → kind；金额保持结单原样（带符号）。返回 {kind, warning?}；
// 入出金由结单金额的正负决定方向（来源显式给出带符号金额，方向由来源决定）。
function futuCashKindOf(type, amount) {
  if (/^出入金$/.test(type)) {
    const number = numberOf(amount)
    if (number === null || number === 0) return { kind: 'other', warning: '出入金行缺少可识别金额，方向未知，保留为 other' }
    return { kind: number > 0 ? 'deposit' : 'withdrawal' }
  }
  if (/公司行動|公司行动/.test(type)) return { kind: 'dividend' }
  if (/利息/.test(type)) return { kind: 'interest' }
  if (/稅局|税局/.test(type)) return { kind: 'tax' }
  if (/基金申|基金贖|基金赎/.test(type)) return { kind: 'other', warning: '货币基金申购/赎回是账户内部现金腾挪，归档为 other，不计入出入金' }
  return { kind: 'other', warning: `未知业务类型保留为 other: ${type}` }
}

export async function futuAnnualWorkbook(bytes, metadata, readSheet, { defaultCurrency } = {}) {
  const sheetNames = [...metadata.sheets.keys()]
  const result = emptyResult(sheetNames, '证券-交易流水'), { errors, warnings } = result
  const out = sink(), statement = { provider: 'futu', statementType: 'annual' }
  const read = async (name) => { try { return await readSheet(bytes, name) } catch { return null } }
  const need = (table, names, sheetName) => {
    const missing = names.filter((name) => table.indexOf(name) < 0)
    if (missing.length) { errors.push(issue(0, sheetName, null, `缺少列: ${missing.join('、')}`)); return false }
    return true
  }
  const trades = futuTable(await read('证券-交易流水'))
  if (!trades) { errors.push(issue(0, '证券-交易流水', null, '富途年度账单缺少「证券-交易流水」工作表或该表为空')); return { ...result, statement } }
  if (need(trades, ['品类', '成交时间', '代码名称', '方向', '币种', '数量/面值', '价格', '成交金额', '总费用', '变动金额'], '证券-交易流水')) {
    const col = { category: trades.indexOf('品类'), when: trades.indexOf('成交时间'), code: trades.indexOf('代码名称'), direction: trades.indexOf('方向'), currency: trades.indexOf('币种'), qty: trades.indexOf('数量/面值'), price: trades.indexOf('价格'), gross: trades.indexOf('成交金额'), fee: trades.indexOf('总费用'), net: trades.indexOf('变动金额'), settle: trades.indexOf('交收日期') }
    for (const record of trades.data) {
      const category = textOf(cellAt(record, col.category))
      if (category !== '证券' && category !== '股票') { warnings.push(issue(record.row, '证券-交易流水', '品类', `跳过不支持的品类「${category || '(空)'}」：期权与货币基金请用持仓同步或手工记账核对`)); continue }
      const rawDirection = textOf(cellAt(record, col.direction))
      let direction = rawDirection, forced = false
      if (direction.startsWith('*')) { forced = true; direction = direction.slice(1).trim() }
      const kind = /买入/.test(direction) ? 'buy' : /卖出/.test(direction) ? 'sell' : null
      if (!kind) { errors.push(issue(record.row, '证券-交易流水', '方向', `无法识别交易方向: ${rawDirection}`)); continue }
      const codeName = textOf(cellAt(record, col.code)), split = codeName.search(/\s/)
      const row = statementRowOf({ date: cellAt(record, col.when), kind, originalType: rawDirection, symbol: split < 0 ? codeName : codeName.slice(0, split), name: split < 0 ? '' : codeName.slice(split + 1), currency: cellAt(record, col.currency), qty: cellAt(record, col.qty), price: cellAt(record, col.price), grossAmount: cellAt(record, col.gross), fee: cellAt(record, col.fee), cashAmount: cellAt(record, col.net), note: [forced ? '强平' : '', textOf(cellAt(record, col.settle)) ? `交收 ${textOf(cellAt(record, col.settle))}` : ''].filter(Boolean).join(' · ') }, '证券-交易流水', record.row, out, defaultCurrency)
      if (!row) continue
      if (OPTION_CODE.test(row.symbol || '')) { warnings.push(issue(record.row, '证券-交易流水', 'symbol', '期权成交暂不归档（无权利金与行权口径），请用持仓同步核对')); continue }
      out.rows.push(row)
    }
  }
  const cash = futuTable(await read('证券-资金进出'))
  if (cash && need(cash, ['日期', '类型', '币种', '变动金额'], '证券-资金进出')) {
    for (const record of cash.data) {
      const type = textOf(cellAt(record, cash.indexOf('类型')))
      const mapped = futuCashKindOf(type, cellAt(record, cash.indexOf('变动金额')))
      const row = statementRowOf({ date: cellAt(record, cash.indexOf('日期')), kind: mapped.kind, originalType: type, currency: cellAt(record, cash.indexOf('币种')), cashAmount: cellAt(record, cash.indexOf('变动金额')), note: cellAt(record, cash.indexOf('备注')) }, '证券-资金进出', record.row, out, defaultCurrency)
      if (row) out.rows.push(row)
      if (mapped.warning) warnings.push(issue(record.row, '证券-资金进出', '类型', mapped.warning))
    }
  }
  const assets = futuTable(await read('证券-资产进出'))
  if (assets && need(assets, ['日期', '代码名称', '数量'], '证券-资产进出')) {
    for (const record of assets.data) {
      const remark = textOf(cellAt(record, assets.indexOf('备注')))
      if (/EXP|ASS/i.test(remark)) { warnings.push(issue(record.row, '证券-资产进出', '备注', '期权行权/指派暂不归档，请用持仓同步核对')); continue }
      const kind = /转出|轉出/.test(remark) ? 'security_out' : /转入|轉入/.test(remark) ? 'security_in' : null
      if (!kind) { warnings.push(issue(record.row, '证券-资产进出', '备注', `跳过未识别的资产进出: ${remark || '(空备注)'}`)); continue }
      const codeName = textOf(cellAt(record, assets.indexOf('代码名称'))), split = codeName.search(/\s/)
      const row = statementRowOf({ date: cellAt(record, assets.indexOf('日期')), kind, originalType: remark, symbol: split < 0 ? codeName : codeName.slice(0, split), name: split < 0 ? '' : codeName.slice(split + 1), currency: defaultCurrency, qty: cellAt(record, assets.indexOf('数量')) }, '证券-资产进出', record.row, out, defaultCurrency)
      if (row) out.rows.push(row)
    }
  }
  const positions = futuTable(await read('证券-持仓总览'))
  if (positions && need(positions, ['代码名称', '数量/面值', '币种', '时期类型'], '证券-持仓总览')) {
    for (const record of positions.data) {
      const period = textOf(cellAt(record, positions.indexOf('时期类型')))
      if (period !== '期初' && period !== '期末') continue
      const codeName = textOf(cellAt(record, positions.indexOf('代码名称'))), split = codeName.search(/\s/)
      const qty = numberOf(cellAt(record, positions.indexOf('数量/面值')))
      const marketValue = numberOf(cellAt(record, positions.indexOf('市值')))
      const entry = { symbol: split < 0 ? codeName : codeName.slice(0, split), name: split < 0 ? '' : codeName.slice(split + 1), currency: currencyOf(cellAt(record, positions.indexOf('币种'))) || null, qty, ...(marketValue !== null ? { marketValue } : {}) }
      if (!entry.symbol || entry.qty === null) continue
      const target = period === '期初' ? 'openingPositions' : 'closingPositions'
      statement[target] ||= []; statement[target].push(entry)
      if (statement[target].length > 500) statement[target].pop()
    }
  }
  const overview = futuTable(await read('证券-资金总览'))
  if (overview && need(overview, ['时期类型', '币种', '金额'], '证券-资金总览')) {
    for (const record of overview.data) {
      const period = textOf(cellAt(record, overview.indexOf('时期类型'))), amount = numberOf(cellAt(record, overview.indexOf('金额')))
      if ((period !== '期初' && period !== '期末') || amount === null) continue
      const target = period === '期初' ? 'openingBalance' : 'closingBalance'
      statement[target] ||= []; statement[target].push({ currency: currencyOf(cellAt(record, overview.indexOf('币种'))) || null, amount })
    }
  }
  if (out.rows.length > MAX_ROWS) out.errors.push(issue(0, '证券-交易流水', null, `最多允许 ${MAX_ROWS} 条历史记录 / row limit`))
  // 逐行诊断在 out.sink 里，必须并回结果，否则行的错误/告警会被静默丢弃。
  return { rows: out.rows, errors: [...errors, ...out.errors], warnings: [...warnings, ...out.warnings], sheets: sheetNames, selectedSheet: '证券-交易流水', ignoredSheets: sheetNames.filter((name) => name !== '证券-交易流水'), statement }
}

// ---- 富途證券月結單 PDF（文本层） ----
const FUTU_DIRECTIONS = [['買入開倉', 'buy'], ['賣出平倉', 'sell'], ['賣出開倉', 'sell'], ['買入平倉', 'buy']]
const FUTU_FILL = /(SEHK|NASDAQ|NYSE|ARCA|AMEX|US)\s+(HKD|USD|CNH|CNY|JPY|SGD|CAD|EUR|AUD)\s+(\d{4}\/\d{2}\/\d{2})\s+(\d{4}\/\d{2}\/\d{2})\s+([\d,]+)\s+([\d.]+)\s+([\d,]+\.\d{2})\s+([+-]?[\d,]+\.\d{2})/
const FUTU_CASHFLOW = /^\s*(\d{4}\/\d{2}\/\d{2})\s+(增加|減少|减少)\s+(\S+?)\s+(HKD|USD|CNH|CNY|JPY|SGD|CAD|EUR|AUD)\s+([+-]?[\d,]+\.\d{2})\s*(.*)$/
const FUTU_NAV = /資產淨值/

/** Parse the extracted text layer of one Futu monthly statement PDF. Pure function. */
export function parseFutuMonthlyStatementText(text, { defaultCurrency } = {}) {
  const out = sink(), statement = { provider: 'futu', statementType: 'monthly' }
  let sec = null, pending = null, navSeen = false
  String(text).split(/\r?\n/).forEach((line, index) => {
    const rowNo = index + 1
    if (line.includes('交易-股票和股票期權')) { sec = 'trades'; pending = null; return }
    if (line.includes('資金進出')) { sec = 'cash'; return }
    if (line.includes('資產進出')) { sec = 'asset'; return }
    if (line.includes('期末概覽') || /交易-基金|融資總覽|重要提示/.test(line)) { sec = null; return }
    if (FUTU_NAV.test(line) && !navSeen) {
      const numbers = line.match(/[+-]?[\d,]+\.\d{2}/g)
      const currency = /\(([A-Z]{3})\)/.exec(line)?.[1] || currencyOf(defaultCurrency) || null
      const opening = numbers?.[0] !== undefined ? numberOf(numbers[0]) : null, closing = numbers?.[1] !== undefined ? numberOf(numbers[1]) : null
      if (opening !== null) { statement.openingBalance = [{ currency, amount: opening }]; navSeen = true }
      if (closing !== null) { statement.closingBalance = [{ currency, amount: closing }]; navSeen = true }
      return
    }
    if (sec === 'trades') {
      // 真实月结单里，方向行只写方向（可带 * 强平标记），代码与名称通常在同一成交行或
      // 换行续行里、位于市场/币种字段之前；期权代码 [A-Z]{1,4}YYMMDD[CP]strike 单独识别。
      let body = line.trim(), forced = false
      if (body.startsWith('*')) { forced = true; body = body.slice(1).trim() }
      const direction = FUTU_DIRECTIONS.find(([word]) => body.startsWith(word))
      if (direction) {
        const rest = body.slice(direction[0].length).trim(), tokens = rest.split(/\s+/).filter(Boolean)
        const code = tokens.find((token) => /^[A-Za-z0-9.]+$/.test(token) && !/^(HKD|USD|CNH|CNY|JPY|SGD|CAD|EUR|AUD|SEHK|NASDAQ|NYSE|ARCA|AMEX|US)$/i.test(token) && !/^\d{6,}$/.test(token)) || ''
        pending = { kind: direction[1], forced, code, name: /\(([^)]*)\)/.exec(rest)?.[1] || tokens[tokens.indexOf(code) + 1] || '', option: OPTION_CODE.test(code) }
        return
      }
      const fill = FUTU_FILL.exec(line)
      if (fill) {
        if (!pending) { out.warnings.push(issue(rowNo, '月结单', null, '成交行缺少方向行，跳过')); return }
        const prefix = line.slice(0, fill.index)
        const prefixCode = /(\d{4,5}|[A-Z]{1,4}\d{6}[CP]\d+)/.exec(prefix)?.[1] || ''
        const code = pending.code || prefixCode
        if (pending.option || OPTION_CODE.test(code)) { out.warnings.push(issue(rowNo, '月结单', null, `期权成交暂不归档: ${code || pending.code}`)); return }
        const name = /\(([^)]*)\)/.exec(prefix)?.[1] || pending.name || prefix.replace(prefixCode, '').trim()
        const [, market, currency, when, , qty, price, gross, net] = fill
        const netNumber = numberOf(net), grossNumber = numberOf(gross)
        const fee = netNumber !== null && grossNumber !== null ? Number(Math.abs(Math.abs(netNumber) - grossNumber).toFixed(2)) : null
        const row = statementRowOf({ date: when, kind: pending.kind, originalType: (pending.forced ? '*' : '') + (FUTU_DIRECTIONS.find(([, kind]) => kind === pending.kind)?.[0] || ''), symbol: code, name, market: market === 'SEHK' ? 'HK' : 'US', currency, qty, price, grossAmount: gross, cashAmount: net, fee, note: pending.forced ? '强平' : '' }, '月结单', rowNo, out, defaultCurrency)
        if (row) out.rows.push(row)
      }
      return
    }
    if (sec === 'cash') {
      const cash = FUTU_CASHFLOW.exec(line)
      if (!cash) return
      const [, when, word, type, currency, amount, remark] = cash
      const mapped = futuCashKindOf(type, amount.replace(/[+-]/, ''))
      let signed = amount
      if (mapped.kind !== 'other') {
        const magnitude = numberOf(amount.replace(/[+-]/, ''))
        if (magnitude !== null) signed = String((word === '增加' ? 1 : -1) * magnitude)
      }
      const row = statementRowOf({ date: when, kind: mapped.kind, originalType: type, currency, cashAmount: signed, note: remark }, '月结单', rowNo, out, defaultCurrency)
      if (row) out.rows.push(row)
      if (mapped.warning) out.warnings.push(issue(rowNo, '月结单', null, mapped.warning))
    }
  })
  if (out.rows.length > MAX_ROWS) out.errors.push(issue(0, '月结单', null, `最多允许 ${MAX_ROWS} 条历史记录 / row limit`))
  return { rows: out.rows, errors: out.errors, warnings: out.warnings, statement }
}

export async function readFutuMonthlyPdf(bytes, { defaultCurrency } = {}) {
  const result = emptyResult(['月结单'], '月结单')
  try {
    if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('不是有效的 PDF 文件')
    // 懒加载：unpdf（纯 JS 的 pdf.js 打包，解压约 3 MB，无原生编译）只在真的上传 PDF
    // 时才 import，插件冷启动不受影响。选型说明见 HISTORY-DESIGN.md「对账单导入」。
    const { getDocumentProxy, extractText } = await import('unpdf')
    const doc = await getDocumentProxy(new Uint8Array(bytes))
    const { text } = await extractText(doc, { mergePages: true })
    const parsed = parseFutuMonthlyStatementText(String(text), { defaultCurrency })
    if (!parsed.rows.length && !parsed.statement.openingBalance && !parsed.statement.closingBalance) {
      parsed.errors.push(issue(0, '月结单', null, '未识别出月结单的成交或资金进出内容；请确认这是富途證券月結單 PDF 的文本层'))
    }
    return { ...parsed, sheets: ['月结单'], selectedSheet: '月结单', ignoredSheets: [] }
  } catch (error) {
    result.errors.push(issue(0, '月结单', null, 'PDF 读取失败: ' + (error?.message || String(error))))
    return result
  }
}

// ---- 长桥对账单（JSON / CSV / XLSX 段落布局） ----
// 官方结单 JSON 的段落与字段名是经核实的公开口径（stock_trades/corps/interests/
// account_balance_changes/asset/equity_holdings）；CSV 与 XLSX 采用同名字段的段落布局。
function longbridgeCurrencyOf(record, fallback) {
  const explicit = currencyOf(record.currency)
  if (explicit && /^[A-Z]{3}$/.test(explicit)) return explicit
  const texts = [record.remark, record.name, record.code, record.symbol].map(textOf).filter(Boolean)
  for (const text of texts) {
    const tag = /@\s*([A-Za-z]{3})/.exec(text)?.[1]?.toUpperCase()
    if (tag && /^[A-Z]{3}$/.test(tag)) return tag
  }
  for (const text of texts) {
    const market = LB_SUFFIX.exec(text)?.[2]?.toUpperCase()
    if (market && LB_MARKET_CCY[market]) return LB_MARKET_CCY[market]
  }
  return currencyOf(fallback) || null
}

function longbridgeRowOf(section, record, sheet, rowNo, out, defaultCurrency, notes) {
  if (section === 'stock_trades') {
    const direction = String(record.direction ?? '').trim().toUpperCase()
    const kind = direction === 'BUY' ? 'buy' : direction === 'SELL' ? 'sell' : null
    if (!kind) { out.warnings.push(issue(rowNo, sheet, 'direction', `跳过未知方向: ${textOf(record.direction) || '(空)'}`)); return null }
    const settle = textOf(record.settle_date)
    const row = statementRowOf({ date: record.trade_date, kind, originalType: direction || section, symbol: textOf(record.symbol ?? record.code), name: record.name, currency: record.currency, qty: record.trade_quantity, price: record.trade_price, grossAmount: record.trade_amount, cashAmount: record.clear_amount, note: settle ? `交收 ${settle}` : '' }, sheet, rowNo, out, defaultCurrency)
    // 结单的 clear_amount 已净费用；逐笔费用 = |净额| 与毛额的精确差额，不是猜测。
    if (row && row.fee === null && row.grossAmount !== null && row.cashAmount !== null) row.fee = Number(Math.abs(Math.abs(row.cashAmount) - row.grossAmount).toFixed(2))
    return row
  }
  if (section === 'corps') {
    const amount = record.amount ?? record.net_amount
    if (numberOf(amount) !== null && numberOf(amount) < 0) out.warnings.push(issue(rowNo, sheet, 'amount', '公司行动金额为负数，已按结单原值归档，请核对'))
    return statementRowOf({ date: record.date ?? record.ex_date, kind: 'dividend', originalType: textOf(record.type) || section, symbol: textOf(record.symbol ?? record.code), name: record.name, currency: longbridgeCurrencyOf(record, defaultCurrency), cashAmount: amount, note: record.remark }, sheet, rowNo, out, defaultCurrency)
  }
  if (section === 'interests') {
    return statementRowOf({ date: record.date, kind: 'interest', originalType: textOf(record.type) || section, currency: longbridgeCurrencyOf(record, defaultCurrency), cashAmount: record.total, note: [textOf(record.remark), textOf(record.rate) ? `利率 ${textOf(record.rate)}` : ''].filter(Boolean).join(' · ') }, sheet, rowNo, out, defaultCurrency)
  }
  if (section === 'account_balance_changes') {
    const biz = textOf(record.biz_code), wording = textOf(record.type) + ' ' + textOf(record.remark), lower = wording.toLowerCase()
    if (LB_INTERNAL_BIZ.has(biz) && !LB_DIV_HINTS.some((hint) => lower.includes(hint))) { notes.internalSkips++; return null }
    let kind = LB_DIV_HINTS.some((hint) => lower.includes(hint)) ? 'dividend'
      : /出金|提取|withdraw/i.test(wording) ? 'withdrawal'
      : /入金|存入|deposit/i.test(wording) ? 'deposit' : null
    if (!kind) { out.warnings.push(issue(rowNo, sheet, 'type', `未知业务保留为 other: ${textOf(record.type) || biz || '(空)'}`)); kind = 'other' }
    let cashAmount = record.amount
    const number = numberOf(record.amount)
    if (kind !== 'other' && number !== null && number > 0) cashAmount = STATEMENT_CASH_SIGN[kind] * number
    const symbol = kind === 'dividend' ? (textOf(record.symbol ?? record.code) || LB_SUFFIX.exec(textOf(record.remark))?.[0] || null) : null
    return statementRowOf({ date: record.date, kind, originalType: textOf(record.type) || biz || section, symbol, currency: longbridgeCurrencyOf(record, defaultCurrency), cashAmount, note: record.remark }, sheet, rowNo, out, defaultCurrency)
  }
  return null
}

function longbridgeStatementFromTables(sections, { defaultCurrency } = {}) {
  const out = sink(), notes = { internalSkips: 0 }
  const statement = { provider: 'longbridge', statementType: 'statement' }
  for (const { name, records } of sections) {
    const section = SECTION_NAME(name)
    if (section === 'fund_trades') { out.warnings.push(issue(0, name, null, '货币基金申赎属于现金管理头寸，不归档为交易流水')); continue }
    for (const [index, record] of records.entries()) {
      const rowNo = record.row ?? index + 1
      if (section === 'equity_holdings') {
        const qty = numberOf(record.ledger_quantity), costPrice = numberOf(record.cost_price), code = textOf(record.symbol ?? record.code)
        if (!code || qty === null) continue
        statement.closingPositions ||= []
        statement.closingPositions.push({ symbol: code, name: textOf(record.name), currency: longbridgeCurrencyOf(record, defaultCurrency), qty, ...(costPrice !== null ? { costPrice } : {}) })
        continue
      }
      if (section === 'asset') {
        const amount = numberOf(record.total)
        if (amount === null) continue
        statement.closingBalance ||= []
        statement.closingBalance.push({ currency: longbridgeCurrencyOf(record, defaultCurrency), amount })
        continue
      }
      const row = longbridgeRowOf(section, record, name, rowNo, out, defaultCurrency, notes)
      if (row) out.rows.push(row)
    }
  }
  if (notes.internalSkips) out.warnings.push(issue(0, sections[0].name, null, `跳过 ${notes.internalSkips} 条内部资金腾挪（货币基金申赎、新股退款/中签扣款、应计利息），不作现金流归档`))
  if (out.rows.length > MAX_ROWS) out.errors.push(issue(0, sections[0].name, null, `最多允许 ${MAX_ROWS} 条历史记录 / row limit`))
  const sheetNames = sections.map((section) => section.name)
  return { rows: out.rows, errors: out.errors, warnings: out.warnings, sheets: sheetNames, selectedSheet: sheetNames[0], ignoredSheets: sheetNames.slice(1), statement }
}

// header 行 + 数据行 → 按字段名取值的对象数组；未识别列忽略并告警。
function longbridgeRecordsOf(header, records, name, out) {
  const cells = header.cells ?? header
  const fields = [...cells].map((cell) => String(cell ?? '').trim().toLowerCase())
  fields.forEach((field, index) => { if (!field) out.warnings.push(issue(header.row ?? 1, name, null, `忽略未识别列: ${textOf(cells[index])}`)) })
  return records.map((record) => {
    const row = {}
    fields.forEach((field, index) => { if (field) row[field] = (record.cells ?? record)[index] })
    return row
  })
}

function longbridgeStatementFromJson(data, { defaultCurrency } = {}) {
  const sections = []
  for (const name of ['stock_trades', 'corps', 'interests', 'account_balance_changes', 'equity_holdings', 'asset', 'fund_trades']) {
    if (Array.isArray(data[name])) sections.push({ name, records: data[name].filter((row) => row && typeof row === 'object' && !Array.isArray(row)) })
  }
  if (!sections.length) return null
  return longbridgeStatementFromTables(sections, { defaultCurrency })
}

export function longbridgeStatementFromText(text, { defaultCurrency } = {}) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed.startsWith('{')) return null
  let data
  try { data = JSON.parse(trimmed) } catch { return null }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  return longbridgeStatementFromJson(data, { defaultCurrency })
}

// CSV/TSV 段落布局：段名行（可带 # 前缀）→ 表头行 → 数据行，直到下一个段名。
export function longbridgeSectionsOf(records) {
  const sections = []
  let current = null
  for (const record of records) {
    if (!Array.isArray(record?.cells)) continue
    const nonEmpty = record.cells.filter((cell) => !blank(cell))
    const marker = SECTION_NAME(record.cells[0])
    if (nonEmpty.length <= 2 && LB_SECTIONS.has(marker)) {
      current = { name: marker, header: null, records: [] }
      sections.push(current)
      continue
    }
    if (current) {
      if (!current.header) current.header = record
      else current.records.push(record)
    }
  }
  const complete = sections.filter((section) => section.header)
  return complete.length ? complete.map((section) => ({ name: section.name, header: section.header, records: section.records })) : null
}

export function parseLongbridgeSections(sections, { defaultCurrency } = {}) {
  const out = sink()
  const tables = sections.map((section) => ({ name: section.name, records: longbridgeRecordsOf(section.header, section.records, section.name, out) }))
  const parsed = longbridgeStatementFromTables(tables, { defaultCurrency })
  return { ...parsed, errors: [...out.errors, ...parsed.errors], warnings: [...out.warnings, ...parsed.warnings] }
}

export async function longbridgeStatementWorkbook(bytes, sectionSheets, readSheet, { defaultCurrency } = {}) {
  const out = sink(), tables = []
  for (const name of sectionSheets) {
    let rows = null
    try { rows = await readSheet(bytes, name) } catch { rows = null }
    if (!rows || !rows.length) continue
    const records = recordsOf(rows).filter((record) => Array.isArray(record?.cells) && record.cells.some((cell) => !blank(cell)))
    if (!records.length) continue
    tables.push({ name, records: longbridgeRecordsOf(records[0], records.slice(1), name, out) })
  }
  if (!tables.length) { out.errors.push(issue(0, sectionSheets[0] ?? 'XLSX', null, '长桥对账单工作簿没有可读取的段落')); return { ...emptyResult(sectionSheets, sectionSheets[0]), errors: out.errors, warnings: out.warnings } }
  const parsed = longbridgeStatementFromTables(tables, { defaultCurrency })
  return { ...parsed, errors: [...out.errors, ...parsed.errors], warnings: [...out.warnings, ...parsed.warnings] }
}
