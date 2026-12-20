'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import ThemeToggle from '@/components/terminal/ThemeToggle'
import { useLocale } from '@/components/terminal/useLocale'
import { fetchTwinsRequest } from '@/lib/chart/api'
import { type RadarTwinsView, type TwinScope } from '@/lib/radar/twins'
import TwinsBoard from './TwinsBoard'

const SCOPE_OPTIONS: ReadonlyArray<{ value: TwinScope; label: string }> = [
  { value: 'abnormal-up', label: '异动上涨|Abnormal up' },
  { value: 'abnormal-down', label: '异动下跌|Abnormal down' },
  { value: 'all', label: '全部股票|All stocks' }
]

/** 选股雷达页：品牌工具栏 + 范围切换 + 走势趋同分组看板（本地分时数据，UI_SPEC §3.21）；缺数据走引导空态 */
export default function RadarCenter({ initialView }: { initialView: RadarTwinsView | null }) {
  const { t } = useLocale()
  const [scope, setScope] = useState<TwinScope>('abnormal-up')
  const [view, setView] = useState<RadarTwinsView | null>(initialView)
  const [switching, setSwitching] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 回溯交易日（null = 库内最新）；与 view.date 可能短暂不一致（在途 / 所选日无数据时回退）。
   *  初值跟随 SSR 首屏：默认最新日；URL `?date=` 深链时 SSR 已按该日直供，日期框预填并显示「回到最新」（v2.153） */
  const [date, setDate] = useState<string | null>(
    initialView != null && initialView.date !== initialView.latestDate ? initialView.date : null
  )
  const seq = useRef(0)

  /** 所选日期落 URL `?date=`（v2.153，与策略页 `?from=&to=` 同法：replaceState 不触发导航）：刷新页面 SSR 按参数直供、回溯日不丢；
   *  回到最新 / 所选日无数据回落时移除参数；URL 所指日无分时时 SSR 已回落最新，首屏顺带清掉失效参数 */
  useEffect(() => {
    const url = new URL(window.location.href)
    if (date == null) {
      if (!url.searchParams.has('date')) {
        return
      }
      url.searchParams.delete('date')
    } else {
      if (url.searchParams.get('date') === date) {
        return
      }
      url.searchParams.set('date', date)
    }
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }, [date])

  /** 统一加载：仅采纳最后一次请求（防切组/切范围/切日期竞态）；请求在途期间保留旧看板；cur = 发起时的看板（失败回退日期用）；silent = 回测回填轮询，不置切换态 */
  const load = useCallback(
    async (
      q: { scope: TwinScope; group: number; date?: string; refresh?: boolean },
      cur: RadarTwinsView | null,
      silent = false
    ) => {
      const id = ++seq.current
      const result = await fetchTwinsRequest(q)
      if (id !== seq.current) {
        return
      }
      if (result.ok) {
        setView(result.view)
        setError(null)
      } else {
        if (!silent) {
          setError(t(result.message))
        }
        if (q.date != null) {
          // 所选日无数据（非交易日 / 未落库）：日期框回退到当前看板的实际日期
          setDate(cur == null || cur.date === cur.latestDate ? null : cur.date)
        }
      }
      if (!silent) {
        setSwitching(false)
        setRefreshing(false)
      }
    },
    [t]
  )

  const selectGroup = (index: number): void => {
    if (index === view?.selected.index || switching) {
      return
    }
    setSwitching(true)
    void load({ scope, group: index, date: date ?? undefined }, view)
  }
  const changeScope = (next: TwinScope): void => {
    if (next === scope || refreshing) {
      return
    }
    setScope(next)
    setRefreshing(true)
    void load({ scope: next, group: 0, date: date ?? undefined }, view)
  }
  const refresh = (): void => {
    if (refreshing || switching) {
      return
    }
    setRefreshing(true)
    void load({ scope, group: view?.selected.index ?? 0, date: date ?? undefined, refresh: true }, view)
  }
  /** 日期回溯：空值 = 回到最新；超出库内已落库范围（earliestDate ~ latestDate）直接忽略；非交易日由服务端 404 回退（回测曲线点击也走此处） */
  const pickDate = (value: string | null): void => {
    const next = value || null
    if (next === date || refreshing) {
      return
    }
    if (next != null && view != null && (next < view.earliestDate || next > view.latestDate)) {
      return
    }
    setDate(next)
    setRefreshing(true)
    void load({ scope, group: 0, date: next ?? undefined }, view)
  }

  const toggleTheme = (): void => {
    const root = document.getElementById('app')
    const next = !(root?.classList.contains('dark') ?? false)
    root?.classList.add('theme-switching')
    root?.classList.toggle('dark', next)
    window.setTimeout(() => root?.classList.remove('theme-switching'), 50)
  }

  /** 回测按预算增量回填（首次冷启动分多次请求补齐）：视图 pending > 0 且空闲时静默轮询，不置切换态、保留看板 */
  const busyRef = useRef(false)
  useEffect(() => {
    busyRef.current = switching || refreshing
  }, [switching, refreshing])
  useEffect(() => {
    const pending = view?.backtest?.pending ?? 0
    if (pending <= 0 || switching || refreshing) {
      return
    }
    const cur = view
    if (cur == null) {
      return
    }
    const id = window.setTimeout(() => {
      // 定时器触发时用户可能已发起切组 / 切日期：在途则放弃本轮（effect 会在空闲后重新调度）
      if (busyRef.current) {
        return
      }
      void load({ scope, group: cur.selected.index, date: date ?? undefined }, cur, true)
    }, 600)
    return () => window.clearTimeout(id)
  }, [view, scope, date, switching, refreshing, load])

  const busy = refreshing || switching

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
            <div className="screen-meta">
              {view != null ? (
                <span
                  className="screen-date-badge num"
                  title={t('本地分时数据（timeshare_daily）交易日|Local timeshare data (timeshare_daily) trading day')}
                >
                  {date == null ? t('分时|Timeshare') : t('回溯|Back to')} {view.date}
                  {view.final ? '' : ` · ${t('盘中快照|Intraday snapshot')}`}
                </span>
              ) : null}
              {/* 时间回溯：原生日期输入，可选范围 = 库内已落库交易日（min / max 来自视图）；空值 = 最新；非交易日由服务端 404 回退 */}
              {view != null ? (
                <>
                  <input
                    type="date"
                    className="radar-date-input num"
                    aria-label={t('选择交易日回溯（留空 = 最新）|Pick a trading day (empty = latest)')}
                    title={t(
                      `时间回溯：可选范围 ${view.earliestDate} ~ ${view.latestDate}（库内已落库的交易日）；留空显示最新|Backtrack: ${view.earliestDate} ~ ${view.latestDate} (stored trading days); empty = latest`
                    )}
                    value={date ?? ''}
                    min={view.earliestDate}
                    max={view.latestDate}
                    disabled={busy}
                    onChange={(event) => pickDate(event.target.value)}
                  />
                  {date != null ? (
                    <button type="button" className="tb-btn" disabled={busy} onClick={() => pickDate('')}>
                      {t('回到最新|Latest')}
                    </button>
                  ) : null}
                </>
              ) : null}
              <div className="period-group" role="group" aria-label={t('候选范围|Scope')}>
                {SCOPE_OPTIONS.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    className={`tb-btn${o.value === scope ? ' active' : ''}`}
                    aria-pressed={o.value === scope}
                    onClick={() => changeScope(o.value)}
                  >
                    {t(o.label)}
                  </button>
                ))}
              </div>
              <button type="button" className="tb-btn" disabled={busy} onClick={refresh}>
                {busy ? t('计算中…|Computing…') : t('刷新|Refresh')}
              </button>
              {/* 看板在位时请求失败就地提示（异步反馈需可被读屏播报） */}
              {view != null && error != null ? (
                <span className="radar-refresh-error" role="status">
                  {t('更新失败：|Update failed: ')}
                  {error}
                </span>
              ) : null}
            </div>
          </div>

          {view != null ? (
            <div className={refreshing ? 'radar-board-pending' : undefined} aria-busy={refreshing}>
              <TwinsBoard view={view} switching={switching} onSelectGroup={selectGroup} onPickDate={pickDate} />
            </div>
          ) : (
            <section className="trade-card">
              <div className="trade-empty" role="status" aria-live="polite">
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
                </svg>
                <span className="trade-empty-title">{t('走势趋同数据尚未就绪|Trend twins data not ready')}</span>
                <span className="trade-empty-sub">
                  {refreshing
                    ? t('首次解析全市场分时数据，约需数秒|Parsing market-wide timeshare data, may take a few seconds')
                    : error != null
                      ? error
                      : t(
                          '需要本地分时数据：将 market.db 复制到 dbdata/ 并运行 npm run maintain（sync:timeshare）后点「刷新」|Requires local timeshare data: copy market.db into dbdata/, run npm run maintain (sync:timeshare), then hit Refresh'
                        )}
                </span>
                {!refreshing && (
                  <button type="button" className="tb-btn" onClick={refresh}>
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
