import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import { buildTagRows, parseTagIndex, rebuildTagTables } from './tags.mjs'

// ==================== sync:tags 标签多对多表测试（:memory: 夹具） ====================
// 覆盖：JSON 解析校验（非法即抛，不半写）/ 行集构建（跨股去重、pos 原序、未知代码跳过且不产生孤儿标签）/
// 整表重建（幂等、JSON 收缩后不残留、FK 级联删股删标签、反查口径、category 预留 NULL）。

type Fixture = Record<string, { 名称: string; 概念: string[] }>

const FIXTURE: Fixture = {
  '000001': { 名称: '平安银行', 概念: ['跨境支付', '区块链', '深圳特区'] },
  '000002': { 名称: '万科A', 概念: ['房地产开发', '深圳特区'] },
  '300001': { 名称: '特锐德', 概念: ['充电桩', '区块链'] },
  // 不在 stocks 表：整条跳过，其独有标签不得进入维表
  '999999': { 名称: '不在表', 概念: ['独有标签', '区块链'] }
}
const raw = (data: unknown): string => JSON.stringify(data)

const buildDb = (): DatabaseSync => {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(`CREATE TABLE stocks (
    code TEXT PRIMARY KEY, name TEXT NOT NULL, exchange TEXT NOT NULL, board TEXT NOT NULL,
    industry TEXT, enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)`)
  const ins = db.prepare(
    'INSERT INTO stocks (code, name, exchange, board, industry, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  ins.run('000001', '平安银行', 'SZ', 'main', '金融业', 1, '2026-01-01 00:00:00')
  ins.run('000002', '万科A', 'SZ', 'main', '房地产', 1, '2026-01-01 00:00:00')
  ins.run('300001', '特锐德', 'SZ', 'gem', '制造业', 1, '2026-01-01 00:00:00')
  return db
}

const tagsOf = (db: DatabaseSync, code: string): string[] =>
  (
    db.prepare('SELECT tag_name FROM stock_tags WHERE code = ? ORDER BY pos').all(code) as Array<{ tag_name: string }>
  ).map((r) => r.tag_name)

const codesOf = (db: DatabaseSync, tag: string): string[] =>
  (db.prepare('SELECT code FROM stock_tags WHERE tag_name = ? ORDER BY code').all(tag) as Array<{ code: string }>).map(
    (r) => r.code
  )

const count = (db: DatabaseSync, sql: string): number => Number((db.prepare(sql).get() as { n: number }).n)

describe('parseTagIndex', () => {
  it('合法 JSON → 条目保持标签原序与逐字写法', () => {
    const stocks = parseTagIndex(raw(FIXTURE))
    expect(stocks.map((s) => s.code).sort()).toEqual(['000001', '000002', '300001', '999999'])
    expect(stocks.find((s) => s.code === '000001')).toEqual({
      code: '000001',
      name: '平安银行',
      tags: ['跨境支付', '区块链', '深圳特区']
    })
  })

  it('大小写 / 后缀变体不合并（逐字镜像，清洗只在 JSON 层做）', () => {
    const stocks = parseTagIndex(raw({ '000001': { 名称: 'x', 概念: ['储能', '储能概念', 'SaaS', 'SAAS'] } }))
    expect(stocks[0].tags).toEqual(['储能', '储能概念', 'SaaS', 'SAAS'])
  })

  it('顶层不是对象 → 抛错', () => {
    expect(() => parseTagIndex(raw([]))).toThrow('顶层不是对象')
    expect(() => parseTagIndex(raw(null))).toThrow('顶层不是对象')
    expect(() => parseTagIndex('not json')).toThrow()
  })

  it('条目缺 概念 / 名称 类型错 → 抛错并含代码', () => {
    expect(() => parseTagIndex(raw({ '000001': { 名称: 'x' } }))).toThrow('000001')
    expect(() => parseTagIndex(raw({ '000001': { 名称: 1, 概念: [] } }))).toThrow('000001')
    expect(() => parseTagIndex(raw({ '000001': null }))).toThrow('000001')
  })

  it('股内重复标签 / 空标签 → 抛错', () => {
    expect(() => parseTagIndex(raw({ '000001': { 名称: 'x', 概念: ['a', 'a'] } }))).toThrow('标签重复：a')
    expect(() => parseTagIndex(raw({ '000001': { 名称: 'x', 概念: ['a', '  '] } }))).toThrow('第 2 个标签为空')
    expect(() => parseTagIndex(raw({ '000001': { 名称: 'x', 概念: ['a', 5] } }))).toThrow('第 2 个标签为空')
  })

  it('代码非 6 位数字 → 抛错', () => {
    expect(() => parseTagIndex(raw({ '1': { 名称: 'x', 概念: ['a'] } }))).toThrow('代码非法')
    expect(() => parseTagIndex(raw({ sh600519: { 名称: 'x', 概念: ['a'] } }))).toThrow('代码非法')
  })
})

describe('buildTagRows', () => {
  it('跨股去重标签，pos 为股内原序', () => {
    const rows = buildTagRows(parseTagIndex(raw(FIXTURE)), null)
    // 标签维表无序（集合语义）；JSON.parse 对整数样键重排，首现序不作断言
    expect([...rows.tags].sort()).toEqual(['充电桩', '区块链', '房地产开发', '深圳特区', '跨境支付', '独有标签'].sort())
    expect(rows.stockTags.filter((r) => r.code === '000001')).toEqual([
      { code: '000001', tag: '跨境支付', pos: 0 },
      { code: '000001', tag: '区块链', pos: 1 },
      { code: '000001', tag: '深圳特区', pos: 2 }
    ])
    expect(rows.skipped).toEqual([])
  })

  it('不在 stocks 的代码跳过，其独有标签不进维表（无孤儿标签）', () => {
    const rows = buildTagRows(parseTagIndex(raw(FIXTURE)), new Set(['000001', '000002', '300001']))
    expect(rows.skipped).toEqual(['999999'])
    expect(rows.tags).not.toContain('独有标签')
    expect(rows.stockTags.every((r) => r.code !== '999999')).toBe(true)
  })
})

describe('rebuildTagTables', () => {
  let db: DatabaseSync
  beforeEach(() => {
    db = buildDb()
  })

  it('整表重建：行数与行集一致，股内按 pos 还原原序，标签反查按代码', () => {
    const r = rebuildTagTables(db, parseTagIndex(raw(FIXTURE)))
    expect(r).toEqual({ tags: 5, stockTags: 7, stocks: 3, skipped: ['999999'] })
    expect(count(db, 'SELECT COUNT(*) n FROM tags')).toBe(5)
    expect(count(db, 'SELECT COUNT(*) n FROM stock_tags')).toBe(7)
    expect(tagsOf(db, '000001')).toEqual(['跨境支付', '区块链', '深圳特区'])
    expect(codesOf(db, '区块链')).toEqual(['000001', '300001'])
    expect(codesOf(db, '深圳特区')).toEqual(['000001', '000002'])
    // 维表只含 JSON 中出现的名称，逐字不改
    expect((db.prepare('SELECT name FROM tags').all() as Array<{ name: string }>).map((t) => t.name).sort()).toEqual(
      ['房地产开发', '充电桩', '区块链', '深圳特区', '跨境支付'].sort()
    )
  })

  it('category 预留为 NULL，updated_at 已填', () => {
    rebuildTagTables(db, parseTagIndex(raw(FIXTURE)))
    const tag = db.prepare("SELECT category, updated_at FROM tags WHERE name = '区块链'").get() as {
      category: null
      updated_at: string
    }
    expect(tag.category).toBeNull()
    expect(tag.updated_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  })

  it('幂等：重复重建结果一致；JSON 收缩后旧标签 / 旧成分不残留', () => {
    rebuildTagTables(db, parseTagIndex(raw(FIXTURE)))
    const again = rebuildTagTables(db, parseTagIndex(raw(FIXTURE)))
    expect(again.tags).toBe(5)
    expect(count(db, 'SELECT COUNT(*) n FROM stock_tags')).toBe(7)

    const shrunk: Fixture = { '000001': { 名称: '平安银行', 概念: ['区块链'] } }
    const r = rebuildTagTables(db, parseTagIndex(raw(shrunk)))
    expect(r).toEqual({ tags: 1, stockTags: 1, stocks: 1, skipped: [] })
    expect(count(db, 'SELECT COUNT(*) n FROM tags')).toBe(1)
    expect(count(db, 'SELECT COUNT(*) n FROM stock_tags')).toBe(1)
    expect(tagsOf(db, '000002')).toEqual([])
  })

  it('外键：删股级联删成分，删标签级联删成分，非法 code 插入被拒', () => {
    rebuildTagTables(db, parseTagIndex(raw(FIXTURE)))
    db.prepare("DELETE FROM stocks WHERE code = '000001'").run()
    expect(count(db, "SELECT COUNT(*) n FROM stock_tags WHERE code = '000001'")).toBe(0)
    // 其他股的成分不受影响；维表标签保留（仍有成分）
    expect(codesOf(db, '区块链')).toEqual(['300001'])

    db.prepare("DELETE FROM tags WHERE name = '充电桩'").run()
    expect(tagsOf(db, '300001')).toEqual(['区块链'])

    expect(() =>
      db.prepare("INSERT INTO stock_tags (code, tag_name, pos, updated_at) VALUES ('888888', '区块链', 0, 'x')").run()
    ).toThrow()
    expect(() =>
      db.prepare("INSERT INTO stock_tags (code, tag_name, pos, updated_at) VALUES ('000002', '不存在', 0, 'x')").run()
    ).toThrow()
  })

  it('股内同一标签唯一（PK code+tag_name）', () => {
    rebuildTagTables(db, parseTagIndex(raw(FIXTURE)))
    expect(() =>
      db.prepare("INSERT INTO stock_tags (code, tag_name, pos, updated_at) VALUES ('000002', '区块链', 9, 'x')").run()
    ).not.toThrow()
    expect(() =>
      db.prepare("INSERT INTO stock_tags (code, tag_name, pos, updated_at) VALUES ('000002', '区块链', 9, 'x')").run()
    ).toThrow()
  })
})
