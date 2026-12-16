// ==================== 走势趋同（选股雷达）纯函数域 ====================
// 环境无关（服务端计算 + 测试共用，禁止引入 node:sqlite）。
// 口径：
//   ① 曲线 = 相对昨收的分钟涨跌幅（09:30~11:30 / 13:00~15:00 共 242 个交易分钟点，腾讯分时点同口径解析）
//   ② 候选池按范围取，异动对标大盘（残差 = 个股曲线 − 全市场均值曲线，剔除大盘共振后的独立走势）：
//      abnormal-up = 收盘上涨且异动；abnormal-down = 收盘下跌且异动；all = 全部有效曲线。异动 = 任一：
//      残差振幅 ≥ ampFactor × 当日残差振幅中位数（随市况自适应）/ 残差 5 分钟快速涨跌 ≥ fastMin / 超额收盘 |残差收盘| ≥ excessMin / 量比 ≥ volRatioMin
//   ③ 相似度 = Pearson 曲线相关 × min(振幅)/max(振幅)——形状要像、振幅也要接近（纯相关会把"同形不同幅"排前）
//   ④ 聚类 = 贪心紧密团生长：按"紧密邻居数"从密到疏选种子 → 候选逐个加入，要求与组内平均相似度 ≥ tau 且最低 ≥ tau − 0.15
//      → 成员 ≥ minSize 才成组（上限 maxSize），无人匹配的归"未入组"
//   ⑤ 排序 = 组按平均涨幅降序（同幅按组内均得分），组内成员按涨幅降序（同幅按组内得分）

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
  /** 入组门槛（固定标准档 0.80；用户 12-16 要求只保留一档）：与组内成员平均相似度 ≥ tau，且最低 ≥ tau − MIN_SLACK */
  tau: number
}

export const TWIN_CLUSTER_RULES: TwinClusterRules = { minSize: 3, maxSize: 60, tau: 0.8 }

/** 最低相似度相对 tau 的容差 */
const MIN_SLACK = 0.15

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

/** 全池两两相似度矩阵（对称，对角 1）：score = 曲线相关 × 振幅比；O(n²·length) */
export const twinScoreMatrix = (pool: TwinCurve[], z: Float32Array, length: number): Float32Array => {
  const n = pool.length
  const t = Math.max(1, length)
  const score = new Float32Array(n * n)
  for (let i = 0; i < n; i++) {
    score[i * n + i] = 1
    const ai = pool[i]?.m.amp ?? 0
    const a = i * t
    for (let j = i + 1; j < n; j++) {
      let dot = 0
      const b = j * t
      for (let k = 0; k < t; k++) dot += (z[a + k] ?? 0) * (z[b + k] ?? 0)
      const c = dot / t
      const aj = pool[j]?.m.amp ?? 0
      const ratio = Math.max(ai, aj) > 0 ? Math.min(ai, aj) / Math.max(ai, aj) : 1
      const v = c * ratio
      score[i * n + j] = v
      score[j * n + i] = v
    }
  }
  return score
}

/**
 * 贪心紧密团生长：
 *   密度 = 与多少只股相似度 ≥ tau（一次算完，静态）→ 按密度降序（同密度按下标）取未分配股做种子
 *   → 候选 = 种子的紧密邻居（≥ tau 且未分配）→ 每轮挑"与当前成员平均相似度最高"且 均值 ≥ tau、最低 ≥ tau − 0.15 的候选加入
 *   → 新成员加入后候选集收窄为"与新成员 ≥ tau − 0.15"的交集 → 成员 ≥ minSize 成组（≤ maxSize），否则该种子标记不再做种子
 */
export const growTwinClusters = (
  score: Float32Array,
  n: number,
  rules: TwinClusterRules = TWIN_CLUSTER_RULES
): { groups: number[][]; ungrouped: number } => {
  const { minSize, maxSize, tau } = rules
  const minTau = tau - MIN_SLACK
  const density = new Uint32Array(n)
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if ((score[i * n + j] ?? 0) >= tau) {
        density[i] += 1
        density[j] += 1
      }
    }
  }
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => density[b]! - density[a]! || a - b)
  const taken = new Uint8Array(n)
  const seeded = new Uint8Array(n)
  const groups: number[][] = []
  for (const seed of order) {
    if (taken[seed] === 1 || seeded[seed] === 1) {
      continue
    }
    seeded[seed] = 1
    if (density[seed]! < minSize - 1) {
      continue
    }
    const members = [seed]
    taken[seed] = 1
    let candidates: number[] = []
    for (let j = 0; j < n; j++) {
      if (j !== seed && taken[j] === 0 && (score[seed * n + j] ?? 0) >= tau) candidates.push(j)
    }
    while (candidates.length > 0 && members.length < maxSize) {
      let best = -1
      let bestMean = -Infinity
      for (const c of candidates) {
        let sum = 0
        let min = Infinity
        for (const m of members) {
          const v = score[c * n + m] ?? 0
          sum += v
          if (v < min) min = v
        }
        const mean = sum / members.length
        if (mean >= tau && min >= minTau && mean > bestMean) {
          bestMean = mean
          best = c
        }
      }
      if (best < 0) {
        break
      }
      taken[best] = 1
      members.push(best)
      const last = best
      candidates = candidates.filter((j) => j !== last && (score[last * n + j] ?? 0) >= minTau)
    }
    if (members.length >= minSize) {
      groups.push(members)
    } else {
      for (const m of members) {
        taken[m] = 0
      }
    }
  }
  let ungrouped = 0
  for (let i = 0; i < n; i++) {
    if (taken[i] === 0) ungrouped++
  }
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
  /** 成员按涨幅降序（同幅按组内得分） */
  members: TwinMember[]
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
  const z = zNormalize(pool, length)
  const score = twinScoreMatrix(pool, z, length)
  const { groups: rawGroups, ungrouped } = growTwinClusters(score, pool.length, rules)
  const groups: TwinCluster[] = rawGroups
    .map((members): TwinCluster => {
      let scoreSum = 0
      let corrSum = 0
      let minCorr = 1
      const memberScores = new Float64Array(members.length)
      for (let a = 0; a < members.length; a++) {
        for (let b = a + 1; b < members.length; b++) {
          const i = members[a] ?? 0
          const j = members[b] ?? 0
          const sc = score[i * pool.length + j] ?? 0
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
          const c = pool[i]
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
        members: list
      }
    })
    .sort((a, b) => b.avgClose - a.avgClose || b.score - a.score || b.size - a.size)
  return { length, universeSize: curves.length, poolSize: pool.length, groups, ungrouped, market, benchmark }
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
  date: string
  /** true = 收盘终值；false = 盘中快照 */
  final: boolean
  scope: TwinScope
  thresholds: TwinThresholds
  rules: TwinClusterRules
  /** 选中组下标（无组时 -1）及带曲线的成员 */
  selected: { index: number; members: TwinMemberCurve[] }
}
