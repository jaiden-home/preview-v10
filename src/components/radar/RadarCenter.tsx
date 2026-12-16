'use client'

import { useCallback, useRef, useState } from 'react'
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
  const seq = useRef(0)

  /** 统一加载：仅采纳最后一次请求（防切组/切范围竞态）；请求在途期间保留旧看板 */
  const load = useCallback(
    async (q: { scope: TwinScope; group: number; refresh?: boolean }) => {
      const id = ++seq.current
      const result = await fetchTwinsRequest(q)
      if (id !== seq.current) {
        return
      }
      if (result.ok) {
        setView(result.view)
        setError(null)
      } else {
        setError(t(result.message))
      }
      setSwitching(false)
      setRefreshing(false)
    },
    [t]
  )

  const selectGroup = (index: number): void => {
    if (index === view?.selected.index || switching) {
      return
    }
    setSwitching(true)
    void load({ scope, group: index })
  }
  const changeScope = (next: TwinScope): void => {
    if (next === scope || refreshing) {
      return
    }
    setScope(next)
    setRefreshing(true)
    void load({ scope: next, group: 0 })
  }
  const refresh = (): void => {
    if (refreshing || switching) {
      return
    }
    setRefreshing(true)
    void load({ scope, group: view?.selected.index ?? 0, refresh: true })
  }

  const toggleTheme = (): void => {
    const root = document.getElementById('app')
    const next = !(root?.classList.contains('dark') ?? false)
    root?.classList.add('theme-switching')
    root?.classList.toggle('dark', next)
    window.setTimeout(() => root?.classList.remove('theme-switching'), 50)
  }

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
                  {t('分时|Timeshare')} {view.date}
                  {view.final ? '' : ` · ${t('盘中快照|Intraday snapshot')}`}
                </span>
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
              <TwinsBoard view={view} switching={switching} onSelectGroup={selectGroup} />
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
