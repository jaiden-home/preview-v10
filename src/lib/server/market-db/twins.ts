import type { DatabaseSync } from 'node:sqlite'
import { computeTwins, pctSeriesFromPoints, TWIN_RULES, type TwinCandidate, type TwinGroup } from '../../radar/twins'
import { TTLCache } from '../cache'
import { getMarketDb, marketDbExists } from './db'

export type { TwinGroup, TwinMember, TwinResult, TwinThresholds } from '../../radar/twins'
export { TWIN_RULES } from '../../radar/twins'

// ==================== 走势趋同数据服务（仅服务端，只读查询） ====================
// 数据源 = timeshare_daily（sync:timeshare 落库的腾讯分时点，本项目唯一自建表）+ kline_daily（量比）
// + stock_concepts（概念）。曲线 / 候选池 / 相似度 / 选组口径全部在 lib/radar/twins（带测试）。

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

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) != null

/** 读取最近（或指定）交易日的走势趋同组；表缺失 / 该日无分时 / 池为空返回 null */
export const loadTwins = (db: DatabaseSync, date?: string | null): TwinGroup | null => {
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
  const result = computeTwins(candidates, TWIN_RULES)
  if (result == null) {
    return null
  }
  return { ...result, date: dateRow.d, final: (dateRow.f ?? 0) >= dateRow.n, thresholds: TWIN_RULES }
}

/** 走势趋同进程内缓存（分时为 EOD 快照 / 盘中快照，5min 复用；SSR 与 API 共享） */
const TWINS_TTL_MS = 5 * 60 * 1000
const twinsCache = new TTLCache<TwinGroup | null>({ maxEntries: 4, defaultTtlMs: TWINS_TTL_MS })

/** 安全读取（库未复制 / 异常返回 null） */
export const loadTwinsSafe = (date?: string | null): TwinGroup | null => {
  if (!marketDbExists()) {
    return null
  }
  try {
    return loadTwins(getMarketDb(), date)
  } catch {
    return null
  }
}

/** 缓存版读取（SSR 首屏与 /api/radar 共用；refresh=true 绕过缓存重算） */
export const getTwins = (refresh = false, date?: string | null): Promise<TwinGroup | null> => {
  const key = `market-db:twins:${date ?? 'latest'}`
  return twinsCache.getOrLoad(
    refresh ? `${key}:${Date.now()}` : key,
    () => Promise.resolve(loadTwinsSafe(date)),
    TWINS_TTL_MS
  )
}
