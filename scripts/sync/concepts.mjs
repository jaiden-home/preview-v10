// sync:concepts —— 按 concept-data/concept-pool.json 重建 market.db 概念体系（concepts + stock_concepts，本地零请求）
//
// 用法：npm run task -- run sync:concepts [--category=默认大类] [--fresh]
//   概念池（/concepts 顶部概念池：扁平、一股独占一概念、按只数降序）→ concepts（name / category / sort）+ stock_concepts（一股一概念）。
//   大类：池无大类——同名概念沿用现大类（管理页拖拽分组不丢），新概念归 --category（默认「概念池」）；
//   顺序：同名概念保持现相对序，新概念按池序追加到所属大类末位；sort = 大类首现序 ×1000 + 组内序（同应用侧 concepts.ts）。
//   --fresh：清空重建——忽略现大类与现顺序，全部概念归 --category、按池序排列。
//   成分：池内代码不在 stocks 表 → 跳过并列出（外键）；stocks 中未入池的股票不写 stock_concepts（管理页「未分类」可见）。
//   级联：被移除的概念同步删除其 leader_events（口径同 /admin/concepts 删除概念）；成分变动后领涨事件需
//   `npm run task -- run sync:leaders --from=YYYY-MM-DD` 重算（事件表为空时自动全量回填）。
// 幂等：整表重建，单事务，重跑结果一致。
import fs from 'node:fs'
import path from 'node:path'
import { openDb, nowStr } from '../lib/db.mjs'

const POOL_PATH = path.resolve(import.meta.dirname, '../../concept-data/concept-pool.json')
const MAX_PER_CATEGORY = 1000 // 单大类概念数上限（×1000 步长边界，同应用侧 concepts.ts）

/** 读取并校验概念池：顶层数组、name 唯一、一股一概念 */
const readPool = (file) => {
  if (!fs.existsSync(file)) {
    console.error(`概念池不存在：${file}`)
    process.exit(1)
  }
  const pool = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Array.isArray(pool)) {
    throw new Error('concept-pool.json 顶层不是数组')
  }
  const names = new Set()
  const owner = new Map()
  for (const c of pool) {
    if (typeof c?.name !== 'string' || !Array.isArray(c.codes)) {
      throw new Error(`概念格式非法：${JSON.stringify(c)?.slice(0, 80)}`)
    }
    if (names.has(c.name)) throw new Error(`概念重名：${c.name}`)
    names.add(c.name)
    for (const code of c.codes) {
      if (owner.has(code)) {
        throw new Error(`${code} 同时属于「${owner.get(code)}」与「${c.name}」（概念池须一股一概念）`)
      }
      owner.set(code, c.name)
    }
  }
  return pool
}

export async function run(args = []) {
  const opt = Object.fromEntries(
    args.map((a) =>
      a.startsWith('--') ? [a.slice(2).split('=')[0], a.includes('=') ? a.split('=')[1] : true] : [a, true]
    )
  )
  const defaultCategory = typeof opt.category === 'string' && opt.category.trim() ? opt.category.trim() : '概念池'
  const fresh = opt.fresh === true

  const pool = readPool(POOL_PATH)
  const db = openDb()
  for (const t of ['stocks', 'concepts', 'stock_concepts', 'leader_events']) {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t)) {
      console.error(`${t} 表不存在：market.db 快照不完整（本项目不自建表，请自 market 项目重新复制）`)
      process.exit(1)
    }
  }

  const stockCodes = new Set(
    db
      .prepare('SELECT code FROM stocks')
      .all()
      .map((r) => r.code)
  )
  const existing = db.prepare('SELECT name, category, sort FROM concepts ORDER BY sort, name').all()
  const poolNames = new Set(pool.map((c) => c.name))

  // 同名概念保持现相对序（按 sort）；新概念按池序追加到所属大类末位；大类序 = 首现序（默认大类若为新则追加尾部）
  const kept = fresh ? [] : existing.filter((c) => poolNames.has(c.name))
  const keptNames = new Set(kept.map((c) => c.name))
  const added = pool.filter((c) => !keptNames.has(c.name)).map((c) => ({ name: c.name, category: defaultCategory }))
  const categoryOrder = []
  for (const c of kept) if (!categoryOrder.includes(c.category)) categoryOrder.push(c.category)
  if (added.length > 0 && !categoryOrder.includes(defaultCategory)) categoryOrder.push(defaultCategory)
  const membersOfCategory = new Map(categoryOrder.map((c) => [c, []]))
  for (const c of kept) membersOfCategory.get(c.category).push(c.name)
  for (const c of added) membersOfCategory.get(c.category).push(c.name)
  const categoryOf = new Map()
  const sortOf = new Map()
  categoryOrder.forEach((category, i) => {
    const list = membersOfCategory.get(category)
    if (list.length > MAX_PER_CATEGORY) {
      throw new Error(`大类「${category}」概念数 ${list.length} 超过步长上限 ${MAX_PER_CATEGORY}`)
    }
    list.forEach((name, j) => {
      categoryOf.set(name, category)
      sortOf.set(name, (i + 1) * MAX_PER_CATEGORY + j + 1)
    })
  })

  const removed = existing.filter((c) => !poolNames.has(c.name))
  console.log(
    `① 概念池：${pool.length} 概念 / ${pool.reduce((n, c) => n + c.codes.length, 0)} 代码（一股一概念）· ` +
      `现表 ${existing.length} 概念（沿用 ${kept.length} / 新建 ${added.length} / 移除 ${removed.length}）`
  )

  const ts = nowStr()
  let cascadeEvents = 0
  let members = 0
  const skipped = []
  db.exec('BEGIN IMMEDIATE')
  try {
    const delEvents = db.prepare('DELETE FROM leader_events WHERE concept_name = ?')
    for (const c of removed) cascadeEvents += Number(delEvents.run(c.name).changes)
    db.prepare('DELETE FROM stock_concepts').run()
    db.prepare('DELETE FROM concepts').run()
    const insConcept = db.prepare('INSERT INTO concepts (name, category, sort, updated_at) VALUES (?, ?, ?, ?)')
    for (const [name, category] of categoryOf) insConcept.run(name, category, sortOf.get(name), ts)
    const insMember = db.prepare('INSERT INTO stock_concepts (code, concept_name, updated_at) VALUES (?, ?, ?)')
    for (const c of pool) {
      for (const code of c.codes) {
        if (!stockCodes.has(code)) {
          skipped.push(`${code}（${c.name}）`)
          continue
        }
        insMember.run(code, c.name, ts)
        members++
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }

  // 摘要
  const cats = db.prepare('SELECT category, COUNT(*) n FROM concepts GROUP BY category ORDER BY MIN(sort)').all()
  const unassigned = db
    .prepare(
      `SELECT s.code, s.name FROM stocks s LEFT JOIN stock_concepts sc ON sc.code = s.code
       WHERE sc.code IS NULL AND s.enabled = 1 ORDER BY s.code`
    )
    .all()
  const eventCount = Number(db.prepare('SELECT COUNT(*) n FROM leader_events').get().n)
  console.log(
    `② 重建完成：concepts ${categoryOf.size} · 大类 ${cats.length}（${cats
      .map((c) => `${c.category} ${c.n}`)
      .join(' / ')}）· stock_concepts ${members} · 移除概念级联删除 leader_events ${cascadeEvents} 条`
  )
  console.log(
    `   跳过 ${skipped.length} 个不在 stocks 表的代码：${skipped.length ? skipped.join('、') : '无'} · 未分类启用股 ${unassigned.length} 只${
      unassigned.length && unassigned.length <= 10
        ? `：${unassigned.map((s) => `${s.name}(${s.code})`).join('、')}`
        : ''
    }`
  )
  if (eventCount === 0) {
    console.log('③ leader_events 为空：请执行 npm run task -- run sync:leaders（自动全量回填）')
  } else {
    const lo = db.prepare('SELECT MIN(trade_date) d FROM kline_daily').get().d
    console.log(
      `③ 成分已变动，领涨事件须按当前快照重算：npm run task -- run sync:leaders --from=${lo}（现存 ${eventCount} 条为旧口径）`
    )
  }
  db.close()
}
