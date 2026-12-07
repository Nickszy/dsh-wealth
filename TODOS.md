# TODOS

按组件分组；每条带 **Priority:** P0（现在就修）→ P4（有空再说）；做完的挪到底部 `## Completed` 并标注版本与日期。

## 同步可靠性

- [ ] 空结果（`没有返回任何持仓或现金`）目前按普通失败退避重试。若账户确实长期无资产，
      每天重试都是无意义的上游调用；可在连续 N 次空结果后转为「低优先级」调度并提示用户改选账户。 **Priority:** P3
- [ ] `needsReauth` 只在「手动同步成功」或「重新授权」时清除。没有真正的凭据续期成功路径时
      （有些授权服务器不给 refresh token），用户只能重新走一遍浏览器授权；可在来源卡片上
      直接给出「重新授权」按钮，减少一次跳转。 **Priority:** P3

## 组合诊断

- [ ] 395 条流水没有金额（buy/sell/other），TWR/XIRR 目前只能给下限估算。
      可从成交记录反推金额，或提示用户用券商账单补。 **Priority:** P2
- [ ] 对账报告目前只比对「现金行 vs 流水累计 vs 账单余额」与「来源官方总额 vs 持仓求和」；
      后续可细化到按标的、按区间，并把差异归因到具体缺失的转账日。 **Priority:** P3

## 复星 onboard（扫码开通）

- [ ] 开通会话已按 sessionId 隔离（见 Completed）。剩下的体验问题：旧标签页轮询会
      一直拿到「当前会话」的状态，而不是明确告诉它自己已被取代；可在 status 响应里带
      `superseded: true` 让旧页面停止轮询并提示。 **Priority:** P3

## 宿主路由健壮性

- [ ] `api/sources/qieman/mcp/start` 等登录路由已改为 `readJsonBody()`（坏 JSON/读失败
      一律 400）。其余仍用 `JSON.parse(await readBody(req))` 的路由（如
      `api/sources/auth/create`、`api/op`、`api/bills/*`）依赖最外层 catch 转 400，
      行为正确但错误码不统一，可逐步统一到 `readJsonBody()`。 **Priority:** P4

## Completed

- [x] **可撤销的细粒度授权 + 审计（事项 46）**：新增 `grants.mjs`（`grants.json`，独立文件锁）
  与 `audit.mjs`（`audit.jsonl`，append-only）。A 把名下账户授权给 B（数据区间/有效期/只读可写，
  默认只读）；B 的 state/summary/analysis 附 `shared`/`sharedSummary`（按时间窗裁剪 flow，
  当前持仓快照标注 asOf，默认不并入合并视图，可用 `/portfolio/api/shared/merge` 切换）；撤销后
  立即失效。跨用户写需 `readOnly=false` 且 `confirm:true`，只读授权写端点 403，凭据相关端点对
  shared 账户 403。跨用户读写记审计，`GET /api/audit` 分页查询。MCP 仍四个只读工具。CLI 加
  `grants`/`audit`。测试见 `grants.test.mjs`（13 项）。
- [x] **来源过期提醒**：新增 `freshness.mjs` 统一「数据新鲜度」口径，按来源类型给合理间隔、
      周末等休市日不计，超过即提示「某账户 N 天没更新，原因是 X，下一步是 Y」；原因具体到
      授权失效/空结果/同步失败/从未同步/宿主未运行/已停用。进每日摘要与来源卡片。
      *0.9.13*
- [x] **对账报告**：新增只读 `reconcile.mjs`，逐账户把来源官方总额/账单期末余额、持仓求和、
      流水累计摆在一起，列出对不上的区间与可能原因（缺银证转账、缺金额、未归档区间、汇率缺失），
      进 `analyze()` quality、每日摘要和账本 AI 上下文。不猜数、不改账。 *0.9.13*
- [x] **券商对账单导入**：富途年度账单 xlsx / 月結單 PDF、长桥对账单 JSON/CSV/XLSX 解析器，
      沿用预览→确认→归档与去重；账单期初/期末余额与持仓存为批次元数据供对账。 *0.9.13*
- [x] **组合诊断·来源总资产跳变**：已在 `analyze()` quality 的 reconciliation 段对「官方总额与
      持仓/流水对不上」的账户给出显式提示，并列出可能原因（含缺银证转账）。 *0.9.13*
- [x] **复星并发开通会话槽**：`fosunOnboard` 仍是单槽，但每轮 `start` 换发 `sessionId`；
      轮询/完成/取消都带 sessionId，旧会话拿到 409 `session-superseded` 而不是静默改写
      新一轮。握手/校验的 await 期间会话被顶掉时不会把凭据写入别人的槽。
      路由级测试见 `fosun-onboard.test.mjs`（假网关跑完绑定 → APIKeyCheck → 握手 → 入库）。 *0.9.12, 2026-12-07*
- [x] **onboard 轮询完成路径测试**：`fosun-onboard.test.mjs` 用一套完整的假网关覆盖
      绑定、未激活、握手被拒、手动粘贴、会话被顶掉五种路径。 *0.9.12, 2026-12-07*
- [x] **登录路由对坏请求体的处理**：新增 `readJsonBody()`，坏 JSON 与非对象体回 400
      `bad-json`；修复了 `readBody().catch(() => '{}')` 把**读失败**静默当空体、
      照样启动真实 OAuth 流程的问题，以及客户端中途断开时路由永不 settle 的挂起。
      测试见 `login-routes.test.mjs`。 *0.9.12, 2026-12-07*
- [x] **认证失败误判**：`AUTH_ERROR` 的 `/授权/` 宽匹配把「请确认授权账户内有资产」
      当成凭据失效，写入 `needsReauth` 后 tick 永久跳过该来源（老虎 2026-11-17 停摆）。
      改为 `auth-errors.mjs` 的 `isAuthFailure()`：只认凭据失效措辞。 *0.9.12, 2026-12-07*
- [x] **续期字段写回**：`tokenFields` 现在会在授权服务器返回轮换后的 `clientId` 时持久化新值，
      没返回则沿用旧值（保险库写入本就是合并语义，旧客户的 `clientId` 不会被抹掉；此前只是
      忽略了轮换值）。测试见 `refresh-fields.test.mjs`，含真实 store 合并语义的验证。 *0.9.12, 2026-12-07*
- [x] **TWR 把账户开通算成收益**：真实账本 29 天算出 +149%。账户在快照区间内首次出现/
      消失的资产现按资本进出剔除，同一账本重算得 -10.24%（同区间实际市值变动 -9.43%）。
      旧快照缺账户明细时退回整段比值并在 `complete/reason` 标口径。 *0.9.12, 2026-12-07*
