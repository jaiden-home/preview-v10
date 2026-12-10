/**
 * 概念池视图类型域（环境无关，两端共用，带测试）：用户的个股分组——每个概念持有一组股票代码，
 * 一张个股卡最多关联一个概念（改选即划转）。数据文件 `concept-data/concept-pool.json`，
 * 读写仅在 lib/server/concept-pool-data.ts；本文件只放类型与纯函数。
 */

/** 概念池文件名（与个股 JSON 同目录，卡片数据集加载时按此名排除） */
export const CONCEPT_POOL_FILE = 'concept-pool.json'

export interface ConceptPoolEntry {
  name: string
  /** 关联股票代码（6 位裸码），顺序 = 加入顺序 */
  codes: string[]
}

export type ConceptPool = ConceptPoolEntry[]

export interface ConceptPoolState {
  pool: ConceptPool
  /** 文件存在但不是合法的概念池结构：页面提示、拒写（避免覆盖可手工修复的文件） */
  invalid: boolean
}

/** 概念池写动作（POST body；与 lib/server/schemas.ts 的 zod 定义对齐）；assign 的 concept 为 null = 取消关联 */
export type ConceptPoolAction =
  | { action: 'create'; name: string }
  | { action: 'rename'; name: string; to: string }
  | { action: 'delete'; name: string }
  | { action: 'assign'; code: string; concept: string | null }
  /** 拖拽排序：把概念插到原数组的下标 index 之前 */
  | { action: 'move'; name: string; index: number }

export type PoolResult = { ok: true; pool: ConceptPool } | { ok: false; error: 'not_found' | 'duplicate' }

const STOCK_CODE_RE = /^\d{6}$/

const isEntry = (value: unknown): value is ConceptPoolEntry =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as ConceptPoolEntry).name === 'string' &&
  (value as ConceptPoolEntry).name.trim() !== '' &&
  Array.isArray((value as ConceptPoolEntry).codes) &&
  (value as ConceptPoolEntry).codes.every((code) => typeof code === 'string' && STOCK_CODE_RE.test(code))

/** 解析文件内容（已 JSON.parse）：非数组或任一条目结构非法 → invalid；条目内重复代码去重 */
export const parseConceptPool = (raw: unknown): ConceptPoolState => {
  if (!Array.isArray(raw)) return { pool: [], invalid: true }
  const pool: ConceptPoolEntry[] = []
  for (const entry of raw) {
    if (!isEntry(entry)) return { pool: [], invalid: true }
    pool.push({ name: entry.name, codes: [...new Set(entry.codes)] })
  }
  return { pool, invalid: false }
}

/** 文件序列化：2 空格缩进 + 末尾换行（便于手工编辑与 git diff） */
export const serializeConceptPool = (pool: ConceptPool): string => `${JSON.stringify(pool, null, 2)}\n`

/** 新建概念（追加到末尾，顺序 = 创建顺序）；名称精确重名 → duplicate */
export const createConcept = (pool: ConceptPool, name: string): PoolResult => {
  if (pool.some((entry) => entry.name === name)) return { ok: false, error: 'duplicate' }
  return { ok: true, pool: [...pool, { name, codes: [] }] }
}

/** 重命名（保持位置与股票）；概念不存在 → not_found；新名与其他概念撞名 → duplicate；同名 = 无变化 */
export const renameConcept = (pool: ConceptPool, name: string, to: string): PoolResult => {
  if (!pool.some((entry) => entry.name === name)) return { ok: false, error: 'not_found' }
  if (name === to) return { ok: true, pool }
  if (pool.some((entry) => entry.name === to)) return { ok: false, error: 'duplicate' }
  return { ok: true, pool: pool.map((entry) => (entry.name === name ? { ...entry, name: to } : entry)) }
}

/** 删除概念（其股票随之变为未关联）；概念不存在 → not_found */
export const deleteConcept = (pool: ConceptPool, name: string): PoolResult => {
  if (!pool.some((entry) => entry.name === name)) return { ok: false, error: 'not_found' }
  return { ok: true, pool: pool.filter((entry) => entry.name !== name) }
}

/**
 * 拖拽排序：概念插到原数组的下标 index 之前（0 = 移到最前；越界钳制）。
 * 概念不存在 → not_found；位置不变（含相邻落点）→ 原引用返回（调用方据此跳过写盘）。
 */
export const moveConcept = (pool: ConceptPool, name: string, index: number): PoolResult => {
  const moved = pool.find((entry) => entry.name === name)
  if (!moved) return { ok: false, error: 'not_found' }
  const from = pool.indexOf(moved)
  const to = Math.min(Math.max(Math.trunc(index), 0), pool.length)
  if (to === from || to === from + 1) return { ok: true, pool }
  const next = pool.filter((entry) => entry !== moved)
  next.splice(to > from ? to - 1 : to, 0, moved)
  return { ok: true, pool: next }
}

/**
 * 关联股票到概念（独占：先从所有概念移除该代码，再追加到目标末尾）；concept = null 取消关联。
 * 目标概念不存在 → not_found；已处于目标状态 → 原引用返回（调用方据此跳过写盘）。
 */
export const assignStock = (pool: ConceptPool, code: string, concept: string | null): PoolResult => {
  const target = concept === null ? null : (pool.find((entry) => entry.name === concept) ?? null)
  if (concept !== null && target === null) return { ok: false, error: 'not_found' }
  const current = pool.find((entry) => entry.codes.includes(code)) ?? null
  if (current === target) return { ok: true, pool }
  const detached = pool.map((entry) =>
    entry.codes.includes(code) ? { ...entry, codes: entry.codes.filter((item) => item !== code) } : entry
  )
  if (target === null) return { ok: true, pool: detached }
  return {
    ok: true,
    pool: detached.map((entry) => (entry.name === target.name ? { ...entry, codes: [...entry.codes, code] } : entry))
  }
}

/** 概念池视图（服务端解析完股票名下发客户端；数据集缺该股时名称回退为代码） */
export interface ConceptPoolStockView {
  code: string
  name: string
}

export interface ConceptPoolEntryView {
  name: string
  stocks: ConceptPoolStockView[]
}

export const toConceptPoolView = (
  pool: ConceptPool,
  nameOf: (code: string) => string | undefined
): ConceptPoolEntryView[] =>
  pool.map((entry) => ({
    name: entry.name,
    stocks: entry.codes.map((code) => ({ code, name: nameOf(code) ?? code }))
  }))

/** 代码 → 所属概念名（一股最多一个；未关联的代码不出现在索引中） */
export const poolConceptIndex = (pool: ConceptPoolEntryView[]): Map<string, string> => {
  const index = new Map<string, string>()
  for (const entry of pool) for (const stock of entry.stocks) index.set(stock.code, entry.name)
  return index
}
