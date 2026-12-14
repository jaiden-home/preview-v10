'use client'

import ThemeToggle from '@/components/terminal/ThemeToggle'
import { useLocale } from '@/components/terminal/useLocale'

/** 选股雷达页壳：品牌工具栏 + 空态占位（内容待规划，UI_SPEC §3.21） */
export default function RadarCenter() {
  const { t } = useLocale()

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
              <span className="trade-empty-title">{t('选股雷达|Stock Radar')}</span>
              <span className="trade-empty-sub">{t('内容规划中|Content in planning')}</span>
            </div>
          </section>
        </div>
      </div>
    </div>
  )
}
