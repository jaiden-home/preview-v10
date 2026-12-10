/**
 * 概念卡片视图类型域（环境无关，两端共用）：个股 JSON 记录规范化 + 检索/分页纯函数 + URL 构造 + 追加概念写回计算。
 * 数据源 = 仓库根 `concept-data/<名称>-<代码>.json`（股票 / 行业 / 主业 / 概念 / 炒作 / 推荐），
 * 服务端经 `lib/server/concept-cards-data` 读取后只把当前页卡片下发给 /concepts 页面。
 */

/** 单只个股的概念卡片记录（已从原始 JSON 规范化） */
export interface ConceptCardRecord {
  /** 6 位股票代码 */
  code: string
  /** 股票名称（不含代码与括号） */
  name: string
  /** 行业 */
  industry: string[]
  /** 主业 */
  main: string[]
  /** 概念标签 */
  concepts: string[]
  /** 炒作（含日期的事件线） */
  hype: string[]
  /** 推荐（关注方向） */
  rec: string[]
}

/** 带检索串的卡片（仅服务端持有，不下发客户端） */
export interface ConceptCardItem extends ConceptCardRecord {
  /** 归一化检索串（全字段拼接，加载时算一次） */
  blob: string
}

/** 单页卡片数（分页条文案「每页 N 只」同步取此值） */
export const CONCEPT_CARDS_PAGE_SIZE = 100
/** 卡片折叠态直接展示的概念标签数，其余放入原生 <details>（炒作全部折叠，不设常量） */
export const CONCEPT_CARD_TAGS_SHOWN = 14

export type CardBoard = 'sh-main' | 'sz-main' | 'gem' | 'star' | 'bse'

const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : []

/** 解析「名称（6 位代码）」字段：括号兼容全/半角，名称允许含空格（如「五 粮 液」） */
export const parseStockLabel = (raw: unknown): { name: string; code: string } | null => {
  if (typeof raw !== 'string') return null
  const match = /^(.+?)[（(](\d{6})[)）]\s*$/.exec(raw.trim())
  if (!match) return null
  const name = match[1].trim()
  return name ? { name, code: match[2] } : null
}

/** 原始 JSON → 记录：字段缺失 / 类型不符按空数组处理；「股票」无法解析则整条丢弃 */
export const toConceptCardRecord = (raw: unknown): ConceptCardRecord | null => {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const label = parseStockLabel(o['股票'])
  if (!label) return null
  return {
    code: label.code,
    name: label.name,
    industry: asStrings(o['行业']),
    main: asStrings(o['主业']),
    concepts: asStrings(o['概念']),
    hype: asStrings(o['炒作']),
    rec: asStrings(o['推荐'])
  }
}

/** 文本归一化：去空白 + 小写（「五 粮 液」/「五粮液」、「AI」/「ai」等价） */
export const normalizeText = (text: string): string => text.replace(/\s+/g, '').toLowerCase()

/** 检索串：名称 / 代码 / 行业 / 主业 / 概念 / 炒作 / 推荐 全字段拼接后归一化 */
export const buildSearchBlob = (record: ConceptCardRecord): string =>
  normalizeText(
    [
      record.name,
      record.code,
      ...record.industry,
      ...record.main,
      ...record.concepts,
      ...record.hype,
      ...record.rec
    ].join('\n')
  )

/** 剥离检索串（下发给客户端前瘦身） */
export const toConceptCardView = (item: ConceptCardItem): ConceptCardRecord => ({
  code: item.code,
  name: item.name,
  industry: item.industry,
  main: item.main,
  concepts: item.concepts,
  hype: item.hype,
  rec: item.rec
})

/** 代码 → 板块（与 `guessCnMarket` 市场前缀口径对齐：688/689 科创板、30x 创业板、43/83/87/88/92 北交所） */
export const boardOf = (code: string): CardBoard => {
  if (/^(43|83|87|88|92)/.test(code)) return 'bse'
  if (/^68/.test(code)) return 'star'
  if (/^30/.test(code)) return 'gem'
  if (/^60/.test(code)) return 'sh-main'
  return 'sz-main'
}

/** 关键词（全字段子串，去空白 + 忽略大小写）+ 概念 AND 交集过滤；保持输入顺序（数据集已按代码升序） */
export const filterConceptCards = (items: ConceptCardItem[], q: string, concepts: string[]): ConceptCardItem[] => {
  const needle = normalizeText(q)
  const wanted = [...new Set(concepts.filter(Boolean))]
  return items.filter(
    (item) => (!needle || item.blob.includes(needle)) && wanted.every((concept) => item.concepts.includes(concept))
  )
}

/** 已加入概念池的个股整体排到末尾（两组各自保持输入顺序 = 代码升序；稳定分区，在分页之前执行） */
export const sortConceptCardsByPool = (items: ConceptCardItem[], poolCodes: ReadonlySet<string>): ConceptCardItem[] => {
  if (poolCodes.size === 0) return items
  const unlinked: ConceptCardItem[] = []
  const linked: ConceptCardItem[] = []
  for (const item of items) (poolCodes.has(item.code) ? linked : unlinked).push(item)
  return linked.length ? [...unlinked, ...linked] : items
}

/** 概念池筛选（?pool=<概念名>）：`codes` 为 null 不过滤；否则只保留该概念成分内的卡片（空成分 → 空集），保持输入顺序 */
export const filterConceptCardsByPool = (
  items: ConceptCardItem[],
  codes: ReadonlySet<string> | null
): ConceptCardItem[] => (codes ? items.filter((item) => codes.has(item.code)) : items)

export interface ConceptCardsPage {
  items: ConceptCardItem[]
  /** 筛选后总条数 */
  total: number
  /** 当前页码（已钳制到 [1, pages]） */
  page: number
  pages: number
  /** 当前页首条序号（空页为 0） */
  from: number
  /** 当前页末条序号（空页为 0） */
  to: number
}

/** 分页：页码非法（NaN / 小数 / 越界）一律钳制到有效区间；空集为 1 页 0 条 */
export const paginateConceptCards = (
  items: ConceptCardItem[],
  page: number,
  pageSize = CONCEPT_CARDS_PAGE_SIZE
): ConceptCardsPage => {
  const pages = Math.max(1, Math.ceil(items.length / pageSize))
  const current = Math.min(Math.max(1, Math.floor(page) || 1), pages)
  const start = (current - 1) * pageSize
  const slice = items.slice(start, start + pageSize)
  return {
    items: slice,
    total: items.length,
    page: current,
    pages,
    from: slice.length ? start + 1 : 0,
    to: start + slice.length
  }
}

/** 概念筛选切换：已选则移除，未选则追加 */
export const toggleConcept = (concepts: string[], concept: string): string[] =>
  concepts.includes(concept) ? concepts.filter((c) => c !== concept) : [...concepts, concept]

// ==================== 卡片追加概念（/concepts「添加概念」写回源文件） ====================

/** 原始 JSON 追加概念：精确重复返回 duplicate 且原对象不变；「概念」缺失 / 非数组按 [] 重建；展开保留原键序 */
export const appendConceptToRaw = (
  raw: Record<string, unknown>,
  concept: string
): { next: Record<string, unknown>; duplicate: boolean } => {
  const list = Array.isArray(raw['概念']) ? raw['概念'] : []
  if (list.includes(concept)) return { next: raw, duplicate: true }
  return { next: { ...raw, 概念: [...list, concept] }, duplicate: false }
}

/** 顶层「概念」数组起始位置（键独占一行，缩进任意；JSON 字符串不含裸换行，行首匹配不会落到字符串值内） */
const CONCEPT_ARRAY_RE = /^([ \t]*)"概念":[ \t]*\[/m

/** 从 `open`（刚过 `[`）扫描到与之匹配的 `]` 下标，跳过字符串内的括号与转义；未闭合返回 -1 */
const findArrayEnd = (text: string, open: number): number => {
  let depth = 1
  let inString = false
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') i++
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * 在源文件文本的「概念」数组末尾插入一个元素，数组之外的字节原样保留（数据集存在逐行 / 单行 / 手工折行三种排版，
 * 整体重排会产生无关 diff）：多行数组追加为独立一行（沿用缩进），单行数组追加为同行末项。
 * 顶层「概念」键缺失或不是数组时返回 null（调用方整体重排兜底）。
 */
export const spliceConceptIntoFile = (text: string, concept: string): string | null => {
  const match = CONCEPT_ARRAY_RE.exec(text)
  if (!match) return null
  const open = match.index + match[0].length
  const close = findArrayEnd(text, open)
  if (close < 0) return null
  const indent = match[1]
  const body = text.slice(open, close)
  const expanded = body.includes('\n') || text.includes(`\n${indent}${indent}"`)
  const trimmed = body.trimEnd()
  const cut = open + trimmed.length
  const quoted = JSON.stringify(concept)
  const insertion = !trimmed
    ? expanded
      ? `\n${indent}${indent}${quoted}\n${indent}`
      : quoted
    : expanded
      ? `,\n${indent}${indent}${quoted}`
      : `, ${quoted}`
  return text.slice(0, cut) + insertion + text.slice(cut)
}

/** 整体重排兜底（仅在无法定位「概念」数组时使用）：沿用原文件的缩进宽度与末尾换行 */
export const formatConceptCardFile = (text: string, raw: Record<string, unknown>): string => {
  const width = /^([ \t]+)"/m.exec(text)?.[1].length ?? 1
  return JSON.stringify(raw, null, width) + (text.endsWith('\n') ? '\n' : '')
}

/** 列表页 URL：空参数与第 1 页省略；`concept` 可重复（AND 语义）；`pool` = 概念池筛选（单个概念名） */
export const buildConceptCardsUrl = (
  query: { q?: string; concepts?: string[]; pool?: string; page?: number },
  basePath = '/concepts'
): string => {
  const params = new URLSearchParams()
  const q = query.q?.trim()
  if (q) params.set('q', q)
  for (const concept of query.concepts ?? []) if (concept) params.append('concept', concept)
  if (query.pool) params.set('pool', query.pool)
  if (query.page && query.page > 1) params.set('page', String(query.page))
  const search = params.toString()
  return search ? `${basePath}?${search}` : basePath
}
