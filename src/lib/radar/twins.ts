// ==================== 走势趋同（选股雷达）纯函数域 ====================
// 环境无关（服务端计算 + 测试共用，禁止引入 node:sqlite）。
// 口径：
//   ① 曲线 = 相对昨收的分钟涨跌幅（09:30~11:30 / 13:00~15:00 共 242 个交易分钟点，腾讯分时点同口径解析）
//   ② 候选池 = 收盘上涨 且 异动（振幅 ≥ ampMin / 5 分钟快速涨跌 ≥ fastMin / 量比 ≥ volRatioMin，任一）
//   ③ 相似度 = Pearson 曲线相关 × min(振幅)/max(振幅)——形状要像、振幅也要接近（纯相关会把"同形不同幅"排前）
//   ④ 选组 = 固定规模下最大化组内两两相似度之和（最大权团，NP-hard）：多起点贪心 + 单点替换局部搜索

export interface TwinThresholds {
  /** 组规模 */
  size: number
  /** 振幅阈值（%） */
  ampMin: number
  /** 5 分钟快速涨跌阈值（%） */
  fastMin: number
  /** 量比阈值（当日量 / 前 5 日均量） */
  volRatioMin: number
  /** 贪心起点数（局部搜索多起点） */
  seeds: number
}

export const TWIN_RULES: TwinThresholds = { size: 10, ampMin: 8, fastMin: 3, volRatioMin: 2, seeds: 30 }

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
  m: CurveMetrics
}

/** 异动判定：振幅 / 5 分钟快速涨跌 / 量比任一达标 */
export const isAbnormal = (m: CurveMetrics, volRatio: number | null, th: TwinThresholds = TWIN_RULES): boolean =>
  m.amp >= th.ampMin ||
  m.maxUp >= th.fastMin ||
  m.maxDn <= -th.fastMin ||
  (volRatio != null && volRatio >= th.volRatioMin)

/** 候选池：收盘上涨 + 异动 */
export const buildTwinPool = (rows: TwinCurve[], th: TwinThresholds = TWIN_RULES): TwinCurve[] =>
  rows.filter((r) => r.m.close > 0 && isAbnormal(r.m, r.volRatio, th))

export interface TwinSimilarity {
  /** score[i][j] = 曲线相关 × 振幅比（对角 1） */
  score: Float32Array
  /** corr[i][j] = Pearson 曲线相关（对角 1） */
  corr: Float32Array
}

/** 全池两两相似度矩阵（z-score 后点积；O(n²·length)） */
export const twinSimilarity = (pool: TwinCurve[], length: number): TwinSimilarity => {
  const n = pool.length
  const t = Math.max(1, length)
  const z = new Float64Array(n * t)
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
  const score = new Float32Array(n * n)
  const corr = new Float32Array(n * n)
  for (let i = 0; i < n; i++) {
    score[i * n + i] = 1
    corr[i * n + i] = 1
    const ai = pool[i]?.m.amp ?? 0
    for (let j = i + 1; j < n; j++) {
      let dot = 0
      for (let k = 0; k < t; k++) dot += (z[i * t + k] ?? 0) * (z[j * t + k] ?? 0)
      const c = dot / t
      const aj = pool[j]?.m.amp ?? 0
      const ratio = Math.max(ai, aj) > 0 ? Math.min(ai, aj) / Math.max(ai, aj) : 1
      const v = c * ratio
      score[i * n + j] = v
      score[j * n + i] = v
      corr[i * n + j] = c
      corr[j * n + i] = c
    }
  }
  return { score, corr }
}

/**
 * 固定规模选组：每点取"最像的 size−1 个邻居之和"排序做种子 → 初始组 = 种子 + 其最像邻居
 * → 局部搜索（逐位尝试替换为池内任一股，组内两两得分之和上升即换）→ 多起点取最优。返回池下标。
 */
export const pickTwinGroup = (score: Float32Array, n: number, size: number, seeds: number): number[] => {
  if (n <= 0) {
    return []
  }
  const k = Math.min(size, n)
  if (k <= 1) {
    return [0]
  }
  const topK = (i: number): Array<[number, number]> => {
    const neighbors: Array<[number, number]> = []
    for (let j = 0; j < n; j++) {
      if (j !== i) neighbors.push([score[i * n + j] ?? 0, j])
    }
    neighbors.sort((a, b) => b[0] - a[0])
    return neighbors.slice(0, k - 1)
  }
  const sumPair = (g: number[]): number => {
    let sum = 0
    for (let a = 0; a < g.length; a++) {
      for (let b = a + 1; b < g.length; b++) sum += score[(g[a] ?? 0) * n + (g[b] ?? 0)] ?? 0
    }
    return sum
  }
  const ranked = Array.from({ length: n }, (_, i) => [topK(i).reduce((acc, x) => acc + x[0], 0), i] as [number, number])
  ranked.sort((a, b) => b[0] - a[0])
  let best: { g: number[]; sum: number } | null = null
  for (const [, seed] of ranked.slice(0, Math.max(1, seeds))) {
    const g = [seed, ...topK(seed).map((x) => x[1])]
    let current = sumPair(g)
    for (let pass = 0; pass < 20; pass++) {
      let improved = false
      for (let p = 0; p < g.length; p++) {
        const others = g.filter((_, q) => q !== p)
        const cur = g[p] ?? 0
        const base = others.reduce((acc, m) => acc + (score[cur * n + m] ?? 0), 0)
        let bestDelta = 1e-9
        let bestCandidate = -1
        for (let c = 0; c < n; c++) {
          if (g.includes(c)) continue
          let sum = 0
          for (const m of others) sum += score[c * n + m] ?? 0
          const delta = sum - base
          if (delta > bestDelta) {
            bestDelta = delta
            bestCandidate = c
          }
        }
        if (bestCandidate >= 0) {
          g[p] = bestCandidate
          current += bestDelta
          improved = true
        }
      }
      if (!improved) break
    }
    if (best == null || current > best.sum) {
      best = { g: [...g], sum: current }
    }
  }
  return best?.g ?? []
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
  /** 分钟涨跌幅曲线（四舍五入到 0.01） */
  s: number[]
}

export interface TwinResult {
  /** 有效曲线长度（分钟点数；终值 242，盘中快照为当前分钟数） */
  length: number
  /** 全部有效曲线数（零方差剔除后、入池前） */
  universeSize: number
  /** 异动池规模 */
  poolSize: number
  /** 组内两两得分均值 */
  score: number
  /** 组内两两曲线相关均值 */
  corr: number
  /** 组内最低曲线相关 */
  minCorr: number
  ampMin: number
  ampMax: number
  avgClose: number
  members: TwinMember[]
  /** 全市场均值曲线（全部有效股，含未入池；四舍五入到 0.01） */
  market: number[]
}

/** 服务端包装的视图模型（meta + 结果；/api/radar 与 SSR 共用） */
export interface TwinGroup extends TwinResult {
  /** 交易日 YYYY-MM-DD */
  date: string
  /** true = 收盘终值；false = 盘中快照 */
  final: boolean
  thresholds: TwinThresholds
}

const round = (v: number, digits: number): number => {
  const f = 10 ** digits
  return Math.round(v * f) / f
}

/** 走势趋同主流程：有效长度 → 曲线统计 → 剔除零方差 → 候选池 → 相似度矩阵 → 选组 → 视图模型 */
export const computeTwins = (rows: TwinCandidate[], th: TwinThresholds = TWIN_RULES): TwinResult | null => {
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
  const curves = rows.map((r): TwinCurve => ({ ...r, m: curveMetrics(r.s, length) })).filter((c) => c.m.std > MIN_STD)
  if (curves.length === 0) {
    return null
  }
  const pool = buildTwinPool(curves, th)
  if (pool.length === 0) {
    return null
  }
  const { score, corr } = twinSimilarity(pool, length)
  const picked = pickTwinGroup(score, pool.length, th.size, th.seeds)
  if (picked.length === 0) {
    return null
  }
  const n = pool.length
  const pairs = (picked.length * (picked.length - 1)) / 2
  let scoreSum = 0
  let corrSum = 0
  let minCorr = 1
  for (let a = 0; a < picked.length; a++) {
    for (let b = a + 1; b < picked.length; b++) {
      scoreSum += score[(picked[a] ?? 0) * n + (picked[b] ?? 0)] ?? 0
      const c = corr[(picked[a] ?? 0) * n + (picked[b] ?? 0)] ?? 0
      corrSum += c
      if (c < minCorr) minCorr = c
    }
  }
  const members = picked
    .map((i) => {
      const c = pool[i]
      if (c == null) {
        return null
      }
      let sum = 0
      for (const j of picked) {
        if (j !== i) sum += score[i * n + j] ?? 0
      }
      const s: number[] = []
      for (let k = 0; k < length; k++) s.push(round(c.s[k] ?? 0, 2))
      return {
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
        score: round(sum / Math.max(1, picked.length - 1), 3),
        s
      }
    })
    .filter((m): m is TwinMember => m != null)
    .sort((a, b) => b.score - a.score)
  const market: number[] = []
  for (let k = 0; k < length; k++) {
    let sum = 0
    for (const c of curves) sum += c.s[k] ?? 0
    market.push(round(sum / curves.length, 2))
  }
  const amps = members.map((m) => m.amp)
  return {
    length,
    universeSize: curves.length,
    poolSize: pool.length,
    score: round(scoreSum / Math.max(1, pairs), 3),
    corr: round(corrSum / Math.max(1, pairs), 3),
    minCorr: round(minCorr, 3),
    ampMin: Math.min(...amps),
    ampMax: Math.max(...amps),
    avgClose: round(members.reduce((acc, m) => acc + m.close, 0) / Math.max(1, members.length), 2),
    members,
    market
  }
}
