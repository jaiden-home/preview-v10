// ==================== 走势趋同（选股雷达）纯函数域 ====================
// 环境无关（服务端计算 + 测试共用，禁止引入 node:sqlite）。
// 口径：
//   ① 曲线 = 相对昨收的分钟涨跌幅（09:30~11:30 / 13:00~15:00 共 242 个交易分钟点，腾讯分时点同口径解析）
//   ② 候选池按范围取，异动对标大盘（残差 = 个股曲线 − 全市场均值曲线，剔除大盘共振后的独立走势）：
//      abnormal-up = 收盘上涨且异动；abnormal-down = 收盘下跌且异动；all = 全部有效曲线。异动 = 任一：
//      残差振幅 ≥ ampFactor × 当日残差振幅中位数（随市况自适应）/ 残差 5 分钟快速涨跌 ≥ fastMin / 超额收盘 |残差收盘| ≥ excessMin / 量比 ≥ volRatioMin
//   ③ 相似度 = 最佳时移相关（k-Shape SBD 口径：零时移 Pearson 与 ±8 分钟时移取大，5 分钟平滑曲线上计算）× 振幅因子
//      (1 − ampWeight × (1 − 振幅比))——形状要像（容忍急拉错开几分钟）、振幅接近但轻度软化（ampWeight 0.8）
//   ④ 聚类 = 平均连接层次聚类（NN-chain，确定性）在合并高度 ≤ 1 − tau 处切树 → 60 只封顶 → 未入组股按与整组均值 ≥ tau − 0.05 回填
//      → 紧凑度修剪（逐个移除：成员均值 < tau − 0.10 或最低 < tau − 0.15）→ 不足 minSize 解散
//      **封板股单独成族**（主板 ≥ 9.8% / 双创 ≥ 19.8% / 北交所 ≥ 29.8%）：涨停平顶让振幅只反映盘中低点，族内不乘振幅因子，按形状聚类
//   ⑤ 排序 = 组按平均涨幅降序（同幅按组内均得分），组内成员按涨幅降序（同幅按组内得分）

import type { PickBacktestView } from './pick'
import type { ThreadHeatView } from './threads'

export interface TwinThresholds {
  /** 残差振幅倍数：个股残差振幅 ≥ ampFactor × 当日全市场残差振幅中位数（对标大盘，随市况自适应） */
  ampFactor: number
  /** 残差 5 分钟快速涨跌阈值（%） */
  fastMin: number
  /** 超额收盘阈值（%）：|个股收盘 − 大盘收盘| */
  excessMin: number
  /** 量比阈值（当日量 / 前 5 日均量） */
  volRatioMin: number
}

export const TWIN_RULES: TwinThresholds = { ampFactor: 2, fastMin: 3, excessMin: 3, volRatioMin: 2 }

export type TwinScope = 'abnormal-up' | 'abnormal-down' | 'all'

export const TWIN_SCOPES: readonly TwinScope[] = ['abnormal-up', 'abnormal-down', 'all']

export interface TwinClusterRules {
  /** 成组最少成员数 */
  minSize: number
  /** 单组成员上限（超出部分留作后续组的种子） */
  maxSize: number
  /** 入组门槛（固定标准档 0.80；用户 12-16 要求只保留一档）：层次聚类在合并距离 ≤ 1 − tau 处切树 */
  tau: number
  /**
   * 振幅权重（0~1）：相似度 = 形状 × (1 − ampWeight × (1 − 振幅比))。
   * 1 = 振幅比线性相乘（华培 7.75% vs 蓝黛 9.1% 的 0.85 比会把 0.97 的形状压到 0.80 以下）；
   * 0.8 = 轻微软化：华培–蓝黛回到组内，隆盛（13.8% vs 9.1%，比 0.66）仍在外
   */
  ampWeight: number
}

export const TWIN_CLUSTER_RULES: TwinClusterRules = { minSize: 3, maxSize: 60, tau: 0.8, ampWeight: 0.8 }

/** 相似度：平滑窗口（分钟）与时移搜索半径（分钟）；大池降采样阈值；时移搜索前置过滤（零时移相关 ≥ tau − 该值） */
const SMOOTH_WINDOW = 5
const MAX_LAG_MINUTES = 8
const LARGE_POOL = 1000
const LAG_PREFILTER = 0.3
const LAG_PREFILTER_LARGE = 0.2
/** 聚类容差：回填均值 ≥ tau − REASSIGN_SLACK；修剪：成员均值 < tau − MEAN_SLACK 或最低 < tau − MIN_SLACK 移出 */
const REASSIGN_SLACK = 0.05
const MEAN_SLACK = 0.1
const MIN_SLACK = 0.15
/** 浮点容差（0.8 − 0.1 = 0.7000000000000001 这类边界） */
const EPS = 1e-9

/** 快速涨跌窗口（分钟） */
const FAST_WINDOW = 5
/** 零方差判定下限（全天一字 / 停牌曲线不可比） */
const MIN_STD = 1e-6

const isTradingMinute = (hhmm: string): boolean =>
  (hhmm >= '0930' && hhmm <= '1130') || (hhmm >= '1300' && hhmm <= '1500')

/** 规范分钟轴：0930~1130 + 1300~1500（121 + 121 = 242 点） */
export const timeShareAxis = (): string[] => {
  const axis: string[] = []
  const push = (h: number, m: number): void => {
    axis.push(`${String(h).padStart(2, '0')}${String(m).padStart(2, '0')}`)
  }
  for (let h = 9, m = 30; ;) {
    push(h, m)
    if (h === 11 && m === 30) break
    if (++m === 60) {
      m = 0
      h++
    }
  }
  for (let h = 13, m = 0; ;) {
    push(h, m)
    if (h === 15 && m === 0) break
    if (++m === 60) {
      m = 0
      h++
    }
  }
  return axis
}

const AXIS = timeShareAxis()
const AXIS_INDEX = new Map(AXIS.map((k, i) => [k, i]))

/** 分钟轴下标 → "HH:MM" */
export const minuteLabel = (index: number): string => {
  const key = AXIS[index]
  return key == null ? '--:--' : `${key.slice(0, 2)}:${key.slice(2)}`
}

export interface PctSeries {
  /** 相对昨收涨跌幅（%），缺失分钟前向填充；恒为轴长，有效范围 = [0, lastIdx] */
  s: Float64Array
  /** 最后一个真实点下标（-1 = 无有效点） */
  lastIdx: number
  /** 有效范围内缺失并前向填充的点数 */
  missing: number
}

/** 解析腾讯原始分时点（"HHMM 价格 累计量 累计额"）→ 相对昨收涨跌幅序列；昨收无效 / 无点返回 null */
export const pctSeriesFromPoints = (points: string[], prevClose: number): PctSeries | null => {
  if (!(prevClose > 0)) {
    return null
  }
  const prices = new Float64Array(AXIS.length).fill(NaN)
  let lastIdx = -1
  for (const point of points) {
    const [hhmm, priceText] = point.trim().split(/\s+/)
    if (hhmm == null || !isTradingMinute(hhmm)) {
      continue
    }
    const price = Number(priceText)
    if (!Number.isFinite(price) || price <= 0) {
      continue
    }
    const idx = AXIS_INDEX.get(hhmm)
    if (idx == null) {
      continue
    }
    prices[idx] = price
    if (idx > lastIdx) {
      lastIdx = idx
    }
  }
  if (lastIdx < 0) {
    return null
  }
  const s = new Float64Array(AXIS.length)
  let last = prevClose
  let missing = 0
  for (let i = 0; i < AXIS.length; i++) {
    const p = prices[i]
    if (Number.isFinite(p)) {
      last = p
    } else if (i <= lastIdx) {
      missing++
    }
    s[i] = (last / prevClose - 1) * 100
  }
  return { s, lastIdx, missing }
}

export interface CurveMetrics {
  close: number
  hi: number
  lo: number
  /** 振幅 = 最高 − 最低（百分点） */
  amp: number
  /** 5 分钟窗口最大拉升（百分点） */
  maxUp: number
  /** 5 分钟窗口最大跳水（百分点，≤ 0） */
  maxDn: number
  mean: number
  /** 标准差（零方差 = 全天一字 / 停牌，不可比） */
  std: number
}

/** 曲线统计（仅取 [0, length) 区间） */
export const curveMetrics = (s: ArrayLike<number>, length: number): CurveMetrics => {
  const n = Math.max(1, Math.min(length, s.length))
  let hi = -Infinity
  let lo = Infinity
  let sum = 0
  for (let i = 0; i < n; i++) {
    const v = s[i] ?? 0
    if (v > hi) hi = v
    if (v < lo) lo = v
    sum += v
  }
  const mean = sum / n
  let variance = 0
  for (let i = 0; i < n; i++) {
    variance += ((s[i] ?? 0) - mean) ** 2
  }
  variance /= n
  let maxUp = -Infinity
  let maxDn = Infinity
  for (let i = FAST_WINDOW; i < n; i++) {
    const d = (s[i] ?? 0) - (s[i - FAST_WINDOW] ?? 0)
    if (d > maxUp) maxUp = d
    if (d < maxDn) maxDn = d
  }
  if (!Number.isFinite(maxUp)) {
    maxUp = 0
    maxDn = 0
  }
  return {
    close: s[n - 1] ?? 0,
    hi,
    lo,
    amp: hi - lo,
    maxUp,
    maxDn,
    mean,
    std: Math.sqrt(variance)
  }
}

/** 一条待评估曲线（服务端从 timeshare_daily 装配；metrics 由 computeTwins 按有效长度计算） */
export interface TwinCandidate {
  code: string
  name: string
  concept: string | null
  /** 量比（当日量 / 前 5 日均量），缺量数据为 null */
  volRatio: number | null
  /** 昨收（用于推算现价），缺失为 null */
  prevClose: number | null
  s: Float64Array
  lastIdx: number
}

export interface TwinCurve extends TwinCandidate {
  /** 原始曲线统计（展示：收盘 / 高低 / 振幅 / 5 分钟拉升；范围按 m.close 方向取） */
  m: CurveMetrics
  /** 残差曲线（个股 − 全市场均值）统计：异动判定（对标大盘） */
  e: CurveMetrics
}

/** 大盘基准（当日）：全市场均值曲线收盘 + 残差振幅中位数 → 残差振幅门槛 */
export interface MarketContext {
  /** 全市场均值曲线收盘涨跌幅（%） */
  close: number
  /** 全市场残差振幅中位数（%） */
  residAmpMedian: number
  /** 残差振幅门槛 = ampFactor × residAmpMedian（%） */
  ampCutoff: number
}

/** 异动判定（对标大盘）：残差振幅 ≥ 门槛 / 残差 5 分钟快速涨跌 / 超额收盘 / 量比任一达标 */
export const isAbnormal = (
  e: CurveMetrics,
  volRatio: number | null,
  ctx: MarketContext,
  th: TwinThresholds = TWIN_RULES
): boolean =>
  e.amp >= ctx.ampCutoff ||
  e.maxUp >= th.fastMin ||
  e.maxDn <= -th.fastMin ||
  Math.abs(e.close) >= th.excessMin ||
  (volRatio != null && volRatio >= th.volRatioMin)

/** 候选池：按范围过滤（abnormal-up = 收盘上涨且异动；abnormal-down = 收盘下跌且异动；all = 全部） */
export const buildTwinPool = (
  rows: TwinCurve[],
  scope: TwinScope = 'abnormal-up',
  ctx: MarketContext,
  th: TwinThresholds = TWIN_RULES
): TwinCurve[] => {
  if (scope === 'all') {
    return rows
  }
  return rows.filter(
    (r) => isAbnormal(r.e, r.volRatio, ctx, th) && (scope === 'abnormal-up' ? r.m.close > 0 : r.m.close < 0)
  )
}

/** 全池 z-score（n×length，行优先；零方差曲线须已剔除） */
export const zNormalize = (pool: TwinCurve[], length: number): Float32Array => {
  const n = pool.length
  const t = Math.max(1, length)
  const z = new Float32Array(n * t)
  for (let i = 0; i < n; i++) {
    const s = pool[i]?.s
    if (s == null) continue
    let mean = 0
    for (let k = 0; k < t; k++) mean += s[k] ?? 0
    mean /= t
    let variance = 0
    for (let k = 0; k < t; k++) variance += ((s[k] ?? 0) - mean) ** 2
    const sd = Math.sqrt(variance / t) || 1
    for (let k = 0; k < t; k++) z[i * t + k] = ((s[k] ?? 0) - mean) / sd
  }
  return z
}

/** z-score 向量点积 → Pearson 相关 */
export const pearsonAt = (z: Float32Array, t: number, i: number, j: number): number => {
  let dot = 0
  const a = i * t
  const b = j * t
  for (let k = 0; k < t; k++) dot += (z[a + k] ?? 0) * (z[b + k] ?? 0)
  return dot / t
}

/** 平滑：中心滑动平均（窗口 5 分钟，两端缩窗），压低分钟噪声后再比形状 */
export const smoothSeries = (s: ArrayLike<number>, length: number, window = SMOOTH_WINDOW): Float64Array => {
  const out = new Float64Array(length)
  const half = window >> 1
  for (let i = 0; i < length; i++) {
    const lo = Math.max(0, i - half)
    const hi = Math.min(length - 1, i + half)
    let sum = 0
    for (let j = lo; j <= hi; j++) sum += s[j] ?? 0
    out[i] = sum / (hi - lo + 1)
  }
  return out
}

/**
 * 最佳时移相关（k-Shape 的 SBD 口径：1 − SBD = 最大归一化互相关）：
 * a[i] ↔ b[i+lag]，lag ∈ [−maxLag, maxLag]，重叠段做 Pearson（系数归一化），取最大值。
 * 容忍急拉 / 跳水错开几分钟——零时移 Pearson 会把这种判成"不像"。
 */
export const bestLagCorrelation = (
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  length: number,
  maxLag: number
): number => {
  let best = -1
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const i0 = Math.max(0, -lag)
    const i1 = Math.min(length, length - lag)
    const m = i1 - i0
    if (m < 2) continue
    // 单遍累加：Pearson = (Σxy − m·ma·mb) / sqrt((Σx² − m·ma²)(Σy² − m·mb²))
    let sa = 0
    let sb = 0
    let saa = 0
    let sbb = 0
    let sab = 0
    for (let i = i0; i < i1; i++) {
      const x = a[i] ?? 0
      const y = b[i + lag] ?? 0
      sa += x
      sb += y
      saa += x * x
      sbb += y * y
      sab += x * y
    }
    const va = saa - (sa * sa) / m
    const vb = sbb - (sb * sb) / m
    const c = va > 1e-12 && vb > 1e-12 ? (sab - (sa * sb) / m) / Math.sqrt(va * vb) : -1
    if (c > best) best = c
  }
  return best
}

/**
 * 全池两两相似度矩阵（对称，对角 1）：score = 最佳时移相关（零时移 Pearson 与 ±maxLag 取大）× 振幅比，
 * 在 5 分钟平滑曲线上计算；振幅比保持线性（用户 12-15 拍板：形状像且振幅接近）。
 * 大池（> LARGE_POOL 只）时移搜索按 2 分钟降采样；零时移相关 < tau − LAG_PREFILTER 的配对跳过时移搜索。
 */
export const twinScoreMatrix = (
  pool: TwinCurve[],
  length: number,
  rules: TwinClusterRules = TWIN_CLUSTER_RULES
): Float32Array => {
  const n = pool.length
  const t = Math.max(1, length)
  const tau = rules.tau
  const step = n > LARGE_POOL ? 2 : 1
  const maxLag = Math.ceil(MAX_LAG_MINUTES / step)
  // 大池时移搜索更省：零时移相关 < tau − 0.2 的配对不算时移（它们几乎不可能靠错开几分钟越过 0.8）
  const prefilter = tau - (n > LARGE_POOL ? LAG_PREFILTER_LARGE : LAG_PREFILTER)
  const td = Math.ceil(t / step)
  const smoothed: Float64Array[] = new Array(n)
  const down: Float64Array[] = new Array(n)
  const amps = new Float64Array(n)
  const z = new Float32Array(n * t)
  for (let i = 0; i < n; i++) {
    const s = smoothSeries(pool[i]?.s ?? new Float64Array(0), length)
    smoothed[i] = s
    const d = new Float64Array(td)
    let hi = -Infinity
    let lo = Infinity
    let mean = 0
    for (let k = 0; k < t; k++) {
      const v = s[k] ?? 0
      d[(k / step) | 0] = v
      if (v > hi) hi = v
      if (v < lo) lo = v
      mean += v
    }
    down[i] = d
    amps[i] = hi - lo
    mean /= t
    let variance = 0
    for (let k = 0; k < t; k++) variance += ((s[k] ?? 0) - mean) ** 2
    const sd = Math.sqrt(variance / t) || 1
    for (let k = 0; k < t; k++) z[i * t + k] = ((s[k] ?? 0) - mean) / sd
  }
  const score = new Float32Array(n * n)
  for (let i = 0; i < n; i++) {
    score[i * n + i] = 1
    const ai = amps[i] ?? 0
    const a = i * t
    for (let j = i + 1; j < n; j++) {
      let dot = 0
      const b = j * t
      for (let k = 0; k < t; k++) dot += (z[a + k] ?? 0) * (z[b + k] ?? 0)
      let shape = dot / t
      if (shape >= prefilter && maxLag > 0) {
        const lagged = bestLagCorrelation(down[i]!, down[j]!, td, maxLag)
        if (lagged > shape) shape = lagged
      }
      const aj = amps[j] ?? 0
      const ratio = Math.max(ai, aj) > 0 ? Math.min(ai, aj) / Math.max(ai, aj) : 1
      const v = shape * (1 - rules.ampWeight * (1 - ratio))
      score[i * n + j] = v
      score[j * n + i] = v
    }
  }
  return score
}

/**
 * 平均连接层次聚类（NN-chain，确定性、无种子顺序效应）+ 切树 + 回填 + 修剪：
 *   ① D = 1 − score；NN-chain 递归合并互为最近邻的两簇（Lance-Williams 平均连接），记录每次合并高度
 *   ② 按高度排序，合并高度 ≤ 1 − tau 的并起来 = 切树得到的初始簇
 *   ③ 超过 maxSize 的簇保留组内均分最高的 maxSize 只，其余释放
 *   ④ 回填：小簇成员 + 释放股，按"与各成组簇的平均相似度"最高者排序，均值 ≥ tau − REASSIGN_SLACK 且簇未满则加入
 *   ⑤ 修剪：成员与组内其余成员 均值 < tau − MEAN_SLACK 或 最低 < tau − MIN_SLACK 的移出
 *   ⑥ 不足 minSize 的簇解散；最终不在任何组里的 = 未入组
 */
export const clusterTwins = (
  score: Float32Array,
  n: number,
  rules: TwinClusterRules = TWIN_CLUSTER_RULES
): { groups: number[][]; ungrouped: number[] } => {
  if (n === 0) {
    return { groups: [], ungrouped: [] }
  }
  const { minSize, maxSize, tau } = rules
  const sim = (i: number, j: number): number => score[i * n + j] ?? 0
  // ① 距离矩阵 + NN-chain
  const dist = new Float32Array(n * n)
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = 1 - sim(i, j)
      dist[i * n + j] = d
      dist[j * n + i] = d
    }
  }
  const active = new Uint8Array(n).fill(1)
  const size = new Float32Array(n).fill(1)
  const merges: Array<[number, number, number]> = []
  const chain: number[] = []
  let remaining = n
  while (remaining > 1) {
    if (chain.length === 0) {
      for (let i = 0; i < n; i++) {
        if (active[i] === 1) {
          chain.push(i)
          break
        }
      }
    }
    const a = chain[chain.length - 1] ?? 0
    let b = -1
    let bd = Infinity
    for (let c = 0; c < n; c++) {
      if (c === a || active[c] === 0) continue
      const d = dist[a * n + c] ?? 0
      if (d < bd) {
        bd = d
        b = c
      }
    }
    if (b < 0) break
    if (chain.length >= 2 && chain[chain.length - 2] === b) {
      const s = Math.min(a, b)
      const t = Math.max(a, b)
      merges.push([s, t, dist[a * n + b] ?? 0])
      const total = (size[s] ?? 0) + (size[t] ?? 0)
      for (let c = 0; c < n; c++) {
        if (c === s || c === t || active[c] === 0) continue
        const d = ((size[s] ?? 0) * (dist[s * n + c] ?? 0) + (size[t] ?? 0) * (dist[t * n + c] ?? 0)) / total
        dist[s * n + c] = d
        dist[c * n + s] = d
      }
      size[s] = total
      active[t] = 0
      remaining--
      chain.pop()
      chain.pop()
    } else {
      chain.push(b)
    }
  }
  // ② 按高度排序后切树
  merges.sort((x, y) => x[2] - y[2] || x[0] - y[0] || x[1] - y[1])
  const parent = Array.from({ length: n }, (_, i) => i)
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x] ?? 0] ?? 0
      x = parent[x] ?? 0
    }
    return x
  }
  for (const [a, b, d] of merges) {
    if (d <= 1 - tau + EPS) {
      const ra = find(a)
      const rb = find(b)
      if (ra !== rb) parent[rb] = ra
    }
  }
  const byRoot = new Map<number, number[]>()
  for (let i = 0; i < n; i++) {
    const r = find(i)
    const list = byRoot.get(r)
    if (list) list.push(i)
    else byRoot.set(r, [i])
  }
  /** c 与 members 的平均相似度（c 已是成员时排除自身；除数为实际计入的成员数） */
  const meanTo = (c: number, members: number[]): number => {
    let sum = 0
    let count = 0
    for (const m of members) {
      if (m === c) continue
      sum += sim(c, m)
      count++
    }
    return count === 0 ? 1 : sum / count
  }
  // ③ 封顶
  const released: number[] = []
  const kept: number[][] = []
  for (const c of byRoot.values()) {
    const members = c.sort((x, y) => x - y)
    if (members.length <= maxSize) {
      kept.push(members)
      continue
    }
    const ranked = members.map((m) => [meanTo(m, members), m] as const).sort((x, y) => y[0] - x[0] || x[1] - y[1])
    kept.push(
      ranked
        .slice(0, maxSize)
        .map((x) => x[1])
        .sort((x, y) => x - y)
    )
    released.push(...ranked.slice(maxSize).map((x) => x[1]))
  }
  // ④ 回填：不足 minSize 的簇解散进候选
  const stable: number[][] = []
  const candidates: number[] = [...released]
  for (const g of kept) {
    if (g.length >= minSize) stable.push(g)
    else candidates.push(...g)
  }
  const attempts = candidates
    .map((c) => {
      let best = -1
      let bestMean = -Infinity
      for (let k = 0; k < stable.length; k++) {
        const m = meanTo(c, stable[k] ?? [])
        if (m > bestMean) {
          bestMean = m
          best = k
        }
      }
      return { c, k: best, m: bestMean }
    })
    .sort((x, y) => y.m - x.m || x.c - y.c)
  for (const { c, k, m } of attempts) {
    const target = k >= 0 ? stable[k] : undefined
    if (target && m >= tau - REASSIGN_SLACK - EPS && target.length < maxSize) {
      target.push(c)
    }
  }
  // ⑤ 修剪：逐个移除"与组内均值 < tau − MEAN_SLACK 或最低 < tau − MIN_SLACK"里均值最低的成员，重算直到紧凑
  const groups: number[][] = []
  for (const initial of stable) {
    const g = [...initial].sort((x, y) => x - y)
    while (g.length > 2) {
      let worst = -1
      let worstMean = Infinity
      for (let i = 0; i < g.length; i++) {
        const c = g[i] ?? 0
        let sum = 0
        let min = Infinity
        for (const m of g) {
          if (m === c) continue
          const v = sim(c, m)
          sum += v
          if (v < min) min = v
        }
        const mean = sum / (g.length - 1)
        if (
          (mean < tau - MEAN_SLACK - EPS || min < tau - MIN_SLACK - EPS) &&
          (mean < worstMean || (mean === worstMean && c > (g[worst] ?? -1)))
        ) {
          worstMean = mean
          worst = i
        }
      }
      if (worst < 0) break
      g.splice(worst, 1)
    }
    if (g.length >= minSize) groups.push(g)
  }
  // ⑥ 未入组 = 不在任何成组簇里
  const inGroup = new Uint8Array(n)
  for (const g of groups) for (const m of g) inGroup[m] = 1
  const ungrouped: number[] = []
  for (let i = 0; i < n; i++) if (inGroup[i] === 0) ungrouped.push(i)
  return { groups, ungrouped }
}

export interface TwinMember {
  code: string
  name: string
  concept: string | null
  /** 现价 = 昨收 × (1 + 收盘涨跌幅)，昨收缺失为 null */
  price: number | null
  /** 收盘涨跌幅（%） */
  close: number
  hi: number
  lo: number
  /** 振幅（百分点） */
  amp: number
  /** 5 分钟最大拉升（百分点） */
  maxUp: number
  volRatio: number | null
  /** 组内平均得分（与其余成员两两相似度均值） */
  score: number
}

export interface TwinMemberCurve extends TwinMember {
  /** 分钟涨跌幅曲线（四舍五入到 0.01） */
  s: number[]
}

export interface TwinCluster {
  size: number
  /** 组内两两得分均值 */
  score: number
  /** 组内两两曲线相关均值 / 最低 */
  corr: number
  minCorr: number
  ampMin: number
  ampMax: number
  /** 组内平均涨幅（%）= 组排序键 */
  avgClose: number
  /** 收盘上涨成员数 */
  upCount: number
  /** 收盘封板成员数（主板 ≥ 9.8%、双创 ≥ 19.8%、北交所 ≥ 29.8%）；= size 即「涨停形态」组 */
  limitCount: number
  /** 成员主概念分布（stock_concepts 一股一概念；按只数降序，同数按名称；无概念的成员不计）——随视图下发，页面已不展示（v2.149 删除概念提及统计卡） */
  concepts: TwinConceptCount[]
  /** 成员共同标签（stock_tags 多对多标签剔除泛化标签后，每股只取一个组内共有标签：共有只数最多 → 股内原序靠前；无共有标签的成员回落主概念；v2.140）——组卡片与组标题展示 */
  commonTags: TwinConceptCount[]
  /** 成员按涨幅降序（同幅按组内得分） */
  members: TwinMember[]
}

export interface TwinConceptCount {
  name: string
  count: number
}

/** 成员概念计数：按只数降序、同数按名称排序 */
export const countConcepts = (members: TwinMember[]): TwinConceptCount[] => {
  const counts = new Map<string, number>()
  for (const m of members) {
    if (m.concept != null) counts.set(m.concept, (counts.get(m.concept) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

/**
 * 名称定序（码点序）：客户端组件在 SSR 与水合时各算一次，`localeCompare` 会随运行环境默认 locale 变化
 * （Node en-US 按码点 / 浏览器 zh-CN 按拼音），导致同分概念顺序不一致 → Hydration mismatch，故禁用。
 */
const compareName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

// ==================== 泛化标签黑名单（v2.140，用户 12-19 拍板）====================
// 趋同组「共同标签」只认主题 / 行业类标签；交易机制、指数成分、机构持股与资金行为、财务业绩与股性、
// 资本运作事件、国资政策属性、地域板块这七类几乎每股都有（融资融券 3423 / 5221 只），不参与共同标签计数。
// 名称逐项来自 stock_tags 实际值；后缀 / 正则规则覆盖上游刷新后的同族新名。

/** 后缀 / 前缀规则（任一命中即泛化） */
const GENERIC_TAG_PATTERNS: RegExp[] = [
  /指数$/, // 茅指数 / 最近情绪指数 / 增发预案指数 / 制造指数 …
  /成[份分]$/, // MSCI成份 / 创业成份 / 深证综指成分
  /重仓$/, // 机构重仓 / QFII重仓 / 社保重仓 / 北上重仓 …
  /新进$/, // QFII新进 / 私募新进 / 社保新进 / 保险新进
  /持股$/, // 高盛持股 / 养老金持股 / 大基金持股 / 各国主权基金持股 …（例外见 GENERIC_TAG_ALLOW）
  /板块$/, // 广东板块 / 杭州板块 … 地域板块，连带 医药板块 / 化工板块 等宽泛板块
  /(?:国资|国企)改革$/, // 广东国资改革 / 上海国企改革 / 湖北国资改革 …
  /^(?:20\d{2})?(?:年报|中报|一季报|三季报|半年报)(?:预增|预减|预亏|首亏|预升|预降|扭亏)/ // 2026中报预增 / 2025年报扭亏 / 中报预增
]

/** 「持股」后缀例外：产业资本持股具主题性（华为系 / 宇树系），保留为有效标签 */
const GENERIC_TAG_ALLOW: ReadonlySet<string> = new Set(['华为持股', '宇树科技间接持股'])

/** 精确匹配名单（按类别分组，便于增删；名字全部来自 stock_tags 真实值，12-19 真库扫描补漏） */
// prettier-ignore
const GENERIC_TAGS: ReadonlySet<string> = new Set([
  // —— 交易机制 / 股通 / 指数成分 ——
  '融资融券', '深股通', '沪股通', '深股通标的', '转融券标的', '转债标的', '两融标的', '含可转债', '可转债', '可转债预案',
  '发可转债', '优先股', '创业板注册制', '注册制', '注册制次新股', '科创板做市股', '科创板做市商', '科创板做市标的',
  '富时罗素', '纳入富时罗素', '罗素中盘', '罗素大盘', 'MSCI中国', 'MSCI', 'MSCI成份', 'MSCI成份股', 'MSCI成分', 'MSCI成分股',
  'MSCI中盘', '标普', '标普尔', '标普道琼斯', '标普道琼斯中国', '标准普尔', '陆股通重仓', '陆股通活跃', '创业板综', '中证500',
  '中证100', '上证380', '上证180', '上证180_', '上证50', '深证100R', '深证100', '深证成指', '深证综指', '深证综指成分',
  '创业成份', '沪深300', '沪深300纳入', '央视50', '央视50_', '科创50', '科创板', '创业板', '科创企业同股同权', '科创成长层',
  '科创次新股', '科创金融', '上海科创中心', '深成500', '情绪指数标的',
  // —— 机构持股 / 资金行为 ——
  '机构吸筹', '基金减仓', '基金增仓', '基金独门', 'QFII', '大基金概念', '大基金二期', '大基金三期', '养老金', '券商概念', '券商相关',
  '券商金股', '券商并购重组', '外资券商影子股', '互联网券商', '信托概念', '信托业务', '参股基金', '员工持股计划', '股权激励',
  '股权分散',
  // —— 增减持 / 回购 / 解禁 / 质押 / 举牌 / 定增 ——
  '回购计划', '回购', '回购完成', '回购提议', '回购增持', '股份回购', '注销式回购', '专项贷款回购', '回购专项贷款',
  '回购增持再贷款', '即将解禁', '近已解禁', '本月解禁', '解禁', '限售解禁', '首发解禁', '增持计划', '拟增持', '增持',
  '增持回购', '股东增持', '控股股东增持', '实控人增持', '高管增持', '管理层增持', '董事长增持', '兜底式增持', '专项贷款增持',
  '增持专项贷款', '专项贷款', '减持计划', '拟减持', '减持', '股东减持', '控股股东减持', '高管减持', '定增预案', '定向增发',
  '定增', '定增股', '定增破发', '定增落地', '定增扩产', '定增获批', '定增推进', '定增募资', '定增募投', '定增易主', '增发预案',
  '破增发价股', '破增发价', '高质押股', '股权质押', '大股东质押', '举牌', '被举牌', '举牌概念', '险资举牌', '并购基金',
  '回购注销', '不可减持新规', '不可减持',
  // —— 财务业绩 / 股性 / 交易状态 ——
  '连续亏损', '扣非亏损', '亏损股', '微利股', '破发股', '破发行价', '首日破发', '破发', '破净股', '破净资产', '长期破净',
  '破净修复', '红利破净股', '红利破净', '破净', '低价股', '低价', '小盘低价', '百元股', '高价股', '绩优股', '绩优', '高分红股',
  '高分红', '久不分红', '中期分红', '分红', '连续分红', '扭亏', '扭亏为盈', '业绩扭亏', '扭亏预期', '摘帽预期', 'ST摘帽预期',
  '摘帽', 'ST摘帽', '近期摘帽', '摘帽博弈', 'ST板块', 'ST股', 'ST概念', '深ST板', '准ST股', '退市风险警示', '退市风险警示预期',
  '撤销退市风险警示', '退市警示', '退市博弈', '面值退市博弈', '面值退市风险', 'ST涨跌幅放宽受益', '次新股', '新股与次新股',
  '两年新股', '参股新股', '近端次新', '次新', '次新超跌', '次新预增', '业绩预增', '业绩预升', '业绩预降', '业绩预减', '业绩预亏',
  '业绩增长', '业绩高增', '业绩高增长', '业绩反转', '业绩下滑', '业绩修复', '财报高增长', '预盈预增', '预亏预减', '预增',
  '送转潜力', '高送转', '送转填权', '送转预期', '送转超跌', '小盘股', '微盘股', '微小盘股', '超微盘股', '小盘', '小盘成长',
  '小盘价值', '中盘股', '大盘股', '罗素小盘', '权重股', '超跌股', '低市净率', '低市盈率', '高股息', '高股息股', '风险提示',
  '最近多板', '转板A股', '控制权变更', '昨曾涨停', '周期股', '非周期股', '题材股', '红利股', '高成长股', '价值股', '活跃股',
  '不活跃股', '活跃小盘国企', '活跃小盘非融', '近期强势', '年度强势', '近期弱势', '白马股', '龙头股', '趋势股', '反转股', '困境反转',
  '东方财富热股', '新进指标股', '前期暴炒股', 'AH股', '含H股', 'AB股', '含B股', 'H股', 'H股上市', 'H股上市筹划', '港股上市',
  '深市A股',
  // —— 资本运作事件 ——
  '并购重组', '并购重组预案', '并购重组预期', '并购重组股', '并购', '并购整合', '并购预期', '重组', '重组概念', '重组预期',
  '科技重组预期', '兵装重组概念', '大央企重组', '资产重组', '重大资产重组', '资产收购', '重组上市', '重组终止', '债务重组',
  '股权转让', '控股权转让', '协议转让', '股权拍卖', '股权司法拍卖', '司法拍卖', '分拆上市', '分拆上市预期', '分拆预期',
  '要约收购', '海外并购', '跨界并购', '战略重组', '私有化', '万达私有化', '实控人拟变更', '控股股东拟变更', '控股股东变更',
  '控股股东破产清算', '重整', '重整概念', '重整预期', '重整完成', '重整投资人', '重整投资人招募', '重整投资协议', '预重整',
  '庭外重组', '司法重整', '破产重整', '证监会立案', '立案调查', '证监会立案调查', '行政处罚', '诉讼', '诉讼仲裁', '村镇银行收购',
  '拟发行H股', '股权冻结', '整体上市', '整体上市预期', '债转股', '借壳上市', '重新上市', '吸收合并', '近期复牌', '转债强赎',
  '转债下修', '融资增加', '可融资',
  // —— 国资 / 政策属性 ——
  '央国企改革', '国企改革', '央企改革', '地方国企改革', '国资改革', '央企国企改革', '央企市值管理', '央企央资', '央企入主',
  '央企整合', '央企50', '专精特新', '专精特新小巨人', '政府控股', '国资入股', '国资新进控股', '混改', '沪企改革',
  // —— 地域（非「板块」后缀的地域标签）——
  '深圳本地股', '徐翔概念股'
])

/** 泛化标签判定：不参与趋同组共同标签计数 */
export const isGenericTag = (name: string): boolean =>
  !GENERIC_TAG_ALLOW.has(name) && (GENERIC_TAGS.has(name) || GENERIC_TAG_PATTERNS.some((re) => re.test(name)))

/**
 * 组内共同标签（v2.140）：数据 = 多对多标签表 stock_tags（每股多个标签，列表保持股内原序：主概念在前）。
 * 先剔除泛化标签；**每股只取一个**共同标签（用户 12-19 纠正：不是把一只股的所有标签都摊出来）——
 * 候选 = 与组内至少 1 只其他成员共有的标签，取组内共有只数最多者，同数取成员股内原序最靠前者，再按名称码点序
 * （排序键全组一致，成员间不会各选各的）；没有任何共有标签的成员回落到 stock_concepts 主概念（一股一概念）。
 * 汇总为「标签 + 只数」，按只数降序、同数按名称码点序（两端一致）。
 */
export const countCommonTags = (
  members: ReadonlyArray<Pick<TwinMember, 'code' | 'concept'>>,
  tagsByCode: ReadonlyMap<string, readonly string[]> | undefined
): TwinConceptCount[] => {
  const own = members.map((m) => (tagsByCode?.get(m.code) ?? []).filter((t) => !isGenericTag(t)))
  const total = new Map<string, number>()
  const minPos = new Map<string, number>()
  for (const list of own) {
    list.forEach((t, pos) => {
      total.set(t, (total.get(t) ?? 0) + 1)
      const cur = minPos.get(t)
      if (cur == null || pos < cur) minPos.set(t, pos)
    })
  }
  /** 组内优先级：共有只数多者先；同数取成员股内原序最靠前者；再按名称码点序 */
  const better = (a: string, b: string): boolean => {
    const ca = total.get(a) ?? 0
    const cb = total.get(b) ?? 0
    if (ca !== cb) return ca > cb
    const pa = minPos.get(a) ?? 0
    const pb = minPos.get(b) ?? 0
    return pa !== pb ? pa < pb : compareName(a, b) < 0
  }
  const counts = new Map<string, number>()
  members.forEach((m, i) => {
    let pick: string | null = null
    for (const t of own[i] ?? []) {
      if ((total.get(t) ?? 0) >= 2 && (pick == null || better(t, pick))) pick = t
    }
    const name = pick ?? m.concept
    if (name != null) counts.set(name, (counts.get(name) ?? 0) + 1)
  })
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || compareName(a.name, b.name))
}

/** 跨组标签提及统计条目 */
export interface TwinTagStat {
  name: string
  /** 提及该标签的趋同组数 */
  groups: number
  /** 这些组内属于该标签的成员只数 */
  stocks: number
}

/** 共同标签跨组提及统计（趋同卡卡头「出现最多」）：按提及组数降序 → 只数降序 → 名称码点序（客户端派生，两端一致） */
export const tagMentionStats = (
  groups: ReadonlyArray<{ commonTags: ReadonlyArray<TwinConceptCount> }>
): TwinTagStat[] => {
  const stats = new Map<string, TwinTagStat>()
  for (const g of groups) {
    for (const c of g.commonTags) {
      const cur = stats.get(c.name)
      if (cur) {
        cur.groups += 1
        cur.stocks += c.count
      } else {
        stats.set(c.name, { name: c.name, groups: 1, stocks: c.count })
      }
    }
  }
  return [...stats.values()].sort((a, b) => b.groups - a.groups || b.stocks - a.stocks || compareName(a.name, b.name))
}

/** 封板判定：按板块涨停幅度（主板 10% / 双创 20% / 北交所 30%）留 0.2% 容差 */
export const isLimitUp = (code: string, close: number): boolean => {
  const limit = /^(30|68)/.test(code) ? 19.8 : /^(8|4|92)/.test(code) ? 29.8 : 9.8
  return close >= limit
}

export interface TwinClusterResult {
  /** 有效曲线长度（分钟点数；终值 242，盘中快照为当前分钟数） */
  length: number
  /** 全部有效曲线数（零方差剔除后、入池前） */
  universeSize: number
  poolSize: number
  /** 组按平均涨幅降序（同幅按组内均得分降序） */
  groups: TwinCluster[]
  /** 未入组只数 */
  ungrouped: number
  /** 全市场均值曲线（全部有效股等权，含未入池；四舍五入到 0.01） */
  market: number[]
  /** 大盘基准（当日）：均值曲线收盘 / 残差振幅中位数 / 残差振幅门槛 */
  benchmark: MarketContext
}

const round = (v: number, digits: number): number => {
  const f = 10 ** digits
  return Math.round(v * f) / f
}

const toMember = (c: TwinCurve): TwinMember => ({
  code: c.code,
  name: c.name,
  concept: c.concept,
  price: c.prevClose != null && c.prevClose > 0 ? round(c.prevClose * (1 + c.m.close / 100), 2) : null,
  close: round(c.m.close, 2),
  hi: round(c.m.hi, 2),
  lo: round(c.m.lo, 2),
  amp: round(c.m.amp, 2),
  maxUp: round(c.m.maxUp, 2),
  volRatio: c.volRatio == null ? null : round(c.volRatio, 1),
  score: 0
})

export interface TwinComputeOptions {
  /** 覆盖大盘基准曲线（测试注入：如全零 = 平盘大盘，残差退化为原始曲线）；缺省 = 全市场均值曲线 */
  market?: ArrayLike<number>
  /** 多对多标签（code → stock_tags 标签名列表，服务端整表载入、保持股内原序）；缺省 = 无标签，组共同标签全部回落成员主概念 */
  tags?: ReadonlyMap<string, readonly string[]>
}

/**
 * 走势趋同主流程：有效长度 → 曲线统计 → 剔除零方差 → 大盘基准（均值曲线 + 残差振幅中位数）
 * → 残差统计 → 候选池（异动对标大盘）→ 相似度矩阵 → 聚类 → 视图模型
 */
export const computeTwins = (
  rows: TwinCandidate[],
  scope: TwinScope = 'abnormal-up',
  th: TwinThresholds = TWIN_RULES,
  rules: TwinClusterRules = TWIN_CLUSTER_RULES,
  options: TwinComputeOptions = {}
): TwinClusterResult | null => {
  if (rows.length === 0) {
    return null
  }
  const length = Math.min(
    AXIS.length,
    rows.reduce((acc, r) => Math.max(acc, r.lastIdx + 1), 1)
  )
  if (length < 2) {
    return null
  }
  const base = rows.map((r) => ({ ...r, m: curveMetrics(r.s, length) })).filter((c) => c.m.std > MIN_STD)
  if (base.length === 0) {
    return null
  }
  // 大盘基准曲线：注入或全市场均值（未取整，供残差计算）
  const benchRaw = new Float64Array(length)
  if (options.market != null) {
    for (let k = 0; k < length; k++) benchRaw[k] = options.market[k] ?? 0
  } else {
    for (let k = 0; k < length; k++) {
      let sum = 0
      for (const c of base) sum += c.s[k] ?? 0
      benchRaw[k] = sum / base.length
    }
  }
  const market: number[] = []
  for (let k = 0; k < length; k++) market.push(round(benchRaw[k] ?? 0, 2))
  // 残差曲线（个股 − 大盘）统计 → 中位数 → 门槛
  const resid = new Float64Array(length)
  const curves: TwinCurve[] = base.map((c) => {
    for (let k = 0; k < length; k++) resid[k] = (c.s[k] ?? 0) - (benchRaw[k] ?? 0)
    return { ...c, e: curveMetrics(resid, length) }
  })
  const residAmps = curves.map((c) => c.e.amp).sort((a, b) => a - b)
  const mid = residAmps.length >> 1
  const residAmpMedian = round(
    residAmps.length % 2 === 1 ? (residAmps[mid] ?? 0) : ((residAmps[mid - 1] ?? 0) + (residAmps[mid] ?? 0)) / 2,
    3
  )
  const benchmark: MarketContext = {
    close: round(benchRaw[length - 1] ?? 0, 2),
    residAmpMedian,
    ampCutoff: round(th.ampFactor * residAmpMedian, 3)
  }
  const pool = buildTwinPool(curves, scope, benchmark, th)
  if (pool.length < rules.minSize) {
    return {
      length,
      universeSize: curves.length,
      poolSize: pool.length,
      groups: [],
      ungrouped: pool.length,
      market,
      benchmark
    }
  }
  // 原始曲线 z-score 仅供组内相关统计；相似度矩阵在平滑 + 最佳时移口径下计算
  const buildCluster = (sub: TwinCurve[], members: number[], score: Float32Array, z: Float32Array): TwinCluster => {
    let scoreSum = 0
    let corrSum = 0
    let minCorr = 1
    const memberScores = new Float64Array(members.length)
    for (let a = 0; a < members.length; a++) {
      for (let b = a + 1; b < members.length; b++) {
        const i = members[a] ?? 0
        const j = members[b] ?? 0
        const sc = score[i * sub.length + j] ?? 0
        const cc = pearsonAt(z, length, i, j)
        scoreSum += sc
        memberScores[a] = (memberScores[a] ?? 0) + sc
        memberScores[b] = (memberScores[b] ?? 0) + sc
        corrSum += cc
        if (cc < minCorr) minCorr = cc
      }
    }
    const pairs = (members.length * (members.length - 1)) / 2
    const list = members
      .map((i, k) => {
        const c = sub[i]
        return c == null
          ? null
          : { ...toMember(c), score: round((memberScores[k] ?? 0) / Math.max(1, members.length - 1), 3) }
      })
      .filter((m): m is TwinMember => m != null)
      .sort((a, b) => b.close - a.close || b.score - a.score)
    const amps = list.map((m) => m.amp)
    return {
      size: list.length,
      score: round(scoreSum / Math.max(1, pairs), 3),
      corr: round(corrSum / Math.max(1, pairs), 3),
      minCorr: round(minCorr, 3),
      ampMin: Math.min(...amps),
      ampMax: Math.max(...amps),
      avgClose: round(list.reduce((acc, m) => acc + m.close, 0) / Math.max(1, list.length), 2),
      upCount: list.filter((m) => m.close > 0).length,
      limitCount: list.filter((m) => isLimitUp(m.code, m.close)).length,
      concepts: countConcepts(list),
      commonTags: countCommonTags(list, options.tags),
      members: list
    }
  }
  /** 子池聚类：相似度矩阵（给定振幅权重）→ 层次聚类 → 组统计；不足 minSize 全部未入组 */
  const clusterSubPool = (sub: TwinCurve[], ampWeight: number): { groups: TwinCluster[]; ungrouped: number } => {
    if (sub.length < rules.minSize) {
      return { groups: [], ungrouped: sub.length }
    }
    const z = zNormalize(sub, length)
    const score = twinScoreMatrix(sub, length, { ...rules, ampWeight })
    const { groups: rawGroups, ungrouped } = clusterTwins(score, sub.length, rules)
    return { groups: rawGroups.map((members) => buildCluster(sub, members, score, z)), ungrouped: ungrouped.length }
  }
  // 封板股单独成族：涨停后的"平顶"让振幅只反映盘中低点（+3.5% 低 vs −2.6% 低差一倍），
  // 族内不乘振幅因子，按形状（封板前后走势）聚类；其余股仍带振幅因子
  const limitPool = pool.filter((c) => isLimitUp(c.code, c.m.close))
  const restPool = pool.filter((c) => !isLimitUp(c.code, c.m.close))
  const limitPart = clusterSubPool(limitPool, 0)
  const restPart = clusterSubPool(restPool, rules.ampWeight)
  const groups: TwinCluster[] = [...limitPart.groups, ...restPart.groups].sort(
    (a, b) => b.avgClose - a.avgClose || b.score - a.score || b.size - a.size
  )
  const ungrouped = limitPart.ungrouped + restPart.ungrouped
  return {
    length,
    universeSize: curves.length,
    poolSize: pool.length,
    groups,
    ungrouped,
    market,
    benchmark
  }
}

/** 指定组的曲线视图（成员沿用组的涨幅降序 + 各自分钟曲线） */
export const clusterCurves = (rows: TwinCandidate[], length: number, cluster: TwinCluster): TwinMemberCurve[] => {
  const byCode = new Map<string, TwinCandidate>()
  for (const r of rows) byCode.set(r.code, r)
  return cluster.members.map((m): TwinMemberCurve => {
    const r = byCode.get(m.code)
    const s: number[] = []
    for (let k = 0; k < length; k++) s.push(round(r?.s[k] ?? 0, 2))
    return { ...m, s }
  })
}

/** /api/radar 与 SSR 共用的视图模型：meta + 全部组摘要（无曲线）+ 选中组曲线 */
export interface RadarTwinsView extends TwinClusterResult {
  /** 交易日 YYYY-MM-DD（回溯时为所选日） */
  date: string
  /** 库内最新分时交易日（日期选择器的 max；回溯态「回到最新」目标） */
  latestDate: string
  /** 库内最早分时交易日（日期选择器的 min） */
  earliestDate: string
  /** true = 收盘终值；false = 盘中快照 */
  final: boolean
  scope: TwinScope
  thresholds: TwinThresholds
  rules: TwinClusterRules
  /** 选中组下标（无组时 -1）及带曲线的成员 */
  selected: { index: number; members: TwinMemberCurve[] }
  /** 策略选股回测（v2.142；库缺失 / 计算失败为 null；由 getRadarView 附加，纯聚类视图本身不含） */
  backtest: PickBacktestView | null
  /** 主题链热度（v2.148；threads.json / 库缺失为 null；由 getRadarView 附加） */
  threads: ThreadHeatView | null
}
