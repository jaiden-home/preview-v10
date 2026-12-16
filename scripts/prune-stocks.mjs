// prune:stocks —— 从 market.db 删除退市股票（stocks 行 + 外键级联 kline_daily / stock_concepts / leader_events / timeshare_daily）
//
// 用法：npm run task -- run prune:stocks --codes=301139,601059 [--write]
//   退市无法从库内数据稳定自证（吸收合并终止上市的股票名称不含「退」且可能无 K 线，B 股/停牌股同样无 K 线），
//   因此只接受显式代码列表；默认演练（只打印目标与级联规模），加 --write 才在单事务内删除（外键级联生效）。
//   不在 stocks 表的代码 → 跳过并提示；仍为启用状态的股票 → 拒绝（先确认退市/停牌再删）。
//   本任务不碰概念池 concept-data（池内成分与卡片需另行处理）。
import { openDb } from './lib/db.mjs'

export async function run(args = []) {
  const opt = Object.fromEntries(
    args.map((a) =>
      a.startsWith('--') ? [a.slice(2).split('=')[0], a.includes('=') ? a.split('=')[1] : true] : [a, true]
    )
  )
  const codes =
    typeof opt.codes === 'string'
      ? [
          ...new Set(
            opt.codes
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          )
        ]
      : []
  if (codes.length === 0) {
    console.error('用法：npm run task -- run prune:stocks --codes=代码1,代码2 [--write]')
    process.exit(1)
  }

  const db = openDb()
  const placeholders = codes.map(() => '?').join(',')
  const inClause = (column) => `${column} IN (${placeholders})`
  const rows = db.prepare(`SELECT code, name, enabled FROM stocks WHERE ${inClause('code')}`).all(...codes)
  const missing = codes.filter((c) => !rows.some((r) => r.code === c))
  const enabled = rows.filter((r) => r.enabled === 1)
  if (enabled.length > 0) {
    console.error(
      `拒绝：以下股票仍为启用状态（先确认退市/停牌）：${enabled.map((r) => `${r.name}(${r.code})`).join('、')}`
    )
    process.exit(1)
  }
  const countOf = (table) =>
    Number(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${inClause('code')}`).get(...codes).n)
  // timeshare_daily 由 sync:timeshare 自建，未跑过该任务的库尚无此表
  const hasTimeShare = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='timeshare_daily'").get()

  console.log(
    `① 目标 ${rows.length} 只：${rows.map((r) => `${r.name}(${r.code})`).join('、') || '无'}${
      missing.length ? ` · 不在表内跳过：${missing.join('、')}` : ''
    }`
  )
  console.log(
    `② 级联规模：kline_daily ${countOf('kline_daily')} 行 · stock_concepts ${countOf('stock_concepts')} 行 · leader_events ${countOf('leader_events')} 行` +
      (hasTimeShare ? ` · timeshare_daily ${countOf('timeshare_daily')} 行` : '')
  )
  if (opt.write !== true) {
    console.log('③ 演练模式：未写入；确认无误后加 --write 执行')
    db.close()
    return
  }

  db.exec('BEGIN IMMEDIATE')
  try {
    const deleted = db.prepare(`DELETE FROM stocks WHERE ${inClause('code')}`).run(...codes)
    db.exec('COMMIT')
    console.log(`③ 已删除 stocks ${Number(deleted.changes)} 行（外键级联已生效）`)
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
  const left = db.prepare(`SELECT COUNT(*) n FROM stocks WHERE ${inClause('code')}`).get(...codes).n
  const totals = db
    .prepare('SELECT SUM(enabled = 1) enabled, SUM(enabled = 0) disabled, COUNT(*) total FROM stocks')
    .get()
  console.log(
    `④ 复核：目标代码残留 ${left} 行 · kline_daily 残留 ${countOf('kline_daily')} 行 · 现存 stocks ${totals.total}（启用 ${totals.enabled} / 停用 ${totals.disabled}）`
  )
  db.close()
}
