'use client'

import { useCallback, useState } from 'react'
import ThemeToggle from '@/components/terminal/ThemeToggle'
import { useLocale } from '@/components/terminal/useLocale'
import { fetchTwinsRequest } from '@/lib/chart/api'
import type { TwinGroup } from '@/lib/radar/twins'
import TwinsBoard from './TwinsBoard'

/** 选股雷达页：品牌工具栏 + 走势趋同看板（本地分时数据，UI_SPEC §3.21）；缺数据走引导空态 */
export default function RadarCenter({ initialGroup }: { initialGroup: TwinGroup | null }) {
  const { t } = useLocale()
  const [group, setGroup] = useState<TwinGroup | null>(initialGroup)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (refreshing) {
      return
    }
    setRefreshing(true)
    setError(null)
    const result = await fetchTwinsRequest(true)
    if (result.ok) {
      setGroup(result.group)
    } else {
      setError(t(result.message))
    }
    setRefreshing(false)
  }, [refreshing, t])

  const toggleTheme = (): void => {
    const root = document.getElementById('app')
    const next = !(root?.classList.contains('dark') ?? false)
    root?.classList.add('theme-switching')
    root?.classList.toggle('dark', next)
    window.setTimeout(() => root?.classList.remove('theme-switching'), 50)
  }

  return (
    <div className="screener-page">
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
              {group != null ? (
                <span
                  className="screen-date-badge num"
                  title={t('本地分时数据（timeshare_daily）交易日|Local timeshare data (timeshare_daily) trading day')}
                >
                  {t('分时|Timeshare')} {group.date}
                  {group.final ? '' : ` · ${t('盘中快照|Intraday snapshot')}`}
                </span>
              ) : null}
              <button type="button" className="tb-btn" disabled={refreshing} onClick={() => void refresh()}>
                {refreshing ? t('刷新中…|Refreshing…') : t('刷新|Refresh')}
              </button>
            </div>
          </div>

          {group != null ? (
            <TwinsBoard group={group} />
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
                  <button type="button" className="tb-btn" onClick={() => void refresh()}>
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
