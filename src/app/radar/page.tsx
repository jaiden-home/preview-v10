import type { Metadata } from 'next'
import RadarCenter from '@/components/radar/RadarCenter'
import { getTwinsView } from '@/lib/server/market-db/twins'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '选股雷达',
  description: '选股雷达：基于本地分时数据，把当日收盘上涨、盘中异动的个股按走势相似度自动分组，走势相同的归入一组。'
}

/** 选股雷达：SSR 初载走势趋同分组（默认异动上涨范围；timeshare_daily 只读，5min 缓存；缺数据时客户端引导刷新） */
export default async function RadarPage() {
  const view = await getTwinsView({ scope: 'abnormal-up', group: 0 })
  return <RadarCenter initialView={view} />
}
