'use client'

import Link from 'next/link'
import { useCallback, useMemo, useState } from 'react'
import ThemeToggle from '@/components/terminal/ThemeToggle'
import { useLocale } from '@/components/terminal/useLocale'
import { fetchRadarRequest } from '@/lib/chart/api'
import {
  filterRadarRows,
  radarFirstDir,
  radarSignalKinds,
  sortRadarRows,
  type RadarFilter,
  type RadarSort,
  type RadarSortKey
} from '@/lib/radar/radar'
import type { RadarData, RadarFetchResult, RadarRow, RadarSignalKind } from '@/lib/radar/types'

/** 选股雷达：按交易日扫描全市场启用股的触发信号（B 点 / 半年新高 / 涨停 / 策略候选），
    工具栏日期回溯（‹ 日期 › / 回到最新），统计带 + 信号筛选 chips + 搜索 + 排序宽表（移动端票据列表）。 */

const fmtPct = (x: number): string => `${x > 0 ? '+' : ''}${x.toFixed(2)}%`
const fmtPrice = (v: number): string => v.toFixed(2)
const fmtNum = (x: number | undefined): string => (x == null ? '--' : `${Number(x.toFixed(2))}`)
const dirClass = (v: number): string => (v === 0 ? '' : v > 0 ? 'up' : 'down')

/** 信号标签：种类 → 双语文案 + 语义色类（候选 = 买入红实底，B 点 = 红淡底，新高 = 暖琥珀淡底，涨停 = 中性描边） */
const SIGNAL_TAG: Record<RadarSignalKind, { label: string; cls: string }> = {
  candidate: { label: '策略候选|Candidate', cls: 'candidate' },
  bpoint: { label: 'B点|B point', cls: 'bpoint' },
  newhigh: { label: '新高|6M high', cls: 'newhigh' },
  limitup: { label: '涨停|Limit-up', cls: 'limitup' }
}

const FILTERS: Array<{ value: RadarFilter; label: string }> = [
  { value: 'all', label: '全部|All' },
  { value: 'candidate', label: '策略候选|Candidate' },
  { value: 'bpoint', label: 'B点|B point' },
  { value: 'newhigh', label: '新高|6M high' },
  { value: 'limitup', label: '涨停|Limit-up' }
]

const TagList = ({ row, t }: { row: RadarRow; t: (s: string) => string }) => (
  <span className="radar-tags">
    {radarSignalKinds(row).map((k) => (
      <span key={k} className={`radar-tag ${SIGNAL_TAG[k].cls}`}>
        {t(SIGNAL_TAG[k].label)}
      </span>
    ))}
  </span>
)

export default function RadarCenter({
  initialDate,
  initial,
  initialError
}: {
  initialDate: string | null
  initial: RadarFetchResult
  initialError: string | null
}) {
  const { t } = useLocale()
  const [radar, setRadar] = useState<RadarData | null>(initial.ok ? initial.data : null)
  const [dateDraft, setDateDraft] = useState<string>(initial.ok ? initial.data.meta.date : (initialDate ?? ''))
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(initialError)
  const [filter, setFilter] = useState<RadarFilter>('all')
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<RadarSort>(null)

  /** 加载某交易日雷达（null = 最新日）；成功后同步 ?date= 深链（最新日省略参数），失败保留当前数据并给行内提示 */
  const load = useCallback(
    async (nextDate: string | null, refresh = false) => {
      if (loading) {
        return
      }
      setLoading(true)
      setError(null)
      const result = await fetchRadarRequest(nextDate, refresh)
      if (result.ok) {
        setRadar(result.data)
        setDateDraft(result.data.meta.date)
        const qs = result.data.meta.next == null ? '' : `?date=${result.data.meta.date}`
        window.history.replaceState(null, '', qs !== '' ? qs : window.location.pathname)
      } else {
        setError(t(result.message))
        setDateDraft(radar?.meta.date ?? '')
      }
      setLoading(false)
    },
    [loading, radar, t]
  )

  const toggleTheme = (): void => {
    const root = document.getElementById('app')
    const next = !(root?.classList.contains('dark') ?? false)
    root?.classList.add('theme-switching')
    root?.classList.toggle('dark', next)
    window.setTimeout(() => root?.classList.remove('theme-switching'), 50)
  }

  const filtered = useMemo(
    () => sortRadarRows(filterRadarRows(radar?.rows ?? [], filter, q), sort),
    [radar, filter, q, sort]
  )

  const toggleSort = (key: RadarSortKey): void =>
    setSort((prev) => {
      const first = radarFirstDir(key)
      if (prev == null || prev.key !== key) {
        return { key, dir: first }
      }
      return prev.dir === first ? { key, dir: first === 'desc' ? 'asc' : 'desc' } : null
    })

  const thSort = (key: RadarSortKey, title: string, hint: string) => {
    const dir = sort != null && sort.key === key ? sort.dir : null
    return (
      <th
        className="screen-sortable"
        scope="col"
        aria-sort={dir == null ? 'none' : dir === 'desc' ? 'descending' : 'ascending'}
        title={`${t(hint)} · ${t('点击排序：首击默认方向 → 反向 → 默认排序|Click to sort: default dir → reverse → default order')}`}
        tabIndex={0}
        onClick={() => toggleSort(key)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            toggleSort(key)
          }
        }}
      >
        {t(title)}
        {dir == null ? '' : dir === 'desc' ? ' ↓' : ' ↑'}
      </th>
    )
  }

  const meta = radar?.meta ?? null
  const isLatest = meta != null && meta.next == null
  const navDisabled = loading || meta == null

  const deck: Array<{ label: string; value: number }> = meta
    ? [
        { label: t('扫描股票|Scanned'), value: meta.stocks },
        { label: t('B 点|B points'), value: meta.bPoint },
        { label: t('半年新高|6M highs'), value: meta.newHigh },
        { label: t('涨停|Limit-ups'), value: meta.limitUp },
        { label: t('策略候选|Candidates'), value: meta.candidate },
        { label: t('命中合计|Total hits'), value: radar!.rows.length }
      ]
    : []

  return (
    <div className="screener-page radar-page">
      <div className="screener-scroll">
        <div className="toolbar screener-toolbar">
          <div className="toolbar-item">
            <span className="home-brand">{t('选股雷达|Stock Radar')}</span>
          </div>
          <ThemeToggle t={t} onToggle={toggleTheme} />
        </div>

        <div className="screener-main">
          <div className="screen-tabs-row">
            <div className="screen-meta radar-meta">
              <button
                type="button"
                className="tb-btn radar-nav"
                aria-label={t('上一交易日|Previous trading day')}
                title={t('上一交易日|Previous trading day')}
                disabled={navDisabled || meta.prev == null}
                onClick={() => void load(meta?.prev ?? null)}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M15 5l-7 7 7 7" />
                </svg>
              </button>
              <input
                type="date"
                className="radar-date num"
                aria-label={t('雷达交易日|Radar date')}
                title={t('选择交易日回溯（最新日为止）|Pick a trading day to backtrack (up to latest)')}
                max={meta?.latest}
                value={dateDraft}
                disabled={loading}
                onChange={(e) => {
                  const v = e.target.value
                  setDateDraft(v)
                  if (v !== '') {
                    void load(v)
                  }
                }}
              />
              <button
                type="button"
                className="tb-btn radar-nav"
                aria-label={t('下一交易日|Next trading day')}
                title={t('下一交易日|Next trading day')}
                disabled={navDisabled || meta?.next == null}
                onClick={() => void load(meta?.next ?? null)}
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M9 5l7 7-7 7" />
                </svg>
              </button>
              {!isLatest && meta != null && (
                <button type="button" className="tb-btn" disabled={loading} onClick={() => void load(null)}>
                  {t('回到最新|Back to latest')}
                </button>
              )}
              {meta != null && (
                <span className="screen-date-badge num" title={meta.versionLabel}>
                  {t(`口径|Caliber`)} {meta.version}
                </span>
              )}
              {isLatest && (
                <button type="button" className="tb-btn" disabled={loading} onClick={() => void load(null, true)}>
                  {loading ? t('刷新中…|Refreshing…') : t('刷新|Refresh')}
                </button>
              )}
            </div>
          </div>

          {error != null && (
            <div className="radar-date-error" role="alert">
              {error}
            </div>
          )}

          {radar != null ? (
            <>
              <section className="trade-card screen-overview" aria-label={t('数据总览|Overview')}>
                {deck.map((d) => (
                  <div key={d.label} className="screen-stat">
                    <span className="screen-stat-k">{d.label}</span>
                    <span className="screen-stat-v num">{d.value.toLocaleString()}</span>
                  </div>
                ))}
              </section>

              <section className="screen-leaders radar-leaders" aria-label={t('信号扫描|Signal scan')}>
                <div className="market-card-head screen-leaders-head">
                  <span className="market-card-title">
                    {t('信号扫描|Signal scan')}
                    <span className="screen-hit-count num">{`${filtered.length} / ${radar.rows.length}`}</span>
                    {sort != null && <span className="market-card-sub num">{t('已排序|Sorted')}</span>}
                  </span>
                  <span className="market-card-sub">
                    {t(
                      '当前执行策略版本口径：B 点 = B/S 成对买入信号 · 候选 = B 点 + 涨幅带 + 所属概念日榜前 N 且周榜连升 · 新高 = 最高价创 120 日新高 · 涨停 = 达板别上限|Active strategy caliber: B = paired buy signal · candidate = B + pct band + concept in day top N with rising weekly rank · high = 120-bar high · limit = board limit'
                    )}
                  </span>
                </div>
                <div className="screen-filters">
                  <div className="period-group" role="group" aria-label={t('信号类型|Signal type')}>
                    {FILTERS.map((f) => (
                      <button
                        key={f.value}
                        type="button"
                        className={`tb-btn${filter === f.value ? ' active' : ''}`}
                        aria-pressed={filter === f.value}
                        onClick={() => setFilter(f.value)}
                      >
                        {t(f.label)}
                      </button>
                    ))}
                  </div>
                  <input
                    type="search"
                    className="screen-search"
                    placeholder={t('搜索代码 / 名称 / 概念|Search code / name / concept')}
                    value={q}
                    aria-label={t('搜索信号股|Search signal stocks')}
                    onChange={(e) => setQ(e.target.value)}
                  />
                  {(filter !== 'all' || q !== '' || sort != null) && (
                    <button
                      type="button"
                      className="tb-btn"
                      onClick={() => {
                        setFilter('all')
                        setQ('')
                        setSort(null)
                      }}
                    >
                      {t('清除筛选|Clear')}
                    </button>
                  )}
                </div>

                {radar.rows.length === 0 ? (
                  <div className="trade-empty">
                    <span className="trade-empty-title">{t('当日无触发信号|No signals on this day')}</span>
                    <span className="trade-empty-sub">
                      {t(
                        '全市场启用股无 B 点 / 新高 / 涨停，可切换日期回溯|No B point, new high or limit-up among enabled stocks; pick another day'
                      )}
                    </span>
                  </div>
                ) : filtered.length === 0 ? (
                  <div className="trade-empty">
                    <span className="trade-empty-title">{t('当前筛选条件下无记录|No records match')}</span>
                    <span className="trade-empty-sub">
                      {t('换个信号类型或搜索词|Try another signal type or keyword')}
                    </span>
                  </div>
                ) : (
                  <>
                    <div className="trade-table-wrap screen-leaders-wrap">
                      <table className="trade-table">
                        <thead>
                          <tr>
                            <th className="txt-left">{t('信号|Signals')}</th>
                            <th className="txt-left">{t('标的|Stock')}</th>
                            <th className="txt-left">{t('概念|Concept')}</th>
                            {thSort(
                              'dayRank',
                              '日榜|Day rank',
                              '所属概念当日日榜名次（等权涨幅降序）|Concept rank on the day board (equal-weight change)'
                            )}
                            <th className="txt-left">{t('周榜连升|Weekly rise')}</th>
                            <th className="num">{t('收盘|Close')}</th>
                            {thSort(
                              'pct',
                              '涨幅|Chg%',
                              '当日涨幅（收盘 ÷ 上一根收盘 − 1）|Day change vs previous close'
                            )}
                            {thSort(
                              'maRatio',
                              '均线比|MA ratio',
                              'MA30 ÷ MA60；> 1 多头，< 1 空头|MA30 ÷ MA60; > 1 bullish, < 1 bearish'
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          {filtered.map((r) => {
                            const code = `${r.exchange === 'SH' ? 'sh' : 'sz'}${r.code}`
                            return (
                              <tr
                                key={code}
                                title={t(
                                  `${r.name} · ${r.concept ?? '未归类'} · 周榜 ${r.chain ?? '—'} · ${meta?.versionLabel ?? ''}|${r.name} · ${r.concept ?? 'unassigned'} · weekly ${r.chain ?? '—'} · ${meta?.versionLabel ?? ''}`
                                )}
                              >
                                <td className="txt-left">
                                  <TagList row={r} t={t} />
                                </td>
                                <td className="txt-left">
                                  <Link className="cell-symbol" href={`/dashboard?symbol=${code}`}>
                                    <span className="cell-name">{r.name}</span>
                                    <span className="cell-code">{code}</span>
                                  </Link>
                                </td>
                                <td className="txt-left screen-concepts">{r.concept ?? '--'}</td>
                                <td
                                  className={`num ${r.dayRank != null && r.dayRank <= (meta?.walkN ?? 0) ? 'accent' : ''}`}
                                >
                                  {r.dayRank != null ? `#${r.dayRank}` : '--'}
                                </td>
                                <td className="txt-left">
                                  {r.rising ? (
                                    <span className="radar-tag rising" title={r.chain ?? undefined}>
                                      {t('连升|Rising')}
                                      {r.chain != null ? ` ${r.chain}` : ''}
                                    </span>
                                  ) : (
                                    '--'
                                  )}
                                </td>
                                <td className={`num ${r.newHigh ? 'up' : ''}`}>{fmtPrice(r.price)}</td>
                                <td className={`num ${dirClass(r.pct)}`}>{fmtPct(r.pct)}</td>
                                <td className={`num ${dirClass(r.maRatio == null ? 0 : r.maRatio - 1)}`}>
                                  {r.maRatio == null ? '--' : r.maRatio.toFixed(3)}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div className="market-list screen-leader-list">
                      {filtered.map((r) => {
                        const code = `${r.exchange === 'SH' ? 'sh' : 'sz'}${r.code}`
                        return (
                          <div className="market-item market-watch-item radar-item" key={code}>
                            <Link className="market-watch-link" href={`/dashboard?symbol=${code}`}>
                              <span className="market-watch-id">
                                <span className="cell-name">{r.name}</span>
                                <span className="cell-code">
                                  {code} · {r.concept ?? t('未归类|Unassigned')}
                                </span>
                              </span>
                              <span className="market-watch-quote">
                                <span className={dirClass(r.pct)}>{fmtPrice(r.price)}</span>
                                <span className={dirClass(r.pct)}>{fmtPct(r.pct)}</span>
                              </span>
                            </Link>
                            <div className="radar-item-foot">
                              <TagList row={r} t={t} />
                              <span className="radar-item-meta num">
                                {t(`日榜|Day`)} {r.dayRank != null ? `#${r.dayRank}` : '--'}
                                {r.rising ? ` · ${t('连升|rising')}` : ''}
                                {r.maRatio != null ? ` · MA ${r.maRatio.toFixed(2)}` : ''}
                              </span>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </>
                )}

                <div className="screen-caliber">
                  <div>
                    <div className="screen-caliber-title">{t('B 点 / 策略候选|B point / candidate')}</div>
                    <ul>
                      <li>
                        {t(
                          `B 点 = 当前执行版本（${meta?.version ?? ''}）的 B/S 成对买入信号（lib/trading/signal 口径，策略窗口内与策略页同一配对态）|B = paired buy signal of the active version (${meta?.version ?? ''}), same pairing as the strategy page`
                        )}
                      </li>
                      <li>
                        {t(
                          `候选 = B 点 + 当日涨幅 ${fmtNum(meta?.pctLo)}~${fmtNum(meta?.pctHi)}% + 所属概念在日榜前 ${meta?.walkN ?? '--'} 且周榜连升|Candidate = B + day change ${fmtNum(meta?.pctLo)}~${fmtNum(meta?.pctHi)}% + concept in day top ${meta?.walkN ?? '--'} with rising weekly rank`
                        )}
                      </li>
                    </ul>
                  </div>
                  <div>
                    <div className="screen-caliber-title">{t('新高 / 涨停|New high / limit-up')}</div>
                    <ul>
                      <li>
                        {t(
                          '新高：当日最高价严格高于前 120 根日 K 全部最高价|High: strictly above all highs of the previous 120 bars'
                        )}
                      </li>
                      <li>
                        {t(
                          '涨停：与昨收比达板别上限（主板 10% / 创业板 20%，容差 0.05）|Limit-up vs prev close (10% / 20%, tol 0.05)'
                        )}
                      </li>
                    </ul>
                  </div>
                  <div>
                    <div className="screen-caliber-title">{t('日榜 / 周榜|Day / weekly board')}</div>
                    <ul>
                      <li>
                        {t(
                          '日榜 = 概念内启用股等权涨幅（vs 上一交易日）降序名次|Day rank = equal-weight concept change vs previous day'
                        )}
                      </li>
                      <li>
                        {t(
                          '周榜连升 = 两周前→上周→本周排名逐周上升且今日较昨日上升（策略口径）|Rising = weekly rank improving for 3 snapshots and up vs yesterday'
                        )}
                      </li>
                      <li>
                        {t(
                          '股票池 = 全部启用股（停牌当日无 K 线不参与）；数据 = 本地快照库|Pool = all enabled stocks (suspended excluded); data = local snapshot'
                        )}
                      </li>
                    </ul>
                  </div>
                </div>
              </section>
            </>
          ) : (
            <section className="trade-card">
              <div className="trade-empty">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.6"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="9" />
                  <circle cx="12" cy="12" r="4.5" />
                  <path d="M12 12l6-4.5" />
                  <path d="M12 3v2" />
                  <path d="M12 19v2" />
                  <path d="M3 12h2" />
                  <path d="M19 12h2" />
                </svg>
                <span className="trade-empty-title">{t('雷达数据尚未就绪|Radar data not ready')}</span>
                <span className="trade-empty-sub">
                  {loading
                    ? t('首次扫描全市场约需数秒|First full scan takes a few seconds')
                    : (error ??
                      t('将 market.db 复制到 dbdata/ 后点「重试」|Copy market.db into dbdata/ then hit Retry'))}
                </span>
                {!loading && (
                  <button type="button" className="tb-btn" onClick={() => void load(null, true)}>
                    {t('重试|Retry')}
                  </button>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
