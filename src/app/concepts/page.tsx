import type { Metadata } from 'next'
import ConceptCards from '@/components/concepts/ConceptCards'
import { filterConceptCards, paginateConceptCards, toConceptCardView } from '@/lib/concept-cards'
import { getConceptCardsDataset } from '@/lib/server/concept-cards-data'

export const dynamic = 'force-dynamic'

export const metadata: Metadata = {
  title: '概念卡片',
  description:
    '个股概念卡片总览(Concept cards)：全市场个股一卡一览，行业 / 主业 / 概念 / 炒作 / 推荐，支持关键词检索与概念筛选。'
}

type SearchParams = Promise<Record<string, string | string[] | undefined>>

/** 概念卡片页：服务端读取 concept-data 数据集 → 关键词 + 概念筛选 → 分页，仅当前页卡片下发客户端（检索串不出服务端） */
export default async function ConceptCardsPage({ searchParams }: { searchParams: SearchParams }) {
  const sp = await searchParams
  const q = typeof sp.q === 'string' ? sp.q : ''
  const rawConcepts = sp.concept
  const concepts = (Array.isArray(rawConcepts) ? rawConcepts : rawConcepts ? [rawConcepts] : [])
    .filter((c): c is string => typeof c === 'string' && c !== '')
    .slice(0, 8)
  const dataset = await getConceptCardsDataset()
  const page = paginateConceptCards(filterConceptCards(dataset.items, q, concepts), Number(sp.page) || 1)

  return (
    <ConceptCards
      cards={page.items.map(toConceptCardView)}
      total={page.total}
      page={page.page}
      pages={page.pages}
      q={q}
      concepts={concepts}
      missing={dataset.missing}
      datasetTotal={dataset.items.length}
    />
  )
}
