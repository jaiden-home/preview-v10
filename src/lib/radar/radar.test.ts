import { describe, expect, it } from 'vitest'
import { DEFAULT_B_POINT } from '../trading/signal'
import {
  filterRadarRows,
  isLimitUp,
  limitUpThreshold,
  parseRadarDate,
  radarFirstDir,
  radarSignalKinds,
  scanStock,
  sortRadarRows,
  type RadarBar
} from './radar'
import type { RadarRow } from './types'

/** 生成升序日 K：close 序列，high = max(close, prevClose) + 0.05（逐日抬高），low = close − 0.1，日期逐日递增 */
const mkBars = (closes: number[], highs?: number[]): RadarBar[] => {
  const dt = new Date(2026, 0, 5)
  return closes.map((close, i) => {
    const d = new Date(dt)
    d.setDate(d.getDate() + i)
    const p = (x: number): string => `${x}`.padStart(2, '0')
    return {
      tradeDate: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
      open: closes[Math.max(0, i - 1)]!,
      high: highs?.[i] ?? Math.max(close, closes[Math.max(0, i - 1)]!) + 0.05,
      low: close - 0.1,
      close,
      volume: 1000
    }
  })
}

const dateOf = (bars: RadarBar[], i: number): string => bars[i]!.tradeDate

/** 70 根平盘 10 元（垫足 MA60）+ 三日强涨（+3% / +1.9% / +1.9%），索引 72 为默认口径 B 点 */
const FLAT = 70
const B_IDX = FLAT + 2
const bPointCloses = [
  ...Array<number>(FLAT).fill(10),
  10.3, // R1 = +3%
  10.495, // R2 ≈ +1.9%
  10.695 // R3 ≈ +1.9%；R2 + R3 ≈ 3.8% ≥ R1 × 50%，R3 ≥ R2 × 15%
]

describe('parseRadarDate', () => {
  it('合法 YYYY-MM-DD 原样返回；格式非法 / 日历越界 / 空 → null', () => {
    expect(parseRadarDate('2026-12-04')).toBe('2026-12-04')
    expect(parseRadarDate('2026-02-30')).toBeNull()
    expect(parseRadarDate('2026-13-01')).toBeNull()
    expect(parseRadarDate('20261204')).toBeNull()
    expect(parseRadarDate('')).toBeNull()
    expect(parseRadarDate(null)).toBeNull()
    expect(parseRadarDate(undefined)).toBeNull()
  })
})

describe('涨停判定', () => {
  it('主板 10% / 创业板·科创板 20%，容差 0.05；无涨幅（首根）不判定', () => {
    expect(limitUpThreshold('main')).toBe(10)
    expect(limitUpThreshold('gem')).toBe(20)
    expect(limitUpThreshold('star')).toBe(20)
    expect(isLimitUp(9.96, 'main')).toBe(true)
    expect(isLimitUp(9.94, 'main')).toBe(false)
    expect(isLimitUp(19.96, 'gem')).toBe(true)
    expect(isLimitUp(10.0, 'gem')).toBe(false)
    expect(isLimitUp(null, 'main')).toBe(false)
  })
})

describe('scanStock', () => {
  it('当日无 K 线（停牌）→ null', () => {
    const bars = mkBars([10, 10.1, 10.2])
    expect(scanStock(bars, '2030-01-01', DEFAULT_B_POINT, bars[0]!.tradeDate)).toBeNull()
  })

  it('涨幅 / 均线比：基准 = 上一根收盘；不足 60 根均线比为 null', () => {
    const bars = mkBars([10, 10.3, 10.2])
    const scan = scanStock(bars, dateOf(bars, 2), DEFAULT_B_POINT, bars[0]!.tradeDate)
    expect(scan).not.toBeNull()
    expect(scan!.pct).toBeCloseTo((10.2 / 10.3 - 1) * 100, 6)
    expect(scan!.close).toBe(10.2)
    expect(scan!.maRatio).toBeNull()
    expect(scan!.bPoint).toBe(false)
    expect(scan!.newHigh).toBe(false)
  })

  it('首根（窗口起点）涨幅为 null，不构成任何信号', () => {
    const bars = mkBars([10, 10.3])
    const scan = scanStock(bars, dateOf(bars, 0), DEFAULT_B_POINT, bars[0]!.tradeDate)
    expect(scan!.pct).toBeNull()
    expect(scan!.bPoint).toBe(false)
  })

  it('创半年新高：严格高于前 120 根全部最高价；平高不算；不足 120 根不判定', () => {
    const flat = Array<number>(121).fill(10)
    const breakout = mkBars([...flat, 10.2], [...flat.map(() => 10.1), 10.25])
    const hit = scanStock(breakout, dateOf(breakout, 121), DEFAULT_B_POINT, breakout[0]!.tradeDate)
    expect(hit!.newHigh).toBe(true)
    // 平高（当日最高 = 前 120 根最高）不算新高
    const equal = mkBars([...flat, 10.2], [...flat.map(() => 10.1), 10.1])
    expect(scanStock(equal, dateOf(equal, 121), DEFAULT_B_POINT, equal[0]!.tradeDate)!.newHigh).toBe(false)
    // 仅 120 根之前（不足）不判定
    const short = mkBars([...Array<number>(120).fill(10), 10.2], [...Array<number>(120).fill(10.1), 10.25])
    expect(scanStock(short, dateOf(short, 120), DEFAULT_B_POINT, short[0]!.tradeDate)!.newHigh).toBe(true)
    const shorter = mkBars([...Array<number>(119).fill(10), 10.2], [...Array<number>(119).fill(10.1), 10.25])
    expect(scanStock(shorter, dateOf(shorter, 119), DEFAULT_B_POINT, shorter[0]!.tradeDate)!.newHigh).toBe(false)
  })

  it('B 点：默认口径（3 日强涨 + MA30 + 动能保护）在窗口末日命中', () => {
    const bars = mkBars(bPointCloses)
    const date = dateOf(bars, B_IDX)
    const scan = scanStock(bars, date, DEFAULT_B_POINT, bars[0]!.tradeDate)
    expect(scan!.bPoint).toBe(true)
    expect(scan!.pct).toBeCloseTo((10.695 / 10.495 - 1) * 100, 6)
    expect(scan!.maRatio).not.toBeNull()
    expect(scan!.newHigh).toBe(false)
  })

  it('B 点配对：持仓期内再来一组强涨不出新 B；起点落在两组之间（signalFrom）则重新武装', () => {
    // 第一组 B（索引 B_IDX）后无 S：35 根锯齿（偶数位 10.72 / 奇数位 10.74，无 3 日连涨、不破均线、无三连阴，
    // 且末根为跌日避免与后续强涨连成链）垫出 MA 预热，再走一组三日强涨（末 3 根）
    const zigzag = Array.from({ length: 35 }, (_, k) => (k % 2 === 0 ? 10.72 : 10.74))
    const closes = [...bPointCloses, ...zigzag, 11.0, 11.2, 11.4]
    const bars = mkBars(closes)
    const last = dateOf(bars, closes.length - 1)
    // 从窗口起点配对：第一枚 B 未配对（持仓中）→ 第二组不出 B
    expect(scanStock(bars, last, DEFAULT_B_POINT, bars[0]!.tradeDate)!.bPoint).toBe(false)
    // 自第一组 B 之后重新起算（空仓 + 足够 MA 预热）→ 第二组末日出 B
    const rearm = dateOf(bars, B_IDX + 2)
    expect(scanStock(bars, last, DEFAULT_B_POINT, rearm, rearm)!.bPoint).toBe(true)
  })

  it('pairingStart 之前的强涨不开仓（B 仅在起始日之后产出）', () => {
    const bars = mkBars(bPointCloses)
    const date = dateOf(bars, B_IDX)
    // 起始日设在 B 日之后 → 不出 B
    expect(scanStock(bars, date, DEFAULT_B_POINT, '2099-01-01')!.bPoint).toBe(false)
  })
})

const row = (over: Partial<RadarRow> & { code: string }): RadarRow => ({
  name: over.code,
  exchange: 'SZ',
  concept: null,
  category: null,
  price: 10,
  pct: 1,
  maRatio: 1,
  bPoint: false,
  newHigh: false,
  limitUp: false,
  candidate: false,
  dayRank: null,
  rising: false,
  chain: null,
  ...over
})

const rows: RadarRow[] = [
  row({
    code: '000002',
    name: '万科A',
    concept: '房地产',
    category: '地产',
    pct: 3.1,
    bPoint: true,
    candidate: true,
    dayRank: 3,
    rising: true,
    chain: '1→2→3'
  }),
  row({ code: '600519', name: '贵州茅台', concept: '白酒', category: '消费', pct: -0.5, limitUp: false }),
  row({
    code: '300750',
    name: '宁德时代',
    concept: '电池',
    category: '新能源',
    pct: 20.0,
    limitUp: true,
    newHigh: true
  }),
  row({
    code: '000858',
    name: '五粮液',
    concept: '白酒',
    category: '消费',
    pct: 2.0,
    bPoint: true,
    maRatio: null,
    dayRank: null
  })
]

describe('radarSignalKinds', () => {
  it('按展示序返回命中种类：候选 → B 点 → 新高 → 涨停', () => {
    expect(radarSignalKinds(rows[2]!)).toEqual(['newhigh', 'limitup'])
    expect(radarSignalKinds(rows[0]!)).toEqual(['candidate', 'bpoint'])
    expect(radarSignalKinds(rows[1]!)).toEqual([])
  })
})

describe('filterRadarRows', () => {
  it('信号筛选：bpoint 含候选；各类型互不串扰；all 全量', () => {
    expect(filterRadarRows(rows, 'all', '').map((r) => r.code)).toEqual(['000002', '600519', '300750', '000858'])
    expect(filterRadarRows(rows, 'candidate', '').map((r) => r.code)).toEqual(['000002'])
    expect(filterRadarRows(rows, 'bpoint', '').map((r) => r.code)).toEqual(['000002', '000858'])
    expect(filterRadarRows(rows, 'newhigh', '').map((r) => r.code)).toEqual(['300750'])
    expect(filterRadarRows(rows, 'limitup', '').map((r) => r.code)).toEqual(['300750'])
  })

  it('关键词：代码 / 名称 / 概念 / 大类 子串，忽略首尾空白与大小写', () => {
    expect(filterRadarRows(rows, 'all', ' 600519 ').map((r) => r.code)).toEqual(['600519'])
    expect(filterRadarRows(rows, 'all', '茅台').map((r) => r.code)).toEqual(['600519'])
    expect(filterRadarRows(rows, 'all', '白酒').map((r) => r.code)).toEqual(['600519', '000858'])
    expect(filterRadarRows(rows, 'all', '地产').map((r) => r.code)).toEqual(['000002'])
    expect(filterRadarRows(rows, 'all', '不存在')).toEqual([])
  })

  it('信号筛选与关键词叠加（AND）', () => {
    expect(filterRadarRows(rows, 'bpoint', '白酒').map((r) => r.code)).toEqual(['000858'])
    expect(filterRadarRows(rows, 'limitup', '白酒')).toEqual([])
  })
})

describe('sortRadarRows', () => {
  it('默认：信号强度优先级（候选 < B 点 < 新高 < 仅涨停）→ 涨幅降序 → 代码', () => {
    const mixed: RadarRow[] = [
      row({ code: '000003', pct: 5, limitUp: true }),
      row({ code: '000001', pct: 9, newHigh: true }),
      row({ code: '000004', pct: 9, newHigh: true }),
      row({ code: '000002', pct: 1, bPoint: true }),
      row({ code: '000005', pct: 0.5, candidate: true, bPoint: true })
    ]
    expect(sortRadarRows(mixed, null).map((r) => r.code)).toEqual(['000005', '000002', '000001', '000004', '000003'])
  })

  it('按列排序：null 恒排末尾（不随方向翻转），同值按代码', () => {
    expect(sortRadarRows(rows, { key: 'pct', dir: 'desc' }).map((r) => r.code)).toEqual([
      '300750',
      '000002',
      '000858',
      '600519'
    ])
    expect(sortRadarRows(rows, { key: 'pct', dir: 'asc' }).map((r) => r.code)).toEqual([
      '600519',
      '000858',
      '000002',
      '300750'
    ])
    // 均线比仅 000858 为 null：非 null 三者同值按代码序，null 恒末尾
    expect(sortRadarRows(rows, { key: 'maRatio', dir: 'desc' }).map((r) => r.code)).toEqual([
      '000002',
      '300750',
      '600519',
      '000858'
    ])
    expect(sortRadarRows(rows, { key: 'maRatio', dir: 'asc' }).map((r) => r.code)).toEqual([
      '000002',
      '300750',
      '600519',
      '000858'
    ])
    // 日榜名次仅 000002 有值（#3），其余 null 恒末尾
    expect(sortRadarRows(rows, { key: 'dayRank', dir: 'asc' }).map((r) => r.code)).toEqual([
      '000002',
      '000858',
      '300750',
      '600519'
    ])
    expect(sortRadarRows(rows, { key: 'dayRank', dir: 'desc' }).map((r) => r.code)).toEqual([
      '000002',
      '000858',
      '300750',
      '600519'
    ])
  })

  it('首击方向：名次升序、其余降序', () => {
    expect(radarFirstDir('dayRank')).toBe('asc')
    expect(radarFirstDir('pct')).toBe('desc')
    expect(radarFirstDir('maRatio')).toBe('desc')
  })
})
