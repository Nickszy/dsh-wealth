# 桌面 App 设计（Electron 原生窗口）

> 事项 55（另一项）做终端 TUI；本项把账本做成**真正的桌面客户端**——本机原生窗口，不放在浏览器里（没有地址栏、没有标签页）。做法是 Electron 包一层，**复用现有界面**（`client.js` / `web-app` 的 `/app`），只加主进程 / 预加载 / 构建配置 / 文档，不改界面。

## 目录结构

```
electron/
  lib.mjs              # 纯函数、可单测、零 Electron 依赖：探活 / 起或附着 / 令牌换会话 / 停子进程
  main.mjs             # Electron 主进程：单实例锁、启动编排、建窗、免令牌登录、退出清理
  preload.cjs          # 预加载（sandbox 下 CommonJS）：只暴露一个只读标记，不给任何权限
electron-desktop.test.mjs  # lib.mjs 的单测（注入假探活/假 spawn/假 HTTP；假服务真 socket）
docs/
  DESKTOP-DESIGN.md    # 本文
  shots/electron-desktop.png  # 实机截图
```

- **只连 loopback**：`lib.mjs` 的 `isLoopbackUrl` 放行 `127.0.0.1` / `localhost` / `::1` 的 http(s)，其余一律拒绝，令牌不会发到远程主机。
- **不改界面**：窗口 `loadURL(baseUrl + '/app')`，`/app` 由服务端把同一份 `client.js` 作为单页入口返回（详见 README「独立界面」与 `web-app.mjs`）。Electron 层不含任何 React / UI 逻辑。

## 服务附着 / 自启逻辑（在哪）

核心是 `electron/lib.mjs` 的 `ensureService(baseUrl, opts)`，`electron/main.mjs` 的 `start()` 调用它：

```
probe(/api/health)            ── up? ──►  mode: 'attached'，stopUpstream = no-op（绝不动别人的服务）
   │ down
   ▼
spawnService(baseUrl, …)      ── 起 `node cli.mjs serve --port=<port>`（子进程，独立 stdio）
   │
   ▼
waitForHealth(baseUrl)        ── 就绪 ──►  mode: 'started'，stopUpstream = 只停这个子进程
   │ 超时/端口被非本服务占用
   ▼
停掉刚起的子进程并抛错（不硬起第二个写入方）
```

- **不重复起、不抢端口**：先探活，已在跑就附着。端口被**非本服务**进程占用时（探活拿不到我们的 health 信封）→ 起子进程→子进程 bind 失败→等待超时→停子进程并报错，绝不悄悄成为第二个写入方。
- **退出只清理自己起的**：`main.mjs` 的 `before-quit` 里，仅当 `serviceHandle.mode === 'started'` 才 `preventDefault` 并 `stopUpstream()` 后再退；附着模式什么都不做。`stopUpstream` 在 attach 模式下是 `async () => ({stopped:false})`（单测有断言）。
- **跨平台停子进程**：`stopChild` 在 Windows 用 `taskkill /pid <pid> /t /f` 收整棵子进程树（`SIGTERM` 在 Windows 不可靠），其他平台 `SIGTERM`，5s 兜底 `SIGKILL`。
- **子进程用 Electron 当 Node**：`spawnService` 传 `nodePath = process.execPath` + `extraEnv = { ELECTRON_RUN_AS_NODE: '1' }`，这样打包后的 App **不要求**系统里有 `node`。

## 免令牌登录怎么做

`main.mjs` 建窗前：

1. `readServiceToken(dataDir)` 从数据目录读 `service.token`（只读文件，绝不打印）。
2. `exchangeTokenForSession(baseUrl, token)` → `POST /app/session`，请求体 `{token}`，服务端校验后 `Set-Cookie: wealth_session=…; HttpOnly; SameSite=Strict`。
3. `session.fromPartition('persist:dsh-wealth-desktop').cookies.set({ url: baseUrl, name:'wealth_session', value, httpOnly:true, sameSite:'strict', path:'/' })`，把会话 Cookie 写进窗口的 Electron session（`secure` 省略，因为是 loopback 明文 http）。
4. `win.loadURL(baseUrl + '/app')`。此时 `/portfolio/api/state` 拿到 200，`web-app` 的引导脚本直接挂载界面，**不会**跳 `/app/login`。

因此：**不弹令牌登录页**，开窗即已登录。令牌只出现在 POST 体里一次——**不进 URL、不进日志、不进窗口标题、不进渲染进程**（渲染进程拿不到 token，只有那个 httpOnly Cookie，脚本不可读）。

窗口标题与导航加固：`page-title-updated` 一律 `preventDefault` 并 `setTitle('资产账本')`（防止页面把标题改成任何东西）；`setWindowOpenHandler` 拒绝新窗；`will-navigate` 出站链接交给系统浏览器。

## 安全清单

- 只连 loopback（`isLoopbackUrl` 强制；非回环基址启动即报错）。
- `service.token` 不写日志；`logger` 只打印 `starting / service ready / 错误信息`，不含令牌。
- 会话 Cookie httpOnly + SameSite=Strict。
- `webPreferences`：`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`；预加载 `preload.cjs` 只 `exposeInMainWorld('dshDesktop', {app, electron})`，不授予任何能力。
- 不新增 MCP 写工具；测试只对临时目录/假服务，绝不碰真实 `~/.dsh`。

## `npm run desktop` 跑起来的样子

一条命令 `npm run desktop` 即开。窗口是一个**原生窗口**：标题「资产账本」，左侧菜单「文件 / 编辑 / 视图」，主区是完整账本界面（总览 / 账户 / 持仓 / 流水 / 分析 / 设置），**没有地址栏、没有标签页**。实测截图（隔离端口 + 临时数据目录跑出来的）：

![桌面临界](shots/electron-desktop.png)

启动日志只到 `[dsh-wealth-desktop] starting…` / `service ready (started|attached)`，不含任何令牌。

## 打包（Windows）

- 配置在 `package.json` 的 `build` 段：`appId`、`productName`「资产账本」、`directories.output=dist`、`asar: false`、`win.target=["portable"]`、`win.icon=electron/icon.ico`、`files`（只收 `electron/**`、运行所需的 `*.mjs`、`client.js`、`brand/**`、`vendor/**`、`package.json`，排除测试与 `scripts/docs/preview/site`）。产物 `dist/dsh-wealth-<version>-portable.exe`。`dist/` 已在 `.gitignore`。
- **为什么 `asar: false`**：打包后的 App 会用自带的 Electron 二进制（`ELECTRON_RUN_AS_NODE=1`）去 `spawn` 仓库里的 `cli.mjs` 来起服务。服务要 `import` 一大堆 `.mjs` 文件，这些文件必须能作为**真实磁盘路径**被 Node 加载。若压进 `app.asar`，`resources/app/cli.mjs` 这类路径在真实的 `node`/`spawn` 眼里不存在（asar 只在 Electron 主进程的 fs shim 里可见），会 `ENOENT`。所以关掉 asar，`resources/app/**` 以真实文件随包发布，`spawn(process.execPath, [cli.mjs, ...])` 可靠。
- **图标**：`electron/icon.ico`（6 档尺寸的多尺寸 ICO，含 256px）已预生成并随仓库提交，`win.icon` 直接指向它——避免 electron-builder 在构建时临时把 `icon.svg` 转 ICO。源图 `electron/icon-256.png`（由 `icon.svg` 等比重绘）保留，便于以后重生成。
- `npm run desktop:dist`（= `electron-builder --win`）。已实际验证：`electron-builder --win --dir` 与 `--win`（portable）都能在最终配置下构建成功，产出 `dist/win-unpacked/资产账本.exe` 与 `dist/dsh-wealth-0.9.12-portable.exe`。二进制品是否随 PR 提交可选（`dist/` 被 gitignore，不入库）。
- 便携版自带 Electron/Chromium，**不要求**机器先装 `node`（服务子进程就用自带 Electron 当 Node 跑）。

## 测试

- **纯函数单测**（`electron-desktop.test.mjs`，注入假探活/假 spawn/假时钟）：
  - `ensureService`：**服务已起 → 附着**（不 spawn、stopUpstream 为 no-op 不杀它）；**服务没起 → 起子进程**（可停）；子进程起不来就绪超时时**停掉它并抛错**。
  - 令牌→会话：起一个**假服务**（真 socket），断言 `POST /app/session` 用对令牌换到 `wealth_session` Cookie，令牌**只在请求体、不在 URL**；错令牌/空令牌被拒；`httpPostJson` 拒非 loopback；`extractSessionCookie` 解析 string/array。
  - `isLoopbackUrl` / `readServiceToken` / `waitForHealth` / `probeHealth`。
- **集成冒烟**（人工跑过，不在 `node --test` 里）：在**空闲端口 + 临时数据目录**上 `ensureService` 真起 `cli.mjs serve` → `/api/health` 就绪 → 读 `service.token` → `POST /app/session` → 用 Cookie 读 `/portfolio/api/state` 得 200 → `stopUpstream` 后 health 变 `up:false`。全程不碰真实 `~/.dsh`。
- **Electron 窗口手动验证**（无显示环境无法自动化）：见下。

### Electron 窗口手动验证步骤

1. `npm install`（首次会下载 Electron 运行时）。
2. 场景 A「服务在跑就附着」：先另开一个终端 `node cli.mjs serve`（或双击 `mnt-wealth-serve.bat`）→ 再 `npm run desktop`。应看到窗口直接打开、**不再起第二个服务**（日志显示 `service ready (attached)`）；关掉窗口后，那个服务的 `/api/health` 仍 `up`。
3. 场景 B「服务没起就自启」：确保 5962 没有服务在跑 → `npm run desktop`。日志显示 `service ready (started)`；窗口正常显示账本；关闭窗口后，`http://127.0.0.1:5962/api/health` 应连不上（自起的子进程已被清理）。
4. 通用检查：窗口标题恒为「资产账本」；无地址栏/标签页；菜单只有「文件/编辑/视图」；不出现令牌登录页；`Ctrl+Shift+I`（打包版）不可用。
5. 可选：把 `DSH_PORTFOLIO_DIR` 指到一个临时空目录再跑，避免读到真实账本。

**打包版已实测**（本机、无头环境用远程调试确认）：`dist/win-unpacked/资产账本.exe` 在临时数据目录 + 空闲端口下启动 → 自起服务 `/api/health` 返回 `{ok:true}` → 窗口目标是 `{"title":"资产账本","url":"http://127.0.0.1:<port>/app"}`（即渲染进程确实加载了 `/app`、无需令牌登录页）。

## 已知边界

- 本项只做 **Windows** 打包配置；macOS/Linux 未加 target（Electron 代码本身跨平台，`stopChild` 非 Windows 走 SIGTERM）。
- 无自动更新（未接 `electron-updater`）。
- 无显示环境（CI/headless）下窗口无法端到端自动化，用上面的手动步骤代替。
