import { describe, expect, it } from 'vitest'
import {
  TWIN_RULES,
  computeTwins,
  curveMetrics,
  minuteLabel,
  pctSeriesFromPoints,
  pickTwinGroup,
  timeShareAxis,
  type TwinCandidate
} from './twins'

// ==================== 走势趋同纯函数测试 ====================
// 口径锁定：分钟轴 / 分时点解析 / 曲线统计 / 候选池（收盘上涨 + 异动）/ 相似度（相关 × 振幅比）/ 选组。

const AXIS = timeShareAxis()
const T = AXIS.length

/** 基准形状：早盘下探到 −4，午后拉到 +5（振幅 9，收盘上涨，异动达标） */
const baseShape = (i: number): number => (i < 121 ? (-4 * i) / 121 : -4 + (9 * (i - 121)) / (T - 122))

const makeRow = (code: string, scale: number, offset = 0, volRatio: number | null = null, noise = 0): TwinCandidate => {
  const s = new Float64Array(T)
  for (let i = 0; i < T; i++) s[i] = baseShape(i) * scale + offset + noise * Math.sin(i * 0.7)
  return {
    code,
    name: code,
    concept: null,
    volRatio,
    prevClose: 10,
    s,
    lastIdx: T - 1
  }
}

describe('timeShareAxis', () => {
  it('规范分钟轴：242 点，0930~1130 + 1300~1500', () => {
    expect(AXIS).toHaveLength(242)
    expect(AXIS[0]).toBe('0930')
    expect(AXIS[120]).toBe('1130')
    expect(AXIS[121]).toBe('1300')
    expect(AXIS[241]).toBe('1500')
    expect(minuteLabel(0)).toBe('09:30')
    expect(minuteLabel(241)).toBe('15:00')
    expect(minuteLabel(999)).toBe('--:--')
  })
})

describe('pctSeriesFromPoints', () => {
  it('解析腾讯分时点为相对昨收涨跌幅：缺失分钟前向填充、非交易分钟忽略', () => {
    const r = pctSeriesFromPoints(
      [
        '0925 10.00 1 1',
        '0930 10.10 5635 6722555.00',
        '0932 10.20 41829 50002557.27',
        '1130 10.50 1 1',
        '1300 10.40 1 1',
        '1500 10.00 1 1',
        '1506 9.90 1 1'
      ],
      10
    )
    expect(r).not.toBeNull()
    expect(r?.s[0]).toBeCloseTo(1, 6)
    expect(r?.s[1]).toBeCloseTo(1, 6) // 0931 缺失 → 沿用 0930 价
    expect(r?.s[2]).toBeCloseTo(2, 6)
    expect(r?.s[120]).toBeCloseTo(5, 6)
    expect(r?.s[121]).toBeCloseTo(4, 6)
    expect(r?.s[241]).toBeCloseTo(0, 6)
    expect(r?.lastIdx).toBe(241)
    expect(r?.missing).toBe(237) // 242 个交易分钟只给了 5 个点，其余前向填充
  })

  it('盘中快照：有效长度止于最后一个真实点，尾部沿用末价', () => {
    const r = pctSeriesFromPoints(['0930 10.00 1 1', '0931 10.10 1 1', '0932 10.20 1 1'], 10)
    expect(r?.lastIdx).toBe(2)
    expect(r?.s[3]).toBeCloseTo(2, 6) // 轴长恒 242，尾部沿用末价（不计入有效长度）
    expect(r?.missing).toBe(0)
  })

  it('昨收无效 / 无交易分钟点 → null', () => {
    expect(pctSeriesFromPoints(['0930 10.1 1 1'], 0)).toBeNull()
    expect(pctSeriesFromPoints(['0925 10.1 1 1'], 10)).toBeNull()
    expect(pctSeriesFromPoints([], 10)).toBeNull()
  })
})

describe('curveMetrics', () => {
  it('收盘/高低/振幅/5 分钟快速涨跌按有效长度计算', () => {
    const s = Float64Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const m = curveMetrics(s, 11)
    expect(m.close).toBe(10)
    expect(m.hi).toBe(10)
    expect(m.lo).toBe(0)
    expect(m.amp).toBe(10)
    expect(m.maxUp).toBe(5) // s[5]-s[0]
    expect(m.maxDn).toBe(5) // 单调上行：最小 5 分钟差也是 +5
    expect(m.std).toBeGreaterThan(0)
    // 有效长度 6：只看前 6 点
    expect(curveMetrics(s, 6).close).toBe(5)
    expect(curveMetrics(s, 6).hi).toBe(5)
  })
})

describe('pickTwinGroup', () => {
  it('最大权团：完美三元组优先于外围股', () => {
    // 0/1/2 两两 0.98；3 与所有人仅 0.60
    const w = [
      [1, 0.98, 0.98, 0.6],
      [0.98, 1, 0.98, 0.6],
      [0.98, 0.98, 1, 0.6],
      [0.6, 0.6, 0.6, 1]
    ]
    const score = new Float32Array(w.flat())
    const g = pickTwinGroup(score, 4, 3, 5)
    expect([...g].sort()).toEqual([0, 1, 2])
  })

  it('规模超过池大小：全选；空池：空', () => {
    expect(pickTwinGroup(new Float32Array([1, 0.5, 0.5, 1]), 2, 10, 3).sort()).toEqual([0, 1])
    expect(pickTwinGroup(new Float32Array(0), 0, 10, 3)).toEqual([])
  })
})

describe('computeTwins', () => {
  it('形状相同、振幅接近的组被选中；同形大振幅被振幅比压出，下跌 / 一字 / 非异动不进池', () => {
    const rows: TwinCandidate[] = [
      // A 组：同形状、振幅 ~9、带微小噪声
      ...Array.from({ length: 6 }, (_, k) => makeRow(`A${k}`, 1 + 0.01 * k, 0, null, 0.05)),
      // B 组：同形状但振幅 ×1.8（相关 ≈ 1，振幅比 ≈ 0.56）
      ...Array.from({ length: 3 }, (_, k) => makeRow(`B${k}`, 1.8 + 0.01 * k, 0, null, 0.05)),
      // C：同形状但收盘下跌（close = −1）→ 不进池
      makeRow('C0', 1, -6),
      // D：全天一字（零方差）→ 剔除出有效曲线
      makeRow('D0', 0),
      // E：同形状小振幅（振幅 2.7 / 5 分钟拉升 2.7，无量比）→ 非异动，不进池
      makeRow('E0', 0.3),
      // F：小振幅但量比 2.5 → 经量比进池
      makeRow('F0', 0.3, 0, 2.5)
    ]
    const result = computeTwins(rows, { ...TWIN_RULES, size: 6, seeds: 10 })
    expect(result).not.toBeNull()
    expect(result?.length).toBe(242)
    expect(result?.universeSize).toBe(12) // 13 − D（一字）
    expect(result?.poolSize).toBe(10) // A6 + B3 + F1（C 收盘下跌、E 非异动）
    expect(result?.members.map((m) => m.code).sort()).toEqual(['A0', 'A1', 'A2', 'A3', 'A4', 'A5'])
    // 组内得分：A 组振幅比接近 1，得分应明显高于 B 组的 0.56 量级
    expect(result?.score).toBeGreaterThan(0.9)
    expect(result!.ampMax - result!.ampMin).toBeLessThan(1) // 若混入 B 组（振幅 16）会 > 7
    expect(result?.avgClose).toBeGreaterThan(0)
    for (const m of result?.members ?? []) {
      expect(m.s).toHaveLength(242)
      expect(m.close).toBeGreaterThan(0)
      expect(m.price).toBeGreaterThan(10) // 现价 = 昨收 10 × (1 + 涨幅)
    }
    // A0：基准形状收盘 +5 → 现价 ≈ 10.50
    const a0 = result?.members.find((m) => m.code === 'A0')
    expect(a0?.close).toBeCloseTo(5, 1)
    expect(a0?.price).toBeCloseTo(10.5, 1)
    // 成员按组内得分降序
    const scores = (result?.members ?? []).map((m) => m.score)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
    // 全市场均值曲线：全部有效股等权均值（含 C 的 −6 偏移）
    expect(result?.market).toHaveLength(242)
    expect(result?.market[0]).toBeCloseTo(-0.5, 5)
  })

  it('空输入 / 有效长度不足 / 池为空 → null', () => {
    expect(computeTwins([])).toBeNull()
    const short = makeRow('S0', 1)
    short.lastIdx = 0
    expect(computeTwins([short])).toBeNull()
    // 全部收盘下跌：池空
    expect(computeTwins([makeRow('N0', 1, -6), makeRow('N1', 1, -6)])).toBeNull()
  })

  it('盘中快照：有效长度由各曲线 lastIdx 最大值决定', () => {
    // 放大并整体抬到 0 上方：午后拉升段被截掉后振幅仍 ≥ 8、收盘仍为正，池非空
    const rows = Array.from({ length: 4 }, (_, k) => makeRow(`A${k}`, 3 * (1 + 0.01 * k), 15, null, 0.05))
    rows[0]!.lastIdx = 120
    rows[1]!.lastIdx = 150
    rows[2]!.lastIdx = 150
    rows[3]!.lastIdx = 149
    const result = computeTwins(rows, { ...TWIN_RULES, size: 4 })
    expect(result?.length).toBe(151)
    expect(result?.members).toHaveLength(4)
    expect(result?.members[0]?.s).toHaveLength(151)
    expect(result?.market).toHaveLength(151)
  })
})
