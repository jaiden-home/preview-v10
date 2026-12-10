import type { NextRequest } from 'next/server'
import { allowRequest, jsonError, jsonOk, requestIdOf } from '@/lib/server/api'
import { requestLogger } from '@/lib/server/logger'
import { ConceptPoolWriteError, applyConceptPoolAction } from '@/lib/server/concept-pool-data'
import { conceptPoolSchema } from '@/lib/server/schemas'

export const dynamic = 'force-dynamic'

/**
 * 概念池写接口（概念卡片页顶部模块）：`POST { action: create | rename | delete | assign | move }`，
 * zod 校验 + 限流 → 纯函数计算 → 串行化 + 临时文件 rename 原子写回 `concept-data/concept-pool.json`。
 * `duplicate` / `invalid_file` → 409；`not_found` → 404；客户端写成功后 `router.refresh()` 拿新状态。
 */
export async function POST(request: NextRequest) {
  if (!allowRequest(request)) return jsonError(429, 'rate_limited', 'too many requests')
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'invalid_params', 'invalid json body')
  }
  const parsed = conceptPoolSchema.safeParse(body)
  if (!parsed.success) return jsonError(400, 'invalid_params', parsed.error.issues[0]?.message ?? 'invalid body')

  const log = requestLogger(requestIdOf(request))
  try {
    await applyConceptPoolAction(parsed.data)
    return jsonOk({ result: 'ok' })
  } catch (error) {
    if (error instanceof ConceptPoolWriteError) {
      return jsonError(error.code === 'not_found' ? 404 : 409, error.code, error.message)
    }
    log.error({ err: String(error), body: parsed.data }, 'concept pool write failed')
    return jsonError(502, 'concept_pool_error', 'concept pool write temporarily unavailable')
  }
}
