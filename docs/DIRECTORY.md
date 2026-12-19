# 目录结构说明

本文档介绍项目每个文件夹的职责与内容。整体架构可参考 [ARCHITECTURE.md](./ARCHITECTURE.md)。

```
stock-sim/
├── .github/
├── .husky/
├── docs/
├── e2e/
├── public/
├── scripts/
├── src/
│   ├── app/
│   ├── components/
│   └── lib/
└── tests/
```

## src/

源码根目录（Next.js `src` 布局），应用代码与仅服务端入口全部收敛于此；`public/`、测试与配置文件按惯例留在仓库根。路径别名 `@/*` 指向 `src/*`。除 `app/`、`components/`、`lib/` 三个子目录外，还包含：

- `proxy.ts`：边界代理（即 Next.js middleware），非法标的路由在边缘直接 404，并为 `/api/*` 注入 `x-request-id` 供日志关联。
- `instrumentation.ts`：服务端插桩入口，按运行时分发（Edge bundle 中 node 分支被摇树移除）。
- `instrumentation-node.ts`：仅 Node 运行时加载，输出启动日志并记录 SIGTERM/SIGINT 优雅停机信号。

### src/app/

Next.js App Router 的应用根目录，包含全部页面路由与 BFF 接口。

- `[symbol]/`：动态标的路由（如 `/sh600519`），`page.tsx` 内通过 `generateMetadata` 注入股票名标题与描述，服务端并行拉取实时快照与初始日 K 直出首屏。
- `api/`：BFF 路由层（Route Handlers），所有上游行情的唯一出口。
  - `kline/`：K 线数据（`symbol, period, from, to` → `{ bars }`，按需向左加载历史）。
  - `timeshare/`：分时数据（当日分钟线 + 昨收基准）。
  - `quote/`：实时快照（名称/现价/昨收 + 基本面估值）。
  - `search/`：标的搜索（6 位代码精确匹配 + smartbox 名称/拼音联想）。
  - `market/`：行情中心总览（`board/sort/dir` 板块榜视图 + `symbols` 自选批量 → `{ indices, ranking, watches }`）。
  - `radar/`：走势趋同分组数据（`GET`：全部组摘要 + 选中组曲线 `RadarTwinsView`；`?scope=abnormal-up|abnormal-down|all` 候选范围（入组门槛固定标准档）、`?group=k` 选中组、`?refresh=1` 绕缓存重算、`?date=` 指定交易日（无数据 404）；聚类按 日期×范围 缓存 5min）。
  - `admin/concepts/`：概念体系管理（`GET` 概念全景，可重复 `?concept=` 附各展开概念成分表（只读，`__unassigned__` = 未分类虚拟键；多开面板各自独立）；`POST` 七写动作 create/update/delete/rename-category/reorder/move/set-member，zod 校验，短生命周期可写连接事务完成；大类顺序仅页面本地 localStorage，不走接口）。
  - `concept-cards/`：概念卡片写接口（`POST { code, concept }`：给 `concept-data/<名称>-<代码>.json` 的「概念」数组追加一项，zod 校验 + 限流，写入串行化 + 临时文件 rename 原子替换，进程缓存原地更新；精确重复返回 `duplicate` 不写盘；`missing` 503 / `not_found` 404 / `invalid_file` 409）。
  - `concept-pool/`：概念池写接口（`POST { action, ... }`：`create` / `rename` / `delete` / `assign`（`concept: null` = 取消关联，每股独占一个概念），zod 校验 + 限流，读改写 `concept-data/concept-pool.json`（串行化 + 临时文件 rename 原子替换，文件结构非法时拒写）；`not_found` 404 / `duplicate`、`invalid_file` 409 / `invalid_params` 400）。
  - `healthz/`：健康检查（`{ status, uptime, timestamp }`，供 Docker HEALTHCHECK 与探活使用）。
- `dashboard/`：行情看板页（原首页终端整体迁移，默认上证指数，服务端直出首屏行情与日 K；支持 `?symbol=` 深链，非法代码回退默认）。
- `market/`：行情中心页（指数概览 + 官方板块榜 + 自选收藏，SSR 直供默认视图 + 客户端 15s 轮询）。
- `radar/`：选股雷达页（SSR 初载走势趋同分组看板 + 时间回溯（默认最新日，`?date=` 回溯已落库交易日）：本地分时数据 timeshare_daily 只读，把个股按走势相似度自动分组、走势相同归一组；UI_SPEC §3.21）。
- `concepts/`：概念卡片页（服务端读仓库根 `concept-data/*.json` 数据集 → `?q=` 关键词 + 可重复 `?concept=` AND 筛选 + `?page=` 分页，每页 100（`CONCEPT_CARDS_PAGE_SIZE`），仅当前页卡片下发客户端；同读 `concept-data/concept-pool.json` 概念池下发（股票名由数据集索引补全）；UI_SPEC §3.19 / §3.20）。
- `trade/`：模拟交易页（客户端虚拟账户 + BFF 行情轮询；支持 `?symbol=` 深链，优先于本地偏好，非法代码回退）。
- `simtrade/`：极速模拟页（历史回放 + 虚拟时钟，账务由 `/api/sim/*` BFF 权威结算）。
- `admin/`：管理命名空间；`admin/simtrade/` 模拟设置页（标的 / 起止日期 / 倍速 / 开始暂停开关）；`admin/concepts/` 概念管理页（概念与大类增删改、组内排序、成分股划转）。
- 根级文件：`layout.tsx`（根布局与 `#app` 命名空间）、`page.tsx`（首页入口页，仅承载行情看板与模拟交易两个入口）、`loading.tsx` / `error.tsx` / `not-found.tsx`（路由级加载、错误与 404 兜底）、`globals.css`（全局样式）。

### src/components/

React UI 组件，按页面域分子目录（`terminal/` 行情终端、`trading/` 模拟交易、`home/` 首页入口、`market/` 行情中心、`radar/` 选股雷达、`concepts/` 概念卡片、`admin/` 管理）：

- `home/HomeLanding.tsx`：首页入口页（行情中心 / 选股雷达 / 行情看板 / 模拟交易 / 极速模拟 / 策略模拟 / 模拟设置 / 概念管理 / 概念卡片入口卡片，独立主题切换）。

- `market/MarketCenter.tsx`：行情中心主组件（指数概览 + 板块榜单 + 自选收藏；搜索下拉、星标、深链看板、15s 轮询内聚于此）。
- `market/StarButton.tsx`：自选星标按钮（行情中心）。

- `radar/RadarCenter.tsx`：选股雷达页壳（/radar，UI_SPEC §3.21）：品牌工具栏 + 范围分段 + 分时日期徽标 + 刷新 + 缺数据引导空态；`TwinsBoard.tsx` 走势趋同分组看板（统计带 + 主题链热度卡 `.radar-threads`（链 × 日期热力矩阵，按当日名次热 / 温 + 点火标记）+ 组切换网格卡片（共同标签平铺前 20 个 + 「+N」溢出小标：stock_tags 多对多标签剔除泛化标签后每股只取一个组内共有标签，无共有回落主概念）+ 卡头「出现最多」跨组标签提及统计 + 选中组分钟曲线叠加图十字光标读数 + 成员票据网格；主题链热度与趋同卡之间的策略选股三卡（v2.144 融合策略页范式，样式复用 `.strategy-*`规则 → 成交记录 → 资产；决策流水带 v2.150 已删）：规则卡 `.radar-pick-rules`（徽章 + 总则 + 三阶段参数表：买入 / 持仓 / 卖出）+ 持仓 / 成交记录 `.radar-picks`（v2.151 交易页记录卡范式：`.trade-tabs` 双标签 + 桌面 `.trade-table` + 移动端 `.trade-list` 回执票据；持仓 = 已买入未到 T+2 收的入选（现价轮询行情），成交记录 = 最近 10 个回测日里已结算（status ok）的入选、每笔成交一行（买入行 / 卖出行）、时间新→旧、当前看板日行高亮，列序 时间 · 方向 · 标的 · 持仓时间（N 天）· 标签 · 组 · 收益；入选名单不再展示）+ 资产 `.strategy-asset.radar-pick-asset`（账户条 + 净值曲线，点击曲线回溯）。

- `admin/ConceptAdmin.tsx`：概念管理页主组件（/admin/concepts，UI_SPEC §3.17）：统计带与工具行单卡 + 大类卡片网格（概念折叠面板，展开查看成分股（只读））+ 新增/编辑弹窗；写操作经 /api/admin/concepts。

- `concepts/ConceptCards.tsx`：概念卡片页主组件（/concepts，UI_SPEC §3.19 / §3.20）：工具栏（内联计数「共 N 只 · 当前 M 只」）+ 概念池模块 `ConceptPoolPanel`（顶部：概念列表卡片 `PoolConceptCard`——展开看个股 / 重命名 / 删除确认，新建行内输入，整体收起记 localStorage；`POST /api/concept-pool`）+ 检索条（150ms 防抖落 URL，`/` 快捷聚焦）+ 已选概念胶囊 + 个股卡片栅格（名称 → 行情看板 / 代码芯片 = 概念池入口按钮（下拉菜单选概念 / 新建 / 取消关联，已关联实底品牌蓝 + 概念名）/ 五色板块徽记 / 行业 / 主业文本行 / 概念（点击筛选，> 14 折叠为前 14 个 + 标签下方「展开 / 收起」按钮；标签行末「添加概念」行内输入，`POST /api/concept-cards` 写回源文件后 `router.refresh()`）/ 推荐 pills / 炒作折叠盒）+ 分页条（仅多页，回车跳页，翻页回顶）；检索与分页由服务端 page 完成。

- `TradingTerminal.tsx`：终端主组件，负责组装工具栏、信息表格与图表挂载点。
- `SymbolPicker.tsx` / `PeriodGroup.tsx`：标的搜索切换与周期（分时/分钟/日/周/月）切换；`PeriodGroup` 支持 `simple` 精简模式（仅日/周/月，交易页图表用）。
- `ChartTools.tsx`：图表工具组（主/副图指标 + 绘图 + 清除绘图），行情页与交易页工具栏共用段，元素 id 可加前缀。
- `IndicatorMenu.tsx` / `IndicatorModal.tsx`：指标选择菜单与指标参数设置弹窗（含 `IndicatorModal.test.tsx` 组件测试）。
- `DrawingMenu.tsx`：绘图工具菜单（11 种画线工具）。
- `InfoTable.tsx`：行情 + 基本面混排信息表格（SSR 直出同源）。
- `ThemeToggle.tsx`：明暗主题切换。
- `useDismiss.ts`：弹窗外点击关闭的通用 Hook。
- `useLocale.ts`：语言钩子（SSR 首帧 zh-CN，挂载后按 `#en-US` hash 校正）。
- `useChartTerminal.ts`：图表终端交互钩子（行情页与交易页共用）：ChartTerminal 生命周期（创建/销毁/换标的/主题）与周期、指标、绘图控件状态。

组件层不直接触碰 klinecharts 实例，图表命令经 `lib/chart/terminal.ts` 的 `ChartTerminal` 控制器下发。

### src/lib/

与框架解耦的核心业务逻辑，按运行环境划分为三部分：

- `chart/`：与环境无关的图表域逻辑（可在 Node 与浏览器复用，纯函数为主）。
  - `terminal.ts`：`ChartTerminal`，klinecharts 命令式控制器，仅客户端实例化。
  - `data-loader.ts`：`DataLoader` 数据加载器（init/forward/backward + 15 秒轮询 + 跨日重载）。
  - `registers.ts`：自定义指标 / 坐标轴注册（TIME、VOL、MA 覆盖、换手率、振幅、百分比轴）。
  - `timeshare.ts`：分时状态机纯函数（点位解析、均价口径、昨收对称区间）。
  - `utils.ts`：时间解析、K 线解析与坏行过滤、周期聚合、市场推断。
  - `info-cells.ts`：信息表格单元格构建（SSR 与客户端共用同一份）。
  - `params.ts`：指标参数弹窗辅助（中英文标签、取值钳制、整型/浮点区分）。
  - `api.ts` / `types.ts` / `constants.ts`：BFF 请求封装、领域类型与常量。
  - `*.test.ts`：上述模块的单元测试（与源码同目录）。
- `server/`：仅服务端使用的模块（不进入客户端 bundle）。
  - `market-service.ts`：行情服务（BFF 路由与页面的唯一入口）：数据源编排、能力降级、SSR 初始数据聚合。
  - `provider/`：数据源抽象层（切换服务商只动此目录）。
    - `types.ts`：`MarketDataProvider` 接口 + `ProviderCapabilities` 能力声明 + `ProviderError`。
    - `registry.ts`：按 `DATA_PROVIDER` 环境变量选择数据源实例（进程内单例）。
    - `periods.ts`：周期兜底计划（原生周期透传，缺口周期基周期拉取 + 本地聚合）。
    - `contract.ts`：provider 契约测试套件（新数据源上线须通过）。
    - `tencent/`：腾讯数据源实现（`http` 传输 / `parse` 协议解析 / `quote`（含批量）·`kline`·`timeshare`·`search`·`ranking` 接口 / `index` 组装与缓存策略）。
  - `market-db/`：行情快照库访问（`db.ts` node:sqlite 只读单例；`radar.ts` 选股雷达完整视图 `getRadarView`（聚类看板 + 策略回测 + 主题链热度，独立模块避免 twins ↔ pick 循环引用）；`pick.ts` 策略回测数据服务——逐个已落库交易日跑 `pickPersistentStocks`（入组池 + 选股结果按 日期×范围 持久化 `dbdata/pick-backtest.json`，gitignore；策略指纹变化全量重算、盘中快照日 5min 重算；某日选股依赖其前 lookback−1 日已持久化的入组池），每请求 1.5s 预算增量回填 + `pending` 客户端轮询，T+1 收益按 kline_daily 读取时解析；`threads.ts` 主题链热度数据服务——读 `concept-data/threads.json`（用户可编辑链定义）+ `stock_tags`（剔泛化）+ `readStoredPools` 已持久化入组池 → `summarizeThreadHeat`，按范围缓存 5min；`twins.ts` 走势趋同数据服务（timeshare_daily 解析 → `lib/radar/twins` 聚类，按 日期×范围 缓存 5min，`twins.smoke.test.ts` 真库冒烟）；`concepts.ts` 概念体系管理域——唯一写入口（短生命周期可写连接 + 事务 + sort normalize），`concepts.test.ts` 内存夹具单测）。
  - `cache.ts`：TTL 缓存（含在途请求去重）。
  - `concept-cards-data.ts`：概念卡片数据集（读仓库根 `concept-data/*.json`（按名排除 `concept-pool.json`），限并发解析 + 规范化 + 检索串预计算，按代码升序，进程内缓存；目录缺失返回 `missing`）。
  - `concept-pool-data.ts`：概念池读写（`concept-data/concept-pool.json`：每次请求直读、结构非法标记 `invalid`；写入 = 串行化 + 纯函数变更 + 临时文件 rename 原子替换，`ConceptPoolWriteError` 携带错误码）。
  - `rate-limit.ts`：按 IP 滑动窗口限流。
  - `schemas.ts` / `env.ts`：zod 接口参数校验与环境变量解析。
  - `api.ts` / `logger.ts`：路由层公共封装与 pino 结构化日志。
- `radar/`：走势趋同纯函数域（环境无关，带测试）——`twins.ts` 腾讯分时点解析 → 分钟涨跌幅曲线 → 候选池（按范围：异动上涨 / 异动下跌 / 全部）→ 相似度 = 最佳时移相关（k-Shape SBD 口径）× 振幅因子 → 平均连接层次聚类（NN-chain + 切树 + 回填 + 修剪；封板股单独成族、族内不乘振幅因子）→ 组与成员按涨幅降序；`RadarTwinsView` 视图模型 SSR 与 /api/radar 共用；`pick.ts` 策略选股「适度强势」纯函数（带测试，p4）：选股池 = 当日入组且非涨停，条件 = 3% ≤ 今日涨幅 < 7% 且 所属组 6~10 只（`PICK_RULES{topN, lookback, closeMin, closeMax, groupMin, groupMax}`），排序 = 贴近 5% → 组规模贴近 8 → 代码取前 5；`poolOfGroups` 产出当日入组池（服务端按日持久化）；回测 `summarizeBacktest`（逐日等权收益复利净值 + 胜率 / 回撤，`PickBacktestView` 随雷达视图下发，策略指纹 `PICK_STRATEGY_KEY`），客户端由视图派生；成交口径 p3 `resolveTrade`（入选次日开盘买 → 再次日收盘卖，一字板放弃，带测试）；缠论简化 `mergeBars/findFractals/buildStrokes/findPivot/chanPosition`（中枢位置仅作展示列，带测试）；`threads.ts` 主题链热度纯函数（带测试）：链定义 `[{name, tags[]}]`（仓库根 `concept-data/threads.json`，13 条链起步，一标签归先定义的链）→ 逐日链内去重只数 / 涨停 / 均涨幅 / 当日名次 / 叶概念前 3（`summarizeThreadHeat`）。
- 根级文件：`fundamental.ts`（基本面展示回溯与信息表格渲染）、`i18n.ts`（中英双语文案，`#en-US` hash 兼容原 SPA）、`watchlist.ts`（自选收藏 localStorage 存取，行情中心使用）、`concepts.ts`（概念管理视图类型（环境无关，两端共用）——全景/概念行/大类分组/成分行 + 写动作结构，/admin/concepts 与 /api/admin/concepts 共用）、`concept-cards.ts`（概念卡片视图类型域（环境无关，两端共用，带测试）——个股 JSON 规范化 / 全字段检索串 / 关键词 + 概念 AND 过滤 / 已入概念池个股后置排序 / 分页钳制 / URL 构造，/concepts 服务端与客户端共用）、`concept-pool.ts`（概念池纯函数域（环境无关，两端共用，带测试）——文件解析 / 序列化、create / rename / delete / assign（每股独占一个概念）、视图模型（股票名补全）+ 代码 → 概念索引）。

## scripts/

market.db 数据维护任务系统（node:sqlite 直连，应用侧只读、写入只在此处；快照/日历=**腾讯源**与 BFF provider/tencent 同上游同解析口径，漏跑补数=**新浪源**单股全历史日K，market 项目同款）：

- `task.mjs`：任务注册表与统一入口（`npm run task -- run <任务ID>`）。
- `lib/`：`db.mjs`（连接 dbdata/market.db，WAL + busy_timeout + 任务状态文件 scripts/task_runs.json；不建表，例外：`timeshare_daily` 由 sync:timeshare 增量自建、`tags` / `stock_tags` 由 sync:tags 整表重建）、`http.mjs`（UA 统一 + 退避重试 + GBK 文本）、`tencent.mjs`（市场状态 sh000001 时间戳 / 交易日历 / qt 批量实时行情 / day/query 分时）、`sina.mjs`（单股全历史不复权日K，补数专用，独立风险池避开腾讯 fqkline 风控）。
- `sync/kline-daily.mjs`：`kline_daily` 日 K 同步——自动补漏跑交易日（逐股回填终值，串行/断点/熔断）+ 当日实时/终值快照（qt 批量，仅写时间戳=今日的行；成交量量纲按成交额校验自动判定——主板/创业板 [36] 为手 ×100，科创板已是股不乘，`quoteToRow` 带 `kline-daily.test.ts` 单测）；任意时刻可跑，upsert 幂等；`--status` 查看数据完整性。
- `sync/kline-min.mjs`（任务 ID `sync:timeshare`）：`timeshare_daily` 分时图落库——腾讯 `day/query`（与 BFF `provider/tencent/timeshare.ts` 同接口），一次返回最近 5 个交易日逐分钟分时点，逐股拉取（有界并发 + 熔断 + 末尾重试）逐日 upsert：已是终值的行不覆盖，盘中快照行收盘后重跑覆盖为终值；无数据代码跳过；`--status` 查看完整性。`date` 参数上游无效，故只做"从现在起"的增量保存、不回补更早历史；`bars` 存腾讯原始分时点字符串 JSON（读取时用 `parseTimeShareDay` 同口径解析），`prev_close` 存 payload prec，当日 OHLC 取 `kline_daily` 同日行。
- `sync/concepts.mjs`：按 `concept-data/concept-pool.json` 重建 `concepts` + `stock_concepts`（一股一概念；同名概念沿用现大类与相对序，新概念归 `--category`（默认「概念池」），`--fresh` 忽略现大类全部按池序重排；不在 stocks 表的代码跳过；移除概念级联清除成分归类）。
- `sync/tags.mjs`（任务 ID `sync:tags`）：按 `concept-data/concept-index.json` 整表重建多对多标签表 `tags`（标签维表，name 主键，`category` 预留标签类型暂 NULL）+ `stock_tags`（成分表，PK code+tag_name，`pos` = 股内原序，FK stocks/tags 级联删除，索引 (tag_name, code) 反查）。入库口径逐字镜像（不改写不合并标签名，清洗只在 JSON 层做）；不在 stocks 表的代码跳过且不产生孤儿标签；事务内 DROP + CREATE，结构以脚本 DDL 为准；`source_sha256` 落 `scripts/task_runs.json`，`--status` 据此提示 JSON 是否已更新。与 `concepts` / `stock_concepts`（概念池，一股一概念）是两套独立体系；不挂 maintain。
- `maintain.mjs`：统一维护入口（顺序执行 kline-daily → timeshare 两同步；数据完整性以 `final_through` 口径落 `scripts/task_runs.json`——盘中跑为快照，收盘后重跑覆盖终值）。
- `prune-stocks.mjs`：删除退市股票（`--codes=` 显式列表，退市无法从库内稳定自证；默认演练只打印目标与级联规模，`--write` 单事务删除并外键级联 kline_daily / stock_concepts / timeshare_daily / stock_tags；启用中的股票拒绝删除；不碰概念池）。
- `sync/kline-history.mjs`（`sync:kline-history`）：为指定板块 / 股票补全全历史日K并启用——`--board=star` 默认、`--codes=` 显式、`--dry` 演练；新浪全历史日K只写库内尚无的日期行（幂等、不覆盖既有行），ST 固定不动；2026-12-16 用于放开科创板（605 只）；之后跑 `sync:timeshare`（补最近 5 日分时）。

## tests/

跨模块集成测试（Vitest + Testing Library + jsdom）：

- `setup.ts`：测试环境全局设置（mock、匹配器等）。
- `terminal.test.ts`：`ChartTerminal` 集成测试（mock klinecharts，覆盖初始化顺序、A 股配色、分时状态机、主题重应用、destroy 释放等）。

## e2e/

Playwright 端到端冒烟测试：

- `home.spec.ts`：SSR HTML 断言、水合出 canvas、动态路由标题、404、健康检查、BFF 参数校验。

## public/

静态资源目录，直接按根路径对外服务，当前仅含 `logo.svg`。

## docs/

项目文档：

- `ARCHITECTURE.md`：架构设计说明。
- `DIRECTORY.md`：本文档（目录结构说明）。

## .github/

GitHub 配置：

- `workflows/ci.yml`：CI 流水线，依次执行 `quality`（format/lint/typecheck/unit）→ `e2e`（构建 + Playwright）→ `docker`（main 分支构建镜像）。

## .husky/

Git Hooks（由 husky 管理，配合 lint-staged 与 commitlint）：

- `pre-commit`：提交前对暂存文件执行 ESLint + Prettier。
- `commit-msg`：提交信息符合 Conventional Commits 规范。
