import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  assignStock,
  createConcept,
  deleteConcept,
  moveConcept,
  parseConceptPool,
  renameConcept,
  serializeConceptPool,
  CONCEPT_POOL_FILE,
  type ConceptPool,
  type ConceptPoolAction,
  type ConceptPoolState,
  type PoolResult
} from '@/lib/concept-pool'

/**
 * 概念池数据（仅服务端）：读写仓库根 `concept-data/concept-pool.json`（用户手工分组，一股最多属一个概念）。
 * 每次请求直读（小文件不缓存，外部手工编辑即时生效）；文件不存在 = 空池；存在但结构非法 → invalid（页面提示、拒写）。
 * 写入：纯函数计算 → 模块级 promise 链串行化 → 临时文件 rename 原子替换；无变化（原引用返回）不写盘。
 */
const POOL_PATH = path.join(process.cwd(), 'concept-data', CONCEPT_POOL_FILE)

export class ConceptPoolWriteError extends Error {
  constructor(readonly code: 'not_found' | 'duplicate' | 'invalid_file') {
    super(code)
    this.name = 'ConceptPoolWriteError'
  }
}

export const readConceptPool = async (): Promise<ConceptPoolState> => {
  let text: string
  try {
    text = await fs.readFile(POOL_PATH, 'utf8')
  } catch {
    return { pool: [], invalid: false }
  }
  try {
    return parseConceptPool(JSON.parse(text))
  } catch {
    return { pool: [], invalid: true }
  }
}

let writeChain: Promise<unknown> = Promise.resolve()

const write = (mutate: (pool: ConceptPool) => PoolResult): Promise<void> => {
  const run = async () => {
    const state = await readConceptPool()
    if (state.invalid) throw new ConceptPoolWriteError('invalid_file')
    const result = mutate(state.pool)
    if (!result.ok) throw new ConceptPoolWriteError(result.error)
    if (result.pool === state.pool) return
    const tmp = `${POOL_PATH}.tmp-${process.pid}`
    try {
      await fs.writeFile(tmp, serializeConceptPool(result.pool), 'utf8')
      await fs.rename(tmp, POOL_PATH)
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
  }
  const result = writeChain.then(run)
  writeChain = result.catch(() => undefined)
  return result
}

/** 应用写动作；失败以 ConceptPoolWriteError 抛出（调用方按 code 映射状态码） */
export const applyConceptPoolAction = (action: ConceptPoolAction): Promise<void> =>
  write((pool) => {
    switch (action.action) {
      case 'create':
        return createConcept(pool, action.name)
      case 'rename':
        return renameConcept(pool, action.name, action.to)
      case 'delete':
        return deleteConcept(pool, action.name)
      case 'assign':
        return assignStock(pool, action.code, action.concept)
      case 'move':
        return moveConcept(pool, action.name, action.index)
    }
  })
