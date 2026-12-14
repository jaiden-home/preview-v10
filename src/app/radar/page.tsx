import type { Metadata } from 'next'
import RadarCenter from '@/components/radar/RadarCenter'
import { parseRadarDate } from '@/lib/radar/radar'
import { getRadar } from '@/lib/server/market-db/radar'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '选股雷达',
  description: '选股雷达（本地快照库）：按交易日扫描 B 点 / 半年新高 / 涨停与策略候选，支持日期回溯。'
}

/** 选股雷达：SSR 初载最新交易日（market.db 只读快照，最新日 5min 缓存；缺库时客户端引导刷新）；
 *  ?date= 深链回溯历史交易日（格式非法忽略回退最新日；非交易日回退最新日并给行内提示） */
export default async function RadarPage({ searchParams }: { searchParams: Promise<{ date?: string }> }) {
  const params = await searchParams
  const date = parseRadarDate(params.date)
  let initial = await getRadar(date)
  let initialError: string | null = null
  if (date != null && !initial.ok && initial.reason === 'not_trading_day') {
    initialError = '所选日期非交易日|Selected date is not a trading day'
    initial = await getRadar()
  }
  return <RadarCenter initialDate={date} initial={initial} initialError={initialError} />
}
