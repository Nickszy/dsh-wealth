/**
 * dsh-portfolio — host half.
 * Serves the local ledger over `/portfolio/api/*` so the plugin page (client.js)
 * can read and edit it, and so any local script can POST operations.
 * The AI (资产管家 / any agent) edits the same store through cli.mjs.
 *
 * The route table itself lives in core-routes.mjs, shared with the standalone
 * `dsh-wealth serve` service. When that service is up the plugin becomes a thin
 * shell: every /portfolio/api/* request is proxied to it (the interface URL never
 * changes) and the plugin's own sync timer stands down. When the service is down,
 * the plugin runs the old in-process path under the cross-process write lock, so a
 * plugin instance and a CLI/service can never write the ledger at the same time.
 */
import { createPortfolioRouter, trusted } from './core-routes.mjs'
import { startAutoSync } from './auto-sync.mjs'
import { withLedgerLock } from './ledger-lock.mjs'
import { probeService, invalidateServiceProbe, servicePortInUse } from './core-client.mjs'
import { bufferRequestBody, syntheticReq, captureRes, proxyBuffered, writeUpstream, writeCaptured, errorReply } from './proxy.mjs'

export const name = 'dsh-wealth'
export const inject = ['webServer']

export function apply(ctx, config = {}) {
  const router = createPortfolioRouter({ ctx, config })

  // In-process fallback: hold the cross-process write lock across each write request
  // so a plugin instance never races a CLI or a second writer on ledger.json.
  const runLocal = async (req, res) => {
    if (req.method !== 'POST') return router.handler(req, res)
    try {
      return await withLedgerLock(() => router.handler(req, res), { owner: 'plugin' })
    } catch (error) {
      return errorReply(res, error?.code === 'ledger-lock' ? 503 : 500, { code: error?.code || 'internal', message: String(error?.message || error) })
    }
  }

  // Body is captured synchronously (before any await) so the route handler's own
  // listeners are always attached in time — existing tests drive request events
  // synchronously, and setImmediate defers the replay until after that.
  const handler = (req, res) => {
    const bodyReady = captureBody(req)
    bodyReady.catch(() => {})
    const decide = async () => {
      if (!trusted(req, ctx)) { errorReply(res, 403, { code: 'forbidden', message: 'forbidden' }); return }
      let body
      try { body = await bodyReady } catch (error) { errorReply(res, 400, { code: 'bad-json', message: '请求体读取失败：' + String(error?.message || error) }); return }
      // Service up → proxy the whole request (interface URL unchanged), token attached.
      if ((await probeService().catch(() => ({ up: false }))).up) {
        try { writeUpstream(res, await proxyBuffered(req, body)); return }
        catch { invalidateServiceProbe() } // connection-layer failure: service just went away → in-process
      } else if (servicePortInUse()) {
        // Something else is bound to the port but isn't our service. Refuse rather
        // than start a second writer that the service would later race.
        errorReply(res, 503, { code: 'service-port-occupied', message: '服务端口被非本服务进程占用，无法确定唯一写入方，已拒绝写入。' })
        return
      }
      const captured = captureRes()
      await runLocal(syntheticReq(req, body), captured)
      writeCaptured(res, captured)
    }
    return decide().catch((error) => errorReply(res, 500, { code: 'internal', message: String(error?.message || error) }))
  }

  ctx.effect(() => () => router.dispose(), 'dsh-wealth: core routes')
  ctx.effect(() => {
    // Stand down the moment the service owns the ledger. While in-process (service
    // down) each round holds the cross-process write lock so it never races a CLI.
    const timer = startAutoSync({
      sync: router.sync,
      history: router.history,
      shouldRun: async () => !(await probeService().catch(() => ({ up: false }))).up,
      exclusive: withLedgerLock,
    })
    return () => timer.stop()
  }, 'dsh-wealth: automatic source refresh')
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/portfolio', handler }), 'dsh-portfolio: /portfolio routes')
}

function captureBody(req) {
  return req.method === 'POST' ? bufferRequestBody(req) : Promise.resolve(Buffer.alloc(0))
}
