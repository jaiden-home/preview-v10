import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { TWIN_RULES } from './twins'
import { loadTwinsSafe } from './twins'

// 真库冒烟（dbdata/market.db 存在时才执行；CI/其它环境自动跳过）
describe.skipIf(!existsSync(resolve(process.cwd(), 'dbdata/market.db')))('loadTwins 真库冒烟', () => {
  it(
    '加载真实 timeshare_daily 并选出走势趋同组',
    { timeout: 60_000 }, // 全量解析 4k+ 股分时点 + 池内两两相似度，冷算约 1~3s
    () => {
      const t0 = Date.now()
      const group = loadTwinsSafe()
      const ms = Date.now() - t0
      console.log('[smoke] load ms:', ms)
      expect(ms).toBeLessThan(30_000)
      // 库内无分时表（未跑 sync:timeshare）时允许为空
      if (group == null) {
        return
      }
      console.log(
        '[smoke] date:',
        group.date,
        '| final:',
        group.final,
        '| universe:',
        group.universeSize,
        '| pool:',
        group.poolSize,
        '| score:',
        group.score,
        '| corr:',
        group.corr
      )
      console.log('[smoke] members:', group.members.map((m) => `${m.name}${m.code}`).join(' '))
      expect(group.length).toBeGreaterThan(1)
      expect(group.members.length).toBeGreaterThan(0)
      expect(group.members.length).toBeLessThanOrEqual(TWIN_RULES.size)
      expect(group.market).toHaveLength(group.length)
      for (const m of group.members) {
        expect(m.close).toBeGreaterThan(0)
        expect(m.price).toBeGreaterThan(0)
        expect(m.s).toHaveLength(group.length)
        expect(m.amp).toBeGreaterThanOrEqual(0)
      }
    }
  )
})
