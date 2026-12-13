# dsh-wealth 标准数据模型（DATA-MODEL v2）

> 目的：把长桥（余额/持仓/流水）、同花顺投资账本（股票账本 + 爱基金/基金账本）、富途、
> IB、账单文件五种来源，抽象成**一套标准结构**。账本存储、历史归档、dashboard 与
> 后续分析（收益率、现金流、资产配置回溯）都只面向这套结构，不再面向各来源的原生字段。
>
> 配套可执行注册表：`dsh-portfolio/model.mjs`（枚举、方向、类别的唯一来源）。
> 本文档是契约：来源适配器 → 标准结构 → 存储/分析，单向映射，不做反向推导。

## 0. 总览：五个标准实体

| 实体 | 存放位置 | 语义 | 对应来源概念 |
|---|---|---|---|
| Account 账户 | `ledger.accounts[]` | 资金的容器（券商账户/投资账本/基金账本） | 长桥 account_channel；同花顺 fund_key / custid；IB 账户号 |
| Instrument 标的 | `ledger.instruments[]` | 可持有东西的元数据 | 长桥 symbol；基金 fundcode；现金行 |
| Holding 持仓 | `ledger.holdings[]` | 某账户当前持有某标的的数量与成本（**唯一事实**） | 长桥 stock_positions/fund_positions/account_balance；同花顺 stock_position / merge_fund |
| Flow 流水 | `ledger.trades[]` + `ledger.historyEvents[]` | 时间轴上发生过的事件（交易/现金/费用/划转/公司行为） | 长桥 history_executions/cash_flow；同花顺 get_money_history / 交易记录 sheet |
| Snapshot 快照 | `ledger.snapshots[]` | 某天的组合切片（来源官方总额单独留痕） | 长桥 net_assets/total_cash；同花顺 total_asset/total_cost |

两条铁律（沿承 0.5.0 设计，不变）：

1. **持仓是快照事实，流水是历史事实**：来源的持仓接口覆盖 holdings；历史导入只追加
   historyEvents，绝不回放持仓（applyTradeToHolding 只用于用户手工记账/手工流水）。
2. **金额不猜**：来源没给的值保持 `null`（未知），不用 0 冒充；所有金额都是原币照录 +
   可选 base 换算，汇率缺失时排除并警告，不虚构汇率。

## 1. Account 账户

```jsonc
{
  "id": "ACC_3C354DB1",            // 插件内部 id（来源无关）
  "name": "长桥账户 · MCP",          // 展示名，来自来源官方名或用户输入
  "type": "broker",                 // broker | fund | bank | manual（展示用）
  "currency": "HKD",                // 展示币种；多币种账户指主要币种，现金行仍是多币种
  "note": "", "archived": false, "createdAt": "…"
}
```

来源身份不在 account 里，在 source 配置中（`sources.json`）：connector、transport、
portfolioId（同花顺 fund_key/custid）、thsBookType、brokerAccountId（券商通道）、
mcpEndpoint。同一来源账户可以对应多个模型账户的情况被 fingerprint 判重阻止（v0.4 起不变）。

## 2. Instrument 标的（本地产品表）

`ledger.instruments` 就是本地证券目录/产品表：每只证券一条，凭 `id` 被持仓、交易与流水引用；
行情（`quotes.mjs`）只更新表上的名称与持仓报价，不另建数据源。入库时先查这张表，命中即复用，
未命中才查公开目录建档（见下「入库核验」）。

现价来源：默认腾讯公开行情（一次批量 GET 覆盖 A股/港股/美股/场外净值）。配置了同花顺
数据 Key 后，A股与 ETF/LOF 优先走同花顺快照（补得上腾讯不收录的场内基金），港股/美股/
场外净值仍走腾讯，同花顺失败或缺价自动回落。持仓上的 `quoteSource` 记录实际来源
（`ths` / `tencent` / `tencent-fund`），估值链不变：手填价 > 行情价 > 券商快照价 > 平均成本。

```jsonc
{
  "id": "INS_42A1B6C8",
  "symbol": "00700",               // 统一代码（写入时归一）：港股 5 位、A 股 6 位、基金 6 位 fundcode、现金 HKD.CASH
  "sourceCodes": {                  // 各来源原始写法，仅留档/排查，不参与身份匹配
    "longbridge": "700.HK", "futu": "HK.00700", "tencent": "hk00700"
  },
  "name": "腾讯控股",               // 简称（展示名）
  "fullName": "腾讯控股有限公司",    // 可选，全称 ≤80 字（基金为「XX证券投资基金」，来自 f10 或用户）
  "market": "HK",                  // CN | HK | US | SG | FUND | CASH | OTHER（canonicalMarket 归一）
  "assetClass": "stock",           // stock | fund | etf | cash | bond | crypto | other（固定枚举）
  "currency": "HKD",               // 计价/交易币种，ISO 4217
  "securityType": "港股",           // 可选，分类 ≤24 字：A股 / 港股 / 美股 / 基金 · 混合型-灵活 …
  "sector": "通信服务",             // 可选，行业：自由文本 ≤24 字，仅来自用户或可靠资料，空=未分类
  "style": "value",                // 可选，风格：growth | value | blend | other（model.mjs 归一）
  "verification": {                // 身份核验状态（见下），手工建档的旧标的可没有此字段
    "status": "verified",          // verified | pending
    "source": "eastmoney",         // eastmoney | user
    "at": "2026-11-13T09:41:27.080Z",
    "securityType": "港股",        // 核验时公开目录给出的分类（留档）
    "reason": "…",                 // pending 时说明原因
    "candidates": [ { "symbol": "00700", "market": "HK", "name": "腾讯控股", "securityType": "港股", "assetClass": "stock", "provider": "eastmoney" } ]
  },
  "confirmedAliases": [ "CN|000001|F" ], // 人工确认改过身份时记录的旧身份键（来源→已确认条目的映射）
  "note": "", "createdAt": "…"
}
```

`confirmedAliases` 只在「人工确认把身份改掉了」时写入（键 = 统一代码+市场+基金位；并账分支同样
记录被并条目的旧身份）。同步入库路径（`matchAliases`）会按别名把来源原来的代码/市场找回已确认
条目；手工录入不使用别名，避免误吸附。目录层的已知键对六位代码的基金身份做同构折叠
（`CN` 基金 ≡ `FUND` 基金），保证「已有 FUND 档遇上 CN 基金快照」不再重复联网；已知身份的快照行
仍会流入写表阶段（标记 `knownHit`，不联网），旧 cash 货币基金的认领因此不会被跳过。

分类规则：`sector`/`style` 是可选的人工 / AI 标注，摘要层把缺失值聚合为「未分类」（summary.sectors / summary.styles），快照按日保存这两个维度，供行业与风格集中度分析。AI 助手仅在用户明确说明或标的行业众所周知时才填写，不确定必须询问。

`securityType` / `fullName` / `sector` 在公开目录核验成功（`verification.status = "verified"`）时**只填空位**，绝不覆盖用户已填的值；`name` 只替换「占位名」（名称为空或等于代码），来源或用户给出的真实名称保留。

### 入库核验（catalog.mjs）

同步快照入库时按顺序解析身份，网络阶段与写账本严格分离：

1. **纯网络预核验**（`resolveCatalogForSnapshot`，`readLedger` 之前）：对快照里每个不同身份
   （代码 + 市场 + 基金位）查一次公开目录——六位代码走天天基金搜索接口（区分基金档/股票档，
   基金档带 `FTYPE` 分类与 f10 基金全称），港股/美股走东财搜索接口核对市场与类型，
   行业取东财 push2 的 `f127`；每个引用最多 10 秒超时，失败只记在该引用的结果里。
2. **同步写表**（`applyCatalogResolutions`，与 `mergeSnapshot`、落盘同处无 `await` 的临界区）：
   本地命中 → 复用；未命中且公开目录唯一定位 → 建「已核验」条目并补齐简称/全称/分类/行业；
   查询失败或候选与快照声明的市场/类型冲突 → 建「待确认」条目（`verification.status = "pending"`）
   并附 `candidates`，持仓照常入库，绝不阻断同步。
3. 读账本到落盘之间禁止 `await`：两个来源可以并行同步，跨网络等 待会让双方各自基于旧账本合并、后写者覆盖前写者。

`instrument.confirm {id, …, confirm:true}` 由用户（界面「待确认标的」面板）或 AI 钉死身份：
写入所选代码/市场/类别/分类（候选自带 `assetClass`，采用候选时一并提交），`verification` 转为
`verified` 并清空候选；若确认后的身份与已有标的相同，自动把本条并入那条（`instrument.merge` 的
同一套迁移：持仓、交易、归档流水、`sourceCodes`、`confirmedAliases`）。

`POST /portfolio/api/instruments/verify {id}` 用于重新查询公开目录（「重新查询」按钮）。核验分两段：
联网阶段只读账本定位身份（不写），返回后**重读账本**、只写回这一条标的的核验结果——查询期间
账本可能被并发修改（新增账户、另一笔同步落盘），整本回写旧副本会吞掉这些修改；若查询期间该标的
的身份已被人工确认改掉，过期回包按身份漂移检测作废，要求重新查询。

旧版二进制把货币基金写成 `market=CN + 六位代码 + assetClass=cash`。基金引用入库时会认领这类
旧条目：没有基金档就原地升级为 `fund`，已有基金档就并入（`instrument.merge`）——否则赎回后
旧持仓不满足覆盖段剪枝，资产被永久虚增。真现金一律是 CASH 市场（`币种.CASH`），不会被认领。

`GET /portfolio/api/instruments/search?q=` 是手工录入的查询入口：按代码或公司名称查公开目录，
返回带 `assetClass` 的候选；「添加持仓」表单用它一键填入名称/市场/类别，仍由用户核对后保存。
文件导入（`importer.mjs`）与对话录入不联网，直接按用户核对过的列写账本；这些条目没有
`verification` 字段，需要时可用 `POST api/instruments/verify` 补核验（「重新查询」按钮只出现在
待确认面板里）。

前端只按已确认的 `instrumentId` 合并汇总：`verification.status = "pending"` 的标的在持仓页
单独成行并标「待确认」，不与同代码的已确认标的合并。持仓编辑绑定原持仓 `id`，代码/市场/资产类别
共同决定身份、编辑时不可修改——否则同账户里的 `000001` 股票与 `000001.OF` 基金会互相覆盖。

映射规则（适配器负责，不得再各自发明）：
- 长桥 `700.HK` → market HK；`SH/SZ` 后缀 → **CN**（长桥原义是交易所，我们归一为市场）；
  `counter_id` 末段 ISIN → market `FUND`。
- 同花顺基金 fundcode（6 位数字）→ market `FUND`、assetClass `fund`。
- IB（Flex / Gateway）：市场按行自带的 **`listingExchange`** 映射——`SEHK`→HK；`NYSE`/`NASDAQ`/`ARCA`/`AMEX`/`BATS`/
  `IEX`/`OTC`/`PINK`→US；`SGX`→SG；`SSE`/`SZSE`/`SEHKNTL`/`SEHKSZSE`→CN（后两个是沪深股通北向的 A 股，币种 CNH）。
  不用 isin 国别（港股常见 KY/CN 前缀）。`listingExchange` 缺失或未收录时按**币种**兜底（HKD→HK、USD→US、SGD→SG、
  CNH/CNY→CN）并记一条 info 警告 `MARKET_INFERRED_FROM_CURRENCY`；两者都判不出时持仓整份快照失败、成交行跳过
  （`FLEX_TRADE_SKIPPED`）。判定表在 `ib-flex.mjs`（`marketFromListingExchange` / `marketFromCurrency` /
  `resolveIbMarket`），Gateway 通道复用同一张表。港股代码按券商原样入快照（如 `678`），补五位仍由 `normalizeSymbol`
  完成；不再写 `market=IBKR`（会被归一成 OTHER，港股整批落「待确认」）。
  **成本口径**：只有 `levelOfDetail="Positions"`（逐持仓明细）的成本字段可信。`SUMMARY`（按合约汇总）下
  `costBasisPrice` / `costBasisMoney` / `openPrice` / `fifoPnlUnrealized` 带标签但**恒为 0**（实机报文核实），
  当 0 采信会让成本基数变 0、盈亏等于全部市值；因此 SUMMARY 行的 `avgCost` **一律置 null（成本未知）**，
  整份快照只推一条 info 警告 `COST_UNAVAILABLE_SUMMARY_LOD`（持仓与市值完整，来源仍是 ok）。
  Positions 行按数值采信（包括真实的 0），空串仍是 null。要补齐成本须在 IBKR Portal 把该章节 LoD 改成 Positions。
- 原币现金 → market `CASH`、assetClass `cash`，symbol 用 `币种.CASH`（如 `HKD.CASH`）。
  IB Flex 的负现金（保证金 / 融资负债）同样落 `CASH:币种`，只是 `qty` 为负（见 §3 的符号规则）。
- 身份 = `(symbol, market, 是否基金)`：同一身份全局唯一；跨市场同代码（如 000001）不合并。
- 六位代码的股票与场外基金必须分开建档：`000001`（平安银行，CN）与 `000001`（华夏成长，FUND）
  是两只标的；旧数据里以 `market=CN` 保存的基金会在下次同步时被基金引用认领，不再新建。
- 展示代码由 `symbols.mjs` 的 `canonicalDisplayCode()` 推导（项目约定，不是接口入参）：
  `600519.SH` / `000001.SZ` / `430047.BJ` / `00700.HK` / `AAPL.US` / `000001.OF` / `CASH:CNY`。
  美股股份类别保留点号（`BRK.B` ≠ `BRKB`）。
- 来源原始代码存 `sourceCodes[connector]`（如 `hk00700`、`116.00700`），由快照导入自动记录；
  `instrument.upsert` 可增量补充。

## 3. Holding 持仓（快照事实）

```jsonc
{
  "id": "POS_8E12F4A9",
  "accountId": "ACC_…", "instrumentId": "INS_…",
  "qty": 100,                       // 份额/股数；可为负（负 = 空头 / 融资负债），见下
  "avgCost": 350.5,                 // 单位成本（原币）。基金=单位成本（percost），非总成本
  "currency": "HKD",                // 冗余自 instrument，账户内一致性由 store 校验
  "manualPrice": 380.2,             // 来源现价/净值；未知保持 null（按成本估值+警告）
  "note": "", "updatedAt": "…"
}
```

来源快照统一经过 `normalizeSnapshot`（connectors.mjs）：
`{holdings[], complete, warnings[], queriedAt, uploadedAt?, quoteDate?, sourceTotals?}`。

**`qty` 的符号规则（三层同一口径）**：**数量对所有资产类别都允许负数**——负 = 空头
（股票/基金/ETF/债券/加密/其他），现金为负则是融资负债；都是合法状态，按真实值入库，
「是啥就是啥」，不按类别开后门。三层各有一道，判断标准只有「是不是有限数」：

| 层 | 位置 | 数量 | 价格 |
|---|---|---|---|
| 快照 schema | `snapshot-schema.mjs` 的 `quantity()`（持仓行与成交行共用） | 允许负（只要有限数） | 非负（`price must be finite and nonnegative`） |
| 账本写入 | `store.mjs` 的 `holding.upsert`（`numeric(..., { signed: true })`） | 允许负 | 非负（`manualPrice`/`quotePrice` 不放松） |
| 汇总估值 | `store.mjs` 的 `summarize()` | 只要求 `Number.isFinite(h.qty)` | 非负 |

`-0` 在三道闸都归一化成 `+0`（`Object.is(-0, 0)` 为 false，会让按值比对的对账 / 去重别扭）。
**交易数量不是余额**：schema 的 `trades[]` 行与持仓行共用同一个 `quantity()`，账本侧的
`trade.add` / `historyEvent.add` 仍要求**正数量**（side 已经表达了方向，负数量是双重否定），
所以一条负数量成交行会在入库时被 `qty 必须是有限正数` 拒绝；`importer.mjs` 的文件导入同理。
**开空头只能靠 `holding.upsert` 直录或券商同步带进来**——用卖出成交去开空头（`applyTradeToHolding`
的「卖出数量超过持仓」拦截）不在支持范围，那是另一件事。

对汇总的含义：`valueBase = qty × price × rate`、`costBase = qty × avgCost × rate`、
`pnlBase = valueBase − costBase` 三个符号随数量一起为负，自洽：
空头跌价（现价 < 成本价）时 `pnlBase` 为**正**（空头赚钱），总资产相应扣减。
负数数量**不会**产生 `invalid-valuation` 排除，也不影响 `holdingsWithoutCost`
（只有非有限的数量/价格才排除）；`weight = valueBase / totalBase` 在 `totalBase ≤ 0` 时为 0。

`warnings` 每项可以是纯字符串（v1，等价于 `severity:'degraded'`）或
`{code, severity:'info'|'degraded', message}`；规范化后同时产出展示文本 `warnings[]`
与结构化 `warningDetails[]`。只有 `degraded` 警告或覆盖不完整才把来源标成 `partial`。
**分级原则**：数据齐全、只是估值口径或派生合计缺失（本轮没现价按成本估值、多币种不加总、
成本未知、已清仓零份额、在途/清仓行跳过）→ `info`；真的缺失/降级（某段 `failed`、段覆盖
不全、分页被裁剪、行被跳过且没有替代）→ `degraded`。适配器用
`snapshot-schema.mjs` 的 `infoWarning(code, message)` 构造 `info` 级警告。

`sourceTotals`（来源官方总额，**只展示不参与持仓求和**，避免双计）：
`cash | totalValue | totalAsset | totalCost | totalLiability | investedPct | holdingProfit | dayProfit | netLiquidation | grossValue | currency | marginDebtByCurrency`。
长桥 `net_assets/total_cash`、同花顺 `total_asset/total_cost` 都落在这里。

**标准净值字段（事项 90 续派，给下游 `sync-family-excel.py` / `daily-report.mjs` 的规范口径）**：

| 字段 | 含义 | 计价 | 符号 |
|---|---|---|---|
| `netLiquidation` | 净清算值（Net Liquidation）：扣债后净资产。券商上报了折算总额就用上报值；单币种时派生 `grossValue + Σ现金` | `currency` 字段所指币种 | 可负 |
| `grossValue` | 持仓总市值：仅非现金持仓 `Σ qty×(manualPrice ?? avgCost)`（券商已在 reporting 币种折算时用券商值，如 IB Flex 按 `fxRateToBase` 折到基础货币） | 同上 | 可负（空头占优时） |
| `currency` | 上面两个标量总额的计价币种（三字母，只在标量总额存在时写） | — | — |
| `marginDebtByCurrency` | 各币种融资负债原额，形如 `{"USD": -158.23, "SEK": -1234.56}`（键为币种、值为该币种负现金行原额） | 逐币种原额 | 负值（≤0） |
| `cash`（既有） | 单币种现金合计（负合计即该币种净融资负债） | 快照单币种 | 可负 |

口径规则：① 账本派生（单币种自洽）口径下 `netLiquidation = grossValue + Σ各币种现金（含负值，折算到同一计价币种后）`（券商上报值不必然满足，见⑤）；
② 多币种且没有券商折算总额时**不写**标量 `grossValue`/`netLiquidation`（绝不跨币种裸加），
但 `marginDebtByCurrency` 逐币种照写，跨币种净值由账本 `summarize()` 按汇率折算；
③ 标量策略由 `snapshot-schema.mjs` 的 `marginTotals()` 统一派生，各连接器共用同一公式；
④ 两个标量只有同计价币种时才可并存：券商折算币种（`currency`）与持仓单币种不一致时，
派生值一律不写、绝不贴错币种标签（`currency` 还与持仓币种不一致时，sync 对账亦跳过标量比较）；
⑤ 券商上报的 `netLiquidation` 与按账本持仓＋现金算出的净值可以不同——定价时点与汇率口径不同是常态，
`sourceTotals` 是来源留档，账本净值以 `summarize()` 为准；单币种同币种时差异过大只记 `TOTAL_MISMATCH` info 提示。

**汇总层同口径拆分（基准币种折算后，`summarize()` 与 MCP 同名）**：
`grossValueBase`（持仓总市值）+ `cashValueBase`（现金合计，含负值）= `netValueBase`
（与既有 `valueBase`/`totalValueBase` 同值，兼容保留）；`marginDebtBase` 是负现金行合计（≤0），
逐币种为 `marginDebtByCurrencyBase`（基准币折算）/ MCP `accountsBrief.marginDebtByCurrency`
（各币种原额）；顶层对应 `totalGrossValueBase` / `totalCashBase` / `totalMarginDebtBase` /
`totalNetValueBase`。账户聚合与 MCP 简报还透传 `sourceTotals` 原件。

现金也是持仓行（market CASH），`qty=现金金额`、`avgCost=1`；现金明细来自长桥
cash_infos（available+frozen+settling，withdraw 为子集不叠加）与同花顺 stock_position
的可用字段；来源不含现金明细时省略该行并把快照标 `complete:false`。

`qty` 为负的现金行（融资负债）来自各融资券商连接器的逐币种现金余额与用户手工录入。
读到的负余额**逐币种按负数入库**，整份快照只推**一条** `info` 警告
`NEGATIVE_CASH_INCLUDED`（`snapshot-schema.mjs` 的 `marginCashWarning()` 统一构造，点名哪几个币种、
说明「现金合计为净值（含融资负债），总资产相应下降」）；数据是完整的（负数也是真实读到的），
`coverage.cash` 保持 `full`，来源不会被标成「部分成功」。同一币种出现两行现金（例如一正一负）在
明细口径的现金章节仍按适配器规则拒绝/去重（每币种一行，出现两行多半是口径配错，不能相加或挑一行猜）。
连接器现状：IB Flex（期末现金逐币种原额 + 基础货币折算的 `netLiquidation`/`grossValue`）、
IB Gateway（`cashbalance` + BASE 行净值）、老虎（`cash_balance` 段合计，`net_liquidation` /
`gross_position_value` 取券商段值）、富途 MCP 与原生 SDK（逐币种 `cash`；原生 `debtCash`/
`shortMv` 中 `debtCash` 一般只做格式校验——逐币种现金行已含负债，再合成一行会双计；但
`debtCash≠0` 却没有任何负现金行时与 `shortMv` 同理 fail-closed 拒整份快照——放行会以正现金覆盖旧负债行、系统性高估净值）、长桥 MCP 与原生
（`cash_infos` 逐币种求和、原生 `marginCall` 只做格式校验）、复星（单币种现金余额）、嘉信
（`totalCash` 净现金 + `liquidationValue`）；同花顺的无负债守卫维持 fail-closed（见下方连接器清单）。

**各连接器的空头口径（数量负号）**：
- **IB Flex**：`OpenPosition` 的 `position` 为负就是空头，按真实负数入库（不再整份失败）；`position=0` 视为已清仓。
  `position` 的符号是权威来源（IBKR 报的 `positionValue` / `costBasisMoney` / `fifoPnlUnrealized` 都按
  `qty×price` 对得上），同行的 `side`（`Long`/`Short`）只做一致性校验：与数量符号矛盾时推一条 `info`
  警告 `SIDE_SIGN_MISMATCH`，**不改符号**；`side` 缺失或空串不是异常（有些查询配置不带这个属性）。
- **IB Client Portal Gateway**：`/portfolio/{accountId}/positions` 的 `position` 为负同样按负数入库；
  `cashbalance` 可为负（融资负债）。**保证金账户（`tradingType` 为 `MRGN`/`PMRGN`）照常读**：融资负债就是
  `cashbalance` 的负号，净资产由 `summarize()` 自然扣减；ledger 里的
  `marginDebit`/`marginbalance`/`borrowed`/`totalLiability` 只做数值格式校验（不参与求和，也不当拒绝条件）。
  衍生品/商品/债券敞口（`stockoptionmarketvalue`、`futuremarketvalue` 等）仍 fail-closed——那是没有映射的
  资产类别，与「账户有没有负债」是两回事。
- **嘉信**：`longQuantity` 为负按负数入库；**保证金账户（`type: MARGIN`）照常读**，`currentBalances.totalCash`
  在保证金账户下通常是含融资的净现金（可为负），负现金按真实负数入库。但嘉信把空头放在独立的
  `shortQuantity` 字段（成本口径不同、需要 `averageShortPrice` 一类的映射），本版未映射，仍 fail-closed。
- **其它融资连接器**（富途 MCP/原生、长桥 MCP/原生、老虎、复星）自事项 90 续派起与 IB 同一口径：
  逐币种现金按 signed 读取、负数原额出负现金行并写标准 `sourceTotals`（见 §3 标准字段表）；
  持仓数量为负（空头行）仍按各适配器既有口径处理（富途/长桥的 `positionSide`/空头字段拦截维持不变，
  本次放开的是**现金余额**的负号，不是证券空头映射）。**同花顺**（`ths-client.mjs`）维持现状：
  `totalLiability ≠ 0` 仍整份拒绝——它是普通账本/基金聚合口径而非融资券商通道，
  其现金字段没有逐币种融资负债的映射，强行放开会把不可对账的报表当净值入库；要支持需单独设计。

## 4. Flow 流水（历史事实）

流水有两个存放处，**同一个标准形状**：
- `ledger.trades[]`：用户手工记账的交易（buy/sell，会回放持仓）；
- `ledger.historyEvents[]`：一切来源回补的归档事件（archiveOnly，不回放持仓）。

归档事件的三个入口共用同一形状与去重约定：(1) 文件 / 官方接口回补（history.mjs 预览→确认，批量）；(2) 自动同步的一键增量（history.mjs syncAccount）；(3) **手工 / AI 逐条录入**（`historyEvent.add` op，store.mjs）：batch 的 `method:"model"`，`coverage.complete:false`，按 `accountId+externalId+kind` 幂等去重。生活账单收支（银行 / 现金账户的 deposit / withdrawal + note）也走这一入口。

标准 Flow 结构（history.mjs 白名单字段 + 归档元数据）：

```jsonc
{
  "id": "EVT_…",                    // historyEvents 才有；trades 无
  "accountId": "ACC_…",
  "provider": "longbridge",         // longbridge | futu | ths | ib | file | manual
  "kind": "buy",                    // 见下方枚举（model.mjs 唯一来源）
  "originalType": "股票交收",        // 来源原始业务名，永远保留（审计用）
  "date": "2026-11-03", "time": "08:31:00",   // time 未知为 null
  "symbol": "700.HK", "name": "腾讯控股", "market": "HK",
  "currency": "HKD",
  "qty": 10, "price": 360,          // 未知 null；回购的 price 是利率
  "grossAmount": null,              // 原始金额（毛额）；来源未拆时不猜
  "cashAmount": -3600,              // 净现金方向数（含方向，见 §4.1）
  "fee": null,                      // 费用原币；未知 null，不用 0 冒充
  "externalId": "t1",               // 来源唯一编号（vid/trade_id/trans_no…）；无编号为 null
  "note": "trans_no=…", "sheet": null, "row": null,   // 文件回补的溯源
  "batchId": "HIST_…", "importedAt": "…", "archiveOnly": true
}
```

### 4.1 kind 枚举与现金方向（FLOW_KINDS，model.mjs）

| kind | 标签 | category | cashSign | 需要标的 |
|---|---|---|---|---|
| buy | 买入 | trade | −1 | 是 |
| sell | 卖出 | trade | +1 | 是 |
| repo_open | 回购融出 | trade | −1 | 是 |
| repo_close | 回购购回 | trade | +1 | 是 |
| ipo | 新股入账 | corporate | 0 | 是 |
| security_in / security_out | 证券转入/转出 | transfer | 0 | 是 |
| dividend | 分红派息 | cash | +1 | 否 |
| interest | 利息 | cash | +1 | 否 |
| deposit / withdrawal | 入金/出金 | cash | ±1 | 否 |
| fee / tax | 费用/税费 | fee | −1 | 否 |
| other | 其他 | other | null（未知） | 否 |

规则：
- `cashAmount = cashSign(kind) × |来源金额|`；方向永远由 **kind** 决定，不由金额正负决定
  （同花顺 entry_money、长桥 balance 都是恒正的幅度）。
- `category` 用于分析聚合：交易损益看 `trade`，净现金流看 `cash`，摩擦成本看 `fee`。
- 未知业务 → `other` + 保留 originalType + 警告，绝不静默丢弃。

### 4.2 去重键（不变，0.5.0 契约）

- 强键：`hash(accountId, provider, kind, externalId)` —— 有唯一编号的记录。
- 弱键：`hash(经济字段全集) + multiplicity` —— 无编号记录按经济要素+出现次数多重集去重。
- 同编号不同内容 → 冲突阻断，要求人工核对。

### 4.3 来源字段映射（适配器契约，已实现）

| 来源 | 持仓来源 | 流水来源 | 唯一编号 | 特殊规则 |
|---|---|---|---|---|
| 同花顺股票账本 | stock_position | get_money_history op→kind | vid | entry_money 恒正按 op 定向；回购 price=利率；费用 ''=未知 |
| 同花顺基金账本 | merge_fund fund[] | get_money_history（custid/fundid 二选一） | vid（常空→弱键） | 申购/定投=buy、现金分红=dividend、赎回=sell、转入/转出=security_in/out、修改持仓=other(cash null) |
| 长桥 MCP | stock_positions+fund_positions+account_balance | history_executions + cash_flow | trade_id | cash_flow 无编号→弱键；business_type 含 dividend/股息→dividend，In/Out+出入金词→deposit/withdrawal |
| 富途 OpenD | GetPositionList/GetFunds | GetHistoryOrderFillList | fillID | 仅真实账户；订单级费用不分摊 |
| 且慢（盈米 MCP） | 四笔钱基金持仓 / 资产树 | —（无逐笔流水） | — | 快照型来源；成本缺失按净值暂估并警告；长期 API Key |
| 老虎远程 MCP | get_assets + get_positions | get_transactions | 交易/成交 id | 衍生品跳过并警告；OAuth 设备码授权，refresh token 自动续期 |
| 复星证券 OpenAPI | CashSummary + Holdings（分页） | CashFlows | flowId | ECDH 握手 + 请求签名 + AES-GCM；未知业务保留原文归 other |
| IB | Gateway positions | 文件（CSV/TSV） | — | Flex 未接入；不把汇总行当逐笔 |
| 账单文件 | — | XLSX/CSV/TSV 交易记录 sheet | 按文件 | 汇总表忽略；币种需显式选择 |

## 5. Snapshot 快照（分析用切片）

`ledger.snapshots[]`（每天每币种一条，save 时自动 upsert）：

```jsonc
{ "date": "2026-11-07", "baseCurrency": "CNY",
  "totalValueBase": …, "totalCostBase": …, "totalPnlBase": …,
  "excludedCount": 0, "warnings": [],
  "accounts": [{…valueBase/costBase/pnlBase/weight}],
  "assetClasses": […], "currencies": […] }
```

趋势/分布只读 snapshots，不重算历史；来源官方总额（sourceTotals）随来源同步展示，
不进 snapshots 求和。

快照口径指纹与断点调整（schemaVersion=2，save 时写入；老快照无这些字段时按无指纹/无调整
向后兼容，不改写历史）：

- 指纹字段：`schemaVersion`、`includedAccountIds`（纳入合并计算的账户 id，排序）、
  `marginDebtCurrencies`（已计入总额的融资负债币种，排序：各纳入账户
  `marginDebtByCurrencyBase` 里值为负的币种）、`excludedCurrencies`（因缺汇率被排除的
  币种，排序）；另带 `totalGrossValueBase` / `totalCashBase` / `totalMarginDebtBase`
  三个总额拆分。`marginDebtIncluded`（布尔）只供展示，表示纳入范围内的负现金是否全部
  计入，**不驱动断点登记**——它分不清「部分币种的负债没计入」与「负债整体没计入」。
- `adjustments[]`：口径切换日相对上一张同本位币快照登记的非盈亏跳变，条目形状
  `{ type, amountBase, currency, accountId, note }`，type ∈ account-included /
  account-removed / currency-included / currency-excluded / margin-debt-included /
  margin-debt-excluded；`amountBase` 为有符号本位币金额（已折算，不再乘汇率），
  currency-*/margin-* 条目的 currency 为原币种、accountId 为 null，account-* 条目
  currency 为本位币、accountId 为对应账户。同一跳变只登记一次（账户进出按整户登记，
  币种/负债条目只算持续纳入账户的部分）。
- 登记规则：
  - 账户：`includedAccountIds` 的新增/移除按整户价值登记 account-included / account-removed。
  - 币种（纳入按行）：上一张因缺汇率被排除、本次已计入的那些行（行内汇率可以逐行生效），
    按币种汇总登记 currency-included——币种整体纳入时它承载全部新纳入的行（含负现金行）；
    币种仍只是部分纳入（还在排除名单里）时，新纳入的负现金行留给 margin-debt-included，
    这里只登记其余行。同币种此前已计入的行与当天新买入的行不算。
  - 币种（排除）：币种新进入 `excludedCurrencies` 且该币种已没有任何行计入时登记
    currency-excluded，金额为上一张该币种的价值；仍有行计入时不登记（见下方已知限制）。
  - 负债：按 `marginDebtCurrencies` 的集合差登记。新增币种若已由 currency-included 承载
    则不重复登记；其余只在该币种此前确有被排除的行时登记 margin-debt-included（只算其中
    新纳入的负现金行）。移除币种若已由 currency-excluded 承载则不重复登记；其余只在该
    币种有负现金行本次被排除时登记 margin-debt-excluded。新借融资、还清融资、持仓行被
    移除都是真实业务，不登记。
  - 老快照（无指纹字段）：`includedAccountIds` 从账户行、`excludedCurrencies` 从 missing-fx
    警告、`marginDebtCurrencies` 从账户行 `marginDebtByCurrencyBase` 推导，与新快照同一判据；
    推导不出的分量保持 null 并跳过对应登记，不猜。
- 已知限制：
  - 部分排除不登记：币种新进入排除名单但仍有行计入时，离开的那些行在上一张的价值没有
    逐行记录（快照只有币种合计），拆不出来就不登记；要精确需要把依赖行级汇率的行价值落进
    快照。缺价、数值无效等非缺汇率原因的排除也不登记。
  - 纳入金额用的是行当天的价值：切换窗口内该行若有出入金或买卖，这部分与流水（TWR 的外部
    现金流）可能重复计入。
- 口径约定：TWR 把调整当作期初重述（与账户并入同一约定：期初基数 = 上期净值 + 流水 + 调整）；
  区间涨跌 change、XIRR、最大回撤是把期末值扣掉累计调整、还原到首张快照的口径。两者在切换
  当期有盈亏时会相差「当期收益率 × 调整额」。
- 消费方：digest 的 snapshotChange、analytics 的区间涨跌/TWR/XIRR/最大回撤、MCP 的近 7 天
  变化，计算日变化时都减去相应 adjustments；账户进出型与 TWR 既有 accountDeltas（含流水残差
  去重）同段时只计后者防重复。performance 的重构净值是流水逆推出来的，不读快照，也不扣
  adjustments（在平线上减一笔调整会凭空造出最佳/最差日）。
- 行内汇率：连接器快照行可带 `fxRateToBase` + `fxRateToBaseCurrency`（IBKR Flex 的
  fxRateToBase 与其报表基础币种），同步落盘到持仓行；报表基础币种拿不到时连接器不落盘，
  账本侧对没有合法计价币种的行内汇率也不采信（分不清折到哪个币种）。summarize 折算优先级为
  行内汇率（计价币种非本位币时经手工表作第二段链式折算）> 手工 db.fx >
  自动汇率表插槽 db.fxAuto（预留，无现成获取路径）> 缺失排除。

## 6. 分析层（已实现：analytics.mjs）

分析层是纯函数、只读、绝不修改账本。`analyze(db)` 返回一份完整报告（index.js 暴露于
`GET /portfolio/api/analysis`，并随 `api/state`、`api/op`、`api/chat/apply` 一起返回）。

设计来源（2026-11-07 开源调研，结论已核实到官方仓库/文档）：

| 设计点 | 来源 | 在本插件的落法 |
|---|---|---|
| TWR/XIRR 双口径并列 | Portfolio Performance、Wealthfolio | `performance.twr`（按快照分段链式）+ `performance.xirr`（区间资金加权年化） |
| 外部现金流切段 | Portfolio Performance | 只有 deposit/withdrawal 进入 TWR/XIRR 现金流；分红/利息/费税是内部现金流 |
| 估值事件一等公民 | Maybe（仅概念，AGPL 已归档不抄代码） | 快照序列（snapshots）直接驱动净值曲线与收益，无流水也能算 |
| 快照账户与流水账户共存 | Wealthfolio Tracking Mode | 快照型来源（爱基金）与流水型来源（长桥）同一套 Account/Holding 模型 |
| balance 断言思想 | Beancount | 数据健康：来源 sourceTotals vs 持仓求和、coverage.complete、缺价/缺汇率计数集中在 `quality`；逐账户三方对账见 §6 quality.reconciliation |
| 指标精选 | QuantStats | maxDrawdown + 集中度（HHI/Top1/Top3）；后续可加 CAGR/波动/Sharpe（需日频序列，快照插值并标注置信度） |
| 统一行模型 | OpenBB | 本文档 + model.mjs 即标准 schema，各来源适配器只做映射 |
| 导入去重 | Actual Budget / Wealthfolio | 强键（唯一编号）+ 弱键（经济字段+出现次数），见 §4.2 |

`analyze()` 返回结构（v1）：

```jsonc
{
  "netWorth": { "series": [{date, totalValueBase, totalCostBase, totalPnlBase, excludedCount, adjustmentBase, cumAdjustmentBase, adjustedTotalValueBase}], "first": …, "last": …, "change": …, "changeRaw": …, "adjustmentsTotalBase": …, "changePct": …, "snapshotCount": …, "spanDays": … },
  "allocation": { "byClass": […], "byAccount": […], "byCurrency": […], "concentration": {hhi, top1, top3, count} },
  "flows": { "byKind": […], "byYear": […], "totals": {externalIn, externalOut, netExternal, dividends, interest, fees, taxes}, "unknownCashRows": … },
  "performance": { "twr": {value, complete, periods, reason}, "xirr": {value, complete, reason}, "maxDrawdown": {value, peakDate, troughDate}, "note": … },
  "quality": { "snapshotCount", "unpricedHoldings", "excludedHoldings", "unknownCashFlows", "historyBatches", "incompleteBatches", "reconciliation": { "checkedAt", "baseCurrency", "summary": { "accounts", "mismatched", "unchecked" }, "accounts": [ { "accountId", "name", "status", "checks": [ { "id", "status", "currency", "detail", "diff", "possibleCauses" } ] } ] }, "warnings": [...] },
  "catalog": { "kinds": [{kind,label,category,cashSign}], "categories": [...] }
}
```

约束（与两条铁律一致）：
- 快照不足两个时 TWR/回撤返回 `value:null` + 原因，不硬算；
- 区间内没有出入金时 XIRR 明确返回「与 TWR 等价，无需单独计算」；
- 出入金金额缺失时结果带 `complete:false` + 「下限估算」原因；
- `catalog` 原样暴露 model.mjs 枚举，AI 对话与 UI 标签都从这里取，不再各自硬编码。

## 7. 版本与迁移

- v1（现状存储）：字段不变——本模型 v2 是**命名与映射契约**，不改 ledger.json 结构。
- 未来若新增实体（如独立 cashAccounts、多腿公司行为），先改 `model.mjs` 注册表 +
  本文档 §0 表格，再动 store，`version` 字段递增并写迁移。

### 7.1 对账单批次元数据（0.9.13，增量、无需迁移）

券商账单文件回补时，`historyBatches[]` 的批次记录可多一个**可选** `statement` 字段，保存账单
自带的期初/期末余额与持仓，供对账报告（§6 `quality.reconciliation`）比对使用：

```jsonc
"statement": {
  "provider": "futu | longbridge",
  "statementType": "annual | monthly | statement",
  "openingBalance": [{ "currency": "HKD", "amount": 9649 }],   // 来源原币，仅作对账参考
  "closingBalance": [{ "currency": "HKD", "amount": 9699.2 }],
  "openingPositions": [{ "symbol": "00700", "name": "腾讯控股", "currency": "HKD", "qty": 50, "marketValue": 205 }],
  "closingPositions": [{ "symbol": "00700", "name": "腾讯控股", "currency": "HKD", "qty": 50, "costPrice": 300 }]
}
```

- 纯增量：老批次没有该字段时对账报告按「无账单余额」处理，不报错、不回填。
- **元数据不是持仓**：账单里的期初/期末持仓只留痕，绝不写 `holdings`（铁律一不变）。
- 金额全部原币照录、缺失保持 `null`（铁律二）；不参与持仓求和，不做换汇。
