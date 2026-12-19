import type { DatabaseSync } from 'node:sqlite'
import {
  clusterCurves,
  computeTwins,
  pctSeriesFromPoints,
  TWIN_CLUSTER_RULES,
  TWIN_RULES,
  type RadarTwinsView,
  type TwinCandidate,
  type TwinClusterResult,
  type TwinClusterRules,
  type TwinScope
} from '../../radar/twins'
import type { PickBacktestView } from '../../radar/pick'
import { TTLCache } from '../cache'
import { getMarketDb, marketDbExists } from './db'

export type {
  RadarTwinsView,
  TwinCluster,
  TwinClusterResult,
  TwinClusterRules,
  TwinMember,
  TwinMemberCurve,
  TwinScope,
  TwinThresholds
} from '../../radar/twins'
export { TWIN_CLUSTER_RULES, TWIN_RULES } from '../../radar/twins'

// ==================== 走势趋同数据服务（仅服务端，只读查询） ====================
// 数据源 = timeshare_daily（sync:timeshare 落库的腾讯分时点，本项目唯一自建表）+ kline_daily（量比）
// + stock_concepts（成员主概念，供概念提及统计卡与共同标签兜底）+ stock_tags（多对多标签，供组卡片共同标签）。曲线 / 候选池 / 相似度 / 聚类口径全部在 lib/radar/twins（带测试）。
// 两级视图：聚类结果（全部组的成员指标，无曲线）按 scope 缓存 5min；曲线只按选中组随请求装配。

interface RawRow {
  code: string
  name: string
  prev_close: number | null
  bars: string
  concept: string | null
  vol: number | null
  vol5: number | null
}

interface DateRow {
  d: string | null
  n: number
  f: number | null
}

/** 一次聚类计算（按 scope 缓存；rows 保留曲线供按组装配） */
export interface TwinsComputation {
  date: string
  /** 库内最新分时交易日（无论是否回溯都带上，供日期选择器 max 与「回到最新」） */
  latestDate: string
  /** 库内最早分时交易日（日期选择器 min） */
  earliestDate: string
  /** true = 收盘终值；false = 盘中快照 */
  final: boolean
  scope: TwinScope
  rules: TwinClusterRules
  result: TwinClusterResult
  rows: TwinCandidate[]
}

/** /api/radar 与 SSR 共用的视图模型见 lib/radar/twins.ts 的 RadarTwinsView（环境无关，客户端 fetch 封装只做类型引用） */

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) != null

/** 多对多标签表（stock_tags）整表载入为 code → 标签名列表（按 pos 保持股内原序：主概念在前，供同数 tie-break）；表缺失 → 空表（组共同标签全部回落成员主概念） */
const loadTagsByCode = (db: DatabaseSync): Map<string, string[]> => {
  const map = new Map<string, string[]>()
  if (!hasTable(db, 'stock_tags')) {
    return map
  }
  const rows = db.prepare('SELECT code, tag_name name FROM stock_tags ORDER BY code, pos').all() as unknown as {
    code: string
    name: string
  }[]
  for (const r of rows) {
    const list = map.get(r.code)
    if (list) list.push(r.name)
    else map.set(r.code, [r.name])
  }
  return map
}

/** 读取最近（或指定）交易日的分时并聚类（规则固定 TWIN_CLUSTER_RULES）；表缺失 / 该日无分时返回 null */
export const loadTwins = (db: DatabaseSync, scope: TwinScope, date?: string | null): TwinsComputation | null => {
  if (!hasTable(db, 'timeshare_daily') || !hasTable(db, 'kline_daily')) {
    return null
  }
  const dateRow = (
    date != null
      ? db.prepare('SELECT trade_date d, COUNT(*) n, SUM(final) f FROM timeshare_daily WHERE trade_date = ?').get(date)
      : db
          .prepare(
            'SELECT trade_date d, COUNT(*) n, SUM(final) f FROM timeshare_daily WHERE trade_date = (SELECT MAX(trade_date) FROM timeshare_daily)'
          )
          .get()
  ) as DateRow | undefined
  if (dateRow == null || dateRow.d == null || dateRow.n === 0) {
    return null
  }
  const range = db.prepare('SELECT MIN(trade_date) lo, MAX(trade_date) hi FROM timeshare_daily').get() as
    { lo: string | null; hi: string | null } | undefined
  const latestDate = range?.hi ?? dateRow.d
  const earliestDate = range?.lo ?? dateRow.d
  const rows = db
    .prepare(
      `SELECT t.code, s.name, t.prev_close, t.bars,
              (SELECT sc.concept_name FROM stock_concepts sc WHERE sc.code = t.code) concept,
              (SELECT k.volume FROM kline_daily k WHERE k.code = t.code AND k.trade_date = t.trade_date) vol,
              (SELECT AVG(k.volume) FROM (SELECT volume FROM kline_daily k WHERE k.code = t.code AND k.trade_date < t.trade_date ORDER BY trade_date DESC LIMIT 5) k) vol5
         FROM timeshare_daily t JOIN stocks s ON s.code = t.code
        WHERE t.trade_date = ? AND s.enabled = 1`
    )
    .all(dateRow.d) as unknown as RawRow[]
  const candidates: TwinCandidate[] = []
  for (const r of rows) {
    if (r.prev_close == null || r.bars == null) {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(r.bars)
    } catch {
      continue
    }
    if (!Array.isArray(parsed)) {
      continue
    }
    const series = pctSeriesFromPoints(
      parsed.filter((p): p is string => typeof p === 'string'),
      r.prev_close
    )
    if (series == null) {
      continue
    }
    const volRatio = r.vol != null && r.vol5 != null && r.vol5 > 0 ? r.vol / r.vol5 : null
    candidates.push({
      code: r.code,
      name: r.name,
      concept: r.concept,
      volRatio,
      prevClose: r.prev_close,
      s: series.s,
      lastIdx: series.lastIdx
    })
  }
  const result = computeTwins(candidates, scope, TWIN_RULES, TWIN_CLUSTER_RULES, {
    tags: candidates.length > 0 ? loadTagsByCode(db) : undefined
  })
  if (result == null) {
    return null
  }
  return {
    date: dateRow.d,
    latestDate,
    earliestDate,
    final: (dateRow.f ?? 0) >= dateRow.n,
    scope,
    rules: TWIN_CLUSTER_RULES,
    result,
    rows: candidates
  }
}

/** 从聚类结果装配视图（选中组越界时回落到第 0 组；无组时 selected 为空）；backtest 由 getRadarView 附加（纯聚类视图为 null） */
export const buildTwinsView = (
  comp: TwinsComputation,
  groupIndex: number,
  backtest: PickBacktestView | null = null
): RadarTwinsView => {
  const { result, rows } = comp
  const index = result.groups.length === 0 ? -1 : Math.min(Math.max(0, groupIndex), result.groups.length - 1)
  const cluster = index >= 0 ? result.groups[index] : undefined
  return {
    ...result,
    date: comp.date,
    latestDate: comp.latestDate,
    earliestDate: comp.earliestDate,
    final: comp.final,
    scope: comp.scope,
    thresholds: TWIN_RULES,
    rules: comp.rules,
    selected: { index, members: cluster ? clusterCurves(rows, result.length, cluster) : [] },
    backtest,
    threads: null
  }
}

/** 走势趋同进程内缓存（分时为 EOD 快照 / 盘中快照，按 日期×范围 缓存 5min；SSR 与 API 共享） */
const TWINS_TTL_MS = 5 * 60 * 1000
const twinsCache = new TTLCache<TwinsComputation | null>({ maxEntries: 8, defaultTtlMs: TWINS_TTL_MS })

export interface TwinsQuery {
  scope: TwinScope
  group: number
  refresh?: boolean
  date?: string | null
}

/** 安全读取（库未复制 / 异常返回 null） */
export const loadTwinsSafe = (scope: TwinScope, date?: string | null): TwinsComputation | null => {
  if (!marketDbExists()) {
    return null
  }
  try {
    return loadTwins(getMarketDb(), scope, date)
  } catch {
    return null
  }
}

/** 库内最早已落库分时交易日（雷达页默认回溯日；库缺失 / 表空 → null，页面回落最新） */
export const getEarliestTimeshareDate = (): string | null => {
  if (!marketDbExists()) {
    return null
  }
  try {
    const row = getMarketDb().prepare('SELECT MIN(trade_date) d FROM timeshare_daily').get() as
      { d: string | null } | undefined
    return row?.d ?? null
  } catch {
    return null
  }
}

/** 缓存版视图（SSR 首屏与 /api/radar 共用；refresh=true 绕过缓存重算） */
export const getTwinsView = ({ scope, group, refresh = false, date }: TwinsQuery): Promise<RadarTwinsView | null> => {
  const key = `market-db:twins:${date ?? 'latest'}:${scope}`
  return twinsCache
    .getOrLoad(refresh ? `${key}:${Date.now()}` : key, () => Promise.resolve(loadTwinsSafe(scope, date)), TWINS_TTL_MS)
    .then((comp) => (comp == null ? null : buildTwinsView(comp, group)))
}
