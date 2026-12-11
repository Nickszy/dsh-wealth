import test from 'node:test'
import assert from 'node:assert/strict'
import {getConnectorStatus,normalizeSnapshot} from './connectors.mjs'
const canonical = () => ({ holdings: [{ symbol: '000001', name: '股票', market: 'CN', assetClass: 'stock', currency: 'CNY', qty: 100, avgCost: 10, manualPrice: 11, externalId: 'p1' }], complete: true, warnings: [], queriedAt: '2026-11-06T12:00:00Z', uploadedAt: null, quoteDate: '2026-11-06' })


test('standalone connector catalogue needs no other plugin service',()=>{const rows=getConnectorStatus({get(){throw Error('must not access plugins')}});assert.deepEqual(rows.filter(x=>x.transport==='native').map(x=>x.id),['ths','futu','longbridge','fosun','ib','schwab']);assert.ok(rows.every(x=>x.available))})
test('unknown prices remain null and are never fabricated as zero',()=>{const raw=canonical();raw.holdings[0].manualPrice=null;assert.equal(normalizeSnapshot(raw).holdings[0].manualPrice,null)})
test('normalizer strips unknown fields recursively, returns detached data, accepts numeric decimals', () => {
  const raw = canonical(); raw.secret = 'remove'; raw.holdings[0].accountId = 'remove'; raw.holdings[0].qty = '100.5'; raw.sourceTotals = { cash: '10', secret: 'remove' }
  const result = normalizeSnapshot(raw)
  assert.equal(result.secret, undefined); assert.equal(result.holdings[0].accountId, undefined)
  assert.equal(result.holdings[0].qty, 100.5); assert.deepEqual(result.sourceTotals, { cash: 10 })
  result.holdings[0].name = 'changed'; result.warnings.push('changed')
  assert.equal(raw.holdings[0].name, '股票'); assert.deepEqual(raw.warnings, [])
})
test('normalizer keeps broker transfer totals and their period while stripping unknown keys', () => {
  const raw = canonical()
  raw.sourceTotals = { transferIn: '5600', transferOut: 2400, assetProfit: '-500', assetStart: 1000, assetEnd: 6900, transferFrom: '2000-01-01', transferTo: '2026-11-08', secret: 'remove' }
  assert.deepEqual(normalizeSnapshot(raw).sourceTotals, {
    transferIn: 5600, transferOut: 2400, assetProfit: -500, assetStart: 1000, assetEnd: 6900,
    transferFrom: '2000-01-01', transferTo: '2026-11-08',
  })
})
test('normalizer rejects missing required values, duplicates and invalid metadata', () => {
  for (const field of ['symbol', 'name', 'market', 'currency', 'assetClass', 'qty', 'avgCost', 'manualPrice']) {
    const raw = canonical(); delete raw.holdings[0][field]; assert.throws(() => normalizeSnapshot(raw), undefined, field)
  }
  for (const mutate of [s => { s.complete = 'yes' }, s => { s.warnings = [1] }, s => { s.queriedAt = '2026-02-30' }, s => { s.holdings[0].qty = 'abc' }, s => { s.holdings.push({ ...s.holdings[0], market: 'cn', currency: 'cny' }) }]) {
    const raw = canonical(); mutate(raw); assert.throws(() => normalizeSnapshot(raw))
  }
})
test('a negative quantity is accepted for every asset class: minus means short, not a rejected row', () => {
  const rowFor = (assetClass, extra = {}) => ({
    symbol: assetClass === 'cash' ? 'CASH:USD' : 'SHORT', name: 'fixture', market: assetClass === 'cash' ? 'CASH' : 'US',
    assetClass, currency: 'USD', qty: -99.5, avgCost: 1, manualPrice: 1, ...extra,
  })
  // 所有类别一律放行：负 = 空头（现金则是融资负债），normalizeSnapshot 不翻正、不丢行。
  for (const assetClass of ['stock', 'fund', 'etf', 'bond', 'crypto', 'other', 'cash']) {
    const normalized = normalizeSnapshot({ ...canonical(), holdings: [rowFor(assetClass)] })
    assert.equal(normalized.holdings[0].qty, -99.5, assetClass)
  }
  // 字符串写法同样接受（各适配器会用字符串传数）。
  assert.equal(normalizeSnapshot({ ...canonical(), holdings: [rowFor('stock', { qty: '-1234.56' })] }).holdings[0].qty, -1234.56)
  // 类别大小写不敏感：identity() 已把 assetClass 归一成小写。
  assert.equal(normalizeSnapshot({ ...canonical(), holdings: [rowFor('cash', { assetClass: 'CASH' })] }).holdings[0].qty, -99.5)
  // 放宽的只是符号：非有限 / 非数字的数量仍然拒绝（任何类别都一样）。
  for (const qty of ['abc', '', ' ', Infinity, NaN, true, [], null]) {
    assert.throws(() => normalizeSnapshot({ ...canonical(), holdings: [rowFor('stock', { qty })] }), undefined, String(qty))
  }
  // -0 归一化成 +0（任何类别都一样），Object.is 不再区分。
  for (const assetClass of ['cash', 'stock']) {
    const row = normalizeSnapshot({ ...canonical(), holdings: [rowFor(assetClass, { qty: assetClass === 'cash' ? -0 : '-0' })] }).holdings[0]
    assert.equal(row.qty, 0, assetClass)
    assert.ok(!Object.is(row.qty, -0), `${assetClass} qty must be +0, not -0`)
  }
  // 成交行与持仓行共用同一条数量规则：负数量在 schema 层放行，方向由 side 表达；
  // 账本侧 trade.add 仍要求正数量（见 store.test.mjs 的回归用例）。
  const trade = { symbol: 'AAPL', name: 'Apple', market: 'US', assetClass: 'stock', currency: 'USD', qty: -5, price: 1, date: '2026-11-06', side: 'sell' }
  assert.equal(normalizeSnapshot({ ...canonical(), trades: [trade] }).trades[0].qty, -5)
  // 价格的符号没有放宽：负价格仍然拒绝（数量与价格是两回事）。
  assert.throws(() => normalizeSnapshot({ ...canonical(), holdings: [rowFor('stock', { manualPrice: -1 })] }), /manualPrice must be finite and nonnegative/)
  assert.throws(() => normalizeSnapshot({ ...canonical(), trades: [{ ...trade, price: -1 }] }), /price must be finite and nonnegative/)
})
test('optional trades validate identity, numbers, dates and external IDs, strip unrelated fields', () => {
  const raw = canonical(); raw.trades = [{ ...raw.holdings[0], side: 'buy', price: '11', date: '2026-11-06', fee: '1', secret: 'remove' }]
  const result = normalizeSnapshot(raw)
  assert.equal(result.trades[0].price, 11); assert.equal(result.trades[0].date, '2026-11-06')
  assert.equal(result.trades[0].secret, undefined); assert.equal(result.trades[0].manualPrice, undefined)
  for (const [field, value] of [['price', null], ['qty', 'abc'], ['date', '2026-02-30'], ['externalId', ''], ['fee', -1], ['side', 'short']]) {
    const copy = structuredClone(raw); copy.trades[0][field] = value; assert.throws(() => normalizeSnapshot(copy))
  }
})
test('normalizer keeps broker-reported net assets (futu/longbridge MCP report netAssets, not totalAsset)', () => {
  const raw = canonical()
  raw.sourceTotals = { netAssets: '12345.6', cash: 10 }
  assert.deepEqual(normalizeSnapshot(raw).sourceTotals, { cash: 10, netAssets: 12345.6 })
})
test('normalizer keeps standard net-liquidation fields: signed cash/net totals and per-currency margin debt', () => {
  const raw = canonical()
  // 融资账户：单币种现金合计为负、净清算值为负都不能被非负校验拒（是啥就是啥）。
  raw.sourceTotals = { cash: '-158.23', netLiquidation: '-42.5', grossValue: 38020, currency: 'hkd', marginDebtByCurrency: { USD: '-158.23', SEK: -1234.56 }, secret: 'remove' }
  const result = normalizeSnapshot(raw)
  assert.deepEqual(result.sourceTotals, {
    cash: -158.23, netLiquidation: -42.5, grossValue: 38020, currency: 'HKD',
    marginDebtByCurrency: { USD: -158.23, SEK: -1234.56 },
  })
  // 融资负债映射只收负值（或零）：正值是把资产误报成负债，直接拒绝而不是翻正。
  for (const bad of [
    { marginDebtByCurrency: { USD: 5 } },
    { marginDebtByCurrency: { US: -5 } },
    { marginDebtByCurrency: { USD: 'abc' } },
    { marginDebtByCurrency: { USD: null } },
    { marginDebtByCurrency: null },
    { marginDebtByCurrency: [] },
    { currency: 'US' },
    { currency: 12 },
    { netLiquidation: 'abc' },
    { grossValue: '' },
  ]) {
    const copy = canonical(); copy.sourceTotals = bad
    assert.throws(() => normalizeSnapshot(copy), undefined, JSON.stringify(bad))
  }
  // -0 归一成 +0，与 qty 同一规矩。
  const zero = canonical(); zero.sourceTotals = { marginDebtByCurrency: { USD: '-0' } }
  assert.ok(!Object.is(normalizeSnapshot(zero).sourceTotals.marginDebtByCurrency.USD, -0))
})
test('unknown holding cost survives as null, distinct from a real zero cost', () => {
  const raw = canonical(); raw.holdings[0].avgCost = null
  const result = normalizeSnapshot(raw)
  assert.equal(result.holdings[0].avgCost, null)
  assert.notEqual(result.holdings[0].avgCost, 0)
  raw.holdings[0].avgCost = 0
  assert.equal(normalizeSnapshot(raw).holdings[0].avgCost, 0)
  // 缺字段仍然拒绝（沿用 v1 必填规则）
  delete raw.holdings[0].avgCost
  assert.throws(() => normalizeSnapshot(raw), /avgCost/)
})
test('trades still require a numeric price because a trade defines its own cost', () => {
  const raw = canonical(); raw.trades = [{ ...raw.holdings[0], side: 'buy', price: 11, date: '2026-11-06' }]
  const result = normalizeSnapshot(raw)
  assert.equal(result.trades[0].price, 11)
  assert.equal('avgCost' in result.trades[0], false)
  for (const price of [null, undefined]) {
    const copy = structuredClone(raw); copy.trades[0].price = price
    assert.throws(() => normalizeSnapshot(copy), /price/)
  }
})
test('coverage segments derive complete and replace an explicit complete flag', () => {
  const allFull = canonical(); delete allFull.complete; allFull.coverage = { stock: 'full', cash: 'full' }
  const derived = normalizeSnapshot(allFull)
  assert.equal(derived.complete, true)
  assert.deepEqual(derived.coverage, { stock: 'full', cash: 'full' })
  for (const state of ['partial', 'failed']) {
    const raw = canonical(); raw.complete = true; raw.coverage = { stock: 'full', cash: state }
    assert.equal(normalizeSnapshot(raw).complete, false, state)
  }
  // 无 coverage 时保持 v1 行为：complete 必填且原样保留
  const v1 = canonical()
  assert.equal(normalizeSnapshot(v1).complete, true)
  assert.ok(!('coverage' in normalizeSnapshot(v1)))
})
test('coverage rejects unknown segments, invalid states and non-object values', () => {
  for (const coverage of [{ etf: 'full' }, { stock: 'unknown' }, { stock: 1 }, { stock: null }, [], 'full']) {
    const raw = canonical(); raw.coverage = coverage
    assert.throws(() => normalizeSnapshot(raw), undefined, JSON.stringify(coverage))
  }
  const badComplete = canonical(); badComplete.coverage = { stock: 'full' }; badComplete.complete = 'yes'
  assert.throws(() => normalizeSnapshot(badComplete), /complete must be boolean/)
})
test('v2 warning objects normalize to display strings plus severity details', () => {
  const raw = canonical()
  raw.warnings = ['FUTU_MCP_MISSING_COST:US.AAPL', { code: 'QUOTE_DATE_UNAVAILABLE', severity: 'info', message: '行情日期缺失' }, { code: 'COST_UNAVAILABLE' }]
  const result = normalizeSnapshot(raw)
  assert.deepEqual(result.warnings, ['FUTU_MCP_MISSING_COST:US.AAPL', '行情日期缺失', 'COST_UNAVAILABLE'])
  assert.deepEqual(result.warningDetails, [
    { code: 'FUTU_MCP_MISSING_COST', severity: 'degraded', message: 'FUTU_MCP_MISSING_COST:US.AAPL' },
    { code: 'QUOTE_DATE_UNAVAILABLE', severity: 'info', message: '行情日期缺失' },
    { code: 'COST_UNAVAILABLE', severity: 'degraded', message: 'COST_UNAVAILABLE' },
  ])
  // 字符串缺冒号时取前 40 字符并大写；对象缺 severity 默认 degraded。
  const long = normalizeSnapshot({ ...canonical(), warnings: ['x'.repeat(60)] })
  assert.equal(long.warningDetails[0].code, 'X'.repeat(40))
  assert.equal(long.warningDetails[0].severity, 'degraded')
  result.warningDetails.push({ code: 'MUTATED' })
  assert.equal(raw.warnings.length, 3)
})
test('v2 warning validation rejects bad codes, messages and severities', () => {
  for (const warning of [{ severity: 'info' }, { code: '' }, { code: 1 }, { code: 'X', severity: 'warn' }, { code: 'X', severity: 'INFO' }, { code: 'X', message: 5 }, { code: 'X', message: '' }]) {
    const raw = canonical(); raw.warnings = [warning]
    assert.throws(() => normalizeSnapshot(raw), undefined, JSON.stringify(warning))
  }
})
test('v1 string warnings output stays byte-identical to before', () => {
  const raw = canonical(); raw.warnings = ['PARTIAL', 'FUTU_MCP_COST_UNAVAILABLE:US.AAPL']
  const result = normalizeSnapshot(raw)
  assert.deepEqual(result.warnings, ['PARTIAL', 'FUTU_MCP_COST_UNAVAILABLE:US.AAPL'])
})

test('normalizer keeps a raw source code across repeated normalization passes', () => {
  const raw = canonical()
  raw.holdings = [{ symbol: '700.HK', name: '腾讯控股', market: 'HK', assetClass: 'stock', currency: 'HKD', qty: 100, avgCost: 300, manualPrice: 420, externalId: 'p2' }]
  const first = normalizeSnapshot(raw)
  assert.equal(first.holdings[0].symbol, '00700')
  assert.equal(first.holdings[0].sourceSymbol, '700.HK')
  const second = normalizeSnapshot(first)
  assert.equal(second.holdings[0].symbol, '00700')
  assert.equal(second.holdings[0].sourceSymbol, '700.HK', 'second pass must not drop the archived spelling')
  const declared = canonical()
  declared.holdings = [{ symbol: '00700', name: '腾讯控股', market: 'HK', assetClass: 'stock', currency: 'HKD', qty: 1, avgCost: 300, manualPrice: 420, sourceSymbol: 'HK.00700' }]
  assert.equal(normalizeSnapshot(declared).holdings[0].sourceSymbol, 'HK.00700')
  const tooLong = canonical()
  tooLong.holdings = [{ symbol: '00700', name: '腾讯控股', market: 'HK', assetClass: 'stock', currency: 'HKD', qty: 1, avgCost: 300, manualPrice: 420, sourceSymbol: 'x'.repeat(65) }]
  assert.throws(() => normalizeSnapshot(tooLong), /sourceSymbol/)
})
