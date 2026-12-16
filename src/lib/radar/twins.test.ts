import { describe, expect, it } from 'vitest'
import {
  bestLagCorrelation,
  clusterCurves,
  clusterTwins,
  computeTwins,
  conceptMentionStats,
  curveMetrics,
  isLimitUp,
  minuteLabel,
  pctSeriesFromPoints,
  smoothSeries,
  timeShareAxis,
  TWIN_CLUSTER_RULES,
  type TwinCandidate
} from './twins'

// ==================== 走势趋同纯函数测试 ====================
// 口径锁定：分钟轴 / 分时点解析 / 曲线统计 / 候选池范围 / 相似度（相关 × 振幅比）/ 贪心紧密团聚类。

const AXIS = timeShareAxis()
const T = AXIS.length

/** 基准形状：早盘下探到 −4，午后拉到 +5（振幅 9，收盘上涨，异动达标） */
const baseShape = (i: number): number => (i < 121 ? (-4 * i) / 121 : -4 + (9 * (i - 121)) / (T - 122))

const makeRow = (
  code: string,
  scale: number,
  offset = 0,
  volRatio: number | null = null,
  noise = 0,
  concept: string | null = null
): TwinCandidate => {
  const s = new Float64Array(T)
  for (let i = 0; i < T; i++) s[i] = baseShape(i) * scale + offset + noise * Math.sin(i * 0.7)
  return {
    code,
    name: code,
    concept,
    volRatio,
    prevClose: 10,
    s,
    lastIdx: T - 1
  }
}

/** 由分组 + 组间相似度构造对称得分矩阵：组内 intra，组间 inter， outsiders 与所有人 out */
const matrix = (clusters: number[][], intra: number, inter: number, n: number, out = 0.3): Float32Array => {
  const m = new Float32Array(n * n)
  for (let i = 0; i < n; i++) m[i * n + i] = 1
  const of = (i: number): number => clusters.findIndex((c) => c.includes(i))
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = of(i)
      const b = of(j)
      const v = a >= 0 && a === b ? intra : a < 0 || b < 0 ? out : inter
      m[i * n + j] = v
      m[j * n + i] = v
    }
  }
  return m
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

describe('smoothSeries / bestLagCorrelation', () => {
  it('中心滑动平均：窗口 3，两端缩窗', () => {
    const s = Float64Array.from([0, 0, 0, 10, 0, 0, 0])
    const out = smoothSeries(s, 7, 3)
    expect(Array.from(out).map((v) => Math.round(v * 100) / 100)).toEqual([0, 0, 3.33, 3.33, 3.33, 0, 0])
  })

  it('最佳时移相关：同一脉冲错开 3 分钟，零时移相关低、±5 分钟内取到 ≈1', () => {
    const a = new Float64Array(40)
    const b = new Float64Array(40)
    a[10] = 1
    b[13] = 1
    expect(bestLagCorrelation(a, b, 40, 0)).toBeLessThan(0.5)
    expect(bestLagCorrelation(a, b, 40, 5)).toBeGreaterThan(0.95)
    // 超出搜索半径 → 仍只看零时移
    expect(bestLagCorrelation(a, b, 40, 2)).toBeLessThan(0.5)
  })
})

describe('clusterTwins', () => {
  it('紧密团成组、小组不成组、外围股留作未入组（输出未入组下标）', () => {
    const score = matrix(
      [
        [0, 1, 2, 3],
        [4, 5]
      ],
      0.95,
      0.4,
      7
    )
    const r = clusterTwins(score, 7, { ...TWIN_CLUSTER_RULES, minSize: 3 })
    expect(r.groups).toEqual([[0, 1, 2, 3]])
    expect(r.ungrouped).toEqual([4, 5, 6]) // 4/5 只有两只 + 外围 6
    const loose = clusterTwins(score, 7, { ...TWIN_CLUSTER_RULES, minSize: 2 })
    expect(loose.groups).toEqual([
      [0, 1, 2, 3],
      [4, 5]
    ])
    expect(loose.ungrouped).toEqual([6])
  })

  it('maxSize 封顶：保留组内均分最高的 maxSize 只，其余回填失败后未入组', () => {
    const score = matrix([[0, 1, 2, 3, 4]], 0.9, 0.3, 5)
    const r = clusterTwins(score, 5, { ...TWIN_CLUSTER_RULES, minSize: 3, maxSize: 3 })
    expect(r.groups).toEqual([[0, 1, 2]])
    expect(r.ungrouped).toEqual([3, 4])
  })

  it('链式相似不并入：A~B、B~C 但 A≁C（平均连接下 C 与 {A,B} 均距超切树阈值）', () => {
    const m = new Float32Array(9)
    m[0] = m[4] = m[8] = 1
    m[1] = m[3] = 0.9 // 0~1
    m[5] = m[7] = 0.9 // 1~2
    m[2] = m[6] = 0.5 // 0~2
    const r = clusterTwins(m, 3, { ...TWIN_CLUSTER_RULES, minSize: 2 })
    expect(r.groups).toEqual([[0, 1]])
    expect(r.ungrouped).toEqual([2])
  })

  it('回填：切树外的股与整组均值 ≥ tau − 0.05 则加入，略低则未入组', () => {
    // 0/1/2 紧密 0.95；3 对三只 0.76 → 回填；4 对三只 0.74 → 未入组
    const score = matrix([[0, 1, 2]], 0.95, 0.3, 5)
    for (const k of [0, 1, 2]) {
      score[3 * 5 + k] = score[k * 5 + 3] = 0.76
      score[4 * 5 + k] = score[k * 5 + 4] = 0.74
    }
    score[3 * 5 + 4] = score[4 * 5 + 3] = 0.75
    const r = clusterTwins(score, 5, { ...TWIN_CLUSTER_RULES })
    expect(r.groups).toEqual([[0, 1, 2, 3]])
    expect(r.ungrouped).toEqual([4])
  })

  it('修剪：回填进来的成员若与组内某只最低相似度 < tau − 0.30，逐个移除均值最低者直到紧凑', () => {
    // 3 与 1 像（0.95）、与 2 较像（0.90）但与 0 只有 0.45：均值 0.77 可回填，最低 0.45 < 0.5 → 3 被修剪
    const score = matrix([[0, 1, 2]], 0.95, 0.3, 4)
    score[3 * 4 + 1] = score[1 * 4 + 3] = 0.95
    score[3 * 4 + 2] = score[2 * 4 + 3] = 0.9
    score[3 * 4 + 0] = score[0 * 4 + 3] = 0.45
    const r = clusterTwins(score, 4, { ...TWIN_CLUSTER_RULES })
    expect(r.groups).toEqual([[0, 1, 2]])
    expect(r.ungrouped).toEqual([3])
  })

  it('空池 → 无组', () => {
    expect(clusterTwins(new Float32Array(0), 0)).toEqual({ groups: [], ungrouped: [] })
  })
})

describe('computeTwins', () => {
  const rows: TwinCandidate[] = [
    // A 组：同形状、振幅 ~9、带微小噪声（涨幅 5.0 ~ 5.25）；概念：5 只机器人部件 + 1 只精密制造
    ...Array.from({ length: 6 }, (_, k) =>
      makeRow(`A${k}`, 1 + 0.01 * k, 0, null, 0.05, k === 5 ? '精密制造' : '机器人部件')
    ),
    // B 组：同形状但振幅 ×1.8（相关 ≈ 1，振幅比 ≈ 0.56 → 与 A 组互不并入）；涨幅 ~9 → 排在 A 组前
    ...Array.from({ length: 3 }, (_, k) => makeRow(`B${k}`, 1.8 + 0.01 * k, 0, null, 0.05, '液冷服务器')),
    // C 组：同形状但整体下移 6（close ≈ −1，下跌异动）→ 仅 abnormal-down / all 范围入池
    makeRow('C0', 1, -6),
    makeRow('C1', 1.01, -6),
    makeRow('C2', 0.99, -6),
    // D：全天一字（零方差）→ 剔除出有效曲线
    makeRow('D0', 0),
    // E：同形状小振幅（振幅 2.7 / 5 分钟拉升 2.7，无量比）→ 非异动，仅 all 范围入池；振幅比 0.3 不并入
    makeRow('E0', 0.3),
    // F：小振幅但量比 2.5 → 经量比进池；振幅比 0.3 不并入
    makeRow('F0', 0.3, 0, 2.5),
    // 大盘 crowd：20 只小振幅跟随盘（振幅 1.8%）→ 残差振幅中位数由它们决定（1.8 → 门槛 2× = 3.6）
    ...Array.from({ length: 20 }, (_, k) => makeRow(`M${k}`, 0.2))
  ]
  const rules = { ...TWIN_CLUSTER_RULES, minSize: 3 }
  /** 平盘大盘（全零）：残差退化为原始曲线，异动判定退化为绝对口径，便于断言 */
  const flat = { market: new Float64Array(T) }
  const codes = (g: { members: { code: string }[] }): string[] => g.members.map((m) => m.code)

  it('abnormal-up：收盘上涨 + 异动（对标大盘）入池；同形同幅成组、同形大振幅另成组、小振幅未入组；组与成员按涨幅降序', () => {
    const result = computeTwins(rows, 'abnormal-up', undefined, rules, flat)
    expect(result).not.toBeNull()
    expect(result!.length).toBe(242)
    expect(result!.universeSize).toBe(34) // 35 − D（一字）
    // 大盘基准：crowd 决定残差振幅中位数 1.8%，门槛 = 2× = 3.6%
    expect(result!.benchmark.residAmpMedian).toBeCloseTo(1.8, 2)
    expect(result!.benchmark.ampCutoff).toBeCloseTo(3.6, 2)
    expect(result!.benchmark.close).toBe(0)
    expect(result!.poolSize).toBe(10) // A6 + B3 + F1（C 下跌、E/crowd 非异动：振幅 1.8~2.7 < 3.6）
    // 组按平均涨幅降序：B（~+9%）在 A（~+5%）前
    expect(result!.groups.map((g) => codes(g).sort())).toEqual([
      ['B0', 'B1', 'B2'],
      ['A0', 'A1', 'A2', 'A3', 'A4', 'A5']
    ])
    expect(result!.ungrouped).toBe(1) // F
    // 组内成员按涨幅降序：A5（scale 1.05）→ A0（scale 1.0）
    expect(codes(result!.groups[1]!)).toEqual(['A5', 'A4', 'A3', 'A2', 'A1', 'A0'])
    // A 组振幅比接近 1 → 组内均分明显高于 B 组与 A 的 0.56 量级
    expect(result!.groups[1]!.score).toBeGreaterThan(0.9)
    expect(result!.groups[1]!.corr).toBeGreaterThan(0.98)
    expect(result!.groups[1]!.ampMax - result!.groups[1]!.ampMin).toBeLessThan(1)
    expect(result!.groups[1]!.upCount).toBe(6)
    // 概念分布：按只数降序（A 组 5 机器人部件 + 1 精密制造；B 组全为液冷服务器）
    expect(result!.groups[1]!.concepts).toEqual([
      { name: '机器人部件', count: 5 },
      { name: '精密制造', count: 1 }
    ])
    expect(result!.groups[0]!.concepts).toEqual([{ name: '液冷服务器', count: 3 }])
    // 跨组概念提及统计：三个概念各被 1 组提及 → 按只数降序（5 / 3 / 1，与提及组数口径同序）
    expect(conceptMentionStats(result!.groups)).toEqual([
      { name: '机器人部件', groups: 1, stocks: 5 },
      { name: '液冷服务器', groups: 1, stocks: 3 },
      { name: '精密制造', groups: 1, stocks: 1 }
    ])
    // 现价 = 昨收 10 × (1 + 涨幅)
    const a0 = result!.groups[1]!.members.find((m) => m.code === 'A0')
    expect(a0?.close).toBeCloseTo(5, 1)
    expect(a0?.price).toBeCloseTo(10.5, 1)
    // 注入的平盘大盘曲线原样输出
    expect(result!.market).toHaveLength(242)
    expect(result!.market[0]).toBe(0)
  })

  it('未注入大盘时 = 全市场均值曲线（含 C 组三只的 −6 偏移 → −18/34）', () => {
    const result = computeTwins(rows, 'abnormal-up', undefined, rules)
    expect(result!.market[0]).toBeCloseTo(-18 / 34, 2)
    expect(result!.benchmark.close).toBeCloseTo((5 * 6.15 + 5 * 5.43 - 3 + 3 + 20) / 34, 1)
  })

  it('abnormal-down：仅收盘下跌的异动股入池，自成一组（涨幅降序）；all：C 并入同形同幅的 A 组', () => {
    const down = computeTwins(rows, 'abnormal-down', undefined, rules, flat)
    expect(down?.poolSize).toBe(3) // C0 / C1 / C2
    expect(down?.groups).toHaveLength(1)
    // 涨幅降序：C1（5×1.01−6 = −0.95）> C0（−1.0）> C2（−1.05）
    expect(codes(down!.groups[0]!)).toEqual(['C1', 'C0', 'C2'])
    expect(down!.groups[0]!.upCount).toBe(0)
    expect(down!.groups[0]!.avgClose).toBeLessThan(0)
    expect(down!.ungrouped).toBe(0)
    const all = computeTwins(rows, 'all', undefined, rules, flat)
    expect(all?.poolSize).toBe(34)
    // 组按平均涨幅降序：B（~+9%）→ A+C 合并组（6 涨 3 跌，均 ~+3.1%）→ crowd 20 只（+1.0）
    expect(all?.groups.map((g) => g.size)).toEqual([3, 9, 20])
    expect(codes(all!.groups[1]!).slice(-3).sort()).toEqual(['C0', 'C1', 'C2'])
    expect(all?.ungrouped).toBe(2) // E、F（振幅比 ≤ 0.3 不并入）
  })

  it('池不足 minSize → 无组全部未入组；空输入 / 有效长度不足 → null', () => {
    expect(computeTwins([])).toBeNull()
    const short = makeRow('S0', 1)
    short.lastIdx = 0
    expect(computeTwins([short])).toBeNull()
    const few = computeTwins(
      [makeRow('N0', 1), makeRow('N1', 1.01, 0, null, 0.05)],
      'abnormal-up',
      undefined,
      undefined,
      flat
    )
    expect(few?.groups).toEqual([])
    expect(few?.ungrouped).toBe(2)
  })

  it('对标大盘：与大盘同形的高振幅股残差为零 → 剔除；独立于大盘的小走势经超额收盘入池', () => {
    // 大盘 = 2 倍基准形状（振幅 18，收盘 +10）
    const marketCurve = new Float64Array(T)
    for (let i = 0; i < T; i++) marketCurve[i] = baseShape(i) * 2
    const follower = makeRow('N0', 2) // 原始振幅 18（绝对口径下必是异动），但与大盘同形 → 残差恒 0 → 不算异动
    const indep = makeRow('N2', 0.3) // 原始振幅 2.7（绝对口径下非异动），残差 = −1.7b（振幅 15.3，超额收盘 −8.5）→ 异动
    const result = computeTwins([follower, indep], 'abnormal-up', undefined, rules, { market: marketCurve })
    expect(result?.universeSize).toBe(2)
    expect(result?.poolSize).toBe(1) // 仅 indep（经超额收盘入池）
    expect(result?.benchmark.close).toBeCloseTo(10, 1)
    expect(result?.benchmark.residAmpMedian).toBeCloseTo(15.3 / 2, 2) // (0 + 15.3) / 2
  })

  it('封板股单独成族：同形不同振幅的涨停股不受振幅因子影响归一组，非封板的同形股不进该组', () => {
    // 三只主板封板（收 +10）：振幅 18 / 10.8 / 7.2（低点 −8 / −0.8 / +4），形状同为基准 b
    const limitRows: TwinCandidate[] = [
      makeRow('600001', 2, 0), // 5×2 = 10
      makeRow('600002', 1.2, 4), // 5×1.2 + 4 = 10
      makeRow('600003', 0.8, 6), // 5×0.8 + 6 = 10
      makeRow('600004', 1, 5) // 收 10，振幅 9
    ]
    // 非封板：同形，收 5（与封板组振幅 7~18 不等）
    const plain = makeRow('600009', 1, 0)
    const result = computeTwins([...limitRows, plain], 'abnormal-up', undefined, rules, flat)
    expect(result?.poolSize).toBe(5)
    const family = result!.groups.find((g) => g.limitCount === g.size)
    expect(family?.members.map((m) => m.code).sort()).toEqual(['600001', '600002', '600003', '600004'])
    expect(result!.ungrouped).toBe(1) // 非封板同形股落单
    expect(isLimitUp('301502', 20.01)).toBe(true)
    expect(isLimitUp('301502', 10.04)).toBe(false) // 双创 20cm：+10% 不算封板
    expect(isLimitUp('002364', 9.98)).toBe(true)
  })

  it('盘中快照：有效长度由各曲线 lastIdx 最大值决定；选中组曲线随长度裁剪', () => {
    // 放大并整体抬到 0 上方：午后拉升段被截掉后振幅仍 ≥ 8、收盘仍为正，池非空
    const live = Array.from({ length: 4 }, (_, k) => makeRow(`A${k}`, 3 * (1 + 0.01 * k), 15, null, 0.05))
    live[0]!.lastIdx = 120
    live[1]!.lastIdx = 150
    live[2]!.lastIdx = 150
    live[3]!.lastIdx = 149
    const result = computeTwins(live, 'abnormal-up', undefined, { ...rules, minSize: 4 }, flat)
    expect(result?.length).toBe(151)
    expect(result?.groups[0]?.size).toBe(4)
    const curves = clusterCurves(live, result!.length, result!.groups[0]!)
    expect(curves).toHaveLength(4)
    expect(curves[0]?.s).toHaveLength(151)
    expect(curves.map((m) => m.code).sort()).toEqual(['A0', 'A1', 'A2', 'A3'])
  })
})

describe('conceptMentionStats', () => {
  it('跨组汇总：只数降序 → 提及组数降序（CPO 被 3 组提到但只数少，排在 5 只的通信设备之后）；无概念 / 空输入 → 空', () => {
    const groups = [
      {
        concepts: [
          { name: 'PCB', count: 2 },
          { name: 'CPO', count: 1 }
        ]
      },
      {
        concepts: [
          { name: 'PCB', count: 2 },
          { name: 'CPO', count: 1 }
        ]
      },
      {
        concepts: [
          { name: 'CPO', count: 1 },
          { name: '自动化设备', count: 2 }
        ]
      },
      { concepts: [{ name: '通信设备', count: 5 }] },
      // 同只数同组数：按名称码点序定序（通 U+901A < 锂 U+9502），不随 locale 变化——SSR 与水合一致
      { concepts: [{ name: '锂电池概念', count: 2 }] },
      { concepts: [] }
    ]
    expect(conceptMentionStats(groups)).toEqual([
      { name: '通信设备', groups: 1, stocks: 5 },
      { name: 'PCB', groups: 2, stocks: 4 },
      { name: 'CPO', groups: 3, stocks: 3 },
      { name: '自动化设备', groups: 1, stocks: 2 },
      { name: '锂电池概念', groups: 1, stocks: 2 }
    ])
    expect(conceptMentionStats([])).toEqual([])
  })
})
