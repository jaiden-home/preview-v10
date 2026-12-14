// ==================== 选股雷达视图类型（环境无关，客户端与服务端共用） ====================
// SSR 与 /api/radar 共用；计算在 lib/server/market-db/radar.ts，逐股信号提取纯函数在 lib/radar/radar.ts。

/** 信号种类（一只股票同日可命中多种；筛选 chips 用） */
export type RadarSignalKind = 'bpoint' | 'newhigh' | 'limitup' | 'candidate'

/** 雷达行：某交易日至少命中一种信号的股票 */
export interface RadarRow {
  code: string
  name: string
  exchange: string
  /** 所属概念（一股一概念；未归类 = null） */
  concept: string | null
  /** 所属大类 */
  category: string | null
  /** 当日收盘价 */
  price: number
  /** 当日涨幅 %（基准 = 该股上一根收盘） */
  pct: number
  /** 均线比 MA30 ÷ MA60（窗口不足 = null） */
  maRatio: number | null
  /** B 点（当前执行策略版本的 B/S 成对口径） */
  bPoint: boolean
  /** 创半年新高（当日最高价严格高于前 120 根日 K 全部最高价） */
  newHigh: boolean
  /** 涨停（主板 10% / 创业板·科创板 20%，容差 0.05） */
  limitUp: boolean
  /** 策略候选 = B 点 + 涨幅落在版本涨幅带 + 所属概念在日榜前 walkN 且周榜连升 */
  candidate: boolean
  /** 所属概念当日日榜名次（未上榜 = null） */
  dayRank: number | null
  /** 所属概念周榜连升（策略口径 rising） */
  rising: boolean
  /** 周榜排名链（两周前→上周→本周，未上榜为 ?） */
  chain: string | null
}

/** 雷达元信息（统计带 + 日期回溯导航） */
export interface RadarMeta {
  /** 雷达交易日 */
  date: string
  /** 上一交易日（回溯导航；库内无更早数据 = null） */
  prev: string | null
  /** 下一交易日（最新日 = null） */
  next: string | null
  /** 库内最新交易日（日期选择器 max） */
  latest: string
  /** 当日有日 K 的启用股数（实际扫描数） */
  stocks: number
  bPoint: number
  newHigh: number
  limitUp: number
  candidate: number
  /** 口径来源：当前执行策略版本 */
  version: string
  versionLabel: string
  /** 版本参数（口径说明用）：日榜走查深度 / 候选涨幅带（%） */
  walkN: number
  pctLo: number
  pctHi: number
}

/** 雷达数据（SSR 初载 + /api/radar 切换日期共用结构） */
export interface RadarData {
  meta: RadarMeta
  rows: RadarRow[]
}

/** 读取结果：ok = 数据；not_trading_day = 指定日期库内无 K 线；missing = 库未就绪 */
export type RadarFetchResult = { ok: true; data: RadarData } | { ok: false; reason: 'not_trading_day' | 'missing' }
