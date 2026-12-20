'use client'

import Link from 'next/link'
import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale } from '@/components/terminal/useLocale'
import { fetchQuoteSnapshot } from '@/lib/chart/api'
import { POLL_INTERVAL_MS } from '@/lib/chart/constants'
import type { QuoteSnapshot } from '@/lib/chart/types'
import { guessCnMarket } from '@/lib/chart/utils'
import { boardOf, type CardBoard } from '@/lib/concept-cards'
import { minuteLabel, tagMentionStats, type RadarTwinsView, type TwinMemberCurve } from '@/lib/radar/twins'
import { PICK_RULES, PICK_VERSION, type PickBacktestDay, type PickBacktestPick } from '@/lib/radar/pick'

const BOARD_LABEL: Record<CardBoard, string> = {
  'sh-main': '沪主板|SH Main',
  'sz-main': '深主板|SZ Main',
  gem: '创业板|ChiNext',
  star: '科创板|STAR',
  bse: '北交所|BSE'
}

/** 叠加图最多绘制的个股曲线数（组均值仍用全部成员计算） */
const MAX_LINES = 50

/** 组卡片共同标签最多平铺数：超出折为「+N」溢出小标（悬浮 title 看全部；用户 12-19 定档 20） */
const MAX_GROUP_TAGS = 20

/** 趋同卡卡头「出现最多」只展示跨组提及组数最多的前 N 个共同标签（用户 12-19 定档 5） */
const TOP_TAGS = 5

/** 回测缺失时的空序列（稳定引用，供 useMemo 依赖） */
const NO_DAYS: PickBacktestDay[] = []

/** 成交记录卡最多展示的最近回测日数（每日 ≤ topN 条，防卡片随时间无限增长；用户 12-19 要看的是账本而非单日） */
const FILL_DAYS = 10

/** 主题链热度矩阵展示的最近交易日数（v2.153 由 8 改 10，用户 12-20） */
const THREAD_DAYS = 10

/** 热度档（按当日各链名次，与池规模 / 链宽窄无关）：前 3 热、4~6 温、其余底色 */
const heatClass = (rank: number): string => (rank >= 1 && rank <= 3 ? 'hot' : rank <= 6 ? 'warm' : '')

/** 点火标记：链内涨停 ≥3 只且占命中只数 ≥30%（小而集中的新热点，如 12-18 海南链 34 只 / 15 涨停） */
const isIgnite = (n: number, lim: number): boolean => lim >= 3 && n > 0 && lim / n >= 0.3

const pct = (x: number): string => `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`
const pnlClass = (x: number): string => (x > 0 ? 'up' : x < 0 ? 'down' : 'flat')

/** 迷你分时（120×44 viewBox）：零轴虚线 + 涨跌幅折线 + 线下淡色衬底；纵轴含 0 基准；pts 供悬停十字线定位 */
const sparkOf = (
  s: number[]
): { line: string; area: string; base: number; pts: ReadonlyArray<readonly [number, number]> } => {
  const W = 120
  const H = 44
  let lo = 0
  let hi = 0
  for (const v of s) {
    if (v < lo) lo = v
    if (v > hi) hi = v
  }
  const span = Math.max(hi - lo, 1e-9)
  const x = (i: number): number => (i / Math.max(1, s.length - 1)) * W
  const y = (v: number): number => H - 2 - ((v - lo) / span) * (H - 4)
  const pts = s.map((v, i) => [x(i), y(v)] as const)
  const line = pts.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(' ')
  const head = pts[0]
  const area =
    head == null
      ? ''
      : `M${head[0].toFixed(1)},${head[1].toFixed(1)}` +
        pts
          .slice(1)
          .map(([px, py]) => `L${px.toFixed(1)},${py.toFixed(1)}`)
          .join('') +
        `L${W},${H}L0,${H}Z`
  return { line, area, base: y(0), pts }
}

type Translate = (s: string) => string

/** 移动端票据副标的短日期（YYYY-MM-DD → MM-DD；无 → -） */
const mmdd = (d: string | null): string => (d == null ? '-' : d.slice(5))

/** 持仓时间（天，用户 12-19 定「n/天」）：买入日（含）到卖出日（不含）之间的交易日数（与规则卡「持有期 1 个交易日」同口径，停牌顺延则 >1）；
 *  回测日序列未覆盖该区间时退回自然日差；缺日期 → null */
const heldDays = (entry: string | null, exit: string | null, days: ReadonlyArray<PickBacktestDay>): number | null => {
  if (entry == null || exit == null) {
    return null
  }
  const trading = days.filter((d) => d.date >= entry && d.date < exit).length
  if (trading > 0) {
    return trading
  }
  const ms = Date.parse(exit) - Date.parse(entry)
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms / 86_400_000) : null
}

/** 持仓时间文案：`1 天` / `1 d`，缺日期 `-` */
const heldLabel = (t: Translate, n: number | null): string => (n == null ? '-' : t(`${n} 天|${n} d`))

/** 成交记录的一行 = 一笔成交（用户 12-19 定：拆成买卖两行，像交易页每笔成交一行）：买入行 时间 = 买入日、收益 / 持仓时间 无；卖出行 时间 = 卖出日、带收益与持仓天数 */
interface FillLeg {
  key: string
  date: string
  side: 'buy' | 'sell'
  /** 入选日（当前看板日期的行高亮用） */
  pickDate: string
  p: PickBacktestPick
  held: number | null
}

/** 标的格：名称 + 代码整格深链 /dashboard（§3.11 .cell-symbol；title 带入组 / 均涨 / 最高 / 得分） */
const pickSymbol = (t: Translate, p: PickBacktestPick) => (
  <Link
    className="cell-symbol cell-code-link"
    href={`/dashboard?symbol=${guessCnMarket(p.code)}${p.code}`}
    title={t(
      `${p.name} ${p.code} · 点击打开行情 · 近 ${PICK_RULES.lookback} 日入组 ${p.days} 天 · 均涨 ${pct(p.avgClose)} · 最高 ${pct(p.maxClose)} · 得分 ${p.score.toFixed(1)}|${p.name} ${p.code} · open quote · grouped ${p.days} of last ${PICK_RULES.lookback} days · avg ${pct(p.avgClose)} · max ${pct(p.maxClose)} · score ${p.score.toFixed(1)}`
    )}
  >
    <span className="cell-name">{p.name}</span>
    <span className="cell-code">{p.code}</span>
  </Link>
)

/** 空态（§3.11 .trade-empty 同款：日历图标 + 主 / 副文案） */
const PickEmpty = ({ title, sub }: { title: string; sub: string }) => (
  <div className="trade-empty">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
      <path
        d="M8 5V3m8 2V3M4 9h16M5 5h14a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm3 8h2m4 0h2m-8 3.5h2m4 0h2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
    <span className="trade-empty-title">{title}</span>
    <span className="trade-empty-sub">{sub}</span>
  </div>
)

/** 复制文本：优先 Clipboard API，失败或不可用时退回隐藏 textarea + execCommand */
const copyText = async (text: string): Promise<boolean> => {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 落到 execCommand 兜底
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

/** 成员票据：身份（代码点击复制）· 迷你分时（悬停显示分钟时间 / 涨跌幅 / 分钟价）· 现价 + 涨跌幅徽章 · 元信息；整卡深链 */
const TwinTicket = memo(function TwinTicket({ m, t }: { m: TwinMemberCurve; t: Translate }) {
  const [hover, setHover] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)
  const spark = useMemo(() => sparkOf(m.s), [m.s])
  const board = boardOf(m.code)
  const up = m.close >= 0
  useEffect(
    () => () => {
      if (copyTimer.current != null) window.clearTimeout(copyTimer.current)
    },
    []
  )
  /** 点击 / 回车 / 空格复制代码：阻止冒泡与默认行为，避免触发整卡深链 */
  const copyCode = (event: React.MouseEvent | React.KeyboardEvent): void => {
    if ('key' in event && event.key !== 'Enter' && event.key !== ' ') {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    void copyText(m.code).then((ok) => {
      if (!ok) {
        return
      }
      setCopied(true)
      if (copyTimer.current != null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1200)
    })
  }
  /** 指针横移 → 最近分钟下标（viewBox 120 宽等比换算） */
  const onSparkMove = (event: React.PointerEvent<SVGSVGElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) {
      return
    }
    const i = Math.round(((event.clientX - rect.left) / rect.width) * (m.s.length - 1))
    setHover(Math.min(m.s.length - 1, Math.max(0, i)))
  }
  const hp = hover != null ? spark.pts[hover] : undefined
  const hv = hover != null ? (m.s[hover] ?? 0) : 0
  // 分钟价 = 昨收 × (1 + 分钟涨跌幅)，昨收由现价 / (1 + 收盘涨跌幅) 反推
  const hPrice = m.price != null && m.close > -100 ? (m.price / (1 + m.close / 100)) * (1 + hv / 100) : null
  return (
    <Link
      className="radar-twin-ticket"
      href={`/dashboard?symbol=${guessCnMarket(m.code)}${m.code}`}
      title={t(`${m.name} ${m.code} · 点击打开行情|Open quote`)}
    >
      <div className="radar-twin-id">
        <span className="radar-twin-name">{m.name}</span>
        <span className="radar-twin-sub">
          <span className={`cc-board cc-board-${board}`}>{t(BOARD_LABEL[board])}</span>
          <span
            className={`num radar-twin-code${copied ? ' copied' : ''}`}
            role="button"
            tabIndex={0}
            aria-label={t(`复制代码 ${m.code}|Copy code ${m.code}`)}
            title={t('点击复制代码|Click to copy code')}
            onClick={copyCode}
            onKeyDown={copyCode}
          >
            {copied ? t('已复制|Copied') : m.code}
          </span>
        </span>
      </div>
      <div className="radar-twin-spark-wrap">
        <svg
          className="radar-twin-spark"
          viewBox="0 0 120 44"
          preserveAspectRatio="none"
          aria-hidden="true"
          onPointerMove={onSparkMove}
          onPointerLeave={() => setHover(null)}
        >
          <line
            className="radar-twin-spark-base"
            x1="0"
            x2="120"
            y1={spark.base.toFixed(1)}
            y2={spark.base.toFixed(1)}
          />
          <path className={`radar-twin-spark-area${up ? '' : ' neg'}`} d={spark.area} />
          <polyline className={`radar-twin-spark-line${up ? '' : ' neg'}`} points={spark.line} />
          {hp ? (
            <>
              <line className="radar-twin-spark-cross" x1={hp[0].toFixed(1)} x2={hp[0].toFixed(1)} y1="0" y2="44" />
              <circle
                className={`radar-twin-spark-dot${hv >= 0 ? '' : ' neg'}`}
                cx={hp[0].toFixed(1)}
                cy={hp[1].toFixed(1)}
                r="3"
              />
            </>
          ) : null}
        </svg>
        {hp ? (
          <span
            className={`radar-twin-tip num ${pnlClass(hv)}`}
            style={{ left: `${(hp[0] / 120) * 100}%` }}
            role="tooltip"
          >
            {minuteLabel(hover ?? 0)} · {pct(hv)}
            {hPrice == null ? '' : ` · ${hPrice.toFixed(2)}`}
          </span>
        ) : null}
      </div>
      <div className="radar-twin-nums">
        <span className="num radar-twin-price">{m.price == null ? '-' : m.price.toFixed(2)}</span>
        <span className={`num radar-twin-chg${up ? '' : ' neg'}`}>{pct(m.close)}</span>
      </div>
      <div className="radar-twin-meta">
        <span>{m.concept ?? '-'}</span>
        <span>
          {t('振幅|Amp')} <span className="num">{m.amp.toFixed(2)}%</span>
        </span>
        <span>
          {t('5分|5-min')} <span className={`num ${pnlClass(m.maxUp)}`}>{pct(m.maxUp)}</span>
        </span>
        <span>
          {t('量比|Vol')} <span className="num">{m.volRatio == null ? '-' : m.volRatio.toFixed(1)}</span>
        </span>
        <span>
          {t('得分|Score')} <span className="num">{m.score.toFixed(3)}</span>
        </span>
      </div>
    </Link>
  )
})

interface Props {
  view: RadarTwinsView
  /** 切组请求在途（保留旧图，读数行提示） */
  switching: boolean
  onSelectGroup: (index: number) => void
  /** 点击回测曲线回溯：null = 回到最新（v2.142） */
  onPickDate: (date: string | null) => void
}

/** 选股雷达 · 走势趋同分组：统计带 + 主题链热度 + 策略选股三卡 + 组切换网格卡片（共同标签全量平铺）+ 选中组分钟曲线叠加图（十字光标取值）+ 成员票据 */
export default function TwinsBoard({ view, switching, onSelectGroup, onPickDate }: Props) {
  const { t } = useLocale()
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const { market, length, groups, selected } = view
  const group = selected.index >= 0 ? groups[selected.index] : undefined
  const curves = selected.members

  const grouped = groups.reduce((acc, g) => acc + g.size, 0)
  const coverage = view.poolSize > 0 ? Math.round((grouped / view.poolSize) * 100) : 0
  /** 趋同卡卡头「出现最多」：跨组汇总各组共同标签（commonTags），按提及组数 → 只数降序只取前 TOP_TAGS 个 */
  const tagStats = useMemo(() => tagMentionStats(groups).slice(0, TOP_TAGS), [groups])
  /** 主题链热度矩阵（v2.148）：截至当前看板日期的最近 THREAD_DAYS 个已落库日（v2.151 随页面回溯联动：回溯到某日 = 看截至那天的链热度，之后的日期不显示），
   *  行序固定 = threads.json 定义顺序（`view.threads.names`，用户 12-19 定；此前按所选日命中只数降序会随日期跳行） */
  const threadDays = useMemo(
    () => (view.threads?.days ?? []).filter((d) => d.date <= view.date).slice(-THREAD_DAYS),
    [view.threads, view.date]
  )
  const threadRows = useMemo(() => {
    const latest = threadDays[threadDays.length - 1]
    if (latest == null) {
      return []
    }
    const order = new Map((view.threads?.names ?? []).map((name, i) => [name, i] as const))
    return [...latest.items]
      .sort((a, b) => (order.get(a.name) ?? 99) - (order.get(b.name) ?? 99))
      .map((it) => ({
        name: it.name,
        tops: it.tops,
        items: threadDays.map((d) => {
          const x = d.items.find((i) => i.name === it.name)
          return { date: d.date, n: x?.n ?? 0, lim: x?.lim ?? 0, avg: x?.avg ?? 0, rank: x?.rank ?? 99, pool: d.pool }
        })
      }))
  }, [threadDays, view.threads])
  /** 窗口末日（= 所选日）的未归类占比，供卡头口径 */
  const threadOther = threadDays[threadDays.length - 1]?.other ?? 0
  const tagList = tagStats.map((s) => `${s.name} ${s.groups}${t('组| grp')}`).join(' · ')

  // —— 策略选股 · 持续强势 回测卡（v2.142 资产模块；v2.143 规则改为持续强势）：服务端按已落库交易日逐日选股（需前 lookback−1 日入组池，持久化增量回填）+ T+1 收益 → 净值曲线；名单跟随页面日期 ——
  const backtest = view.backtest
  const days = backtest?.days ?? NO_DAYS
  const lastDay = days[days.length - 1] ?? { date: view.date, nav: 1 }
  /** 当前看板日期是否已回填到（未到时该日成交行为空，卡头标「回填中」） */
  const selDay = days.find((d) => d.date === view.date) ?? null
  /** 规则卡「股票池」参数：当前范围标签 */
  const scopeLabel = {
    'abnormal-up': t('异动上涨|Abnormal up'),
    'abnormal-down': t('异动下跌|Abnormal down'),
    all: t('全部股票|All stocks')
  }[view.scope]
  /** 回测曲线十字光标（与趋同叠加图的 hoverIdx 互不影响） */
  const [pickHover, setPickHover] = useState<number | null>(null)
  /** 记录卡标签页（§3.11 交易页记录卡同款：持仓 / 成交记录） */
  const [pickTab, setPickTab] = useState<'positions' | 'trades'>('positions')
  /** 最近 FILL_DAYS 个回测日的入选（新→旧），供成交记录 / 持仓两标签页派生（用户 12-19「成交记录怎么什么都没有」——只看当前看板日时最新日尚未到 T+1 恒为空） */
  const recentPicks = useMemo(
    () =>
      days
        .slice(-FILL_DAYS)
        .reverse()
        .flatMap((d) => d.picks.map((p) => ({ date: d.date, p }))),
    [days]
  )
  /** 成交记录：只收已按 T+2 收盘结算的入选（用户 12-19「没有结算的不用在成交记录里」）→ 每只拆成 买入行 + 卖出行；时间新→旧，同日卖出（收盘）排在买入（开盘）之前 */
  const legs = useMemo(() => {
    const rows: FillLeg[] = recentPicks.flatMap(({ date: pickDate, p }): FillLeg[] => {
      if (p.status !== 'ok' || p.entryDate == null || p.exitDate == null) {
        return []
      }
      return [
        { key: `${p.entryDate}-${p.code}-buy`, date: p.entryDate, side: 'buy', pickDate, p, held: null },
        {
          key: `${p.exitDate}-${p.code}-sell`,
          date: p.exitDate,
          side: 'sell',
          pickDate,
          p,
          held: heldDays(p.entryDate, p.exitDate, days)
        }
      ]
    })
    return rows.sort((a, b) => b.date.localeCompare(a.date) || (a.side === b.side ? 0 : a.side === 'sell' ? -1 : 1))
  }, [recentPicks, days])
  /** 持仓：已按 T+1 开盘买入、尚未到 T+2 收盘卖出的入选 */
  const positions = useMemo(
    () =>
      recentPicks.flatMap(({ date, p }) => (p.entry != null && p.exit == null ? [{ date, p, entry: p.entry }] : [])),
    [recentPicks]
  )
  /** 持仓行情（/api/quote 轮询，缺省回退成本价） */
  const [quotes, setQuotes] = useState<Record<string, QuoteSnapshot>>({})
  /** 持仓行：现价取轮询行情（缺省回退成本价 = T+1 开盘买入价），浮动盈亏 = 现价 / 成本 − 1（策略等权无股数，只看百分比） */
  const positionRows = useMemo(
    () =>
      positions.map((row) => {
        const quote = quotes[row.p.code]
        const price = quote?.price ?? row.entry
        const prev = quote?.prevClose
        const pnlPct = row.entry > 0 ? ((price - row.entry) / row.entry) * 100 : 0
        const priceClass = prev != null && prev > 0 ? (price > prev ? 'up' : price < prev ? 'down' : 'flat') : 'flat'
        return { ...row, price, pnlPct, priceClass }
      }),
    [positions, quotes]
  )
  // 持仓行情轮询（与交易页同款 POLL_INTERVAL_MS）：仅持仓标签页激活且有持仓时轮询
  const positionKey = useMemo(() => positions.map((row) => row.p.code).join(','), [positions])
  useEffect(() => {
    const codes = positionKey.split(',').filter(Boolean)
    if (pickTab !== 'positions' || codes.length === 0) {
      return
    }
    let cancelled = false
    const tick = async () => {
      const snapshots = await Promise.all(codes.map((code) => fetchQuoteSnapshot(`${guessCnMarket(code)}${code}`)))
      if (cancelled) {
        return
      }
      const next: Record<string, QuoteSnapshot> = {}
      snapshots.forEach((snapshot, i) => {
        if (snapshot != null && snapshot.price != null) {
          next[codes[i]] = snapshot
        }
      })
      if (Object.keys(next).length > 0) {
        setQuotes((prev) => ({ ...prev, ...next }))
      }
    }
    void tick()
    const timer = window.setInterval(() => void tick(), POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [pickTab, positionKey])
  // 曲线几何（策略页 .strategy-spark 同款 viewBox 600×160）：纵轴含初始净值 1，上下留 10% 余量（至少 0.005）
  const [navLo, navHi] = useMemo((): [number, number] => {
    const lo = Math.min(1, ...days.map((d) => d.nav))
    const hi = Math.max(1, ...days.map((d) => d.nav))
    const pad = Math.max((hi - lo) * 0.1, 0.005)
    return [lo - pad, hi + pad]
  }, [days])
  const navSpan = navHi - navLo || 1
  const navPt = (i: number, v: number): [number, number] => [
    6 + (i / Math.max(1, days.length - 1)) * 588,
    148 - ((v - navLo) / navSpan) * 136
  ]
  const baseY = navPt(0, 1)[1]
  const curvePoints = days
    .map((d, i) =>
      navPt(i, d.nav)
        .map((x) => x.toFixed(1))
        .join(',')
    )
    .join(' ')
  const selIdx = days.findIndex((d) => d.date === view.date)
  const selPt = selIdx >= 0 ? navPt(selIdx, days[selIdx]!.nav) : [0, 0]
  const readoutIdx = pickHover != null && pickHover < days.length ? pickHover : null
  const readoutDay = readoutIdx != null ? (days[readoutIdx] ?? null) : null
  const crossX = readoutIdx != null ? navPt(readoutIdx, 0)[0] : 0
  const readoutPt = readoutIdx != null && readoutDay != null ? navPt(readoutIdx, readoutDay.nav) : [0, 0]
  /** 指针横移 → 最近交易日索引（viewBox 600 宽换算，钳位到有效域） */
  const onPickCurveMove = (event: React.PointerEvent<SVGSVGElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || days.length === 0) {
      return
    }
    const vx = ((event.clientX - rect.left) / rect.width) * 600
    const i = Math.round(((vx - 6) / 588) * Math.max(1, days.length - 1))
    setPickHover(Math.min(days.length - 1, Math.max(0, i)))
  }
  /** 点击曲线：回溯到悬停日（最新日 = 回到最新） */
  const onPickCurveClick = (): void => {
    const d = readoutDay
    if (d == null || switching || d.date === view.date) {
      return
    }
    onPickDate(d.date === view.latestDate ? null : d.date)
  }

  // 纵轴量程：成员 + 全市场均值曲线的极值取整刻度（含 0 基准）
  const [lo, hi] = useMemo((): [number, number] => {
    let min = Math.min(0, ...market)
    let max = Math.max(0, ...market)
    for (const m of curves) {
      for (const v of m.s) {
        if (v < min) min = v
        if (v > max) max = v
      }
    }
    const span = Math.max(max - min, 0.5)
    const rawStep = span / 4
    const mag = 10 ** Math.floor(Math.log10(rawStep))
    const norm = rawStep / mag
    const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag
    return [Math.floor(min / step) * step, Math.ceil(max / step) * step]
  }, [curves, market])

  // 坐标：viewBox 600×200，内缩留边给描边与圆点
  const pt = (i: number, v: number): [number, number] => [
    6 + (i / Math.max(1, length - 1)) * 588,
    190 - ((v - lo) / Math.max(1e-9, hi - lo)) * 184
  ]
  const toPoints = (values: number[]): string =>
    values
      .map((v, i) =>
        pt(i, v)
          .map((x) => x.toFixed(1))
          .join(',')
      )
      .join(' ')
  const meanAt = (i: number): number =>
    curves.length === 0 ? 0 : curves.reduce((acc, m) => acc + (m.s[i] ?? 0), 0) / curves.length
  const meanCurve = Array.from({ length }, (_, i) => meanAt(i))
  const lines = curves.length > MAX_LINES ? curves.slice(0, MAX_LINES) : curves
  const rangeAt = (i: number): [number, number] => {
    let min = Infinity
    let max = -Infinity
    for (const m of curves) {
      const v = m.s[i] ?? 0
      if (v < min) min = v
      if (v > max) max = v
    }
    return [min, max]
  }
  const hoverValid = hoverIdx != null && hoverIdx >= 0 && hoverIdx < length
  const hoverX = hoverValid ? pt(hoverIdx ?? 0, 0)[0] : 0
  const hoverMean = hoverValid ? meanAt(hoverIdx ?? 0) : 0
  const [hoverLo, hoverHi] = hoverValid ? rangeAt(hoverIdx ?? 0) : [0, 0]
  const zeroY = pt(0, 0)[1]

  /** 指针横移 → 最近分钟下标（viewBox 600 宽换算，钳位到有效域） */
  const onCurveMove = (event: React.PointerEvent<SVGSVGElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0) {
      return
    }
    const vx = ((event.clientX - rect.left) / rect.width) * 600
    const i = Math.round(((vx - 6) / 588) * Math.max(1, length - 1))
    setHoverIdx(Math.min(length - 1, Math.max(0, i)))
  }

  const renderTickets = (list: TwinMemberCurve[]) => (
    <div className="radar-twins-list" aria-label={t('趋同组成员|Group members')}>
      {list.map((m) => (
        <TwinTicket key={m.code} m={m} t={t} />
      ))}
    </div>
  )

  return (
    <>
      <section className="trade-card screen-overview" aria-label={t('数据总览|Overview')}>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('大盘 异动门槛|Market · cutoff')}</span>
          <span className="screen-stat-v num">
            <span className={pnlClass(view.benchmark.close)}>{pct(view.benchmark.close)}</span> ·{' '}
            {view.benchmark.ampCutoff.toFixed(1)}%
          </span>
        </div>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('候选池|Pool')}</span>
          <span className="screen-stat-v num">{view.poolSize}</span>
        </div>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('趋同组|Groups')}</span>
          <span className="screen-stat-v num">{groups.length}</span>
        </div>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('入组 覆盖率|Grouped coverage')}</span>
          <span className="screen-stat-v num">
            {grouped} · {coverage}%
          </span>
        </div>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('最大组|Largest')}</span>
          <span className="screen-stat-v num">{groups[0]?.size ?? 0}</span>
        </div>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('未入组|Ungrouped')}</span>
          <span className="screen-stat-v num">{view.ungrouped}</span>
        </div>
        {group ? (
          <div className="screen-stat">
            <span className="screen-stat-k">
              {t(`选中组 #${selected.index + 1} 均分 / 相关|Group #${selected.index + 1} score / corr`)}
            </span>
            <span className="screen-stat-v num">
              {group.score.toFixed(3)} / {group.corr.toFixed(3)}
            </span>
          </div>
        ) : null}
      </section>

      {/* 主题链热度（v2.148；v2.151 按用户 12-19 移到策略规则之上，并随页面回溯联动——窗口截至所选日）：链 × 日期矩阵 = 入组池内命中该链的只数（·涨停数）；所选日（窗口末日）与其他日同样式（用户 12-19 不要特殊标记），行序固定 = threads.json 定义顺序；
          行下小字 = 该链所选日池内只数最多的叶概念（前 3）。叶概念日留存≈0 不可日级预测，链级别有惯性 */}
      {threadRows.length > 0 ? (
        <section className="trade-card radar-threads" aria-label={t('主题链热度|Theme threads')}>
          <div className="radar-twins-head">
            <h2 className="radar-twins-title">{t('主题链热度|Theme threads')}</h2>
            <span className="radar-twins-caliber">
              {t(
                `入组池内命中该链的只数（·涨停数）· 截至 ${threadDays[threadDays.length - 1]?.date ?? view.date} 未归类 ${threadOther}% · 链定义 concept-data/threads.json|Grouped stocks hitting the thread (·limit-ups) · ${threadOther}% unclassified as of ${threadDays[threadDays.length - 1]?.date ?? view.date} · concept-data/threads.json`
              )}
            </span>
          </div>
          <div className="radar-threads-wrap">
            <div
              className="radar-threads-grid"
              style={{ gridTemplateColumns: `minmax(120px, 1.6fr) repeat(${threadDays.length}, minmax(44px, 1fr))` }}
              role="table"
              aria-label={t('主题链 × 日期热度|Theme threads by date')}
            >
              <span className="radar-threads-corner" aria-hidden="true" />
              {threadDays.map((d) => (
                <span key={d.date} className="radar-threads-date num" role="columnheader">
                  {d.date.slice(5)}
                </span>
              ))}
              {threadRows.map((row) => (
                <Fragment key={row.name}>
                  <span className="radar-threads-name" role="rowheader">
                    <span className="radar-threads-name-text">{row.name}</span>
                    <span
                      className="radar-threads-tops num"
                      title={t(
                        `所选日该链叶概念（池内只数）：${row.tops.length > 0 ? row.tops.map((x) => `${x.tag} ${x.n}`).join(' · ') : '-'}|Leaf concepts on the selected day (grouped count): ${row.tops.length > 0 ? row.tops.map((x) => `${x.tag} ${x.n}`).join(' · ') : '-'}`
                      )}
                    >
                      {row.tops.length > 0 ? row.tops.map((x) => `${x.tag} ${x.n}`).join(' · ') : '-'}
                    </span>
                  </span>
                  {row.items.map((it) => (
                    <span
                      key={it.date}
                      className={`radar-threads-cell num ${heatClass(it.rank)}${isIgnite(it.n, it.lim) ? ' ignite' : ''}`}
                      role="cell"
                      title={t(
                        `${it.date} ${row.name}：池内 ${it.n} 只（涨停 ${it.lim}）· 均涨 ${pct(it.avg)} · 占池 ${it.pool > 0 ? ((it.n / it.pool) * 100).toFixed(1) : '0'}%|${it.date} ${row.name}: ${it.n} grouped (${it.lim} limit-up) · avg ${pct(it.avg)} · ${it.pool > 0 ? ((it.n / it.pool) * 100).toFixed(1) : '0'}% of pool`
                      )}
                    >
                      {it.n > 0 ? `${it.n}${it.lim > 0 ? `·${it.lim}` : ''}` : '·'}
                    </span>
                  ))}
                </Fragment>
              ))}
            </div>
          </div>
          <div className="radar-threads-legend">
            <span>
              <i className="hot" />
              {t('热 = 当日前 3 链|Hot = top 3 threads of the day')}
            </span>
            <span>
              <i className="warm" />
              {t('温 = 当日第 4~6 链|Warm = ranks 4~6')}
            </span>
            <span>{t('单元格 = 只数·涨停数，悬停看均涨幅|Cell = count·limit-ups, hover for avg change')}</span>
            <span>
              <i className="ignite" />
              {t('点火 = 涨停 ≥3 只且占该链 ≥30%|Ignite = ≥3 limit-ups and ≥30% of the thread')}
            </span>
          </div>
        </section>
      ) : null}

      {/* ===== 策略选股 · 适度强势（p4；v2.144 融合策略页范式，v2.150 删决策流水带，v2.151 名单改成交记录）：规则 → 成交记录 → 资产；点击曲线回溯到该日 ===== */}
      {/* 卡 A · 策略规则：版本徽章 + 总则 + 参数解释表（阶段 / 名称 / 说明 / 参数） */}
      <section className="trade-card strategy-card radar-pick-rules" aria-label={t('策略规则|Strategy rules')}>
        <div className="strategy-card-head">
          <span className="strategy-card-title">{t('策略规则 · 适度强势|Strategy rules · Moderate strength')}</span>
          <span className="strategy-version-badge">
            {t('当前执行|Running')} <span className="num">{PICK_VERSION}</span>
          </span>
        </div>
        <p className="strategy-version-label">
          {t(
            '总则：股票池 = 当前范围趋同组成员 · 当日剔除涨停 · 入选次日开盘买入、再次日收盘卖出（T+1 开 → T+2 收，等权复利，起始净值 1）· 次日一字涨停买不进 / 缺 K 线 / 未到 = 待定不计|Framework: pool = twin-group members in the active scope · limit-up excluded today · buy at next open, sell at the following close (T+1 open → T+2 close, equal weight, NAV from 1) · one-word limit-up / missing bars / pending = excluded'
          )}
        </p>
        <div className="strategy-table-wrap">
          <table className="strategy-table wrap strategy-params-table">
            <thead>
              <tr>
                <th>{t('阶段|Stage')}</th>
                <th>{t('名称|Name')}</th>
                <th>{t('说明|Description')}</th>
                <th className="num">{t('参数|Value')}</th>
              </tr>
            </thead>
            <tbody>
              {/* 三阶段（用户 12-19 定）：买入 = 什么信号选中 / 持仓 = 什么信号决定不卖 / 卖出 = 什么信号决策卖出 */}
              <tr>
                <td className="stage" rowSpan={6}>
                  <span className="strategy-tag tp">{t('买入|Buy')}</span>
                </td>
                <td>{t('股票池|Pool')}</td>
                <td className="desc">
                  {t('当前范围的趋同组成员，随顶部范围切换|Twin-group members in the active scope')}
                </td>
                <td className="num">{scopeLabel}</td>
              </tr>
              <tr>
                <td>{t('当日剔除涨停|Limit-up excluded')}</td>
                <td className="desc">
                  {t('主板 ≥9.8% / 双创 ≥19.8% / 北交所 ≥29.8% 当日不入选|Not selectable on the day (limit-up)')}
                </td>
                <td className="num">{t('固定|fixed')}</td>
              </tr>
              <tr>
                <td>{t('今日涨幅区间|Today change band')}</td>
                <td className="desc">
                  {t(
                    '入选日收盘涨幅落在区间内：强势但未接近涨停（样本内 7~9.8% 次日为负、0~3% 无动量）|Close change on the pick day within the band: strong but not near limit-up (7~9.8% was negative next day in-sample, 0~3% had no momentum)'
                  )}
                </td>
                <td className="num">
                  {PICK_RULES.closeMin}% ~ &lt;{PICK_RULES.closeMax}%
                </td>
              </tr>
              <tr>
                <td>{t('所属组规模|Group size')}</td>
                <td className="desc">
                  {t(
                    '所属趋同组只数在区间内：有共识但不拥挤（样本内 ≥11 只大组与 3~5 只小组次日偏弱）|Members of the twin group within the band: consensus without crowding (groups ≥11 or 3~5 were weaker next day in-sample)'
                  )}
                </td>
                <td className="num">
                  {PICK_RULES.groupMin} ~ {PICK_RULES.groupMax}
                  {t('只|')}
                </td>
              </tr>
              <tr>
                <td>{t('排序 / 选取|Ranking / picks')}</td>
                <td className="desc">
                  {t(
                    '贴近 5%（|涨幅 − 5| 越小越前）→ 组规模贴近 8 只 → 代码；拟合得分 = 100 − |涨幅 − 5| × 10 − |组只数 − 8| × 5|closest to 5% change → group size closest to 8 → code; fit score = 100 − |change − 5| × 10 − |size − 8| × 5'
                  )}
                </td>
                <td className="num">{t(`前 ${PICK_RULES.topN}|top ${PICK_RULES.topN}`)}</td>
              </tr>
              <tr>
                <td>{t('买入成交|Fill')}</td>
                <td className="desc">
                  {t(
                    '入选次日开盘买入（T+1 open）；次日一字涨停买不进则放弃。入组天数 / 均涨幅 / 缠论位置随入选记录，不作信号|Buy at next open (T+1); skipped if one-word limit-up. Grouped days / avg change / Chan pivot position are recorded with each pick, not signals'
                  )}
                </td>
                <td className="num">{t('T+1 开盘|T+1 open')}</td>
              </tr>
              <tr>
                <td className="stage" rowSpan={2}>
                  <span className="strategy-tag be">{t('持仓|Hold')}</span>
                </td>
                <td>{t('持有期|Holding period')}</td>
                <td className="desc">
                  {t(
                    '买入后固定持有 1 个交易日：T+1 开盘买入 → T+2 收盘卖出|Hold for exactly one trading day: T+1 open → T+2 close'
                  )}
                </td>
                <td className="num">{t('1 个交易日|1 day')}</td>
              </tr>
              <tr>
                <td>{t('不卖信号|No-sell rule')}</td>
                <td className="desc">
                  {t(
                    '持有期内不看日内波动：不设止损 / 止盈（样本内止损 3~4% 被噪声打穿 13/30，同日双触发歧义大），任何盘中涨跌都不触发卖出|No stop-loss or take-profit intraday (3~4% stops were hit by noise 13/30 in-sample); no intraday move triggers a sell'
                  )}
                </td>
                <td className="num">{t('无止损 / 止盈|none')}</td>
              </tr>
              <tr>
                <td className="stage" rowSpan={2}>
                  <span className="strategy-tag sell">{t('卖出|Sell')}</span>
                </td>
                <td>{t('卖出信号|Sell signal')}</td>
                <td className="desc">
                  {t(
                    '唯一卖出信号 = 到期时间：T+2 收盘价卖出；无技术形态 / 跌破 / 背离卖出|The only sell signal is time: sell at the T+2 close; no pattern, breakdown or divergence exits'
                  )}
                </td>
                <td className="num">{t('T+2 收盘|T+2 close')}</td>
              </tr>
              <tr>
                <td>{t('不计|Excluded')}</td>
                <td className="desc">
                  {t(
                    '缺 K 线 / T+2 未到 的入选记为待定，不参与当日收益|Missing bars / T+2 not yet stored are excluded from the day return'
                  )}
                </td>
                <td className="num">{t('待定|pending')}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* 卡 C · 持仓 / 成交记录（交易页记录卡范式 §3.11，用户 12-19「加一个持仓吧」）：.trade-tabs 双标签——持仓 = 已按 T+1 开买入、未到 T+2 收卖出的入选（现价 15s 轮询行情）；
          成交记录 = 最近 FILL_DAYS 个回测日已到 T+1 的入选、新→旧，当前看板日期的行高亮；桌面 .trade-table 宽表 + 移动端 .trade-list 回执票据；
          不用 .trade-records（其移动端规则去卡壳并让位交易坞，仅限交易页）；标的整格深链 /dashboard */}
      <section className="trade-card radar-picks" aria-label={t('持仓 · 成交记录|Positions · trades')}>
        <div className="radar-picks-head">
          {/* 移动端（§3.11）：滑块式分段（.tabs-thumb 平移），桌面为常规标签按钮 */}
          <div className={`trade-tabs${pickTab === 'trades' ? ' trades' : ''}`}>
            <span className="tabs-thumb" aria-hidden="true" />
            <button
              type="button"
              className={`tb-btn${pickTab === 'positions' ? ' active' : ''}`}
              onClick={() => setPickTab('positions')}
            >
              {t('持仓|Positions')}(<span className="num">{positions.length}</span>)
            </button>
            <button
              type="button"
              className={`tb-btn${pickTab === 'trades' ? ' active' : ''}`}
              onClick={() => setPickTab('trades')}
            >
              {t('成交记录|Trades')}(<span className="num">{legs.length}</span>)
            </button>
          </div>
          <span className="radar-picks-date num">
            {t(`最近 ${FILL_DAYS} 个交易日|Last ${FILL_DAYS} trading days`)}
            {selDay == null ? ` · ${t('回填中|backfilling')}` : null}
          </span>
        </div>
        {pickTab === 'positions' ? (
          positions.length > 0 ? (
            <>
              <div className="trade-table-wrap">
                <table className="trade-table">
                  <thead>
                    <tr>
                      <th className="txt-left">{t('标的|Symbol')}</th>
                      <th className="num">{t('成本价 T+1 开|Cost T+1 open')}</th>
                      <th className="num">{t('现价|Price')}</th>
                      <th className="num">{t('浮动盈亏|P&L')}</th>
                      <th className="txt-left">{t('入选日|Pick day')}</th>
                      <th className="txt-left">{t('标签|Tag')}</th>
                      <th className="num">{t('组|Group')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {positionRows.map(({ p, date, entry, price, priceClass, pnlPct }) => (
                      <tr key={p.code}>
                        <td className="txt-left">{pickSymbol(t, p)}</td>
                        <td className="num">{entry.toFixed(2)}</td>
                        <td className={`num ${priceClass}`}>{price.toFixed(2)}</td>
                        <td className={`num ${pnlClass(pnlPct)}`}>{pct(pnlPct)}</td>
                        <td className="txt-left">
                          <span className="num">{date}</span>
                        </td>
                        <td className="txt-left">{p.tag ?? '-'}</td>
                        <td className="num">
                          #{p.group + 1}({p.size})
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {/* 移动端（§3.11）：回执票据——持仓戳记 + 名称 / 代码 | 浮动盈亏大数 + 入选日；统计带 成本价 / 现价 / 组 */}
              <div className="trade-list">
                {positionRows.map(({ p, date, entry, price, priceClass, pnlPct }) => (
                  <div className="list-item" key={p.code}>
                    <div className="list-head">
                      <div className="list-id">
                        <span className="cell-name">
                          <span className="list-side up">{t('持仓|Holding')}</span>
                          {p.name}
                        </span>
                        <span className="cell-code">{p.code}</span>
                      </div>
                      <div className="list-hero">
                        <span className={`list-hero-value num ${pnlClass(pnlPct)}`}>{pct(pnlPct)}</span>
                        <span className="list-hero-sub num">{date}</span>
                      </div>
                    </div>
                    <div className="list-stats">
                      <div className="list-stat">
                        <span className="list-stat-label">{t('成本价|Cost')}</span>
                        <span className="num list-stat-value">{entry.toFixed(2)}</span>
                      </div>
                      <div className="list-stat">
                        <span className="list-stat-label">{t('现价|Price')}</span>
                        <span className={`num list-stat-value ${priceClass}`}>{price.toFixed(2)}</span>
                      </div>
                      <div className="list-stat">
                        <span className="list-stat-label">{t('组|Group')}</span>
                        <span className="num list-stat-value">
                          #{p.group + 1}({p.size})
                        </span>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <PickEmpty
              title={t('暂无持仓|No positions yet')}
              sub={t(
                '入选次日（T+1）开盘买入后显示在这里，T+2 收盘卖出|Shown after the T+1 open fill, sold at the T+2 close'
              )}
            />
          )
        ) : legs.length > 0 ? (
          <>
            <div className="trade-table-wrap">
              <table className="trade-table">
                <thead>
                  <tr>
                    <th className="txt-left">{t('时间|Time')}</th>
                    <th className="txt-left">{t('方向|Side')}</th>
                    <th className="txt-left">{t('标的|Symbol')}</th>
                    <th className="txt-left">{t('持仓时间|Held')}</th>
                    <th className="txt-left">{t('标签|Tag')}</th>
                    <th className="num">{t('组|Group')}</th>
                    <th className="num">{t('收益|Return')}</th>
                  </tr>
                </thead>
                <tbody>
                  {/* 列序按用户 12-19 定稿：时间 · 方向 · 标的 · 持仓时间 · 标签 · 组 · 收益；每笔成交一行（与交易页同款：买入行收益 --，卖出行带收益 / 持仓天数） */}
                  {legs.map(({ key, date, side, pickDate, p, held }) => (
                    <tr key={key} className={pickDate === view.date ? 'picked' : undefined}>
                      <td className="txt-left">
                        <span className="num">{date}</span>
                      </td>
                      <td className={`txt-left ${side === 'buy' ? 'up' : 'accent'}`}>
                        {side === 'buy' ? t('买入|Buy') : t('卖出|Sell')}
                      </td>
                      <td className="txt-left">{pickSymbol(t, p)}</td>
                      <td className="txt-left">
                        <span className="num">{heldLabel(t, held)}</span>
                      </td>
                      <td className="txt-left">{p.tag ?? '-'}</td>
                      <td className="num">
                        #{p.group + 1}({p.size})
                      </td>
                      <td className={`num ${side === 'sell' && p.ret != null ? pnlClass(p.ret) : 'flat'}`}>
                        {side === 'sell' && p.ret != null ? pct(p.ret) : '--'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {/* 移动端（§3.11）：回执票据——方向戳记（买入红 / 卖出蓝）+ 名称 / 代码 | 收益大数（买入行 --）+ 时间短日期；统计带 持仓时间 / 入选日 / 标签 / 组 */}
            <div className="trade-list">
              {legs.map(({ key, date, side, pickDate, p, held }) => (
                <div className={`list-item${pickDate === view.date ? ' picked' : ''}`} key={key}>
                  <div className="list-head">
                    <div className="list-id">
                      <span className="cell-name">
                        <span className={`list-side ${side === 'buy' ? 'up' : 'accent'}`}>
                          {side === 'buy' ? t('买入|Buy') : t('卖出|Sell')}
                        </span>
                        {p.name}
                      </span>
                      <span className="cell-code">{p.code}</span>
                    </div>
                    <div className="list-hero">
                      <span
                        className={`list-hero-value num ${side === 'sell' && p.ret != null ? pnlClass(p.ret) : 'flat'}`}
                      >
                        {side === 'sell' && p.ret != null ? pct(p.ret) : '--'}
                      </span>
                      <span className="list-hero-sub num">{mmdd(date)}</span>
                    </div>
                  </div>
                  <div className="list-stats">
                    <div className="list-stat">
                      <span className="list-stat-label">{t('持仓时间|Held')}</span>
                      <span className="num list-stat-value">{heldLabel(t, held)}</span>
                    </div>
                    <div className="list-stat">
                      <span className="list-stat-label">{t('入选日|Pick day')}</span>
                      <span className="num list-stat-value">{pickDate}</span>
                    </div>
                    <div className="list-stat">
                      <span className="list-stat-label">{t('标签|Tag')}</span>
                      <span className="list-stat-value">{p.tag ?? '-'}</span>
                    </div>
                    <div className="list-stat">
                      <span className="list-stat-label">{t('组|Group')}</span>
                      <span className="num list-stat-value">
                        #{p.group + 1}({p.size})
                      </span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : (
          <PickEmpty
            title={days.length === 0 ? t('回测回填中|Backtest backfilling') : t('暂无成交记录|No trades yet')}
            sub={
              days.length === 0
                ? t('稍候自动刷新|Refreshes automatically')
                : t(
                    '入选后 T+1 开盘买入、T+2 收盘卖出结算后显示在这里|Shown after the T+1 open fill is settled at the T+2 close'
                  )
            }
          />
        )}
      </section>

      {/* 卡 D · 资产：账户条 KPI + T+1 净值曲线（十字光标读数、当前看板日期净值点、点击回溯） */}
      <section
        className="trade-card strategy-card strategy-asset radar-pick-asset"
        aria-label={t('策略资产|Strategy asset')}
      >
        {backtest != null ? (
          <>
            <div className="strategy-tape">
              <span className="strategy-tape-cell main">
                <span className="stat-label">{t('累计净值|NAV')}</span>
                <span className="strategy-kpi-main num">{lastDay.nav.toFixed(4)}</span>
                <span className={`strategy-kpi-return num ${pnlClass(backtest.summary.returnPct)}`}>
                  {pct(backtest.summary.returnPct)}
                </span>
              </span>
              <span className="strategy-tape-cell">
                <span className="stat-label">{t('上涨日 / 结算日|Up days / scored')}</span>
                <span className="stat-value num">
                  {backtest.summary.winDays} / {backtest.summary.scoredDays}
                </span>
              </span>
              <span className="strategy-tape-cell">
                <span className="stat-label">{t('盈利只 / 入选只|Winning picks / total')}</span>
                <span className="stat-value num">
                  {backtest.summary.winPicks} / {backtest.summary.scoredPicks}
                </span>
              </span>
              <span className="strategy-tape-cell">
                <span className="stat-label">{t('最大回撤|Max drawdown')}</span>
                <span className="stat-value num">{backtest.summary.maxDrawdown.toFixed(2)}%</span>
              </span>
              <span className="strategy-tape-cell">
                <span className="stat-label">{t('交易日|Trading days')}</span>
                <span className="stat-value num">{String(backtest.days.length)}</span>
              </span>
            </div>
            <div className="strategy-curve">
              <div className="strategy-card-head">
                <span className="strategy-card-title">{t('净值曲线 · T+1 回测|Equity curve · T+1 backtest')}</span>
                <span className="stat-label num">
                  {navLo.toFixed(4)} ~ {navHi.toFixed(4)}
                </span>
              </div>
              <div
                className="strategy-curve-readout"
                title={t('悬停 / 横滑曲线读数，点击回溯到该日|Hover or swipe to read, click to backtrack')}
              >
                {readoutDay != null ? (
                  <>
                    <span className="num strategy-curve-readout-date">{readoutDay.date}</span>
                    <span className="strategy-curve-readout-row">
                      <span className="num">{t(`${readoutDay.picks.length} 只|${readoutDay.picks.length} picks`)}</span>
                      <span className={`num ${readoutDay.dayReturn == null ? 'flat' : pnlClass(readoutDay.dayReturn)}`}>
                        {t('收益|ret')} {readoutDay.dayReturn == null ? t('待定|pending') : pct(readoutDay.dayReturn)}
                      </span>
                      <span className={`num ${pnlClass((readoutDay.nav - 1) * 100)}`}>
                        {t('累计|cum')} {pct((readoutDay.nav - 1) * 100)}
                      </span>
                    </span>
                  </>
                ) : (
                  <span className="strategy-curve-readout-hint">
                    {t('悬停 / 横滑曲线读数 · 点击回溯到该日|Hover or swipe to read · click to backtrack')}
                  </span>
                )}
              </div>
              <svg
                className="strategy-spark"
                viewBox="0 0 600 160"
                preserveAspectRatio="none"
                aria-hidden="true"
                onPointerMove={onPickCurveMove}
                onPointerLeave={() => setPickHover(null)}
                onClick={onPickCurveClick}
              >
                <rect
                  className="strategy-spark-under"
                  x="0"
                  y={baseY.toFixed(1)}
                  width="600"
                  height={(160 - baseY).toFixed(1)}
                />
                <line className="strategy-spark-base" x1="0" x2="600" y1={baseY.toFixed(1)} y2={baseY.toFixed(1)} />
                {days.length > 1 ? <polyline className="strategy-spark-line" points={curvePoints} /> : null}
                {readoutIdx != null ? (
                  <line
                    className="strategy-spark-cross"
                    x1={crossX.toFixed(1)}
                    x2={crossX.toFixed(1)}
                    y1="0"
                    y2="160"
                  />
                ) : null}
                {selIdx >= 0 ? (
                  <circle className="strategy-spark-dot" cx={selPt[0].toFixed(1)} cy={selPt[1].toFixed(1)} r="3.5" />
                ) : null}
                {readoutIdx != null ? (
                  <circle
                    className="strategy-spark-dot hover"
                    cx={crossX.toFixed(1)}
                    cy={readoutPt[1].toFixed(1)}
                    r="4"
                  />
                ) : null}
              </svg>
              <div className="strategy-curve-axis">
                <span className="stat-label num">{days[0]?.date ?? view.date}</span>
                <span className="stat-label num">
                  {backtest.pending > 0
                    ? t(`回测回填中 · 还有 ${backtest.pending} 日|Backfilling · ${backtest.pending} days left`)
                    : `${lastDay.date} · ${t('当前|current')} ${lastDay.nav.toFixed(4)}`}
                </span>
              </div>
            </div>
          </>
        ) : (
          <div className="trade-empty">
            <span className="trade-empty-title">{t('回测暂不可用|Backtest unavailable')}</span>
          </div>
        )}
      </section>

      <section
        className="trade-card radar-twins"
        aria-label={t('走势趋同分组|Trend twin groups')}
        aria-busy={switching}
      >
        <div className="radar-twins-head">
          <h2 className="radar-twins-title">
            {group
              ? t(
                  `趋同组 #${selected.index + 1} · ${group.size} 只 · 均分 ${group.score.toFixed(3)}|Group #${selected.index + 1} · ${group.size} stocks · score ${group.score.toFixed(3)}`
                ) +
                (group.limitCount === group.size ? t(' · 涨停形态| · limit-up') : '') +
                (group.commonTags[0]
                  ? t(
                      ` · ${group.commonTags[0].name}${group.commonTags[0].count < group.size ? ` ${group.commonTags[0].count}/${group.size}` : ''}| · ${group.commonTags[0].name}${group.commonTags[0].count < group.size ? ` ${group.commonTags[0].count}/${group.size}` : ''}`
                    )
                  : '')
              : t('走势趋同分组|Trend twin groups')}
          </h2>
          {/* 原口径说明文案位置（v2.140 移除）：改为下方趋同组共同标签的跨组提及统计 */}
          {tagStats.length > 0 ? (
            <span className="radar-twins-caliber">{t(`出现最多：${tagList}|Most frequent: ${tagList}`)}</span>
          ) : null}
        </div>

        {groups.length > 0 ? (
          <div className="radar-group-grid" role="tablist" aria-label={t('切换趋同组|Switch group')}>
            {groups.map((g, i) => (
              <button
                key={i}
                type="button"
                role="tab"
                aria-selected={i === selected.index}
                className={`radar-group-card${i === selected.index ? ' active' : ''}`}
                onClick={() => onSelectGroup(i)}
              >
                <span className="radar-group-card-head">
                  <span className="radar-group-card-id num">#{i + 1}</span>
                  <span className="num">{t(`${g.size} 只|${g.size}`)}</span>
                  {g.limitCount === g.size ? <span className="radar-limit-tag">{t('涨停|Limit')}</span> : null}
                  <span className={`radar-group-card-close num ${pnlClass(g.avgClose)}`}>{pct(g.avgClose)}</span>
                </span>
                <span className="radar-group-card-meta num">
                  {t('均分|Score')} {g.score.toFixed(3)} · {t('相关|Corr')} {g.corr.toFixed(3)} · {t('振幅|Amp')}{' '}
                  {g.ampMin.toFixed(1)}~{g.ampMax.toFixed(1)}%
                </span>
                {/* 共同标签（v2.140：stock_tags 多对多标签剔除泛化标签后，每股只取一个组内共有标签——共有只数最多者、同数取股内原序靠前；无共有标签的成员回落主概念）：按只数降序平铺前 MAX_GROUP_TAGS 个，其余折为「+N」；全组同标签只显示名称 */}
                {g.commonTags.length > 0 ? (
                  <span className="radar-group-card-concepts">
                    {g.commonTags.slice(0, MAX_GROUP_TAGS).map((c) => (
                      <span key={c.name} className="radar-group-concept-tag">
                        {c.name}
                        {c.count < g.size ? <span className="num"> {c.count}</span> : null}
                      </span>
                    ))}
                    {g.commonTags.length > MAX_GROUP_TAGS ? (
                      <span
                        className="radar-group-concept-tag more"
                        title={(() => {
                          const hidden = g.commonTags.slice(MAX_GROUP_TAGS)
                          const list = hidden.map((c) => `${c.name} ${c.count}`).join(' · ')
                          return t(`其余 ${hidden.length} 个：${list}|Other ${hidden.length}: ${list}`)
                        })()}
                      >
                        <span className="num">+{g.commonTags.length - MAX_GROUP_TAGS}</span>
                      </span>
                    ) : null}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}

        {group ? (
          <>
            <div className="radar-twins-chart">
              <div
                className="strategy-curve-readout"
                title={t('悬停 / 横滑曲线查看分钟取值|Hover or swipe the curve for minute values')}
              >
                {switching ? (
                  <span className="strategy-curve-readout-hint">{t('切换中…|Switching…')}</span>
                ) : hoverValid ? (
                  <>
                    <span className="num strategy-curve-readout-date">{minuteLabel(hoverIdx ?? 0)}</span>
                    <span className="strategy-curve-readout-row">
                      <span className="radar-twins-swatch mean" />
                      <span>{t('组均值|Group avg')}</span>
                      <span className={`num ${pnlClass(hoverMean)}`}>{pct(hoverMean)}</span>
                    </span>
                    <span className="strategy-curve-readout-row">
                      <span>{t('组区间|Range')}</span>
                      <span className={`num ${pnlClass(hoverLo)}`}>{pct(hoverLo)}</span>
                      <span>{t('至|to')}</span>
                      <span className={`num ${pnlClass(hoverHi)}`}>{pct(hoverHi)}</span>
                    </span>
                    <span className="strategy-curve-readout-row">
                      <span className="radar-twins-swatch mkt" />
                      <span>{t('全市场|Market')}</span>
                      <span className={`num ${pnlClass(market[hoverIdx ?? 0] ?? 0)}`}>
                        {pct(market[hoverIdx ?? 0] ?? 0)}
                      </span>
                    </span>
                  </>
                ) : (
                  <span className="strategy-curve-readout-hint">
                    {t('悬停 / 横滑曲线查看分钟取值|Hover or swipe the curve for minute values')}
                  </span>
                )}
              </div>
              <svg
                className="radar-twins-svg"
                viewBox="0 0 600 200"
                preserveAspectRatio="none"
                aria-hidden="true"
                onPointerMove={onCurveMove}
                onPointerLeave={() => setHoverIdx(null)}
              >
                <line className="radar-twins-zero" x1="0" x2="600" y1={zeroY.toFixed(1)} y2={zeroY.toFixed(1)} />
                <polyline className="radar-twin-mkt" points={toPoints(market)} />
                {lines.map((m) => (
                  <polyline key={m.code} className="radar-twin-line" points={toPoints(m.s)} />
                ))}
                <polyline className="radar-twin-mean" points={toPoints(meanCurve)} />
                {hoverValid && !switching ? (
                  <>
                    <line
                      className="strategy-spark-cross"
                      x1={hoverX.toFixed(1)}
                      x2={hoverX.toFixed(1)}
                      y1="0"
                      y2="200"
                    />
                    <circle
                      className="strategy-spark-dot hover"
                      cx={hoverX.toFixed(1)}
                      cy={pt(hoverIdx ?? 0, hoverMean)[1].toFixed(1)}
                      r="4"
                    />
                  </>
                ) : null}
              </svg>
              <div className="radar-twins-axis">
                <span className="stat-label num">{t('09:30 开盘|09:30 open')}</span>
                <span className="stat-label num">{t('11:30 / 13:00 午间|11:30 / 13:00 noon')}</span>
                <span className="stat-label num">
                  {t('15:00 收盘|15:00 close')} · {lo}% ~ +{hi}%
                </span>
              </div>
              <div className="radar-twins-legend">
                <span className="radar-twins-legend-item">
                  <span className="radar-twins-swatch" />
                  <span>
                    {curves.length > MAX_LINES
                      ? t(
                          `个股 ${curves.length} 只（图示前 ${MAX_LINES}）|${curves.length} stocks (first ${MAX_LINES} drawn)`
                        )
                      : t(`个股 ×${curves.length}|Stocks ×${curves.length}`)}
                  </span>
                </span>
                <span className="radar-twins-legend-item">
                  <span className="radar-twins-swatch mean" />
                  <span>{t('组均值|Group avg')}</span>
                </span>
                <span className="radar-twins-legend-item">
                  <span className="radar-twins-swatch mkt" />
                  <span>{t('全市场均值|Market avg')}</span>
                </span>
                <span className="radar-twins-legend-item num">
                  {t('振幅|Amp')} {group.ampMin.toFixed(1)}% ~ {group.ampMax.toFixed(1)}% · {t('均收|Avg close')}{' '}
                  <span className={pnlClass(group.avgClose)}>{pct(group.avgClose)}</span> · {t('上涨|Up')}{' '}
                  {group.upCount}/{group.size}
                </span>
              </div>
            </div>
            {renderTickets(curves)}
          </>
        ) : (
          <div className="trade-empty">
            <span className="trade-empty-title">{t('当前范围内没有成组的趋同走势|No twin groups in this scope')}</span>
            <span className="trade-empty-sub">
              {t('试试放宽相似度门槛或切换范围|Try a looser similarity threshold or another scope')}
            </span>
          </div>
        )}
      </section>
    </>
  )
}
