/**
 * 概念卡片数据集（仅服务端）：读取仓库根 `concept-data/*.json`（一股一文件），规范化 + 预计算检索串，
 * 进程内缓存一次（dev 下挂 globalThis 以跨 HMR 复用）。目录缺失（如未随镜像分发）返回 missing，页面给空态指引。
 * 写入：`appendCardConcept` 给指定个股源文件的「概念」数组追加一项（串行 + 临时文件原子替换），并原地更新缓存。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  appendConceptToRaw,
  buildSearchBlob,
  formatConceptCardFile,
  spliceConceptIntoFile,
  toConceptCardRecord,
  type ConceptCardItem
} from '@/lib/concept-cards'
import { CONCEPT_POOL_FILE } from '@/lib/concept-pool'

const DATA_DIR = path.join(process.cwd(), 'concept-data')
/** 单文件并发读取数（5k+ 小文件，限并发避免句柄抖动） */
const READ_CONCURRENCY = 64

/** 代码 → 源文件名 + 缓存项（追加概念写回时定位文件并原地更新） */
export interface ConceptCardEntry {
  file: string
  item: ConceptCardItem
}

export interface ConceptCardsDataset {
  /** 全部个股卡片，按代码升序 */
  items: ConceptCardItem[]
  index: Map<string, ConceptCardEntry>
  /** 数据目录不存在 */
  missing: boolean
}

declare global {
  var __conceptCardsDataset: Promise<ConceptCardsDataset> | undefined
}

const load = async (): Promise<ConceptCardsDataset> => {
  const index = new Map<string, ConceptCardEntry>()
  let names: string[]
  try {
    // 同目录下的 concept-pool.json 是概念池（用户分组）而非个股卡片，按名排除
    names = (await fs.readdir(DATA_DIR)).filter((name) => name.endsWith('.json') && name !== CONCEPT_POOL_FILE).sort()
  } catch {
    return { items: [], index, missing: true }
  }
  const items: ConceptCardItem[] = []
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < names.length) {
      const name = names[cursor]
      cursor += 1
      try {
        const record = toConceptCardRecord(JSON.parse(await fs.readFile(path.join(DATA_DIR, name), 'utf8')))
        if (record) {
          const item = { ...record, blob: buildSearchBlob(record) }
          items.push(item)
          index.set(record.code, { file: name, item })
        }
      } catch {
        // 单文件损坏 / 非法 JSON：跳过，不影响其余卡片
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, names.length) }, worker))
  items.sort((a, b) => a.code.localeCompare(b.code))
  return { items, index, missing: false }
}

/** 数据集（首次调用触发加载并缓存；加载失败不缓存，下次请求重试） */
export const getConceptCardsDataset = (): Promise<ConceptCardsDataset> => {
  globalThis.__conceptCardsDataset ??= load().catch((error: unknown) => {
    globalThis.__conceptCardsDataset = undefined
    throw error
  })
  return globalThis.__conceptCardsDataset
}

/** 卡片写回失败：missing = 数据目录不存在；not_found = 代码无对应文件；invalid_file = 文件损坏 / 非法 JSON */
export class ConceptCardWriteError extends Error {
  constructor(public readonly code: 'missing' | 'not_found' | 'invalid_file') {
    super(code)
  }
}

/** 写入串行化：同一时刻只处理一个文件写回，避免并发追加互相覆盖 */
let writeChain: Promise<unknown> = Promise.resolve()

/**
 * 给个股卡片追加概念：读源文件 → 纯函数追加 → 文本拼接（只动「概念」数组）→ 临时文件 rename 原子替换
 * → 原地更新进程缓存（不失效缓存，避免重读 5k+ 文件）。精确重复返回 'duplicate'（不写盘）。
 */
export const appendCardConcept = (code: string, concept: string): Promise<'ok' | 'duplicate'> => {
  const run = async (): Promise<'ok' | 'duplicate'> => {
    let dataset = await getConceptCardsDataset()
    // dev HMR 后 globalThis 里可能仍是旧版模块加载的无索引缓存：丢弃重载一次
    if (!dataset.index) {
      globalThis.__conceptCardsDataset = undefined
      dataset = await getConceptCardsDataset()
    }
    if (dataset.missing) throw new ConceptCardWriteError('missing')
    const entry = dataset.index.get(code)
    if (!entry) throw new ConceptCardWriteError('not_found')
    const full = path.join(DATA_DIR, entry.file)
    let text: string
    let raw: unknown
    try {
      text = await fs.readFile(full, 'utf8')
      raw = JSON.parse(text)
    } catch {
      throw new ConceptCardWriteError('invalid_file')
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConceptCardWriteError('invalid_file')
    const { next, duplicate } = appendConceptToRaw(raw as Record<string, unknown>, concept)
    if (duplicate) return 'duplicate'
    // 定位不到「概念」数组或拼接结果与预期不符（写前复核）时，按原文件缩进整体重排兜底
    const spliced = spliceConceptIntoFile(text, concept)
    let output = spliced
    if (output === null || JSON.stringify(JSON.parse(output)) !== JSON.stringify(next)) {
      output = formatConceptCardFile(text, next)
    }
    const tmp = `${full}.tmp-${process.pid}`
    try {
      await fs.writeFile(tmp, output, 'utf8')
      await fs.rename(tmp, full)
    } catch (error) {
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
    entry.item.concepts = [...entry.item.concepts, concept]
    entry.item.blob = buildSearchBlob(entry.item)
    return 'ok'
  }
  const result = writeChain.then(run)
  writeChain = result.catch(() => undefined)
  return result
}
