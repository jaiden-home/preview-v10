import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TTLCache } from '../cache'
import { summarizeThreadHeat, type ThreadDef, type ThreadHeatView } from '../../radar/threads'
import { isGenericTag, type TwinScope } from '../../radar/twins'
import { marketDbExists, getMarketDb } from './db'
import { readStoredPools } from './pick'

// ==================== 主题链热度数据服务（仅服务端）====================
// 链定义 = 仓库根 concept-data/threads.json（用户可编辑：[{ name, tags[] }]，一个标签只归先定义的链）；
// 个股标签 = stock_tags 剔除泛化标签；入组池 = 策略回测已持久化的逐日池（dbdata/pick-backtest.json，回填进度共用）。
// 视图按范围缓存 5min；refresh=true 重读 threads.json 与标签表。

const THREADS_PATH = join(process.cwd(), 'concept-data', 'threads.json')
const CACHE_TTL_MS = 5 * 60 * 1000

/** 读取并校验链定义；文件缺失 / 格式错误 → null（卡片不渲染） */
const loadThreadDefs = (): ThreadDef[] | null => {
  if (!existsSync(THREADS_PATH)) {
    return null
  }
  try {
    const parsed = JSON.parse(readFileSync(THREADS_PATH, 'utf8')) as unknown
    if (!Array.isArray(parsed)) return null
    const defs: ThreadDef[] = []
    for (const item of parsed) {
      if (typeof item !== 'object' || item == null) continue
      const name = (item as { name?: unknown }).name
      const tags = (item as { tags?: unknown }).tags
      if (typeof name !== 'string' || !Array.isArray(tags)) continue
      defs.push({ name, tags: tags.filter((t): t is string => typeof t === 'string') })
    }
    return defs.length > 0 ? defs : null
  } catch {
    return null
  }
}

let tagsCache: { at: number; byCode: Map<string, string[]> } | null = null
/** 个股 → 非泛化标签（标签表只在 sync:tags 后变化，5min 内复用；refresh 强制重读） */
const loadTags = (force: boolean): Map<string, string[]> => {
  if (!force && tagsCache != null && Date.now() - tagsCache.at < CACHE_TTL_MS) {
    return tagsCache.byCode
  }
  const byCode = new Map<string, string[]>()
  for (const r of getMarketDb().prepare('SELECT code, tag_name FROM stock_tags').all() as unknown as Array<{
    code: string
    tag_name: string
  }>) {
    if (isGenericTag(r.tag_name)) continue
    const list = byCode.get(r.code)
    if (list) list.push(r.tag_name)
    else byCode.set(r.code, [r.tag_name])
  }
  tagsCache = { at: Date.now(), byCode }
  return byCode
}

const cache = new TTLCache<ThreadHeatView | null>({ maxEntries: 4, defaultTtlMs: CACHE_TTL_MS })

/** 主题链热度（SSR 与 /api/radar 共用）：库或链定义缺失 → null */
export const getThreadHeat = (scope: TwinScope, refresh = false): ThreadHeatView | null => {
  const key = `threads:${scope}`
  const cached = refresh ? undefined : cache.get(key)
  if (cached !== undefined) {
    return cached
  }
  const defs = loadThreadDefs()
  if (defs == null || !marketDbExists()) {
    return null
  }
  try {
    const view = summarizeThreadHeat(readStoredPools(scope), loadTags(refresh), defs)
    cache.set(key, view)
    return view
  } catch {
    return null
  }
}
