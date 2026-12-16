import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { TWIN_CLUSTER_RULES, TWIN_SCOPES, type TwinScope } from '../../radar/twins'
import { buildTwinsView, loadTwinsSafe } from './twins'

// 真库冒烟（dbdata/market.db 存在时才执行；CI/其它环境自动跳过）：三种范围各聚类一次并装配视图
describe.skipIf(!existsSync(resolve(process.cwd(), 'dbdata/market.db')))('loadTwins 真库冒烟', () => {
  it(
    '三种范围：全部有效曲线 → 候选池 → 相似度矩阵 → 贪心聚类 → 选中组曲线',
    { timeout: 120_000 }, // all 范围需 4k×4k 相似度矩阵，冷算约数秒
    () => {
      for (const scope of TWIN_SCOPES as readonly TwinScope[]) {
        const t0 = Date.now()
        const comp = loadTwinsSafe(scope)
        const ms = Date.now() - t0
        console.log(`[smoke] scope=${scope} load ms: ${ms}`)
        expect(ms).toBeLessThan(60_000)
        // 库内无分时表（未跑 sync:timeshare）时允许为空
        if (comp == null) {
          continue
        }
        const { result } = comp
        const grouped = result.groups.reduce((acc, g) => acc + g.size, 0)
        console.log(
          `[smoke] date: ${comp.date} final: ${comp.final} universe: ${result.universeSize} pool: ${result.poolSize} groups: ${result.groups.length} grouped: ${grouped} ungrouped: ${result.ungrouped} sizes: ${result.groups.map((g) => g.size).join(',')}`
        )
        console.log(
          `[smoke] benchmark: mkt close ${result.benchmark.close}% · residAmp median ${result.benchmark.residAmpMedian}% · cutoff ${result.benchmark.ampCutoff}%`
        )
        console.log(
          `[smoke] top groups: ${result.groups
            .slice(0, 6)
            .map((g) => `${g.size}只/${g.score}均分/${g.ampMin}~${g.ampMax}%/${g.avgClose}%`)
            .join(' | ')}`
        )
        console.log(`[smoke] group#1: ${result.groups[0]?.members.map((m) => `${m.name}${m.code}`).join(' ')}`)
        expect(result.length).toBeGreaterThan(1)
        expect(result.market).toHaveLength(result.length)
        expect(grouped + result.ungrouped).toBe(result.poolSize)
        for (const g of result.groups) {
          expect(g.size).toBeGreaterThanOrEqual(TWIN_CLUSTER_RULES.minSize)
          expect(g.size).toBeLessThanOrEqual(TWIN_CLUSTER_RULES.maxSize)
          expect(g.members).toHaveLength(g.size)
          expect(g.members.every((m) => m.close !== undefined && m.price !== undefined)).toBe(true)
        }
        if (result.groups.length > 0) {
          const view = buildTwinsView(comp, 0)
          expect(view.selected.index).toBe(0)
          expect(view.selected.members).toHaveLength(result.groups[0]!.size)
          expect(view.latestDate >= view.date).toBe(true)
          expect(view.earliestDate <= view.date).toBe(true)
          for (const m of view.selected.members) {
            expect(m.s).toHaveLength(result.length)
          }
          // 越界组回落到最后一组
          expect(buildTwinsView(comp, 999).selected.index).toBe(result.groups.length - 1)
        }
      }
    }
  )
})
