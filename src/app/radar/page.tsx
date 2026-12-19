import type { Metadata } from 'next'
import RadarCenter from '@/components/radar/RadarCenter'
import { getRadarDefaultView } from '@/lib/server/market-db/radar'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '选股雷达',
  description: '选股雷达：基于本地分时数据，把当日收盘上涨、盘中异动的个股按走势相似度自动分组，走势相同的归入一组。'
}

/** 选股雷达：SSR 初载走势趋同分组（默认异动上涨范围；时间回溯框默认值 = 库内最早已落库交易日，v2.152；timeshare_daily 只读，5min 缓存）+ 策略选股回测；缺数据时客户端引导刷新 */
export default async function RadarPage() {
  const view = await getRadarDefaultView('abnormal-up', 0)
  return <RadarCenter initialView={view} />
}
