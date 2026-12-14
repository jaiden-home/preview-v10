import type { NextRequest } from 'next/server'
import { allowRequest, jsonError, jsonOk, requestIdOf } from '@/lib/server/api'
import { requestLogger } from '@/lib/server/logger'
import { marketDbExists } from '@/lib/server/market-db/db'
import { getRadar } from '@/lib/server/market-db/radar'

export const dynamic = 'force-dynamic'

/** 选股雷达（market.db 只读快照）：?date= 指定交易日回溯（缺省 = 最新日；非交易日 404），?refresh=1 绕过缓存重算 */
export async function GET(request: NextRequest) {
  if (!allowRequest(request)) {
    return jsonError(429, 'rate_limited', 'too many requests')
  }
  if (!marketDbExists()) {
    return jsonError(503, 'market_db_missing', 'market snapshot database not provisioned')
  }
  const log = requestLogger(requestIdOf(request))
  try {
    const params = new URL(request.url).searchParams
    const result = await getRadar(params.get('date'), params.get('refresh') === '1')
    if (!result.ok) {
      return result.reason === 'not_trading_day'
        ? jsonError(404, 'not_trading_day', '所选日期非交易日|Selected date is not a trading day')
        : jsonError(503, 'radar_unavailable', '雷达数据尚未就绪|Radar data not ready')
    }
    return jsonOk(result.data)
  } catch (error) {
    log.error({ err: String(error) }, 'radar load failed')
    return jsonError(502, 'radar_error', 'radar data temporarily unavailable')
  }
}
