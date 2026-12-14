import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadRadar } from './radar'
import { getMarketDb, marketDbPath } from './db'
import { getStrategyBundle, ACTIVE_VERSION } from './strategy'

// 真库冒烟（dbdata/market.db 存在时才执行；CI/其它环境自动跳过）
describe.skipIf(!existsSync(resolve(process.cwd(), 'dbdata/market.db')))('loadRadar 真库冒烟', () => {
  it('最新交易日：产出元信息 + 信号行，并抽取若干行校验字段自洽', { timeout: 60_000 }, () => {
    const db = getMarketDb()
    const latest = (db.prepare('SELECT MAX(trade_date) d FROM kline_daily').get() as { d: string }).d
    const t0 = Date.now()
    const result = loadRadar(db)
    const ms = Date.now() - t0
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const { meta, rows } = result.data
    console.log(
      `[smoke] radar ${meta.date} ${ms}ms | stocks ${meta.stocks} | B ${meta.bPoint} | newHigh ${meta.newHigh} | limitUp ${meta.limitUp} | candidate ${meta.candidate} | rows ${rows.length}`
    )
    console.log('[smoke] candidates:', JSON.stringify(rows.filter((r) => r.candidate).slice(0, 5)))
    console.log('[smoke] path:', marketDbPath())
    expect(ms).toBeLessThan(30_000)
    expect(meta.date).toBe(latest)
    expect(meta.next).toBeNull()
    expect(meta.prev).not.toBeNull()
    expect(meta.stocks).toBeGreaterThan(1000)
    expect(meta.version).toBe(ACTIVE_VERSION.id)
    expect(rows.length).toBeGreaterThan(0)
    // 行字段自洽：候选 ⊂ B 点；涨停 / 新高计数与行一致
    for (const r of rows) {
      if (r.candidate) {
        expect(r.bPoint).toBe(true)
        expect(r.rising).toBe(true)
        expect(r.concept).not.toBeNull()
      }
    }
    expect(rows.filter((r) => r.bPoint).length).toBe(meta.bPoint)
    expect(rows.filter((r) => r.limitUp).length).toBe(meta.limitUp)
    expect(rows.filter((r) => r.newHigh).length).toBe(meta.newHigh)
    // 默认排序：候选在前，其后按涨幅降序
    const firstNonCandidate = rows.findIndex((r) => !r.candidate)
    if (firstNonCandidate > 0) {
      expect(rows.slice(0, firstNonCandidate).every((r) => r.candidate)).toBe(true)
    }
  })

  it('最新日候选与策略页走查口径一致（rising 板块的候选有无 ↔ 雷达候选）', { timeout: 60_000 }, async () => {
    const db = getMarketDb()
    const radar = loadRadar(db)
    if (!radar.ok) {
      expect(radar.reason).toBe('not_trading_day')
      return
    }
    const bundle = await getStrategyBundle()
    const strategy = bundle.versions[bundle.active]
    if (strategy == null || strategy.latest.date !== radar.data.meta.date) {
      return // 策略数据不足或快照已更新：跳过交叉校验
    }
    const radarCandConcepts = new Set(radar.data.rows.filter((r) => r.candidate).map((r) => r.concept))
    for (const w of strategy.latest.walk) {
      if (!w.rising) {
        continue
      }
      expect(radarCandConcepts.has(w.concept)).toBe(w.hasCand)
    }
  })

  it('历史日回溯：指定交易日返回该日数据；非交易日 → not_trading_day', { timeout: 60_000 }, () => {
    const db = getMarketDb()
    const latest = (db.prepare('SELECT MAX(trade_date) d FROM kline_daily').get() as { d: string }).d
    const prev = (
      db.prepare('SELECT MAX(trade_date) d FROM kline_daily WHERE trade_date < ?').get(latest) as {
        d: string
      }
    ).d
    const hist = loadRadar(db, prev)
    expect(hist.ok).toBe(true)
    if (hist.ok) {
      expect(hist.data.meta.date).toBe(prev)
      expect(hist.data.meta.next).toBe(latest)
      expect(hist.data.meta.prev).not.toBeNull()
    }
    // 周日（2026-11-01）非交易日
    expect(loadRadar(db, '2026-11-01')).toEqual({ ok: false, reason: 'not_trading_day' })
    // 非法格式回退最新日
    const fallback = loadRadar(db, '2026-13-40')
    expect(fallback.ok).toBe(true)
  })

  it('策略窗口内锚点：策略页有买入的交易日 → 雷达该日候选集应覆盖策略买入股', { timeout: 60_000 }, async () => {
    const bundle = await getStrategyBundle()
    const strategy = bundle.versions[bundle.active]
    expect(strategy).not.toBeNull()
    if (strategy == null) return
    const buyDays = strategy.days.filter((d) => d.buys.length > 0)
    console.log(
      '[smoke] strategy buy days:',
      JSON.stringify(buyDays.map((d) => [d.date, d.selected?.concept, d.buys.map((b) => b.code)]))
    )
    if (buyDays.length === 0) {
      return
    }
    // 配对态一致性依赖与策略页同一子序列起点：注册起始日之后（默认窗口）的买入日逐一校验
    for (const d of buyDays) {
      const radar = loadRadar(getMarketDb(), d.date)
      expect(radar.ok).toBe(true)
      if (!radar.ok) continue
      const candCodes = new Set(radar.data.rows.filter((r) => r.candidate).map((r) => r.code))
      for (const b of d.buys) {
        expect(candCodes.has(b.code), `${d.date} ${b.code}`).toBe(true)
      }
      const picked = d.selected?.concept
      if (picked != null) {
        expect(radar.data.rows.filter((r) => r.candidate && r.concept === picked).length).toBeGreaterThan(0)
      }
    }
  })

  it('历史锚点 2026-07-14：非交易日边界与回溯导航', { timeout: 60_000 }, () => {
    const result = loadRadar(getMarketDb(), '2026-07-14')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // 起始日前的历史日：B/S 配对自 1 年窗口起点起算（与策略页回放范围覆盖口径不同，仅校验结构）
    expect(result.data.meta.date).toBe('2026-07-14')
    expect(result.data.meta.prev).toBe('2026-07-13')
    expect(result.data.meta.next).toBe('2026-07-15')
    expect(result.data.rows.every((r) => !r.candidate || (r.bPoint && r.rising))).toBe(true)
  })
})
