#!/usr/bin/env node
// sync:kline-history —— 为指定板块 / 股票补全全历史日K 并启用（新放开板块用，如 2026-12-16 放开科创板）
//
// 用法：npm run task -- run sync:kline-history -- [--board=star] [--codes=688001,688002] [--dry]
//   --board=star  按 stocks.board 选股（默认 star）；--codes= 显式代码列表（优先于 --board）
//   --dry         只统计不写库
// 行为：
//   ① 选股：--codes 或 --board，且 name NOT LIKE '%ST%'（ST 固定不动）
//   ② 逐股拉新浪全历史不复权日K（同 kline-daily 漏跑补数口径，datalen=10000 一次到上市日）
//      → 只写库内尚无的日期行（幂等；不覆盖既有行）；串行 + 500ms 间隔 + 连续失败熔断 + 末尾重试
//   ③ 启用：补到日K的目标股 enabled=1（之后 kline-daily 收盘后的停牌停用 / 复牌启用联动按常规维护）
//   之后需跑：sync:timeshare（补最近 5 日分时）→ sync:leaders --from=1990-12-19（重算领涨事件）→ 刷新看板缓存
import { openDb, nowStr } from '../lib/db.mjs'
import { sleep } from '../lib/http.mjs'
import { fetchDayHistory } from '../lib/sina.mjs'

const FILL_GAP_MS = 500
const CIRCUIT_LIMIT = 10

const parseArgs = (args) => {
  const out = { board: 'star', codes: null, dry: false }
  for (const a of args) {
    if (a === '--dry') out.dry = true
    else if (a.startsWith('--board=')) out.board = a.slice(8)
    else if (a.startsWith('--codes='))
      out.codes = a
        .slice(8)
        .split(',')
        .map((c) => c.trim())
        .filter((c) => /^\d{6}$/.test(c))
  }
  return out
}

export async function run(args = []) {
  const opt = parseArgs(args)
  const db = openDb()
  for (const t of ['kline_daily', 'stocks']) {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t)) {
      console.error(`${t} 表不存在：market.db 快照不完整`)
      process.exit(1)
    }
  }
  const where = opt.codes ? `code IN (${opt.codes.map(() => '?').join(',')})` : 'board = ?'
  const params = opt.codes ?? [opt.board]
  const targets = db
    .prepare(`SELECT code, name, exchange, enabled FROM stocks WHERE ${where} AND name NOT LIKE '%ST%' ORDER BY code`)
    .all(...params)
  const skippedSt = db.prepare(`SELECT COUNT(*) n FROM stocks WHERE ${where} AND name LIKE '%ST%'`).get(...params).n
  const noHistory = db
    .prepare(
      `SELECT COUNT(*) n FROM stocks s WHERE ${where} AND name NOT LIKE '%ST%'
         AND NOT EXISTS (SELECT 1 FROM kline_daily k WHERE k.code = s.code)`
    )
    .get(...params).n
  console.log(
    `① 选股：${opt.codes ? `显式 ${opt.codes.length} 只` : `板块 ${opt.board}`} → 目标 ${targets.length} 只（无历史 ${noHistory} 只，已启用 ${targets.filter((t) => t.enabled === 1).length} 只；ST ${skippedSt} 只跳过）${opt.dry ? ' · 演练' : ''}`
  )
  if (targets.length === 0) {
    db.close()
    return
  }
  if (opt.dry) {
    db.close()
    return
  }

  const upsert = db.prepare(
    `INSERT INTO kline_daily (code, trade_date, open, high, low, close, volume, amount)
     VALUES (@code, @trade_date, @open, @high, @low, @close, @volume, NULL)
     ON CONFLICT(code, trade_date) DO NOTHING`
  )
  const existingDates = db.prepare('SELECT DISTINCT trade_date FROM kline_daily WHERE code = ?')
  let inserted = 0
  let done = 0
  let circuit = 0
  let failed = []
  const ts = () => nowStr().slice(0, 19)
  console.log(`② 全历史补数：逐股拉新浪日K，只写库内尚无的日期行…`)
  for (const { code, exchange } of targets) {
    if (circuit >= CIRCUIT_LIMIT) {
      console.warn(`\n   ⚠ 连续 ${CIRCUIT_LIMIT} 次失败，疑似限流，熔断停止（已写数据不动；重跑即续传）`)
      break
    }
    try {
      const rows = await fetchDayHistory(code, exchange)
      if (rows.length > 0) {
        const have = new Set(existingDates.all(code).map((r) => r.trade_date))
        const fresh = rows.filter((r) => !have.has(r.trade_date))
        db.exec('BEGIN')
        try {
          for (const r of fresh) upsert.run({ code, ...r })
          db.exec('COMMIT')
        } catch (e) {
          db.exec('ROLLBACK')
          throw e
        }
        inserted += fresh.length
      }
      circuit = 0
    } catch (e) {
      failed.push(code)
      circuit++
      console.warn(`\n   ${code} 失败（${e.message}）连续失败 ${circuit}/${CIRCUIT_LIMIT}`)
    }
    done++
    process.stdout.write(`   进度 ${done}/${targets.length}（失败 ${failed.length}，写入 ${inserted} 行）· ${ts()}\r`)
    await sleep(FILL_GAP_MS)
  }
  console.log(`\n   补数进度：完成 ${done} / ${targets.length}，失败 ${failed.length}，写入 ${inserted} 行`)
  if (failed.length > 0 && circuit < CIRCUIT_LIMIT) {
    console.log(`   失败重试：${failed.length} 只`)
    const retryFail = []
    for (const code of failed) {
      const { exchange } = db.prepare('SELECT exchange FROM stocks WHERE code=?').get(code)
      try {
        const rows = await fetchDayHistory(code, exchange)
        const have = new Set(existingDates.all(code).map((r) => r.trade_date))
        db.exec('BEGIN')
        for (const r of rows.filter((r) => !have.has(r.trade_date))) upsert.run({ code, ...r })
        db.exec('COMMIT')
      } catch {
        retryFail.push(code)
      }
      await sleep(FILL_GAP_MS)
    }
    failed = retryFail
  }

  // ③ 启用：有日K行的目标股（ST 已在选股时排除）
  const rEn = db
    .prepare(
      `UPDATE stocks SET enabled = 1, updated_at = ?
        WHERE ${where} AND name NOT LIKE '%ST%'
          AND EXISTS (SELECT 1 FROM kline_daily k WHERE k.code = stocks.code)`
    )
    .run(nowStr(), ...params)
  const total = db
    .prepare(`SELECT COUNT(*) n, SUM(enabled = 1) e FROM stocks WHERE ${where} AND name NOT LIKE '%ST%'`)
    .get(...params)
  console.log(
    `③ 启用：${rEn.changes} 只置为 enabled=1（板块非 ST 现 ${total.n} 只：启用 ${total.e} / 停用 ${total.n - total.e}）`
  )
  if (failed.length)
    console.log(
      `   ⚠ 仍失败 ${failed.length} 只：${failed.slice(0, 10).join('、')}${failed.length > 10 ? ' …' : ''}（重跑自动续传）`
    )
  console.log(
    '   后续：npm run task -- run sync:timeshare → npm run task -- run sync:leaders -- --from=1990-12-19 → 刷新看板缓存'
  )
  db.close()
}
