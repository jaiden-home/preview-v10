import { describe, expect, it } from 'vitest'
import {
  assignStock,
  createConcept,
  deleteConcept,
  moveConcept,
  parseConceptPool,
  poolConceptIndex,
  renameConcept,
  serializeConceptPool,
  toConceptPoolView,
  type ConceptPool
} from './concept-pool'

const pool: ConceptPool = [
  { name: '钢铁', codes: ['600581', '000709'] },
  { name: '机器人', codes: ['300024'] }
]

describe('parseConceptPool', () => {
  it('合法数组原样解析，条目内重复代码去重', () => {
    expect(
      parseConceptPool([
        { name: '钢铁', codes: ['600581', '600581'] },
        { name: '空', codes: [] }
      ])
    ).toEqual({
      pool: [
        { name: '钢铁', codes: ['600581'] },
        { name: '空', codes: [] }
      ],
      invalid: false
    })
  })

  it('非数组 → invalid', () => {
    expect(parseConceptPool({ name: '钢铁' })).toEqual({ pool: [], invalid: true })
    expect(parseConceptPool(null)).toEqual({ pool: [], invalid: true })
  })

  it('条目结构非法（名称为空 / 代码非 6 位 / 缺 codes）→ invalid', () => {
    expect(parseConceptPool([{ name: ' ', codes: [] }]).invalid).toBe(true)
    expect(parseConceptPool([{ name: '钢铁', codes: ['60058'] }]).invalid).toBe(true)
    expect(parseConceptPool([{ name: '钢铁', codes: [600581] }]).invalid).toBe(true)
    expect(parseConceptPool([{ name: '钢铁' }]).invalid).toBe(true)
    expect(parseConceptPool(['钢铁']).invalid).toBe(true)
  })
})

describe('serializeConceptPool', () => {
  it('2 空格缩进 + 末尾换行，可回环解析', () => {
    const text = serializeConceptPool([{ name: '钢铁', codes: ['600581'] }])
    expect(text).toBe('[\n  {\n    "name": "钢铁",\n    "codes": [\n      "600581"\n    ]\n  }\n]\n')
    expect(parseConceptPool(JSON.parse(text))).toEqual({ pool: [{ name: '钢铁', codes: ['600581'] }], invalid: false })
  })
})

describe('createConcept', () => {
  it('追加到末尾（顺序 = 创建顺序）', () => {
    expect(createConcept(pool, '算力')).toEqual({
      ok: true,
      pool: [...pool, { name: '算力', codes: [] }]
    })
  })

  it('名称精确重名 → duplicate，不改原池', () => {
    expect(createConcept(pool, '钢铁')).toEqual({ ok: false, error: 'duplicate' })
    expect(createConcept(pool, '钢铁 ').ok).toBe(true)
  })
})

describe('renameConcept', () => {
  it('保持位置与股票', () => {
    const result = renameConcept(pool, '钢铁', '特钢')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.pool).toEqual([{ name: '特钢', codes: ['600581', '000709'] }, pool[1]])
  })

  it('概念不存在 → not_found；新名撞名 → duplicate', () => {
    expect(renameConcept(pool, '不存在', '特钢')).toEqual({ ok: false, error: 'not_found' })
    expect(renameConcept(pool, '钢铁', '机器人')).toEqual({ ok: false, error: 'duplicate' })
  })

  it('同名重命名 = 无变化，原引用返回', () => {
    const result = renameConcept(pool, '钢铁', '钢铁')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.pool).toBe(pool)
  })
})

describe('deleteConcept', () => {
  it('移除概念，其余保持', () => {
    const result = deleteConcept(pool, '钢铁')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.pool).toEqual([pool[1]])
  })

  it('概念不存在 → not_found', () => {
    expect(deleteConcept(pool, '不存在')).toEqual({ ok: false, error: 'not_found' })
  })
})

describe('moveConcept', () => {
  const four: ConceptPool = ['甲', '乙', '丙', '丁'].map((name) => ({ name, codes: [] }))
  const names = (list: ConceptPool) => list.map((entry) => entry.name)

  it('index = 插到原数组该下标之前：前移 / 后移 / 移到首尾', () => {
    const front = moveConcept(four, '丙', 0)
    expect(front.ok && names(front.pool)).toEqual(['丙', '甲', '乙', '丁'])
    const back = moveConcept(four, '甲', 3)
    expect(back.ok && names(back.pool)).toEqual(['乙', '丙', '甲', '丁'])
    const end = moveConcept(four, '甲', 4)
    expect(end.ok && names(end.pool)).toEqual(['乙', '丙', '丁', '甲'])
  })

  it('位置不变（原位 / 相邻落点）→ 原引用返回（跳过写盘）；越界 index 钳制', () => {
    expect(moveConcept(four, '乙', 1)).toEqual({ ok: true, pool: four })
    expect(moveConcept(four, '乙', 2)).toEqual({ ok: true, pool: four })
    const same = moveConcept(four, '乙', 1)
    expect(same.ok && same.pool).toBe(four)
    const clamped = moveConcept(four, '丁', 99)
    expect(clamped.ok && clamped.pool).toBe(four)
    const front = moveConcept(four, '丁', -5)
    expect(front.ok && names(front.pool)).toEqual(['丁', '甲', '乙', '丙'])
  })

  it('概念不存在 → not_found，不改原池', () => {
    expect(moveConcept(four, '戊', 0)).toEqual({ ok: false, error: 'not_found' })
    expect(names(four)).toEqual(['甲', '乙', '丙', '丁'])
  })

  it('概念内的股票与顺序保持不变', () => {
    const withCodes: ConceptPool = [
      { name: '钢铁', codes: ['600581', '000709'] },
      { name: '机器人', codes: ['300024'] }
    ]
    const moved = moveConcept(withCodes, '机器人', 0)
    expect(moved.ok && moved.pool).toEqual([
      { name: '机器人', codes: ['300024'] },
      { name: '钢铁', codes: ['600581', '000709'] }
    ])
  })
})

describe('assignStock', () => {
  it('未关联的股加入目标概念末尾', () => {
    const result = assignStock(pool, '601003', '钢铁')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.pool[0].codes).toEqual(['600581', '000709', '601003'])
  })

  it('一股只属一个概念：改选另一概念 = 从原概念移除并追加到新概念', () => {
    const result = assignStock(pool, '600581', '机器人')
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.pool[0].codes).toEqual(['000709'])
      expect(result.pool[1].codes).toEqual(['300024', '600581'])
    }
  })

  it('concept = null 取消关联；未关联的股取消 = 无变化原引用返回', () => {
    const detached = assignStock(pool, '600581', null)
    expect(detached.ok).toBe(true)
    if (detached.ok) expect(detached.pool[0].codes).toEqual(['000709'])
    const noop = assignStock(pool, '601003', null)
    expect(noop.ok).toBe(true)
    if (noop.ok) expect(noop.pool).toBe(pool)
  })

  it('已在该概念中 → 无变化原引用返回', () => {
    const result = assignStock(pool, '600581', '钢铁')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.pool).toBe(pool)
  })

  it('目标概念不存在 → not_found', () => {
    expect(assignStock(pool, '600581', '不存在')).toEqual({ ok: false, error: 'not_found' })
  })
})

describe('toConceptPoolView / poolConceptIndex', () => {
  it('服务端解析股票名，缺名称时回退为代码', () => {
    expect(toConceptPoolView(pool, (code) => (code === '600581' ? '八一钢铁' : undefined))).toEqual([
      {
        name: '钢铁',
        stocks: [
          { code: '600581', name: '八一钢铁' },
          { code: '000709', name: '000709' }
        ]
      },
      { name: '机器人', stocks: [{ code: '300024', name: '300024' }] }
    ])
  })

  it('代码 → 所属概念名索引', () => {
    const index = poolConceptIndex(toConceptPoolView(pool, () => undefined))
    expect(index.get('600581')).toBe('钢铁')
    expect(index.get('300024')).toBe('机器人')
    expect(index.has('601003')).toBe(false)
  })
})
