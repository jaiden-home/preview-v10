import type { KLineData } from 'klinecharts'
import type { BPointParams } from '../strategy/types'
import { dailySignals } from '../trading/signal'
import type { RadarRow, RadarSignalKind } from './types'

// ==================== 选股雷达纯函数域（环境无关，带测试） ====================
// 逐股信号提取（B 点 / 半年新高 / 涨幅 / 均线比）与行级筛选排序；库读取与概念榜单在 lib/server/market-db/radar.ts。

/** 半年新高回看根数（≈ 120 个交易日，同 lib/trading/signal 的 S4 高点口径） */
export const HALF_YEAR_BARS = 120

/** 雷达输入日 K（升序；tradeDate 为 YYYY-MM-DD 本地日） */
export interface RadarBar {
  tradeDate: string
  open: number
  high: number
  low: number
  close: number
  volume: number | null
}

/** 单股扫描结果（当日无 K 线 = null，停牌不参与） */
export interface StockScan {
  bPoint: boolean
  newHigh: boolean
  pct: number | null
  close: number
  maRatio: number | null
}

const tsOf = (d: string): number => new Date(`${d}T00:00:00`).getTime()

/** 板别涨停幅度（%）：创业板 / 科创板 20，其余（主板）10 */
export const limitUpThreshold = (board: string): number => (board === 'gem' || board === 'star' ? 20 : 10)

/** 涨停判定：与昨收比达板别上限（容差 0.05，同选股中心 / 策略口径） */
export const isLimitUp = (pct: number | null, board: string): boolean =>
  pct != null && pct >= limitUpThreshold(board) - 0.05

/**
 * 单股扫描：在截至 date 的升序日 K 上提取当日信号。
 * - B 点：lib/trading/signal 的 B/S 成对口径（参数 = 当前执行版本 bPoint），仅取 tradeDate ≥ signalFrom
 *   的子序列求值（与策略页同一预热起点即同一配对态），配对自 pairingStart 起（起点前的强涨不开仓），
 *   仅检查当日是否落一枚 buy；
 * - 新高：当日最高价严格高于前 120 根日 K 的全部最高价（不足 120 根不判定）；
 * - 均线比：MA30 ÷ MA60（不足 60 根 = null）；涨幅基准 = 该股上一根收盘（首根 = null）。
 */
export const scanStock = (
  bars: RadarBar[],
  date: string,
  bPoint: BPointParams,
  pairingStart: string,
  signalFrom: string = bars[0]?.tradeDate ?? date
): StockScan | null => {
  const i = bars.findIndex((b) => b.tradeDate === date)
  const bar = bars[i]
  if (bar == null) {
    return null
  }
  const prev = i > 0 ? bars[i - 1] : null
  const pct = prev != null && prev.close > 0 ? (bar.close / prev.close - 1) * 100 : null

  let maRatio: number | null = null
  if (i >= 59) {
    let sum30 = 0
    let sum60 = 0
    for (let k = i - 59; k <= i; k++) {
      const close = bars[k]!.close
      sum60 += close
      if (k >= i - 29) {
        sum30 += close
      }
    }
    const ma60 = sum60 / 60
    if (ma60 > 0) {
      maRatio = sum30 / 30 / ma60
    }
  }

  let newHigh = false
  if (i >= HALF_YEAR_BARS) {
    newHigh = true
    for (let k = i - HALF_YEAR_BARS; k < i; k++) {
      if (bars[k]!.high >= bar.high) {
        newHigh = false
        break
      }
    }
  }

  const from = signalFrom > bars[0]!.tradeDate ? signalFrom : bars[0]!.tradeDate
  const start = pairingStart > from ? pairingStart : from
  const target = tsOf(date)
  const kline: KLineData[] = []
  for (const b of bars) {
    if (b.tradeDate >= from) {
      kline.push({
        timestamp: tsOf(b.tradeDate),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume ?? undefined
      })
    }
  }
  const bPointHit = dailySignals(kline, start, bPoint).some((p) => p.signal === 'buy' && p.timestamp === target)

  return { bPoint: bPointHit, newHigh, pct, close: bar.close, maRatio }
}

/** 行命中信号种类（展示序：策略候选 → B 点 → 新高 → 涨停） */
export const RADAR_SIGNAL_ORDER: RadarSignalKind[] = ['candidate', 'bpoint', 'newhigh', 'limitup']

export const radarSignalKinds = (row: RadarRow): RadarSignalKind[] =>
  RADAR_SIGNAL_ORDER.filter((k) =>
    k === 'candidate' ? row.candidate : k === 'bpoint' ? row.bPoint : k === 'newhigh' ? row.newHigh : row.limitUp
  )

/** 默认排序优先级（候选 0 → B 点 1 → 新高 2 → 仅涨停 3） */
const priorityOf = (row: RadarRow): number => (row.candidate ? 0 : row.bPoint ? 1 : row.newHigh ? 2 : 3)

export type RadarFilter = 'all' | RadarSignalKind

/** 行筛选：信号种类（bpoint 含候选）+ 关键词（代码 / 名称 / 概念 / 大类，忽略大小写） */
export const filterRadarRows = (rows: RadarRow[], filter: RadarFilter, query: string): RadarRow[] => {
  const kw = query.trim().toLowerCase()
  return rows.filter((r) => {
    const hitSignal =
      filter === 'all' ||
      (filter === 'bpoint'
        ? r.bPoint
        : filter === 'newhigh'
          ? r.newHigh
          : filter === 'limitup'
            ? r.limitUp
            : r.candidate)
    if (!hitSignal) {
      return false
    }
    return (
      kw === '' ||
      r.code.includes(kw) ||
      r.name.toLowerCase().includes(kw) ||
      (r.concept?.toLowerCase().includes(kw) ?? false) ||
      (r.category?.toLowerCase().includes(kw) ?? false)
    )
  })
}

export type RadarSortKey = 'pct' | 'maRatio' | 'dayRank'
export type RadarSort = { key: RadarSortKey; dir: 'desc' | 'asc' } | null

/** 首次点击排序方向：名次越小越靠前（升序），其余数值大者在前（降序） */
export const radarFirstDir = (key: RadarSortKey): 'desc' | 'asc' => (key === 'dayRank' ? 'asc' : 'desc')

/** 行排序：sort = null 按默认优先级（信号强度 → 涨幅降序 → 代码），否则按指定列（null 值排末尾） */
export const sortRadarRows = (rows: RadarRow[], sort: RadarSort): RadarRow[] => {
  if (sort == null) {
    return rows.slice().sort((a, b) => priorityOf(a) - priorityOf(b) || b.pct - a.pct || a.code.localeCompare(b.code))
  }
  const sign = sort.dir === 'desc' ? -1 : 1
  return rows.slice().sort((a, b) => {
    const va = a[sort.key]
    const vb = b[sort.key]
    if (va == null && vb == null) {
      return a.code.localeCompare(b.code)
    }
    if (va == null) {
      return 1 // null 恒排末尾，不随方向翻转
    }
    if (vb == null) {
      return -1
    }
    return sign * (va - vb) || a.code.localeCompare(b.code)
  })
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** YYYY-MM-DD 且为真实日历日期（往返校验，拦截 02-30 类越界）；非法 → null */
export const parseRadarDate = (input?: string | null): string | null => {
  if (input == null || !ISO_DATE_RE.test(input)) {
    return null
  }
  const dt = new Date(`${input}T00:00:00Z`)
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== Number(input.slice(0, 4)) ||
    dt.getUTCMonth() !== Number(input.slice(5, 7)) - 1 ||
    dt.getUTCDate() !== Number(input.slice(8, 10))
  ) {
    return null
  }
  return input
}
