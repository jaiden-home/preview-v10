// sync:timeshare —— 分时图落库任务（timeshare_daily，L4 日级，任意时刻可跑，幂等；本项目唯一自建表）
//
// 用法：npm run task -- run sync:timeshare [--status] [--conc=N] [--gap=ms] [--limit=N]
//   --status：只读查看落库完整性（不请求行情、不写库）
//   --conc / --gap：并发数 / 每请求间隔毫秒（默认 3 / 100）；--limit=N：只跑前 N 只（调试用，不落状态）
//
// 数据源：腾讯 ifzq day/query（与 BFF provider/tencent/timeshare.ts 同一接口），一次返回最近 5 个交易日
//   的逐分钟分时点；date 参数无效（实测被忽略）→ 只做"从现在起"的增量保存，不回补更早历史。
// 行为：
//   ① 市场状态：sh000001 实时行情时间戳 → 今日是否交易日 / 是否已收盘（≥15:00）；sh000001 分时 payload
//      最大日期 = 最近交易日（与 kline-daily 的腾讯交易日历同源）
//   ② 快速通道：final_through ≥ 最近交易日且该日已收盘 → 终值已落库，秒回
//   ③ 全量拉取：writable 股（enabled=1 或 非 ST 的停用股，同 kline-daily 当日快照口径；科创板 2026-12-16 起已放开）逐股
//      day/query，最近 5 日逐日 upsert：已是终值的行不覆盖（WHERE final = 0），盘中快照行收盘后重跑覆盖；
//      无数据（退市 / B 股代码缺前缀等）跳过不计失败；主趟快速失败 + 连续失败熔断 + 末尾串行重试一轮
//   ④ 完整性：0 失败时 final_through = 最近交易日（盘中则为其前一交易日）；有失败保持原值，重跑续传
// 存储：bars = 腾讯原始分时点字符串数组 JSON（"HHMM 价格 累计量 累计额"），读取时用 parseTimeShareDay
//   同口径解析（科创板 sharesPerLot=200）；prev_close 取 payload prec；当日 OHLC 不重复存，取 kline_daily 同日行。
//   体量：约 4420 只 × ~8.5KB/日 ≈ 35MB/日。
import { openDb, nowStr, loadTaskState, saveTaskState } from '../lib/db.mjs'
import { sleep } from '../lib/http.mjs'
import { fetchMarketPhase, fetchTimeShareDays } from '../lib/tencent.mjs'

const TASK_ID = 'sync:timeshare'
const CIRCUIT_LIMIT = 20 // 连续失败熔断阈值
const NO_RETRY = { retries: 0, backoffs: [] } // 主趟快速失败（风控时及时熔断），末尾统一带退避重试

// 表结构 + 按日索引（雷达按 trade_date 取全市场当日行，表超 20 万行后缺此索引会全表扫）。
const DDL = `CREATE TABLE IF NOT EXISTS timeshare_daily (
  code       TEXT NOT NULL REFERENCES stocks(code) ON DELETE CASCADE,
  trade_date TEXT NOT NULL,              -- 交易日 YYYY-MM-DD
  prev_close REAL,                       -- 昨收（除权参考价：day/query 取 payload prec；2026-10-19~12-09 一次性回填段按日线复权差额推得）
  points     INTEGER NOT NULL,           -- 原始分时点数（day/query 个股全日 267 含 15:01~15:30 盘后点 / 指数 242；回填段 241）
  final      INTEGER NOT NULL DEFAULT 0, -- 1 = 收盘终值 / 0 = 盘中快照（收盘后重跑覆盖）
  bars       TEXT NOT NULL,              -- 分时点 JSON：["HHMM 价格 累计量 累计额", …]（量：科创板=股，其余=手）
  updated_at TEXT NOT NULL,
  PRIMARY KEY (code, trade_date)
);
CREATE INDEX IF NOT EXISTS idx_timeshare_daily_date ON timeshare_daily(trade_date);`

const today = () => nowStr().slice(0, 10)
const toIsoDate = (d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`
const numArg = (args, key, fallback) => {
  const raw = args.find((a) => a.startsWith(`${key}=`))?.slice(key.length + 1)
  const n = Number(raw)
  return raw != null && Number.isFinite(n) ? n : fallback
}

export async function run(args = []) {
  const statusOnly = args.includes('--status')
  const conc = Math.max(1, numArg(args, '--conc', 3))
  const gap = Math.max(0, numArg(args, '--gap', 100))
  const limit = Math.max(0, numArg(args, '--limit', 0))
  const db = openDb()
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='stocks'").get()) {
    console.error('stocks 表不存在：market.db 快照不完整（请自 market 项目重新复制）')
    process.exit(1)
  }
  db.exec(DDL)
  const upsert = db.prepare(
    `INSERT INTO timeshare_daily (code, trade_date, prev_close, points, final, bars, updated_at)
     VALUES (@code, @trade_date, @prev_close, @points, @final, @bars, @updated_at)
     ON CONFLICT(code, trade_date) DO UPDATE SET
       prev_close=excluded.prev_close, points=excluded.points, final=excluded.final,
       bars=excluded.bars, updated_at=excluded.updated_at
     WHERE timeshare_daily.final = 0`
  )
  const state = loadTaskState()
  const t = today()
  const prevThrough = state[TASK_ID]?.final_through ?? null

  // ── --status：只读报告，不写不请求 ──
  if (statusOnly) {
    const st = state[TASK_ID] ?? {}
    const total = db.prepare('SELECT COUNT(*) n, MIN(trade_date) lo, MAX(trade_date) hi FROM timeshare_daily').get()
    console.log(`timeshare_daily 数据完整至：${st.final_through ?? '未知（尚未同步）'}`)
    console.log(`库内共 ${total.n} 行 · 范围 ${total.lo ?? '-'} ~ ${total.hi ?? '-'}`)
    for (const r of db
      .prepare(
        'SELECT trade_date d, COUNT(*) n, SUM(final) f FROM timeshare_daily GROUP BY trade_date ORDER BY d DESC LIMIT 5'
      )
      .all()) {
      console.log(`   ${r.d}  ${r.n} 行（终值 ${r.f ?? 0}）`)
    }
    console.log(`上次同步：${st.last_run_at ?? '-'}（${st.phase ?? '-'} / ${st.last_status ?? '-'}）`)
    db.close()
    return
  }

  // ── ① 市场状态 + 最近交易日 ──
  console.log('① 市场状态：检查 sh000001 实时行情时间戳…')
  const phase = await fetchMarketPhase(t)
  const phaseText = phase.closed ? '交易日·已收盘' : phase.tradingDay ? '交易日·盘中' : '非交易日/未开盘'
  console.log(`   ${phaseText}`)
  const probe = await fetchTimeShareDays('sh000001')
  if (probe.length === 0) throw new Error('sh000001 分时 payload 为空，上游异常')
  const latestDate = toIsoDate(probe[0].date)
  const latestClosed = latestDate < t || phase.closed
  const days = probe.map((d) => toIsoDate(d.date))

  // ── ② 快速通道：最近交易日终值已落库（收盘后重跑安全，秒回） ──
  if (prevThrough && prevThrough >= latestDate && latestClosed) {
    console.log(`② 分时终值已落库（完整至 ${latestDate}），无需更新`)
    db.close()
    return
  }

  // ── ③ 全量拉取（最近 5 日逐日 upsert，幂等） ──
  const writable = db
    .prepare(
      `SELECT code, exchange FROM stocks WHERE enabled = 1
         OR (enabled = 0 AND name NOT LIKE '%ST%')
       ORDER BY code`
    )
    .all()
  const todo = limit > 0 ? writable.slice(0, limit) : writable
  console.log(
    `② 分时落库：${todo.length} 只 × 最近 ${days.length} 个交易日（${days.at(-1)} ~ ${latestDate}，` +
      `${latestClosed ? '终值' : '盘中实时'}），并发 ${conc}…`
  )
  let done = 0
  let written = 0
  let skipped = 0
  let empty = 0
  let failed = []
  let circuit = 0
  let aborted = false
  let cursor = 0
  const ts = () => nowStr().slice(0, 19)
  const writeDays = (code, list) => {
    const updatedAt = nowStr()
    db.exec('BEGIN')
    try {
      for (const d of list) {
        const tradeDate = toIsoDate(d.date)
        const r = upsert.run({
          code,
          trade_date: tradeDate,
          prev_close: d.prec,
          points: d.points.length,
          final: tradeDate < t || phase.closed ? 1 : 0,
          bars: JSON.stringify(d.points),
          updated_at: updatedAt
        })
        if (r.changes > 0) written++
        else skipped++
      }
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  const worker = async () => {
    while (!aborted) {
      const i = cursor++
      if (i >= todo.length) return
      const { code, exchange } = todo[i]
      try {
        const list = await fetchTimeShareDays(`${exchange.toLowerCase()}${code}`, NO_RETRY)
        if (list.length === 0) empty++
        else writeDays(code, list)
        circuit = 0
      } catch (e) {
        failed.push(code)
        circuit++
        if (circuit >= CIRCUIT_LIMIT) {
          aborted = true
          console.warn(`\n   ⚠ 连续 ${CIRCUIT_LIMIT} 次失败，疑似限流，熔断停止（已写数据不动；任意时刻重跑即续传）`)
        } else {
          console.warn(`\n   ${code} 失败（${e.message}）连续失败 ${circuit}/${CIRCUIT_LIMIT}`)
        }
      }
      done++
      process.stdout.write(`   分时进度 ${done}/${todo.length}（失败 ${failed.length}）· ${ts()}\r`)
      if (gap > 0) await sleep(gap)
    }
  }
  await Promise.all(Array.from({ length: Math.min(conc, todo.length) }, worker))
  console.log(`   分时进度：完成 ${done} / ${todo.length}，失败 ${failed.length}，无数据 ${empty} 只`)

  // 失败隔离：末尾串行重试一轮（带退避重试）
  if (failed.length > 0 && !aborted) {
    console.log(`③ 失败重试：${failed.length} 只`)
    const retryFail = []
    for (const code of failed) {
      const { exchange } = db.prepare('SELECT exchange FROM stocks WHERE code=?').get(code)
      try {
        const list = await fetchTimeShareDays(`${exchange.toLowerCase()}${code}`)
        if (list.length === 0) empty++
        else writeDays(code, list)
      } catch {
        retryFail.push(code)
      }
      await sleep(300)
    }
    failed = retryFail
  }

  // ── ④ 完整性落状态（--limit 调试跑不落状态） ──
  // 0 失败才推进 final_through：收盘后 = 最近交易日；盘中 = 其前一交易日（今日行仍为盘中快照）
  const finalThrough = latestClosed ? latestDate : (days[1] ?? prevThrough)
  if (limit === 0) {
    state[TASK_ID] = {
      ...(state[TASK_ID] ?? {}),
      last_run_at: nowStr(),
      last_status: failed.length > 0 ? 'partial' : 'ok',
      final_through: failed.length > 0 ? prevThrough : finalThrough,
      phase: phase.closed ? 'closed' : phase.tradingDay ? 'intraday' : 'non-trading',
      days: days.length,
      rows_written: written,
      failed: failed.length
    }
    saveTaskState(state)
  }

  // ── ⑤ 摘要 ──
  const total = db.prepare('SELECT COUNT(*) n, MIN(trade_date) lo, MAX(trade_date) hi FROM timeshare_daily').get()
  const lastRows = db
    .prepare('SELECT COUNT(*) n, SUM(final) f FROM timeshare_daily WHERE trade_date = ?')
    .get(latestDate)
  console.log('⑤ 摘要：')
  console.log(`   timeshare_daily 共 ${total.n} 行 · 范围 ${total.lo ?? '-'} ~ ${total.hi ?? '-'}`)
  console.log(`   本次写入 ${written} 行（跳过已终值 ${skipped} 行，无数据 ${empty} 只）`)
  console.log(`   最近交易日 ${latestDate}：${lastRows.n} 行（终值 ${lastRows.f ?? 0}）`)
  if (failed.length)
    console.log(
      `   ⚠ 仍失败 ${failed.length} 只：${failed.slice(0, 10).join('、')}${failed.length > 10 ? ' …' : ''}（重跑命令自动补）`
    )
  const through = limit > 0 ? '-' : state[TASK_ID].final_through
  if (latestClosed) {
    console.log(`   ✓ 分时完整至 ${through}（${phase.tradingDay ? '今日终值已落库' : '今日未开盘/非交易日'}）`)
  } else {
    console.log(`   ◐ 今日为盘中快照（完整至 ${through}）——收盘后重跑 npm run maintain 覆盖终值`)
  }
  db.close()
}
