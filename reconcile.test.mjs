import test from 'node:test'
import assert from 'node:assert/strict'
import { reconcile, reconcileSummary } from './reconcile.mjs'
import { analyze } from './analytics.mjs'

// 三个既有账本结构：一个对得上、一个缺银证转账、一个有未归档区间。
const base = () => ({ version: 1, baseCurrency: 'CNY', fx: { CNY: 1 }, accounts: [{ id: 'A', name: '示例券商', currency: 'CNY', type: 'broker' }], instruments: [{ id: 'CASH', symbol: 'CASH:CNY', market: 'CASH', assetClass: 'cash', currency: 'CNY' }], holdings: [{ id: 'H', accountId: 'A', instrumentId: 'CASH', qty: 1000, avgCost: 1, manualPrice: 1, currency: 'CNY' }], trades: [], historyEvents: [], historyBatches: [], snapshots: [], updatedAt: null })
const cashEvent = (kind, amount, date = '2026-01-02') => ({ id: 'E' + Math.random(), accountId: 'A', kind, date, cashAmount: amount, currency: 'CNY' })

test('a fully archived account reconciles: source total, statement balance and flows all match cash', () => {
  const db = base()
  db.accounts[0].sourceTotals = { totalAsset: 1000 }
  db.accounts[0].sourceQueriedAt = '2026-02-01T00:00:00Z'
  db.historyEvents = [cashEvent('deposit', 5000), cashEvent('withdrawal', -1000), { ...cashEvent('buy', -3000), symbol: '600000', qty: 30, price: 100 }]
  db.historyBatches = [{ id: 'B1', accountId: 'A', importedAt: '2026-02-01T00:00:00Z', statement: { provider: 'futu', statementType: 'annual', closingBalance: [{ currency: 'CNY', amount: 1000 }] } }]
  const report = reconcile(db)
  const account = report.accounts[0]
  assert.equal(account.checks.find((check) => check.id === 'source-vs-holdings').status, 'match')
  assert.equal(account.checks.find((check) => check.id === 'statement-vs-cash').status, 'match')
  assert.equal(account.checks.find((check) => check.id === 'flows-vs-cash').status, 'match')
  assert.equal(report.summary.mismatched, 0)
  assert.match(reconcileSummary(db).accounts[0].status, /match/)
})

test('an account missing its bank transfers is flagged with the specific cause', () => {
  const db = base()
  db.historyEvents = [cashEvent('deposit', 5000)] // 只有一笔入金，缺券商侧的买入/出金流水
  db.historyBatches = [{ id: 'B1', accountId: 'A', importedAt: '2026-02-01T00:00:00Z', statement: { provider: 'futu', statementType: 'monthly', closingBalance: [{ currency: 'CNY', amount: 3000 }] } }]
  const report = reconcile(db, { sources: [{ accountId: 'A', connector: 'ths' }] })
  const account = report.accounts[0]
  const statementCheck = account.checks.find((check) => check.id === 'statement-vs-cash')
  assert.equal(statementCheck.status, 'mismatch')
  assert.equal(statementCheck.diff, -2000) // 现金 1000 vs 账单 3000
  assert.ok(statementCheck.possibleCauses.some((cause) => cause.code === 'bank-transfer-missing'))
  const flowCheck = account.checks.find((check) => check.id === 'flows-vs-cash')
  assert.equal(flowCheck.status, 'mismatch')
  assert.ok(flowCheck.possibleCauses.some((cause) => cause.code === 'bank-transfer-missing'))
  assert.equal(report.summary.mismatched, 1)
})

test('an account with an unarchived range is flagged as a range gap, not a transfer problem', () => {
  const db = base()
  db.historyEvents = [cashEvent('deposit', 5000, '2025-06-01')] // 流水只覆盖 2025-06，之后的时段没归档
  const report = reconcile(db, { sources: [{ accountId: 'A', connector: 'futu' }] })
  const account = report.accounts[0]
  const flowCheck = account.checks.find((check) => check.id === 'flows-vs-cash')
  assert.equal(flowCheck.status, 'mismatch')
  assert.ok(flowCheck.possibleCauses.some((cause) => cause.code === 'unarchived-range'))
  assert.ok(!flowCheck.possibleCauses.some((cause) => cause.code === 'bank-transfer-missing'))
  assert.deepEqual(flowCheck.range, { from: '2025-06-01', to: '2025-06-01' })
})

test('missing FX, missing cash row and unknown cash amounts stay unknown instead of guessing', () => {
  const db = base()
  db.accounts.push({ id: 'U', name: '美元账户', currency: 'USD', type: 'broker' })
  db.accounts[1].sourceTotals = { totalAsset: 500 }
  const report = reconcile(db)
  const usd = report.accounts.find((account) => account.accountId === 'U')
  const sourceCheck = usd.checks.find((check) => check.id === 'source-vs-holdings')
  assert.equal(sourceCheck.status, 'unknown')
  assert.ok(sourceCheck.possibleCauses.some((cause) => cause.code === 'fx-missing'))
  // 有账单余额但没有现金行 → unknown + cash-not-recorded。
  db.historyBatches = [{ id: 'B2', accountId: 'U', importedAt: '2026-02-01T00:00:00Z', statement: { closingBalance: [{ currency: 'USD', amount: 500 }] } }]
  const withStatement = reconcile(db).accounts.find((account) => account.accountId === 'U')
  const statementCheck = withStatement.checks.find((check) => check.id === 'statement-vs-cash')
  assert.equal(statementCheck.status, 'unknown')
  assert.ok(statementCheck.possibleCauses.some((cause) => cause.code === 'cash-not-recorded'))
})

test('analyze() exposes the reconciliation in quality and warns when accounts mismatch', () => {
  const db = base()
  db.historyEvents = [cashEvent('deposit', 5000)]
  db.historyBatches = [{ id: 'B1', accountId: 'A', importedAt: '2026-02-01T00:00:00Z', statement: { closingBalance: [{ currency: 'CNY', amount: 3000 }] } }]
  const report = analyze(db)
  assert.equal(report.quality.reconciliation.summary.mismatched, 1)
  assert.ok(report.quality.warnings.some((line) => /对不上/.test(line)))
  assert.equal(report.quality.reconciliation.accounts[0].checks.length > 0, true)
})
