import type { NextRequest } from 'next/server'
import { allowRequest, jsonError, jsonOk, requestIdOf } from '@/lib/server/api'
import { requestLogger } from '@/lib/server/logger'
import { appendCardConcept, ConceptCardWriteError } from '@/lib/server/concept-cards-data'
import { conceptCardAddSchema } from '@/lib/server/schemas'

export const dynamic = 'force-dynamic'

// ==================== 概念卡片写接口（/concepts 页「添加概念」后端） ====================
// POST { code, concept }：给 concept-data/<名称>-<代码>.json 的「概念」数组追加一项（临时文件 rename 原子替换），
// 并原地更新进程缓存；精确重复返回 { result: 'duplicate' }（不写盘）。

export async function POST(request: NextRequest) {
  if (!allowRequest(request)) {
    return jsonError(429, 'rate_limited', 'too many requests')
  }
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonError(400, 'invalid_params', 'invalid json body')
  }
  const parsed = conceptCardAddSchema.safeParse(body)
  if (!parsed.success) {
    return jsonError(400, 'invalid_params', parsed.error.issues[0]?.message ?? 'invalid body')
  }
  const log = requestLogger(requestIdOf(request))
  try {
    const result = await appendCardConcept(parsed.data.code, parsed.data.concept)
    return jsonOk({ result })
  } catch (error) {
    if (error instanceof ConceptCardWriteError) {
      const status = error.code === 'missing' ? 503 : error.code === 'not_found' ? 404 : 409
      return jsonError(status, error.code, error.message)
    }
    log.error({ err: String(error), body: parsed.data }, 'concept card append failed')
    return jsonError(502, 'concept_card_error', 'concept card append temporarily unavailable')
  }
}
