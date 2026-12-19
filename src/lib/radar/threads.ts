import type { PickPoolEntry } from './pick'

// ==================== 主题链热度（纯函数，环境无关，带测试）====================
// 把 stock_tags 的叶概念按 concept-data/threads.json 归到主题链；对每个已落库交易日的入组池统计：
// 链内去重个股数 n、其中涨停数 lim、均涨幅 avg，以及链内当日池内只数最多的叶概念（前 3）。
// 结论背景（12-09~12-18 实测）：叶概念日留存 ≈ 0（事件驱动、不可日级预测），主题链级别有惯性（机器人 / 新能源 / 算力链多日在场）。

export interface ThreadDef {
  name: string
  tags: string[]
}

export interface ThreadLeaf {
  tag: string
  /** 该叶概念当日池内只数 */
  n: number
}

export interface ThreadHeat {
  name: string
  /** 池内命中该链任一标签的个股数（去重） */
  n: number
  /** 其中收盘涨停只数 */
  lim: number
  /** 命中个股当日收盘涨跌幅均值（%） */
  avg: number
  /** 当日各链按命中只数降序的名次（1 起，同数按链名码点序；0 只 → 末位之后，不参与热度档） */
  rank: number
  /** 链内当日池内只数最多的叶概念（前 3，同数按名称码点序） */
  tops: ThreadLeaf[]
}

export interface ThreadHeatDay {
  date: string
  /** 当日入组池规模 */
  pool: number
  /** 当日池内未命中任一链的成员占比（%）——矩阵随页面回溯联动时，卡头口径取窗口末日（v2.151） */
  other: number
  /** 与 defs 同序 */
  items: ThreadHeat[]
}

export interface ThreadHeatView {
  names: string[]
  days: ThreadHeatDay[]
  /** 最新日池内未命中任一链的成员占比（%） */
  other: number
}

const round1 = (v: number): number => Math.round(v * 10) / 10

/** 标签 → 链名（一个标签只归一条链：先定义的链优先） */
export const threadIndex = (defs: ReadonlyArray<ThreadDef>): Map<string, string> => {
  const index = new Map<string, string>()
  for (const d of defs) {
    for (const t of d.tags) {
      if (!index.has(t)) index.set(t, d.name)
    }
  }
  return index
}

const limitOf = (code: string): number => (/^(30|68)/.test(code) ? 19.8 : /^(8|4|92)/.test(code) ? 29.8 : 9.8)

/** 汇总：days = 按日期升序的入组池；tagsByCode = 个股非泛化标签 */
export const summarizeThreadHeat = (
  days: ReadonlyArray<{ date: string; pool: ReadonlyArray<PickPoolEntry> }>,
  tagsByCode: ReadonlyMap<string, readonly string[]>,
  defs: ReadonlyArray<ThreadDef>
): ThreadHeatView => {
  const index = threadIndex(defs)
  const out: ThreadHeatDay[] = days.map((d) => {
    const members = defs.map(() => new Set<string>())
    const lim = defs.map(() => 0)
    const sum = defs.map(() => 0)
    const leaves = defs.map(() => new Map<string, number>())
    let covered = 0
    for (const e of d.pool) {
      const tags = tagsByCode.get(e.code) ?? []
      const hits = new Set<number>()
      for (const t of tags) {
        const name = index.get(t)
        if (name == null) continue
        const k = defs.findIndex((x) => x.name === name)
        if (k < 0) continue
        hits.add(k)
        leaves[k]!.set(t, (leaves[k]!.get(t) ?? 0) + 1)
      }
      if (hits.size > 0) covered += 1
      for (const k of hits) {
        members[k]!.add(e.code)
        sum[k]! += e.close
        if (e.close >= limitOf(e.code)) lim[k]! += 1
      }
    }
    const items: ThreadHeat[] = defs.map((def, k) => {
      const n = members[k]!.size
      const tops = [...leaves[k]!.entries()]
        .map(([tag, c]) => ({ tag, n: c }))
        .sort((a, b) => b.n - a.n || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0))
        .slice(0, 3)
      return { name: def.name, n, lim: lim[k]!, avg: n === 0 ? 0 : round1(sum[k]! / n), rank: 0, tops }
    })
    // 名次：按命中只数降序，同数按链名码点序；只数 0 的链并列末位之后
    const ranked = items
      .map((it, k) => ({ it, k }))
      .sort((a, b) => b.it.n - a.it.n || (a.it.name < b.it.name ? -1 : a.it.name > b.it.name ? 1 : 0))
    ranked.forEach(({ it }, pos) => (it.rank = it.n > 0 ? pos + 1 : ranked.length))
    return {
      date: d.date,
      pool: d.pool.length,
      other: d.pool.length === 0 ? 0 : round1(((d.pool.length - covered) / d.pool.length) * 100),
      items
    }
  })
  return { names: defs.map((d) => d.name), days: out, other: out[out.length - 1]?.other ?? 0 }
}
