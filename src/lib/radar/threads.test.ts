import { describe, expect, it } from 'vitest'
import { summarizeThreadHeat, threadIndex, type ThreadDef } from './threads'

// ==================== 主题链热度纯函数测试 ====================

const defs: ThreadDef[] = [
  { name: '机器人链', tags: ['机器人概念', '减速器', '人形机器人'] },
  { name: '海南链', tags: ['海南自贸区', '自由贸易港'] }
]
const tags = new Map([
  ['A', ['机器人概念', '减速器', '融资融券']], // 双标签同链 → 只算 1 只；叶概念各 +1
  ['B', ['机器人概念']],
  ['C', ['海南自贸区']],
  ['D', ['海南自贸区', '机器人概念']], // 跨链：两链各 +1
  ['E', ['一带一路']] // 未归类
])
const entry = (code: string, close: number) => ({
  code,
  name: code,
  close,
  group: 0,
  size: 5,
  tag: null,
  volRatio: null
})
const days = [
  { date: 'D1', pool: [entry('A', 6), entry('B', 10), entry('C', 20), entry('D', 3), entry('E', 4)] },
  { date: 'D2', pool: [entry('E', 5)] }
]

describe('threadIndex', () => {
  it('标签 → 链：先定义的链优先，重复标签不覆盖', () => {
    const idx = threadIndex([...defs, { name: 'X', tags: ['机器人概念', '减速器', '新增'] }])
    expect(idx.get('机器人概念')).toBe('机器人链')
    expect(idx.get('新增')).toBe('X')
  })
})

describe('summarizeThreadHeat', () => {
  it('按日统计各链去重个股数 / 涨停数 / 均涨幅 / 叶概念前 3；跨链个股各计一次', () => {
    const view = summarizeThreadHeat(days, tags, defs)
    expect(view.names).toEqual(['机器人链', '海南链'])
    expect(view.days[0]).toEqual({
      date: 'D1',
      pool: 5,
      // E 无任何链标签 → 未归类 1/5 = 20%
      other: 20,
      items: [
        // A(6) B(10 涨停) D(3)：n 3、lim 1（B）、avg (6+10+3)/3；叶概念 机器人概念 3、减速器 1、人形机器人 0 不出现
        {
          name: '机器人链',
          n: 3,
          lim: 1,
          avg: 6.3,
          rank: 1,
          tops: [
            { tag: '机器人概念', n: 3 },
            { tag: '减速器', n: 1 }
          ]
        },
        // C(20 涨停) D(3)：n 2、lim 1、avg 11.5
        { name: '海南链', n: 2, lim: 1, avg: 11.5, rank: 2, tops: [{ tag: '海南自贸区', n: 2 }] }
      ]
    })
    // 最新日 E 未命中任一链 → other 100%（逐日字段与顶层同值）
    expect(view.days[1]!.items.map((i) => i.n)).toEqual([0, 0])
    expect(view.days[1]!.other).toBe(100)
    expect(view.other).toBe(100)
  })

  it('空池 / 空天数 → 零值与 0% 未归类', () => {
    const empty = summarizeThreadHeat([{ date: 'D1', pool: [] }], tags, defs)
    expect(empty.days[0]).toEqual({
      date: 'D1',
      pool: 0,
      other: 0,
      items: [
        { name: '机器人链', n: 0, lim: 0, avg: 0, rank: 2, tops: [] },
        { name: '海南链', n: 0, lim: 0, avg: 0, rank: 2, tops: [] }
      ]
    })
    expect(empty.other).toBe(0)
    expect(summarizeThreadHeat([], tags, defs)).toEqual({ names: ['机器人链', '海南链'], days: [], other: 0 })
  })

  it('同数叶概念按名称码点序；20cm 涨停按双创口径', () => {
    const v = summarizeThreadHeat(
      [{ date: 'D1', pool: [entry('300001', 20), entry('300002', 19.5)] }],
      new Map([
        ['300001', ['人形机器人', '机器人概念']],
        ['300002', ['人形机器人', '机器人概念']]
      ]),
      defs
    )
    expect(v.days[0]!.items[0]).toEqual({
      name: '机器人链',
      n: 2,
      lim: 1,
      avg: 19.8,
      rank: 1,
      tops: [
        { tag: '人形机器人', n: 2 },
        { tag: '机器人概念', n: 2 }
      ]
    })
  })
})
