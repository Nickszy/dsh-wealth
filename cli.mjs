#!/usr/bin/env node
// dsh-portfolio CLI — how the AI (资产管家) reads and writes the ledger.
// Usage:
//   node cli.mjs state
//   node cli.mjs summary
//   node cli.mjs '<op-json>'          e.g. '{"op":"trade.add","accountId":"...","symbol":"600519","side":"buy","qty":100,"price":1600}'
//   node cli.mjs help
// Every command prints one JSON object to stdout. Nothing is interactive.
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { load, save, applyOp, summarize, OpError, DATA_FILE, DATA_DIR } from './store.mjs'
import { forecast } from './forecast.mjs'
import { billSummary } from './bills.mjs'
import { parseBillCsv, billPreview } from './bills-import.mjs'
import { buildDigest } from './digest.mjs'
import { inferredTransfers } from './timeline.mjs'
import { normalizeSymbol, identityKey, resolveSecurity } from './symbols.mjs'
import { valuationPrice, refreshQuotes } from './quotes.mjs'
import { computePerformance } from './performance.mjs'
import { scanThsTransfers } from './ths-client.mjs'
import { sourceStore, createSyncService } from './sync.mjs'
import { createHistoryService } from './history.mjs'
import { createCredentialStore } from './credentials.mjs'
import { withLedgerLock } from './ledger-lock.mjs'
import { probeService, forwardOp, forwardSyncAll, servicePort } from './core-client.mjs'
import { runSyncRound } from './auto-sync.mjs'
import { createUserStore } from './users.mjs'
import { createGrant, revokeGrant, listGrantsForOwner, isActive } from './grants.mjs'
import { readAudit } from './audit.mjs'

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n')
  process.exitCode = code
}

function help() {
  out({
    ok: true,
    dataFile: DATA_FILE,
    dataDir: DATA_DIR,
    usage: [
      'node cli.mjs tui [--serve]                  # 交互式终端界面（纯终端、键盘操作；默认离线直读账本）',
      'node cli.mjs serve [--port=5962] [--host=127.0.0.1]  # 常驻核心服务（默认只绑回环；界面在 /app）',
      'node cli.mjs sync                           # 同步一轮就退出（服务在则交给服务）',
      'node cli.mjs mcp-stdio [--key=<agent key>]  # stdio↔服务 /mcp 桥（给只支持 stdio 的 agent；--key=对外接入密钥，缺省读 service.token）',
      'node cli.mjs mcp-keys list                  # 列出对外 MCP 接入密钥（脱敏）',
      'node cli.mjs mcp-keys issue --name=<用途> [--accounts=ACC_A,ACC_B] [--scopes=state,summary,analysis,digest] [--expires=ISO] [--note=...]',
      'node cli.mjs mcp-keys revoke <id|name>      # 撤销密钥（立即失效）',
      'node cli.mjs state                          # full ledger',
      'node cli.mjs summary                        # valued totals in base currency',
      'node cli.mjs accounts                       # account list with values (balance sheet view)',
      'node cli.mjs positions [accountId]          # holdings joined with instruments (+sector/style)',
      'node cli.mjs history [accountId] [limit]    # archived flows (deposit/dividend/fee/life bills)',
      'node cli.mjs bills [months]                 # life-bill summary by category and month (default 12)',
      'node cli.mjs bills-import <accountId> <csv> [apply=1]  # preview (default) or import WeChat/Alipay bill CSV',
      'node cli.mjs digest [days]                  # daily summary: net worth, upcoming bills, data notes (default 7)',
      'node cli.mjs inferred-flows [accountId]     # lower-bound estimate of unrecorded external transfers',
      'node cli.mjs transfer-scan <account> [apply=1] [--from=YYYY-MM-DD] [--max=600]  # THS bank-transfer backfill, bisected to exact days',
      'node cli.mjs forecast [days]                # recurring flows + projected out/in for next N days (default 30)',
      'node cli.mjs performance [accountId] [days] # backfilled daily NAV from flows + historical prices (default 1095)',
      'node cli.mjs export [file]                  # write the whole ledger JSON to a file',
      'node cli.mjs users list                     # 本机本地用户（多用户，口令账号）',
      'node cli.mjs users add <name> --password=... # 新建本地用户（不给 --password 则读 DSH_NEW_USER_PASSWORD 或随机生成并打印一次）',
      'node cli.mjs users passwd <name> --password=...# 修改本地用户口令（同上取口令规则）',
      'node cli.mjs grants list [--as=<user>]       # 我授出的授权（含 active 标记）',
      'node cli.mjs grants add --account=ACC_x --to=<user> [--from=] [--to-date=] [--readonly=false] [--expires=ISO] [--as=<user>]',
      'node cli.mjs grants revoke <grantId> [--as=<user>]  # 撤销授权（幂等，立即失效）',
      'node cli.mjs audit [--as=<user>] [--account=] [--limit=] [--offset=]  # 查我的账户被谁访问（审计）',
      'node cli.mjs <op> key=value key=value ...   # run one operation',
      'node cli.mjs \'{"op":"...",...}\'             # or pass one JSON object',
      '',
      'examples:',
      '  node cli.mjs account.upsert name=华泰证券 type=broker currency=CNY',
      '  node cli.mjs trade.add accountId=ACC_xxx symbol=600519 side=buy qty=100 price=1600',
      '  node cli.mjs historyEvent.add accountId=ACC_xxx kind=deposit date=2026-11-08 cashAmount=10000 note=工资转入了 life-bill 余额',
      '  node cli.mjs holding.upsert accountId=ACC_xxx symbol=00700 market=HK qty=200 avgCost=380',
      '  node cli.mjs instrument.upsert instrumentId=INS_xxx sector=白酒 style=value',
      '  node cli.mjs price.set instrumentId=INS_xxx price=1650',
      '  node cli.mjs fx.set currency=HKD rate=0.92',
      '  node cli.mjs budget.set category=food monthly=2000',
    ],
    ops: {
      'account.upsert': '{op, account:{id?,name,type?,currency?,note?,type credit=负债}}',
      'account.remove': '{op, id, confirm:true}   # removes holdings/trades/history of the account',
      'instrument.upsert': '{op, instrument:{id?,symbol,name?,market?,assetClass?,currency?,sector?,style?}}',
      'holding.upsert': '{op, holding:{id?,accountId,symbol|instrumentId,market?,qty,avgCost,currency?,manualPrice?,note?}}',
      'holding.remove': '{op, id}',
      'trade.add': '{op, accountId, symbol|instrumentId, market?, side:"buy"|"sell", qty, price, fee?, currency?, date?, note?}',
      'trade.remove': '{op, id}',
      'historyEvent.add': '{op, accountId, kind(deposit|withdrawal|dividend|interest|fee|tax|security_in|security_out|ipo|other), date, cashAmount, currency?, fee?, note?, externalId?}  # archive-only flow, never moves positions',
      'price.set': '{op, holdingId?|instrumentId?, price}',
      'fx.set': '{op, currency, rate}   # 1 unit of currency = ? base',
      'base.set': '{op, currency}',
      'import.holdings': '{op, rows:[holding...]}',
      'import.trades': '{op, rows:[trade...], applyHoldings:false, source?} # historical imports: archive only; duplicate rows skipped',
    },
  })
}

function parseValue(v) {
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v)
  if (v === 'true') return true
  if (v === 'false') return false
  return v
}

// Accepts: op <name> k=v k=v ...   OR a single JSON argument '{...}'
function parseRequest(args) {
  if (args[0] && args[0].trim().startsWith('{')) {
    const req = JSON.parse(args.join(' '))
    const op = req.op || req.operation
    const payload = { ...req }; delete payload.op; delete payload.operation
    return { op, payload }
  }
  const [op, ...rest] = args
  const payload = {}
  for (const token of rest) {
    const eq = token.indexOf('=')
    if (eq > 0) {
      const key = token.slice(0, eq), value = token.slice(eq + 1)
      payload[key] = ['symbol', 'externalId', 'accountId', 'instrumentId', 'holdingId', 'date', 'name', 'kind', 'sector', 'style', 'side', 'note', 'currency', 'source'].includes(key) ? value : parseValue(value)
    }
    else if (token.startsWith('-')) { /* ignore stray flags */ }
  }
  return { op, payload }
}

// ---- 单一写入方（选 A）--------------------------------------------------------
// 服务在跑：写操作转发给服务（它持有终身写锁，是唯一写入方）。
// 服务不在：本进程拿跨进程锁、直接写，写完释放。绝不与另一个进程同时改写账本。
async function serviceUp() {
  try { return (await probeService()).up } catch { return false }
}

async function forwardOrWrite(op, payload) {
  if (await serviceUp()) {
    try {
      return { source: 'service', data: await forwardOp(op, payload) }
    } catch (error) {
      // 只有「连接层」失败才回落本地：探测说在、转发却连不上（服务刚好退出）。
      // 服务端明确返回的业务错误（bad-request / ledger-lock …）原样抛出，不偷偷改写本地。
      const network = error?.name === 'AbortError' || error instanceof TypeError || error?.cause?.code === 'ECONNREFUSED'
      if (!network) throw error
      const { invalidateServiceProbe } = await import('./core-client.mjs')
      invalidateServiceProbe()
    }
  }
  const data = await withLedgerLock(async () => {
    const db = load()
    const result = applyOp(db, op, payload)
    save(db)
    return { ok: true, op, result, summary: summarize(db) }
  }, { owner: 'cli' })
  return { source: 'local', data }
}

// 服务端 api/op 的返回是 { ok, op, result, ledger, summary, analysis }；
// CLI 一直只打印 { ok, op, result, summary }，两处保持一致的形状。
function finishOp(op, { data }) {
  out({ ok: true, op, result: data.result, summary: data.summary })
}

// 一轮同步：与服务共享同一段逻辑（runSyncRound）。返回码：0 全部成功，
// 1 有来源失败或整轮抛错——用于 `dsh-wealth sync` 与定时任务判断。
function failedSources(sync) {
  return sync.list().sources.filter((s) => s.lastStatus === 'error' || s.lastStatus === 'syncing')
}

const arg = process.argv.slice(2)
if (arg.length === 0 || arg[0] === 'help' || arg[0] === '--help' || arg[0] === '-h') { help() }
else if (arg[0] === 'tui') {
  // dsh-wealth tui [--serve] [--dir=DIR] —— 交互式终端界面。默认离线直读账本文件，
  // 不依赖服务、绝不要求浏览器；--serve 时才走本地服务 API。
  const { main: runTuiMain } = await import('./tui.mjs')
  await runTuiMain(arg.slice(1))
}
else if (arg[0] === 'serve') {
  // dsh-wealth serve [--port=N] [--host=ADDR] —— 常驻核心服务。默认只绑 127.0.0.1；
  // --host=0.0.0.0（或环境变量 DSH_WEALTH_HOST）才对局域网开放，鉴权规则不变。
  const portRaw = arg.find((a) => a.startsWith('--port='))
  const portArg = portRaw ? Number(portRaw.split('=')[1]) : undefined // 0 = 让系统分配（测试用）
  const hostRaw = arg.find((a) => a.startsWith('--host='))
  const hostArg = hostRaw ? String(hostRaw.split('=')[1] || '').trim() : (String(process.env.DSH_WEALTH_HOST || '').trim() || undefined)
  const { startService } = await import('./service.mjs')
  let handle
  try { handle = await startService({ port: portArg, host: hostArg }) }
  catch (error) { out({ ok: false, error: { code: error.code || 'internal', message: String(error.message || error) } }, 1); process.exit() }
  // 先挂信号处理，再打印就绪行：测试/脚本收到就绪行时立刻发 SIGINT 也能干净退出。
  let stopping = false
  const stop = async () => { if (stopping) return; stopping = true; try { await handle.close() } catch { /* ignore */ } process.exit(0) }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  // 就绪行只打印端口 / pid / 数据目录；令牌与接入密钥绝不进 stdout。
  out({
    ok: true, service: 'dsh-wealth', port: handle.port, pid: process.pid, dataDir: DATA_DIR, host: handle.host, lanOpen: handle.lanOpen,
    message: handle.lanOpen
      ? '账本服务已启动（对局域网开放 ' + handle.host + '：数据接口仍全部要求鉴权；不要直接暴露公网，远程请走 SSH 隧道或反代 + TLS），Ctrl+C 退出'
      : '账本服务已启动（127.0.0.1），Ctrl+C 退出',
  })
} else if (arg[0] === 'mcp-stdio') {
  // dsh-wealth mcp-stdio [--key=<agent key>] —— 给只支持 stdio 的 agent 用：对调用方说
  // stdio，内部带凭据转发到服务的 /mcp。--key 走对外接入密钥（受限范围 + 审计）；
  // 缺省读 service.token（owner 全量，行为不变）。
  const { runStdioBridge } = await import('./mcp-stdio.mjs')
  const keyRaw = arg.find((a) => a.startsWith('--key='))
  await runStdioBridge({ port: servicePort(), key: keyRaw ? keyRaw.split('=').slice(1).join('=') : undefined })
} else if (arg[0] === 'mcp-keys') {
  // 对外 MCP 接入密钥（与 service.token 分离）：list / issue / revoke。
  // key 本体只在签发输出里出现一次，落盘的只有 sha256 哈希；不进日志。
  const { issueMcpKey, revokeMcpKey, listMcpKeys, buildRegistration } = await import('./mcp-keys.mjs')
  const { fileURLToPath } = await import('node:url')
  const sub = arg[1]
  const flagOf = (name) => { const f = arg.find((a) => a.startsWith('--' + name + '=')); return f ? f.slice(name.length + 3) : undefined }
  const cliPath = fileURLToPath(import.meta.url)
  const usage = '用法: node cli.mjs mcp-keys list | issue --name=<用途> [--accounts=ACC_A,ACC_B] [--scopes=state,summary,analysis,digest] [--expires=ISO] [--note=...] | revoke <id|name>'
  if (sub === 'list') {
    out({ ok: true, keys: listMcpKeys(DATA_DIR) })
  } else if (sub === 'issue') {
    const name = flagOf('name')
    if (!name) { out({ ok: false, error: { code: 'bad-request', message: usage } }, 2); process.exit() }
    const accounts = flagOf('accounts')
    const scopes = flagOf('scopes')
    try {
      const { record, key } = await issueMcpKey(DATA_DIR, {
        name,
        accountFilter: accounts ? accounts.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        scopes: scopes ? scopes.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        expiresAt: flagOf('expires'),
        note: flagOf('note'),
      })
      const registration = buildRegistration({ key, cliPath, baseUrl: 'http://127.0.0.1:' + servicePort() + '/mcp' })
      out({ ok: true, key, record: { ...record, keyHash: undefined }, registration, note: '密钥只在本次输出显示一次，请立即保存；泄露只影响这一把 key，可随时 mcp-keys revoke。' })
    } catch (error) { out({ ok: false, error: { code: error?.code || 'bad-request', message: String(error?.message || error) } }, 1) }
  } else if (sub === 'revoke') {
    const id = arg.slice(2).find((a) => !a.startsWith('--'))
    if (!id) { out({ ok: false, error: { code: 'bad-request', message: usage } }, 2); process.exit() }
    try {
      const record = await revokeMcpKey(DATA_DIR, id)
      if (!record) { out({ ok: false, error: { code: 'not-found', message: '密钥不存在: ' + id } }, 1); process.exit() }
      out({ ok: true, record: { ...record, keyHash: undefined } })
    } catch (error) { out({ ok: false, error: { code: error?.code || 'bad-request', message: String(error?.message || error) } }, 1) }
  } else {
    out({ ok: false, error: { code: 'bad-request', message: usage } }, 2)
  }
}
else if (arg[0] === 'sync') {
  // dsh-wealth sync —— 同步一轮就退出。服务在跑就由服务同步，否则本进程拿锁直接同步。
  try {
    if (await serviceUp()) {
      const data = await forwardSyncAll()
      const failed = (data.results || []).filter((r) => !r.ok)
      out({ ok: failed.length === 0, source: 'service', results: data.results, sources: data.sources }, failed.length ? 1 : 0)
    } else {
      await withLedgerLock(async () => {
        const sync = createSyncService({ get: () => null }, { credentials: createCredentialStore(), refreshQuotes })
        const history = createHistoryService({ sources: () => sync.list().sources, readSourceHistory: sync.readHistory })
        try {
          const round = await runSyncRound(sync, history)
          const failed = failedSources(sync)
          const sources = sync.list().sources
          out({
            ok: failed.length === 0,
            source: 'local',
            attempted: sources.filter((s) => s.lastAttemptAt).map((s) => ({ id: s.id, name: s.name, status: s.lastStatus, error: s.lastError || null })),
            failed: failed.map((s) => ({ id: s.id, error: s.lastError || 'sync failed' })),
            historyAttempted: round.historyAttempted,
          }, failed.length ? 1 : 0)
        } finally { sync.dispose(); history.dispose() }
      }, { owner: 'cli-sync' })
    }
  } catch (error) {
    out({ ok: false, error: { code: error.code || 'internal', message: String(error.message || error) } }, 1)
  }
}
else if (arg[0] === 'state') {
  const db = load()
  out({ ok: true, ledger: db, summary: summarize(db) })
} else if (arg[0] === 'summary') {
  out({ ok: true, summary: summarize(load()) })
} else if (arg[0] === 'accounts') {
  // Balance-sheet view: credit accounts are liabilities, everything else is an asset.
  const db = load(), summary = summarize(db)
  const byId = new Map(summary.accounts.map((a) => [a.id, a]))
  const rows = db.accounts.map((a) => ({ ...byId.get(a.id), liability: a.type === 'credit' }))
  const assets = rows.filter((r) => !r.liability).reduce((s, r) => s + (r.valueBase || 0), 0)
  const liabilities = rows.filter((r) => r.liability).reduce((s, r) => s + Math.abs(r.valueBase || 0), 0)
  out({ ok: true, baseCurrency: summary.baseCurrency, accounts: rows, assets: Number(assets.toFixed(2)), liabilities: Number(liabilities.toFixed(2)), netWorth: Number((assets - liabilities).toFixed(2)) })
} else if (arg[0] === 'positions') {
  const db = load(), summary = summarize(db)
  const accountId = arg[1]
  const insMap = new Map(db.instruments.map((i) => [i.id, i]))
  const fx = summary.fx, base = summary.baseCurrency
  const rows = db.holdings.filter((h) => !accountId || h.accountId === accountId).map((h) => {
    const ins = insMap.get(h.instrumentId) || {}
    const rate = fx[h.currency] || fx[h.currency || ''] || (h.currency === base ? 1 : undefined)
    // 估值链：手填价 > 行情价 > 券商快照价 > 平均成本；与券商价相同的手填价不挡行情。
    const price = valuationPrice(h)
    const valueBase = typeof rate === 'number' && price != null ? Number((h.qty * price * rate).toFixed(2)) : null
    return { holdingId: h.id, accountId: h.accountId, symbol: ins.symbol, name: ins.name, market: ins.market, assetClass: ins.assetClass, sector: ins.sector || null, style: ins.style || null, currency: h.currency, qty: h.qty, avgCost: h.avgCost ?? null, price: price ?? null, valueBase }
  })
  out({ ok: true, baseCurrency: base, count: rows.length, positions: rows })
} else if (arg[0] === 'history') {
  const db = load()
  const accountId = arg[1]
  const limit = Number(arg[2]) || 200
  const events = (db.historyEvents || []).filter((e) => !accountId || e.accountId === accountId).slice(-limit)
  out({ ok: true, count: events.length, events })
} else if (arg[0] === 'instrument.merge') {
  // 合并重复标的：node cli.mjs instrument.merge keepId=INS_A dropId=INS_B
  const req = parseRequest(['instrument.merge', ...arg.slice(1)])
  try {
    const { data } = await forwardOrWrite('instrument.merge', req.payload)
    out({ ok: true, ...data.result, summary: data.summary })
  } catch (error) {
    out({ ok: false, error: { code: error.code || 'internal', message: error.message } }, 1)
  }
} else if (arg[0] === 'symbol.resolve') {
  // 外部查询：把名称或旧写法解析成统一交易代码（东财公开搜索）。
  try {
    out({ ok: true, query: arg.slice(1).join(' '), resolved: await resolveSecurity(arg.slice(1).join(' ')) })
  } catch (error) {
    out({ ok: false, error: { code: 'lookup-failed', message: error.message } }, 1)
  }
} else if (arg[0] === 'instruments.normalize') {
  // 把历史导入的旧代码收敛到统一写法；重复身份（同一只证券多条记录）只报告不合并。
  const apply = arg.includes('apply=1')
  const db = load()
  const groups = new Map()
  for (const ins of db.instruments) {
    const key = identityKey(ins)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(ins)
  }
  const planned = []
  const collisions = []
  for (const [key, list] of groups) {
    if (list.length > 1) {
      collisions.push({ key, instruments: list.map((i) => ({ id: i.id, symbol: i.symbol, market: i.market, name: i.name, holdings: db.holdings.filter((h) => h.instrumentId === i.id).length })) })
    }
    for (const ins of list) {
      const normalized = normalizeSymbol(ins.symbol, ins.market)
      if (normalized.symbol !== ins.symbol) planned.push({ id: ins.id, from: ins.market + '|' + ins.symbol, to: normalized.market + '|' + normalized.symbol, name: ins.name })
    }
  }
  if (!apply) { out({ ok: true, applied: false, planned, collisions }) }
  else {
    // 每一条重命名是一次写：服务在就逐条转发，否则本进程拿一次锁全部改完再落盘。
    const renamed = []
    if (await serviceUp()) {
      for (const item of planned) {
        try { await forwardOp('instrument.rename', { id: item.id, symbol: item.to.split('|')[1] }); renamed.push(item) }
        catch (error) { renamed.push({ ...item, error: error.message }) }
      }
    } else {
      await withLedgerLock(async () => {
        const fresh = load()
        for (const item of planned) {
          try { applyOp(fresh, 'instrument.rename', { id: item.id, symbol: item.to.split('|')[1] }); renamed.push(item) }
          catch (error) { renamed.push({ ...item, error: error.message }) }
        }
        if (renamed.some((r) => !r.error)) save(fresh)
      }, { owner: 'cli' })
    }
    out({ ok: true, applied: true, renamed, collisions })
  }
} else if (arg[0] === 'inferred-flows') {
  out({ ok: true, ...inferredTransfers(load(), { accountIds: arg[1] ? [arg[1]] : [] }) })
} else if (arg[0] === 'transfer-scan') {
  // 银证转账按日回扫：asset_change 区间总额二分定位到日；默认预览，apply=1 归档进账本。
  const target = arg[1]
  const apply = arg.includes('apply=1') || arg.includes('--apply')
  const fromArg = (arg.find(a => a.startsWith('--from=')) || '').split('=')[1]
  const maxArg = Number((arg.find(a => a.startsWith('--max=')) || '').split('=')[1]) || 600
  if (!target) { out({ ok: false, error: { code: 'bad-request', message: '用法: node cli.mjs transfer-scan <accountId|portfolioId> [--from=YYYY-MM-DD] [--max=600] [apply=1]' } }, 2); process.exit() }
  const db = load()
  const account = db.accounts.find(a => a.id === target || a.name === target)
  const source = sourceStore().read().find(s => s.connector === 'ths' && String(s.thsBookType || 'common') === 'common' && (s.accountId === account?.id || s.portfolioId === target))
  if (!source) { out({ ok: false, error: { code: 'not-found', message: '没有找到绑定的同花顺股票账本来源: ' + target } }, 1); process.exit() }
  const cookie = createCredentialStore().get(source.authId || source.id).cookie
  if (!cookie) { out({ ok: false, error: { code: 'bad-request', message: '该授权缺少同花顺 Cookie，请先在插件里重新授权' } }, 1); process.exit() }
  const from = fromArg || account?.transferScan?.coveredFrom || '2000-01-01'
  const found = (db.historyEvents || []).filter(e => e.accountId === source.accountId && e.source === 'ths-asset-change').map(e => ({ date: e.date, direction: e.kind === 'deposit' ? 'in' : 'out', amount: Math.abs(e.cashAmount) }))
  const scan = await scanThsTransfers({ portfolioId: source.portfolioId, thsBookType: String(source.thsBookType || 'common') }, { cookie }, { from, maxRequests: maxArg, found })
  const brief = { ...scan, events: scan.events.slice(0, 50), eventCount: scan.events.length }
  if (!apply) out({ ok: true, applied: false, ...brief })
  else {
    const cursor = { coveredFrom: scan.coveredFrom, complete: scan.complete, scannedAt: new Date().toISOString(), requests: scan.requests }
    const { data } = await forwardOrWrite('transfers.import', { accountId: source.accountId, rows: scan.events, cursor })
    out({ ok: true, applied: true, ...brief, imported: data.result.imported, duplicates: data.result.duplicates, skipped: data.result.skipped })
  }
} else if (arg[0] === 'digest') {
  const horizonDays = Math.min(30, Math.max(1, Number(arg[1]) || 7))
  out({ ok: true, ...buildDigest(load(), { horizonDays }) })
} else if (arg[0] === 'bills') {
  const months = Math.min(60, Math.max(1, Number(arg[1]) || 12))
  out({ ok: true, ...billSummary(load(), { months }) })
} else if (arg[0] === 'bills-import') {
  const accountId = arg[1], file = arg[2]
  const apply = arg.includes('apply=1') || arg.includes('--apply')
  if (!accountId || !file) { out({ ok: false, error: { code: 'bad-request', message: '用法: node cli.mjs bills-import <accountId> <csv> [apply=1]' } }, 2); process.exit() }
  const { readFileSync } = await import('node:fs')
  let text
  const bytes = readFileSync(file)
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { text = new TextDecoder('gbk').decode(bytes) }
  const parsed = parseBillCsv(text)
  const preview = billPreview(parsed)
  if (!apply) { out({ ok: true, applied: false, accountId, file, ...preview, rows: preview.rows.slice(0, 20) }) }
  else {
    const { data } = await forwardOrWrite('bills.import', { accountId, rows: parsed.rows, provider: parsed.provider })
    out({ ok: true, applied: true, ...data.result, summary: data.summary })
  }
} else if (arg[0] === 'forecast') {
  const days = Math.min(365, Math.max(7, Number(arg[1]) || 30))
  out({ ok: true, ...forecast(load(), { days }) })
} else if (arg[0] === 'performance') {
  const accountId = arg[1] && !/^\d+$/.test(arg[1]) ? arg[1] : null
  const days = Math.min(3650, Math.max(30, Number(arg[1] && /^\d+$/.test(arg[1]) ? arg[1] : arg[2]) || 1095))
  const credentials = createCredentialStore()
  const result = await computePerformance(load(), { accountIds: accountId ? [accountId] : [], days, cachePath: join(DATA_DIR, 'cache', 'klines.json'), dataToken: String(credentials.get('app:finapi').token || ''), westockToken: String(credentials.get('app:westock').accessToken || '') })
  // 曲线可能上千点：CLI 输出指标 + 首尾与最大回撤区间，完整序列放在 series。
  out({ ok: true, ...result })
} else if (arg[0] === 'export') {
  const db = load()
  const { writeFileSync } = await import('node:fs')
  const target = arg[1] || 'dsh-wealth-export.json'
  writeFileSync(target, JSON.stringify({ exportedAt: new Date().toISOString(), ledger: db, summary: summarize(db) }, null, 2))
  out({ ok: true, file: target, accounts: db.accounts.length, holdings: db.holdings.length, historyEvents: (db.historyEvents || []).length })
} else if (arg[0] === 'users') {
  // 本机多用户管理（事项 45）：list / add <name> / passwd <name>。
  // 复用 users.mjs（scrypt 加盐哈希，口令绝不落明文、不进日志）。
  const sub = arg[1]
  const store = createUserStore(DATA_DIR)
  try { store.ensureDefaultOwner() } catch { /* 只读磁盘：仍可 list 现有用户 */ }
  // 取口令：--password=xxx 优先，否则 DSH_NEW_USER_PASSWORD，否则生成一个随机口令（只打印一次）。
  const resolvePassword = () => {
    const flag = arg.find((a) => a.startsWith('--password='))
    if (flag) return { password: flag.slice('--password='.length), generated: false }
    if (process.env.DSH_NEW_USER_PASSWORD) return { password: process.env.DSH_NEW_USER_PASSWORD, generated: false }
    const gen = randomBytes(9).toString('base64').replace(/[+/=]/g, '').slice(0, 12)
    return { password: gen, generated: true }
  }
  const nameArg = () => arg.slice(2).find((a) => !a.startsWith('--'))
  if (sub === 'list') {
    out({ ok: true, users: store.list() })
  } else if (sub === 'add') {
    const name = nameArg()
    if (!name) { out({ ok: false, error: { code: 'bad-request', message: '用法: node cli.mjs users add <name> [--password=...]' } }, 2); process.exit() }
    const { password, generated } = resolvePassword()
    try {
      const user = store.createUser({ username: name, password })
      out({ ok: true, user, ...(generated ? { password, note: '已生成一次性口令，请转告对方后由其自行修改；此值不再显示。' } : {}) })
    } catch (error) { out({ ok: false, error: { code: 'bad-request', message: String(error?.message || error) } }, 1) }
  } else if (sub === 'passwd') {
    const name = nameArg()
    if (!name) { out({ ok: false, error: { code: 'bad-request', message: '用法: node cli.mjs users passwd <name> [--password=...]' } }, 2); process.exit() }
    const found = store.findByUsername(name)
    if (!found) { out({ ok: false, error: { code: 'not-found', message: '用户不存在: ' + name } }, 1); process.exit() }
    const { password, generated } = resolvePassword()
    try {
      const user = store.setPassword(found.id, password)
      out({ ok: true, user, ...(generated ? { password, note: '已重置为一次性口令，请转告对方；此值不再显示。' } : {}) })
    } catch (error) { out({ ok: false, error: { code: 'bad-request', message: String(error?.message || error) } }, 1) }
  } else {
    out({ ok: false, error: { code: 'bad-request', message: '用法: node cli.mjs users list|add <name>|passwd <name> [--password=...]' } }, 2)
  }
} else if (arg[0] === 'grants') {
  // 授权管理（事项 46）：以「某用户身份」建/撤/列授权。使用 --as=<username> 指定操作者（默认 owner）。
  // CLI 直接写 grants.json（服务在跑也安全：grants 用独立文件锁，不与账本竞争）。
  const sub = arg[1]
  const flagOf = (name) => { const f = arg.find((a) => a.startsWith('--' + name + '=')); return f ? f.slice(name.length + 3) : undefined }
  const userStore = createUserStore(DATA_DIR)
  try { userStore.ensureDefaultOwner() } catch { /* 只读磁盘 */ }
  const asName = flagOf('as') || 'owner'
  const actor = userStore.findByUsername(asName) || (asName === 'owner' ? { id: 'owner', username: 'owner' } : null)
  const listAccounts = () => { try { return load(DATA_DIR).accounts || [] } catch { return [] } }
  if (!actor) { out({ ok: false, error: { code: 'not-found', message: '用户不存在: ' + asName } }, 1) }
  else if (sub === 'list') {
    out({ ok: true, grants: listGrantsForOwner(DATA_DIR, actor.id).map((g) => ({ ...g, active: isActive(g) })) })
  } else if (sub === 'add') {
    // grants add --account=ACC_x --to=<username|id> [--from=YYYY-MM-DD] [--to-date=YYYY-MM-DD] [--readonly=false] [--expires=ISO]
    const accountId = flagOf('account')
    const to = flagOf('to')
    if (!accountId || !to) { out({ ok: false, error: { code: 'bad-request', message: '用法: node cli.mjs grants add --account=ACC_x --to=<username|id> [--from=] [--to-date=] [--readonly=false] [--expires=ISO] [--as=owner]' } }, 2); process.exit() }
    // 只能授权自己名下账户
    if (!listAccounts().some((a) => a.id === accountId)) { out({ ok: false, error: { code: 'bad-request', message: '只能授权自己名下的账户: ' + accountId } }, 1); process.exit() }
    const grantee = userStore.findByUsername(to) || userStore.findById(to)
    if (!grantee) { out({ ok: false, error: { code: 'not-found', message: '被授权用户不存在: ' + to } }, 1); process.exit() }
    try {
      const grant = await createGrant(DATA_DIR, { ownerId: actor.id, granteeId: grantee.id, accountId, from: flagOf('from'), to: flagOf('to-date'), readOnly: flagOf('readonly') === undefined ? true : flagOf('readonly') !== 'false', expiresAt: flagOf('expires'), note: flagOf('note') })
      out({ ok: true, grant })
    } catch (error) { out({ ok: false, error: { code: error?.code || 'bad-request', message: String(error?.message || error) } }, 1) }
  } else if (sub === 'revoke') {
    const id = arg[2] && !arg[2].startsWith('--') ? arg[2] : flagOf('id')
    if (!id) { out({ ok: false, error: { code: 'bad-request', message: '用法: node cli.mjs grants revoke <grantId> [--as=owner]' } }, 2); process.exit() }
    try {
      const grant = await revokeGrant(DATA_DIR, id, actor.id)
      if (!grant) { out({ ok: false, error: { code: 'not-found', message: '授权不存在: ' + id } }, 1); process.exit() }
      out({ ok: true, grant })
    } catch (error) { out({ ok: false, error: { code: error?.code || 'bad-request', message: String(error?.message || error) } }, 1) }
  } else {
    out({ ok: false, error: { code: 'bad-request', message: '用法: node cli.mjs grants list|add|revoke ...' } }, 2)
  }
} else if (arg[0] === 'audit') {
  // 审计（事项 46）：查「我的账户被谁访问过」。默认以 owner 身份；--as=<username> 切换。
  const flagOf = (name) => { const f = arg.find((a) => a.startsWith('--' + name + '=')); return f ? f.slice(name.length + 3) : undefined }
  const userStore = createUserStore(DATA_DIR)
  try { userStore.ensureDefaultOwner() } catch { /* 只读磁盘 */ }
  const asName = flagOf('as') || 'owner'
  const actor = userStore.findByUsername(asName) || (asName === 'owner' ? { id: 'owner' } : null)
  if (!actor) { out({ ok: false, error: { code: 'not-found', message: '用户不存在: ' + asName } }, 1) }
  else {
    const limit = Math.min(500, Math.max(1, Number(flagOf('limit')) || 50))
    const offset = Math.max(0, Number(flagOf('offset')) || 0)
    const accountId = flagOf('account')
    const result = readAudit(DATA_DIR, { ownerId: actor.id, accountId, limit, offset })
    out({ ok: true, total: result.total, entries: result.entries, limit, offset })
  }
} else {
  let req
  try { req = parseRequest(arg) } catch (e) { out({ ok: false, error: { code: 'bad-json', message: '参数解析失败: ' + e.message } }, 2); process.exit() }
  const { op, payload } = req
  if (!op) { out({ ok: false, error: { code: 'bad-request', message: '缺少 op' } }, 2); process.exit() }
  try {
    finishOp(op, await forwardOrWrite(op, payload))
  } catch (error) {
    const code = error instanceof OpError ? error.code : 'internal'
    out({ ok: false, op, error: { code, message: error.message } }, 1)
  }
}
