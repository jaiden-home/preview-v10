import type { NextRequest } from 'next/server'
import { allowRequest, jsonError, jsonOk, requestIdOf } from '@/lib/server/api'
import { requestLogger } from '@/lib/server/logger'
import { TWIN_SCOPES, type TwinScope } from '@/lib/radar/twins'
import { getTwinsView } from '@/lib/server/market-db/twins'
import { marketDbExists } from '@/lib/server/market-db/db'

export const dynamic = 'force-dynamic'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const isScope = (v: string | null): v is TwinScope => v != null && (TWIN_SCOPES as readonly string[]).includes(v)

/**
 * 走势趋同分组（timeshare_daily 只读）：全部有效曲线 → 候选池（?scope=abnormal-up|abnormal-down|all）
 * → 曲线相关×振幅比矩阵 → 贪心聚类（入组门槛固定标准档 τ=0.80；组与成员按涨幅降序）→ 返回全部组摘要 + 选中组（?group=k）曲线；?refresh=1 绕缓存重算
 */
export async function GET(request: NextRequest) {
  if (!allowRequest(request)) {
    return jsonError(429, 'rate_limited', 'too many requests')
  }
  if (!marketDbExists()) {
    return jsonError(503, 'market_db_missing', 'market snapshot database not provisioned')
  }
  const log = requestLogger(requestIdOf(request))
  const params = new URL(request.url).searchParams
  const refresh = params.get('refresh') === '1'
  const date = params.get('date')
  if (date != null && !DATE_RE.test(date)) {
    return jsonError(400, 'bad_date', 'date must be YYYY-MM-DD')
  }
  const scopeParam = params.get('scope')
  if (scopeParam != null && !isScope(scopeParam)) {
    return jsonError(400, 'bad_scope', 'scope must be abnormal-up | abnormal-down | all')
  }
  const groupParam = params.get('group')
  const group = groupParam == null ? 0 : Number(groupParam)
  if (!Number.isInteger(group) || group < 0) {
    return jsonError(400, 'bad_group', 'group must be a non-negative integer')
  }
  try {
    const view = await getTwinsView({
      scope: scopeParam ?? 'abnormal-up',
      group,
      refresh,
      date
    })
    if (view == null) {
      return jsonError(
        date != null ? 404 : 503,
        date != null ? 'twins_date_unavailable' : 'twins_unavailable',
        date != null ? 'no timeshare data for the date' : 'timeshare data not ready'
      )
    }
    return jsonOk(view)
  } catch (error) {
    log.error({ err: String(error) }, 'radar twins load failed')
    return jsonError(502, 'twins_error', 'twins data temporarily unavailable')
  }
}
