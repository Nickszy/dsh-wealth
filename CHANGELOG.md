# Changelog

本项目遵循语义化版本；每个发布版本在这里记录用户可感知的变化。

## [Unreleased]

### Fixed
- **融资负债按净资产口径端到端落盘（事项 90 续派）：负现金不再被连接器丢弃，汇总显性区分毛市值与净值**：
  负责人原话「记成负的，是啥就是啥」；此前 IBKR Flex 已按负数入账但无标准汇总字段，老虎/富途/长桥等
  连接器仍把负现金过滤在现金行之外（持仓合计高于券商净资产）。这次：① **schema 放开总额键负号**——
  `sourceTotals.cash/netLiquidation/netAssets/totalAsset/grossValue` 允许真实负数，并新增标准字段
  `netLiquidation`（净清算值）、`grossValue`（非现金持仓总市值）、`currency`（上述标量的计价币种）、
  `marginDebtByCurrency`（各币种融资负债原额、负值），多币种绝不裸加总额（无券商折算值时只写逐币种负债）。
  ② **连接器补齐**：IB Flex 按 `fxRateToBase` + `BASE_SUMMARY` 现金在基础货币折算出毛/净值；老虎负现金
  改为负现金行 + `NEGATIVE_CASH_INCLUDED` info 警告（删除旧 `TIGER_MARGIN_CASH`「未计入」口径），净值/毛值
  取券商 `net_liquidation`/`gross_position_value` 段合计；富途 MCP、富途原生 SDK、长桥 MCP、长桥原生、
  复星的负现金改 signed 读取并出负现金行（富途原生 `debtCash`、长桥原生 `marginCall` 不再因有负债
  整单拒绝，只做格式校验，负数以逐币种现金行原额入账避免双计；但富途 `debtCash≠0` 却没有任何
  负现金行映射时仍 fail-closed 拒整份快照，避免正现金覆盖旧负债行）；IB Gateway 与嘉信补标准字段（BASE 行净值 /
  `liquidationValue`）。③ **汇总拆分**：`summarize()` 与 MCP `accountsBrief`/`metrics` 新增
  `grossValueBase`（持仓总市值）、`cashValueBase`（现金合计含负值）、`marginDebtBase` /
  `marginDebtByCurrencyBase`（融资负债，基准币折算）与 `netValueBase`（= 既有 `valueBase`），恒等式
  `净值 = 毛市值 + 现金合计`；`sync.mjs` 对账新增 `netLiquidation`/`grossValue` 两项（单币种且标量
  币种与持仓币种一致才对）。④
  同花顺适配器的无负债守卫维持 fail-closed（非融资券商连接器，未动）。测试：新增 `neg-cash-net.test.mjs`
  覆盖负 USD + 负 SEK 多币种混合端到端（快照→落盘→汇总→MCP 输出数值恒等），连接器各自补负现金用例。
  未对真实账户跑同步——真实重跑合并后由负责人决定（字段规范见 `DATA-MODEL.md` §3 与 PR 描述）。
- **IBKR Flex 自动历史回补：一年的报表超 8MiB、结束日填今天被拒、失败不记账、水位越过没读到的日期**
  （2026-12-09 对真实账户的只读实测，未再连真实券商验证）：
  ① **默认按 180 天切窗，不再按官方上限 365 天**：实测一年的报表超过 8MiB——哪怕这一年 0 笔成交，
  体积来自按天累积的章节；183 天的窗口能过。730 天的首次回看是 5 窗。官方 365 天上限仍是发请求前的硬校验。
  ② **超过 8MiB 的窗口对半切开分别请求**（递归，短于 7 天不再切，按「响应超过 8MiB」如实失败），
  切出来的请求与结束日退让的重试同样计入请求预算；预算用尽时 `coverage.note` 如实说已覆盖到哪一天、哪段没读。
  ③ **错误码 1003「报表尚不可用」不当成全局可重试**：实测结束日 = 当天的区间一律 1003，改成前一天就成功
  （Flex 是日终报表）。历史读取把结束日退一天重试，最多 3 天；退满仍失败才报错，报错保留原始错误码与文案，
  并提示「结束日期请选更早的日期」（不再只说「核对 Query ID、IP 限制」）。1003 也可能是真的区间/配置问题
  （区间整段落在开户日之前也会是这个码），所以快照没有日期可退、直接报错，1018/1019 等仍走原来的轮询。
  ④ **水位只记连续读到的最后一天**：`coverage.readTo` 如实报出实际读到的结束日（结束日退让、报表自己的
  期末更早、预算用尽、中途某窗失败都早于请求的结束日），`historySync.lastTo` 不再固定写成今天，
  不会越过没读到的日期；中途失败时已读部分照常归档，下一轮从水位往前 30 天接着读，而不是每次都从
  730 天前重读同一段。其它连接器不报实际结束日，行为不变。
  ⑤ **失败记账与退避**：失败记在账本 `historySync[accountId]` 上——`lastError`（原因与时间）、
  `lastAttemptAt`、连续失败次数，成功后清掉；旧账本没有这些字段照常读写。自动回补此前失败被吞掉、
  每 60 秒重撞一次，现在按 5 分钟 × 2ⁿ 退避、封顶 6 小时，成功后回到 6 小时节奏。
  ⑥ **界面**：「历史流水回补」显示「上次自动回补失败：…（时间）」；IB Flex 的「API 回补」结束日期默认填
  昨天而不是今天，并提示当天报表尚未生成；预览与同步结果都会标明接口实际读到哪一天。
  ⑦ **总超时随请求预算增长**：实测一窗约 13–16 秒（主要是取报表前固定的 10 秒轮询间隔），固定 180 秒
  只够 5 窗里最顺的情况，一次退让或对半切就会撞上「请求超时」。现在第一窗 180 秒、每多一窗预算加 60 秒、
  封顶 570 秒（略低于外层 600 秒的中止时限，让适配器自己的超时先触发、报出准确原因）。
- **IBKR Flex：`side` 与 `position` 符号交叉校验**：`OpenPosition` 的 `side`（`Long`/`Short`）与 `position`
  是两个独立来源，之前解析器只看 `position` 的符号，`side="Short"` 配 `position="100"` 会被静默记成多头。
  方向记反比拒绝更糟，但**符号仍以 `position` 为准**——IBKR 自己报的 `positionValue` / `costBasisMoney` /
  `fifoPnlUnrealized` 三项都按 `qty×price`、`qty×avgCost` 及其差额对得上，所以 `side` 只做一致性校验：
  矛盾时（`side=Short` 但数量为正，或 `side=Long` 但数量为负）推一条 `info` 警告 `SIDE_SIGN_MISMATCH`
  （带 `IBKR:<conid>` 前缀，便于定位），**不回退、不改符号**；`side` 缺失或空串不告警（有些查询配置不带这个属性）。
- **仪表盘环形图：净值与负债分开显示（旧实现把负债过滤掉，高估总资产）**：旧代码
  `.filter(a => a.value > 0)` 之后拿过滤后的合计当中心那个大数字，负债分类在环图与图例里直接消失。
  融资账户「多头 100,000 + 现金 −30,000」时中心写的是 **100,000**，真实净值 **70,000**——高估了全部负债额。
  现在：① 环图中心 = `summary.totalValueBase`（真实净值，含正负全部持仓），有负债时标注写「净值」、
  净值为负时数字转红；② 环图分段仍只画正数（`conic-gradient` 只能画 `[0%,100%]` 的正区间），
  **分段的分母是正数分段之和**，所以环图永远是一整圈——两个数字来源不同是有意的，代码里留了注释说明，
  别把其中一个改成另一个；③ 图例把负数分类也列出来（红点 + 「负债」徽标 + 负金额、百分比位显示「—」）；
  ④ 图例下方加一行对账：`资产 100,000 · 负债 -30,000 = 净值 70,000`，让环图与中心能对上账。
  全正场景与旧行为一致（中心仍是正数合计、标注仍写「总资产」、无「负债」字样）；全负场景不再显示
  「导入持仓后显示分布」，改为显示净值 + 负债；`totalValueBase` 为 0 时不除零、不出 `NaN%`。
- **融资/保证金账户放开（负责人：「就是融资账户」）**：口径是「负债就是负现金，净资产自然扣减」，所以
  三道**政策型**守卫删掉，只留**能力型**的 fail-closed。① `sync.mjs` 的 `mergeSnapshot` 里
  `sourceTotals.totalLiability > 0 → 整份拒绝` 是死代码（IB Flex 从不设该字段，只有 THS 适配器设），
  删掉；`sourceTotals` 照旧只留档展示、不参与求和。② `ib-client.mjs` 删掉账户级 `tradingType=MRGN/PMRGN`
  拒绝，并把 ledger 里 `marginDebit`/`marginbalance`/`borrowed`/`totalLiability` 的「必须为 0」降级成
  **只做数值格式校验**（`signed` 读，因为 `marginbalance` 本身是余额口径、真实报文可为负）；
  衍生品/商品/债券敞口 `unsupportedLedger` 仍 fail-closed（那是没有映射的资产类别）。
  ③ `schwab-client.mjs` 删掉 `securitiesAccount.type !== 'CASH'` 拒绝；`totalCash`（保证金账户下通常是
  含融资的净现金）为负时按真实负数入库。**嘉信 `shortQuantity` 仍 fail-closed**——那是能力缺口不是策略：
  嘉信把空头放在独立字段，需要 `averageShortPrice` 一类的成本映射，本版没有。④ 同花顺适配器里同主题的
  两处拦截（`ths-client.mjs`，不在本次改动范围）仍是已知遗留，未动。
- **负数量一律按真实值入账：负 = 空头，不按资产类别开后门**：负责人两次原话——「那就记成负的呗 是啥就是啥」
  「负的就负的呗 你按照真实情况 存进来 股票是负的 说明是空呀」。上一版只放开了**现金**（其它类别仍拒，
  注释写「股票空头另议」），这次把口径扩到**所有类别**：股票/基金/ETF/债券/加密/其他的负数量都是空头，
  按真实负数入库；价格仍须非负、成交数量仍须为正。三层同步改：
  ① `snapshot-schema.mjs` 的 `quantity()` 去掉类别参数，**一律 `signed=true`**（只要求有限数），
  `-0 → +0` 的归一化保留，持仓行与成交行仍共用这一点；② `store.mjs` 的 `holding.upsert` 改成
  `numeric(p.qty, 'qty', { optional: true, signed: true })`（不再需要「先 `resolveInstrument` 再判类别」，
  回到原来的校验顺序，`resolveInstrument` 仍在写入前调用）；价格（`manualPrice`/`quotePrice`）的
  非负要求不变；③ `summarize()` 里数量的判断只剩 `Number.isFinite(h.qty)`（`finiteNonNegative` 只用于价格）。
  数学保持自洽：`valueBase = qty × price × rate`、`costBase = qty × avgCost × rate`、
  `pnlBase = valueBase − costBase`——空头跌价时 `pnlBase` 为正（空头赚钱），总资产相应扣减，这是真实持仓
  不是错误数据；负数数量**不产生** `invalid-valuation`。
  **三处同主题的硬拒绝一并放开**（语义各不相同）：(a) `ib-flex.mjs` 的 `position()` 删掉
  `qty < 0 → fail`，负 `position` 照常产出负数持仓行（`position=0` 仍视为已清仓跳过）；
  (b) `schwab-client.mjs` 的 `positionRow()` 删掉 `qty < 0 → fail`，负 `longQuantity` 按负数入库
  （成交行 `mapTransaction()` 里的 `Math.abs(qtyRaw)` **不动**——那是成交数量，方向由买卖表达）；
  (c) `ib-client.mjs` 的 `numeric()` 加 `signed` 参数（默认仍非负），只有持仓数量与 `cashbalance`
  两个调用点传 `signed: true`，价格/成本/乘数/conid 保持非负。
  > 注：本条当时写的「账户级 `tradingType=MRGN` 与 ledger 的 `marginDebit`/`marginbalance`/`borrowed`/
  > `totalLiability` 非 0 仍 fail-closed、嘉信 `MARGIN` 账户同样仍 fail-closed」**已被取代**——上一条
  > [Unreleased]「融资/保证金账户放开」把这三道政策型守卫删掉了。嘉信 `shortQuantity` 仍 fail-closed
  > （能力缺口，未变）。
  **明确不动**（那些是「方向」不是「数量」）：`trade.add` 的 `positive:true`、`history.mjs` 的
  「成交数量不能为负数」、`applyTradeToHolding` 的「卖出数量超过持仓」拦截、`importer.mjs` 与
  富途/长桥 SDK 的成交数量校验、所有价格的非负要求。用卖出成交开空头不在支持范围——空头只能靠
  `holding.upsert` 直录或券商同步带进来。
  文档同步改口径：DATA-MODEL.md §3（三层符号规则表改成「数量一律可负 / 价格非负」+ 各连接器空头口径小节）、
  SYNC-DESIGN.md:46、README.md（「负数量 = 空头」小节与 IBKR 数据源说明）、HISTORY-DESIGN.md:64、CHANGELOG。
  测试：把上一版断言「股票负数量被拒」的用例反向（schema 六种类别全部接受、store 各类型负数量入库、
  `import.holdings` 负数量入库、IB Flex 空头行、IB Gateway 空头与负现金、嘉信负 `longQuantity`），
  并保留**回归**断言：`trade.add` 的 `qty: -1` 仍被拒、`price: -1` 仍被拒、`shortQuantity` 仍 fail-closed
  （保证金账户与保证金负债字段的断言已由上一条 [Unreleased] 反向，改为「照常读」）。全量 `node --test`
  的计数与失败集合见 PR 描述。
- **IBKR Flex 的负现金按真实负数入账（现金合计即净值），不再逐币种排除**：负责人定调「记成负的，是啥就是啥」。
  #26 的做法是「schema 的 `qty` 不接受负数 → 逐币种排除 + 一条 `degraded` 警告」：现金为负的币种被从账本里
  拿掉，`totalValueBase` 少算了融资负债（实测 SEK / USD 两个负币种），现金合计既不等于净值、也不再等于
  Portal 里的期末余额——数字是「故意记错」的。现在 `ib-flex.mjs` 删掉 `cashRow()` 的负余额排除与
  `FLEX_NEGATIVE_CASH_EXCLUDED` 整套，负余额直接产出负数现金持仓，整份快照只推**一条 `info`** 警告
  `NEGATIVE_CASH_INCLUDED`（「现金余额为负的币种已按负债计入（SEK、USD）：现金合计为净值（含融资负债），
  总资产相应下降」），`coverage.cash` 保持 `full`（负数也是真实读到的），同一币种两行现金仍是
  `重复币种行` 整份拒绝（明细口径每币种只有一行，相加或挑一行都是猜）。
  （本条的放行范围当时**只到现金**；后续已扩到「所有类别的负数量 = 空头」，见 [Unreleased] 第一条。）
  新增用例覆盖：真实报文形状 10 条持仓全在、两条为负、恰好一条 info、`coverage.cash='full'`、无排除码，
  以及 schema / store / sync / 前端各自对负数现金的处理；变异验证逐个改回旧逻辑均有对应用例失败。
  当时未改 `client.js`：现金行的 `qtyText` 与 `fmtMoney(市值)` 本来就不取绝对值，负数照原样显示。
- **IBKR Flex 的几处边界：负现金文案不再自相矛盾、空串字段不再拼出无名报错、`-0` 现金归一化成 `+0`**：
  > 注：本条的 ① ② 描述的是**已经被取代**的行为——上一条 [Unreleased]「负现金按真实负数入账」删掉了
  > `FLEX_NEGATIVE_CASH_EXCLUDED` 整套（负余额不再排除，也就没有「已排除」文案可自相矛盾，负现金账户
  > 也不会再落「空结果」报错）。③ ④（空串字段、`-0` 归一化）仍然有效。
  #21 合并后代码评审复现出 4 处边界缺陷，现在补齐。① **同一币种既有负行又有正行**：正行已入库，
  `FLEX_NEGATIVE_CASH_EXCLUDED` 却把这个币种也写进「已排除」，文案与快照互相矛盾——现在只点名**真正被排除**
  的币种（有正行即未排除）。② **整个账户只有一笔负现金、没有任何持仓**：先命中的是「没有返回任何持仓或现金」，
  把用户引向「Query ID 配错」这条修不好它的方向；现在该警告排在空结果判断之前，报错文案直接写
  「负现金 X 已按约定排除」说明真实原因。③ **未填字段写成 `attr=""`**：`??` 只兜缺失不兜空串，
  `assetCategory=""` 挡住了兼容别名 `assetClass`，拼出「资产类别 不受支持」这种没有名字的报错；新增
  `given()` 把缺失与空串统一按「没给」处理，`assetCategory` 与 `levelOfDetail` 都走它（`levelOfDetail=""`
  回落默认逐合约口径，不再整份失败）。④ **`endingCash="-0"`**：`-0 < 0` 为 false，会漏过负现金排除判断并以
  `qty=-0` 入库，`Object.is(-0, 0)` 为 false，按值对账别扭——现在归一化成 `+0`。
  **`coverage.cash` 保持 `full`，没有改成 `partial`**（评审建议但实测不采纳）：被排除的币种是「报表明确说是负的」
  而不是「读不到」，`sync.mjs` 的 `prunable()`（`coverage[段] === 'full'`）只在 `full` 段删除已消失的持仓，
  标 `partial` 会把一个**已知错误的正余额**继续留在账本里（该币种由 +500 变 −99.5 时，`full` 误差 99.5、
  `partial` 误差 599.5），与 SYNC-DESIGN
  「不填零」同一取向：宁可不记，也不记错（`brokers-sdk` 读不到现金时标 `partial` 不删旧行，那是「未知」，
  语义不同）。顺带修正 CHANGELOG 里 #21 的覆盖声明：实测是 **27 条中 23 条**在旧代码上失败，不是「全部失败」
  （另 4 条是限流/超时/XML 实体这类通用用例，与报文形状无关）。新增 2 条用例覆盖上述边界，
  并把 4 项修复逐个改回旧逻辑验证各自被独立用例抓住。未改账本、调度、其它连接器与后端 API 形状。
- **「授权已过期」横幅不再被一次偶发网络失败永久钉住**：负责人导入 IBKR 成功、8 条持仓都在，界面顶部却一直
  显示「Interactive Brokers 授权已过期，数据已停放 0 天，请重新授权」，点进去同步又是好的。根因是
  **`auth.lastError` 只写不清、且不区分错误类型**：`listAuthAccounts()` 的 catch 把**任何**「读取账户」失败的
  原文写进授权 `lastError`（负责人这条是「IB Flex 请求失败；请检查到官方 Flex 服务的网络访问」，纯网络问题），
  而同步成功路径只清**来源**的 `lastError`、没清**授权**的；`freshness.mjs` 的 `reauthReasons()` 又以
  `if (auth.lastError) reasons.push('auth-error')` 触发全局横幅，于是来源早已 `lastSuccessAt` 同步成功、
  授权还挂着 20 分钟前的网络失败，界面只信了后者。现在两处都改：① **成功同步一并清授权 `lastError`**
  （紧挨来源落库、同一段无 await 间隙；清理失败不影响同步成功）；② **只有认证类失败才写授权 `lastError`**
  ——网络超时 / 限流 / 空结果不再写进授权记录，仍原样 `throw` 给当次操作，界面照样看得到原因，但不再指向
  「请重新授权」这条修不好它的方向。判定复用既有的 `auth-errors.mjs` 的 `isAuthFailure`（与同步失败分支同一
  口径），`reauthReasons` 的三条触发条件本身未动。顺带修文案：`daysText()` 在 `days === 0` 时输出
  「数据已停放 0 天」自相矛盾，改为「今天起暂停自动同步」（`null` 仍是「已暂停自动同步」，N 天不变）。
  新增 4 条验收用例（非认证失败不写授权 / 认证失败照写 / 同步成功清空并把 `requiresReauth` 拉回 false /
  三档文案）；未改账本、调度与连接器逻辑。
- **IBKR Flex 的 SUMMARY 口径不再把恒为 0 的成本当真实零成本**：负责人导入后 6 条持仓「成本」全 0、「涨跌幅」空、
  整体盈亏显示 +100%。实机报文核实：查询的 Open Positions 章节 `levelOfDetail="SUMMARY"`，6 条 `OpenPosition` 的
  `costBasisPrice` / `costBasisMoney` / `openPrice` / `fifoPnlUnrealized` **带标签但值全是 `0`**（`markPrice` /
  `positionValue` 正常），而 `position()` 只判「缺失/空串」，于是 0 被当真实成本入库，成本基数 0 → 盈亏等于全部市值。
  现在按 `levelOfDetail` 区分口径（大小写不敏感）：**SUMMARY 行的 `avgCost` 一律置 null（成本未知）**，不采信报文里的 0；
  整份快照只推**一条** info 警告 `COST_UNAVAILABLE_SUMMARY_LOD`（「Flex 查询的 Open Positions 级别是 Summary，成本字段
  恒为 0，已按成本未知处理；在 IBKR Portal 把该章节 Level of Detail 改为 Positions 后重新同步即可补齐成本」）——持仓与
  市值完整、只缺成本，是口径提示而非降级，来源仍是 ok。`levelOfDetail="Positions"` 保持原样：空串 → null，否则按数值
  采信（**包括真实的 0**，逐持仓明细口径的 0 是可信的）。要根治成本缺失须在 IBKR Portal 把该 Flex 查询的 Open Positions
  LoD 从 Summary 改成 Positions。未改账本、调度与其它连接器。
- **IBKR 持仓/成交按 `listingExchange` 判定市场，不再写死 `market:'IBKR'`**：负责人导入 IBKR Flex 后，港股持仓（HKD）
  全部落成「待确认 · 券商报的是 OTHER · 公开目录未收录此代码」，美股两条靠手动确认才对。根因是 Flex 持仓、Flex 成交
  与 Gateway 持仓三处都把 `market` 写成 `'IBKR'`，`canonicalMarket('IBKR')` 归一成 **OTHER**：`normalizeSymbol` 只在
  `market==='HK'` 时给港股代码补五位（OTHER 分支原样保留），`catalogKey` 落在 OTHER 名下，公开目录按 OTHER 去搜代码
  自然查不到。真实 Flex 报文的 `OpenPosition` / `Trade` 行本来就带 `listingExchange`（实测 `SEHK` / `NASDAQ` / `NYSE`），
  现在与富途 `FT_MARKETS`、长桥 `{1:'US',2:'HK',…}` 一样把券商枚举映射成标准市场（`ib-flex.mjs` 新增并导出
  `marketFromListingExchange` / `marketFromCurrency` / `resolveIbMarket`，大小写不敏感）：`SEHK`→HK；
  `NYSE`/`NASDAQ`/`ARCA`/`AMEX`/`BATS`/`IEX`/`OTC`/`PINK`→US；`SGX`→SG；`SSE`/`SZSE`/`SEHKNTL`/`SEHKSZSE`→CN
  （后两个是沪深股通北向的 A 股）。不拿 isin 国别猜（港股常见 KY/CN 前缀）。交易所**缺失或未收录**时按**币种**兜底
  （HKD→HK、USD→US、SGD→SG、CNH/CNY→CN）并记一条 **info** 提示 `MARKET_INFERRED_FROM_CURRENCY`（点名代码、币种与判定
  结果；数据齐全，来源仍是 ok，不触发「部分成功」）；交易所与币种**都判不出**时持仓整份快照失败并点名两者（与富途
  "market is unknown or unsupported" 同口径，宁可不记也不写 OTHER 身份），成交行按既有 `FLEX_TRADE_SKIPPED` 路径跳过并
  点名原因。Gateway 通道同口径：官方文档 `/portfolio/{accountId}/positions/{pageId}` 的 Response Object 列有
  `listingExchange`（"Returns the primary or listing exchange the contract is hosted on"），但同页示例响应不带该字段，
  所以缺失时同样按币种兜底；**不**逐 conid 调 `/iserver/contract/{conid}/info`（N+1）。港股 `symbol` 保持券商原样，
  补五位仍由目录层 `normalizeSymbol` 完成；`externalId: IBKR:{conid}` 不变。未改 `catalog.mjs` / `model.mjs` / `symbols.mjs`
  （`canonicalMarket('IBKR')` 仍是 OTHER，历史数据靠别名命中）、账本、调度与其它连接器；Flex 的资金流水/公司行动行
  （`market: symbol ? 'IBKR' : null`）不在本次范围内。
- **IBKR Flex 连接器现在能跑通真实 Flex 报文**（此前对真实报文 100% 失败，夹具测试全绿是假象）。
  用负责人 2026-12-08 提供的真实 Flex 凭据实测，逐项修复六处形状差异：① 控制报文
  `FlexStatementResponse` 的属性是**单引号**（`<FlexStatementResponse timestamp='…'>`），严格双引号正则让第一步
  SendRequest 就抛「标签无法解析」——现在单/双引号都接受，但仍要求每个属性是成对的带引号键值；
  ② 报表日期是**压缩格式** `YYYYMMDD`（`20261207`）与 `YYYYMMDD;HHMMSS`，`flexDate` 归一化成
  `YYYY-MM-DD` 并校验是真实日历日，`fromDate`/`toDate`/`reportDate`/`tradeDate`/`dateTime` 全走它
  （**用户侧入参仍只认 `YYYY-MM-DD`**，`splitWindows` 与历史区间未放宽）；③ 持仓资产类别字段真实叫
  **`assetCategory`**（`assetClass` 保留为兼容别名），STK/ETF/FUND 映射不变；④ 持仓 `levelOfDetail`
  真实值是 **`SUMMARY`**（`position`/`costBasisPrice`/`markPrice` 都在行内），与 `Positions` 一并按逐合约明细接受，
  只有 `SymbolSummary` 这类聚合度更高的口径才拒绝；⑤ 现金章节标签是 **`CashReport > CashReportCurrency`**
  （`CurrencySummary` 保留为别名），此前找错标签导致现金行 **0 条**、快照静默只剩持仓；⑥ 现金首行是
  `currency="BASE_SUMMARY" levelOfDetail="BaseCurrency"` 的**折算汇总**，不是真币种，现在跳过不记账、不告警。
  **负现金（保证金账户融资负债）不再整轮失败**（后续版本已改为按真实负数入账，见 [Unreleased] 第一条）：
  当时 schema 的 `qty` 不接受负数，故逐币种排除并在快照里给一条 `degraded` 警告
  `FLEX_NEGATIVE_CASH_EXCLUDED`，文案点名是哪几个币种、说明「保证金/融资负债未计入，
  现金总额不含这些币种」，其余正现金币种与全部持仓照常出快照；该文案刻意不含「凭据/授权」类措辞，
  不会被 `isAuthFailure` 误判成需要重新授权。顺带修好历史回补的成交 LoD：真实值是 **`EXECUTION`**（单数、大写），
  此前只认 `Executions` 把所有成交当「非逐笔」跳过。测试夹具已改为**真实报文形状**并新增验收用例，
  27 条用例中 23 条在旧代码上失败（另 4 条为通用的限流/超时/XML 实体用例，与本次报文形状无关，本就在通过），
  在新代码上全部通过。未改 Portal 配置、其它连接器、调度与后端 API 形状。
- **「上次同步失败」行就地给出「重新授权」，不必再回头找顶部横幅**：负责人反馈同步失败时报错
  「上次同步失败：同花顺登录已失效，请重新登录或更新 Cookie」旁边没有按钮，得去顶部大横幅点。原因是
  全局过期横幅只在授权 `lastError` / 凭据未配 / 来源 `needsReauth` 时出现，而某来源认证失败却未被判进
  `needsReauth` 时，就落到「有报错、无按钮」。现在账户详情与数据源连接卡片两处展示
  「上次同步失败」的位置共用告警组件 `SyncFailureAlert`，**认证类失败**（凭据/会话失效）在**同一行末尾**
  就地给「重新授权」，点击以该来源绑定授权的 id 走既有原地重授权流程（同 authId 换凭据、保留已导入账户、
  不重导）。**非认证类失败**（超时 / 限流 / 网络 / 空结果）**不给**这个按钮——重走登录修不好它，
  重试入口是同一张卡上已有的「立即同步」。判定复用后端 `auth-errors.mjs` 的 `isAuthFailure` 口径：
  宿主提供 CommonJS require 时直接用后端那份，独立页面（`/app`）与测试下用同口径的前端兜底实现；
  新增单测拿后端的真实文案语料逐条对拍两份判定，防措辞漂移。未改后端 API 形状、未动调度与连接器逻辑。

### Changed
- **新增账户向导：导入即完成，导入成功后自动关窗并打开该账户**：负责人反馈「选中账户、点导入该账户后，
  下面的『完成』也不需要展示了吧？这两个按钮不需要同时存在；导入之后自动把弹窗关掉，设置自动同步就好了」。
  此前选中一个未导入的账户后，同一屏同时有「导入此账户」与「完成」，而「完成」**不检查是否已导入**——
  导入前点它只是关窗（`onDone({ account: null })`），什么都没做却叫完成。现在：
  **「完成」整块删除**（新增账户向导、重新授权向导与独立「连接」页三处共用这一块，一并移除；独立页导入后
  仍有「查看导入的账户 ↗」）；**向导里导入成功即自动收尾**——`sources/connect` 成功、账本刷新（`reload()`）
  完成后再关窗并打开刚导入的账户，等价于过去手点「完成，查看账户」，独立「连接」页行为不变（留在原地刷新
  授权 / 来源 / 账户列表，可接着导入下一个）。收尾决策抽成纯函数 `afterImportAction({ mode, onDone })`
  （向导 → `{ close: true }`，独立页 / 编辑弹窗 → `{ close: false }`）。**成功文案改成照实说自动同步**：
  「已导入「X」，已开启自动同步（每天 21:00）」/「（每 15 分钟）」/「没有开启自动同步，需要时在账户上点
  「同步」」；`alreadyImported` 分支说明「之前已经导入，这次没有重复导入；自动同步设置不变」。
  **step 2 账户列表补一句**：「一次导入一个；这个登录下的其他子账户，导入后在「账户 → 授权账号」里补导入，
  不用重新授权。」（同授权批量导入本来就有专门入口。）自动同步默认仍是每天 21:00 开启（`emptyForm`），
  step 3 的「自动更新设置」只是覆盖项。未改后端、`sources/connect` 请求 / 响应形状、`mode:'edit'`、
  `Authorizations` 面板与调度。新增 5 条前端单测（纯函数、向导 step 3 渲染、独立页、重新授权向导；
  用带真 hook 槽位的 React 桩把真实 `DataSources` 跑起来）、截图见 `docs/shots/slate-import-step3-{1440,768}.png`。
- **界面/交互重做：方向二 · Slate Ops Hub（浅色克制数据中台风）**：把界面身份从「记账软件」收敛为
  **「个人投资数据中枢 + MCP 载体」**。视觉换成单主色（深钴蓝 #1D4ED8）+ 中性灰阶 + 语义色（涨绿跌红/预警琥珀），
  **去掉渐变紫底与圆环占比图**，配置占比改为横向堆叠条；`tabular-nums`、清晰层级、留白节奏、可见焦点态、
  `prefers-reduced-motion`。导航收敛为三块主区：**数据**（仪表盘 / 账户 / 持仓 / 流水 + 分析）、
  **补录**（手工录入 + CSV/XLSX 导入，显眼主入口）、**授权与设置**（券商连接与授权 / 成员与跨账户授权 /
  审计 / 生活账单 / 高级设置）。**首屏 = 数据中枢仪表盘**：先给「授权异常」与「待补录缺口」双待办横幅，
  再接简版分析（总资产 / 持仓成本 / 浮动盈亏 / 近 7 天变化 / 配置占比）、券商授权矩阵与 MCP 只读接口。
  **分析只留简版**：TWR / XIRR / 最大回撤 / 资金流 / 历史净值等重指标保留在「分析 → 高级分析」折叠区（功能不减）。
  **弱化内置资产助手为只读问答**：移除界面内「应用变更 / 写入账本」入口与相关文案，改为右侧抽屉、默认收起；
  写入改由「补录」手动录入或外部 Agent 走 MCP + 授权。**生活账单 / 预算降权**：不删，收进「授权与设置」。
  与已合并能力对齐：授权过期全局横幅 + 原地重新授权、成员 / 共享、读刷新默认秒回、桌面 App 复用 `/app`、TUI 不受影响
  （未改 cli.mjs / tui-*.mjs，未改后端 API 形状）。新增纯函数单测（导航归位、简版分析字段挑选、待补录触发条件）。

### Added
- **嘉信理财（Charles Schwab）Trader API 只读连接器**：新增独立连接器 `schwab`（`schwab-client.mjs` +
  `schwab-login.mjs` + `schwab-tls.mjs`），走官方 Trader API（`https://api.schwabapi.com/trader/v1`），
  **只调用账户映射 / 账户详情 / 流水三个读接口，不含任何下单接口**。
  **OAuth 2.0 授权码流**：授权页 + 固定回环回调 `https://127.0.0.1:8432/callback`（已登记到开发者 App，
  官方要求 https，回环是唯一例外，故现场生成一次性自签名证书起 https，只绑 127.0.0.1、拿到授权码立即关闭、
  证书与私钥只留内存不落盘）；`state` 与会话绑定，不一致的回调绝不兑换；换 token 走 HTTP Basic
  (`base64(appKey:appSecret)`) 且 `redirect_uri` 必须与登记值逐字节一致。
  **凭据只进本机 AES-256-GCM 加密库**（appKey/appSecret/accessToken/refreshToken/authGrantedAt/
  accessExpiresAt/clientId），不进日志、审计明文、测试夹具或仓库。
  **令牌生命周期**：access token 以 `expires_in` 为准、留 5 分钟提前量主动续期（`auth.needsRefresh`），
  续期单飞去重避免刷新风暴把旧令牌用废（官方是否轮换 refresh token 以响应为准，轮换则按 tokenFields 合并语义原子写回）；
  **refresh token 自首次授权（`authGrantedAt`）起 7 天硬过期、无法续期**——到期前 2 天在快照里给 info 级提醒，
  到期后本地直接给出命中 `isAuthFailure` 的「嘉信授权已过期…请重新授权」，自动同步暂停直到重新授权；
  重新授权沿用既有横幅与 `createAuthorization(existing)` 口径，**只换凭据、不重导账户**。
  **快照**：`GET /accounts/accountNumbers` 做 accountNumber→hash 映射（hash 只用于请求，不落明文），
  `GET /accounts/{hash}?fields=positions` → 股票/ETF/共同基金 + `CASH:<账户币种>`；期权/期货/空头/保证金账户
  一律 fail-closed，货币基金按 totalCash 口径去重不重复计算，缺失市价给 `PRICE_UNAVAILABLE` 警告而不伪造 0，
  coverage full、quoteDate 按实时快照口径。**历史**：`GET /accounts/{hash}/transactions` → TRADE（含费用）、
  DIVIDEND_OR_INTEREST、ACH/EFT 出入金、费税，`activityId` 作 externalId 去重，未知类型 other+告警，
  费用缺失记 null 不填 0；单请求窗口 ≤365 天（官方限制），超窗分段、预算耗尽即停并在 `coverage.note` 报告水位。
  **错误映射**：401/403、`invalid_grant`/`invalid_client`、refresh token 过期都命中 `isAuthFailure` 文案；
  429 限流与网络错误不误判为认证失败（继续按退避重试）。
- **IBKR Flex Web Service 只读连接器（IB 双通道之二）**：为现有 IB 连接器新增 `flex` 传输通道，
  实现 IBKR Flex Web Service 官方只读接口（`ib-flex.mjs`）；现有 Client Portal Gateway 原生通道
  （`ib-client.mjs`）保持原样。两步流 `SendRequest(Flex Token + Query ID) → ReferenceCode →
  GetStatement`，官方 v3 错误码语义齐备：HTTP 200 内嵌 Fail 控制文档按官方表分类——
  令牌失效/过期（1011/1012/1015）文案命中 needsReauth 判定（提示重贴 Flex Token），
  生成中/结算未就绪/限流等暂时性错误按官方节奏轮询（默认 10 秒一次、上限 12 次），
  其余（Query ID 无效、IP 限制等）明确报错。令牌维度滚动窗口限速（≥1 秒/次、≤10 次/分，
  官方上限），时钟与等待可注入。XML 解析为零依赖严格扫描器（Flex 行全是属性键值对），
  遇 DTD/CDATA/未知实体/标签不配对一律拒绝；响应沿用 8MiB 上限不截断。
  **快照**：OpenPositions（LoD=Positions）+ Cash Report 期末现金 → 股票/ETF/基金 + CASH:XXX
  多币种现金（口径对齐 Gateway 通道、跨币种不加总），quoteDate 用报告期末日并标注
  「日终数据、非实时」；期权/期货/债券/空头 fail-closed（负现金当时也 fail-closed，后续版本已改为按真实负数入账，见 [Unreleased] 第一条）。
  **历史**：Trades=Executions 成交（订单/批次汇总与撤销行跳过并告警）+ Cash Transactions
  （出入金/分红/利息/费税，未知类型 other+告警）+ Corporate Actions（拆股/送股等留档不改账），
  externalId 用 tradeID/transactionID 跨窗口去重；单请求窗口 ≤365 天，更长范围分段拆窗、
  预算耗尽即停并报告水位；账户列举用一次查询去重提取。凭据接线：flexToken 走本机
  AES-256-GCM 加密 vault（粘贴式录入与 needsReauth 后重贴令牌复用现有授权路由与横幅，
  未新增 API），queryId 为非秘密来源配置并参与指纹（换令牌不换指纹，不影响已导入账户去重）。
  授权失效横幅、超时预算（flex 用 mcp 档：报表生成要轮询，native 的 45 秒装不下）全部接通。
  全部测试用合成 XML 夹具（虚构账号/代码/金额）。**待办：等待真实 Flex Token / Query ID
  实盘联调**（官方文档已核对：ibkrguides Flex Web Service 配置/错误码/限速/成交字段）。
- **对外 MCP 一等能力：Agent 专用接入密钥（事项 58）**：owner 可为「某个 Agent / 某个用途」签发
  独立于 `service.token` 的 MCP 接入 key（`name` / `scopes`（默认只读四工具）/ `accountFilter`
  （限定只暴露哪些账户，默认全部）/ `expiresAt` / `lastUsedAt` / `revokedAt`），key 只在签发时
  显示一次（`dwhk_` 前缀随机串），落盘只有 sha256 哈希（`mcp-keys.json`，0600，独立文件锁），
  不进日志/审计明文。`/mcp` 接受 Bearer = `service.token`（原有行为不变）**或**未撤销未过期的
  agent key：用 key 时服务端强制按 `accountFilter` 过滤（`state`/`summary`/`analysis`/`digest`
  都不含范围外账户，`full:true` 与点名要其它账户也一样；交集为空给空视图绝不回落全量），
  `scopes` 范围外工具直接拒绝；**key 只能访问 `/mcp`**（四个只读工具），打 `/portfolio/api/*`
  或管理面一律 401。工具仍且仅 state/summary/analysis/digest，不新增写工具。每次 key 调用记
  审计（keyName/工具/账户范围/时间/本机或局域网 → `mcp-audit.jsonl`，0600；界面与
  `GET /api/mcp-audit` 可查）。监听默认仍只绑 127.0.0.1；新增 `serve --host=0.0.0.0`（或
  `DSH_WEALTH_HOST`）供局域网 Agent 接入——鉴权规则不变、状态页在局域网模式不含账本轮廓并
  明示「已对局域网开放」，README 写明远程请走 SSH 隧道或反代 + TLS、不要直接暴露公网。
  注册方式一键化：`mcp-stdio --key=<agent key>`（兼容缺省读 token）、HTTP 直连 URL+Bearer、
  界面「设置 → 对外 MCP」区块（签发/撤销/审计 + 复制注册 JSON）、CLI `mcp-keys list/issue/revoke`
  （issue 直接输出 mcpServers 注册 JSON）。见 `docs/EXTERNAL-MCP-DESIGN.md`。
- **终端界面（TUI，事项 53）**：新增 `node cli.mjs tui`（或 `dsh-wealth tui`）——纯终端、键盘操作的
  客户端，不依赖浏览器。总览 / 账户 / 持仓 / 流水 / 分析五屏，顶部状态栏（本位币、最后同步时间），
  底部快捷键提示；`1`-`5` 切屏、`↑↓`/`jk` 移动、`Enter` 详情、`Esc` 返回、`r` 刷新、`q` 退出；
  resize 自适应宽度，表格过宽按显示宽度截断并提示。**默认离线直读账本文件**（与 `cli state/summary`
  同源，复用 `store.load()+summarize()/analyze()`），服务不在也能用；`--serve` 才走本地服务 API
  （服务未运行自动退回离线并提示）。货币格式与网页一致（千分位、货币符号、涨跌着色），`NO_COLOR`
  或非 TTY 时整帧退化为纯文本。零新增依赖（纯 ANSI 手写渲染）；渲染与导航都是纯函数/纯归约，单独单测。
- **桌面 App（Electron 原生窗口，事项 47）**：把账本装进本机原生窗口，不再是浏览器里的网页——
  **没有地址栏、没有标签页**。用 Electron 包一层，窗口直接加载服务已有的 `/app`（同一份
  `client.js` / `web-app`，**不重写界面**），只加主进程 / 预加载 / 构建配置 / 文档。开窗前先探
  `GET /api/health`：**已在跑就附着**（如用户 `mnt-wealth-serve.bat` 起的，不重复起、不抢端口），
  **没在跑才**用 `child_process` 起 `node cli.mjs serve`（以 Electron 二进制当 Node 跑，打包版
  不要求另装 `node`）并轮询就绪；**退出只关自己起的那个子进程**，附着的服务不动。**免令牌登录**：
  主进程读数据目录 `service.token` → `POST /app/session` 换 httpOnly 会话 Cookie 写进窗口的
  Electron session，再加载 `/app`，不弹令牌登录页，令牌不进日志/标题/渲染进程。默认窗口约
  1280×820、标题「资产账本」、菜单精简为文件/编辑/视图；只连 loopback。`npm run desktop`
  开发即开；`npm run desktop:dist` 用 electron-builder 出 Windows 便携 `.exe`。服务附着/自启与
  令牌换会话抽成纯函数单测（注入假探活/假 spawn；假服务真 socket）。见 `docs/DESKTOP-DESIGN.md`。
- **可撤销的细粒度授权 + 审计（事项 46）**：A 可把名下某个账户授权给 B，限定数据区间
  （`from`/`to`）、有效期（`expiresAt`，到期自动失效）、只读/可写（默认只读）；B 只在
  「被授权且未过期且未撤销」的窗口内看到 /（可写时）写入该账户，**撤销后下一次请求立即失效**。
  授权**不转移凭据**——B 读不到 A 的 sources/credentials。每次跨用户读/写都记一条审计
  （`audit.jsonl`），A 可查「谁看过我的账户」（`GET /api/audit`）。MCP 仍只有四个只读工具，
  不新增写工具。授权表 `grants.json` 用独立文件锁，不与账本写锁竞争；单人 / 无授权时界面与
  CLI 行为与今天一致。见 `docs/GRANTS-DESIGN.md`，CLI 新增 `grants` 与 `audit` 子命令。

### Fixed
- **「部分成功」不再被估值口径提示误触发**：长桥原生快照的
  `PRICE_UNAVAILABLE: stockPositions provides no quote; valuation may use a cost estimate…`
  原本是纯字符串警告（schema 对字符串默认 `severity: 'degraded'`），于是 stock/fund/cash
  三段全 `full` 的数据却被同步标成「部分成功」。这条提示与同段代码里缺 NAV 的
  `PRICE_UNAVAILABLE:{symbol}` 语义相同，都只是「本轮没有现价、暂按成本估算」，现统一为
  结构化 `info` 警告。同时把各适配器里同类「不影响覆盖、只提示估值/展示口径」的纯字符串警告
  一并归为 `info`：富途（原生 + MCP）、长桥（原生 + MCP）、IB（Gateway + Flex）、老虎、复星、
  且慢、嘉信、同花顺的「缺现价 / 缺净值 / 缺市值 / 缺份额」与「多币种合计省略」，
  同花顺基金账本的 onway/clear 行跳过（活跃持仓一份不少），且慢子账户视图无成本。
  **归类原则**：数据齐全、只是估值口径或派生合计缺失 → `info`（来源仍 `ok`）；
  真的缺失/降级（某段 `failed`、段覆盖不全、分页被裁剪、行被跳过且没有替代）→ `degraded`
  并照旧把来源标成 `partial`。「本轮没现价」的提示在有现价时自然消失，语义未变。
  新增共享构造器 `snapshot-schema.mjs` 的 `infoWarning()`（`ths-client` 的本地同名函数改为复用），
  API 形状、调度与连接器分发逻辑均未改动。

## [0.9.12] - 2026-12-07

### Fixed
- **同步停摆后能自己恢复**：认证失败的判定只认「凭据失效」的措辞。此前 `授权` 二字会被宽匹配，把
  「老虎 MCP 没有返回任何持仓或现金；请确认授权账户内有资产」当成授权过期，来源被打上
  「需重新授权」后**永久停止自动同步**（老虎在 2026-11-17 就是这样停的）。空结果现在按普通
  失败退避重试，成功的同步会清掉该标记
- **令牌续期写回更稳**：授权服务器在续期时报了轮换后的 `clientId` 时，以前一律忽略、继续沿用
  旧值；现在以新值为准，没报才沿用旧值（保险库写入是合并语义，不会抹掉已存字段）
- **组合收益不再把「新导入账户」算成暴利**：账户在快照区间内首次出现（导入 / 新绑定）或消失
  （移除）时，它的资产按资本进出处理，不再计入收益。真实账本上同一段 29 天，修复前时间加权
  收益显示 **+149%**，修复后为 **-10.24%**（同区间实际市值变动 -9.43%），并且在数据提示里
  列出是哪几个账户加入了区间
- **扫码开通的并发会话**：两个标签页同时点「扫码开通」不再静默顶掉先发起的那一轮。每轮开通
  都有自己的 `sessionId`，旧页面的轮询 / 粘贴完成 / 取消拿到 409 并提示会话已被取代，不会把
  凭据写进别人的会话
- **登录与开通路由的坏请求**：坏 JSON 与非对象请求体统一回 400 `bad-json`；请求体**读取失败**
  （超过体积上限、连接中途断开）不再被静默当成空对象、照样开出一个真实的授权流程，也不会
  因为收不到结束事件而让路由永久挂起
- 空结果的报错文案改成可执行下一步（确认账户内有资产，或改选交易账户），不再带容易被误读成
  凭据失效的措辞

### Added
- 路由级测试：假网关跑完「绑定 → APIKeyCheck → 握手 → 入库」的完整开通路径，覆盖并发会话被
  顶掉、Key 未激活、握手被拒、手动粘贴四种分支
- `auth-errors.test.mjs` / `login-routes.test.mjs` / `refresh-fields.test.mjs` 三组回归测试，
  锁住上面每一个修复

## [0.9.11] - 2026-11-16

### Added
- 证券身份层：新增本地证券目录 + 入库核验。新标的先对目录核验（代码、市场、名称、资产类别），对不上的进「待确认」，卡片直接对比「券商报的」与「目录里的」，采用候选会连同资产类别一起修正；代码统一显示为 `600519.SH` / `000001.OF` 这类规范形式，来源代码另存归档
- 「全部持仓」按代码合并同一标的（跨账户合并成本与市值），并新增按品种分栏：全部 / 股票 / 基金 / 现金 / 债券 / 加密资产 / 其他；场内 ETF 归入「股票」，不再单列
- 现价支持同花顺快照：配置同花顺金融数据 API Key 后，A 股与场内 ETF/LOF 的现价优先走同花顺，港股 / 美股与场外基金仍走腾讯；同花顺失败或缺价自动回落腾讯，持仓表逐条标注现价来源
- 预览插件 `dsh-wealth-preview`：在 DSH 左侧栏给出独立入口，用演示数据渲染完整界面，只读且只接受 loopback 同源请求，不读写真实账本（仓库内提供，不打进 npm 包）
- 品牌与官网：账行标志、配色、演示截图，README 与 wealth.nickszy.com 对齐

### Changed
- 「全部持仓」是只读视图，删掉整列的「操作」；编辑 / 删除仍进入对应账户
- 信用卡 / 借款账户的余额不再当资产列进「全部持仓」，账户页按负债展示、进账户仍可修改；视图用一句提示说明有多少条负债未列出

### Fixed
- 行情刷新会说明为什么没更新：接口没连上、没配 API Key、个别标的没行情分开提示，不再一律显示「已更新 0 条」
- 最大回撤带上触发它的峰值日期与数值，不再只给幅度
- 基金别名只在基金市场内合并，CN 与 FUND 市场的老重复标的按真实基金身份认领；修掉目录与别名路径上的若干边界问题（同代码重复、跨市场误合并）

## [0.9.10] - 2026-11-11

### Fixed
- 复星「扫码开通」修复：onboard/start 引用了未导入的 `fosunClientKeyFromPrivate`，开通必然失败（ReferenceError: fosunClientKeyFromPrivate is not defined）
- 保险库里的客户端私钥损坏（截断/手改/编码错）不再打死开通入口：未完成会话自动换新钥继续；已绑定授权返回明确的 400，引导删除授权后重新开通
- 客户端私钥推导现在校验必须是 EC P-384：RSA 等错误类型的钥在派生时即报清晰原因，不再拖到网关握手才报「签名校验失败」
- onboard/start 对坏 JSON 请求体兜底，异常请求不再抛未捕获异常

### Added
- 复星开通路由级回归测试：选钥三分支（全新生成 / pending 复用 / 已绑定授权）、坏钥自愈后重试复用同一把、坏请求体兜底
