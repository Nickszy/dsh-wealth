# TODOS

按组件分组；每条带 **Priority:** P0（现在就修）→ P4（有空再说）；做完的挪到底部 `## Completed` 并标注版本与日期。

## 同步可靠性

- [ ] 空结果（`没有返回任何持仓或现金`）目前按普通失败退避重试。若账户确实长期无资产，
      每天重试都是无意义的上游调用；可在连续 N 次空结果后转为「低优先级」调度并提示用户改选账户。 **Priority:** P3
- [ ] `needsReauth` 只在「手动同步成功」或「重新授权」时清除。没有真正的凭据续期成功路径时
      （有些授权服务器不给 refresh token），用户只能重新走一遍浏览器授权；可在来源卡片上
      直接给出「重新授权」按钮，减少一次跳转。 **Priority:** P3

## 组合诊断

- [ ] 账户在快照区间内首次出现/消失，已按资本进出剔除（不再算作收益）。但**同一账户内部**的
      大额转入（券商账单里的银证转账）仍需历史流水才能识别；THS 接口不含银行侧记录，
      只能靠券商导出文件补。可考虑在 `analyze()` 里对「来源总资产跳变但无对应流水」的
      区间给出显式提示。 **Priority:** P2
- [ ] 395 条流水没有金额（buy/sell/other），TWR/XIRR 目前只能给下限估算。
      可从成交记录反推金额，或提示用户用券商账单补。 **Priority:** P2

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
