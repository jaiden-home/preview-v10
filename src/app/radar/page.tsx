import type { Metadata } from 'next'
import RadarCenter from '@/components/radar/RadarCenter'
import { getRadarDefaultView } from '@/lib/server/market-db/radar'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '选股雷达',
  description: '选股雷达：基于本地分时数据，把当日收盘上涨、盘中异动的个股按走势相似度自动分组，走势相同的归入一组。'
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** 选股雷达：SSR 初载走势趋同分组（默认异动上涨范围、库内最新交易日；timeshare_daily 只读，5min 缓存）+ 策略选股回测；缺数据时客户端引导刷新。
 *  `?date=YYYY-MM-DD` 深链 = 用户所选回溯日（v2.153：选日后落 URL，刷新保持），SSR 按参数直供该日；格式非法 / 该日无分时 → 回落最新 */
export default async function RadarPage({ searchParams }: { searchParams: Promise<{ date?: string }> }) {
  const { date } = await searchParams
  const picked = date != null && DATE_RE.test(date) ? date : undefined
  const view =
    (await getRadarDefaultView('abnormal-up', 0, picked)) ??
    (picked != null ? await getRadarDefaultView('abnormal-up', 0) : null)
  return <RadarCenter initialView={view} />
}
