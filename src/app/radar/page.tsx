import type { Metadata } from 'next'
import RadarCenter from '@/components/radar/RadarCenter'
import { getTwins } from '@/lib/server/market-db/twins'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '选股雷达',
  description: '选股雷达：基于本地分时数据找出当日收盘上涨、盘中异动且走势最趋同的一组个股。'
}

/** 选股雷达：SSR 初载走势趋同看板（timeshare_daily 只读，5min 缓存；缺数据时客户端引导刷新） */
export default async function RadarPage() {
  const group = await getTwins()
  return <RadarCenter initialGroup={group} />
}
