<p align="center">
  <img src="brand/logo-lockup.svg" alt="dsh-wealth · 资产账本" width="330">
</p>

<p align="center">
  <b>券商、基金、生活账单，装进一个本机账本。</b><br>
  让 AI 直接读它、改它、替你核对它。
</p>

<p align="center">
  <a href="https://wealth.nickszy.com"><img alt="官网" src="https://img.shields.io/badge/官网-wealth.nickszy.com-2f6fed?style=flat-square"></a>
  <img alt="License" src="https://img.shields.io/badge/license-MIT-17233a?style=flat-square">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A520-3f7f6b?style=flat-square">
  <img alt="DSH" src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-b06b4f?style=flat-square">
</p>

<p align="center">
  <img src="docs/shots/hero.png" alt="dsh-wealth 总览：总资产、资产轨迹、账户分布与右侧资产助手" width="100%">
</p>

---

## 一句话

**dsh-wealth 是一个跑在 [DeepSeek Harness](https://github.com/deepseek-ai) 里的个人资产账本插件。**
一次授权，自动同步同花顺、富途、长桥、且慢、老虎、复星、IB 与嘉信的账户、持仓和流水；
导入微信 / 支付宝账单补齐生活支出；然后用同一份本机数据看总资产、算真实收益、让 AI 帮你核对。

- **不用 Excel，也不用把券商密码交给云端。** 账本和凭据只在你自己的电脑上。
- **不是又一个行情软件。** 它回答的是：「我到底有多少钱、这些钱从哪来、最近花到哪去了。」
- **不是一个只会聊天的机器人。** 助手读的是你真实的账本，改动会先给你看草案，确认后才写入。

## 30 秒开始

1. 在 DSH 的插件页搜索 **`dsh-wealth`** 安装（或 `dsh plugin add dsh-wealth`），重启 DSH。
2. 打开「资产账本」→ 右上角 **资产助手旁的三步引导**，或直接进入 **账户 → ＋ 新增账户**。
3. 选一家券商 → 完成一次登录 / 扫码授权 → 勾选要导入的子账户。之后每天自动同步。

> 只想先试试？选「手工添加」记一笔，或用「文件导入」传一份 CSV，不用连接任何券商。

## 它长什么样

> 界面为「**方向二 · Slate Ops Hub**」：浅色、克制、信息密度高的现代数据中台风。
> 不再像记账软件——三块主区围绕「连了哪些券商 / 哪些数据要补 / Agent 能读到什么」组织，
> 单一深钴蓝主色 + 中性灰阶 + 语义色（涨绿跌红/预警琥珀），去掉渐变紫底与圆环图。

### 首屏 = 我的数据中枢仪表盘

先处置「授权异常」与「待补录缺口」双待办横幅，再给出**简版分析**
（总资产 / 持仓成本 / 浮动盈亏 / 近 7 天变化 / 配置占比，纯堆叠条、无圆环）、
**已连接券商与授权矩阵**（每张卡标注正常 / 授权异常需重授权）、
以及**AI Agent 可读取的 MCP 接口**。资产助手 / 高级分析 / 生活账单都收进下方折叠次级区。

<img src="docs/shots/slate-dashboard-1440.png" alt="数据中枢仪表盘：授权/补录横幅、简版分析、配置占比、券商授权矩阵与 MCP 接口" width="100%">

### 导航收敛为三块主区

- **数据**：仪表盘 / 账户 / 持仓 / 流水，以及「分析」（含高级折叠）。
- **补录**：人工补录 + CSV/XLSX 导入，做成显眼主入口（券商拿不到的数据在这里补）。
- **授权与设置**：券商连接与授权、成员与跨账户授权（含对外 MCP 接入密钥）、审计、生活账单、高级设置。

持仓账本保持高密度、可读，明确区分 API / 手工 / 缓存过期：

<img src="docs/shots/slate-holdings-1440.png" alt="持仓账本：待确认标的、按类别分组、来源标注" width="100%">

### 分析只留简版，重指标进「高级」

首屏分析只保留 总资产 / 持仓成本 / 浮动盈亏 / 近 7 天变化；
**TWR / XIRR / 最大回撤 / 资金流 / 历史净值** 全部保留在「分析 → 高级分析」折叠区里，功能不减、按需展开。

<img src="docs/shots/slate-analysis-advanced-1440.png" alt="分析页：高级分析折叠区里的 TWR / XIRR / 回撤 / 资金流" width="100%">

### 补录是显眼主入口

手工录入持仓 / 流水、CSV / XLSX 批量导入（对账单）集中在「补录」一级区；
补录自动标注来源血缘（manual / csv），与 API 拉取隔离，不在下次同步时被覆盖。

<img src="docs/shots/slate-manual-1440.png" alt="补录：持仓快照 / 交易流水 / CSV-XLSX 批量导入" width="100%">

### 授权与设置：区分「数据源授权」与「对外访问授权」

券商连接与授权（含过期→原地重新授权）、成员与跨账户授权、审计、生活账单、高级设置都在这里。

**认证失败就地重授权**：某条来源同步失败时，账户详情与数据源卡片上的「上次同步失败」行会判断这条报错
是不是凭据/会话失效。是的话，**同一行末尾**直接给「重新授权」按钮，不必回头找顶部大横幅；点击走既有的原地
重授权（同一条授权换凭据，已导入的账户与持仓原样保留、无需重新导入）。不是认证类的失败（超时 / 限流 /
网络 / 空结果）不给这个按钮——重走登录修不好它，重试请用同一张卡上的「立即同步」。判定口径与后端
`auth-errors.mjs` 的 `isAuthFailure` 一致，并有单测拿真实报错语料逐条对拍。

<img src="docs/shots/slate-inline-reauth-1440.png" alt="数据源卡片：认证失败行末尾就地给出重新授权，限流失败行不给按钮" width="100%">

### 资产助手收成「只读问答」

内置助手不再提供「应用变更 / 写入账本」按钮；只基于 MCP 归一化快照做查询问答。
需要改账本，请到「补录」手动录入，或让外部 Agent 走 MCP + 授权（界面只读）。

<img src="docs/shots/slate-assistant-readonly-1440.png" alt="资产助手：只读问答，不写账本" width="100%">

<p>
  <img src="docs/shots/slate-dashboard-768.png" alt="768 宽：仪表盘自适应单列" width="49%">
  <img src="docs/shots/slate-holdings-768.png" alt="768 宽：持仓账本不溢出" width="49%">
</p>

> 以上截图由 `scripts/demo-fixture.mjs` + `scripts/preview-build.mjs` 生成：**真实界面 + 真实计算管线 + 虚构演示数据**，
> 不含任何真实账户信息。随时可以自己重新生成。

## 支持的数据源

| 来源 | 接入方式 | 能读到什么 |
|---|---|---|
| **同花顺投资账本** | 官方远程 MCP，一键 OAuth 授权 | 股票账本、爱基金 / 基金账本、持仓、成本、资金流水、银证转账 |
| **富途** | 官方 MCP 浏览器授权，或本机 OpenD | 账户、持仓、现金、历史成交与资金流水 |
| **长桥** | 官方 MCP 授权码，或 OpenAPI 凭据 | 股票 / 基金持仓、余额、成交与流水 |
| **且慢（盈米）** | 官方 MCP，用户级 OAuth | 总账户与四笔钱子账户、市值、收益 |
| **老虎证券** | 官方远程 MCP，浏览器授权 | 账户、资产、持仓、历史订单 |
| **复星证券 / 星财富** | 官方 OpenAPI，App 扫码开通 | 交易账户、现金汇总、持仓、资金流水 |
| **Interactive Brokers** | 本机 Client Portal Gateway；或 IBKR Flex Web Service（粘贴 Flex Token） | 账户、持仓、原币现金（两条通道都支持负数量：股票空头与融资/保证金负债按真实负数入账）；Flex 通道另可回补成交/资金历史（日终报表，默认按 180 天窗口分段；当天的报表通常要到纽约时间次日凌晨才生成，结束日期请选更早的日期） |
| **嘉信理财** | 官方 Trader API，OAuth 2.0 浏览器授权（回调固定 `https://127.0.0.1:8432/callback`） | 交易账户、持仓、原币现金；成交与资金流水（分红/利息、ACH/EFT 出入金、费税）。**refresh token 自首次授权起 7 天硬过期、无法续期**，到期前后需重新授权 |
| 手工 / 文件 / 高级 API·MCP | 内置 | CSV / XLSX、标准快照接口，兜底任何来源 |

### 负数量 = 空头：按真实值入账

**数量对所有资产类别都可以是负数，负 = 空头**（现金为负则是融资负债）——「是啥就是啥」，不按类别开后门：
股票/基金/ETF/债券的空头、负现金都按真实负数写入账本，`市值 = 数量 × 价格 × 汇率` 随之是负数，
总资产相应扣减，这是预期口径，不是数据错误。空头跌价时浮动盈亏为正（空头赚钱）。

- **IBKR**：Flex 与 Client Portal Gateway 两条通道的 `position` 为负都按空头入库；期末现金为负按融资负债入库
  （Flex 快照里会给一条 info 提示点名负的币种 `NEGATIVE_CASH_INCLUDED`）。**融资/保证金账户照常读**：
  账户级 `tradingType` 是 `MRGN`/`PMRGN` 不再拒绝，负债就是 `cashbalance` 的负号，ledger 里的
  `marginDebit`/`marginbalance`/`borrowed`/`totalLiability` 只做数值格式校验。
- **嘉信**：`longQuantity` 为负按空头入库；**保证金账户（`type: MARGIN`）照常读**，
  `currentBalances.totalCash` 在保证金账户下通常是含融资的净现金（可为负），负现金按真实负数入库。
  用 `shortQuantity` 字段报的空头仍 fail-closed（缺 `averageShortPrice` 一类的成本映射，属能力缺口而非策略）。
- **价格仍须非负**；**成交数量仍须为正**（方向由 `buy`/`sell` 表达）——用卖出成交去开空头不在支持范围，
  空头只能靠手工录入持仓或券商同步带进来。

### 嘉信理财（Charles Schwab）接入说明

1. 在 [developer.schwab.com](https://developer.schwab.com) 创建 Individual 开发者 App，回调地址填 **`https://127.0.0.1:8432/callback`**（必须与插件里完全一致，含路径与大小写）。
2. **等 App 状态从 `Approved - Pending` 变成 `Ready for Use` 再授权**——`Approved - Pending` 里的 “Approved” 只是初审措辞，此时授权一定失败。官方审核常要几天。
3. 在「授权与设置 → 券商连接与授权 → 嘉信理财」填 App Key / App Secret，点「浏览器授权」。插件会：
   - 在 `127.0.0.1:8432` 起一个**一次性**的回环 https 监听（现场生成自签名证书，只绑 127.0.0.1，拿到授权码立即关闭）；
   - 用 `state` 校验回调会话，校验不过绝不兑换授权码；
   - 浏览器提示「证书不受信任」是**预期行为**（官方要求 https，回环地址是唯一例外），选择继续访问即可。
4. **refresh token 自首次授权起 7 天硬过期，无法续期**。access token 30 分钟自动续期不受影响；满 7 天后同步会显示「嘉信授权已过期…请重新授权」，横幅上的「重新授权」会原地替换凭据——**已导入的账户与持仓原样保留，不需要重新导入**。

插件只调用 `GET /accounts/accountNumbers`、`GET /accounts/{hash}`、`GET /accounts/{hash}/transactions` 三个只读接口，**不含任何下单/交易接口**。持仓与流水按账户结算币种记账（Trader API 不返回逐笔币种），多币种不跨币种加总；期权、期货与用 `shortQuantity` 报的空头一律 fail-closed，明确报错而不是返回半截快照（保证金账户可读，负债体现为负现金）。

连接一次后每天 **21:00** 自动同步（时间可改，也可设为仅手动）。
历史流水按需回补，行情数据缓存在本机，只增量更新。

## 隐私与本地优先

- 账本：`%USERPROFILE%\.dsh\data\dsh-portfolio\ledger.json`，原子写入并保留 `.bak`。
- 凭据：同目录 `credentials.enc.json`，**AES-256-GCM** 加密；API 和界面永不返回原值。
- 同步只走你自己配置的券商官方接口；没有中转服务器，没有账号体系。
- 其他 DSH 会话或本机脚本可以用 `node cli.mjs` 读取同一份账本（只读查询 / 显式写入）。

## 作为独立服务运行

账本核心可以脱离 DSH 常驻成一个本机服务；插件、CLI、MCP 都是它的客户端，读写同一份账本。

```bash
node cli.mjs serve [--port=5962]   # 常驻服务，只监听 127.0.0.1
node cli.mjs sync                  # 同步一轮就退出（服务在跑则交给服务）
```

- **端口**：默认 `127.0.0.1:5962`，可用 `--port` 或环境变量 `DSH_WEALTH_PORT` 覆盖。
- **令牌**：首次启动在数据目录生成 `service.token`（权限 0600）。数据端点都要 `Authorization: Bearer <token>`；令牌不会出现在日志或错误信息里。
- **状态页**：浏览器打开 `http://127.0.0.1:5962/` 可看只读运行状态（版本、账本更新时间、来源同步状态），不含任何持仓或金额；`/api/health` 供脚本探活。
- **独立界面（浏览器直接用）**：服务直接托管完整界面，**不需要启动 DSH / Harness**。浏览器打开 `http://127.0.0.1:5962/app`，首次会提示粘贴一次 `service.token`（或 `node cli.mjs serve` 启动时打印的令牌文件内容），粘贴后即用，与插件里是**同一份 `client.js`**（插件继续用这份，服务端是把同一文件作为单页应用入口返回，不复制）。
  - **React 加载方式**：用仓库已 vendored 的 UMD（`brand/vendor/react.js` 10.8 KB + `react-dom.js` 132 KB，约 143 KB 原文件、浏览器缓存）由 `GET /app/vendor/*` 原样提供；页面里用一段极简 `window.__ModuleLoader__ = { load }` shim 把 `client.js` 的 factory 以全局 `React` 跑起来，再用 `ReactDOM.createRoot(...).render(...)` 挂载。无新依赖、无构建步骤。唯一对 `client.js` 的处理是一处外科式替换：在对齐的锚点上注入 `window.__WealthApp = PortfolioPage`（插件路径不变）。
  - **令牌获取方案**：令牌**只提交一次**到 `POST /app/session`（放在请求体，不进 URL、不进日志、不进浏览器存储），服务端校验后下发一个 **httpOnly + SameSite=Strict 的短时会话 Cookie**（`wealth_session`，默认 7 天，进程内存持有，重启即失效）。之后所有 `GET/POST /portfolio/api/*` 由浏览器凭这个 Cookie 访问；`Authorization: Bearer <token>` 路径照旧可用（CLI 等非浏览器客户端）。比“把令牌塞进 localStorage 明文”更安全：令牌不落浏览器存储，Cookie 脚本不可读。
- **同步归服务**：界面不自带同步定时器，只读写自己的账户数据；同步仍由服务（`auto-sync`）负责。
- **读前刷新（refresh-on-read）**：通过只读 MCP（`state` / `summary` / `analysis` / `digest`）或 `/portfolio/api/state`、`summary`、`analysis` 读数据时，若某启用来源距上次成功拉取超过 **60 分钟**，服务会复用该来源既有的单来源同步拉一次持仓快照。**默认秒回**：立即返回本地账本，过期的来源在后台异步拉取并落盘；需要新鲜口径时**显式等**（见下节「读刷新的等待方式」）。约束：同一来源 **5 分钟**内不重复拉；上次失败含 **429 / 限流** 的来源不提前拉（与定时同步的退避同口径）；授权失效的来源等重新授权；拉取失败或总等待超 **20 秒**照常返回本地数据，绝不阻断读。响应新增 `freshness`（每个启用来源的 `{id, name, lastSuccessAt, lastStatus, stale}`）与 `refreshed`（本次拉过的来源 id），既有字段语义不变（`digest` 自带的 `freshness` 汇总保持原样，只追加 `refreshed`）。阈值可用环境变量覆盖：`DSH_WEALTH_REFRESH_MAX_AGE_MINUTES`（默认 60）、`DSH_WEALTH_REFRESH_MIN_GAP_MINUTES`（默认 5）。它由「有人来读」触发，不是定时器，不会把来源变成高频轮询；后台定时同步照旧。**CLI 的 `state`/`summary` 保持直接读文件**：它是零依赖的离线读入口，且服务运行时是唯一写入方，CLI 自行联网写账本会与服务冲突——需要新数据的脚本请走服务 HTTP/MCP，或显式 `node cli.mjs sync`。
- **只有一个写入方**：服务运行时它持有账本的跨进程写锁，是唯一写入方；CLI 的写操作和 `sync` 探测到服务就转发过去，服务不在才自己拿锁写。两个进程并发写永远不会静默丢账（要么都落盘，要么明确报错）。
- **插件变薄壳**：服务在跑时，插件的 `/portfolio/api/*` 整段代理给服务（界面 URL 不变），插件自己的定时同步随之让位、不再写账；服务不在时才回落到进程内旧路径，且每个写请求先拿跨进程锁。端口被非本服务进程占用时明确拒绝写入，避免起第二个写入方。
- **装成常驻**：Windows 用计划任务或 `HKCU\...\Run` 登录自启，macOS 用 `launchd`，Linux 用 `systemd --user`。命令和设计取舍见 [docs/SERVICE-DESIGN.md](docs/SERVICE-DESIGN.md)。

#### 读刷新的等待方式（默认秒回，需要时显式等）

读数据时「拉一次券商」这步本身是异步的，因此等待与否由两个开关控制，默认不等待：

- **默认秒回**（`wait=false`）：`/portfolio/api/state`、`summary`、`analysis` 与 MCP 的 `state`/`summary`/`analysis` 立即返回本地账本 + `freshness`/`refreshed`——`refreshed` 列出本次在**后台**触发拉取的来源，`freshness` 为**拉取前**口径（`stale` 仍按本地数据的年龄判定）。后台拉取完成后照常落盘，下次读即是最新。`digest` 始终后台刷新、不等待。
- **显式等**（`wait=true`）：需要「读到的就是最新」时——
  - HTTP：在读端点加查询参数 `?fresh=1`（或等价的 `?wait=1`），服务会等本次拉取完成（总上限仍 **20 秒**）再按刷新后的口径返回（成功则 `stale=false`）；`?fresh=0` / `?wait=0` 可显式强制秒回。
  - MCP：给 `state` / `summary` / `analysis` 传可选入参 `{ "fresh": true }`（或等价的 `{ "wait": true }`），语义同上。`digest` 无此入参，始终不等待。
- **全局默认可整体翻转**：环境变量 `DSH_WEALTH_REFRESH_WAIT_DEFAULT`——`0`（默认）= 秒回，`1` = 等。它只决定「请求没显式带 `fresh` 参数时」的默认值；请求显式带的 `fresh` / `wait` 永远优先于它。三档优先级：请求参数 > `DSH_WEALTH_REFRESH_WAIT_DEFAULT` > 内置默认（秒回）。

> 已交付：核与服务、CLI 转发、插件代理。只读 MCP 入口随后单独提 PR。

### 终端界面（TUI）

真正的「终端客户端」——纯终端、键盘操作、文本表格，**不依赖浏览器**。数据默认**离线直读账本文件**（与 `cli state/summary` 同一 `store.load() + summarize()/analyze()`），服务在不在跑都能用；只有加 `--serve` 时才走本地服务 API（带 `service.token`）。

```bash
node cli.mjs tui            # 离线直读账本（默认）
node cli.mjs tui --serve    # 走本地服务 API（服务未运行会自动退回离线并提示）
```

- **五个屏**：总览（总资产 / 持仓成本 / 浮动盈亏 / 账户数 / 近 7 天变化）、账户、持仓、流水、分析。顶部状态栏显示本位币与最后同步时间，底部给出快捷键提示。
- **导航**：`1`-`5` 切屏，`↑↓` 或 `j`/`k` 移动，`Enter` 进详情，`Esc` 返回，`r` 刷新，`q` 退出；终端 resize 自适应宽度，表格过宽时按显示宽度截断并提示。
- **货币格式与网页一致**：千分位、货币符号、涨跌着色（绿涨红跌）；`NO_COLOR` 或非 TTY 时整帧退化为纯文本（不含任何 ANSI 转义，便于脚本/管道/截图）。
- **零新增依赖**：纯 ANSI 手写渲染，不引入 ink/blessed；表格对齐按 CJK 全角宽度计算。渲染（`tui-render.mjs`）与导航（`tui-nav.mjs`）都是纯函数/纯归约，单独可测。

### 只读 MCP（给 agent 用）

服务在跑时，`/mcp` 提供一个只读 MCP：**工具仍是且仅是 `state` / `summary` / `analysis` / `digest` 四个**，不含任何写操作，凭同一 `service.token`。`state` / `summary` / `analysis` 默认秒回（后台异步拉），需要最新口径时传 `{ "fresh": true }`（或 `{ "wait": true }`）显式等待刷新完成；`digest` 始终后台刷新、不等待。两种接法二选一：

**A. 直接 HTTP（推荐，无需额外进程）** —— 只支持 stdio 的客户端请用 B：

```jsonc
// Claude / Codex 等支持 HTTP MCP 的客户端
{
  "mcpServers": {
    "dsh-wealth": {
      "type": "http",
      "url": "http://127.0.0.1:5962/mcp",
      "headers": { "authorization": "Bearer <把 service.token 的内容填这里>" }
    }
  }
}
```

**B. stdio 桥** —— 客户端只认 stdio 时，用 `dsh-wealth mcp-stdio` 桥到服务的 `/mcp`（内部自动带令牌）：

```jsonc
{
  "mcpServers": {
    "dsh-wealth": {
      "command": "node",
      "args": ["<安装目录>/cli.mjs", "mcp-stdio"]
    }
  }
}
```

> 令牌在数据目录 `service.token`（`%USERPROFILE%\.dsh\data\dsh-portfolio\service.token`）。stdio 桥会自动读取，无需在配置里写；HTTP 接法需要手动带上。两种都只读，不会改账本。

#### 对外把数据给出去：Agent 专用接入密钥（API Key）

`service.token` 是主令牌——一给就是整本账本 + 全部权限，而且没法单独撤销。要「把数据给出去」，用 **Agent 专用接入密钥**（与 `service.token` 分离，泄露只影响这一把）：

- **签发**：界面「设置 → 对外 MCP（把数据给 Agent）」区块，或 CLI
  `node cli.mjs mcp-keys issue --name="给 Claude 的只读 key" [--accounts=ACC_A,ACC_B] [--expires=2030-01-01T00:00:00Z] [--scopes=state,summary,analysis,digest]`。
  字段：`name`（用途）、`scopes`（默认只读四工具）、`accountFilter`（限定只暴露哪些账户，默认全部）、`expiresAt`（可空）、`lastUsedAt`、`revokedAt`。
- **key 只在签发时显示一次**（`dwhk_` 开头一串随机），落盘只有 sha256 哈希（`mcp-keys.json`，0600），不进日志/审计明文。
- **撤销 / 过期立即失效**：`node cli.mjs mcp-keys revoke <id|name>`；列表 `mcp-keys list`。
- **服务端强制 accountFilter**：限甲的 key，`state` / `summary` / `analysis` / `digest` 都不含乙——即使 agent 在参数里点名要乙、即使 `full:true`。scopes 范围外的工具直接拒绝。
- **审计**：每次 key 调用记一条（keyName、工具、账户范围、时间、本机/局域网）到 `mcp-audit.jsonl`；界面同区块可查「哪个 Agent 在什么时候拉了什么」，CLI 用 `node cli.mjs` 调 `GET /api/mcp-audit`（owner 身份）。

key 只能访问 `/mcp` 这一条路由（四个只读工具）——拿 key 打 `/portfolio/api/*` 或管理面一律 401。

**给 Agent 的注册 JSON**（签发后有「复制注册 JSON」按钮；CLI `mcp-keys issue` 也直接输出）：

```jsonc
// Claude Desktop / Cursor 等 mcpServers 格式 —— stdio（Claude Code / Codex 等）
{ "mcpServers": { "dsh-wealth": { "command": "node", "args": ["<安装目录>/cli.mjs", "mcp-stdio", "--key=dwhk_<KEY>"] } } }
// Streamable HTTP（支持远程 MCP 的客户端）
{ "mcpServers": { "dsh-wealth": { "url": "http://127.0.0.1:5962/mcp", "headers": { "authorization": "Bearer dwhk_<KEY>" } } } }
```

**监听范围（默认只绑 127.0.0.1，不变）**：

- **本机 Agent**：什么都不用改——按上面的注册 JSON 接 `127.0.0.1:5962/mcp` 或 stdio 桥即可。
- **局域网其它机器上的 Agent**：显式 `node cli.mjs serve --host=0.0.0.0`（或环境变量 `DSH_WEALTH_HOST`）才会对局域网开放。鉴权规则一条不变：所有数据路由仍要求令牌/会话，`/mcp` 要求 token 或接入 key；状态页在局域网模式下**不显示任何账本信息**，并明示「已对局域网开放」。
- **不要把本机服务直接暴露到公网。** 远程访问请走 SSH 隧道（`ssh -L 5962:127.0.0.1:5962 <主机>` 后照本机方式接）或反向代理 + TLS + 自己的鉴权层。本服务没有为公网暴露设计防爆破/限流。

#### `state` 默认紧凑，明细按需取

`state` 默认返回**紧凑摘要**，不再把整本账本（含全部 `historyEvents` / `trades` / `instruments`，真实账本可达数 MB）塞给 agent。实测同一本账本（12 账户 / 350 标的 / 108 持仓 / 3120 流水 / 16800 历史事件 / 260 快照）：**改前 6.14 MB → 改后 80 KB，约 78×（降幅 ~98.7%）**。HTTP 的 `/portfolio/api/state` 不受影响，仍返回完整 `ledger`（界面需要全量）。

`state` 的可选参数（都是只读）：

| 参数 | 类型 | 作用 |
|---|---|---|
| `full` | boolean，默认 `false` | `true` → 返回与旧版完全一致的完整 `{ version, ledger, summary, analysis, freshness, refreshed }`（向后兼容） |
| `accounts` | string[] | 只返回这些账户 id 的数据（账户不存在则给空视图，不报错） |
| `include` | `('trades'\|'history'\|'instruments')[]` | 紧凑模式下**附带**指定明细；默认三样都不带。`instruments` 还会给每条持仓附上整条标的信息 |
| `fresh` / `wait` | boolean，默认 `false` | `true` → 读前刷新**等拉取完成**再返回（最多 20s）；默认秒回、后台异步拉。见上文「读刷新的等待方式」 |

> 优先用 `state` 的参数拿明细，而不是新增工具——工具数保持 4。`summary` 里的净值 `history` 在紧凑模式下只保留趋势（日期 + 总额/成本/盈亏），逐账户明细请看专门的 `summary` 工具。

#### 每个工具返回的字段骨架（给 agent 看的 schema 摘要）

```
state（默认紧凑）
├─ version: string
├─ summary: {
│    baseCurrency, fx,
│    totalValueBase, totalCostBase, totalPnlBase, holdingsWithoutCost,
│    accounts[], assetClasses[], currencies[], sectors[], styles[],   // 每项含 valueBase/costBase/pnlBase/weight
│    history[],            // 趋势：{ date, baseCurrency, totalValueBase, totalCostBase, totalPnlBase, excludedCount }
│    warnings[], excludedHoldings[], excludedCount
│  }
├─ holdings: [              // 归一化持仓（通常几十~几百条）
│    { accountId, accountName, instrumentId, symbol, name, market, assetClass, currency,
│      qty, avgCost, price, priceSource,          // priceSource: manual|quote|source|avgCost
│      value, cost, pnl,                          // 原币
│      valueBase, pnlBase }                       // 基准币
│  ]
├─ accountsBrief: [ { id, name, type, currency, includeInAggregate, archived, holdings, valueBase, costBase, pnlBase } ]
├─ metrics: {
│    baseCurrency, totalValueBase, totalCostBase, totalPnlBase, pnlPct,
│    holdingsWithoutCost, excludedCount,
│    change7d, change7dPct, change7dFrom, change7dSampleN,   // 近 7 天变化（样本不足为 null）
│    allocation: { byAssetClass[], byAccount[], byCurrency[] }  // { key, label, valueBase, weight }
│  }
├─ freshness[], refreshed[]                       // 读前刷新，见下文
└─（仅当 include 指定时才有）historyEvents[] / trades[] / instruments[]

state（full:true）= { version, ledger, summary, analysis, freshness, refreshed }   // 旧结构，完整账本
summary = { summary, freshness, refreshed }                                       // summary 含完整 history（含逐账户明细）
analysis = { accounts, analysis, freshness, refreshed }                           // accounts 为请求的过滤范围
digest  = buildDigest(...) + { refreshed }                                        // 见下
```

`digest` 返回（`days` 1–30，默认 7）：`{ date, baseCurrency, netWorth, totalValue, snapshotChange, upcoming[], bills{out,in,net,count,uncategorized}, budgets[], quality{...,reconciliation,freshness}, reconciliation, freshness{stale,items}, lines[], text, refreshed }`。

## 桌面 App（原生窗口，不在浏览器里）

不想放进浏览器（没有地址栏、没有标签页）时，用 Electron 把**同一份界面**装进一个本机原生窗口。它不重写界面：窗口直接加载服务已有的 `/app`（也就是同一份 `client.js` / `web-app`），Electron 层只负责「把服务和登录准备好、再开一个窗口」。完整设计与手动验证步骤见 [docs/DESKTOP-DESIGN.md](docs/DESKTOP-DESIGN.md)。

```bash
npm install          # 会装上 devDependency：electron、electron-builder
npm run desktop      # 开发即开：一条命令拉起窗口
```

- **服务附着 / 自启**（`electron/lib.mjs` 的 `ensureService`）：开窗前先探 `GET /api/health`。
  - **已在跑**（例如用户用 `mnt-wealth-serve.bat` 起的）：**直接附着**，不重复起、不抢端口；退出时**不**动它。
  - **没在跑**：主进程用 `child_process` 起 `node cli.mjs serve`（以 Electron 二进制 + `ELECTRON_RUN_AS_NODE=1` 当作纯 Node 跑，避免依赖系统里另有一份 `node`），轮询 `/api/health` 就绪后再开窗口；退出时**只**关这个自己起的子进程（Windows 用 `taskkill /t` 连子进程树一起收）。
  - 端口被非本服务进程占用时明确报错，不硬起第二个写入方。
- **免令牌登录**（`electron/main.mjs` 的 `createWindow` + `lib.mjs` 的 `exchangeTokenForSession`）：主进程从数据目录读 `service.token`，`POST /app/session` 换成 httpOnly 会话 Cookie，写进这个窗口的 Electron `session`（`persist:dsh-wealth-desktop`），再 `loadURL('/app')`。于是**不弹令牌登录页**、开窗即已登录；令牌只在 POST 体里出现一次，**不进日志、不进窗口标题、不进渲染进程**。
- **窗口**：`BrowserWindow` 1280×820（可放大到全屏、可最小化/关闭），标题固定「资产账本」，菜单精简为「文件 / 编辑 / 视图」（打包版不含开发者工具）。`contextIsolation`、`sandbox` 打开，`nodeIntegration` 关；外部链接交给系统浏览器。默认只连回环（`127.0.0.1`），非回环基址直接拒绝。
- **安全边界**：只连 loopback；`service.token` 不写日志；会话 Cookie 为 httpOnly；预加载只暴露一个只读标记，不授予任何文件/网络权限。
- **打包（Windows）**：`npm run desktop:dist` 用 electron-builder 出 **portable `.exe`**（配置在 `package.json` 的 `build` 段，`win.target: portable`，产物在 `dist/`；`dist/` 已在 `.gitignore`）。只出配置与说明，二进制品是否现场打出可选。Windows 启动方式见下。

### Windows 启动方式

- **开发即开**：仓库根目录 `npm install` 后 `npm run desktop`。
- **打包便携版**：`npm run desktop:dist`，然后双击 `dist/dsh-wealth-<版本>-portable.exe`（免安装，双击即开）。它自带 Electron/Chromium 运行时，**不要求**机器上先有 `node`（服务子进程就用 App 自带的 Electron 二进制当 Node 跑）。
- **已有服务在跑**：若你已用 `mnt-wealth-serve.bat` 起过 `cli.mjs serve`，App 会直接附着到它，不会重复起；关掉 App 也不会停掉你的服务。
- **数据目录**：与 CLI/服务一致，默认 `%USERPROFILE%\.dsh\data\dsh-portfolio`；可用 `DSH_PORTFOLIO_DIR` 覆盖。

![桌面临界：原生窗口里的资产账本](docs/shots/electron-desktop.png)

## 和别的工具有什么不同

|  | dsh-wealth | Ghostfolio | Portfolio Performance | Wealthfolio | 随手记 / MoneyWiz |
|---|---|---|---|---|---|
| 中国市场券商直连（同花顺 / 富途 / 长桥…） | ✅ | ❌ | ❌ | 未核实 | ❌ |
| 微信 / 支付宝账单 + 生活分类 | ✅ | ❌ | ❌ | 未核实 | ✅ |
| 投资与记账共用一份账本 | ✅ | ❌ | ❌ | 未核实 | 部分 |
| 历史净值回补（流水 × 历史行情） | ✅ | ✅（需自部署） | ✅（桌面） | 未核实 | ❌ |
| AI / MCP 接入数据 | ✅ | ✅（实验性 MCP，需 `ENABLE_FEATURE_MCP`） | 未核实 | ✅（`/mcp` + 审计日志） | 未核实 |
| 数据留在本机 | ✅ | 自部署可实现 | ✅ | 未核实 | 部分 |

> 「未核实」表示本表未取得该项目的来源确认，不做判断。已核实的 AI 能力：
> Ghostfolio 的实验性 MCP（`ENABLE_FEATURE_MCP`）、Wealthfolio 的 `/mcp` 与审计日志。

**没有全能选手。** 竞品要么懂投资不懂生活，要么懂记账不懂券商；
dsh-wealth 的选择是：把它们放进同一份本机账本，再让 AI 直接操作它。

## 安装细节

发布版可在 DSH 插件页按 npm 包名 `dsh-wealth` 安装。两个已知提示都属正常：

- **`ERR_PNPM_IGNORED_BUILDS`（protobufjs）**：富途 OpenD 传输依赖 `protobufjs@7.6.6`，
  其 `postinstall` 只打印提示、不编译；按插件页提示允许该构建脚本即可。
- **首次安装较慢**：长桥官方 `longport` 带各平台原生二进制，冷启动可能 3–5 分钟、解包约 64 MB。

源码部署：

```bash
npm install
npm test          # Node 内置 test runner，无需额外框架
```

本机 desktop profile 若使用源码目录 link / junction，改动后需**完全退出并重启 DSH**；
只刷新页面不会重载后端 ESM 模块。

## 已知边界（诚实版）

- 同花顺资金流水接口不含**银行侧**银证转账，插件会用资产变动接口回扫并推估下限；
  更早的记录可用券商导出文件补录。
- 且慢只提供快照与收益分析，没有逐笔交易流水；历史请用账单文件补录。
- 收益指标依赖完整出入金记录；覆盖不全时会明确标注置信度，而不是硬算一个数。
- 期权、期货等衍生品持仓会跳过并在同步警告中逐条列出。
- 英文界面覆盖核心流程，动态长句仍有中文。

更细的口径与协议说明在 [DATA-MODEL.md](DATA-MODEL.md)、[SYNC-DESIGN.md](SYNC-DESIGN.md)、
[HISTORY-DESIGN.md](HISTORY-DESIGN.md) 和 [CONNECTOR-REFACTOR.md](CONNECTOR-REFACTOR.md)。

## 品牌与素材

标志、配色与截图规范见 [brand/BRAND.md](brand/BRAND.md)。
宣传截图由 `node scripts/demo-fixture.mjs` 重新生成。

## License

MIT。第三方声明随包保留：BoardUI（界面变量）见 [BOARDUI-NOTICE.txt](BOARDUI-NOTICE.txt)，
同花顺协议参考见 [THS-NOTICE.txt](THS-NOTICE.txt)。

<p align="center"><sub>dsh-wealth · 让每一笔钱都有出处</sub></p>
