'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import ThemeToggle from '@/components/terminal/ThemeToggle'
import { useLocale } from '@/components/terminal/useLocale'
import { guessCnMarket } from '@/lib/chart/utils'
import {
  boardOf,
  buildConceptCardsUrl,
  toggleConcept,
  CONCEPT_CARD_TAGS_SHOWN,
  CONCEPT_CARDS_PAGE_SIZE,
  type CardBoard,
  type ConceptCardRecord
} from '@/lib/concept-cards'
import type { Translate } from '@/lib/i18n'

interface ConceptCardsProps {
  /** 当前页卡片（服务端已筛选 + 分页） */
  cards: ConceptCardRecord[]
  /** 筛选后总条数 */
  total: number
  page: number
  pages: number
  /** 关键词（已提交到 URL 的值） */
  q: string
  /** 已选概念（AND） */
  concepts: string[]
  /** 数据目录缺失 */
  missing: boolean
  /** 数据集总条数（未筛选） */
  datasetTotal: number
}

const BOARD_LABEL: Record<CardBoard, string> = {
  'sh-main': '沪主板|SH Main',
  'sz-main': '深主板|SZ Main',
  gem: '创业板|ChiNext',
  star: '科创板|STAR',
  bse: '北交所|BSE'
}

/** 关键词防抖（ms）：停止输入后触发服务端检索 */
const SEARCH_DEBOUNCE_MS = 150

/** 行情看板深链：库内裸 6 位码经 guessCnMarket 补市场前缀（与策略页代码列链接口径一致） */
const dashboardHref = (code: string): string => `/dashboard?symbol=${guessCnMarket(code)}${code}`

/** 概念卡片页（/concepts）：全市场个股一股一卡；检索 / 概念筛选 / 分页均落 URL（服务端筛选），输入框 150ms 防抖，`/` 聚焦搜索框 */
export default function ConceptCards({
  cards,
  total,
  page,
  pages,
  q,
  concepts,
  missing,
  datasetTotal
}: ConceptCardsProps) {
  const { t } = useLocale()
  const router = useRouter()
  const [text, setText] = useState(q)
  // 最近一次本组件发起导航所用的关键词：用于区分「自己发起的检索回包」与「外部导航（回退 / 分页链接）」
  const submittedRef = useRef(q)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const jumpRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(false)

  // 主题切换：每次从 DOM 取反（与首页一致，客户端导航往返后主题类随根节点保留）
  const toggleTheme = () => {
    const root = document.getElementById('app')
    root?.classList.add('theme-switching')
    root?.classList.toggle('dark')
    window.setTimeout(() => root?.classList.remove('theme-switching'), 50)
  }

  // 外部导航带来的关键词变化同步回输入框；自己发起的检索已在 go() 中写过输入框，不回灌（避免覆盖继续输入的文字）
  useEffect(() => {
    if (q !== submittedRef.current) {
      submittedRef.current = q
      setText(q)
    }
  }, [q])

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    },
    []
  )

  // `/` 快捷聚焦搜索框（焦点已在输入类元素内时不拦截，保证可直接输入斜杠）
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return
      }
      event.preventDefault()
      searchRef.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // 翻页后回到列表顶部（滚动容器为 .concept-scroll，窗口本身不滚动）
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true
      return
    }
    scrollRef.current?.scrollTo({ top: 0 })
  }, [page])

  const clearTimer = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }

  const go = (next: { q?: string; concepts?: string[]; page?: number }) => {
    const nextQ = next.q ?? submittedRef.current
    submittedRef.current = nextQ
    if (next.q !== undefined) setText(nextQ)
    router.push(buildConceptCardsUrl({ q: nextQ, concepts: next.concepts ?? concepts, page: next.page ?? 1 }))
  }

  const onInput = (value: string) => {
    setText(value)
    clearTimer()
    timerRef.current = setTimeout(() => go({ q: value }), SEARCH_DEBOUNCE_MS)
  }

  const onSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    clearTimer()
    go({ q: text })
  }

  const onToggleConcept = (concept: string) => {
    clearTimer()
    go({ q: text, concepts: toggleConcept(concepts, concept), page: 1 })
  }

  const onReset = () => {
    clearTimer()
    go({ q: '', concepts: [], page: 1 })
  }

  // 跳页：回车提交；越界 / 非法 / 当前页忽略
  const onJump = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const target = Math.floor(Number(jumpRef.current?.value))
    if (target >= 1 && target <= pages && target !== page) go({ page: target })
  }

  const filtered = q !== '' || concepts.length > 0
  const resetLabel = t('重置筛选|Reset filters')

  return (
    <div className="concept-page">
      {/* 单一滚动容器：工具栏为首子元素随内容一起滚动（§3.1） */}
      <div className="concept-scroll" ref={scrollRef}>
        <div className="toolbar">
          <div className="toolbar-item">
            <Link className="tb-btn tb-clear" href="/">
              ← {t('首页|Home')}
            </Link>
          </div>
          <span className="home-brand">{t('概念卡片|Concept Cards')}</span>
          <span className="cc-count">
            {t('共 |Total ')}
            <b>{datasetTotal.toLocaleString()}</b>
            {t(' 只 · 当前 | · matched ')}
            {total.toLocaleString()}
            {t(' 只|')}
          </span>
          <ThemeToggle t={t} onToggle={toggleTheme} />
        </div>

        {missing ? (
          <div className="trade-card cc-state">
            <div className="trade-empty">
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                <path d="M12 11v4" />
                <path d="M10 13h4" />
              </svg>
              <div className="trade-empty-title">{t('未找到概念数据目录|Concept data folder not found')}</div>
              <div className="trade-empty-sub">
                {t(
                  '请将个股 JSON 放入仓库根目录 concept-data/ 后重启服务|Place stock JSON files under concept-data/ at the repo root, then restart'
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="cc-main">
            {/* 检索 + 概念筛选条 */}
            <section className="trade-card">
              <form className="cc-filter" role="search" onSubmit={onSearch}>
                <input
                  ref={searchRef}
                  className="cc-search"
                  type="search"
                  autoComplete="off"
                  value={text}
                  onChange={(event) => onInput(event.target.value)}
                  placeholder={t(
                    '搜索股票名称 / 代码 / 概念 / 行业 / 主业 / 炒作内容…|Search name / code / concept / industry / business / hype…'
                  )}
                  aria-label={t('搜索个股|Search stocks')}
                />
                {filtered && (
                  <button type="button" className="tb-btn cc-reset" onClick={onReset}>
                    {resetLabel}
                  </button>
                )}
              </form>
              {concepts.length > 0 && (
                <div className="cc-chips" aria-label={t('已选概念|Selected concepts')}>
                  {concepts.map((concept) => (
                    <button
                      key={concept}
                      type="button"
                      className="cc-chip"
                      onClick={() => onToggleConcept(concept)}
                      aria-label={`${t('移除概念|Remove concept')} ${concept}`}
                    >
                      {concept}
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        aria-hidden="true"
                      >
                        <path d="M6 6l12 12" />
                        <path d="M18 6L6 18" />
                      </svg>
                    </button>
                  ))}
                </div>
              )}
            </section>

            {cards.length === 0 ? (
              <div className="trade-empty">
                <div className="trade-empty-title">{t('没有匹配的股票|No matching stocks')}</div>
                <div className="trade-empty-sub">
                  {t('试试更换关键词或取消概念筛选|Try another keyword or remove the concept filters')}
                </div>
                <button type="button" className="tb-btn cc-reset cc-state-action" onClick={onReset}>
                  {resetLabel}
                </button>
              </div>
            ) : (
              <>
                <div className="cc-grid">
                  {cards.map((card) => (
                    <StockCard
                      key={card.code}
                      card={card}
                      concepts={concepts}
                      onToggleConcept={onToggleConcept}
                      t={t}
                    />
                  ))}
                </div>

                {/* 分页条：仅多页时出现；上一页 ｜ 页码 + 回车跳页 ｜ 下一页 */}
                {pages > 1 && (
                  <nav className="cc-pager" aria-label={t('分页|Pagination')}>
                    {page > 1 ? (
                      <Link className="tb-btn" href={buildConceptCardsUrl({ q, concepts, page: page - 1 })}>
                        {t('上一页|Prev')}
                      </Link>
                    ) : (
                      <span className="tb-btn cc-pager-off" aria-disabled="true">
                        {t('上一页|Prev')}
                      </span>
                    )}
                    <form className="cc-pager-info" onSubmit={onJump} aria-label={t('跳转页码|Go to page')}>
                      {t('第 |Page ')}
                      <b>{page.toLocaleString()}</b>
                      {t(' / | / ')}
                      {pages.toLocaleString()}
                      {t(' 页，每页 | · ')}
                      {CONCEPT_CARDS_PAGE_SIZE}
                      {t(' 只　跳至 | per page　go to ')}
                      <input
                        ref={jumpRef}
                        key={page}
                        className="cc-jump-input"
                        type="number"
                        inputMode="numeric"
                        min={1}
                        max={pages}
                        defaultValue={page}
                        aria-label={t('跳转页码|Go to page')}
                      />
                      {t(' 页|')}
                    </form>
                    {page < pages ? (
                      <Link className="tb-btn" href={buildConceptCardsUrl({ q, concepts, page: page + 1 })}>
                        {t('下一页|Next')}
                      </Link>
                    ) : (
                      <span className="tb-btn cc-pager-off" aria-disabled="true">
                        {t('下一页|Next')}
                      </span>
                    )}
                  </nav>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

/** 折叠指示：右向 chevron，展开态经 CSS 旋转 90°（.cc-more 看 aria-expanded，.cc-hype 看 details 的 open） */
function Chevron() {
  return (
    <svg
      className="cc-chevron"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.5 2.5 8 6l-3.5 3.5" />
    </svg>
  )
}

interface StockCardProps {
  card: ConceptCardRecord
  concepts: string[]
  onToggleConcept: (concept: string) => void
  t: Translate
}

/** 个股卡片：头行（名称 → 行情看板 / 代码 / 板块 / 「推荐 N」）+ 行业 / 主业 文本行 + 概念（可点筛选，> 阈值折叠）+ 推荐 pills + 炒作折叠盒 */
function StockCard({ card, concepts, onToggleConcept, t }: StockCardProps) {
  // 概念折叠态：超过阈值时折叠态只渲染前 N 个标签、展开态全部渲染；切换按钮始终位于标签下方，不随展开上移
  const [expanded, setExpanded] = useState(false)
  const foldable = card.concepts.length > CONCEPT_CARD_TAGS_SHOWN
  const shownConcepts = !foldable || expanded ? card.concepts : card.concepts.slice(0, CONCEPT_CARD_TAGS_SHOWN)
  const board = boardOf(card.code)
  const href = dashboardHref(card.code)
  const conceptChips = (list: string[]) =>
    list.map((concept, index) => {
      const on = concepts.includes(concept)
      return (
        <button
          key={`${index}-${concept}`}
          type="button"
          className={`cc-concept${on ? ' on' : ''}`}
          aria-pressed={on}
          title={
            on
              ? t('点击移除该概念筛选|Click to remove this concept filter')
              : t('点击按该概念筛选|Click to filter by this concept')
          }
          onClick={() => onToggleConcept(concept)}
        >
          {concept}
        </button>
      )
    })

  return (
    <article className="cc-card">
      <header className="cc-head">
        <Link className="cc-name" href={href}>
          {card.name}
        </Link>
        <span className="cc-code">{card.code}</span>
        <span className={`cc-board cc-board-${board}`}>{t(BOARD_LABEL[board])}</span>
        {card.rec.length > 0 && (
          <span className="cc-board">
            {t('推荐 |Picks ')}
            {card.rec.length}
          </span>
        )}
      </header>
      {card.industry.map((item, index) => (
        <div key={`industry-${index}`} className="cc-line">
          <span className="cc-lab">{t('行业|Industry')}</span>
          {item}
        </div>
      ))}
      {card.main.map((item, index) => (
        <div key={`main-${index}`} className="cc-line">
          <span className="cc-lab">{t('主业|Business')}</span>
          {item}
        </div>
      ))}
      {card.concepts.length > 0 && (
        <>
          <div className="cc-tags">{conceptChips(shownConcepts)}</div>
          {foldable && (
            <button
              type="button"
              className="cc-more"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              <Chevron />
              {expanded
                ? t('收起概念|Collapse')
                : t(`展开全部 ${card.concepts.length} 个概念|Show all ${card.concepts.length} concepts`)}
            </button>
          )}
        </>
      )}
      {card.rec.length > 0 && (
        <div className="cc-rec">
          <span className="cc-rec-lab">{t('推荐|Picks')}</span>
          {card.rec.map((item, index) => (
            <span key={`rec-${index}`} className="cc-rec-tag">
              {item}
            </span>
          ))}
        </div>
      )}
      {card.hype.length > 0 && (
        <details className="cc-hype">
          <summary className="cc-hype-sum">
            <Chevron />
            <span>
              {t('炒作记录（|Hype records (')}
              {card.hype.length}
              {t('）|)')}
            </span>
          </summary>
          <ul className="cc-hype-list">
            {card.hype.map((item, index) => (
              <li key={`hype-${index}`}>{item}</li>
            ))}
          </ul>
        </details>
      )}
    </article>
  )
}
