# 对外 MCP 设计：Agent 专用接入密钥（事项 58）

目标：让「把数据给出去」成为一等能力，同时守住安全边界——别的 Agent / 别的机器要接，
不再需要手工拷贝主令牌（`service.token`），也不会一给就是整本账本 + 全部权限。

## 1. Key 模型与存储（`mcp-keys.mjs`）

owner 为「某个 Agent / 某个用途」签发一把独立接入 key，字段：

| 字段 | 含义 |
|---|---|
| `id` | `mk_` + 随机，撤销/审计引用它 |
| `name` | 用途（给哪个 Agent），签发必填 |
| `keyHash` | sha256(key) 的 hex；**key 本体只在签发响应里出现一次**（`dwhk_` + 48 hex） |
| `keyPrefix` | `dwhk_xxxx…`，列表脱敏展示用 |
| `scopes` | 允许的只读工具子集；`null` = 全部四个（默认）。`tools/list` 只透出子集，`tools/call` 拒绝范围外工具 |
| `accountFilter` | 限定只暴露哪些账户 id；`null` = 全部。服务端强制，见 §3 |
| `createdAt` / `expiresAt` | `expiresAt` 可空；过期自动失效（`isKeyActive`） |
| `revokedAt` | 撤销时间；撤销立即失效（幂等，可按 id 或唯一 name） |
| `lastUsedAt` | **旁车存储**（`mcp-keys-usage.json`，0600），list 时合并——避免与撤销路径竞争「复活」旧记录 |

存储：`<数据目录>/mcp-keys.json`（0600，原子写 tmp+rename + 独立文件锁 `mcp-keys.write.lock`，
与 `grants.json` 同一套纪律，不与账本写锁竞争）。文件里只有 `keyHash`，泄露密钥表也拿不到
可用的 key；key 明文不进日志、审计、stdout（除签发那一次）。

## 2. `/mcp` 鉴权分支（`service.mjs` 请求处理，`/mcp` 块）

`/mcp` 在通用 401 关卡**之前**处理，三分支：

1. `Bearer = service.token` → owner 全量路径，`auth = null`，与改动前逐字节一致（回归测试覆盖）；
2. `Bearer` 匹配某条**未撤销未过期**的 key（sha256 + 常量时间比较）→ 受限路径：handler 收到
   `auth = { keyId, keyName, scopes, accountIds, loopback, ip, audit }`；顺带 best-effort 更新
   `lastUsedAt` 旁车；
3. 否则回落会话/令牌身份（owner 会话照旧可用）；无凭据或无效凭据 401。

**key 只在 `/mcp` 有效**：其余路由的身份解析只认令牌/会话，拿 key 打 `/portfolio/api/*`、
`/api/*`（含密钥管理面自己）一律 401。

## 3. accountFilter 强制点（`mcp-ledger.mjs`）

- `resolveMcpAccounts(args, auth)`：请求的 `accounts` 与 key 的 `accountFilter` 取交集；
  未指定时给整个过滤范围；受限 key 即使交集为空也**不回落全量**（空视图）。
- `scopedDb(db, scope)`：受限时用 `scopeLedger` 收窄；空范围显式构造空账本
  （`scopeLedger` 对空集合会原样返回整本，不能直接用）。
- 四个工具全部过这一层：`state`（含 `full:true` 也只在过滤后的账本里展开）、
  `summary`、`analysis`、`digest`。agent 点名要范围外账户拿到的只是交集，绝不含其它账户。
- `toolsForScopes(scopes)`：`tools/list` 按 scopes 透出；`tools/call` 对范围外工具返回
  `isError` 结果（不执行）。
- 审计：每次 key 的 `tools/call`（成功或失败）写一行到 `<数据目录>/mcp-audit.jsonl`
  （0600，append-only）：`{ at, keyId, keyName, tool, accounts(null=全部), loopback, ip, via:'mcp' }`。
  owner 界面「对外 MCP」区块与 `GET /api/mcp-audit` 可查；CLI/HTTP 均不回显 key。

## 4. 监听与可达性

- 默认仍只绑 `127.0.0.1`，行为不变。
- `node cli.mjs serve --host=0.0.0.0`（或 `DSH_WEALTH_HOST`）显式对局域网开放：
  - 放行非回环来源（回环绑定时保留原 403 防线）；
  - 鉴权规则一条不变：每条数据路由仍要求令牌/会话，`/mcp` 要求 token 或 key；
  - 状态页（`/`）在局域网模式**不含任何账本轮廓**（账户/持仓/来源计数与名称全部不显示），
    并明示「已对局域网开放」+ 不要暴露公网提示（`renderStatusPage` 纯函数，单测覆盖）；
  - `/api/health` 本就只有存活信息，不变。
- README 明确：本机 Agent 怎么接 / 局域网 Agent 怎么接 / **不要直接暴露公网**（本服务没有为
  公网设计防爆破与限流；远程请走 SSH 隧道或反代 + TLS）。

## 5. 注册方式一键化

- stdio Agent：`node <安装目录>/cli.mjs mcp-stdio --key=<agent key>`（缺省仍读 `service.token`）。
- HTTP Agent：`http://<host>:5962/mcp` + `Authorization: Bearer <agent key>`。
- 界面「设置 → 对外 MCP（把数据给 Agent）」：签发（用途 / 限定账户 / 有效期）→ key 显示一次
  → 「复制注册 JSON」（Claude Desktop / Cursor 等 `mcpServers` 格式，stdio 与 HTTP 两种）→
  列表 / 撤销 / 审计。
- CLI `mcp-keys list | issue --name=... [--accounts=] [--scopes=] [--expires=] [--note=] | revoke <id|name>`；
  `issue` 输出里直接带两份注册 JSON。

注册 JSON 样例（key 打码）：

```json
{ "mcpServers": { "dsh-wealth": { "command": "node", "args": ["<安装目录>/cli.mjs", "mcp-stdio", "--key=dwhk_****"] } } }
{ "mcpServers": { "dsh-wealth": { "url": "http://127.0.0.1:5962/mcp", "headers": { "authorization": "Bearer dwhk_****" } } } }
```

## 6. 管理面（owner 专用）

- `GET /api/mcp-keys` → 脱敏列表（无 keyHash，带 active / lastUsedAt）+ 工具白名单；
- `POST /api/mcp-keys` → 签发（响应含一次性的 key + 两份注册 JSON）；
- `POST /api/mcp-keys/:id/revoke` → 撤销（幂等）；
- `GET /api/mcp-audit?limit&offset&keyId` → 调用审计。
  三者都要求默认账户（令牌或 owner 会话）；成员会话 403。

## 7. 测试（`mcp-keys.test.mjs`，17 条；全部临时目录，不连券商）

签发/撤销/过期（含文件无 key 明文、list 脱敏、校验拒绝）；key 只能访问 `/mcp` 且仅四工具
（数据/管理/审计/用户 API 一律 401）；accountFilter 服务端强制（限 A 不含 B、`full:true`、
点名要 B 得空视图、summary/analysis/digest 同界）；scopes 限制；service.token 行为不变；
stdio 桥 `--key`（受限 + 错 key 报鉴权）；绑 0.0.0.0 仍要求鉴权且状态页不含账本；
`DSH_WEALTH_HOST` 等效 `--host`；审计不含 key 本体/令牌；`renderStatusPage` 两种模式。
全量 `node --test`：802 条（基线 785 + 新 17），除既有 18 条基线失败（未改动 main 可复现，
逐名一致）外 0 新增失败。
