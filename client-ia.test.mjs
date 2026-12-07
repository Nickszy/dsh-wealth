import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Slate Ops Hub 重设计：导航归位（三块主区）、简版分析字段挑选、待补录横幅触发条件。
// 这些都是 client.js 里的纯函数，抽出来单独锁定它们的口径，避免以后重排 IA 时悄悄回归。

function scan(src, i, onCode) {
  let mode = 'code'
  let quote = ''
  for (; i < src.length; i++) {
    const c = src[i]
    const next = src[i + 1]
    if (mode === 'line') { if (c === '\n') mode = 'code'; continue }
    if (mode === 'block') { if (c === '*' && next === '/') { mode = 'code'; i++ } continue }
    if (mode === 'string') { if (c === '\\') { i++; continue } if (c === quote) mode = 'code'; continue }
    if (c === '/' && next === '/') { mode = 'line'; i++; continue }
    if (c === '/' && next === '*') { mode = 'block'; i++; continue }
    if (c === '"' || c === "'" || c === '`') { mode = 'string'; quote = c; continue }
    const jump = onCode(c, i)
    if (jump != null) return jump
  }
  return -1
}

function extractFunction(src, name) {
  const start = src.indexOf(`function ${name}(`)
  assert.notEqual(start, -1, `missing function ${name}`)
  const parenAt = src.indexOf('(', start)
  let paren = 0
  const paramsEnd = scan(src, parenAt, (c, i) => {
    if (c === '(') paren++
    else if (c === ')') { paren--; if (paren === 0) return i }
    return null
  })
  assert.notEqual(paramsEnd, -1, `unclosed params of ${name}`)
  const bodyAt = src.indexOf('{', paramsEnd)
  let depth = 0
  const bodyEnd = scan(src, bodyAt, (c, i) => {
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return i }
    return null
  })
  assert.notEqual(bodyEnd, -1, `unclosed function ${name}`)
  return src.slice(start, bodyEnd + 1)
}

function extractConst(src, name) {
  // 抽取 `const NAME = { ... }` / `= [ ... ]` 这类顶层常量：从等号起找到初始值
  // 开始括号的匹配闭合处（对象/数组字面量本身即可界定，无需依赖分号）。
  const decl = src.indexOf(`const ${name} =`)
  assert.notEqual(decl, -1, `missing const ${name}`)
  let i = src.indexOf('=', decl) + 1
  while (i < src.length && /\s/.test(src[i])) i++
  let depth = 0
  const opened = src[i] === '{' || src[i] === '['
  if (!opened) throw new Error(`const ${name} is not an object/array literal`)
  for (; i < src.length; i++) {
    const c = src[i]
    if (c === '{' || c === '[' || c === '(') depth++
    else if (c === '}' || c === ']' || c === ')') { depth--; if (depth === 0) return src.slice(decl, i + 1) }
  }
  throw new Error(`unclosed const ${name}`)
}

function loadHelpers() {
  const src = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const body = [
    extractConst(src, 'IA'),
    extractConst(src, 'LITE_ANALYSIS_FIELDS'),
    extractFunction(src, 'primaryOfSub'),
    extractFunction(src, 'firstTabOfPrimary'),
    extractFunction(src, 'pickLiteAnalysis'),
    extractFunction(src, 'toBackfillItems'),
    'return { IA, LITE_ANALYSIS_FIELDS, primaryOfSub, firstTabOfPrimary, pickLiteAnalysis, toBackfillItems }',
  ].join('\n')
  return new Function(body)()
}

const H = loadHelpers()

test('IA 收敛为三块主区，且旧的六标签都各有去处', () => {
  assert.deepEqual(H.IA.primary.map((g) => g.id), ['data', 'manual', 'settings'])
  // 每个原始功能都能在某个主区的子标签里到达。
  const allSubs = H.IA.primary.flatMap((g) => g.subs)
  for (const sub of ['dashboard', 'accounts', 'holdings', 'trades', 'analysis', 'manual', 'history', 'connections', 'members', 'audit', 'life', 'advanced']) {
    assert.ok(allSubs.includes(sub), `子标签应覆盖「${sub}」`)
  }
  // 生活账单与高级分析降权但可达：在「授权与设置」下，而不是主视线。
  assert.equal(H.primaryOfSub('life'), 'settings')
  assert.equal(H.primaryOfSub('advanced'), 'settings')
  assert.equal(H.primaryOfSub('analysis'), 'data')
  assert.equal(H.primaryOfSub('manual'), 'manual')
})

test('firstTabOfPrimary 落到每个主区的首个子标签（默认数据 = 仪表盘）', () => {
  assert.equal(H.firstTabOfPrimary('data'), 'dashboard')
  assert.equal(H.firstTabOfPrimary('manual'), 'manual')
  assert.equal(H.firstTabOfPrimary('settings'), 'connections')
  assert.equal(H.firstTabOfPrimary('nope'), 'dashboard')
})

test('pickLiteAnalysis 只挑首屏需要的五个字段，不搬重指标', () => {
  const summary = {
    totalValueBase: 886404.18, totalCostBase: 822185.68, totalPnlBase: 64218.5,
    assetClasses: [
      { assetClass: 'stock', valueBase: 480431.07, weight: 0.542 },
      { assetClass: 'bond', valueBase: 202100.15, weight: 0.228 },
      { assetClass: 'cash', valueBase: 0, weight: 0 }, // 0 权重被过滤
    ],
    // 重指标字段存在，但不应出现在简版输出里。
    twr: { value: 0.0942 }, xirr: { value: 0.0886 }, maxDrawdown: { value: -0.0614 },
  }
  // 用近 8 天快照算「近 7 天」：末值 - 第 (len-8) 值。
  const history = Array.from({ length: 8 }, (_, i) => ({ baseCurrency: 'CNY', totalValueBase: 800000 + i * 1000 }))
  const lite = H.pickLiteAnalysis(summary, history)
  assert.deepEqual(Object.keys(lite).sort(), ['allocation', 'change7d', 'change7dPct', 'cost', 'pnl', 'pnlPct', 'totalValue'].sort())
  assert.equal(lite.totalValue, 886404.18)
  assert.equal(lite.cost, 822185.68)
  assert.equal(lite.pnl, 64218.5)
  assert.equal(lite.change7d, 807000 - 800000, '末值 807000 - 首值 800000')
  assert.equal(lite.allocation.length, 2, '0 权重资产类被过滤')
  assert.ok(!('twr' in lite) && !('xirr' in lite) && !('maxDrawdown' in lite), '重指标不进简版首屏')
  // LITE_ANALYSIS_FIELDS 就是首屏允许的字段集合（不含 TWR/XIRR/回撤/资金流）。
  assert.deepEqual(H.LITE_ANALYSIS_FIELDS, ['totalValue', 'cost', 'pnl', 'change7d', 'allocation'])
})

test('pickLiteAnalysis 对空账本 / 单点历史安全降级', () => {
  const lite = H.pickLiteAnalysis({ totalValueBase: 0, totalCostBase: 0, totalPnlBase: 0, assetClasses: [] }, [])
  assert.equal(lite.totalValue, 0)
  assert.equal(lite.change7d, null, '不足两天快照时近 7 天为空')
  assert.equal(lite.change7dPct, null)
  assert.deepEqual(lite.allocation, [])
  // 单点历史：仍不足两天快照，近 7 天仍为空（无法计算变化）。
  const one = H.pickLiteAnalysis({ totalValueBase: 100, totalCostBase: 90, totalPnlBase: 10, assetClasses: [] }, [{ totalValueBase: 100 }])
  assert.equal(one.change7d, null)
  // 两点历史：prev = 首值，变化 = 末值 - 首值。
  const two = H.pickLiteAnalysis({ totalValueBase: 120, totalCostBase: 90, totalPnlBase: 30, assetClasses: [] }, [{ totalValueBase: 100 }, { totalValueBase: 120 }])
  assert.equal(two.change7d, 20)
})

test('toBackfillItems 触发条件：来源数据过期 / 缺凭据 → 待补录', () => {
  const sources = [
    { id: 'S1', name: '富途 · 港美股', freshness: { stale: true, reasonLabel: '数据过期', days: 3 } },
    { id: 'S2', name: '长桥 · 港股', credentialsConfigured: false },
    { id: 'S3', name: '同花顺', freshness: { stale: false } },
  ]
  const items = H.toBackfillItems([], sources)
  assert.equal(items.length, 2, '过期 + 缺凭据各一条，正常来源不产生')
  assert.equal(items[0].kind, 'stale')
  assert.equal(items[0].days, 3)
  assert.equal(items[1].kind, 'credential')
  assert.deepEqual(H.toBackfillItems([], []), [])
})
