// sync:tags —— 按 concept-data/concept-index.json 整表重建 标签多对多表（tags + stock_tags，本地零请求）
//
// 用法：npm run task -- run sync:tags [--status]
//   --status：只读报告（库内行数 / 上次同步 / JSON sha256 与库内是否一致）
//
// 数据源：concept-data/concept-index.json（git 跟踪，随上游手动刷新；顶层 = { 代码: { 名称, 概念: string[] } }），
//   一股多标签、一标签多股。入库口径 = 逐字镜像：不改写、不合并任何标签名（大小写/后缀变体的清洗只在 JSON 层做，
//   表永远可由 JSON 整表重建）；标签名 = 身份即主键（同 concepts 约定）。
// 表结构（本项目自建；整表重建 = 事务内 DROP + CREATE，结构以本文件 DDL 为准、无需迁移）：
//   tags       标签维表：name PK · category 标签类型（行业/地域/风格/指数成分/机构/事件/主题；预留，暂 NULL）
//   stock_tags 成分表：PK (code, tag_name) · pos = 在该股「概念」数组中的原序（0 起，主概念在前）
//              · FK stocks(code) / tags(name) ON DELETE CASCADE（prune:stocks 删股自动级联）
//   索引 (tag_name, code)：标签 → 个股 反查的覆盖索引（不回表）。
// 与 concepts / stock_concepts（概念池，一股一概念）是两套独立体系、互不引用；同名标签各自独立成行。
// 行为：校验 JSON（顶层对象 / 代码 6 位 / 名称字符串 / 概念为非空字符串数组 / 股内无重复）→ 不在 stocks 表的代码跳过并列出
//   （外键）→ 单事务整表重建（幂等）→ source_sha256 落 scripts/task_runs.json，--status 据此提示 JSON 是否已更新。
//   不挂 maintain 循环（文件手动刷新，改完手动跑）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { openDb, nowStr, loadTaskState, saveTaskState } from '../lib/db.mjs'

const TASK_ID = 'sync:tags'
const INDEX_PATH = path.resolve(import.meta.dirname, '../../concept-data/concept-index.json')

export const TAGS_DDL = `CREATE TABLE tags (
  name       TEXT PRIMARY KEY,              -- 标签名（身份即主键，同 concepts；逐字镜像 concept-index.json）
  category   TEXT,                          -- 标签类型：行业/地域/风格/指数成分/机构/事件/主题（预留，暂 NULL）
  updated_at TEXT NOT NULL                  -- 行最后更新时间
);
CREATE TABLE stock_tags (
  code       TEXT NOT NULL REFERENCES stocks(code) ON DELETE CASCADE,
  tag_name   TEXT NOT NULL REFERENCES tags(name)   ON DELETE CASCADE,
  pos        INTEGER NOT NULL,              -- 在该股「概念」数组中的原序（0 起，主概念在前）
  updated_at TEXT NOT NULL,                 -- 行最后更新时间
  PRIMARY KEY (code, tag_name)
);
CREATE INDEX idx_stock_tags_tag ON stock_tags(tag_name, code);`

const DROP_DDL = 'DROP TABLE IF EXISTS stock_tags; DROP TABLE IF EXISTS tags;'

/**
 * concept-index.json 单只股票条目（解析后）。
 * @typedef {object} TagIndexStock
 * @property {string} code   6 位代码
 * @property {string} name   证券简称
 * @property {string[]} tags 概念标签（文件原序，逐字）
 */

/**
 * 整表重建所需的行集。
 * @typedef {object} TagRows
 * @property {string[]} tags            去重后的标签名（首现序）
 * @property {{ code: string, tag: string, pos: number }[]} stockTags 成分行（文件原序）
 * @property {string[]} skipped         不在 stocks 表被跳过的代码
 */

/** 校验并解析 concept-index.json 文本 → 条目列表；任一条目非法即抛错（信息含代码，整表重建不会半写）。 */
export function parseTagIndex(raw) {
  const data = JSON.parse(raw)
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('concept-index.json 顶层不是对象')
  }
  /** @type {TagIndexStock[]} */
  const stocks = []
  for (const [code, entry] of Object.entries(data)) {
    if (!/^\d{6}$/.test(code)) throw new Error(`代码非法（须 6 位数字）：${code}`)
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof entry['名称'] !== 'string' ||
      !Array.isArray(entry['概念'])
    ) {
      throw new Error(`${code} 条目非法：须含 名称(string) 与 概念(array)`)
    }
    const seen = new Set()
    entry['概念'].forEach((tag, i) => {
      if (typeof tag !== 'string' || tag.trim() === '') throw new Error(`${code} 第 ${i + 1} 个标签为空`)
      if (seen.has(tag)) throw new Error(`${code} 标签重复：${tag}`)
      seen.add(tag)
    })
    stocks.push({ code, name: entry['名称'], tags: entry['概念'] })
  }
  return stocks
}

/**
 * 条目列表 → 两表行集；knownCodes 非空时跳过不在 stocks 表的代码（其标签也不入维表，避免产生无成分的孤儿标签）。
 * @param {TagIndexStock[]} stocks
 * @param {Set<string> | null} knownCodes
 * @returns {TagRows}
 */
export function buildTagRows(stocks, knownCodes) {
  const tagSet = new Set()
  /** @type {TagRows['stockTags']} */
  const stockTags = []
  /** @type {string[]} */
  const skipped = []
  for (const { code, tags } of stocks) {
    if (knownCodes && !knownCodes.has(code)) {
      skipped.push(code)
      continue
    }
    tags.forEach((tag, pos) => {
      tagSet.add(tag)
      stockTags.push({ code, tag, pos })
    })
  }
  return { tags: [...tagSet], stockTags, skipped }
}

const hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)

/**
 * 单事务整表重建 tags + stock_tags（调用前 db 须已 PRAGMA foreign_keys = ON）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {TagIndexStock[]} stocks
 * @returns {{ tags: number, stockTags: number, stocks: number, skipped: string[] }}
 */
export function rebuildTagTables(db, stocks) {
  const known = new Set(
    db
      .prepare('SELECT code FROM stocks')
      .all()
      .map((r) => r.code)
  )
  const rows = buildTagRows(stocks, known)
  const ts = nowStr()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec(DROP_DDL)
    db.exec(TAGS_DDL)
    const insTag = db.prepare('INSERT INTO tags (name, category, updated_at) VALUES (?, NULL, ?)')
    for (const name of rows.tags) insTag.run(name, ts)
    const insMember = db.prepare('INSERT INTO stock_tags (code, tag_name, pos, updated_at) VALUES (?, ?, ?, ?)')
    for (const r of rows.stockTags) insMember.run(r.code, r.tag, r.pos, ts)
    db.exec('COMMIT')
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  return {
    tags: rows.tags.length,
    stockTags: rows.stockTags.length,
    stocks: stocks.length - rows.skipped.length,
    skipped: rows.skipped
  }
}

export async function run(args = []) {
  const statusOnly = args.includes('--status')
  const raw = fs.readFileSync(INDEX_PATH, 'utf8')
  const sha = crypto.createHash('sha256').update(raw).digest('hex')
  const db = openDb()
  if (!hasTable(db, 'stocks')) {
    console.error('stocks 表不存在：market.db 快照不完整（请自 market 项目重新复制）')
    process.exit(1)
  }
  const state = loadTaskState()
  const st = state[TASK_ID] ?? {}

  // ── --status：只读报告，不写 ──
  if (statusOnly) {
    console.log(
      `concept-index.json：sha256 ${sha.slice(0, 12)}… · 库内 ${st.source_sha256 ? st.source_sha256.slice(0, 12) + '…' : '未同步'}`
    )
    console.log(
      st.source_sha256 === sha
        ? '   ✓ 与库内一致'
        : st.source_sha256
          ? '   ⚠ JSON 已更新，库内标签表过期——重跑 npm run task -- run sync:tags'
          : '   ◐ 尚未同步——跑 npm run task -- run sync:tags'
    )
    if (hasTable(db, 'tags') && hasTable(db, 'stock_tags')) {
      const t = db.prepare('SELECT COUNT(*) n FROM tags').get()
      const s = db.prepare('SELECT COUNT(*) n, COUNT(DISTINCT code) stocks FROM stock_tags').get()
      console.log(
        `   tags ${t.n} · stock_tags ${s.n} 行（覆盖 ${s.stocks} 只，均 ${(s.n / Math.max(1, s.stocks)).toFixed(1)} 个/只）`
      )
      for (const r of db
        .prepare('SELECT tag_name, COUNT(*) n FROM stock_tags GROUP BY tag_name ORDER BY n DESC, tag_name LIMIT 5')
        .all()) {
        console.log(`   ${r.tag_name}  ${r.n} 只`)
      }
    } else {
      console.log('   库内尚无 tags / stock_tags 表')
    }
    console.log(`上次同步：${st.last_run_at ?? '-'}（${st.last_status ?? '-'}）`)
    db.close()
    return
  }

  // ── ① 解析校验（非法即中止，库不动） ──
  const stocks = parseTagIndex(raw)
  const preview = buildTagRows(stocks, null)
  console.log(
    `① concept-index.json：${stocks.length} 只 · ${preview.tags.length} 标签 · ${preview.stockTags.length} 对（均 ${(
      preview.stockTags.length / Math.max(1, stocks.length)
    ).toFixed(1)} 个/只）`
  )

  // ── ② 整表重建 ──
  const r = rebuildTagTables(db, stocks)
  state[TASK_ID] = {
    ...(state[TASK_ID] ?? {}),
    last_run_at: nowStr(),
    last_status: 'ok',
    source_sha256: sha,
    tags: r.tags,
    stock_tags: r.stockTags
  }
  saveTaskState(state)
  console.log(`② 重建完成：tags ${r.tags} · stock_tags ${r.stockTags} 行 · 覆盖 ${r.stocks} 只`)
  console.log(
    `   跳过 ${r.skipped.length} 个不在 stocks 表的代码：${r.skipped.length ? r.skipped.slice(0, 20).join('、') + (r.skipped.length > 20 ? ' …' : '') : '无'}`
  )
  db.close()
}
