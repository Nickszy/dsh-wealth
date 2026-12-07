# SERVICE-DESIGN — 核独立（第一阶段）

> 目标：核心（账本 + 同步 + 分析）成为一个独立运行的本机服务；CLI、插件、MCP 都是这个核的客户端。
> 本阶段只做最小可验证的一刀：不重写界面、不做授权体系、不做家庭视图。数据模型与字段语义不变（见 DATA-MODEL.md 两条铁律）。

## 进程边界

```
dsh-wealth serve（唯一常驻写入方）
 ├─ /portfolio/api/*   与插件完全相同的路由（core-routes.mjs，宿主与服务共用一份代码）
 ├─ 定时同步            原 index.js 的 ctx.effect 计时器搬进服务（auto-sync.mjs）
 ├─ GET /              最小只读状态页（版本/运行时长/账本更新时间/来源同步状态，无金额无持仓）
 ├─ GET /app           完整界面（同一份 client.js 的单页应用入口，见下）
 ├─ GET /api/health    存活探测（仅返回版本与运行时长）
 └─ POST/GET /portfolio/api/*、/mcp   数据端点，需 Bearer 令牌或（浏览器）会话 Cookie
       ↑                ↑
  cli.mjs（写转发）   插件 index.js（服务在=代理；服务不在=进程内回落）
```

## 独立界面（`web-app.mjs`，`GET /app`）

- **一份界面代码**：`GET /app/client.js` 返回的仍是仓库里唯一的 `client.js`；插件照旧用同一份。服务端只做一处外科式替换——在 factory 末尾锚点注入 `window.__WealthApp = PortfolioPage`，让启动器能直接挂载页面组件，插件路径不受影响。
- **React 加载**：用仓库已 vendored 的 UMD（`brand/vendor/react.js` + `react-dom.js`，约 143 KB），由 `GET /app/vendor/*` 原样提供并缓存；HTML 外壳里给一个极简 `window.__ModuleLoader__ = { load }` shim（不是宿主加载器），把 `client.js` 的 factory 以全局 `React` 跑起来，再 `ReactDOM.createRoot(...).render(...)`。无新依赖、无构建步骤。
- **令牌获取**：页面 `POST /app/session` 把用户粘贴一次的 `service.token`（放在请求体）换成 **httpOnly + SameSite=Strict** 的短时会话 Cookie（`wealth_session`，进程内存，默认 7 天，重启失效）；令牌不进 URL、不进日志、不落浏览器存储。之后浏览器凭 Cookie 走 `/portfolio/api/*`；`Authorization: Bearer` 路径对 CLI 等照旧可用。
- **同步归服务**：界面不自带定时器，只读写账户数据；同步仍是 `auto-sync` 的职责。`/app`、`/app/client.js`、`/app/vendor/*` 与 `POST /app/session` 免 Bearer（同状态页口径，仅回环），但真正的账本数据仍要会话 Cookie 或 Bearer。

- 服务 = `dsh-wealth serve`（`node cli.mjs serve`），一个 Node 进程，监听 **127.0.0.1:5962**（`--port` 或 `DSH_WEALTH_PORT` 覆盖）。
- 路由处理抽到 `core-routes.mjs`，插件与服务调用同一份，不复制两份。登录流程（futu/qieman/ths/tiger/westock 的 OAuth 回调临时端口）随路由在哪个进程处理就开在哪个进程，服务常驻后回调窗口不再依赖插件页面开着。
- 插件 `client.js` 不动：页面仍请求 `/portfolio/api/*`，由插件服务端决定「转发给服务」还是「进程内执行」。

## 端口与令牌

- 只监听回环地址（127.0.0.1），非回环来源一律拒绝。
- 令牌：首次启动生成 64 位十六进制随机值，写数据目录 `service.token`，权限 0600（Windows 上尽力而为，目录本身继承用户 profile 的 ACL）。所有数据端点要求 `Authorization: Bearer <token>`，`crypto.timingSafeEqual` 比较。令牌不写日志、不进任何错误信息。
- 数据端点一律 401（缺/错令牌）。`GET /` 与 `GET /api/health` 免令牌但只暴露「服务活着」这一事实（版本、运行时长），不含任何账本数据——CLI 与插件需要可靠地探测服务在不在，不应为此读取令牌文件。

## 只有一个写入方（选 A）

**写入全走服务。** 服务运行时它持有终身跨进程文件锁，是唯一写入方；CLI 的写操作探测到服务就转发（`POST /portfolio/api/op`），插件把 `/portfolio/api/*` 整体代理给服务——两者自己不写。

**服务不在时才本地写，且必须先拿锁。** 跨进程锁在数据目录 `ledger.write.lock`：JSON 内容含 `{pid, owner, token, acquiredAt, heartbeatAt, expiresAt}`。心跳 10s、过期 30s。规则：

1. 拿锁 = 独占创建（`wx`）；锁新鲜且持有进程活着 → 明确报错（含 pid 与 owner，绝不静默覆盖）。
2. 持有进程已死（`process.kill(pid,0)` 探测）或心跳过期 → 抢占。
3. 每次写盘前校验锁仍是自己的（store.mjs 的 `setWriteGuard` 钩子），锁被抢则中止写入——即使抢占逻辑有竞态，结果也是明确报错而非丢账。
4. 锁保护的是「读-改-写」整段：CLI 单次操作、插件回落模式的每个写请求、`dsh-wealth sync` 单轮、服务终身持有。

`store.mjs` 的 save（临时文件 + .bak + rename）保持不变：它保证单进程原子，跨进程互斥由锁补上。

## 服务不在时各入口的行为

| 入口 | 服务在 | 服务不在 |
|---|---|---|
| 插件 `/portfolio/api/*` | 逐请求代理给服务（界面 URL 不变），代理失败自动回落 | 进程内执行现有路由；每个写请求拿跨进程锁；定时器照常跑（tick 前探测服务，服务回来了就停掉自己的定时器并让位） |
| CLI 读命令 | 直接读账本文件（原子读，结果一致） | 原行为 |
| CLI 写操作 | 转发给服务 | 拿锁直接写 |
| `dsh-wealth sync` | 拿锁直接同步一轮并退出（服务忙则等锁，拿不到明确报错） | 同左 |
| MCP 只读入口 `/mcp` | 随服务可用（同一端口 + 同一令牌） | 不可用（连接被拒） |

回落模式保留定时器的理由：不装服务的用户保持今天的体验（页面开着自动同步）；锁 + 「服务在就停」探测保证它不会与服务同时写账。

**端口被非本服务进程占用**：插件探测到端口有东西但不是本服务（健康响应不是本服务的 `{ok:true}`）时，明确回 503 拒绝写入，而不是回落到进程内起第二个写入方。状态页 `GET /` 免令牌但只给「版本 / 运行时长 / 账本更新时间 / 账户·持仓·流水条数 / 来源同步状态」，不含金额、不含持仓名称，条数是用于看数据规模的口径（刻意如此，如需更严可整体移到令牌后）。

## 只读 MCP 入口

给 agent 用的最简 MCP 挂在服务的 `/mcp`（同一端口、同一 Bearer 令牌），传输选 **Streamable HTTP**（不选 stdio）：一个常驻进程即可，不必为每个 agent 再起一个 stdio 子进程去鉴权/保活；后续「可撤销的细粒度授权」也只在这一点上做。工具**只有读**：`state`、`summary`、`analysis`、`digest`，字段与对应 HTTP 端点一致、不多给（`state` = `api/state` 的 ledger/summary/analysis + version）。不暴露任何写操作；`GET /mcp` 不支持（无服务器推送流）。

另给一个 stdio 桥 `dsh-wealth mcp-stdio`（`mcp-stdio.mjs`）：对调用方讲 stdio（换行分隔 JSON-RPC），内部带令牌把每条消息转发到服务的 `/mcp`。这是为了只支持 stdio 的 agent——它不复制工具实现，同一个 `/mcp` 是唯一事实源，因此只读与鉴权口径完全一致。README 给出了两种接法的配置示例。

## 装成系统服务

- **Windows（推荐）**：计划任务，登录时启动：
  `schtasks /Create /TN "dsh-wealth" /SC ONLOGON /TR "node <安装目录>\cli.mjs serve" /RL LIMITED`
  或注册为自启项（当前用户）：`reg add HKCU\Software\Microsoft\Windows\CurrentVersion\Run /v dsh-wealth /d "node <安装目录>\cli.mjs serve" /f`
- **macOS**：`launchd` 用户 Agent（`~/Library/LaunchAgents/com.dsh.wealth.plist`，`RunAtLoad`）。
- **Linux**：`systemd --user` 单元（`systemctl --user enable --now dsh-wealth`）。
- 本阶段不自动注册任何自启项，只提供上面的命令。

## 测试口径

服务启停、令牌校验（401）、路由经 HTTP 可用、跨进程并发写不丢账（真实子进程竞争同一锁）、`sync` 一轮退出码、状态页与 health；独立界面（`/app` 返回外壳、`/app/client.js` 是被外科式导出的同一份、`/app/vendor/*` 可公开取、未鉴权 401、令牌换 httpOnly 会话 Cookie 后凭 Cookie 读 state 并手工记账、响应不含令牌、用全局 React 跑 factory 渲染出界面外壳）；插件代理（服务在→请求落到服务、插件本地不写；服务不在→进程内加锁；端口被占→拒绝写；定时器服务在则让位）。全部使用临时目录账本，不连真实券商。
