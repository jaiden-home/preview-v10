import { describe, expect, it } from 'vitest'
import {
  appendConceptToRaw,
  boardOf,
  buildConceptCardsUrl,
  buildSearchBlob,
  filterConceptCards,
  filterConceptCardsByPool,
  formatConceptCardFile,
  paginateConceptCards,
  parseStockLabel,
  sortConceptCardsByPool,
  spliceConceptIntoFile,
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

describe('sortConceptCardsByPool', () => {
  const items = ['000001', '000002', '000003', '000004', '000005'].map((code) => item(code, `股${code}`, []))

  it('关联概念池的个股整体后置，两组内部保持原顺序', () => {
    expect(sortConceptCardsByPool(items, new Set(['000002', '000005'])).map((x) => x.code)).toEqual([
      '000001',
      '000003',
      '000004',
      '000002',
      '000005'
    ])
  })

  it('池为空或无命中时原样返回', () => {
    expect(sortConceptCardsByPool(items, new Set())).toBe(items)
    expect(sortConceptCardsByPool(items, new Set(['600000']))).toBe(items)
  })

  it('全部命中时顺序不变', () => {
    expect(sortConceptCardsByPool(items, new Set(items.map((x) => x.code))).map((x) => x.code)).toEqual(
      items.map((x) => x.code)
    )
  })
})

describe('filterConceptCardsByPool', () => {
  const items = ['000001', '000002', '000003', '000004'].map((code) => item(code, `股${code}`, []))

  it('未筛选（null）原样返回', () => {
    expect(filterConceptCardsByPool(items, null)).toBe(items)
  })

  it('只保留概念成分内卡片，保持输入顺序', () => {
    expect(filterConceptCardsByPool(items, new Set(['000004', '000002'])).map((x) => x.code)).toEqual([
      '000002',
      '000004'
    ])
  })

  it('空成分 / 无命中 → 空集', () => {
    expect(filterConceptCardsByPool(items, new Set())).toEqual([])
    expect(filterConceptCardsByPool(items, new Set(['600000']))).toEqual([])
  })

  it('与关键词 / 概念筛选 AND 叠加', () => {
    const byKeyword = filterConceptCards(items, '00000', [])
    expect(filterConceptCardsByPool(byKeyword, new Set(['000001', '000003'])).map((x) => x.code)).toEqual([
      '000001',
      '000003'
    ])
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

  it('概念池筛选 pool 编码，空串省略', () => {
    expect(buildConceptCardsUrl({ pool: '房地产开发' })).toBe(
      '/concepts?pool=%E6%88%BF%E5%9C%B0%E4%BA%A7%E5%BC%80%E5%8F%91'
    )
    expect(buildConceptCardsUrl({ pool: '' })).toBe('/concepts')
    expect(buildConceptCardsUrl({ q: '万科', concepts: ['物业'], pool: '地产', page: 2 })).toBe(
      '/concepts?q=%E4%B8%87%E7%A7%91&concept=%E7%89%A9%E4%B8%9A&pool=%E5%9C%B0%E4%BA%A7&page=2'
    )
  })
})

describe('appendConceptToRaw', () => {
  it('追加到「概念」末尾：保留其他键与键序，不改动原对象', () => {
    const raw = { 股票: '万科A（000002）', 行业: ['地产'], 概念: ['物业'], 炒作: [] }
    const { next, duplicate } = appendConceptToRaw(raw, '城市更新')
    expect(duplicate).toBe(false)
    expect(next).toEqual({ 股票: '万科A（000002）', 行业: ['地产'], 概念: ['物业', '城市更新'], 炒作: [] })
    expect(Object.keys(next)).toEqual(['股票', '行业', '概念', '炒作'])
    expect(raw['概念']).toEqual(['物业'])
  })

  it('精确重复返回 duplicate 且原对象原样返回；首尾空白视为不同', () => {
    const raw = { 概念: ['物业'] }
    expect(appendConceptToRaw(raw, '物业')).toEqual({ next: raw, duplicate: true })
    expect(appendConceptToRaw(raw, ' 物业 ').duplicate).toBe(false)
  })

  it('「概念」缺失 / 非数组按空数组重建', () => {
    expect(appendConceptToRaw({ 股票: 'x' }, '新概念').next).toEqual({ 股票: 'x', 概念: ['新概念'] })
    expect(appendConceptToRaw({ 概念: '算力' }, '新概念').next).toEqual({ 概念: ['新概念'] })
  })
})

describe('spliceConceptIntoFile', () => {
  // 数据集三种真实排版：A = 1 空格缩进 / 数组逐行 / 无末尾换行；B = 2 空格 / 数组单行 / 末尾换行；C = 2 空格 / 长数组手工折行
  const styleA =
    '{\n "股票": "万科A（000002）",\n "行业": [\n  "地产"\n ],\n "概念": [\n  "物业",\n  "城市更新"\n ],\n "炒作": []\n}'
  const styleB =
    '{\n  "股票": "中际旭创（300308）",\n  "行业": ["通信设备"],\n  "概念": ["AI 算力", "光模块"],\n  "炒作": []\n}\n'
  const styleC = '{\n  "概念": [\n    "a", "b",\n    "c", "d"\n  ],\n  "炒作": []\n}\n'

  /** 追加后校验：语义 = 原对象 + 新概念；且仅多出一段插入文本 insertion（去掉即原文） */
  const expectSplice = (text: string, concept: string, insertion: string) => {
    const out = spliceConceptIntoFile(text, concept)
    expect(out).not.toBeNull()
    const raw = JSON.parse(text) as { 概念: string[] }
    expect(JSON.parse(out as string)).toEqual({ ...raw, 概念: [...raw['概念'], concept] })
    const at = (out as string).lastIndexOf(insertion)
    const head = (out as string).slice(0, at)
    expect(head + (out as string).slice(at + insertion.length)).toBe(text)
    return out as string
  }

  it('逐行数组（1 空格缩进）：新元素独占一行，沿用缩进，其余字节不变', () => {
    const out = expectSplice(styleA, '旧改', ',\n  "旧改"')
    expect(out).toContain(' "概念": [\n  "物业",\n  "城市更新",\n  "旧改"\n ],\n "炒作": []\n}')
    expect(out.endsWith('}')).toBe(true)
  })

  it('单行数组（2 空格缩进）：追加为同行末项，末尾换行保留', () => {
    const out = expectSplice(styleB, 'CPO', ', "CPO"')
    expect(out).toContain('  "概念": ["AI 算力", "光模块", "CPO"],\n')
    expect(out.endsWith('\n')).toBe(true)
  })

  it('手工折行数组：新元素独占一行插在末项之后、闭合括号之前', () => {
    const out = expectSplice(styleC, 'new', ',\n    "new"')
    expect(out).toContain('    "c", "d",\n    "new"\n  ],')
  })

  it('空数组：多行排版文件展开为三行，单行排版文件写成 ["x"]', () => {
    const emptyA = styleA.replace('"概念": [\n  "物业",\n  "城市更新"\n ]', '"概念": []')
    expect(spliceConceptIntoFile(emptyA, '物业')).toBe(emptyA.replace('"概念": []', '"概念": [\n  "物业"\n ]'))
    expect(spliceConceptIntoFile(styleB.replace('"概念": ["AI 算力", "光模块"]', '"概念": []'), 'CPO')).toContain(
      '"概念": ["CPO"]'
    )
  })

  it('扫描跳过字符串内的括号 / 转义引号 / 嵌套结构', () => {
    const tricky = JSON.stringify(['a]b', 'c"d', 'e\\', '[x]', '"概念": ['])
    expectSplice(`{\n "概念": ${tricky}\n}`, 'new', ', "new"')
    const nested = '{\n "概念": [\n  [\n   "a"\n  ],\n  "b"\n ]\n}'
    expectSplice(nested, 'new', ',\n  "new"')
  })

  it('顶层「概念」缺失、非数组或非逐行排版（无法定位）返回 null', () => {
    expect(spliceConceptIntoFile('{\n "股票": "x"\n}', 'a')).toBeNull()
    expect(spliceConceptIntoFile('{\n "概念": "算力"\n}', 'a')).toBeNull()
    expect(spliceConceptIntoFile('{"概念":["a"]}', 'b')).toBeNull()
  })
})

describe('formatConceptCardFile', () => {
  it('沿用原文件缩进宽度与末尾换行', () => {
    expect(formatConceptCardFile('{\n  "a": []\n}\n', { a: [1] })).toBe('{\n  "a": [\n    1\n  ]\n}\n')
    expect(formatConceptCardFile('{\n "a": []\n}', { a: [] })).toBe('{\n "a": []\n}')
  })

  it('探测不到缩进时按 1 空格', () => {
    expect(formatConceptCardFile('{}', { a: 1 })).toBe('{\n "a": 1\n}')
  })
})
