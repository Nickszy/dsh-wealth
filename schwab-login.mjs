// 嘉信理财 OAuth 2.0 授权码流（浏览器授权 + 本机回环回调）。
//
// 与 futu/tiger 的浏览器授权同一套形态：pending 槽收令牌，授权创建时消费。
// 四处关键差异，都由官方约定决定：
//   1. 回环端口固定 8432（已登记到开发者 App），不能像别家那样 listen(0) 随机端口；
//      监听器只绑 127.0.0.1，绝不 0.0.0.0。
//   2. 回调必须是 https：官方只接受 https，回环 127.0.0.1 是唯一例外场景。
//      本模块用现场生成的自签名证书起 https（schwab-tls.mjs），浏览器会提示
//      证书不受信任——这是预期行为，继续访问即可，不影响授权。
//   3. 只在交互授权期间短暂监听：拿到 code（或报错 / 超时 / 取消）立即关闭服务器。
//   4. state 与会话绑定：每次 start 生成新的 state，回调必须逐字节相等才兑换授权码。
//
// App Key / App Secret 由调用方从加密 vault 读取后传入（getCredentials），
// 本模块不落盘、不记日志；换来的 token 只交给 onToken 存进 vault。
import { spawn } from 'node:child_process'
import * as https from 'node:https'
import { randomUUID } from 'node:crypto'
import {
  buildSchwabAuthorizeUrl, exchangeSchwabCode, SCHWAB_CALLBACK_PORT, SCHWAB_CALLBACK_PATH, SCHWAB_REDIRECT_URI,
} from './schwab-client.mjs'
import { createLoopbackCertificate } from './schwab-tls.mjs'

const sleep = (ms, signal) => new Promise((res, rej) => {
  const cancel = () => { clearTimeout(timer); rej(new Error('cancelled')) }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', cancel); res() }, ms)
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()
})
function bounded(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () => finish(reject, new Error('cancelled'))
    const timer = setTimeout(() => finish(reject, new Error('timeout')), ms)
    const finish = (fn, value) => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); fn(value) }
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    Promise.resolve(promise).then(v => finish(resolve, v), e => finish(reject, e))
  })
}
function openBrowser(url, deps = {}) {
  const spawnImpl = deps.spawn ?? spawn
  try {
    // 绝不经过 cmd.exe：它把 '&' 当命令分隔符，会把 client_id 之后的参数截掉。
    if (process.platform === 'win32') spawnImpl('rundll32', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', shell: false, windowsHide: true }).unref?.()
    else if (process.platform === 'darwin') spawnImpl('open', [url], { stdio: 'ignore', shell: false }).unref?.()
    else spawnImpl('xdg-open', [url], { stdio: 'ignore', shell: false }).unref?.()
  } catch { /* 打开浏览器是尽力而为；URL 同时返回给调用方展示 */ }
}

// 回调页会把 error_description 原样展示，而那是任何人都能拼进查询串的参数：
// 必须转义后再进 HTML，否则授权窗口内会拿到 127.0.0.1:8432 这个源上的脚本执行。
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
const PAGE = (title, body) => `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${escapeHtml(title)}</title><body style="font-family:system-ui,sans-serif;max-width:520px;margin:80px auto;padding:0 24px;color:#1f2937"><h2>${escapeHtml(title)}</h2><p style="color:#4b5563;line-height:1.7">${escapeHtml(body)}</p></body></html>`

/**
 * 嘉信授权码登录。`start()` 在回环监听就绪、浏览器打开后返回
 * { status, authorizeUrl }；兑换 token 在后台完成，成功后调用 onToken。
 * 轮询 `status()` 得到 ready / error / timeout。
 */
export function createSchwabLogin(options = {}) {
  const { onToken, getCredentials } = options
  if (typeof onToken !== 'function') throw new TypeError('onToken is required')
  if (typeof getCredentials !== 'function') throw new TypeError('getCredentials is required')
  let current = { status: 'idle', message: '点击授权后会在浏览器中打开嘉信登录页' }
  let disposed = false, starting, running, server, control, savePending = false

  /**
   * 固定端口 + 仅回环 + 自签名 TLS。端口被占用时明确报错，绝不改端口
   * （回调地址已登记到开发者 App，换端口/换 scheme 都会被官方拒绝）。
   */
  function startServer(signal) {
    return new Promise((resolve, reject) => {
      // 证书只在内存里活一个授权窗口，随后随监听器一起丢弃，绝不落盘。
      const tls = (options.tls ?? createLoopbackCertificate)({ host: '127.0.0.1', now: options.now?.() ?? Date.now() })
      const srv = (options.https ?? https).createServer({ key: tls.key, cert: tls.cert })
      let callbackResolve, callbackReject, settled = false
      const callback = new Promise((res, rej) => { callbackResolve = res; callbackReject = rej })
      // callback 可能无人 await（abort 早于兑换）：空 catch 只兜 unhandledRejection。
      callback.catch(() => {})
      // 拿到 code / 报错 / 中止后立即停止监听——回调端口只在交互授权期间存在。
      const cleanup = () => { if (settled) return; settled = true; try { srv.close() } catch { /* already closed */ } }
      const settle = (fn, value) => { cleanup(); fn(value) }
      signal?.addEventListener('abort', () => { cleanup(); reject(new Error('cancelled')); callbackReject(new Error('cancelled')) }, { once: true })
      srv.on('error', error => {
        const code = String(error?.code || '')
        if (code === 'EADDRINUSE') { reject(new Error(`本机 ${SCHWAB_CALLBACK_PORT} 端口已被占用：请关闭占用该端口的程序后重试（嘉信回调地址固定为 ${SCHWAB_REDIRECT_URI}）`)); return }
        reject(error)
      })
      srv.on('request', (req, res) => {
        let url
        try { url = new URL(req.url, 'https://127.0.0.1') } catch { res.writeHead(400); res.end('bad request'); return }
        if (url.pathname !== SCHWAB_CALLBACK_PATH) { res.writeHead(404); res.end('not found'); return }
        const code = url.searchParams.get('code')
        const state = url.searchParams.get('state')
        const error = url.searchParams.get('error')
        const errorDescription = url.searchParams.get('error_description')
        if (error) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(PAGE('授权未完成', `嘉信返回错误：${errorDescription || error}。请回到账本重试。`))
          settle(callbackReject, new Error('嘉信授权被拒绝：' + (errorDescription || error)))
          return
        }
        if (!code) { res.writeHead(400); res.end(PAGE('缺少授权码', '回调未携带 code 参数，请重试。')); return }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(PAGE('授权完成', '已收到嘉信授权，可以关闭本页面并回到账本。'))
        settle(callbackResolve, { code, state })
      })
      srv.listen(SCHWAB_CALLBACK_PORT, '127.0.0.1', () => {
        resolve({ server: srv, port: SCHWAB_CALLBACK_PORT, redirectUri: SCHWAB_REDIRECT_URI, close: cleanup, callback })
      })
    })
  }

  async function run(signal) {
    const deps = options.deps ?? {}
    current = { status: 'starting', message: '正在准备嘉信授权（本机回调端口 8432）…' }
    const credentials = getCredentials()
    const appKey = String(credentials?.appKey ?? '').trim()
    const appSecret = String(credentials?.appSecret ?? '').trim()
    if (!appKey || !appSecret) throw new Error('请先填写嘉信 App Key 与 App Secret（开发者 App 的钥匙，保存在本机加密库）')
    const loop = await bounded(startServer(signal), options.startupTimeoutMs ?? 20000, signal)
    server = loop.server
    const state = randomUUID()
    const authorizeUrl = buildSchwabAuthorizeUrl({ clientId: appKey, redirectUri: SCHWAB_REDIRECT_URI, state })
    current = { status: 'waiting', message: '请在浏览器中登录嘉信并同意账户读取（只读），完成后自动返回', authorizeUrl, redirectUri: SCHWAB_REDIRECT_URI }
    openBrowser(authorizeUrl, options)
    const result = await bounded(loop.callback, options.timeoutMs ?? 300000, signal)
    // state 与会话绑定：不一致的返回（其它标签页 / 伪造回调）一律拒绝，绝不兑换。
    if (result.state !== state) throw new Error('嘉信授权回调 state 校验失败，请重试')
    loop.close()
    current = { status: 'starting', message: '已获取授权码，正在兑换令牌…' }
    const token = await bounded(exchangeSchwabCode({
      code: result.code, appKey, appSecret, redirectUri: SCHWAB_REDIRECT_URI, signal, deps,
    }), options.networkTimeoutMs ?? 20000, signal)
    if (signal.aborted) throw new Error('cancelled')
    savePending = true
    const grantedAt = new Date(options.now?.() ?? Date.now())
    const expiresIn = Number(token.expiresIn) > 0 ? Number(token.expiresIn) : Math.round(30 * 60)
    await bounded(Promise.resolve().then(() => onToken({
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresIn: token.expiresIn,
      // access token 的到期时间：写进 vault 才能在 30 分钟前主动续期，
      // 而不是等到一次失败才发现过期。
      accessExpiresAt: new Date(grantedAt.getTime() + expiresIn * 1000).toISOString(),
      scope: token.scope,
      // 首次授权时间：7 天 refresh token 从这一刻起算，续期不重置。
      authGrantedAt: grantedAt.toISOString(),
      appKey, appSecret,
    })), options.saveTimeoutMs ?? 30000, signal)
    savePending = false
    if (!signal.aborted) current = { status: 'ready', message: '嘉信授权已保存（refresh token 7 天后需重新授权），请继续读取来源账户' }
  }

  const status = () => ({ ...current })

  return {
    status,
    start() {
      if (disposed) return Promise.resolve({ status: 'disposed', message: '授权服务已关闭' })
      if (starting) return starting
      if (running || savePending) return Promise.resolve(status())
      starting = (async () => {
        control = new AbortController()
        const timeoutMs = options.timeoutMs ?? 300000
        const signal = options.signal ? AbortSignal.any([control.signal, options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.any([control.signal, AbortSignal.timeout(timeoutMs)])
        running = run(signal).catch(error => {
          if (!disposed) current = { status: signal.aborted ? 'timeout' : 'error', message: signal.aborted ? '嘉信授权等待超时，请重试' : '嘉信授权失败：' + (error?.message || 'unknown') }
        }).finally(() => { running = undefined; savePending = false; try { server?.close() } catch { /* listener already closed */ } server = undefined })
        for (let i = 0; i < 200 && !current.authorizeUrl && running && !['error', 'timeout'].includes(current.status); i++) await (options.sleep ?? sleep)(50, control.signal).catch(() => {})
        return status()
      })().finally(() => { starting = undefined })
      return starting
    },
    async dispose() {
      disposed = true; control?.abort()
      try { server?.close() } catch { /* listener already closed */ }
      current = { status: 'disposed', message: '授权服务已关闭' }
      await starting; await running
    },
  }
}
