'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import ThemeToggle from '@/components/terminal/ThemeToggle'
import { useDismiss } from '@/components/terminal/useDismiss'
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
import { poolConceptIndex, type ConceptPoolAction, type ConceptPoolEntryView } from '@/lib/concept-pool'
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
  /** 概念池筛选：已选概念名（`?pool=`，空串 = 未筛选；服务端已校验仍在池中） */
  poolFilter: string
  /** 数据目录缺失 */
  missing: boolean
  /** 数据集总条数（未筛选） */
  datasetTotal: number
  /** 概念池（服务端直读 concept-data/concept-pool.json，股票名已补全） */
  pool: ConceptPoolEntryView[]
  /** 概念池文件结构非法：页面提示 + 停用写入 */
  poolInvalid: boolean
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

/** 「添加概念」失败文案（按 HTTP 状态；未登记的状态用通用失败文案），与 /api/concept-cards 的错误码一一对应 */
const ADD_ERROR_BY_STATUS: Record<number, string> = {
  400: '概念名需为 1~30 个字符|Concept name must be 1~30 characters',
  404: '未找到该股票的数据文件|Stock data file not found',
  409: '数据文件格式异常，无法写入|Stock data file is malformed',
  429: '操作过于频繁，请稍后再试|Too many requests, please try again later',
  503: '未找到概念数据目录|Concept data folder not found'
}
const ADD_FAILED_TEXT = '添加失败，请稍后再试|Failed to add concept, please try again'
const ADD_DUPLICATE_TEXT = '该概念已存在|Concept already exists'

/** 概念池写失败文案（按 /api/concept-pool 错误码；未登记的用通用失败文案） */
const POOL_ERROR_BY_CODE: Record<string, string> = {
  invalid_params: '概念名需为 1~30 个字符|Concept name must be 1~30 characters',
  not_found: '该概念已不存在，请刷新后重试|Concept no longer exists, please refresh',
  duplicate: '该概念名已存在|Concept name already exists',
  invalid_file: '概念池文件格式异常，无法写入|Concept pool file is malformed',
  rate_limited: '操作过于频繁，请稍后再试|Too many requests, please try again later'
}
const POOL_FAILED_TEXT = '操作失败，请稍后再试|Operation failed, please try again'

/** 概念池整体折叠态的 localStorage 键（'1' = 收起） */
const POOL_COLLAPSED_KEY = 'concept-pool-collapsed'

/** POST /api/concept-pool；成功返回 null，失败返回 '中文|English' 文案（调用方就地展示，成功后自行触发刷新） */
const postPoolAction = async (action: ConceptPoolAction): Promise<string | null> => {
  try {
    const response = await fetch('/api/concept-pool', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(action)
    })
    if (response.ok) return null
    const payload = (await response.json().catch(() => null)) as { error?: { code?: string } } | null
    return POOL_ERROR_BY_CODE[payload?.error?.code ?? ''] ?? POOL_FAILED_TEXT
  } catch {
    return POOL_FAILED_TEXT
  }
}

/** 输入框回车 / Esc 快捷键（输入法合成中的按键不处理，中文选词回车不触发保存） */
const onInputKey = (event: ReactKeyboardEvent<HTMLInputElement>, onEnter: () => void, onEscape: () => void) => {
  if (event.nativeEvent.isComposing) return
  if (event.key === 'Enter') {
    event.preventDefault()
    onEnter()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    onEscape()
  }
}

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
  poolFilter,
  missing,
  datasetTotal,
  pool,
  poolInvalid
}: ConceptCardsProps) {
  const { t } = useLocale()
  const router = useRouter()
  // 概念池写动作：POST → 成功后 router.refresh() 拿回新池（返回 null）；失败返回文案由调用方就地展示
  const onPoolAction = async (action: ConceptPoolAction): Promise<string | null> => {
    const error = await postPoolAction(action)
    if (error === null) router.refresh()
    return error
  }
  const poolIndexOf = poolConceptIndex(pool)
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

  const go = (next: { q?: string; concepts?: string[]; pool?: string; page?: number }) => {
    const nextQ = next.q ?? submittedRef.current
    submittedRef.current = nextQ
    if (next.q !== undefined) setText(nextQ)
    router.push(
      buildConceptCardsUrl({
        q: nextQ,
        concepts: next.concepts ?? concepts,
        pool: next.pool ?? poolFilter,
        page: next.page ?? 1
      })
    )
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

  // 概念池筛选：选中概念池里的概念 → 下方只看该概念成分股；再点取消。与关键词 / 概念筛选 AND 叠加
  const onTogglePoolFilter = (name: string) => {
    clearTimer()
    go({ q: text, pool: poolFilter === name ? '' : name, page: 1 })
  }

  const onReset = () => {
    clearTimer()
    go({ q: '', concepts: [], pool: '', page: 1 })
  }

  // 跳页：回车提交；越界 / 非法 / 当前页忽略
  const onJump = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const target = Math.floor(Number(jumpRef.current?.value))
    if (target >= 1 && target <= pages && target !== page) go({ page: target })
  }

  const filtered = q !== '' || concepts.length > 0 || poolFilter !== ''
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
            {/* 概念池：页面顶部，概念列表卡片（默认收起，点击展开看个股）；漏斗按钮 = 只看该概念成分股 */}
            <ConceptPoolPanel
              pool={pool}
              poolInvalid={poolInvalid}
              poolFilter={poolFilter}
              onTogglePoolFilter={onTogglePoolFilter}
              onPoolAction={onPoolAction}
              t={t}
            />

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
              {(concepts.length > 0 || poolFilter !== '') && (
                <div className="cc-chips" aria-label={t('已选筛选|Active filters')}>
                  {poolFilter && (
                    <button
                      type="button"
                      className="cc-chip cc-chip-pool"
                      onClick={() => onTogglePoolFilter(poolFilter)}
                      aria-label={`${t('取消概念池筛选|Remove pool filter')} ${poolFilter}`}
                    >
                      <svg
                        viewBox="0 0 12 12"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        aria-hidden="true"
                      >
                        <path d="M1.5 2.5h9L7.2 6.8v3.7L4.8 9.2V6.8z" />
                      </svg>
                      {t('概念池|Pool')} · {poolFilter}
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
                  )}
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
                      onAdded={() => router.refresh()}
                      pool={pool}
                      poolConcept={poolIndexOf.get(card.code) ?? null}
                      onPoolAction={onPoolAction}
                      t={t}
                    />
                  ))}
                </div>

                {/* 分页条：仅多页时出现；上一页 ｜ 页码 + 回车跳页 ｜ 下一页 */}
                {pages > 1 && (
                  <nav className="cc-pager" aria-label={t('分页|Pagination')}>
                    {page > 1 ? (
                      <Link
                        className="tb-btn"
                        href={buildConceptCardsUrl({ q, concepts, pool: poolFilter, page: page - 1 })}
                      >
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
                      <Link
                        className="tb-btn"
                        href={buildConceptCardsUrl({ q, concepts, pool: poolFilter, page: page + 1 })}
                      >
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

/** 「+」图标（添加概念按钮前置） */
function PlusIcon() {
  return (
    <svg
      className="cc-add-icon"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M6 2.5v7" />
      <path d="M2.5 6h7" />
    </svg>
  )
}

/** 铅笔图标（概念卡片重命名） */
function PencilIcon() {
  return (
    <svg
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8.5 1.5 10.5 3.5 4 10H2V8z" />
      <path d="M7 3 9 5" />
    </svg>
  )
}

/** 垃圾桶图标（概念卡片删除） */
function TrashIcon() {
  return (
    <svg
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1.5 3h9" />
      <path d="M4.5 3V1.5h3V3" />
      <path d="M2.5 3l.5 7.5h6L9.5 3" />
      <path d="M5 5v3.5" />
      <path d="M7 5v3.5" />
    </svg>
  )
}

/** 漏斗图标（概念池筛选） */
function FunnelIcon() {
  return (
    <svg
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1.5 2.5h9L7.2 6.8v3.7L4.8 9.2V6.8z" />
    </svg>
  )
}

/** 「×」图标（重命名取消） */
function XIcon() {
  return (
    <svg
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M3 3l6 6" />
      <path d="M9 3l-6 6" />
    </svg>
  )
}

interface ConceptPoolPanelProps {
  pool: ConceptPoolEntryView[]
  poolInvalid: boolean
  /** 当前概念池筛选（已选概念名；空串 = 未筛选） */
  poolFilter: string
  /** 点击概念卡漏斗：选中 / 取消该概念的成分股筛选（触发父级导航重跑服务端筛选） */
  onTogglePoolFilter: (name: string) => void
  /** 写动作：成功返回 null（父组件已触发刷新），失败返回文案 */
  onPoolAction: (action: ConceptPoolAction) => Promise<string | null>
  t: Translate
}

/**
 * 概念池模块（页面顶部）：每个概念一张列表卡片（默认收起，点击展开看关联个股）；整体可收起（状态记 localStorage）。
 * 头部：标题 + 概念 / 股票计数 + 新建概念（行内输入框）；文件结构非法时提示并停用写入
 */
function ConceptPoolPanel({
  pool,
  poolInvalid,
  poolFilter,
  onTogglePoolFilter,
  onPoolAction,
  t
}: ConceptPoolPanelProps) {
  const [collapsed, setCollapsed] = useState(false)
  // 当前展开的概念（同时只开一个，不记忆）
  const [openName, setOpenName] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const createRef = useRef<HTMLInputElement>(null)
  const stockTotal = pool.reduce((sum, entry) => sum + entry.stocks.length, 0)

  // 折叠态从 localStorage 恢复（SSR 首帧固定展开，避免服务端 / 客户端不一致）
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCollapsed(window.localStorage.getItem(POOL_COLLAPSED_KEY) === '1')
  }, [])

  useEffect(() => {
    if (creating) createRef.current?.focus()
  }, [creating])

  const toggleCollapsed = () => {
    const next = !collapsed
    setCollapsed(next)
    window.localStorage.setItem(POOL_COLLAPSED_KEY, next ? '1' : '0')
  }

  const closeCreate = () => {
    setCreating(false)
    setError(null)
  }

  // 新建：Enter 保存；成功后收起输入框并自动展开新概念
  const submitCreate = async () => {
    const name = createRef.current?.value.trim() ?? ''
    if (!name || busy) return
    setBusy(true)
    setError(null)
    const err = await onPoolAction({ action: 'create', name })
    setBusy(false)
    if (err) {
      setError(err)
      return
    }
    closeCreate()
    setOpenName(name)
  }

  const toggleOpen = (name: string) => setOpenName(openName === name ? null : name)

  // —— 拖拽排序（HTML5 DnD，同 /admin/concepts：dragover 期间 dataTransfer 不可读，源概念名记在 ref） ——
  const dragNameRef = useRef<string | null>(null)
  const [dragOver, setDragOver] = useState<{ name: string; pos: 'before' | 'after' } | null>(null)

  const endDrag = (): void => {
    dragNameRef.current = null
    setDragOver(null)
  }

  /** 落点：目标卡前 / 后插入——多列栅格按左右半区，≤768px 单列按上下半区（与落点指示线的断点一致） */
  const dropPosOf = (event: DragEvent<HTMLElement>): 'before' | 'after' => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (window.matchMedia('(max-width: 768px)').matches) {
      return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
    }
    return event.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
  }

  const moveCard = async (event: DragEvent<HTMLElement>, target: string, pos: 'before' | 'after'): Promise<void> => {
    const raw = event.dataTransfer.getData('text/plain')
    const source = pool.some((entry) => entry.name === raw) ? raw : dragNameRef.current
    endDrag()
    const to = pool.findIndex((entry) => entry.name === target)
    if (!source || source === target || to < 0) return
    const err = await onPoolAction({ action: 'move', name: source, index: to + (pos === 'after' ? 1 : 0) })
    if (err) setError(err)
  }

  return (
    <section className="trade-card cp" aria-label={t('概念池|Concept pool')}>
      <header className="cp-head">
        <span className="cp-title">{t('概念池|Concept pool')}</span>
        <span className="cp-count">
          {t('共 |Total ')}
          <b>{pool.length.toLocaleString()}</b>
          {t(' 个概念 · | concepts · ')}
          <b>{stockTotal.toLocaleString()}</b>
          {t(' 只股| stocks')}
        </span>
        {poolInvalid && (
          <span className="cc-add-error">
            {t(
              '概念池文件格式异常，已停用写入，请检查 concept-data/concept-pool.json|Concept pool file is malformed, writing disabled; check concept-data/concept-pool.json'
            )}
          </span>
        )}
        <span className="cp-actions">
          {creating ? (
            <input
              ref={createRef}
              className="cc-add-input"
              type="text"
              maxLength={30}
              autoComplete="off"
              disabled={busy}
              placeholder={t('概念名称，回车保存|Concept name, Enter to save')}
              aria-label={t('新概念名称|New concept name')}
              onBlur={() => {
                if (!busy) closeCreate()
              }}
              onKeyDown={(event) => onInputKey(event, () => void submitCreate(), closeCreate)}
            />
          ) : (
            <button
              type="button"
              className="cc-add"
              disabled={poolInvalid}
              onClick={() => {
                setError(null)
                setCreating(true)
              }}
            >
              <PlusIcon />
              {t('新建概念|New concept')}
            </button>
          )}
          <button type="button" className="tb-btn cc-reset" aria-expanded={!collapsed} onClick={toggleCollapsed}>
            {collapsed ? t('展开|Expand') : t('收起|Collapse')}
          </button>
        </span>
      </header>
      {error && (
        <div className="cc-add-error" role="alert">
          {t(error)}
        </div>
      )}
      {!collapsed &&
        (pool.length === 0 ? (
          <div className="cp-empty">
            {t('还没有概念，点「新建概念」创建|No concepts yet, click "New concept" to create one')}
          </div>
        ) : (
          <div className="cp-list">
            {pool.map((entry) => (
              <PoolConceptCard
                key={entry.name}
                entry={entry}
                open={openName === entry.name}
                filtered={poolFilter === entry.name}
                onToggle={() => toggleOpen(entry.name)}
                onFilter={() => onTogglePoolFilter(entry.name)}
                onRenamed={(from, to) => setOpenName(openName === from ? to : openName)}
                drag={{
                  draggable: !busy && !poolInvalid,
                  over: dragOver?.name === entry.name ? dragOver.pos : null,
                  onDragStart: (event) => {
                    dragNameRef.current = entry.name
                    event.dataTransfer.setData('text/plain', entry.name)
                    event.dataTransfer.effectAllowed = 'move'
                  },
                  onDragEnd: endDrag,
                  onDragOver: (event) => {
                    const source = dragNameRef.current
                    if (!source || source === entry.name) return
                    event.preventDefault()
                    const pos = dropPosOf(event)
                    setDragOver((cur) =>
                      cur?.name === entry.name && cur.pos === pos ? cur : { name: entry.name, pos }
                    )
                  },
                  onDragLeave: () => setDragOver((cur) => (cur?.name === entry.name ? null : cur)),
                  onDrop: (event) => void moveCard(event, entry.name, dropPosOf(event))
                }}
                onPoolAction={onPoolAction}
                t={t}
              />
            ))}
          </div>
        ))}
    </section>
  )
}

interface PoolConceptCardProps {
  entry: ConceptPoolEntryView
  open: boolean
  /** 该概念正处于概念池筛选态（下方列表只看它的成分股） */
  filtered: boolean
  onToggle: () => void
  /** 漏斗按钮：选中 / 取消该概念的成分股筛选 */
  onFilter: () => void
  /** 重命名成功后同步父级的展开态（卡片按 name 作 key 会重挂载） */
  onRenamed: (from: string, to: string) => void
  /** 拖拽排序（父级下发：是否可拖 + 落点指示 + 事件） */
  drag: CardDrag
  onPoolAction: (action: ConceptPoolAction) => Promise<string | null>
  t: Translate
}

/** 概念卡拖拽排序的下发属性（展开挂到卡片根节点） */
interface CardDrag {
  draggable: boolean
  over: 'before' | 'after' | null
  onDragStart: (event: DragEvent<HTMLElement>) => void
  onDragEnd: () => void
  onDragOver: (event: DragEvent<HTMLElement>) => void
  onDragLeave: () => void
  onDrop: (event: DragEvent<HTMLElement>) => void
}

/**
 * 单个概念列表卡片：头行（chevron + 名称 + 股票数徽记）+ 筛选 / 重命名 / 删除图标按钮；展开后通栏列出关联个股（仅展示）。
 * 重命名 = 行内输入框（Enter 保存 / Esc 或失焦取消）；删除 = 卡片内二次确认（红色描边）
 */
function PoolConceptCard({
  entry,
  open,
  filtered,
  onToggle,
  onFilter,
  onRenamed,
  drag,
  onPoolAction,
  t
}: PoolConceptCardProps) {
  const [mode, setMode] = useState<'view' | 'rename' | 'confirm'>('view')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const renameRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (mode === 'rename') renameRef.current?.focus()
  }, [mode])

  const backToView = () => {
    setMode('view')
    setError(null)
  }

  // 重命名：空名 / 同名 = 取消；撞名等服务端错误就地提示（留在输入态）
  const submitRename = async () => {
    const to = renameRef.current?.value.trim() ?? ''
    if (!to || to === entry.name) {
      backToView()
      return
    }
    if (busy) return
    setBusy(true)
    setError(null)
    const err = await onPoolAction({ action: 'rename', name: entry.name, to })
    setBusy(false)
    if (err) {
      setError(err)
      return
    }
    onRenamed(entry.name, to)
    backToView()
  }

  const submitDelete = async () => {
    if (busy) return
    setBusy(true)
    setError(null)
    const err = await onPoolAction({ action: 'delete', name: entry.name })
    setBusy(false)
    if (err) setError(err)
    else backToView()
  }

  return (
    <div
      className={`cp-card${open && mode === 'view' ? ' open' : ''}${mode === 'confirm' ? ' confirm' : ''}${
        filtered ? ' filtered' : ''
      }${drag.over ? ` drag-${drag.over}` : ''}`}
      title={drag.draggable && mode === 'view' ? t('拖拽可调整顺序|Drag to reorder') : undefined}
      draggable={drag.draggable && mode === 'view'}
      onDragStart={drag.onDragStart}
      onDragEnd={drag.onDragEnd}
      onDragOver={drag.onDragOver}
      onDragLeave={drag.onDragLeave}
      onDrop={drag.onDrop}
    >
      {mode === 'view' && (
        <>
          <button type="button" className="cp-card-btn" aria-expanded={open} onClick={onToggle}>
            <Chevron />
            <span className="cp-card-name">{entry.name}</span>
            <span className="cp-card-count" title={t('关联股票数|Linked stocks')}>
              {entry.stocks.length.toLocaleString()}
            </span>
          </button>
          <button
            type="button"
            className={`cp-icon-btn cp-filter${filtered ? ' on' : ''}`}
            title={filtered ? t('取消筛选|Clear filter') : t('只看该概念的股票|Show only this concept’s stocks')}
            aria-pressed={filtered}
            aria-label={`${filtered ? t('取消筛选|Clear filter') : t('筛选|Filter')} ${entry.name}`}
            onClick={onFilter}
          >
            <FunnelIcon />
          </button>
          <button
            type="button"
            className="cp-icon-btn"
            title={t('重命名|Rename')}
            aria-label={`${t('重命名|Rename')} ${entry.name}`}
            onClick={() => setMode('rename')}
          >
            <PencilIcon />
          </button>
          <button
            type="button"
            className="cp-icon-btn"
            title={t('删除|Delete')}
            aria-label={`${t('删除|Delete')} ${entry.name}`}
            onClick={() => setMode('confirm')}
          >
            <TrashIcon />
          </button>
        </>
      )}
      {mode === 'rename' && (
        <>
          <input
            ref={renameRef}
            className="cc-add-input cp-rename"
            type="text"
            maxLength={30}
            autoComplete="off"
            defaultValue={entry.name}
            disabled={busy}
            aria-label={t('概念名称|Concept name')}
            onBlur={() => {
              if (!busy) backToView()
            }}
            onKeyDown={(event) => onInputKey(event, () => void submitRename(), backToView)}
          />
          <button
            type="button"
            className="cp-icon-btn"
            title={t('取消|Cancel')}
            aria-label={t('取消|Cancel')}
            onClick={backToView}
          >
            <XIcon />
          </button>
        </>
      )}
      {mode === 'confirm' && (
        <>
          <span className="cp-confirm-text">
            {entry.stocks.length > 0
              ? t(
                  `删除后 ${entry.stocks.length} 只股将取消关联，确认删除？|After deletion ${entry.stocks.length} stocks will be unlinked. Delete?`
                )
              : t('确认删除该概念？|Delete this concept?')}
          </span>
          <button
            type="button"
            className="tb-btn cc-reset cp-danger"
            disabled={busy}
            onClick={() => void submitDelete()}
          >
            {t('删除|Delete')}
          </button>
          <button type="button" className="tb-btn cc-reset" onClick={backToView}>
            {t('取消|Cancel')}
          </button>
        </>
      )}
      {error && (
        <div className="cc-add-error" role="alert">
          {t(error)}
        </div>
      )}
      {open && mode === 'view' && (
        <div className="cp-panel">
          {entry.stocks.length === 0 ? (
            <div className="cp-panel-empty">
              {t(
                '暂无关联股票：点击下方个股卡片的代码加入|No linked stocks: click a stock code on the cards below to add'
              )}
            </div>
          ) : (
            <ul className="cp-stocks" aria-label={t('关联股票|Linked stocks')}>
              {entry.stocks.map((stock) => (
                <li key={stock.code} className="cp-stock">
                  <span className="cp-stock-code">{stock.code}</span>
                  <span className="cp-stock-name">{stock.name}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

interface StockCardProps {
  card: ConceptCardRecord
  concepts: string[]
  onToggleConcept: (concept: string) => void
  /** 添加概念 / 概念池变更成功后触发：父组件 router.refresh() 重跑服务端筛选，拿回最新卡片与概念池 */
  onAdded: () => void
  /** 概念池全部概念（cc-code 菜单列出） */
  pool: ConceptPoolEntryView[]
  /** 该股当前所属概念（一股最多一个；null = 未关联） */
  poolConcept: string | null
  onPoolAction: (action: ConceptPoolAction) => Promise<string | null>
  t: Translate
}

/**
 * 个股卡片：头行（名称 → 行情看板 / 代码（点击加入概念池）/ 板块 / 「推荐 N」）+ 行业 / 主业 文本行
 * + 概念（可点筛选，> 阈值折叠；行尾可添加概念）+ 推荐 pills + 炒作折叠盒
 */
function StockCard({ card, concepts, onToggleConcept, onAdded, pool, poolConcept, onPoolAction, t }: StockCardProps) {
  // 概念折叠态：超过阈值时折叠态只渲染前 N 个标签、展开态全部渲染；切换按钮始终位于标签下方，不随展开上移
  const [expanded, setExpanded] = useState(false)
  // 添加概念：adding = 标签行内显示输入框；saving = 请求中（失焦不关闭、重复回车忽略）；addError = 标签下方红色小字
  const [adding, setAdding] = useState(false)
  const [saving, setSaving] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const addInputRef = useRef<HTMLInputElement>(null)
  // 概念池菜单：menu = 代码下方弹出概念列表；poolCreating = 菜单内新建概念输入框；poolBusy = 请求中；poolError = 菜单内红色小字
  const [menu, setMenu] = useState(false)
  const [poolCreating, setPoolCreating] = useState(false)
  const [poolBusy, setPoolBusy] = useState(false)
  const [poolError, setPoolError] = useState<string | null>(null)
  const poolInputRef = useRef<HTMLInputElement>(null)
  const closeMenu = () => {
    setMenu(false)
    setPoolCreating(false)
    setPoolError(null)
  }
  const menuWrapRef = useDismiss(menu, closeMenu)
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

  // 输入框出现即聚焦
  useEffect(() => {
    if (adding) addInputRef.current?.focus()
  }, [adding])

  useEffect(() => {
    if (poolCreating) poolInputRef.current?.focus()
  }, [poolCreating])

  const closeAdd = () => {
    setAdding(false)
    setAddError(null)
  }

  // 保存：POST /api/concept-cards 写回源文件；成功后收起输入、展开全部标签（新概念在末尾）并通知父组件刷新
  const submitAdd = async () => {
    const concept = addInputRef.current?.value.trim() ?? ''
    if (!concept || saving) return
    setSaving(true)
    setAddError(null)
    try {
      const response = await fetch('/api/concept-cards', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: card.code, concept })
      })
      const payload = (await response.json().catch(() => null)) as { result?: string } | null
      if (response.ok && payload?.result === 'ok') {
        closeAdd()
        setExpanded(true)
        onAdded()
      } else {
        setAddError(
          response.ok && payload?.result === 'duplicate'
            ? ADD_DUPLICATE_TEXT
            : (ADD_ERROR_BY_STATUS[response.status] ?? ADD_FAILED_TEXT)
        )
      }
    } catch {
      setAddError(ADD_FAILED_TEXT)
    } finally {
      setSaving(false)
    }
  }

  // 回车保存 / Esc 取消；输入法合成中的按键不处理（中文选词回车不触发保存）
  const onAddKey = (event: ReactKeyboardEvent<HTMLInputElement>) => onInputKey(event, () => void submitAdd(), closeAdd)

  // 概念池：选概念 / 取消关联（独占：服务端先从其他概念移除再加入目标）；成功关菜单并由父组件刷新（卡片按新池显示已关联态）
  const pickConcept = async (concept: string | null) => {
    if (concept !== null && concept === poolConcept) {
      closeMenu()
      return
    }
    if (poolBusy) return
    setPoolBusy(true)
    setPoolError(null)
    const err = await onPoolAction({ action: 'assign', code: card.code, concept })
    setPoolBusy(false)
    if (err) setPoolError(err)
    else closeMenu()
  }

  // 菜单内新建概念：先 create（不刷新）再 assign（成功后父组件刷新）；任一步失败留在菜单并提示
  const submitPoolCreate = async () => {
    const name = poolInputRef.current?.value.trim() ?? ''
    if (!name || poolBusy) return
    setPoolBusy(true)
    setPoolError(null)
    const err =
      (await postPoolAction({ action: 'create', name })) ??
      (await onPoolAction({ action: 'assign', code: card.code, concept: name }))
    setPoolBusy(false)
    if (err) setPoolError(err)
    else closeMenu()
  }

  return (
    <article className="cc-card">
      <header className="cc-head">
        <Link className="cc-name" href={href}>
          {card.name}
        </Link>
        {/* 代码 = 概念池入口：点击弹出概念菜单；已关联时实底品牌蓝 + 概念名（.on） */}
        <div className="cc-pool" ref={menuWrapRef}>
          <button
            type="button"
            className={`cc-code${poolConcept ? ' on' : ''}`}
            aria-haspopup="menu"
            aria-expanded={menu}
            title={
              poolConcept
                ? t(
                    `已加入概念池「${poolConcept}」，点击更换或取消|In concept pool "${poolConcept}", click to change or unlink`
                  )
                : t('点击加入概念池|Click to add to a concept pool')
            }
            onClick={() => (menu ? closeMenu() : setMenu(true))}
          >
            {card.code}
            {poolConcept && <span className="cc-code-pool">{poolConcept}</span>}
          </button>
          {menu && (
            <div className="cc-menu" role="menu" aria-label={t('加入概念池|Add to concept pool')}>
              <div className="cc-menu-title">{t('加入概念池|Add to concept pool')}</div>
              {pool.length === 0 && !poolCreating && (
                <div className="cc-menu-empty">{t('还没有概念|No concepts yet')}</div>
              )}
              {[...pool].reverse().map((entry) => (
                <button
                  key={entry.name}
                  type="button"
                  role="menuitem"
                  className={`cc-menu-item${entry.name === poolConcept ? ' on' : ''}`}
                  disabled={poolBusy}
                  onClick={() => void pickConcept(entry.name)}
                >
                  <span className="cc-menu-name">{entry.name}</span>
                  <b>{entry.stocks.length.toLocaleString()}</b>
                </button>
              ))}
              {poolCreating ? (
                <input
                  ref={poolInputRef}
                  className="cc-add-input cc-menu-input"
                  type="text"
                  maxLength={30}
                  autoComplete="off"
                  disabled={poolBusy}
                  placeholder={t('新概念名称，回车保存|New concept name, Enter to save')}
                  aria-label={t('新概念名称|New concept name')}
                  onBlur={() => {
                    if (!poolBusy) setPoolCreating(false)
                  }}
                  onKeyDown={(event) =>
                    onInputKey(
                      event,
                      () => void submitPoolCreate(),
                      () => setPoolCreating(false)
                    )
                  }
                />
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="cc-menu-item cc-menu-new"
                  disabled={poolBusy}
                  onClick={() => {
                    setPoolError(null)
                    setPoolCreating(true)
                  }}
                >
                  <PlusIcon />
                  {t('新建概念…|New concept…')}
                </button>
              )}
              {poolConcept && (
                <>
                  <div className="cc-menu-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="cc-menu-item cc-menu-detach"
                    disabled={poolBusy}
                    onClick={() => void pickConcept(null)}
                  >
                    {t(`取消关联「${poolConcept}」|Unlink from "${poolConcept}"`)}
                  </button>
                </>
              )}
              {poolError && (
                <div className="cc-add-error" role="alert">
                  {t(poolError)}
                </div>
              )}
            </div>
          )}
        </div>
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
      <div className="cc-tags">
        {conceptChips(shownConcepts)}
        {adding ? (
          <input
            ref={addInputRef}
            className="cc-add-input"
            type="text"
            maxLength={30}
            autoComplete="off"
            placeholder={t('新概念，回车保存|New concept, Enter to save')}
            aria-label={t('新概念名称|New concept name')}
            onBlur={() => {
              if (!saving) closeAdd()
            }}
            onKeyDown={onAddKey}
          />
        ) : (
          <button
            type="button"
            className="cc-add"
            title={t('给这张卡片添加一个概念|Add a concept to this card')}
            onClick={() => {
              setAddError(null)
              setAdding(true)
            }}
          >
            <PlusIcon />
            {t('添加概念|Add concept')}
          </button>
        )}
      </div>
      {addError && (
        <div className="cc-add-error" role="alert">
          {t(addError)}
        </div>
      )}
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
