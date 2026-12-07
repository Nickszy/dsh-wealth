// 认证失败判定的回归测试：真正的失效必须命中，空结果/限流/网络错误必须不命中。
//
// 事故背景（2026-11-17）：老虎同步返回「老虎 MCP 没有返回任何持仓或现金；
// 请确认授权账户内有资产」，旧判定用 /授权/ 匹配整条消息，把「请确认授权」
// 当成凭据失效，写入 needsReauth=true；tick 随后永久跳过该来源，同步静默停摆。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAuthFailure } from './auth-errors.mjs'

// 这些消息来自各 adapter 的真实文案（改动前逐一 grep 确认过）。
const MUST_BE_AUTH = [
  '富途 MCP 授权已失效或未授权，请重新进行浏览器授权',
  '富途 MCP 拒绝访问：权限范围不足（需 trade:read 与 quote:read），请在富途开放平台重新授权',
  '富途 MCP 授权已失效，请重新授权：unauthorized',
  '长桥 MCP 授权已失效或未授权，请重新生成授权码兑换 Token',
  '长桥 MCP 授权已失效，请重新生成授权码并兑换 Token：token expired',
  '老虎 MCP 未授权，请先完成浏览器授权',
  '老虎授权缺少 refresh token，请重新授权以获得长期登录',
  '401 unauthorized',
  'MCP 返回 HTTP 403',
  'invalid token',
  'token expired, please re-auth',
  '同花顺授权已过期，请重新登录',
  // 共享 MCP 客户端（mcp-http.mjs）对 401/403 抛的原话——数字码不在消息里，
  // 必须靠措辞命中，否则真正的过期令牌会被当成普通失败无限重试（且永不续期）。
  'MCP 认证失败：凭据无效或已过期',
  'MCP 拒绝访问：授权范围不足',
  // 同花顺 HTTP 客户端的 401 原话。
  '同花顺登录已失效，请重新登录或更新 Cookie',
  // 长桥授权码兑换 400：授权码过期只能重新生成。
  '长桥授权码兑换返回 HTTP 400（授权码可能已过期，请重新生成）',
]

const MUST_NOT_BE_AUTH = [
  // 事故原文：空结果 + 排查建议，不是凭据失效。
  '老虎 MCP 没有返回任何持仓或现金；请确认授权账户内有资产',
  '富途 MCP 没有返回任何持仓或现金；请确认账户内有资产或已授权 trade:read 权限',
  '长桥 MCP 没有返回任何持仓或现金；请确认账户内有资产或已授权对应权限',
  '复星 OpenAPI 没有返回任何持仓或现金；请确认账户内有资产',
  '富途 MCP 未返回任何已授权的交易账户，请确认授权范围包含账户访问',
  // 修正后的文案（去掉容易被误判的「授权」措辞，改成可执行的下一步）。
  '老虎 MCP 没有返回任何持仓或现金。请确认该账户（5018786）内有资产；若资产在别的账户，请在来源配置里改选对应的交易账户后重试',
  '富途 MCP 没有返回任何持仓或现金。请确认当前交易账户内有资产；若资产在别的账户，请在来源配置里改选后再同步',
  '长桥 MCP 没有返回任何持仓或现金。请确认当前账户内有资产；若资产在别的账户，请在来源配置里改选后再同步',
  '复星 OpenAPI 没有返回任何持仓或现金。请确认当前子账户内有资产；若资产在别的账户，请在来源配置里改选后再同步',
  // 限流 / 网络 / 格式：都不是凭据问题，必须继续退避重试。
  'MCP 返回 HTTP 429',
  '富途 MCP 请求超时',
  'network down',
  'fetch failed',
  '富途 MCP 返回了无法解析的响应',
  '来源数据时间早于已保存快照，已保留原数据',
  'TOTAL_MISMATCH:netAssets:来源汇总与持仓合计不一致(netAssets)',
  // 空消息走通用提示，不得当作认证失败。
  '',
  '   ',
  '同步失败，请检查连接、授权及快照格式',
]

test('真实的凭据失效文案判定为认证失败', () => {
  for (const message of MUST_BE_AUTH) assert.equal(isAuthFailure(message), true, message)
})

test('空结果提示里的「授权」只是排查建议，不构成认证失败', () => {
  for (const message of MUST_NOT_BE_AUTH) assert.equal(isAuthFailure(message), false, message)
})

test('非字符串与缺失输入安全返回 false', () => {
  for (const value of [null, undefined, 0, false, {}, []]) assert.equal(isAuthFailure(value), false, String(value))
})
