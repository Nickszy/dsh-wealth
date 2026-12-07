# 多用户设计（事项 45）— 本地登录 + 按人隔离 + 每账户合并开关

> 本文说明 dsh-wealth 从「单租户单令牌」演进到「本机多用户、各自独立账本」的设计。
> 授权（A 授权 B 看数据、区间/有效期/只读可写/审计）是**下一个事项 46**，这里只做
> 数据模型预留，不实现跨用户读取与授权流程。任何跨用户读取都标注「留给 46」。

## 1. 目标与不变式

负责人 2026-12-07 定的模型：

- **两人各自独立账本**，靠授权互看，而不是共享一本家庭账。每个用户的数据（账本、
  来源配置、券商同步凭据）互不可见。
- **单人用时零额外负担**：只有一个用户时不出现任何登录/管理摩擦，界面与 CLI 和今天一致。
- 授权能力（事项 46）后续叠加，**数据模型先给它留好位置**。

由此得到几条不变式：

1. 单租户逻辑本体尽量不动：`store.mjs` 的账本结构、`sync.mjs` 的同步流程、
   `core-routes.mjs` 的路由表都保持原样，只加「目录参数」和「账户两个字段」。
2. 默认用户（历史数据所有者）的数据目录**就是根目录**，所以旧数据无需搬移即可用。
3. 令牌/口令绝不落日志、绝不进 URL、绝不进浏览器存储；口令只存 scrypt 加盐哈希。
4. 本服务仍只监听回环地址（127.0.0.1），不对外暴露。

## 2. 用户模型

- 一个**用户** = 一个本地账号，拥有独立的账本目录。
- 账户文件：`<root>/users.json`（0600）。内容形如：

```json
{
  "version": 1,
  "users": [
    { "id": "owner", "username": "owner", "displayName": "本机账户", "isDefault": true,
      "password": null, "createdAt": "2026-12-07T..." },
    { "id": "usr_a1b2c3d4e5f6", "username": "alice", "displayName": "Alice", "isDefault": false,
      "password": { "algo": "scrypt", "salt": "<hex>", "hash": "<hex>" }, "createdAt": "..." }
  ]
}
```

- `id`：用户唯一标识。默认用户固定为 `owner`（保留 id，因为它的目录就是根目录）。
  其余用户为 `usr_<12 hex>`。
- `username`：登录名，大小写不敏感唯一，`[a-zA-Z0-9_.-]{1,32}`。
- `password`：`scrypt(password, salt, 64)` 的加盐哈希；默认用户可为 `null`（它靠令牌进入，
  见 §5）。**绝不存明文**。
- 保留用户名：`owner` 之外的普通用户 id 不以 `owner` 命名，避免与默认用户目录冲突。

边界：只在本机（回环）可用；不做邮箱/找回口令/多设备同步——这是本地账本，不是云服务。

## 3. 身份 → 数据目录映射

映射函数集中在 `tenancy.mjs`：

```
userDataDir(root, userId) =
  userId == 'owner' ?  root
                    :  join(root, 'users', userId)
```

即：

| 用户 | 账本 | 来源配置 | 同步凭据 | 缓存 |
|------|------|----------|----------|------|
| 默认用户 `owner` | `<root>/ledger.json` | `<root>/sources.json` | `<root>/credentials.enc.json` + `credentials.key` | `<root>/cache/` |
| 其他用户 `usr_x` | `<root>/users/usr_x/ledger.json` | `.../sources.json` | `.../credentials.enc.json` + `credentials.key` | `.../cache/` |

`<root>` 仍是 `DSH_PORTFOLIO_DIR` 或默认 `~/.dsh/data/dsh-portfolio`。

**为什么默认用户占根目录**：这样单用户/存量部署的文件布局逐字节不变——CLI、插件、
服务、状态页都无需知道「多用户」的存在；迁移也不需要搬任何文件（见 §6）。

**为什么每个用户一个目录、而不是一本账加 ownerId 字段**：两人的账本、来源、凭据
都要求互不可见。分目录是最简单、最不可能泄漏的隔离方式——同步凭据（MCP token /
cookie / 会话）本身是整文件加密的保险箱（`credentials.mjs` 的 AES-GCM），按用户
分目录就等于给每个用户一个独立保险箱，A 的进程无从读到 B 的 key（key 文件也在 B
自己的目录里）。若把所有人塞进同一本账/同一个保险箱，任何一处过滤遗漏都会串号。

## 4. 服务如何按身份路由（`service.mjs`）

服务是单进程、单写者（终身持有账本写锁），但**为每个用户各建一个 `router` 实例**，
`router` 绑定到该用户的数据目录：

- `createPortfolioRouter({ config: { dataDir } })`：内部 `load = () => loadDir(dataDir)`、
  `save = (db) => saveDir(db, dataDir)`、`createCredentialStore(dataDir)`、
  `sourceStore(dataDir)`、`cache = <dataDir>/cache`。**这就是把单租户 router 参数化**，
  路由表、同步流程一个不改。
- 服务维护 `routers: userId -> { router, autoSync }`，**首次被访问时惰性构建**并启动
  该用户的定时同步；关闭时统一 `dispose` 并停掉所有定时器。
- 默认用户在启动时**预建**（`ownerRouter`），保证「服务一起来就有账本、定时同步照跑」，
  与今天一致；状态页与只读 MCP 也绑定默认用户账本（MCP 仅默认用户可用）。

**身份解析**（每个 `/portfolio/*`、`/mcp`、`/api/users*` 请求）：

1. 携带正确 `Authorization: Bearer <service.token>` → 默认用户 `owner`（令牌即主人）。
2. 否则读会话 Cookie → 该 Cookie 对应的 `userId`。
3. 都没有 → 401。

于是「按会话选目录」落到 `routerFor(userId)`，不同用户的 `/portfolio/api/state`
读到的就是各自 `ledger.json`，`sources`/凭据也是各自目录里的文件——**互不可见**。

## 5. 会话与令牌方案

沿用 `web-app.mjs` 已有的「一次性换取 httpOnly 会话 Cookie」机制，扩展为「会话属于
某个用户」：

- **两条登录路径**（都 `POST /app/session`，都下发 httpOnly Cookie）：
  1. **服务令牌**（默认用户）：粘贴 `service.token` → 换得 `owner` 的会话。单人场景
     仍是一个文件、一次粘贴，零额外负担（也可用 Bearer 直接调 API，CLI 不变）。
  2. **用户名 + 口令**（其他用户）：`{ username, password }` 校验通过 → 换得该用户会话。
- 会话存储 `createUserSessionStore()`：内存 `sessionId -> { userId, expiresAt }`，
  TTL 7 天，Cookie 名 `wealth_session`，`HttpOnly; SameSite=Strict; Path=/`
  （loopback 为 http，故不加 `Secure`，与既有一致）。服务重启会话清空，需重新登录。
- 口令校验用常量时间比较（`timingSafeEqual`）；`verify()` 对「无此用户」与「口令错」
  返回同一结果，避免枚举用户名。
- **令牌只用于默认用户**：`service.token` 仍是主人的钥匙；非默认用户永远拿不到令牌
  路径，只能用户名+口令。
- 建号/改口令是**本机主人操作**：`/api/users`（GET 列表、POST 建号）、
  `/api/users/<id>/password`（改口令），**仅默认用户（令牌身份）可调用**，其余 403。
  这样「第二个用户」由主人在本机创建，符合「两人各自独立账本」的起步方式。
  两个可用入口：
  - **CLI**：`node cli.mjs users list` / `users add <name> --password=...` /
    `users passwd <name> --password=...`（不给 `--password` 时读 `DSH_NEW_USER_PASSWORD`
    或生成一次性口令并只打印一次），复用 `users.mjs` 直接写 `users.json`。
  - **界面**：「设置」页的「成员」块（仅默认账户可见）：列成员、建成员、改口令，
    走 `/api/users`。
- 令牌、口令只在 POST 体内出现一次，不进 URL、不进日志、不进 `localStorage`。

## 6. 迁移方案（单人兼容）

**做法：惰性、零搬移。** 首次 `startService` 时若 `<root>/users.json` 不存在或没有
任何用户，就写入一个默认用户 `owner`（`isDefault: true`，`password: null`）。
由于默认用户的数据目录**就是根目录**，现有的 `ledger.json / sources.json /
credentials.*` 天然就是它的数据——**一行都不用搬**。

- 单用户：升级后打开 `/app` → 用原有 `service.token` 登录（和今天完全一样）；
  或直接用 Bearer 调 API。界面/CLI 行为不变。
- 老用户想加第二个本地用户：`POST /api/users {username,password}`（令牌身份），
  之后第二个用户用用户名+口令登录，得到独立的空账本目录。

迁移是幂等的：`ensureDefaultOwner()` 检测到 `owner` 已存在就跳过。除第一次写一份
`users.json` 外，不触碰任何既有文件。**测试与真实 `~/.dsh` 隔离**：全部用临时目录
（`DSH_PORTFOLIO_DIR` 指到 `mkdtemp`）。

## 7. 每账户合并开关（`includeInAggregate`）

- 账户上新增布尔字段 `includeInAggregate`（缺省 `true`）。
  - 自己的账户：默认并入（`true`）。
  - 别人授权来的账户：默认**不**并入（`false`）——授权是事项 46，这里先把字段和
    默认值做出来；46 在创建授权账户副本时显式置 `false`。
- `summarize()`：`includeInAggregate === false` 的账户**仍出现在 `summary.accounts`**
  （界面能显示它、能单独进详情），但它的持仓不计入总市值/成本/盈亏、不计入分类/
  币种/行业/风格合计，也不产生估值警告。`analyze()` 基于 `summarize()`，自动跟随。
- 账户表单/编辑界面加「是否并入合并计算」勾选，`account.upsert` 透传该字段。
- 这是「外科手术」：只加字段、只在一个过滤点生效，不改账本结构。

## 8. 给事项 46（授权）留位

授权**不实现**，但数据模型留好位置。**授权表结构草案**（46 落地时新增
`<root>/authorizations.json`，按「授权人 → 被授权人」描述可读区间）：

```json
{
  "version": 1,
  "grants": [
    {
      "id": "grant_...",
      "grantorUserId": "owner",          // 数据所有者（被看的一方）
      "granteeUserId": "usr_...",         // 被授权看的人
      "accountIds": ["ACC_..."],          // 授权可见的账户范围（空数组=该 grantor 全部）
      "from": "2026-01-01",               // 数据区间起（含）
      "to": null,                          // 数据区间止（null=不限）
      "readOnly": true,                    // 只读 / 可写
      "expiresAt": "2027-01-01T00:00:00Z", // 授权有效期（null=长期）
      "revokedAt": null,
      "createdAt": "...", "updatedAt": "..."
    }
  ],
  "audit": [
    // 审计流：谁在何时以哪条 grant 读了谁的哪些数据（46 写入）
    { "at": "...", "grantId": "grant_...", "granteeUserId": "usr_...", "action": "read", "accountIds": ["ACC_..."], "range": { "from": "2026-01-01", "to": "2026-06-30" } }
  ]
}
```

与现有模型的衔接点：

- **账户 ownerId**：账户记录的归属天然由「所在目录」确定（默认用户根目录、其他用户
  `users/<id>/`），无需在 `ledger.json` 里冗余 ownerId。46 若要在一本账里混放可加
  `ownerId` 字段，但本方案先不引入以免半成品。
- **`includeInAggregate`**：46 把「别人授权的账户」以 `includeInAggregate:false` 并入
  grantee 的视图（默认不计入 grantee 的合并总额），用户可手动打开并入——正是本事项
  留下的开关的用途。
- **跨用户读取点**（留给 46）：`service.mjs` 的 `identityOf()` 现在只返回单一 userId；
  46 在这里扩展为「本人 + 被授权的 grantor 账本（按 accountIds/区间/只读裁剪后合并）」，
  并在每次跨用户读时写 `audit`。`scopeLedger()`（`analytics.mjs`）已支持按账户子集裁剪，
  可直接复用来实现「授权区间/账户范围的只读视图」。
- 本事项中，**任何跨用户读取都不存在**；上面这些点全部标注「留给 46」。

## 9. 改动清单（本事项）

- 新增 `tenancy.mjs`（身份→目录映射）、`users.mjs`（账号/session）、
  `docs/MULTI-USER-DESIGN.md`（本文）。
- `store.mjs`：`load(dir)` / `save(db, dir)` 支持按目录（默认仍是 `DATA_DIR`）；
  `account.upsert` 支持 `includeInAggregate`；`summarize` 按开关过滤。
- `core-routes.mjs`：router 参数化到 `config.dataDir`（账本/来源/凭据/缓存都随目录）。
- `service.mjs`：按身份解析 → 选该用户 router；`/api/users` 建号/改口令（仅主人）；
  `/app/session` 双登录路径。
- `web-app.mjs`：登录页支持用户名+口令或令牌；会话绑定用户。
- `client.js`：账户表单加「并入合并计算」开关。
- `package.json`：导出新模块。

## 10. 与 46 衔接点小结

| 46 需要的东西 | 本事项已备 |
|----------------|------------|
| 谁是谁（用户标识） | `users.json` + `userId` |
| 数据归属 | 目录布局：默认用户根目录、其他人 `users/<id>/` |
| 「别人授权来的账户默认不并入」 | `includeInAggregate` 字段 + 默认值 |
| 按账户/区间裁剪只读视图 | `scopeLedger()` 现成可用 |
| 跨用户读入口 + 审计 | `identityOf()` 为扩展点；`authorizations.json` 草案含 `audit` |
| 授权范围/有效期/只读 | grant 表结构草案（§8） |
