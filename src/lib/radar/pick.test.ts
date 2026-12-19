import { describe, expect, it } from 'vitest'
import {
  PICK_RULES,
  PICK_STRATEGY_KEY,
  buildStrokes,
  chanPosition,
  findFractals,
  findPivot,
  mergeBars,
  pickModerateStocks,
  poolOfGroups,
  resolveTrade,
  summarizeBacktest,
  type PickBacktestInput,
  type PickDayPool
} from './pick'
import type { TwinCluster, TwinMember } from './twins'

// ==================== 策略选股 · 适度强势（p4）纯函数测试 ====================
// 口径锁定：选股池 = 当日入组且非涨停；条件 = 3 ≤ 今日涨幅 < 7 且 所属组 6~10 只；排序 = 贴近 5% → 组规模贴近 8 → 代码。

const member = (code: string, close: number): TwinMember => ({
  code,
  name: `N${code}`,
  concept: null,
  price: 10,
  close,
  hi: close,
  lo: -close,
  amp: 5,
  maxUp: 3,
  volRatio: 1.5,
  score: 0.9
})

const cluster = (members: TwinMember[], tag: string | null = null): TwinCluster => ({
  size: members.length,
  score: 0.9,
  corr: 0.95,
  minCorr: 0.8,
  ampMin: 0,
  ampMax: 0,
  avgClose: members.reduce((a, m) => a + m.close, 0) / Math.max(1, members.length),
  upCount: members.length,
  limitCount: 0,
  concepts: [],
  commonTags: tag ? [{ name: tag, count: members.length }] : [],
  members
})

describe('poolOfGroups', () => {
  it('趋同组 → 入组池：全部成员（含涨停）带上组下标、组只数与组首个共同标签', () => {
    const pool = poolOfGroups([
      cluster([member('600001', 20), member('600002', 3)], '机器人概念'),
      cluster([member('300001', 5)])
    ])
    expect(pool).toEqual([
      { code: '600001', name: 'N600001', close: 20, group: 0, size: 2, tag: '机器人概念', volRatio: 1.5 },
      { code: '600002', name: 'N600002', close: 3, group: 0, size: 2, tag: '机器人概念', volRatio: 1.5 },
      { code: '300001', name: 'N300001', close: 5, group: 1, size: 1, tag: null, volRatio: 1.5 }
    ])
  })
})

describe('pickModerateStocks（p4 适度强势）', () => {
  /** day(date, [[code, close, size], …])：每股一列，size = 所属组只数（同组同 size） */
  const day = (date: string, entries: Array<[string, number, number]>): PickDayPool => ({
    date,
    pool: entries.map(([code, close, size], gi) => ({
      code,
      name: `N${code}`,
      close,
      group: gi,
      size,
      tag: null,
      volRatio: 1.5
    }))
  })
  // 当日 D2：A 5%（组 8）贴 5%；B 4%（组 8）；C 6.9%（组 7）；D 3%（组 6）；E 7%（出区间）；F 2.9%（出区间）；
  // G 5%（组 5，组太小）；H 5%（组 11，组太大）；I 20%（300 开头，涨停）；J 5%（组 8，与 A 同分 → 代码序）
  const today = day('D2', [
    ['A', 5, 8],
    ['B', 4, 8],
    ['C', 6.9, 7],
    ['D', 3, 6],
    ['E', 7, 8],
    ['F', 2.9, 8],
    ['G', 5, 5],
    ['H', 5, 11],
    ['300I', 20, 8],
    ['J', 5, 8]
  ] as Array<[string, number, number]>)
  const prior = day('D1', [
    ['A', 6, 8],
    ['B', 4, 8]
  ])

  it('条件：当日非涨停 · 3 ≤ 涨幅 < 7 · 组 6~10 只；排序 贴近 5% → 组规模贴近 8 → 代码；取前 5', () => {
    const picks = pickModerateStocks([prior, today])
    expect(picks.map((p) => p.code)).toEqual(['A', 'J', 'B', 'C', 'D']) // 贴近 5%：A/J 差 0（按代码）→ B 差 1 → C 差 1.9 → D 差 2
    expect(picks[0]).toEqual({
      code: 'A',
      name: 'NA',
      group: 0,
      size: 8,
      tag: null,
      close: 5,
      volRatio: 1.5,
      days: 2,
      avgClose: 5.5,
      maxClose: 6,
      score: 100,
      chan: null
    })
    // 得分：B 4% 组 8 → 100 − 10 = 90；C 6.9% 组 7 → 100 − 19 − 5 = 76
    expect(picks.find((p) => p.code === 'B')!.score).toBe(90)
    expect(picks.find((p) => p.code === 'C')!.score).toBe(76)
    // 入组天数 / 均涨幅仅展示：B 两日 → days 2、avg 4
    expect(picks.find((p) => p.code === 'B')).toMatchObject({ days: 2, avgClose: 4 })
  })

  it('规则可覆盖：放宽涨幅 / 组规模区间、调整 topN；空历史 → 空', () => {
    expect(
      pickModerateStocks([prior, today], { ...PICK_RULES, closeMin: 2, closeMax: 8, groupMin: 5, groupMax: 11 }).map(
        (p) => p.code
      )
    ).toEqual(['A', 'J', 'G', 'H', 'B']) // G/H 同为 5%（组规模差同 3，按代码）→ B 差 1
    expect(pickModerateStocks([prior, today], { ...PICK_RULES, topN: 2 }).map((p) => p.code)).toEqual(['A', 'J'])
    expect(pickModerateStocks([])).toEqual([])
  })

  it('展示列：入组天数 / 均涨幅按 lookback 窗口统计（含涨停日），当日涨停不入选', () => {
    const hist = [day('D1', [['A', 20, 8]]), day('D2', [['A', 6, 8]]), today]
    const a = pickModerateStocks(hist).find((p) => p.code === 'A')!
    expect(a).toMatchObject({ days: 3, avgClose: 10.33, maxClose: 20 }) // (20 + 6 + 5) / 3
    expect(pickModerateStocks([today]).some((p) => p.code === '300I')).toBe(false)
  })
})

describe('缠论简化：包含合并 / 分型 / 笔 / 中枢 / 中枢位置（p3 展示列）', () => {
  const bar = (high: number, low: number, close = (high + low) / 2) => ({ high, low, close })

  it('包含合并：后 K 被前 K 包含时按前趋势合并（向上取高高 / 低低），不包含则保留', () => {
    // 8/6 → 10/7 → 12/8 → 11/9（被 12/8 包含：向上趋势 → max(12,11) / max(8,9)）
    const merged = mergeBars([bar(8, 6), bar(10, 7), bar(12, 8), bar(11, 9)])
    expect(merged).toHaveLength(3)
    expect(merged[2]).toMatchObject({ high: 12, low: 9 })
    // 向下趋势：8/6 → 7/5 → 7/5.5（包含）→ min(7,7) / min(5,5.5)
    expect(mergeBars([bar(9, 7), bar(8, 6), bar(7, 5), bar(7, 5.5)])[2]).toMatchObject({ high: 7, low: 5 })
  })

  it('分型：顶 / 底要求中间 K 高低点均高于 / 低于两侧；笔需交替、至少隔 2 根、同向取更极端者', () => {
    const merged = [
      bar(5, 3),
      bar(6, 3.5),
      bar(7, 4),
      bar(6, 3.5),
      bar(5, 3),
      bar(4, 2.5),
      bar(5, 3),
      bar(6, 3.5),
      bar(7, 3.5),
      bar(3.5, 2),
      bar(5, 3),
      bar(6, 3.5),
      bar(8, 4.5),
      bar(7, 4)
    ]
    expect(findFractals(merged).map((f) => `${f.type}@${f.i}`)).toEqual(['top@2', 'bottom@5', 'bottom@9', 'top@12'])
    // bottom@5:2.5 被更低的 bottom@9:2 替换；间距 2 下 top@12 与 bottom@9 相隔 3 成笔
    expect(buildStrokes(findFractals(merged)).map((s) => `${s.type}@${s.i}:${s.price}`)).toEqual([
      'top@2:7',
      'bottom@9:2',
      'top@12:8'
    ])
    // 间距 4：bottom@5（距 top@2 仅 3）与 top@12（距 bottom@9 仅 3）都不成笔
    expect(buildStrokes(findFractals(merged), 4).map((s) => `${s.type}@${s.i}`)).toEqual(['top@2', 'bottom@9'])
  })

  it('中枢 = 最近 3 段重叠区，无重叠 / 笔数不足 → null；中枢位置 above / inside / below；K 线不足 → null', () => {
    expect(findPivot([])).toBeNull()
    // 端点 10 → 4 → 8 → 3 → 9（相邻间距 2 成笔）：段 [4,10] [4,8] [3,8] → 重叠 [4,8]
    const ends = [10, 4, 8, 3, 9].map((price, i) => ({
      type: i % 2 === 0 ? ('top' as const) : ('bottom' as const),
      i: i * 2,
      price
    }))
    expect(findPivot(buildStrokes(ends))).toEqual({ zd: 4, zg: 8 })
    // 间距 1 不成笔 → 无中枢
    expect(findPivot(buildStrokes(ends.map((e) => ({ ...e, i: e.i / 2 }))))).toBeNull()
    // 周期 6 的三角波：顶 13 / 底 8 交替 → 中枢 [8,13]
    const wave = [bar(10, 9), bar(12, 10), bar(13, 11), bar(12, 10), bar(10, 9), bar(9, 8)]
    const range = Array.from({ length: 4 }, () => wave).flat()
    expect(chanPosition(range)).toBe('inside')
    expect(chanPosition([...range.slice(0, -1), bar(20, 9, 19)])).toBe('above')
    expect(chanPosition([...range.slice(0, -1), bar(10, 1, 2)])).toBe('below')
    expect(chanPosition(range.slice(0, 9))).toBeNull()
  })
})

describe('resolveTrade（p3 成交：T+1 开盘买 → T+2 收盘卖）', () => {
  const T = { date: '2026-12-17', open: 10, high: 11, low: 9.9, close: 10.8 }
  const d1 = { date: '2026-12-18', open: 11, high: 11.8, low: 10.6, close: 11.5 }
  const d2 = { date: '2026-12-21', open: 11.6, high: 12, low: 11.2, close: 11.9 }

  it('正常：收益 = T+2 close / T+1 open − 1，带买入日 / 卖出日；缺 T+1 → pending；缺 T+2 → pending 但带买入价 / 买入日', () => {
    expect(resolveTrade([T, d1, d2], '600001')).toEqual({
      ret: 8.18,
      entry: 11,
      entryDate: '2026-12-18',
      exit: 11.9,
      exitDate: '2026-12-21',
      status: 'ok'
    })
    expect(resolveTrade([T], '600001')).toEqual({
      ret: null,
      entry: null,
      entryDate: null,
      exit: null,
      exitDate: null,
      status: 'pending'
    })
    expect(resolveTrade([T, d1], '600001')).toEqual({
      ret: null,
      entry: 11,
      entryDate: '2026-12-18',
      exit: null,
      exitDate: null,
      status: 'pending'
    })
  })

  it('bar 不带日期（纯函数场景）→ 买入日 / 卖出日为 null，不影响结算', () => {
    const bare = ({ open, high, low, close }: { open: number; high: number; low: number; close: number }) => ({
      open,
      high,
      low,
      close
    })
    expect(resolveTrade([bare(T), bare(d1), bare(d2)], '600001')).toMatchObject({
      entryDate: null,
      exitDate: null,
      status: 'ok'
    })
  })

  it('T+1 一字涨停买不进 → limit_open（主板 ≥9.8% / 双创 ≥19.8%）；一字跌停可买（正常结算）', () => {
    const oneWordMain = { open: 11.88, high: 11.88, low: 11.88, close: 11.88 } // 10.8 × 1.1
    expect(resolveTrade([T, oneWordMain, d2], '600001').status).toBe('limit_open')
    const oneWordGem = { open: 12.5, high: 12.5, low: 12.5, close: 12.5 } // +15.7% 对双创不算涨停
    expect(resolveTrade([T, oneWordGem, d2], '300001').status).toBe('ok')
    const limitDown = { open: 9.72, high: 9.72, low: 9.72, close: 9.72 }
    expect(resolveTrade([T, limitDown, d2], '600001').status).toBe('ok')
  })
})

describe('summarizeBacktest（逐日等权收益回测）', () => {
  const pick = (code: string, ret: number | null) => ({
    code,
    name: code,
    group: 0,
    size: 8,
    tag: null,
    close: 5,
    volRatio: 1.5,
    days: 2,
    avgClose: 6,
    maxClose: 7,
    score: 36,
    chan: null,
    entry: 10,
    entryDate: '2026-12-18',
    exit: 10.2,
    exitDate: '2026-12-21',
    status: 'ok' as const,
    ret
  })
  const input = (date: string, rets: Array<number | null>): PickBacktestInput => ({
    date,
    final: true,
    picks: rets.map((r, i) => pick(`60000${i}${rets.length}`, r))
  })

  it('逐日等权收益复利成净值；无收益日沿用前值；胜率按日 / 按只；最大回撤按峰值计算', () => {
    const r = summarizeBacktest([
      input('2026-12-09', [2, -1, null]),
      input('2026-12-10', [3]),
      input('2026-12-11', []),
      input('2026-12-12', [-4, null])
    ])
    expect(r.days.map((d) => [d.date, d.dayReturn, d.scored, d.wins, d.nav])).toEqual([
      ['2026-12-09', 0.5, 2, 1, 1.005], // (2 − 1) / 2，null 不计入
      ['2026-12-10', 3, 1, 1, 1.0352], // 1.005 × 1.03 = 1.03515
      ['2026-12-11', null, 0, 0, 1.0352], // 空仓日沿用前值
      ['2026-12-12', -4, 1, 0, 0.9937] // 1.03515 × 0.96 = 0.993744；峰值 1.03515 → 回撤 4%
    ])
    expect(r.summary).toEqual({
      returnPct: -0.63,
      scoredDays: 3,
      winDays: 2,
      scoredPicks: 4,
      winPicks: 2,
      maxDrawdown: 4
    })
  })

  it('全部 T+2 未到（最新两日）→ 净值恒 1、汇总为零；空输入同', () => {
    const r = summarizeBacktest([input('2026-12-18', [null, null])])
    expect(r.days[0]).toMatchObject({ dayReturn: null, nav: 1, scored: 0, wins: 0 })
    expect(r.summary).toEqual({ returnPct: 0, scoredDays: 0, winDays: 0, scoredPicks: 0, winPicks: 0, maxDrawdown: 0 })
    expect(summarizeBacktest([])).toEqual({
      days: [],
      summary: { returnPct: 0, scoredDays: 0, winDays: 0, scoredPicks: 0, winPicks: 0, maxDrawdown: 0 }
    })
  })

  it('策略指纹包含版本 / 规则 / 成交口径 / 聚类规则（任一变化即不同）', () => {
    expect(PICK_STRATEGY_KEY).toContain('p4:3~7%&g6~10:top5:1o2c')
    expect(PICK_STRATEGY_KEY).toContain('tau')
  })
})
