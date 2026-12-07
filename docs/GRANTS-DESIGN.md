# 授权（事项 46）— 可撤销的细粒度授权 + 审计

> 本文是事项 45（多用户）之上的第三层：A 把名下某个账户授权给 B（可限定数据区间、
> 有效期、只读/可写），B 只在授权范围内看到/写入该账户，撤销后立即失效，每次跨用户
> 访问记审计，凭据不转移。**外科手术式增量**——不改账本结构、不重写同步与多用户层。

## 1. 授权模型（负责人 2026-12-07）

- A（`ownerId`，数据所有者）把**名下某个账户**（`accountId`）授权给 B（`granteeId`），可限定：
  1. 数据区间 `from`/`to`（历史 flow/history 的时间窗，空 = 不限）；
  2. 有效期 `expiresAt`（到期自动失效，空 = 长期）；
  3. 只读 / 可写（`readOnly`，**默认只读**）。
- B 只能看到「被授权且未过期且未撤销」的账户，且只能在该时间窗/权限内；撤销后**下一次
  请求就看不到、也写不了**。
- 一个账户可被多次/多人授权，**取并集**；重复授权以最新一条为准，用 `id` 区分。
- 凭据隔离：授权只转移「读/写被授权账户数据」的权利，**绝不转移 A 的 sources/credentials**。

## 2. 授权存储（`grants.mjs`）

- 文件：`<root>/grants.json`（0600，服务/进程所有）。结构：

```json
{ "version": 1, "grants": [
  { "id": "grant_xxxxxxxxxxxx", "ownerId": "owner", "granteeId": "usr_...",
    "accountId": "ACC_...", "from": "2026-01-01", "to": null,
    "readOnly": true, "includeInAggregate": null,
    "createdAt": "...", "expiresAt": null, "revokedAt": null, "note": "" }
] }
```

- `isActive(grant, now) = 未撤销 && (expiresAt 空 或 now < expiresAt)`。
- 写纪律：**独立文件锁** `grants.write.lock`（不与账本 `ledger.write.lock` 竞争），且进程内
  另有一把 promise 串行化，避免同进程异步写抢锁。读-改-写在同一把锁内，写完 `rename` 原子替换。
- API：`createGrant / revokeGrant / setGrantInclude / listGrantsForOwner / listGrantsForGrantee /
  activeGrantsForGrantee / isActive / getGrant`。

## 3. 授权管理端点（owner 侧；`service.mjs`）

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/grants` | 建授权。校验：`accountId` 属于本人名下（否则 400）、grantee 存在（404）、`from<=to`（400）、不能授给自己（400）。 |
| POST | `/api/grants/:id/revoke` | 撤授权，**幂等**；仅有 owner 能撤自己授出的（否则 403）。 |
| GET | `/api/grants` | 我授出的（带 `active` 标记）。 |
| GET | `/api/grants/incoming` | 授给我的（带 `active` 标记）。 |

此外 `GET /api/me` 返回当前身份（前端据此显示区块）。

## 4. 跨用户读视图（B 侧；`core-routes.mjs`）

`api/state` / `api/summary` / `api/analysis` 在多用户服务下（router 配了 `grantsDir` +
`userDataDirOf`）除 B 自己的数据外，附 `shared`（与 `sharedSummary`）：

- 对每条 active 且 grantee=B 的授权，`loadDir(ownerDataDir)` **只 load 账本**（绝不碰 sources/
  凭据），取出该 `accountId` 的账户及其 holdings/flows。
- 按授权时间窗 `[from,to]` 过滤 flow/history（`date` 落在窗内才给）；当前持仓快照照给，并
  标注 `asOf`（owner 账本 `updatedAt`）与 `readOnly`/窗口。
- 每个 shared 项标注 `{ grantId, ownerId, accountId, readOnly, from, to, expiresAt,
  includeInAggregate, asOf, account, holdings, instruments, flows, history, trades }`。
- **绝不把 owner 的 credentials/sources 带进 shared**。`sharedSummary` 另给每账户的估值
  `valueBase` 与 `includeInAggregate`（默认 false，即不并入 B 的合并总额）。
- 合并视图：B 用 `POST /portfolio/api/shared/merge { grantId, includeInAggregate }` 切换某授权
  账户是否并入自己的合并视图（沿用 #7 语义，默认不并入）。

## 5. 跨用户写（可写授权；`core-routes.mjs`）

- 仅当授权 `readOnly=false` 且未过期时允许；且必须**显式确认** `confirm:true`（否则 400
  `confirm-required`）。只读授权对 shared 账户的任何写端点返回 **403**。
- 入口：`api/op`（holding/trade/historyEvent/account.upsert 等单账户写，自动识别「请求带了别人
  的 accountId 且我有可写授权」）、`api/bills/import`（入账到 shared 账户）。写操作记
  `action:'write'` 审计。
- 写入落到**owner 的数据目录**（`saveDir(stripOwnerId(db), ownerDataDir)`），不写 B 的账本。
- 需要 owner 凭据的端点（`api/accounts/sync`、`api/transfers/scan`）对 shared 账户 **403**：
  凭据不转移，B 无权触发同步。
- **MCP 不新增任何写工具**：`mcp-ledger.mjs` 仍是四个只读工具（state/summary/analysis/digest）。

## 6. 审计（`audit.mjs`）

- 文件：`<root>/audit.jsonl`（0600，服务所有），**append-only**。
- 每次跨用户访问追加一行：
  `{ at, actorId, ownerId, accountId, action:'read'|'write', via:'http'|'mcp'|'cli', grantId, ip? }`。
  跨用户读在每次返回 shared 数据时**逐条记**（同一请求多账户各一条）。
- 只保留白名单字段——令牌/口令/凭据绝不进审计行。
- 写是同步 append，但调用点放在响应发出之后（主流程不等它，开销可控）。
- 查询：`GET /api/audit?limit&offset&accountId`（owner 查自己账户被谁访问，分页，最新在前）。

## 7. 前端 / CLI

- `client.js` 设置页新增 `SharingSection`：
  - B：看到「共享给我的账户」（只读/可写徽标、时间窗、有效期、是否并入合并视图开关）。
  - A：「共享（把我名下账户授权给别人）」——选账户、用户名、时间窗、有效期、只读/可写、
    撤销；「谁看过我的账户（审计）」列表。
  - **单人 / 无授权时整块不着渲染**（`return null`），对现有体验零影响。
- CLI：`grants list/add/revoke` 与 `audit` 子命令（`--as=<user>` 指定操作者，默认 owner；直接写
  `grants.json`，服务在跑也安全）。

## 8. 不变式

1. 单租户 / 插件 / CLI / 测试不传 `grantsDir` → 无 shared、不审计，行为与今天逐字节一致。
2. 跨用户读只 load owner **账本**，从不打开 owner 的 sources/credentials。
3. 单写者纪律：账本走 `ledger.write.lock`，授权表走 `grants.write.lock`，互不阻塞；审计 append-only。
4. 令牌 / 口令 / 凭据不进日志、不进审计行、不进任何响应体。
