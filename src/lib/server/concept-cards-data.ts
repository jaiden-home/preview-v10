/**
 * 概念卡片数据集（仅服务端）：读取仓库根 `concept-data/*.json`（一股一文件），规范化 + 预计算检索串，
 * 进程内缓存一次（dev 下挂 globalThis 以跨 HMR 复用）。目录缺失（如未随镜像分发）返回 missing，页面给空态指引。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { buildSearchBlob, toConceptCardRecord, type ConceptCardItem } from '@/lib/concept-cards'

const DATA_DIR = path.join(process.cwd(), 'concept-data')
/** 单文件并发读取数（5k+ 小文件，限并发避免句柄抖动） */
const READ_CONCURRENCY = 64

export interface ConceptCardsDataset {
  /** 全部个股卡片，按代码升序 */
  items: ConceptCardItem[]
  /** 数据目录不存在 */
  missing: boolean
}

declare global {
  var __conceptCardsDataset: Promise<ConceptCardsDataset> | undefined
}

const load = async (): Promise<ConceptCardsDataset> => {
  let names: string[]
  try {
    names = (await fs.readdir(DATA_DIR)).filter((name) => name.endsWith('.json')).sort()
  } catch {
    return { items: [], missing: true }
  }
  const items: ConceptCardItem[] = []
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < names.length) {
      const name = names[cursor]
      cursor += 1
      try {
        const record = toConceptCardRecord(JSON.parse(await fs.readFile(path.join(DATA_DIR, name), 'utf8')))
        if (record) items.push({ ...record, blob: buildSearchBlob(record) })
      } catch {
        // 单文件损坏 / 非法 JSON：跳过，不影响其余卡片
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, names.length) }, worker))
  items.sort((a, b) => a.code.localeCompare(b.code))
  return { items, missing: false }
}

/** 数据集（首次调用触发加载并缓存；加载失败不缓存，下次请求重试） */
export const getConceptCardsDataset = (): Promise<ConceptCardsDataset> => {
  globalThis.__conceptCardsDataset ??= load().catch((error: unknown) => {
    globalThis.__conceptCardsDataset = undefined
    throw error
  })
  return globalThis.__conceptCardsDataset
}
