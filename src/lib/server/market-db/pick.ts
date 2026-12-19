import { readFileSync, promises as fs } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { TTLCache } from '../cache'
import { logger } from '../logger'
import {
  PICK_RULES,
  PICK_STRATEGY_KEY,
  PICK_TRADE,
  chanPosition,
  pickModerateStocks,
  poolOfGroups,
  resolveTrade,
  summarizeBacktest,
  type ChanBar,
  type PickDayPool,
  type TradeBar,
  type PickBacktestInput,
  type PickBacktestView,
  type PickPoolEntry,
  type TwinPick
} from '../../radar/pick'
import type { TwinScope } from '../../radar/twins'
import { getMarketDb, marketDbExists, marketDbPath } from './db'
import { loadTwins } from './twins'

// ==================== 策略选股回测数据服务（仅服务端）====================
// 逐个已落库交易日（timeshare_daily）跑「持续强势」选股；入组池 + 选股结果按 日期×范围 持久化到 dbdata/pick-backtest.json
//（策略指纹 PICK_STRATEGY_KEY 变化即全量重算；盘中快照日 5min 后 / 终值落库后重算），每次请求按时间预算增量回填
//（首次冷启动分多次请求补齐，视图 pending > 0 时客户端轮询）；某日选股依赖其前 lookback−1 日的入组池（同范围已持久化日），
// 成交按 p3 口径（T+1 开盘买 → T+2 收盘卖）用 kline_daily 读取时解析（始终最新）；缠论中枢位置随入组池持久化（展示列）。

/** 单次请求最多用于回填新交易日的时间预算（至少补 1 个） */
const BACKFILL_BUDGET_MS = 1500
/** 盘中快照日的重算间隔 */
const SNAPSHOT_TTL_MS = 5 * 60 * 1000
const CACHE_TTL_MS = 5 * 60 * 1000

interface StoredDay {
  date: string
  final: boolean
  /** 计算时刻（盘中快照日按 TTL 重算） */
  at: number
  /** 当日入组池（全部组成员，含涨停；供后续日算入组天数 / 均涨幅） */
  pool: PickPoolEntry[]
  picks: TwinPick[]
}

interface StoredFile {
  key: string
  scopes: Record<string, StoredDay[]>
}

const storePath = (): string => resolve(dirname(marketDbPath()), 'pick-backtest.json')

/** 进程内镜像（文件写入为尽力而为：只读文件系统时退化为仅内存） */
let store: StoredFile | null = null

const readStore = (): StoredFile => {
  if (store != null) {
    return store
  }
  try {
    const parsed = JSON.parse(readFileSync(storePath(), 'utf8')) as Partial<StoredFile>
    // 旧结构（无 pool / pool 条目无 chan 字段）视为过期：指纹也会不匹配，统一全量重算
    const first: StoredDay | undefined = Object.values(parsed.scopes ?? {})[0]?.[0]
    const stale =
      first != null &&
      (!Array.isArray(first.pool) ||
        first.pool.some((e: PickPoolEntry) => !('chan' in e)) ||
        first.picks.some((p: TwinPick) => !('chan' in p)))
    store = stale ? null : { key: parsed.key ?? '', scopes: parsed.scopes ?? {} }
    if (store == null || store.key !== PICK_STRATEGY_KEY) {
      store = { key: PICK_STRATEGY_KEY, scopes: {} }
    }
    return store
  } catch {
    store = { key: PICK_STRATEGY_KEY, scopes: {} }
    return store
  }
}

/** 原子写：临时文件 rename；失败只记日志（不影响内存镜像） */
const persist = (next: StoredFile): void => {
  store = next
  const tmp = `${storePath()}.tmp-${process.pid}`
  fs.writeFile(tmp, JSON.stringify(next), 'utf8')
    .then(() => fs.rename(tmp, storePath()))
    .catch((error: unknown) => {
      logger.warn({ err: String(error) }, 'pick-backtest persist skipped')
      void fs.rm(tmp, { force: true }).catch(() => undefined)
    })
}

/** 入组池每只股的缠论中枢位置（入选日及之前最近 chanLookback 根日 K） */
const withChan = (db: DatabaseSync, pool: PickPoolEntry[], date: string): PickPoolEntry[] => {
  const stmt = db.prepare(
    'SELECT high, low, close FROM kline_daily WHERE code = ? AND trade_date <= ? ORDER BY trade_date DESC LIMIT ?'
  )
  return pool.map((e) => ({
    ...e,
    chan: chanPosition(stmt.all(e.code, date, PICK_TRADE.chanLookback).reverse() as unknown as ChanBar[])
  }))
}

interface DateRow {
  d: string
  n: number
  f: number | null
}

const dateRows = (): DateRow[] =>
  getMarketDb()
    .prepare(
      'SELECT trade_date d, COUNT(*) n, SUM(final) f FROM timeshare_daily GROUP BY trade_date ORDER BY trade_date'
    )
    .all() as unknown as DateRow[]

/** 按预算回填某范围的缺失 / 过期交易日；返回存储日列表与尚未回填的日数 */
const backfill = (scope: TwinScope, force: boolean): { days: StoredDay[]; pending: number } => {
  const db = getMarketDb()
  const rows = dateRows()
  const file = readStore()
  const days = file.scopes[scope] ?? []
  const byDate = new Map(days.map((d) => [d.date, d]))
  const started = Date.now()
  let computed = 0
  let dirty = false
  for (const r of rows) {
    const final = (r.f ?? 0) >= r.n
    const cur = byDate.get(r.d)
    const fresh = cur != null && (cur.final || (!final && !force && Date.now() - cur.at < SNAPSHOT_TTL_MS))
    if (fresh) {
      continue
    }
    if (computed > 0 && Date.now() - started > BACKFILL_BUDGET_MS) {
      break
    }
    const comp = loadTwins(db, scope, r.d)
    const pool = comp == null ? [] : withChan(db, poolOfGroups(comp.result.groups), r.d)
    // 入组天数窗口 = 该日之前已持久化的 lookback−1 个交易日 + 当日
    const prior = days
      .filter((d) => d.date < r.d)
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
      .slice(-(PICK_RULES.lookback - 1))
      .map((d) => ({ date: d.date, pool: d.pool }))
    const entry: StoredDay = {
      date: r.d,
      final,
      at: Date.now(),
      pool,
      picks: pickModerateStocks([...prior, { date: r.d, pool }])
    }
    if (cur != null) {
      Object.assign(cur, entry)
    } else {
      days.push(entry)
    }
    computed += 1
    dirty = true
  }
  if (dirty) {
    days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
    file.scopes[scope] = days
    persist(file)
  }
  return { days, pending: Math.max(0, rows.length - days.length) }
}

/** 成交结算：kline_daily 中该股 ≥ 选股日的前 3 根 bar（T / T+1 / T+2）→ T+1 开盘买、T+2 收盘卖；一字板放弃 / 未到 → 待定 */
const resolveInputs = (days: ReadonlyArray<StoredDay>): PickBacktestInput[] => {
  const db = getMarketDb()
  const stmt = db.prepare(
    'SELECT trade_date AS date, open, high, low, close FROM kline_daily WHERE code = ? AND trade_date >= ? ORDER BY trade_date LIMIT 3'
  )
  return days.map((d) => ({
    date: d.date,
    final: d.final,
    picks: d.picks.map((p): PickBacktestInput['picks'][number] => {
      const trade = resolveTrade(stmt.all(p.code, d.date) as unknown as TradeBar[], p.code)
      return {
        ...p,
        ret: trade.ret,
        entry: trade.entry,
        entryDate: trade.entryDate,
        exit: trade.exit,
        exitDate: trade.exitDate,
        status: trade.status
      }
    })
  }))
}

const cache = new TTLCache<PickBacktestView | null>({ maxEntries: 4, defaultTtlMs: CACHE_TTL_MS })

/** 回测视图（SSR 与 /api/radar 共用）：库缺失 → null；refresh=true 绕过缓存并把盘中快照日一并重算 */
/** 已持久化的入组池（按日期升序；不触发回填——主题链热度等只读消费者使用） */
export const readStoredPools = (scope: TwinScope): PickDayPool[] =>
  (readStore().scopes[scope] ?? []).map((d) => ({ date: d.date, pool: d.pool }))

export const getPickBacktest = (scope: TwinScope, refresh = false): PickBacktestView | null => {
  if (!marketDbExists()) {
    return null
  }
  const key = `pick-backtest:${scope}`
  const cached = refresh ? undefined : cache.get(key)
  if (cached !== undefined) {
    return cached
  }
  try {
    const { days, pending } = backfill(scope, refresh)
    const view: PickBacktestView = { scope, pending, ...summarizeBacktest(resolveInputs(days)) }
    // 未回填完只短暂缓存（去重并发轮询即可，长缓存会让客户端轮询打不到回填）；回填完成才按 TTL 缓存
    cache.set(key, view, view.pending > 0 ? 2000 : CACHE_TTL_MS)
    return view
  } catch (error) {
    logger.warn({ err: String(error) }, 'pick-backtest load failed')
    return null
  }
}
