import { describe, expect, it } from 'vitest'
import {
  boardOf,
  buildConceptCardsUrl,
  buildSearchBlob,
  filterConceptCards,
  paginateConceptCards,
  parseStockLabel,
  toggleConcept,
  toConceptCardRecord,
  toConceptCardView,
  CONCEPT_CARDS_PAGE_SIZE,
  type ConceptCardItem
} from './concept-cards'

const item = (
  code: string,
  name: string,
  concepts: string[],
  extra: Partial<ConceptCardItem> = {}
): ConceptCardItem => {
  const base = { code, name, industry: ['银行'], main: ['存贷款'], concepts, hype: [], rec: [] }
  return { ...base, ...extra, blob: buildSearchBlob({ ...base, ...extra }) }
}

describe('parseStockLabel', () => {
  it('解析「名称（代码）」，名称保留内部空格', () => {
    expect(parseStockLabel('万科A（000002）')).toEqual({ name: '万科A', code: '000002' })
    expect(parseStockLabel('五 粮 液（000858）')).toEqual({ name: '五 粮 液', code: '000858' })
  })

  it('兼容半角括号与首尾空白', () => {
    expect(parseStockLabel('  中际旭创(300308) ')).toEqual({ name: '中际旭创', code: '300308' })
  })

  it('格式非法返回 null', () => {
    expect(parseStockLabel('万科A')).toBeNull()
    expect(parseStockLabel('万科A（00002）')).toBeNull()
    expect(parseStockLabel('（000002）')).toBeNull()
    expect(parseStockLabel(42)).toBeNull()
  })
})

describe('toConceptCardRecord', () => {
  it('原始 JSON 规范化：缺失 / 非数组 / 空串字段按空数组处理', () => {
    expect(
      toConceptCardRecord({
        股票: '寒武纪-688256（688256）',
        行业: '半导体',
        主业: ['AI 芯片', '', 7],
        概念: ['算力', 'AI 芯片']
      })
    ).toEqual({
      code: '688256',
      name: '寒武纪-688256',
      industry: [],
      main: ['AI 芯片'],
      concepts: ['算力', 'AI 芯片'],
      hype: [],
      rec: []
    })
  })

  it('非对象或「股票」非法返回 null', () => {
    expect(toConceptCardRecord(null)).toBeNull()
    expect(toConceptCardRecord({ 行业: ['银行'] })).toBeNull()
  })
})

describe('buildSearchBlob + filterConceptCards', () => {
  const items = [
    item('000002', '万科A', ['城市更新', '物业']),
    item('300308', '中际旭创', ['AI 算力', '光模块'], { industry: ['通信设备'], hype: ['2026-02 CPO 订单落地'] }),
    item('600519', '贵州茅台', ['白酒'], { main: ['茅台酒'], rec: ['关注节前动销'] })
  ]

  it('关键词命中名称 / 代码 / 行业 / 概念 / 炒作 / 推荐任一字段，忽略大小写与空白', () => {
    expect(filterConceptCards(items, '万科', []).map((x) => x.code)).toEqual(['000002'])
    expect(filterConceptCards(items, '3003', []).map((x) => x.code)).toEqual(['300308'])
    expect(filterConceptCards(items, '通信', []).map((x) => x.code)).toEqual(['300308'])
    expect(filterConceptCards(items, 'ai算力', []).map((x) => x.code)).toEqual(['300308'])
    expect(filterConceptCards(items, 'CPO', []).map((x) => x.code)).toEqual(['300308'])
    expect(filterConceptCards(items, '动销', []).map((x) => x.code)).toEqual(['600519'])
  })

  it('空关键词不过滤；无命中返回空数组', () => {
    expect(filterConceptCards(items, '   ', [])).toHaveLength(3)
    expect(filterConceptCards(items, '不存在', [])).toEqual([])
  })

  it('概念 AND 交集：全部命中才保留；与关键词叠加', () => {
    expect(filterConceptCards(items, '', ['光模块']).map((x) => x.code)).toEqual(['300308'])
    expect(filterConceptCards(items, '', ['光模块', 'AI 算力']).map((x) => x.code)).toEqual(['300308'])
    expect(filterConceptCards(items, '', ['光模块', '白酒'])).toEqual([])
    expect(filterConceptCards(items, '旭创', ['光模块']).map((x) => x.code)).toEqual(['300308'])
    expect(filterConceptCards(items, '旭创', ['白酒'])).toEqual([])
  })

  it('概念筛选去重且忽略空串；保持输入顺序', () => {
    expect(filterConceptCards(items, '', ['', '光模块', '光模块']).map((x) => x.code)).toEqual(['300308'])
    expect(filterConceptCards(items, '', []).map((x) => x.code)).toEqual(['000002', '300308', '600519'])
  })
})

describe('paginateConceptCards', () => {
  const items = Array.from({ length: 7 }, (_, i) => item(String(i).padStart(6, '0'), `股${i}`, []))

  it('切页与序号', () => {
    expect(paginateConceptCards(items, 1, 3)).toMatchObject({ page: 1, pages: 3, total: 7, from: 1, to: 3 })
    expect(paginateConceptCards(items, 3, 3)).toMatchObject({ page: 3, pages: 3, from: 7, to: 7 })
    expect(paginateConceptCards(items, 2, 3).items.map((x) => x.code)).toEqual(['000003', '000004', '000005'])
  })

  it('页码非法钳制：NaN / 小数 / 越界', () => {
    expect(paginateConceptCards(items, Number.NaN, 3).page).toBe(1)
    expect(paginateConceptCards(items, 2.7, 3).page).toBe(2)
    expect(paginateConceptCards(items, 0, 3).page).toBe(1)
    expect(paginateConceptCards(items, 99, 3).page).toBe(3)
  })

  it('空集为 1 页 0 条，序号为 0', () => {
    expect(paginateConceptCards([], 5)).toMatchObject({ page: 1, pages: 1, total: 0, from: 0, to: 0 })
  })

  it('未传 pageSize 时按 CONCEPT_CARDS_PAGE_SIZE（100）切页', () => {
    const many = Array.from({ length: CONCEPT_CARDS_PAGE_SIZE + 1 }, (_, i) =>
      item(String(i).padStart(6, '0'), `股${i}`, [])
    )
    expect(paginateConceptCards(many, 1)).toMatchObject({
      page: 1,
      pages: 2,
      total: CONCEPT_CARDS_PAGE_SIZE + 1,
      from: 1,
      to: CONCEPT_CARDS_PAGE_SIZE
    })
  })
})

describe('boardOf / toggleConcept / toConceptCardView', () => {
  it('代码前缀 → 板块', () => {
    expect(boardOf('600519')).toBe('sh-main')
    expect(boardOf('000002')).toBe('sz-main')
    expect(boardOf('300308')).toBe('gem')
    expect(boardOf('688256')).toBe('star')
    expect(boardOf('830799')).toBe('bse')
    expect(boardOf('920001')).toBe('bse')
  })

  it('概念切换：未选追加、已选移除', () => {
    expect(toggleConcept(['a'], 'b')).toEqual(['a', 'b'])
    expect(toggleConcept(['a', 'b'], 'a')).toEqual(['b'])
  })

  it('视图剥离检索串', () => {
    expect(toConceptCardView(item('000002', '万科A', ['物业']))).toEqual({
      code: '000002',
      name: '万科A',
      industry: ['银行'],
      main: ['存贷款'],
      concepts: ['物业'],
      hype: [],
      rec: []
    })
  })
})

describe('buildConceptCardsUrl', () => {
  it('空参数与第 1 页省略', () => {
    expect(buildConceptCardsUrl({})).toBe('/concepts')
    expect(buildConceptCardsUrl({ q: '  ', concepts: [], page: 1 })).toBe('/concepts')
  })

  it('关键词 / 重复 concept / 页码按序编码', () => {
    expect(buildConceptCardsUrl({ q: ' 万科 ', concepts: ['物业', '城市更新'], page: 3 })).toBe(
      '/concepts?q=%E4%B8%87%E7%A7%91&concept=%E7%89%A9%E4%B8%9A&concept=%E5%9F%8E%E5%B8%82%E6%9B%B4%E6%96%B0&page=3'
    )
    expect(buildConceptCardsUrl({ concepts: [''] })).toBe('/concepts')
  })
})
