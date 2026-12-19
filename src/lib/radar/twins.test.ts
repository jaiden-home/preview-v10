import { describe, expect, it } from 'vitest'
import {
  bestLagCorrelation,
  clusterCurves,
  clusterTwins,
  computeTwins,
  countCommonTags,
  curveMetrics,
  isGenericTag,
  isLimitUp,
  minuteLabel,
  pctSeriesFromPoints,
  smoothSeries,
  tagMentionStats,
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
    // 共同标签（v2.140）：stock_tags 注入后按组内 ≥2 只共有汇总，泛化标签不计；仅泛化 / 无标签的成员回落主概念
    const tags = new Map<string, string[]>([
      ['A0', ['融资融券', '减速器', '人形机器人']],
      ['A1', ['融资融券', '减速器']],
      ['A2', ['减速器', '人形机器人', '机器人概念', '华为持股']],
      ['A3', ['融资融券', '深股通']], // 只有泛化标签 → 视为无共同标签，回落主概念 机器人部件
      ['A4', ['人形机器人', '广东板块']],
      ['A5', ['人形机器人', '2026中报预增', 'QFII重仓']] // 持有共有标签时不回落（精密制造 不出现）
    ])
    const tagged = computeTwins(rows, 'abnormal-up', undefined, rules, { ...flat, tags })!
    // 每股只取一个共有标签：人形机器人 组内 4 只共有 > 减速器 3 只 → A0 / A2 / A4 / A5 都选它，A1 只共有减速器
    expect(tagged.groups[1]!.commonTags).toEqual([
      { name: '人形机器人', count: 4 },
      { name: '减速器', count: 1 }, // A1；同数按名称码点序：减 U+51CF < 机 U+673A
      { name: '机器人部件', count: 1 } // A3 回落主概念
    ])
    expect(tagged.groups[0]!.commonTags).toEqual([{ name: '液冷服务器', count: 3 }]) // B 组无标签 → 全部回落主概念
    expect(tagged.groups[1]!.concepts).toEqual(result!.groups[1]!.concepts) // 主概念口径不受标签影响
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

describe('tagMentionStats（趋同卡卡头「出现最多」，v2.140）', () => {
  it('跨组汇总各组 commonTags：提及组数降序 → 只数降序 → 名称码点序；空输入 → 空', () => {
    const groups = [
      {
        commonTags: [
          { name: '海南自贸', count: 6 },
          { name: '机器人概念', count: 2 }
        ]
      },
      {
        commonTags: [
          { name: '海南自贸', count: 4 },
          { name: '机器人概念', count: 3 },
          { name: 'PCB', count: 2 }
        ]
      },
      {
        commonTags: [
          { name: 'PCB', count: 1 },
          { name: 'CPO', count: 1 }
        ]
      },
      { commonTags: [] }
    ]
    expect(tagMentionStats(groups)).toEqual([
      { name: '海南自贸', groups: 2, stocks: 10 },
      { name: '机器人概念', groups: 2, stocks: 5 },
      { name: 'PCB', groups: 2, stocks: 3 },
      { name: 'CPO', groups: 1, stocks: 1 }
    ])
    // 同组数同只数：按名称码点序（CPO < PCB）
    expect(
      tagMentionStats([{ commonTags: [{ name: 'PCB', count: 1 }] }, { commonTags: [{ name: 'CPO', count: 1 }] }])
    ).toEqual([
      { name: 'CPO', groups: 1, stocks: 1 },
      { name: 'PCB', groups: 1, stocks: 1 }
    ])
    expect(tagMentionStats([])).toEqual([])
  })
})

describe('isGenericTag（泛化标签黑名单，v2.140）', () => {
  it('精确名单：交易机制 / 机构持股 / 财务股性 / 资本运作 / 国资政策 各类命中', () => {
    for (const name of [
      '融资融券',
      '深股通',
      '创业板综',
      '标准普尔',
      '机构重仓',
      '基金减仓',
      '回购计划',
      '增持',
      '定增破发',
      '连续亏损',
      '破净股',
      '次新股',
      '业绩预增',
      '小盘股',
      '低市盈率',
      '并购重组',
      '股权转让',
      '破产重整',
      '央国企改革',
      '专精特新',
      '不可减持新规',
      '活跃小盘国企',
      '股权冻结',
      '整体上市',
      '反转股',
      'AH股',
      '价值股',
      '政府控股',
      '转债强赎'
    ]) {
      expect(isGenericTag(name)).toBe(true)
    }
  })

  it('后缀规则：指数 / 成份·成分 / 重仓 / 新进 / 持股 / 板块 / 国资·国企改革；年报类正则含年份前缀', () => {
    for (const name of [
      '茅指数',
      '最近情绪指数',
      '创业成份',
      'MSCI成分',
      '机构重仓',
      '社保重仓',
      'QFII新进',
      '高盛持股',
      '广东板块',
      '杭州板块',
      '上海国企改革',
      '2026中报预增',
      '2025年报扭亏',
      '中报预增',
      '2026三季报首亏'
    ]) {
      expect(isGenericTag(name), name).toBe(true)
    }
    expect(isGenericTag('2026中报高增长')).toBe(false) // 正则只匹配 预增/预减/预亏/首亏/预升/预降/扭亏 前缀，不越界匹配其他词
  })

  it('「持股」后缀例外：产业资本持股保留；主题标签与正则易误伤词（重组蛋白 / 虚拟现实 / 模拟芯片 / 电力改革 / 参股银行）不命中', () => {
    expect(isGenericTag('华为持股')).toBe(false)
    expect(isGenericTag('宇树科技间接持股')).toBe(false)
    for (const name of [
      '机器人概念',
      '减速器',
      '重组蛋白',
      '重组胶原蛋白',
      '虚拟现实',
      '虚拟电厂',
      '模拟芯片',
      '电力改革',
      '油气改革',
      '宽带中国',
      '固态变压器SST',
      '参股银行',
      '参股券商',
      '互联网保险',
      '深圳特区',
      '雄安新区',
      '机械设备'
    ]) {
      expect(isGenericTag(name), name).toBe(false)
    }
  })
})

describe('countCommonTags（组内共同标签，每股只取一个，v2.140）', () => {
  const m = (code: string, concept: string | null = null) => ({ code, concept })

  it('用户示例：两只股共有「家电零部件」→ 组 = 家电零部件 2；各自独有的其他标签不摊出', () => {
    const tags = new Map([
      ['301252', ['人形机器人', '家电零部件', '汽车零部件', '融资融券']],
      ['603320', ['节能环保', '电机', '家电零部件', '浙江板块']]
    ])
    expect(countCommonTags([m('301252', '制冷设备'), m('603320', '家电零部件')], tags)).toEqual([
      { name: '家电零部件', count: 2 }
    ])
  })

  it('每股只取组内共有只数最多的一个标签：三只共有 液冷服务器（3）时，CPO（2 只共有）不再摊出', () => {
    const tags = new Map([
      ['a', ['液冷服务器', 'CPO', '融资融券']],
      ['b', ['液冷服务器', 'CPO']],
      ['c', ['液冷服务器', '东数西算']]
    ])
    expect(countCommonTags([m('a'), m('b'), m('c')], tags)).toEqual([{ name: '液冷服务器', count: 3 }])
  })

  it('同数 tie-break 全组一致：先取成员股内原序最靠前者，再按名称码点序——两只股标签顺序相反也选同一个', () => {
    // minPos：PCB = 0（a 首位）、CPO = 1、东数西算 = 0（b 首位）→ PCB 与 东数西算 同为 0 → 码点序 P(U+50) < 东(U+4E1C)
    const tags = new Map([
      ['a', ['PCB', 'CPO', '东数西算']],
      ['b', ['东数西算', 'CPO', 'PCB']]
    ])
    expect(countCommonTags([m('a'), m('b')], tags)).toEqual([{ name: 'PCB', count: 2 }])
    // 原序优先于码点序：CPO 在 a 为第 2 位、b 为第 1 位（minPos 0）→ 两只都选 CPO 而非 PCB（minPos 1）
    const swapped = new Map([
      ['a', ['PCB', 'CPO']],
      ['b', ['CPO', 'PCB']]
    ])
    expect(countCommonTags([m('a'), m('b')], swapped)).toEqual([{ name: 'CPO', count: 2 }])
  })

  it('各组员选到不同标签时分别计数（A 只共有 X、B 只共有 Y）；泛化标签不参与：只有泛化 / 无标签 / 无映射的成员回落主概念（无主概念则不计）', () => {
    const tags = new Map([
      ['a', ['X概念', '融资融券']],
      ['b', ['Y概念', 'X概念']], // X 2 只、Y 1 只（非共有）→ b 选 X
      ['c', ['广东板块', '机构重仓']], // 全泛化 → 回落
      ['d', ['机器人概念', '融资融券']] // 有主题标签但无组友共有 → 回落
    ])
    expect(countCommonTags([m('a'), m('b'), m('c', '机器人部件'), m('d', null)], tags)).toEqual([
      { name: 'X概念', count: 2 },
      { name: '机器人部件', count: 1 }
    ])
    expect(countCommonTags([m('a', '机器人部件'), m('b', '机器人部件')], undefined)).toEqual([
      { name: '机器人部件', count: 2 }
    ])
    expect(countCommonTags([m('a')], undefined)).toEqual([])
    expect(countCommonTags([], new Map())).toEqual([])
  })

  it('有共有标签的成员不回落主概念（c 无标签 → 回落 精密制造）；回落主概念与所选共有标签同名时合并计数', () => {
    expect(
      countCommonTags(
        [m('a', '机器人部件'), m('b', '机器人部件'), m('c', '精密制造')],
        new Map([
          ['a', ['人形机器人']],
          ['b', ['人形机器人']]
        ])
      )
    ).toEqual([
      { name: '人形机器人', count: 2 },
      { name: '精密制造', count: 1 }
    ])
    // c 无标签 → 回落主概念 人形机器人，与 a/b 所选共有标签同名合并
    expect(
      countCommonTags(
        [m('a', '机器人部件'), m('b', '机器人部件'), m('c', '人形机器人')],
        new Map([
          ['a', ['人形机器人']],
          ['b', ['人形机器人']]
        ])
      )
    ).toEqual([{ name: '人形机器人', count: 3 }])
  })
})
