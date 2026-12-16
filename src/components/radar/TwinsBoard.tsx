'use client'

import Link from 'next/link'
import { useMemo, useState } from 'react'
import { useLocale } from '@/components/terminal/useLocale'
import { guessCnMarket } from '@/lib/chart/utils'
import { boardOf, type CardBoard } from '@/lib/concept-cards'
import { minuteLabel, type TwinGroup } from '@/lib/radar/twins'

const BOARD_LABEL: Record<CardBoard, string> = {
  'sh-main': '沪主板|SH Main',
  'sz-main': '深主板|SZ Main',
  gem: '创业板|ChiNext',
  star: '科创板|STAR',
  bse: '北交所|BSE'
}

/** 迷你分时（120×44 viewBox）：零轴虚线 + 涨跌幅折线 + 线下淡色衬底；纵轴含 0 基准 */
const sparkOf = (s: number[]): { line: string; area: string; base: number } => {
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
  return { line, area, base: y(0) }
}

/** 选股雷达 · 走势趋同：统计带 + 分钟曲线叠加图（十字光标取值）+ 成员表 */
export default function TwinsBoard({ group }: { group: TwinGroup }) {
  const { t } = useLocale()
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const { members, market, length } = group

  const pct = (x: number): string => `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`
  const pnlClass = (x: number): string => (x > 0 ? 'up' : x < 0 ? 'down' : 'flat')

  // 纵轴量程：成员 + 全市场均值曲线的极值取整刻度（含 0 基准）
  const [lo, hi] = useMemo((): [number, number] => {
    let min = Math.min(0, ...market)
    let max = Math.max(0, ...market)
    for (const m of members) {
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
  }, [members, market])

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
  const meanAt = (i: number): number => members.reduce((acc, m) => acc + (m.s[i] ?? 0), 0) / Math.max(1, members.length)
  const meanCurve = Array.from({ length }, (_, i) => meanAt(i))
  const rangeAt = (i: number): [number, number] => {
    let min = Infinity
    let max = -Infinity
    for (const m of members) {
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

  const th = group.thresholds
  const caliber = t(
    `相似度 = 曲线相关 × 振幅比 · 候选池：收盘上涨且 振幅≥${th.ampMin}% / 5分钟涨跌≥${th.fastMin}% / 量比≥${th.volRatioMin} 倍 任一|Similarity = curve correlation × amplitude ratio · pool: closed up with amplitude ≥${th.ampMin}% / 5-min move ≥${th.fastMin}% / volume ratio ≥${th.volRatioMin}x (any)`
  )

  return (
    <>
      <section className="trade-card screen-overview radar-twins-overview" aria-label={t('数据总览|Overview')}>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('异动池|Abnormal pool')}</span>
          <span className="screen-stat-v num">{group.poolSize}</span>
        </div>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('组内得分|Group score')}</span>
          <span className="screen-stat-v num">{group.score.toFixed(3)}</span>
        </div>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('曲线相关 均值 / 最低|Correlation avg / min')}</span>
          <span className="screen-stat-v num">
            {group.corr.toFixed(3)} / {group.minCorr.toFixed(3)}
          </span>
        </div>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('振幅区间|Amplitude range')}</span>
          <span className="screen-stat-v num">
            {group.ampMin.toFixed(1)}% ~ {group.ampMax.toFixed(1)}%
          </span>
        </div>
        <div className="screen-stat">
          <span className="screen-stat-k">{t('平均收盘|Avg close')}</span>
          <span className={`screen-stat-v num ${pnlClass(group.avgClose)}`}>{pct(group.avgClose)}</span>
        </div>
      </section>

      <section className="trade-card radar-twins" aria-label={t('走势趋同|Trend twins')}>
        <div className="radar-twins-head">
          <span className="radar-twins-title">
            {t(`走势趋同 Top ${members.length}|Trend twins top ${members.length}`)}
            <span className="screen-hit-count num">{t(`${group.universeSize} 只中选|of ${group.universeSize}`)}</span>
          </span>
          <span className="radar-twins-caliber">{caliber}</span>
        </div>

        <div className="radar-twins-chart">
          <div
            className="strategy-curve-readout"
            title={t('悬停 / 横滑曲线查看分钟取值|Hover or swipe the curve for minute values')}
          >
            {hoverValid ? (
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
            {members.map((m) => (
              <polyline key={m.code} className="radar-twin-line" points={toPoints(m.s)} />
            ))}
            <polyline className="radar-twin-mean" points={toPoints(meanCurve)} />
            {hoverValid ? (
              <>
                <line className="strategy-spark-cross" x1={hoverX.toFixed(1)} x2={hoverX.toFixed(1)} y1="0" y2="200" />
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
              <span>{t(`个股 ×${members.length}|Stocks ×${members.length}`)}</span>
            </span>
            <span className="radar-twins-legend-item">
              <span className="radar-twins-swatch mean" />
              <span>{t('组均值|Group avg')}</span>
            </span>
            <span className="radar-twins-legend-item">
              <span className="radar-twins-swatch mkt" />
              <span>{t('全市场均值|Market avg')}</span>
            </span>
          </div>
        </div>

        <div className="radar-twins-list" aria-label={t('趋同成员|Twin members')}>
          {members.map((m) => {
            const spark = sparkOf(m.s)
            const board = boardOf(m.code)
            const up = m.close >= 0
            return (
              <Link
                key={m.code}
                className="radar-twin-ticket"
                href={`/dashboard?symbol=${guessCnMarket(m.code)}${m.code}`}
                title={t(`${m.name} ${m.code} · 点击打开行情|Open quote`)}
              >
                <div className="radar-twin-id">
                  <span className="radar-twin-name">{m.name}</span>
                  <span className="radar-twin-sub">
                    <span className={`cc-board cc-board-${board}`}>{t(BOARD_LABEL[board])}</span>
                    <span className="num radar-twin-code">{m.code}</span>
                  </span>
                </div>
                <svg className="radar-twin-spark" viewBox="0 0 120 44" preserveAspectRatio="none" aria-hidden="true">
                  <line
                    className="radar-twin-spark-base"
                    x1="0"
                    x2="120"
                    y1={spark.base.toFixed(1)}
                    y2={spark.base.toFixed(1)}
                  />
                  <path className={`radar-twin-spark-area${up ? '' : ' neg'}`} d={spark.area} />
                  <polyline className={`radar-twin-spark-line${up ? '' : ' neg'}`} points={spark.line} />
                </svg>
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
                    {t('5分拉升|5-min')} <span className={`num ${pnlClass(m.maxUp)}`}>{pct(m.maxUp)}</span>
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
          })}
        </div>
      </section>
    </>
  )
}
