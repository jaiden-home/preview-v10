# 分时盘中实时落库方案（sync:timeshare-live）

## 背景与目标

- 现状：分时落库走 ifzq `day/query` 逐股（5023 请求/轮，~5 分钟一轮）。
- 目标：盘中**分钟级**全市场分时落库；请求量降 ~98%；收盘终值链路零改动。

## 核心思路

官方分时点本质 = **每分钟末最新价快照**。用 `qt.gtimg.cn` 批量行情（60 只/批，日 K 快照同通道）每分钟采一轮全市场，自拼同格式分时点落库；收盘后 `day/query` 终值覆盖校准。

## 设计

1. **新任务 `sync:timeshare-live`**（常驻进程），现有 `sync:timeshare` 不动。
2. **调度**：交易日 09:30~11:30 / 13:00~15:00，每分钟末（hh:mm:05）触发一轮。
3. **一轮**：84 批 × 60 只，串行 + 300ms 间隔，~40s 完成；qt 现价/累计量/累计额 → `"HHMM 价格 累计量 累计额"`（与 `day/query` 的 bars 同构，`parseTimeShareDay` 直接解析）。
4. **落库**：复用 `timeshare_daily` upsert（`WHERE final=0`），`prev_close` 取 qt 昨收字段。
5. **幂等**：同 HHMM 点已存在则跳过（崩溃/重启续跑）；停牌股（qt 时间戳停走）跳过。
6. **风控**：串行匀速 1.4 QPS；连续空响应/超时 → 熔断冷却 10 分钟；间隔/轮次间隔可配。
7. **收盘闭环**：15:00 后 maintain 的 `sync:timeshare`（day/query）覆盖 `final=1` 终值——现有逻辑原样保留。

## 量级

| 项   | 数值                                |
| ---- | ----------------------------------- |
| 请求 | 240 轮/日 ≈ 2 万请求（QPS 1.4；）   |
| 存储 | 与现口径一致 ~8.5KB/股/日 ≈ 35MB/日 |
| 时效 | 分钟点落地延迟 ≤1 分钟              |

## 改动清单

- `scripts/sync/kline-min-live.mjs`：新任务（复用 `fetchQtQuotes` / `fetchMarketPhase` / upsert）。
- `scripts/task.mjs`：注册 `sync:timeshare-live`。
- 运行：`npm run task -- run sync:timeshare-live` 常驻（本机后台 / docker maintain 容器并行进程）。

## 风险与退路

- 免费接口无 SLA；但 qt 通道为社区开源库每秒轮全市场的常态用法，本方案量级低于其两个数量级，且日 K 快照每日同通道在用。
- 出现风控苗头：`--gap` 放大至 500ms，或降为 2 分钟一轮；熔断兜底不会硬撞。
