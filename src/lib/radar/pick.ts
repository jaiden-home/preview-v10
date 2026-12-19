import { TWIN_CLUSTER_RULES, isLimitUp, type TwinCluster, type TwinScope } from './twins'

// ==================== 策略选股 · 适度强势（p4；买卖口径 p3 不变）====================
// 选股演进（全部在 12-09~12-16 入组池上按 T+1 开 → T+2 收口径模拟，样本极短，只取方向简单、逐日一致的规则）：
//   p1「趋同跟涨」打分制：当天大涨 + 高量比 + 紧组 = 次日回落画像 → 弃；
//   p2「持续强势」入组 ≥2 天且均涨幅 ≥5%：成交量修正后转负（入组越久次日越差）→ 弃；
//   p4「适度强势」：单因子分桶显示 今日涨幅 3~7%（7~9.8% 为负）、所属组 6~10 只（有共识但不拥挤）、
//      组均分 <0.9（极紧组 −8%）为正；组合 3≤涨幅<7 & 组 6~10 只 等权 +6.3%（4/6 上涨日），
//      再按「贴近 5%」排序取前 5 = +10.5%（6/6 上涨日、回撤 0）——取此口径。
// 规则：选股池 = 当日入组个股且当日非涨停；条件 = closeMin ≤ 今日涨幅 < closeMax 且 groupMin ≤ 所属组只数 ≤ groupMax；
// 排序 = |今日涨幅 − 5%| ↑（贴近 5% 优先）→ |组只数 − 8| ↑ → 代码码点序；取前 topN。入组天数 / 均涨幅 / 缠论位置仅作展示列。
// 买卖（p3）：T+1 开盘买入（一字板放弃）→ T+2 收盘卖出，不设日内止损 / 止盈（止损被噪声打穿、同日双触发歧义大）。
// 纯函数、环境无关、带测试。

export interface TwinPickRules {
  /** 全局取前 N 只 */
  topN: number
  /** 入组天数 / 均涨幅展示列的回看窗口（交易日，含当日） */
  lookback: number
  /** 今日涨幅区间下限（%，含） */
  closeMin: number
  /** 今日涨幅区间上限（%，不含） */
  closeMax: number
  /** 所属趋同组只数下限（含） */
  groupMin: number
  /** 所属趋同组只数上限（含） */
  groupMax: number
}

export const PICK_RULES: TwinPickRules = { topN: 5, lookback: 5, closeMin: 3, closeMax: 7, groupMin: 6, groupMax: 10 }

/** 排序锚点：涨幅贴近 5%、组规模贴近 8 只 */
const CLOSE_ANCHOR = 5
const GROUP_ANCHOR = 8

/** 策略版本号（规则页徽章 / 指纹前缀；改规则时递增） */
export const PICK_VERSION = 'p4'

/** 成交口径：入选日 T → T+1 开盘买入 → T+2 收盘卖出（bar 下标相对 T） */
export const PICK_TRADE = { entryOffset: 1, exitOffset: 2, chanLookback: 40 } as const

/** 策略参数指纹：版本 / 规则 / 成交口径 / 聚类规则任一变化即视为新策略（服务端持久化的逐日选股结果全量重算） */
export const PICK_STRATEGY_KEY = `${PICK_VERSION}:${PICK_RULES.closeMin}~${PICK_RULES.closeMax}%&g${PICK_RULES.groupMin}~${PICK_RULES.groupMax}:top${PICK_RULES.topN}:${PICK_TRADE.entryOffset}o${PICK_TRADE.exitOffset}c:${JSON.stringify(TWIN_CLUSTER_RULES)}`

/** 某交易日入组池的一条成员（含涨停——只有当日入选才剔除涨停） */
export interface PickPoolEntry {
  code: string
  name: string
  /** 当日收盘涨跌幅（%） */
  close: number
  /** 所属趋同组下标（0 起） */
  group: number
  /** 所属组只数 */
  size: number
  /** 所属组首个共同标签 */
  tag: string | null
  volRatio: number | null
  /** 入选日缠论中枢位置（服务端按 kline_daily 预算，随入组池持久化；缺 → null） */
  chan?: ChanPosition | null
}

/** 某交易日的入组池（服务端按日持久化，供后续日展示入组天数 / 均涨幅） */
export interface PickDayPool {
  date: string
  pool: PickPoolEntry[]
}

/** 趋同组 → 当日入组池（全部组成员） */
export const poolOfGroups = (groups: ReadonlyArray<TwinCluster>): PickPoolEntry[] =>
  groups.flatMap((g, gi) =>
    g.members.map((m) => ({
      code: m.code,
      name: m.name,
      close: m.close,
      group: gi,
      size: g.size,
      tag: g.commonTags[0]?.name ?? null,
      volRatio: m.volRatio
    }))
  )

export interface TwinPick {
  code: string
  name: string
  /** 当日所属趋同组下标（0 起，与组卡片序号一致） */
  group: number
  /** 当日所属组只数 */
  size: number
  /** 当日所属组首个共同标签 */
  tag: string | null
  /** 当日收盘涨跌幅（%） */
  close: number
  volRatio: number | null
  /** 窗口内入组天数（含当日；展示列） */
  days: number
  /** 入组日涨跌幅均值（%；展示列） */
  avgClose: number
  /** 入组日最大涨幅（%；展示列） */
  maxClose: number
  /** 拟合得分 0~100 = 100 − |涨幅 − 5| × 10 − |组只数 − 8| × 5 */
  score: number
  /** 缠论中枢位置（入选日收盘相对最近中枢）：above / inside / below；无中枢或 K 线不足 → null（仅展示，不作过滤） */
  chan: ChanPosition | null
}

const round1 = (v: number): number => Math.round(v * 10) / 10
const round2 = (v: number): number => Math.round(v * 100) / 100
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * 策略选股：history = 按日期升序的入组池序列，末位 = 当日；当日入组且非涨停、涨幅落在 [closeMin, closeMax)、
 * 所属组只数落在 [groupMin, groupMax] 者，按 贴近 5% → 组规模贴近 8 → 代码 排序取前 topN。
 */
export const pickModerateStocks = (
  history: ReadonlyArray<PickDayPool>,
  rules: TwinPickRules = PICK_RULES
): TwinPick[] => {
  const today = history[history.length - 1]
  if (today == null) {
    return []
  }
  const stats = new Map<string, { days: number; sum: number; max: number }>()
  for (const d of history.slice(-rules.lookback)) {
    for (const e of d.pool) {
      const s = stats.get(e.code) ?? { days: 0, sum: 0, max: -Infinity }
      s.days += 1
      s.sum += e.close
      s.max = Math.max(s.max, e.close)
      stats.set(e.code, s)
    }
  }
  return today.pool
    .filter((e) => !isLimitUp(e.code, e.close))
    .filter(
      (e) =>
        e.close >= rules.closeMin && e.close < rules.closeMax && e.size >= rules.groupMin && e.size <= rules.groupMax
    )
    .map((e) => {
      const s = stats.get(e.code) ?? { days: 1, sum: e.close, max: e.close }
      const avg = s.sum / s.days
      return {
        code: e.code,
        name: e.name,
        group: e.group,
        size: e.size,
        tag: e.tag,
        close: e.close,
        volRatio: e.volRatio,
        days: s.days,
        avgClose: round2(avg),
        maxClose: round2(s.max),
        score: round1(Math.max(0, 100 - Math.abs(e.close - CLOSE_ANCHOR) * 10 - Math.abs(e.size - GROUP_ANCHOR) * 5)),
        chan: e.chan ?? null
      }
    })
    .sort(
      (a, b) =>
        Math.abs(a.close - CLOSE_ANCHOR) - Math.abs(b.close - CLOSE_ANCHOR) ||
        Math.abs(a.size - GROUP_ANCHOR) - Math.abs(b.size - GROUP_ANCHOR) ||
        byCode(a.code, b.code)
    )
    .slice(0, rules.topN)
}

// ==================== 缠论简化（包含合并 → 分型 → 笔 → 中枢 → 中枢位置；p3 仅作展示列，不作过滤）====================

export type ChanPosition = 'above' | 'inside' | 'below'

export interface ChanBar {
  high: number
  low: number
  close: number
}

export interface ChanFractal {
  type: 'top' | 'bottom'
  /** 合并序列下标 */
  i: number
  price: number
}

/** 包含关系合并：相邻 K 互相包含时按前趋势方向合并（向上取高高、向下取低低），close 取最新一根 */
export const mergeBars = (bars: ReadonlyArray<ChanBar>): ChanBar[] => {
  const out: ChanBar[] = []
  for (const b of bars) {
    const prev = out[out.length - 1]
    if (prev == null) {
      out.push({ ...b })
      continue
    }
    const inclusion = (b.high <= prev.high && b.low >= prev.low) || (b.high >= prev.high && b.low <= prev.low)
    if (!inclusion) {
      out.push({ ...b })
      continue
    }
    const before = out[out.length - 2]
    const up = before != null ? prev.close >= before.close : b.close >= prev.close
    prev.high = up ? Math.max(prev.high, b.high) : Math.min(prev.high, b.high)
    prev.low = up ? Math.max(prev.low, b.low) : Math.min(prev.low, b.low)
    prev.close = b.close
  }
  return out
}

/** 分型：顶 = 中间 K 的高、低点均高于两侧；底 = 均低于两侧（需合并后 ≥ 3 根） */
export const findFractals = (merged: ReadonlyArray<ChanBar>): ChanFractal[] => {
  const out: ChanFractal[] = []
  for (let i = 1; i < merged.length - 1; i++) {
    const a = merged[i - 1]!
    const c = merged[i]!
    const d = merged[i + 1]!
    if (c.high > a.high && c.high > d.high && c.low > a.low && c.low > d.low)
      out.push({ type: 'top', i, price: c.high })
    if (c.low < a.low && c.low < d.low && c.high < a.high && c.high < d.high)
      out.push({ type: 'bottom', i, price: c.low })
  }
  return out
}

/** 笔：分型交替成笔，相邻分型在合并序列中至少隔 minGap 根（近似笔的最小长度）；同向分型取更极端者 */
export const buildStrokes = (fractals: ReadonlyArray<ChanFractal>, minGap = 2): ChanFractal[] => {
  const strokes: ChanFractal[] = []
  for (const f of fractals) {
    const last = strokes[strokes.length - 1]
    if (last != null && last.type === f.type) {
      if ((f.type === 'top' && f.price > last.price) || (f.type === 'bottom' && f.price < last.price)) {
        strokes[strokes.length - 1] = f
      }
      continue
    }
    if (last != null && f.i - last.i < minGap) {
      continue
    }
    strokes.push(f)
  }
  return strokes
}

/** 中枢：最近 3 段（4 个笔端点）的价格区间重叠部分 [zd, zg]，无重叠或笔数不足 → null */
export const findPivot = (strokes: ReadonlyArray<ChanFractal>): { zd: number; zg: number } | null => {
  if (strokes.length < 4) {
    return null
  }
  const ends = strokes.slice(-4).map((s) => s.price)
  const segs = [0, 1, 2].map((k) => ({ lo: Math.min(ends[k]!, ends[k + 1]!), hi: Math.max(ends[k]!, ends[k + 1]!) }))
  const zg = Math.min(...segs.map((s) => s.hi))
  const zd = Math.max(...segs.map((s) => s.lo))
  return zg > zd ? { zd, zg } : null
}

/** 入选日收盘相对最近中枢的位置；K 线不足（< 10 根）或无中枢 → null */
export const chanPosition = (bars: ReadonlyArray<ChanBar>): ChanPosition | null => {
  if (bars.length < 10) {
    return null
  }
  const pivot = findPivot(buildStrokes(findFractals(mergeBars(bars))))
  if (pivot == null) {
    return null
  }
  const close = bars[bars.length - 1]!.close
  return close > pivot.zg ? 'above' : close < pivot.zd ? 'below' : 'inside'
}

// ==================== 成交口径（p3）：T+1 开盘买 → T+2 收盘卖 ====================

export interface TradeBar {
  /** 该 bar 的交易日（YYYY-MM-DD，kline_daily.trade_date；纯函数测试可不传） */
  date?: string
  open: number
  high: number
  low: number
  close: number
}

/** ok = 已按 T+2 收盘结算；limit_open = T+1 一字涨停买不进（放弃）；pending = T+1 / T+2 尚未落库 */
export type TradeStatus = 'ok' | 'limit_open' | 'pending'

export interface TradeResult {
  ret: number | null
  /** 买入价（T+1 open）与买入日 */
  entry: number | null
  entryDate: string | null
  /** 卖出价（T+2 close）与卖出日 */
  exit: number | null
  exitDate: string | null
  status: TradeStatus
}

/** 各板块涨停幅度（%）：双创 20 / 北交所 30 / 其余 10（与 isLimitUp 同口径） */
const limitPct = (code: string): number => (/^(30|68)/.test(code) ? 20 : /^(8|4|92)/.test(code) ? 30 : 10)

/** 单笔成交：bars[0] = 入选日 T（需 close），bars[1] = T+1，bars[2] = T+2 */
export const resolveTrade = (bars: ReadonlyArray<TradeBar>, code: string): TradeResult => {
  const base = bars[0]
  const entryBar = bars[PICK_TRADE.entryOffset]
  const exitBar = bars[PICK_TRADE.exitOffset]
  if (base == null || entryBar == null) {
    return { ret: null, entry: null, entryDate: null, exit: null, exitDate: null, status: 'pending' }
  }
  const oneWordLimit =
    entryBar.high === entryBar.low && base.close > 0 && entryBar.open >= base.close * (1 + (limitPct(code) - 0.2) / 100)
  if (oneWordLimit) {
    return { ret: null, entry: null, entryDate: null, exit: null, exitDate: null, status: 'limit_open' }
  }
  if (exitBar == null) {
    return {
      ret: null,
      entry: entryBar.open,
      entryDate: entryBar.date ?? null,
      exit: null,
      exitDate: null,
      status: 'pending'
    }
  }
  return {
    ret: round2((exitBar.close / entryBar.open - 1) * 100),
    entry: entryBar.open,
    entryDate: entryBar.date ?? null,
    exit: exitBar.close,
    exitDate: exitBar.date ?? null,
    status: 'ok'
  }
}

// ==================== 回测（v2.142）：逐个已落库交易日选股 → p3 成交口径（T+1 开盘买、T+2 收盘卖，等权）====================

export interface PickBacktestPick extends TwinPick {
  /** 成交收益（%）= T+2 close / T+1 open − 1；未结算 → null */
  ret: number | null
  /** 买入价 / 买入日（T+1）、卖出价 / 卖出日（T+2）；未到 → null */
  entry: number | null
  entryDate: string | null
  exit: number | null
  exitDate: string | null
  /** ok / limit_open（一字板放弃）/ pending */
  status: TradeStatus
}

/** 回测输入：某交易日的选股结果（服务端持久化，收益按 kline_daily 读取时解析） */
export interface PickBacktestInput {
  date: string
  /** true = 收盘终值；false = 盘中快照（终值落库后重算覆盖） */
  final: boolean
  picks: PickBacktestPick[]
}

export interface PickBacktestDay extends PickBacktestInput {
  /** 当日入选等权次日收益（%）；无入选 / T+1 未到 → null */
  dayReturn: number | null
  /** 当日收益已知的入选只数 / 盈利只数 */
  scored: number
  wins: number
  /** 累计净值（起始 1；dayReturn 为 null 时沿用前值） */
  nav: number
}

export interface PickBacktestSummary {
  /** 累计收益（%）= 期末净值 − 1 */
  returnPct: number
  /** 有收益数据的交易日数 / 其中上涨日数 */
  scoredDays: number
  winDays: number
  /** 有收益数据的入选只数 / 其中盈利只数 */
  scoredPicks: number
  winPicks: number
  /** 最大回撤（%，正值） */
  maxDrawdown: number
}

export interface PickBacktest {
  days: PickBacktestDay[]
  summary: PickBacktestSummary
}

/** 回测视图（随 RadarTwinsView 下发）：范围 + 尚未回填的交易日数（> 0 时客户端轮询补齐） */
export interface PickBacktestView extends PickBacktest {
  scope: TwinScope
  pending: number
}

/** 回测汇总：逐日等权次日收益 → 复利净值（起始 1）+ 胜率 / 最大回撤；空输入 → 净值 1 的空汇总 */
export const summarizeBacktest = (inputs: ReadonlyArray<PickBacktestInput>): PickBacktest => {
  let nav = 1
  let peak = 1
  let maxDrawdown = 0
  let scoredDays = 0
  let winDays = 0
  let scoredPicks = 0
  let winPicks = 0
  const days: PickBacktestDay[] = inputs.map((d) => {
    const rets = d.picks.map((p) => p.ret).filter((r): r is number => r != null)
    const scored = rets.length
    const wins = rets.filter((r) => r > 0).length
    const dayReturn = scored === 0 ? null : round2(rets.reduce((a, r) => a + r, 0) / scored)
    if (dayReturn != null) {
      nav *= 1 + dayReturn / 100
      scoredDays += 1
      if (dayReturn > 0) winDays += 1
    }
    peak = Math.max(peak, nav)
    maxDrawdown = Math.max(maxDrawdown, (1 - nav / peak) * 100)
    scoredPicks += scored
    winPicks += wins
    return { ...d, dayReturn, scored, wins, nav: Math.round(nav * 10000) / 10000 }
  })
  return {
    days,
    summary: {
      returnPct: round2((nav - 1) * 100),
      scoredDays,
      winDays,
      scoredPicks,
      winPicks,
      maxDrawdown: round2(maxDrawdown)
    }
  }
}
