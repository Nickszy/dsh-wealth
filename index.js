/**
 * dsh-portfolio — host half.
 * Serves the local ledger over `/portfolio/api/*` so the plugin page (client.js)
 * can read and edit it, and so any local script can POST operations.
 * The AI (资产管家 / any agent) edits the same store through cli.mjs.
 *
 * The route table itself lives in core-routes.mjs, shared with the standalone
 * `dsh-wealth serve` service. This file only wires it to the harness: mounts the
 * routes on the web server and runs the in-process sync timer.
 */
import { createPortfolioRouter } from './core-routes.mjs'
import { startAutoSync } from './auto-sync.mjs'

export const name = 'dsh-wealth'
export const inject = ['webServer']

export function apply(ctx, config = {}) {
  const router = createPortfolioRouter({ ctx, config })
  ctx.effect(() => () => router.dispose(), 'dsh-wealth: core routes')
  ctx.effect(() => {
    // 插件自己的定时同步（每分钟 tick + 历史回补）。
    const timer = startAutoSync({ sync: router.sync, history: router.history })
    return () => timer.stop()
  }, 'dsh-wealth: automatic source refresh')
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/portfolio',
    handler: router.handler,
  }), 'dsh-portfolio: /portfolio routes')
}
