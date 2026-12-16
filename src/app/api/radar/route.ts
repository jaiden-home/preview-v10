import type { NextRequest } from 'next/server'
import { allowRequest, jsonError, jsonOk, requestIdOf } from '@/lib/server/api'
import { requestLogger } from '@/lib/server/logger'
import { getTwins } from '@/lib/server/market-db/twins'
import { marketDbExists } from '@/lib/server/market-db/db'

export const dynamic = 'force-dynamic'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** 走势趋同数据（timeshare_daily 只读：收盘上涨 + 异动池 → 曲线相关×振幅比选组；?refresh=1 绕过缓存重算，?date= 指定交易日） */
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
  try {
    const group = await getTwins(refresh, date)
    if (group == null) {
      return jsonError(
        date != null ? 404 : 503,
        date != null ? 'twins_date_unavailable' : 'twins_unavailable',
        date != null ? 'no timeshare data for the date' : 'timeshare data not ready'
      )
    }
    return jsonOk(group)
  } catch (error) {
    log.error({ err: String(error) }, 'radar twins load failed')
    return jsonError(502, 'twins_error', 'twins data temporarily unavailable')
  }
}
