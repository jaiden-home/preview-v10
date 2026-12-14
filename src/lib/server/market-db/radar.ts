import type { DatabaseSync } from 'node:sqlite'
import type { RadarData, RadarFetchResult, RadarRow } from '../../radar/types'
import { isLimitUp, parseRadarDate, scanStock, sortRadarRows, type RadarBar } from '../../radar/radar'
import { TTLCache } from '../cache'
import { getMarketDb, marketDbExists } from './db'
import { ACTIVE_VERSION } from './strategy'

// ==================== 选股雷达数据服务（仅服务端，只读查询） ====================
// 按单一交易日扫描全部启用股：B 点（当前执行策略版本的 B/S 成对口径）/ 创半年新高 / 涨停，
// 并标注所属概念的日榜名次与周榜连升状态，命中「B 点 + 版本涨幅带 + 板块连升」者为策略候选。
// 概念榜单 / 周榜连升口径镜像 strategy.ts（rankAt / riseInfoOf），支持任意历史交易日回溯。

/** 回看窗口（自然日）：MA90 + 半年新高 120 根 + 周榜快照余量 */
const LOOKBACK_DAYS = 365
/** B/S 求值预热起点（自然日，同 strategy.ts WARM_DAYS）：策略窗口内与策略页同一子序列 → 同一配对态 */
const SIGNAL_WARM_DAYS = 160
/** 最新日缓存（随快照库追加刷新）；历史日为既成事实，缓存一天 */
const LATEST_TTL_MS = 5 * 60 * 1000
const HISTORY_TTL_MS = 24 * 60 * 60 * 1000

const shiftDate = (d: string, days: number): string => {
  const dt = new Date(`${d}T00:00:00`)
  dt.setDate(dt.getDate() + days)
  const p = (x: number): string => `${x}`.padStart(2, '0')
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())}`
}

const hasTable = (db: DatabaseSync, name: string): boolean =>
  db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) != null

/** 升序日 K 上按日期二分查收盘（停牌 / 越界 = null） */
const closeOn = (bars: RadarBar[], date: string): number | null => {
  let lo = 0
  let hi = bars.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const b = bars[mid]!
    if (b.tradeDate === date) {
      return b.close
    }
    if (b.tradeDate < date) {
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return null
}

/** 计算某交易日的雷达（表缺失 / 库空 = missing；指定日期库内无 K 线 = not_trading_day） */
export const loadRadar = (db: DatabaseSync, dateInput?: string | null): RadarFetchResult => {
  if (!hasTable(db, 'kline_daily') || !hasTable(db, 'stock_concepts')) {
    return { ok: false, reason: 'missing' }
  }
  const latest = (db.prepare('SELECT MAX(trade_date) d FROM kline_daily').get() as { d: string | null } | undefined)?.d
  if (latest == null) {
    return { ok: false, reason: 'missing' }
  }
  const requested = parseRadarDate(dateInput)
  const date = requested ?? latest
  if (requested != null && db.prepare('SELECT 1 FROM kline_daily WHERE trade_date = ? LIMIT 1').get(date) == null) {
    return { ok: false, reason: 'not_trading_day' }
  }
  const prev = (
    db.prepare('SELECT MAX(trade_date) d FROM kline_daily WHERE trade_date < ?').get(date) as { d: string | null }
  ).d
  const next = (
    db.prepare('SELECT MIN(trade_date) d FROM kline_daily WHERE trade_date > ?').get(date) as { d: string | null }
  ).d
  const baseAt = (cut: string): string | null =>
    (db.prepare('SELECT MAX(trade_date) d FROM kline_daily WHERE trade_date <= ?').get(cut) as { d: string | null }).d

  // 窗口与 B/S 配对起点：策略窗口内与策略页同一起点（同一配对态），更早历史自窗口起点起算
  const def = ACTIVE_VERSION
  const P = def.params
  const windowStart = shiftDate(date, -LOOKBACK_DAYS)
  const inStrategy = def.start <= date
  const pairingStart = inStrategy ? def.start : windowStart
  const signalFrom = inStrategy ? shiftDate(def.start, -SIGNAL_WARM_DAYS) : windowStart

  // 启用股与概念归属（一股一概念）
  interface StockMeta {
    code: string
    name: string
    exchange: string
    board: string
  }
  const stocks = db
    .prepare('SELECT code, name, exchange, board FROM stocks WHERE enabled = 1')
    .all() as unknown as StockMeta[]
  const conceptOf = new Map<string, { concept: string; category: string }>()
  for (const r of db
    .prepare(
      `SELECT sc.code, sc.concept_name, c.category FROM stock_concepts sc
       JOIN concepts c ON c.name = sc.concept_name
       JOIN stocks s ON s.code = sc.code AND s.enabled = 1`
    )
    .all() as unknown as Array<{ code: string; concept_name: string; category: string }>) {
    conceptOf.set(r.code, { concept: r.concept_name, category: r.category })
  }
  const membersOf = new Map<string, string[]>()
  for (const [code, c] of conceptOf) {
    membersOf.set(c.concept, [...(membersOf.get(c.concept) ?? []), code])
  }

  // 窗口内日 K（升序，按股分组）
  const barsOf = new Map<string, RadarBar[]>()
  const barRows = db
    .prepare(
      `SELECT code, trade_date, open, high, low, close, volume FROM kline_daily
       WHERE trade_date >= ? AND trade_date <= ? AND code IN (SELECT code FROM stocks WHERE enabled = 1)
       ORDER BY code, trade_date`
    )
    .all(windowStart, date) as unknown as Array<{
    code: string
    trade_date: string
    open: number
    high: number
    low: number
    close: number
    volume: number | null
  }>
  for (const r of barRows) {
    const list = barsOf.get(r.code)
    const bar: RadarBar = {
      tradeDate: r.trade_date,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume
    }
    if (list != null) {
      list.push(bar)
    } else {
      barsOf.set(r.code, [bar])
    }
  }

  // 逐股扫描
  interface Partial {
    code: string
    name: string
    exchange: string
    concept: string | null
    category: string | null
    price: number
    pct: number | null
    maRatio: number | null
    bPoint: boolean
    newHigh: boolean
    limitUp: boolean
  }
  const partials: Partial[] = []
  let scanned = 0
  for (const s of stocks) {
    const bars = barsOf.get(s.code)
    if (bars == null) {
      continue
    }
    const scan = scanStock(bars, date, P.bPoint, pairingStart, signalFrom)
    if (scan == null) {
      continue
    }
    scanned++
    const limitUp = isLimitUp(scan.pct, s.board)
    if (!scan.bPoint && !scan.newHigh && !limitUp) {
      continue
    }
    const c = conceptOf.get(s.code)
    partials.push({
      code: s.code,
      name: s.name,
      exchange: s.exchange,
      concept: c?.concept ?? null,
      category: c?.category ?? null,
      price: scan.close,
      pct: scan.pct,
      maRatio: scan.maRatio,
      bPoint: scan.bPoint,
      newHigh: scan.newHigh,
      limitUp
    })
  }

  // 概念榜单（镜像 strategy.ts：day = vs 上一交易日；week = vs 7 自然日前最近交易日；等权均值）
  const rankMemo = new Map<string, Array<[string, number]>>()
  const rankAt = (d: string, kind: 'day' | 'week'): Array<[string, number]> => {
    const key = `${kind}:${d}`
    const hit = rankMemo.get(key)
    if (hit != null) {
      return hit
    }
    const base = kind === 'day' ? baseAt(shiftDate(d, -1)) : baseAt(shiftDate(d, -7))
    const arr: Array<[string, number]> = []
    if (base != null) {
      for (const [concept, members] of membersOf) {
        let n = 0
        let sum = 0
        for (const code of members) {
          const bars = barsOf.get(code)
          if (bars == null) {
            continue
          }
          const c = closeOn(bars, d)
          const p = closeOn(bars, base)
          if (c != null && p != null && p > 0) {
            sum += (c / p - 1) * 100
            n++
          }
        }
        if (n > 0) {
          arr.push([concept, sum / n])
        }
      }
      arr.sort((a, b) => b[1] - a[1])
    }
    rankMemo.set(key, arr)
    return arr
  }
  const rankOfMemo = new Map<string, Map<string, number>>()
  const rankOf = (d: string, kind: 'day' | 'week'): Map<string, number> => {
    const key = `${kind}:${d}`
    let m = rankOfMemo.get(key)
    if (m == null) {
      m = new Map(rankAt(d, kind).map(([c], i) => [c, i + 1]))
      rankOfMemo.set(key, m)
    }
    return m
  }
  const dayRank = rankOf(date, 'day')
  const weekRankPrevDay = prev != null ? rankOf(prev, 'week') : null
  // 日榜前 walkN 的周榜连升状态（快照：本周 / 上周 / 两周前；rising 含「今日较昨日上升」）
  const riseMap = new Map<string, { rising: boolean; chain: string }>()
  for (const [concept] of rankAt(date, 'day').slice(0, P.walkN)) {
    const rs: Array<number | null> = []
    for (let k = 0; k < P.weeks; k++) {
      const dk = k === 0 ? date : baseAt(shiftDate(date, -7 * k))
      rs.push(dk != null ? (rankOf(dk, 'week').get(concept) ?? null) : null)
    }
    const rD = weekRankPrevDay?.get(concept) ?? null
    const rising =
      rs.every((x) => x != null) &&
      rD != null &&
      (rs[0] as number) < rD &&
      rs.every((x, k) => k === 0 || (x as number) > (rs[k - 1] as number))
    riseMap.set(concept, {
      rising,
      chain: [...rs]
        .reverse()
        .map((x) => x ?? '?')
        .join('→')
    })
  }

  // 组装行：策略候选 = B 点 + 版本涨幅带 + 所属概念在日榜前 walkN 且周榜连升
  const rows: RadarRow[] = partials.map((p) => {
    const rise = p.concept != null ? riseMap.get(p.concept) : undefined
    const pct = p.pct
    return {
      code: p.code,
      name: p.name,
      exchange: p.exchange,
      concept: p.concept,
      category: p.category,
      price: p.price,
      pct: pct ?? 0,
      maRatio: p.maRatio,
      bPoint: p.bPoint,
      newHigh: p.newHigh,
      limitUp: p.limitUp,
      candidate: p.bPoint && pct != null && pct > P.pctLo && pct < P.pctHi && rise != null && rise.rising,
      dayRank: p.concept != null ? (dayRank.get(p.concept) ?? null) : null,
      rising: rise?.rising ?? false,
      chain: rise?.chain ?? null
    }
  })

  const sorted = sortRadarRows(rows, null)
  const count = (pick: (r: RadarRow) => boolean): number => sorted.filter(pick).length
  const data: RadarData = {
    meta: {
      date,
      prev,
      next,
      latest,
      stocks: scanned,
      bPoint: count((r) => r.bPoint),
      newHigh: count((r) => r.newHigh),
      limitUp: count((r) => r.limitUp),
      candidate: count((r) => r.candidate),
      version: def.id,
      versionLabel: def.label,
      walkN: P.walkN,
      pctLo: P.pctLo,
      pctHi: P.pctHi
    },
    rows: sorted
  }
  return { ok: true, data }
}

const radarCache = new TTLCache<RadarData>({ maxEntries: 16, defaultTtlMs: LATEST_TTL_MS })

/** 最新交易日（库未就绪 / 空表 = null） */
const latestTradeDate = (db: DatabaseSync): string | null =>
  (db.prepare('SELECT MAX(trade_date) d FROM kline_daily').get() as { d: string | null } | undefined)?.d ?? null

/** 安全读取（库未复制 / 异常 → missing） */
const loadRadarSafe = (date?: string | null): RadarFetchResult => {
  if (!marketDbExists()) {
    return { ok: false, reason: 'missing' }
  }
  try {
    return loadRadar(getMarketDb(), date)
  } catch {
    return { ok: false, reason: 'missing' }
  }
}

/** 缓存版读取（SSR 首屏与 /api/radar 共用）：最新日 5min、历史日 24h；refresh=true 绕过缓存重算（冷算约数秒） */
export const getRadar = (date?: string | null, refresh = false): Promise<RadarFetchResult> => {
  if (!marketDbExists()) {
    return Promise.resolve({ ok: false, reason: 'missing' })
  }
  const latest = latestTradeDate(getMarketDb())
  const keyDate = parseRadarDate(date) ?? latest ?? 'latest'
  const key = refresh ? `market-db:radar:${keyDate}:${Date.now()}` : `market-db:radar:${keyDate}`
  const hit = radarCache.get(key)
  if (hit !== undefined) {
    return Promise.resolve({ ok: true, data: hit })
  }
  const result = loadRadarSafe(date)
  if (result.ok) {
    radarCache.set(key, result.data, keyDate === latest ? LATEST_TTL_MS : HISTORY_TTL_MS)
  }
  return Promise.resolve(result)
}
