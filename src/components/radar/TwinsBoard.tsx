'use client'

import Link from 'next/link'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale } from '@/components/terminal/useLocale'
import { guessCnMarket } from '@/lib/chart/utils'
import { boardOf, type CardBoard } from '@/lib/concept-cards'
import { conceptMentionStats, minuteLabel, type RadarTwinsView, type TwinMemberCurve } from '@/lib/radar/twins'

const BOARD_LABEL: Record<CardBoard, string> = {
  'sh-main': '沪主板|SH Main',
  'sz-main': '深主板|SZ Main',
  gem: '创业板|ChiNext',
  star: '科创板|STAR',
  bse: '北交所|BSE'
}

/** 叠加图最多绘制的个股曲线数（组均值仍用全部成员计算） */
const MAX_LINES = 50

/** 概念提及统计只展示提及最多的前 N 个概念（用户 12-16 定档 9） */
const TOP_CONCEPTS = 9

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
}

/** 选股雷达 · 走势趋同分组：统计带 + 概念提及统计 + 组切换网格卡片（概念标签全量平铺）+ 选中组分钟曲线叠加图（十字光标取值）+ 成员票据 */
export default function TwinsBoard({ view, switching, onSelectGroup }: Props) {
  const { t } = useLocale()
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const { market, length, groups, selected } = view
  const group = selected.index >= 0 ? groups[selected.index] : undefined
  const curves = selected.members

  const grouped = groups.reduce((acc, g) => acc + g.size, 0)
  const coverage = view.poolSize > 0 ? Math.round((grouped / view.poolSize) * 100) : 0
  /** 概念提及统计（跨组汇总下方全部趋同组的概念分布）：按只数 → 提及组数降序，只取前 TOP_CONCEPTS 个 */
  const conceptStats = useMemo(() => conceptMentionStats(groups).slice(0, TOP_CONCEPTS), [groups])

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

  const th = view.thresholds
  const r = view.rules
  const b = view.benchmark
  const abnormalRule = t(
    `异动（对标大盘，残差 = 个股 − 全市场均值）任一：残差振幅 ≥ ${th.ampFactor}× 中位数（今日 ≈ ${b.ampCutoff.toFixed(2)}%）/ 残差 5 分钟涨跌 ≥ ${th.fastMin}% / 超额收盘 ≥ ${th.excessMin}% / 量比 ≥ ${th.volRatioMin} 倍|abnormal vs market (residual = stock − market mean), any: residual amplitude ≥ ${th.ampFactor}× median (today ≈ ${b.ampCutoff.toFixed(2)}%) / residual 5-min move ≥ ${th.fastMin}% / excess close ≥ ${th.excessMin}% / volume ratio ≥ ${th.volRatioMin}x`
  )
  const scopeLabel = {
    'abnormal-up': t(`收盘上涨且异动|closed up and abnormal`),
    'abnormal-down': t(`收盘下跌且异动|closed down and abnormal`),
    all: t('全部有效曲线|all stocks')
  }[view.scope]
  const caliber = t(
    `相似度 = 最佳时移相关 × 振幅因子（封板股单独成族、族内不乘振幅因子）· 入组：平均连接层次聚类在组均距 ≤ ${r.tau.toFixed(2)} 处切树，回填 ≥ ${(r.tau - 0.05).toFixed(2)}，成员最低 ≥ ${(r.tau - 0.15).toFixed(2)} · ${r.minSize}~${r.maxSize} 只成组 · 组与成员按涨幅降序 · 候选池：${scopeLabel}${view.scope === 'all' ? '' : `，${abnormalRule}`}|similarity = best-lag correlation × amplitude factor (limit-up stocks form their own family without the factor) · average-linkage cut at ${r.tau.toFixed(2)}, backfill ≥ ${(r.tau - 0.05).toFixed(2)}, member min ≥ ${(r.tau - 0.15).toFixed(2)} · groups of ${r.minSize}~${r.maxSize} · groups & members sorted by change · pool: ${scopeLabel}${view.scope === 'all' ? '' : `, ${abnormalRule}`}`
  )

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

      {/* 概念提及统计：汇总下方趋同组卡片的概念标签，按只数排序只看前 9 个概念（无组时不渲染） */}
      {conceptStats.length > 0 ? (
        <section className="trade-card radar-concepts" aria-label={t('概念提及统计|Concept mentions')}>
          <div className="radar-twins-head">
            <h2 className="radar-twins-title">
              {t(
                `概念提及统计 · 只数最多的前 ${conceptStats.length} 个概念|Concept mentions · top ${conceptStats.length} by stocks`
              )}
            </h2>
            <span className="radar-twins-caliber">
              {t('按只数降序，同数按提及组数 · 一股一概念|By stocks, then groups mentioning · one concept per stock')}
            </span>
          </div>
          <div className="radar-concept-stats">
            {conceptStats.map((c) => (
              <span key={c.name} className="radar-concept-stat">
                {c.name}
                <span className="num radar-concept-stat-num">
                  {t(`${c.groups} 组 · ${c.stocks} 只|${c.groups} grp · ${c.stocks} stk`)}
                </span>
              </span>
            ))}
          </div>
        </section>
      ) : null}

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
                (group.concepts[0]
                  ? t(
                      ` · ${group.concepts[0].name}${group.concepts[0].count < group.size ? ` ${group.concepts[0].count}/${group.size}` : ''}| · ${group.concepts[0].name}${group.concepts[0].count < group.size ? ` ${group.concepts[0].count}/${group.size}` : ''}`
                    )
                  : '')
              : t('走势趋同分组|Trend twin groups')}
          </h2>
          <span className="radar-twins-caliber">{caliber}</span>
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
                {/* 概念标签（一股一概念）：全部概念按只数降序平铺；全组同概念只显示名称 */}
                {g.concepts.length > 0 ? (
                  <span className="radar-group-card-concepts">
                    {g.concepts.map((c) => (
                      <span key={c.name} className="radar-group-concept-tag">
                        {c.name}
                        {c.count < g.size ? <span className="num"> {c.count}</span> : null}
                      </span>
                    ))}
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
