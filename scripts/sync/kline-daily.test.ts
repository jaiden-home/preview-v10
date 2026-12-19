import { describe, expect, it } from 'vitest'
import { quoteToRow } from './kline-daily.mjs'

// ==================== sync:kline-daily 当日快照行换算测试 ====================
// 口径锁定：qt [36] 成交量按手 ×100 → 股；科创板（688/689）该字段已是股，不乘——以成交额校验自动判定，缺额按前缀。

const DATE = '2026-12-19'
const fields = (o: {
  close: number
  volume: number
  amountYuan?: number | null
  amountWan?: number | null
}): string[] => {
  const f: string[] = []
  f[3] = String(o.close)
  f[5] = String(o.close)
  f[30] = DATE.replaceAll('-', '') + '150000'
  f[33] = String(o.close)
  f[34] = String(o.close)
  f[35] = o.amountYuan == null ? '' : `${o.close}/${o.volume}/${o.amountYuan}`
  f[36] = String(o.volume)
  // 缺失字段保持 undefined（真实响应中 [37] 恒存在；空串会被 num() 当作 0）
  if (o.amountWan != null) f[37] = String(o.amountWan)
  return f
}

describe('quoteToRow 成交量量纲', () => {
  it('主板 / 创业板：[36] 为手，×100 → 股；成交额取 [35] 第 3 段', () => {
    const row = quoteToRow(
      '300078',
      fields({ close: 2.74, volume: 1316801, amountYuan: 354960792, amountWan: 35496 }),
      DATE
    )
    expect(row).toMatchObject({ code: '300078', trade_date: DATE, close: 2.74, volume: 131680100, amount: 354960792 })
  })

  it('科创板：[36] 已是股（量×100×价 / 额 ≈ 100 说明多乘），保持原值不乘', () => {
    // 688498 2026-12-18 真实口径：股×价/额 = 0.98；若按手换算则成 98
    const row = quoteToRow(
      '688498',
      fields({ close: 796.98, volume: 7136035, amountYuan: 5805145790, amountWan: 580515 }),
      DATE
    )
    expect(row?.volume).toBe(7136035)
    const row689 = quoteToRow('689009', fields({ close: 50, volume: 1000000, amountYuan: 50000000 }), DATE)
    expect(row689?.volume).toBe(1000000)
  })

  it('缺成交额时按板块前缀兜底：688/689 不乘，其余 ×100；[35] 缺失时额取 [37](万)×1e4', () => {
    expect(quoteToRow('688008', fields({ close: 149.58, volume: 22526694, amountWan: 337528 }), DATE)).toMatchObject({
      volume: 22526694,
      amount: 3375280000
    })
    expect(quoteToRow('600375', fields({ close: 3.29, volume: 815287 }), DATE)).toMatchObject({
      volume: 81528700,
      amount: null
    })
  })

  it('非今日时间戳 / 停牌未开盘 → null', () => {
    const stale = fields({ close: 10, volume: 100, amountYuan: 100000 })
    stale[30] = '20261218150000'
    expect(quoteToRow('600000', stale, DATE)).toBeNull()
    const halted = fields({ close: 10, volume: 100, amountYuan: 100000 })
    halted[5] = '0'
    expect(quoteToRow('600000', halted, DATE)).toBeNull()
  })
})
