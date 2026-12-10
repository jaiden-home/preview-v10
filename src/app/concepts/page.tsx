import type { Metadata } from 'next'
import ConceptCards from '@/components/concepts/ConceptCards'
import {
  filterConceptCards,
  filterConceptCardsByPool,
  paginateConceptCards,
  sortConceptCardsByPool,
  toConceptCardView
} from '@/lib/concept-cards'
import { toConceptPoolView } from '@/lib/concept-pool'
import { getConceptCardsDataset } from '@/lib/server/concept-cards-data'
import { readConceptPool } from '@/lib/server/concept-pool-data'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '概念卡片',
  description:
    '个股概念卡片总览(Concept cards)：全市场个股一卡一览，行业 / 主业 / 概念 / 炒作 / 推荐，支持关键词检索与概念筛选。'
}

type SearchParams = Promise<Record<string, string | string[] | undefined>>

/**
 * 概念卡片页：服务端读取 concept-data 数据集 → 关键词 + 概念筛选 → 概念池成分筛选（?pool=）→ 已入概念池的个股后置 → 分页，
 * 仅当前页卡片下发客户端（检索串不出服务端）；概念池（concept-data/concept-pool.json）同读下发，股票名从数据集索引补全
 */
export default async function ConceptCardsPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams
  const q = typeof sp.q === 'string' ? sp.q : ''
  const rawConcepts = sp.concept
  const concepts = (Array.isArray(rawConcepts) ? rawConcepts : rawConcepts ? [rawConcepts] : [])
    .filter((c): c is string => typeof c === 'string' && c !== '')
    .slice(0, 8)
  const [dataset, poolState] = await Promise.all([getConceptCardsDataset(), readConceptPool()])
  const poolCodes = new Set(poolState.pool.flatMap((entry) => entry.codes))
  // 概念池筛选：概念名须仍在池中（重命名 / 删除后的旧链接回退为不过滤）
  const poolEntry = typeof sp.pool === 'string' ? poolState.pool.find((entry) => entry.name === sp.pool) : undefined
  const page = paginateConceptCards(
    sortConceptCardsByPool(
      filterConceptCardsByPool(
        filterConceptCards(dataset.items, q, concepts),
        poolEntry ? new Set(poolEntry.codes) : null
      ),
      poolCodes
    ),
    Number(sp.page) || 1
  )

  return (
    <ConceptCards
      cards={page.items.map(toConceptCardView)}
      total={page.total}
      page={page.page}
      pages={page.pages}
      q={q}
      concepts={concepts}
      poolFilter={poolEntry?.name ?? ''}
      missing={dataset.missing}
      datasetTotal={dataset.items.length}
      pool={toConceptPoolView(poolState.pool, (code) => dataset.index.get(code)?.item.name)}
      poolInvalid={poolState.invalid}
    />
  )
}
