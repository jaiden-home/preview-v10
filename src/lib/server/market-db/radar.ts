import { getPickBacktest } from './pick'
import { getThreadHeat } from './threads'
import { getTwinsView, type TwinsQuery } from './twins'
import type { RadarTwinsView } from '../../radar/twins'

// ==================== 选股雷达完整视图（SSR 首屏与 /api/radar 共用）====================
// 走势趋同看板（getTwinsView，按 日期×范围 缓存 5min）+ 策略选股回测（getPickBacktest）+ 主题链热度（getThreadHeat）
//（后两者按范围缓存 5min、入组池持久化增量回填共用）。独立模块以避免 twins ↔ pick / threads 循环引用。

/** 完整雷达视图：聚类看板 + 选中组曲线 + 回测 + 主题链热度；库缺失 / 该日无分时 → null */
export const getRadarView = async (query: TwinsQuery): Promise<RadarTwinsView | null> => {
  const view = await getTwinsView(query)
  if (view == null) {
    return null
  }
  const refresh = query.refresh ?? false
  const backtest = getPickBacktest(view.scope, refresh)
  const threads = getThreadHeat(view.scope, refresh)
  return backtest == null && threads == null ? view : { ...view, backtest, threads }
}
