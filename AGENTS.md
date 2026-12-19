# AGENTS.md

AI coding agent 项目指引（Trae / Claude Code / Codex 等通用）。详细规范见 `docs/`；与本文件或 `.trae/rules/project_rules.md` 冲突时，以后两者为准。

## 项目

A 股行情预览 + 模拟交易的 Web 终端：Next.js 16（App Router，standalone）+ React 19 + klinecharts v10（Canvas 图表，仅客户端）+ 腾讯行情 BFF。深浅双主题，中英双语（`t('中文|English')`）。

## 常用命令

| 任务     | 命令                                                                                                                                                                                                                                                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地开发 | `npm run dev`（3000 被占用时自动换 3001）                                                                                                                                                                                                                                                                                  |
| 构建     | `npm run build`                                                                                                                                                                                                                                                                                                            |
| Lint     | `npm run lint`（ESLint）· `npm run lint:css`（stylelint，UI 令牌强约束）                                                                                                                                                                                                                                                   |
| 类型检查 | `npm run typecheck`（tsc strict）                                                                                                                                                                                                                                                                                          |
| 单元测试 | `npm run test`（Vitest，`*.test.ts` 与源码同目录）                                                                                                                                                                                                                                                                         |
| E2E      | `npm run test:e2e`（Playwright）                                                                                                                                                                                                                                                                                           |
| 数据维护 | `npm run maintain`（任意时刻可跑：日 K 自动补漏跑交易日 + 分时落库，盘中用实时值，收盘后重跑得终值）· `npm run task -- run sync:kline-daily -- --status`（查日 K 完整性）· `npm run task -- run sync:timeshare -- --status`（查分时完整性）                                                                                |
| 部署     | `docker compose up -d --build`（Node 24 standalone 镜像，`dbdata/` `concept-data/` 挂载宿主机目录，数据不进镜像）· `docker compose up -d maintain`（维护循环，每 `MAINTAIN_INTERVAL` 秒跑一次 maintain；手动一次性用 `docker compose run --rm maintain node scripts/task.mjs run <任务>`）——详见 `docker-compose.yml` 头注 |

**交付门槛**：`build` + `typecheck` + `lint` + `lint:css` 四项全绿；涉及业务逻辑的改动必须补/改测试；UI 改动另过 `docs/UI_SPEC.md` §7 检查清单。

## 代码结构（src/）

- `app/`：路由层。`page.tsx` 首页（九张入口卡片）、`dashboard/` 行情看板页（原首页终端，默认上证指数，支持 `?symbol=` 深链）、`market/` 行情中心页（指数概览 + 板块榜 + 自选）、`radar/` 选股雷达页（走势趋同分组看板 + 时间回溯：本地分时数据把个股按走势相似度自动分组，走势相同的归一组；范围 异动上涨 / 异动下跌 / 全部股票，默认最新日、可选已落库交易日，timeshare_daily 只读快照）、`concepts/` 概念卡片页（concept-data 一股一卡，服务端筛选分页；顶部概念池模块）、`trade/` 模拟交易页、`simtrade/` 极速模拟页、`strategy/` 策略模拟页、`admin/` 管理页（`simtrade/` 模拟设置、`concepts/` 概念管理）、`api/` BFF 接口（kline / timeshare / quote / search / market / radar / strategy / admin-concepts / concept-cards / concept-pool / sim-state / sim-orders / sim-session / sim-replay / healthz）、`globals.css` **唯一样式文件**。
- `components/terminal/`：行情终端组件（`TradingTerminal` 及工具栏 / 信息表格 / 指标弹窗，图表生命周期统一在 `useChartTerminal`）。
- `components/trading/`：模拟交易组件（`PaperTrading` / `TradeSummary` / `OrderPanel` / `PositionsTable` / `TradesTable`，`useNotice` + `TradeToast` 为 Toast 通知 hook 与双轨呈现组件）。
- `components/home/`：首页入口组件（`HomeLanding`：行情中心 / 选股雷达 / 看板 / 交易 / 极速模拟 / 策略模拟 / 模拟设置 / 概念管理 / 概念卡片九张入口卡片）。
- `components/admin/`：管理页组件（`ConceptAdmin` 概念管理：概念/大类增删改 + 大类/概念拖拽排序（`move-category`/`move`）+ 折叠面板查看成分股 + 个股拖拽划转（`set-member`），经 /api/admin/concepts）。
- `components/market/`：行情中心组件（`MarketCenter`：指数概览 + 板块榜单 + 自选收藏；`StarButton` 自选星标）。
- `components/radar/`：选股雷达页组件（`RadarCenter`：品牌工具栏 + 范围分段 + 分时日期徽标 + 刷新 + 引导空态；`TwinsBoard`：统计带 + 主题链热度卡 + 策略选股三卡（v2.151 主题链热度移到策略规则之上）+ 组切换网格卡片（共同标签平铺前 20 个 + 「+N」溢出小标）+ 卡头「出现最多」跨组标签提及统计（`tagMentionStats`，前 5）+ 选中组分钟曲线叠加图（十字光标读数）+ 成员票据网格；概念提及统计卡 v2.149 已删）。策略选股三卡（v2.144 融合策略页范式，v2.150 删决策流水带）：规则卡 `.strategy-card.radar-pick-rules`（版本徽章 + 总则 + 三阶段参数表：买入 = 选股信号 / 持仓 = 不卖信号 / 卖出 = 卖出信号）→ 持仓 / 成交记录 `.trade-card.radar-picks`（v2.151 交易页记录卡范式：`.trade-tabs` 双标签 + 桌面 `.trade-table` + 移动端 `.trade-list` 回执票据；持仓 = 已按 T+1 开买入未到 T+2 收的入选、现价轮询 `/api/quote`；成交记录 = 跨日账本、每笔成交一行（买入行 / 卖出行各带时间与方向，像交易页），最近 10 个回测日里已结算（status ok）的入选、时间新→旧、当前看板日行高亮，列序 时间 · 方向（买入红 / 卖出蓝）· 标的 · 持仓时间（N 天，卖出行）· 标签 · 组 · 收益；入选名单不再展示）→ 资产 `.strategy-asset.radar-pick-asset`（账户条 + 净值曲线，点击曲线回溯）；数据 = `view.backtest`）。
- `components/concepts/`：概念卡片页组件（`ConceptCards`：仓库根 `concept-data/*.json` 一股一卡，检索 / 概念筛选 / 分页落 URL，服务端筛选；`ConceptPoolPanel` / `PoolConceptCard` 顶部概念池：概念列表卡片展开看个股、新建 / 重命名 / 删除，卡片代码按钮下拉菜单把个股加入概念池（每股独占一个概念））。
- `lib/radar/twins.ts`：走势趋同纯函数域（环境无关，带测试）——腾讯分时点 → 相对昨收分钟涨跌幅曲线 → 候选池（按范围：异动上涨 / 异动下跌 / 全部）→ 相似度 = 最佳时移相关（k-Shape SBD 口径）× 振幅因子 → 平均连接层次聚类（NN-chain + 切树 + 回填 + 修剪；封板股单独成族、族内不乘振幅因子）→ 组与成员按涨幅降序；组标签两套口径：`concepts` = stock_concepts 一股一概念计数（统计卡），`commonTags` = 多对多标签表 stock_tags 剔除泛化标签黑名单（`isGenericTag`：交易机制 / 指数成分 / 机构持股 / 财务股性 / 资本运作 / 国资政策 / 地域板块）后取**每股一个**组内共有标签（共有只数最多 → 股内原序靠前）、无共有回落主概念（`countCommonTags`，组卡片）；`lib/radar/pick.ts`：策略选股「适度强势」纯函数（带测试，p4 v2.147）——选股池 = 当日入组且非涨停，条件 = `closeMin` ≤ 今日涨幅 < `closeMax` 且 所属组 `groupMin`~`groupMax` 只，排序 = 贴近 5% → 组规模贴近 8 → 代码，取前 `topN`（`PICK_RULES` 5/3/7/6/10）；成交 p3 `resolveTrade` = 入选次日开盘买 → 再次日收盘卖（T+1 open → T+2 close，一字板放弃；带买入日 / 卖出日 `entryDate`/`exitDate`，按 kline_daily.trade_date）；缠论简化 `chanPosition`（包含合并 → 分型 → 笔 → 中枢）仅作展示列；回测 `summarizeBacktest`（逐日等权收益复利净值 + 胜率 / 回撤，策略指纹 `PICK_STRATEGY_KEY`）；`lib/radar/threads.ts`：主题链热度纯函数（带测试）——按 `concept-data/threads.json`（用户可编辑 `[{name, tags[]}]`，一标签归先定义的链）把入组池成员的 `stock_tags` 归链，逐日统计链内去重只数 / 涨停 / 均涨幅 / 当日名次 / 叶概念前 3 / 未归类占比（`summarizeThreadHeat`；矩阵窗口截至当前看板日期、随页面回溯联动）；`RadarTwinsView` 视图模型 SSR 与 /api/radar 共用。
- `lib/concepts.ts`：概念管理视图类型域（环境无关，两端共用）——全景/概念行/大类分组/成分行 + 写动作结构（/admin/concepts 与 /api/admin/concepts 共用）。
- `lib/concept-cards.ts`：概念卡片视图类型域（环境无关，两端共用，带测试）——个股 JSON 规范化 / 全字段检索串 / 关键词 + 概念 AND 过滤 / 概念池成分筛选（`?pool=`，单选）/ 已入概念池个股后置排序 / 分页钳制 / URL 构造；数据集读取在 `lib/server/concept-cards-data.ts`（仅服务端，进程内缓存，按名排除 `concept-pool.json`）。
- `lib/concept-pool.ts`：概念池纯函数域（环境无关，两端共用，带测试）——`concept-data/concept-pool.json` 解析 / 序列化、create / rename / delete / assign（每股独占一个概念）/ move（拖拽排序）、视图模型 + 代码 → 概念索引；读写与原子写在 `lib/server/concept-pool-data.ts`（仅服务端，写入口 `POST /api/concept-pool`）。
- `lib/watchlist.ts`：自选收藏 localStorage 存取（行情中心使用）。
- `lib/chart/`：环境无关的图表域逻辑（`ChartTerminal` 命令式控制器、`DataLoader`、分时状态机、纯函数及测试）。对 klinecharts 一律动态 `import()`，**禁止进入服务端模块图**。
- `lib/server/`：仅服务端（`market-service` 数据源编排、`provider/tencent` 腾讯实现、`market-db/radar.ts` 选股雷达完整视图 `getRadarView`（聚类看板 + 回测）、`market-db/pick.ts` 策略回测数据服务（逐日落库交易日选股结果持久化 `dbdata/pick-backtest.json`、按预算增量回填、T+1 收益按 kline_daily 解析）、`market-db/threads.ts` 主题链热度（threads.json + stock_tags + 已持久化入组池 → 链 × 日期，5min 缓存）、`trading/` 模拟交易服务域【contract/registry/engine + local（node:sqlite 持久化），/simtrade 账务与回放会话权威结算】、`market-db/` 行情快照库只读访问 + `twins.ts` 走势趋同数据服务（timeshare_daily 读取 + 聚类 + 按 日期×范围 5min 缓存） + `concepts.ts` 概念管理域（**唯一写入口**：短生命周期可写连接事务 + sort normalize；node:sqlite，dbdata/market.db）、TTLCache、限流、zod、pino），禁止被客户端引用。
- `lib/trading/`：模拟交易域（环境无关，两端共用，均带测试）——`rules.ts` 买卖规则纯函数（标的准入、涨跌停、费用、下单校验、成交价）；`events.ts` 用户交易事件 + 事件引擎（init_order / select_side / place_order → 规则校验 → 成交，初始化默认委托最大可买，客户端 /trade 与服务端 /simtrade 共用管线）；`account.ts` 账务纯函数（整手买入、T+1、权益）+ localStorage 持久化；`replay.ts` 回放引擎纯函数；`messages.ts` 交易消息目录（code → `'中文|English'` 双语文案单一来源，`msg()` 支持 `{key}` 插值——rules/engine/组件共用，服务端拒单与客户端预检口径一致）；`protocol.ts` + `sim-api.ts` 为 /api/sim 传输协议与客户端请求封装。
- `proxy.ts` / `instrumentation*.ts`：边缘 404 与 `x-request-id` 注入、启动日志与优雅停机。

## 代码结构（scripts/，仓库根）

- `scripts/`：market.db 数据维护任务系统（快照/日历=**腾讯源**与 BFF 同上游，漏跑补数=**新浪源**单股全历史日K（market 项目同款，避开腾讯 fqkline 风控）；K 线写入只在此处；概念体系（concepts / stock_concepts）另可经 /admin/concepts 管理页写入）——`task.mjs` 任务注册表与统一入口、`lib/`（db 连接 WAL + 状态文件 + http 重试 + 腾讯/新浪封装）、`sync/kline-daily.mjs` 日 K 同步（自动补漏跑交易日 + 当日实时/终值快照，任意时刻可跑，upsert 幂等，`--status` 查完整性）、`sync/kline-min.mjs` 分时图落库 `timeshare_daily`（任务 ID `sync:timeshare`；腾讯 `day/query` 与 BFF `/api/timeshare` 同接口，一次返回最近 5 个交易日逐分钟分时点，幂等 upsert，盘中快照收盘后重跑覆盖为终值；本项目首批自建表，原始分时点存 JSON，读取时用 `parseTimeShareDay` 同口径解析；`--status` 查完整性）、`sync/concepts.mjs` 按概念池 `concept-data/concept-pool.json` 重建 concepts + stock_concepts（同名概念沿用大类，`--fresh` 清空重建，移除概念级联清除成分归类）、`sync/tags.mjs` 按概念索引 `concept-data/concept-index.json` 整表重建 **多对多标签表** `tags` + `stock_tags`（任务 ID `sync:tags`；逐字镜像不改标签名、一股多标签，标签名即主键，`pos` 存股内原序，FK 级联删股；与 concepts/stock_concepts 概念池是两套独立体系；`--status` 对比 JSON sha256 查过期；不挂 maintain）、`maintain.mjs` 统一维护入口（`final_through` 完整性口径落 `scripts/task_runs.json`）、`prune-stocks.mjs` 删除退市股票（`--codes=` 显式列表，默认演练，`--write` 执行，外键级联 K 线/成分）、`sync/kline-history.mjs` 为指定板块/股票补全全历史日K并启用（`sync:kline-history --board=star`，新放开板块用；科创板 2026-12-16 起已全部启用，ST 除外；之后跑 sync:timeshare）。**`timeshare_daily` 2026-10-19 ~ 2026-12-09 段为一次性历史回填**（2026-12-19 用同花顺 1 分钟 K 线重建：241 点/日、昨收按日线 actual−forward 复权差额推除权参考价，与 day/query 行逐分钟比价 0 差异；导入脚本按用户要求已删、数据保留；表带 `idx_timeshare_daily_date` 按日索引，由 sync:timeshare DDL 维护）。

## 必读文档（按任务选读）

| 场景                            | 文档                                                                 |
| ------------------------------- | -------------------------------------------------------------------- |
| 任何 UI 新增/修改（必读）       | `.trae/rules/project_rules.md` → `docs/UI_SPEC.md`（令牌/组件/清单） |
| 架构与机制（SSR/BFF/分时/缓存） | `docs/ARCHITECTURE.md`                                               |
| 目录职责明细                    | `docs/DIRECTORY.md`                                                  |

注：`ARCHITECTURE.md` 中描述的 `[symbol]` 动态路由已不在当前代码中，以 `app/` 实际路由为准。

## 硬性约束（违反即返工）

1. **红涨绿跌**（A 股语义，不可反转）：涨/盈利 = `var(--up)`（红），跌/亏损 = `var(--down)`（绿）；动作色：买入 = `var(--up)`（红）、卖出 = `var(--tb-active)`（品牌蓝，UI_SPEC v2.9 起），与 `lib/chart/constants.ts` 的 K 线配色联动。
2. **样式令牌制**：颜色/圆角/阴影/字族只引用 `globals.css` 顶部设计令牌；`lint:css` 会拦截组件区硬编码 hex、阶外圆角与非令牌字族；新增令牌先在 `docs/UI_SPEC.md` §2 登记。
3. **数值排版**：金额/价格/百分比/股票代码必须 `font-family: var(--font-num)` + `font-variant-numeric: tabular-nums`，数字列右对齐（`.num`）。
4. **图表不参与 SSR**：klinecharts 只能动态 `import()`；服务端渲染外壳（工具栏 + 信息表格）与数据。
5. **CSS 命名空间**：选择器一律 `#app` 前缀；禁止内联样式、新建 CSS 文件、CSS-in-JS。
6. **深浅双主题**：深色 = `#app.dark` 仅切变量值；两主题必须同时验收，正文对比度 ≥ 4.5:1。
7. **交互与文案**：过渡统一 `0.2s ease`（只过渡颜色/阴影/透明度类属性）；图标内联 SVG（禁 emoji）；文案一律 `t('中文|English')`。
8. **UI 优化 ≠ 功能变更**：样式/标记结构调整不得改动业务逻辑、数据流与交互行为。

## 提交

Conventional Commits（commitlint + husky 强制）；pre-commit 对暂存文件自动执行 ESLint / Prettier / stylelint。
