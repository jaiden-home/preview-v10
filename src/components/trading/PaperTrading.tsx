'use client'

import Link from 'next/link'
import { useEffect, useMemo, useRef, useState } from 'react'
import ThemeToggle from '@/components/terminal/ThemeToggle'
import PeriodGroup from '@/components/terminal/PeriodGroup'
import ChartTools from '@/components/terminal/ChartTools'
import InfoTable from '@/components/terminal/InfoTable'
import { useLocale } from '@/components/terminal/useLocale'
import { useChartTerminal } from '@/components/terminal/useChartTerminal'
import { POLL_INTERVAL_MS } from '@/lib/chart/constants'
import type { InfoSnapshot } from '@/lib/chart/terminal'
import { fetchQuoteSnapshot } from '@/lib/chart/api'
import { parseSymbolCode, type QuoteSnapshot } from '@/lib/chart/types'
import OrderPanel from './OrderPanel'
import PositionsTable from './PositionsTable'
import TradesTable from './TradesTable'
import TradeSummary from './TradeSummary'
import {
  calcEquity,
  createInitialAccount,
  dayKeyOf,
  loadAccount,
  loadSelectedSymbol,
  saveAccount,
  unfreezePositions,
  type TradingAccount
} from '@/lib/trading/account'
import { applyTradeEvent } from '@/lib/trading/events'
import { msg } from '@/lib/trading/messages'
import { dailySignals } from '@/lib/trading/signal'
import { round2, type TradeSide } from '@/lib/trading/rules'
import TradeToast from './TradeToast'
import { useNotice } from './useNotice'

/** 模拟交易默认标的（首页默认为上证指数，不可交易） */
const DEFAULT_TRADING_SYMBOL = { market: 'sh', ticker: '600519' }

/**
 * 模拟交易页：本地虚拟账户（localStorage 持久化）+ BFF 行情 15s 轮询。
 * A 股语义：整手买入、T+1 卖出、涨跌停校验、佣金/印花税/过户费。
 * 行情图表复用 ChartTerminal（分时/多周期 K 线 + 指标），与交易标的双向同步；
 * 图表生命周期与控件状态由 useChartTerminal 统一封装。
 */
export default function PaperTrading() {
  const { locale, t } = useLocale()

  const [account, setAccount] = useState<TradingAccount | null>(null)
  const [selected, setSelected] = useState(DEFAULT_TRADING_SYMBOL)
  const [quotes, setQuotes] = useState<Record<string, QuoteSnapshot>>({})
  const [side, setSide] = useState<TradeSide>('buy')
  const [tab, setTab] = useState<'positions' | 'trades'>('positions')
  // Toast 通知（§3.9 双轨）：交易反馈（trade）在委托面板内弹出，账户级（global）页面底部弹出
  const { notice, notify } = useNotice()
  // 移动端底部弹层（交易坞）展开态；桌面无交易坞，恒为收合（§3.11）
  const [panelOpen, setPanelOpen] = useState(false)
  const [info, setInfo] = useState<InfoSnapshot>(() => ({
    dataList: [],
    hovered: null,
    fundamental: {},
    intraday: false
  }))

  const accountRef = useRef<TradingAccount | null>(null)
  const quotesRef = useRef<Record<string, QuoteSnapshot>>({})
  const chartContainerRef = useRef<HTMLDivElement>(null)
  const selectedCode = `${selected.market}${selected.ticker}`

  // 行情图表：账户就绪（DOM 渲染）后初始化（默认日 K），标的切换由钩子自动同步
  const chart = useChartTerminal({
    containerRef: chartContainerRef,
    symbol: selected,
    enabled: account != null,
    onInfoUpdate: setInfo
  })

  // ?date= 深链定位目标（挂载时解析写入；数据就绪消费后置空，见下方 effect）
  const scrollTargetRef = useRef<number | null>(null)

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAccount(loadAccount() ?? createInitialAccount())
    // ?symbol= 深链（与 /dashboard 同款 parseSymbolCode 口径）：优先于本地偏好，
    // 非法代码回退 localStorage 偏好/默认标的；页内切标的不回写 URL（刷新回退）
    const params = new URLSearchParams(window.location.search)
    const deep = parseSymbolCode(params.get('symbol') ?? '')
    setSelected(deep ?? loadSelectedSymbol() ?? DEFAULT_TRADING_SYMBOL)
    // ?date=yyyy-mm-dd 深链定位（策略页成交/持仓跳转）：数据就绪后滚动到该日柱（一次性）
    const date = params.get('date') ?? ''
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const [y, m, d] = date.split('-').map(Number)
      scrollTargetRef.current = new Date(y, m - 1, d).getTime()
    }
  }, [])

  // 深链定位：目标日柱进入已加载窗口即滚动过去（非交易日取其后首根柱；越界静默放弃）
  useEffect(() => {
    const target = scrollTargetRef.current
    if (target == null || info.intraday || info.dataList.length === 0) {
      return
    }
    const bar = info.dataList.find((b) => b.timestamp >= target)
    if (bar != null) {
      scrollTargetRef.current = null
      chart.scrollToTimestamp(bar.timestamp)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随数据列表判发；一次性消费后 ref 置空，chart 方法逐渲染重建不入依赖
  }, [info.dataList])

  // refs 供轮询闭包读取最新值
  useEffect(() => {
    accountRef.current = account
  }, [account])
  useEffect(() => {
    quotesRef.current = quotes
  }, [quotes])

  // 账户变更即持久化
  useEffect(() => {
    if (account != null) {
      saveAccount(account)
    }
  }, [account])

  // 策略买卖点徽记（复用 /simtrade 的 SIM_SIGNAL 指标通道，§3.13 机制共享）：
  // 对当前标的已加载日 K **全历史**因果求值（startDate = 首根 bar，规则同 /simtrade），
  // 整段 B/S 序列全量标注在日 K 柱上（B 红/S 蓝白字圆徽）；末柱收盘随 15s 轮询变化、
  // 换标的/加载数据即重算刷新；非日周期/分时不注入（指标本身亦仅日周期绘制）
  const lastBar = info.dataList.at(-1)
  const signalBarsKey =
    info.intraday || chart.periodKey !== '1d'
      ? ''
      : `${selectedCode}|${info.dataList.length}|${lastBar?.timestamp ?? 0}|${lastBar?.close ?? 0}`
  useEffect(() => {
    if (signalBarsKey === '' || info.dataList.length === 0) {
      return
    }
    chart.setSimSignals(dailySignals(info.dataList, dayKeyOf(info.dataList[0].timestamp)))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅随数据签名（标的|根数|末柱时间戳/收盘）重算；chart 方法逐渲染重建，入依赖会每帧重跑
  }, [signalBarsKey])

  // 弹层展开时 Escape 收起
  useEffect(() => {
    if (!panelOpen) {
      return
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPanelOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [panelOpen])

  const positionKey = useMemo(
    () =>
      (account?.positions ?? [])
        .map((p) => p.code)
        .sort()
        .join(','),
    [account]
  )

  // 行情轮询：当前标的 + 持仓标的，3s 一次（与终端一致）；跨交易日滚动当日盈亏基准
  useEffect(() => {
    const codes = Array.from(new Set([selectedCode, ...positionKey.split(',').filter(Boolean)]))
    if (codes.length === 0) {
      return
    }
    let cancelled = false
    const tick = async () => {
      const snapshots = await Promise.all(codes.map((code) => fetchQuoteSnapshot(code)))
      if (cancelled) {
        return
      }
      const next: Record<string, QuoteSnapshot> = {}
      snapshots.forEach((snapshot, i) => {
        if (snapshot != null) {
          next[codes[i]] = snapshot
        }
      })
      if (Object.keys(next).length === 0) {
        return
      }
      quotesRef.current = { ...quotesRef.current, ...next }
      setQuotes((prev) => ({ ...prev, ...next }))

      const acc = accountRef.current
      const today = dayKeyOf(Date.now())
      if (acc != null && acc.dayKey !== today) {
        const rolled = unfreezePositions(acc, today)
        const { totalAssets } = calcEquity(rolled, priceMapOf(rolled, quotesRef.current))
        setAccount({ ...rolled, dayKey: today, dayStartEquity: totalAssets })
      }
    }
    void tick()
    const timer = setInterval(() => void tick(), POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [selectedCode, positionKey])

  const priceMap = useMemo(() => priceMapOf(account, quotes), [account, quotes])
  const equity = account != null ? calcEquity(account, priceMap) : null

  // 交易坞摘要（§3.11）：当前标的现价与涨跌
  const dockQuote = quotes[selectedCode] ?? null
  const dockPrice = dockQuote?.price ?? null
  const dockChange =
    dockQuote != null && dockPrice != null && dockQuote.prevClose != null && dockQuote.prevClose > 0
      ? {
          abs: round2(dockPrice - dockQuote.prevClose),
          pct: ((dockPrice - dockQuote.prevClose) / dockQuote.prevClose) * 100
        }
      : null
  const dockClass = dockChange == null || dockChange.abs === 0 ? 'flat' : dockChange.abs > 0 ? 'up' : 'down'

  const handleSubmit = (orderSide: TradeSide, price: number, qty: number) => {
    if (account == null) {
      return
    }
    const quote = quotes[selectedCode]
    // UI → 用户事件 → 事件引擎（规则校验 + 现价成交 + 账务），与 /simtrade 服务端结算同一管线
    const outcome = applyTradeEvent(
      account,
      {
        type: 'place_order',
        side: orderSide,
        code: selectedCode,
        name: quote?.name ?? selectedCode,
        price,
        qty,
        ts: Date.now()
      },
      { prevClose: quote?.prevClose ?? null, lastPrice: quote?.price ?? null }
    )
    if (outcome.kind === 'rejected') {
      notify('err', t(outcome.rejection.message), 'trade')
      return
    }
    if (outcome.kind === 'executed') {
      setAccount(outcome.account)
      notify(
        'ok',
        t(
          msg(orderSide === 'buy' ? 'order_filled_buy' : 'order_filled_sell', {
            code: selectedCode,
            qty,
            price: outcome.price.toFixed(2)
          })
        ),
        'trade'
      )
    }
  }

  const handleReset = () => {
    if (
      !window.confirm(
        t(
          '确定重置模拟账户？将清空全部持仓与记录。|Reset the paper account? All positions and records will be cleared.'
        )
      )
    ) {
      return
    }
    setAccount(createInitialAccount())
    notify('ok', t(msg('account_reset')), 'global')
  }

  return (
    <div className={`trade-page${panelOpen ? ' sheet-open' : ''}`}>
      {/* 单一滚动容器：工具栏为首子元素随内容一起滚动（不固定悬浮），避免嵌套滚动导致面板内容被裁剪 */}
      <div className="trade-scroll">
        <div className="toolbar">
          <div className="toolbar-item">
            <Link className="tb-btn tb-clear" href="/dashboard">
              ← {t('返回行情|Back to chart')}
            </Link>
          </div>
          <ThemeToggle t={t} onToggle={chart.toggleTheme} id="theme-btn-top" itemClassName="theme-at-top" />
        </div>

        {account == null || equity == null ? (
          <div className="trade-loading">{t('加载中|Loading')}…</div>
        ) : (
          <div className="trade-main">
            <section className="trade-card trade-chart">
              <div className="trade-chart-toolbar">
                {/* 返回行情（移动端，§3.11）：微信式左箭头图标按钮，与周期分段同行；
                    桌面隐藏，保留顶部工具栏文字链 */}
                <Link className="tb-btn tb-back" href="/dashboard" aria-label={t('返回行情|Back to chart')}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                    <path d="M15 5l-7 7 7 7" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </Link>
                {/* 精简周期组：仅日/周/月 */}
                <PeriodGroup simple activeKey={chart.periodKey} t={t} onChange={chart.changePeriod} />
                <div className="tb-divider" />
                {/* 移动端（§3.11）：强制换行——行 1 = 返回 + 周期 + 主题，行 2 = 功能按钮；桌面隐藏 */}
                <div className="tb-line-break" aria-hidden="true" />
                <ChartTools
                  t={t}
                  idPrefix="trade-"
                  mainIndicators={chart.mainIndicators}
                  subIndicators={chart.subIndicators}
                  onMainIndicatorChange={chart.toggleMainIndicator}
                  onSubIndicatorChange={chart.toggleSubIndicator}
                  activeTool={chart.activeTool}
                  onDrawingSelect={chart.selectDrawing}
                  onClearDrawings={chart.clearDrawings}
                />
                {/* 主题开关双位渲染：移动端并入图表工具栏（对齐首页），桌面隐藏于此（§3.11） */}
                <ThemeToggle t={t} onToggle={chart.toggleTheme} id="theme-btn-chart" itemClassName="theme-in-chart" />
              </div>
              <InfoTable info={info} locale={locale} />
              {/* klinecharts 画布容器（客户端初始化，不参与 SSR） */}
              <div className="trade-chart-body" ref={chartContainerRef} />
            </section>
            {/* 委托面板：桌面为右列单卡三段式（行情 → 交易 → 资产）；
               移动端转悬浮交易坞（收合仅露坞条）+ 底部弹层（§3.11） */}
            <section
              id="trade-order-panel"
              className={`trade-card trade-panel${panelOpen ? ' open' : ''}`}
              role={panelOpen ? 'dialog' : undefined}
              aria-modal={panelOpen ? true : undefined}
              aria-label={t('委托交易|Order ticket')}
            >
              <button
                className="trade-dock-bar"
                type="button"
                aria-expanded={panelOpen}
                aria-controls="trade-order-panel"
                onClick={() => setPanelOpen((v) => !v)}
              >
                <svg
                  className="dock-chevron"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <path d="M6 15l6-6 6 6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span className="dock-symbol">
                  <span className="dock-name">{dockQuote?.name ?? selectedCode}</span>
                  <span className="dock-code">{selectedCode}</span>
                </span>
                {dockPrice != null && (
                  <span className="dock-quote">
                    <span className={`dock-price ${dockClass}`}>{dockPrice.toFixed(2)}</span>
                    {dockChange != null && (
                      <span className={`dock-change ${dockClass}`}>
                        {dockChange.abs > 0 ? '+' : ''}
                        {dockChange.abs.toFixed(2)} ({dockChange.pct > 0 ? '+' : ''}
                        {dockChange.pct.toFixed(2)}%)
                      </span>
                    )}
                  </span>
                )}
              </button>
              <div className="trade-panel-body">
                <OrderPanel
                  t={t}
                  side={side}
                  onSideChange={setSide}
                  code={selectedCode}
                  quote={quotes[selectedCode] ?? null}
                  account={account}
                  onSubmit={handleSubmit}
                />
                <TradeSummary t={t} account={account} equity={equity} onReset={handleReset} />
              </div>
              {/* 交易 Toast（§3.9 v2.53）：成交/拒单反馈在委托面板内弹出 */}
              {notice != null && notice.scope === 'trade' && <TradeToast notice={notice} />}
            </section>
            <section className="trade-card trade-records">
              {/* 移动端（§3.11）：滑块式分段（.tabs-thumb 平移），桌面为常规标签按钮 */}
              <div className={`trade-tabs${tab === 'trades' ? ' trades' : ''}`}>
                <span className="tabs-thumb" aria-hidden="true" />
                <button
                  className={`tb-btn${tab === 'positions' ? ' active' : ''}`}
                  type="button"
                  onClick={() => setTab('positions')}
                >
                  {t('持仓|Positions')}({account.positions.length})
                </button>
                <button
                  className={`tb-btn${tab === 'trades' ? ' active' : ''}`}
                  type="button"
                  onClick={() => setTab('trades')}
                >
                  {t('成交记录|Trades')}({account.trades.length})
                </button>
              </div>
              {tab === 'positions' ? (
                <PositionsTable t={t} positions={account.positions} quotes={quotes} />
              ) : (
                <TradesTable t={t} trades={account.trades} locale={locale} />
              )}
            </section>
          </div>
        )}
      </div>

      {/* 移动端弹层遮罩（桌面经 CSS 恒不显示） */}
      {panelOpen && <div className="trade-sheet-mask" aria-hidden="true" onClick={() => setPanelOpen(false)} />}

      {/* 全局 Toast（§3.9 v2.53）：仅账户级/系统级反馈，交易反馈见委托面板内 */}
      {notice != null && notice.scope === 'global' && <TradeToast notice={notice} />}
    </div>
  )
}

/** code -> 现价映射（持仓缺价回退成本价） */
const priceMapOf = (account: TradingAccount | null, quotes: Record<string, QuoteSnapshot>): Record<string, number> => {
  const map: Record<string, number> = {}
  for (const p of account?.positions ?? []) {
    const price = quotes[p.code]?.price
    if (price != null) {
      map[p.code] = round2(price)
    }
  }
  return map
}
