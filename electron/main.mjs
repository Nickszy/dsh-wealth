// Electron main process for the dsh-wealth desktop App.
//
// It opens ONE native window (title 「资产账本」, no address bar / tabs) that shows the
// same interface the standalone service already serves at /app. It does not re-render
// or re-implement the UI: it reuses client.js / web-app verbatim.
//
// Startup contract:
//   - If the local service (127.0.0.1:5962) is already running (e.g. the user started
//     it via mnt-wealth-serve.bat), attach to it — never start a second one, never
//     fight over the port.
//   - Otherwise start `node cli.mjs serve` as a child, poll /api/health until it is
//     up, then open the window.
//   - On quit, only stop the child we started. An attached service is left alone.
//
// Tokenless login:
//   - Main reads service.token from the data dir, POSTs it to /app/session, and writes
//     the returned httpOnly session Cookie into this window's Electron session. The
//     window then loads /app already authenticated — no token login page, and the
//     token never reaches the renderer, the title, or any log line.

import { app, BrowserWindow, Menu, session, shell, dialog } from 'electron'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import {
  DEFAULT_BASE_URL,
  SESSION_COOKIE,
  baseUrlFor,
  ensureService,
  exchangeTokenForSession,
  readServiceToken,
  isLoopbackUrl,
} from './lib.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CLI_PATH = join(__dirname, '..', 'cli.mjs')

// Fixed app identity so Windows groups the window/taskbar entry correctly.
const APP_TITLE = '资产账本'
const WINDOW_WIDTH = 1280
const WINDOW_HEIGHT = 820
const PARTITION = 'persist:dsh-wealth-desktop'

// Loopback base URL. Overridable for a non-default port via the environment; anything
// non-loopback is refused so the token can never ride to a remote host.
function resolveBaseUrl() {
  const raw = process.env.DSH_WEALTH_DESKTOP_URL || (process.env.DSH_WEALTH_PORT ? baseUrlFor(process.env.DSH_WEALTH_PORT) : DEFAULT_BASE_URL)
  if (!isLoopbackUrl(raw)) throw new Error('desktop: base URL must be loopback (' + raw + ')')
  return raw
}

// The data dir the service uses: the same rule as store.mjs DATA_DIR.
function resolveDataDir() {
  return process.env.DSH_PORTFOLIO_DIR || join(homedir(), '.dsh', 'data', 'dsh-portfolio')
}

const logger = (msg) => process.stderr.write(`[dsh-wealth-desktop] ${msg}\n`)

// A deliberately small menu: app menu on macOS, Edit (copy/paste) everywhere, and a
// File/View section. Devtools only in development. Nothing that shows a URL.
function buildMenu() {
  const isMac = process.platform === 'darwin'
  const template = []
  if (isMac) template.push({ role: 'appMenu' })
  template.push({
    label: '文件',
    submenu: [isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' }],
  })
  template.push({
    label: '编辑',
    submenu: [
      { role: 'undo', label: '撤销' },
      { role: 'redo', label: '重做' },
      { type: 'separator' },
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' },
      { role: 'selectAll', label: '全选' },
    ],
  })
  const viewMenu = {
    label: '视图',
    submenu: [
      { role: 'reload', label: '重新加载' },
      { role: 'resetZoom', label: '实际大小' },
      { role: 'zoomIn', label: '放大' },
      { role: 'zoomOut', label: '缩小' },
      { type: 'separator' },
      { role: 'togglefullscreen', label: '全屏' },
    ],
  }
  if (!app.isPackaged) viewMenu.submenu.push({ type: 'separator' }, { role: 'toggleDevTools', label: '开发者工具' })
  template.push(viewMenu)
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

async function createWindow(baseUrl) {
  const ses = session.fromPartition(PARTITION)

  // Tokenless login: exchange the service token for an httpOnly session Cookie and
  // plant it in this window's session before the first navigation.
  const token = readServiceToken(resolveDataDir())
  const cookie = await exchangeTokenForSession(baseUrl, token)
  await ses.cookies.set({
    url: baseUrl,
    name: cookie.name || SESSION_COOKIE,
    value: cookie.value,
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    // No `secure`: the service is plain http on loopback.
  })

  const win = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    minWidth: 960,
    minHeight: 640,
    title: APP_TITLE,
    show: false, // avoid a white flash; show once the page is ready
    backgroundColor: '#f7f8fb',
    autoHideMenuBar: false,
    webPreferences: {
      partition: PARTITION,
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  })

  // Keep the window title fixed — never let the page rewrite it with anything
  // (in particular, never with a URL or a token).
  win.on('page-title-updated', (event) => { event.preventDefault(); win.setTitle(APP_TITLE) })
  win.once('ready-to-show', () => win.show())
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  // External links (if any) open in the user's real browser, never in-app.
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(baseUrl)) { event.preventDefault(); try { shell.openExternal(url) } catch { /* ignore */ } }
  })

  await win.loadURL(baseUrl + '/app')
  return win
}

// Only one desktop window per user; a second launch focuses the existing one.
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  let mainWindow = null
  let serviceHandle = null
  let launched = false

  function launch() {
    if (launched) return
    launched = true
    start().catch((error) => {
      logger('startup failed: ' + String(error?.message || error))
      try { dialog.showErrorBox('无法打开资产账本', String(error?.message || error)) } catch { /* dialog unavailable */ }
      app.quit()
    })
  }

  async function start() {
    const baseUrl = resolveBaseUrl()
    logger('starting; base=' + baseUrl)
    serviceHandle = await ensureService(baseUrl, {
      cliPath: CLI_PATH,
      dataDir: resolveDataDir(),
      // Run the Electron binary in pure-Node mode for the child service process.
      nodePath: process.execPath,
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
      logger,
    })
    logger('service ready (' + serviceHandle.mode + ')')
    buildMenu()
    mainWindow = await createWindow(baseUrl)

    app.on('activate', async () => {
      if (BrowserWindow.getAllWindows().length === 0) mainWindow = await createWindow(baseUrl)
    })
  }

  app.whenReady().then(launch)

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // On quit, stop ONLY the service child this App started. An attached service the user
  // launched themselves is left running (stopUpstream is a no-op in attach mode).
  let quitting = false
  app.on('before-quit', (event) => {
    if (quitting || !serviceHandle || serviceHandle.mode !== 'started') return
    event.preventDefault()
    quitting = true
    Promise.resolve(serviceHandle.stopUpstream())
      .catch((error) => logger('stop service failed: ' + String(error?.message || error)))
      .finally(() => app.quit())
  })
}
