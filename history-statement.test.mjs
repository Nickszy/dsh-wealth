import test from 'node:test'
import assert from 'node:assert/strict'
import { readHistoryFile } from './history-file.mjs'
import { parseFutuMonthlyStatementText } from './history-statement.mjs'
import { createHistoryService } from './history.mjs'
import { workbook, textLayerPdf, longbridgeSectionCsv, futuAnnualSheets } from './statement-fixtures.mjs'

// 所有夹具为合成样本：金额、代码、备注均为示例值，不含任何真实账户或账单。
// 格式依据（只借方法，不复制代码）：
//   - 富途年度账单 xlsx / 月結單 PDF：BH-M87/futu-statement-skill（MIT）记载的工作表/段落结构；
//   - 长桥对账单：BH-M87/longbridge-statement-skill（MIT）记载的官方结单 JSON 段落与字段名。
// 详见 HISTORY-DESIGN.md「对账单导入」。

const byKind = (rows, kind) => rows.filter((row) => row.kind === kind)

test('Futu annual xlsx: trades, cash flows, asset moves and statement metadata', async () => {
  const r = await readHistoryFile({ fileBase64: workbook(futuAnnualSheets()), fileName: 'futu-annual.xlsx', defaultCurrency: 'HKD' })
  assert.deepEqual(r.errors, [])
  // 3 笔证券成交（强平仍为卖出）；期权与货币基金品类跳过并告警。
  assert.equal(byKind(r.rows, 'buy').length, 1)
  const sells = byKind(r.rows, 'sell')
  assert.equal(sells.length, 2)
  const buy = byKind(r.rows, 'buy')[0]
  assert.deepEqual([buy.date, buy.symbol, buy.currency, buy.qty, buy.price, buy.grossAmount, buy.cashAmount, buy.fee], ['2025-01-27', '00700', 'HKD', 100, 3.5, 350, -351, 1])
  const forced = sells.find((row) => row.note.startsWith('强平'))
  assert.ok(forced); assert.equal(forced.cashAmount, 204)
  // 资金进出：入金/出金按金额正负定向，股息、利息、税、未知各成一类。
  assert.deepEqual(byKind(r.rows, 'deposit').map((row) => row.cashAmount), [10000])
  assert.deepEqual(byKind(r.rows, 'withdrawal').map((row) => row.cashAmount), [-351])
  assert.deepEqual(byKind(r.rows, 'dividend').map((row) => row.cashAmount), [20.5])
  assert.deepEqual(byKind(r.rows, 'interest').map((row) => row.cashAmount), [-3.3])
  assert.deepEqual(byKind(r.rows, 'tax').map((row) => row.cashAmount), [-100])
  // 货币基金申赎与未知类型保留为 other，金额照录（不猜、不丢）。
  const others = byKind(r.rows, 'other')
  assert.deepEqual(others.map((row) => row.cashAmount).sort((a, b) => a - b), [7.7, 1000])
  assert.ok(r.warnings.some((w) => w.field === '类型' && /货币基金/.test(w.message)))
  assert.ok(r.warnings.some((w) => w.field === '类型' && /未知业务类型/.test(w.message)))
  assert.ok(r.warnings.some((w) => /品类/.test(w.field) && /期权/.test(w.message)))
  // 资产进出：股份转入归档；期权到期事件跳过。
  assert.deepEqual(byKind(r.rows, 'security_in').map((row) => [row.symbol, row.qty]), [['00386', 500]])
  assert.ok(r.warnings.some((w) => /EXP/.test(w.field || '') || /期权行权/.test(w.message)))
  // 批次元数据：期初/期末持仓与现金余额，供对账使用（不生成持仓）。
  assert.equal(r.statement.provider, 'futu')
  assert.equal(r.statement.statementType, 'annual')
  assert.deepEqual(r.statement.openingPositions.map((p) => [p.symbol, p.qty, p.marketValue]), [['00700', 50, 205]])
  assert.deepEqual(r.statement.closingPositions.map((p) => [p.symbol, p.qty]), [['00700', 50]])
  assert.deepEqual(r.statement.closingBalance, [{ currency: 'HKD', amount: 9699.2 }])
  assert.deepEqual(r.statement.openingBalance, [{ currency: 'HKD', amount: 9649 }])
  assert.ok(r.rows.every((row) => row.sheet && row.row > 1))
})

test('Futu annual xlsx: missing required columns is an explicit error, not a silent skip', async () => {
  const sheets = [['证券-交易流水', [['品类', '成交时间', '代码名称'], ['证券', '2025/01/27 09:30:00', '00700 腾讯控股']]]]
  const r = await readHistoryFile({ fileBase64: workbook(sheets), fileName: 'futu-annual.xlsx' })
  assert.equal(r.rows.length, 0)
  assert.ok(r.errors.some((e) => /缺少列/.test(e.message)))
})

test('Futu annual xlsx: a bad statement row surfaces its row-level error instead of vanishing', async () => {
  const sheets = [['证券-交易流水', [
    ['品类', '成交时间', '代码名称', '方向', '币种', '数量/面值', '价格', '成交金额', '总费用', '变动金额'],
    ['证券', '2026-02-30 09:30:00', '00700 腾讯控股', '买入开仓', 'HKD', 100, 3.5, 350, 1, -351],
  ]]]
  const r = await readHistoryFile({ fileBase64: workbook(sheets), fileName: 'futu-annual.xlsx' })
  assert.equal(r.rows.length, 0)
  assert.ok(r.errors.some((e) => e.field === 'date' && e.row === 2))
})

test('Futu monthly statement text layer: trades, cash flows, NAV and option skip', () => {
  const text = [
    '富途證券 2025年1月 月結單（示例）',
    '資產組合摘要',
    '資產淨值(HKD) 9,000.00 9,649.00',
    '交易-股票和股票期權',
    '買入開倉',
    '00700 騰訊控股 SEHK HKD 2025/01/27 2025/01/29 100 3.50 350.00 -351.00',
    '*賣出平倉',
    '00700 騰訊控股 SEHK HKD 2025/03/12 2025/03/14 50 4.10 205.00 204.00',
    '賣出開倉',
    'XOP251217C00450000 示例期权 SEHK HKD 2025/03/13 2025/03/14 1 120.00 120.00 118.70',
    '資金進出',
    '2025/01/02 增加 出入金 HKD +10,000.00 轉數快入金',
    '2025/01/31 增加 公司行動 HKD +20.50 F/D SEHK 00700',
    '2025/02/28 減少 月度利息扣除 HKD -3.30 融資月息',
    '2025/03/16 減少 神秘業務 HKD -7.70 未知類型示例',
    '融資總覽',
    '2025/01/31 0.00 0.00',
  ].join('\n')
  const r = parseFutuMonthlyStatementText(text, { defaultCurrency: 'HKD' })
  assert.deepEqual(r.errors, [])
  const buy = byKind(r.rows, 'buy')[0]
  assert.deepEqual([buy.date, buy.symbol, buy.market, buy.currency, buy.qty, buy.price, buy.grossAmount, buy.cashAmount, buy.fee], ['2025-01-27', '00700', 'HK', 'HKD', 100, 3.5, 350, -351, 1])
  const sell = byKind(r.rows, 'sell')[0]
  assert.equal(sell.cashAmount, 204); assert.equal(sell.note, '强平')
  assert.equal(byKind(r.rows, 'deposit')[0].cashAmount, 10000)
  assert.equal(byKind(r.rows, 'dividend')[0].cashAmount, 20.5)
  assert.equal(byKind(r.rows, 'interest')[0].cashAmount, -3.3)
  assert.equal(byKind(r.rows, 'other')[0].cashAmount, -7.7)
  assert.ok(r.warnings.some((w) => /期权成交暂不归档/.test(w.message)))
  assert.ok(r.warnings.some((w) => /未知业务类型/.test(w.message)))
  assert.deepEqual(r.statement.openingBalance, [{ currency: 'HKD', amount: 9000 }])
  assert.deepEqual(r.statement.closingBalance, [{ currency: 'HKD', amount: 9649 }])
})

test('Futu monthly statement PDF: real text-layer extraction end to end, and honest failure on non-statements', async () => {
  const lines = [
    '資產淨值(HKD) 9,000.00 9,649.00',
    '交易-股票和股票期權',
    '買入開倉',
    '00700 騰訊控股 SEHK HKD 2025/01/27 2025/01/29 100 3.50 350.00 -351.00',
    '資金進出',
    '2025/01/02 增加 出入金 HKD +10,000.00 轉數快入金',
  ]
  const r = await readHistoryFile({ fileBase64: textLayerPdf(lines).toString('base64'), fileName: 'futu-monthly.pdf', defaultCurrency: 'HKD' })
  assert.deepEqual(r.errors, [])
  assert.equal(r.rows.length, 2)
  assert.equal(byKind(r.rows, 'buy')[0].symbol, '00700')
  assert.equal(byKind(r.rows, 'deposit')[0].cashAmount, 10000)
  assert.deepEqual(r.statement.closingBalance, [{ currency: 'HKD', amount: 9649 }])
  const plain = await readHistoryFile({ fileBase64: textLayerPdf(['Hello, a plain PDF without statement sections']).toString('base64'), fileName: 'other.pdf' })
  assert.equal(plain.rows.length, 0)
  assert.ok(plain.errors.some((e) => /未识别出月结单/.test(e.message)))
})

test('Longbridge statement JSON: trades, dividends, interest, balance changes and metadata', async () => {
  const data = {
    stock_trades: [
      { trade_date: '2025-01-27', settle_date: '2025-01-29', code: '700.HK', name: '腾讯控股', direction: 'BUY', currency: 'HKD', trade_quantity: 100, trade_price: 3.5, trade_amount: 350, clear_amount: -351 },
      { trade_date: '2025-02-06', code: 'AAPL.US', name: '苹果公司', direction: 'SELL', currency: 'USD', trade_quantity: 10, trade_price: 190.5, trade_amount: 1905, clear_amount: 1903.95 },
    ],
    corps: [
      { date: '2025-01-31', symbol: '700.HK', remark: 'Cash Dividend 700.HK', amount: 20.5, currency: '' },
      { ex_date: '2025-02-10', name: '示例基金', remark: 'Cash Dividend @USD', amount: 2.2 },
    ],
    interests: [{ date: '2025-02-28', total: -12.5, rate: '6.8%', remark: '融资利息', currency: 'HKD' }],
    account_balance_changes: [
      { date: '2025-01-02', biz_code: 'CASH', type: '出金', remark: '银行提款', amount: 1000, currency: 'HKD' },
      { date: '2025-01-03', biz_code: 'LMMFP', type: '基金申购', remark: '货币基金', amount: -5000, currency: 'HKD' },
      { date: '2025-01-04', biz_code: 'CASH', type: '入金', remark: '存入', amount: 3000, currency: 'HKD' },
      { date: '2025-01-05', biz_code: 'LIPOALDR', type: '股息', remark: '股息派发 700.HK', amount: 8.8 },
      { date: '2025-01-06', biz_code: 'CASH', type: '神秘', remark: '未知', amount: 1.1, currency: 'HKD' },
    ],
    equity_holdings: [{ code: '700.HK', name: '腾讯控股', ledger_quantity: 50, cost_price: 300, currency: 'HKD' }],
    asset: [{ currency: 'HKD', total: 9649.2 }],
    fund_trades: [{ trade_date: '2025-01-03', code: 'MMF', trade_quantity: 1000 }],
  }
  const r = await readHistoryFile({ text: JSON.stringify(data), fileName: 'longbridge-statement.json' })
  assert.deepEqual(r.errors, [])
  const buy = byKind(r.rows, 'buy')[0]
  // clear_amount 已净费用：逐笔费用是精确差额。
  assert.deepEqual([buy.symbol, buy.market, buy.currency, buy.fee, buy.cashAmount], ['700', 'HK', 'HKD', 1, -351])
  assert.equal(byKind(r.rows, 'sell')[0].fee, 1.05)
  const dividends = byKind(r.rows, 'dividend')
  // 结单币种留空时按 CODE.MARKET 后缀 / @CCY 标签恢复，不是推断金额单位。
  assert.deepEqual(dividends.map((row) => [row.cashAmount, row.currency]), [[20.5, 'HKD'], [2.2, 'USD'], [8.8, 'HKD']])
  assert.equal(dividends[0].symbol, '700')
  assert.equal(byKind(r.rows, 'interest')[0].cashAmount, -12.5)
  assert.deepEqual(byKind(r.rows, 'withdrawal').map((row) => row.cashAmount), [-1000])
  assert.deepEqual(byKind(r.rows, 'deposit').map((row) => row.cashAmount), [3000])
  assert.deepEqual(byKind(r.rows, 'other').map((row) => row.cashAmount), [1.1])
  assert.ok(r.warnings.some((w) => /内部资金腾挪/.test(w.message)))
  assert.ok(r.warnings.some((w) => /未知业务保留为 other/.test(w.message)))
  assert.ok(r.warnings.some((w) => /货币基金申赎/.test(w.message)))
  assert.deepEqual(r.statement.closingPositions, [{ symbol: '700.HK', name: '腾讯控股', currency: 'HKD', qty: 50, costPrice: 300 }])
  assert.deepEqual(r.statement.closingBalance, [{ currency: 'HKD', amount: 9649.2 }])
})

test('Longbridge statement CSV section layout and XLSX section workbook', async () => {
  const csv = longbridgeSectionCsv([
    { name: 'stock_trades', header: ['trade_date', 'code', 'name', 'direction', 'currency', 'trade_quantity', 'trade_price', 'trade_amount', 'clear_amount'], rows: [['2025-01-27', '700.HK', '腾讯控股', 'BUY', 'HKD', '100', '3.5', '350', '-351']] },
    { name: 'interests', header: ['date', 'total', 'currency'], rows: [['2025-02-28', '-12.5', 'HKD']] },
    { name: 'asset', header: ['currency', 'total'], rows: [['HKD', '9649.2']] },
  ])
  const r = await readHistoryFile({ text: csv, fileName: 'longbridge-statement.csv' })
  assert.deepEqual(r.errors, [])
  assert.equal(byKind(r.rows, 'buy').length, 1)
  assert.equal(byKind(r.rows, 'interest')[0].cashAmount, -12.5)
  assert.deepEqual(r.statement.closingBalance, [{ currency: 'HKD', amount: 9649.2 }])
  const xlsx = workbook([
    ['stock_trades', [['trade_date', 'code', 'name', 'direction', 'currency', 'trade_quantity', 'trade_price', 'trade_amount', 'clear_amount'], ['2025-01-27', '700.HK', '腾讯控股', 'SELL', 'HKD', 100, 3.5, 350, 349]]],
    ['corps', [['date', 'symbol', 'remark', 'amount'], ['2025-01-31', '700.HK', 'Cash Dividend 700.HK', 20.5]]],
  ])
  const x = await readHistoryFile({ fileBase64: xlsx, fileName: 'longbridge-statement.xlsx' })
  assert.deepEqual(x.errors, [])
  assert.equal(byKind(x.rows, 'sell')[0].cashAmount, 349)
  assert.equal(byKind(x.rows, 'dividend')[0].cashAmount, 20.5)
})

test('Longbridge statement: missing currency stays null with a warning unless a default is chosen', async () => {
  const data = { corps: [{ date: '2025-01-31', name: '示例', amount: 5 }] }
  const bare = await readHistoryFile({ text: JSON.stringify(data), fileName: 's.json' })
  assert.equal(bare.rows[0].currency, null)
  assert.ok(bare.warnings.some((w) => w.field === 'currency'))
  const chosen = await readHistoryFile({ text: JSON.stringify(data), fileName: 's.json', defaultCurrency: 'CNY' })
  assert.equal(chosen.rows[0].currency, 'CNY')
})

test('A JSON file that is not a Longbridge statement is rejected explicitly', async () => {
  const r = await readHistoryFile({ text: '{"foo":1}', fileName: 'random.json' })
  assert.equal(r.rows.length, 0)
  assert.ok(r.errors.some((e) => /长桥对账单/.test(e.message)))
})

test('Statement metadata lands in the history batch and never creates holdings', async () => {
  const fileBase64 = workbook(futuAnnualSheets())
  let db = { version: 1, baseCurrency: 'CNY', fx: { CNY: 1, HKD: 0.92 }, accounts: [{ id: 'A', name: '示例券商', currency: 'HKD' }], instruments: [], holdings: [], trades: [], historyEvents: [], historyBatches: [], snapshots: [], updatedAt: null }
  const service = createHistoryService({ load: () => structuredClone(db), save: (staged) => { db = structuredClone(staged) }, readHistoryFile })
  const preview = await service.preview({ accountId: 'A', method: 'file', fileBase64, fileName: 'futu-annual.xlsx', defaultCurrency: 'HKD' })
  assert.ok(preview.statement.closingBalance.length)
  const committed = service.commit({ token: preview.token })
  assert.ok(committed.result.imported > 0)
  assert.deepEqual(db.holdings, [])
  assert.deepEqual(db.trades, [])
  assert.equal(db.historyBatches.length, 1)
  assert.deepEqual(db.historyBatches[0].statement.closingBalance, [{ currency: 'HKD', amount: 9699.2 }])
  assert.ok(db.historyEvents.every((event) => event.archiveOnly && event.accountId === 'A'))
})
