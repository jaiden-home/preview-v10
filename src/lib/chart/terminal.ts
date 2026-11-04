import type {
  AxisCreateRangeCallback,
  AxisCreateTicksCallback,
  AxisTick,
  CandleTooltipLegendsCustomCallback,
  Chart,
  DataLoader,
  KLineData,
  Period,
  TooltipLegend
} from 'klinecharts'
import type { FundamentalData, QuoteSnapshot } from './types'
import { symbolCode } from './types'
import { fetchQuoteSnapshot } from './api'
import {
  CN_DOWN_COLOR,
  CN_FLAT_COLOR,
  CN_UP_COLOR,
  COMPACT_AXIS_STYLES,
  COMPACT_AXIS_STYLES_RESTORE,
  DEFAULT_AXIS_GAP,
  MOBILE_VIEWPORT_MAX,
  PERCENT_Y_AXIS_NAME,
  TIME_SHARE_AXIS_GAP,
  TIME_SHARE_TOTAL_BARS,
  findPeriodOption,
  type PeriodKey
} from './constants'
import {
  resetTimeShareState,
  symmetricRangeAround,
  timeShareAnchorIndex,
  timeShareState,
  TIME_SHARE_X_ANCHORS
} from './timeshare'
import { setupChartRegisters } from './registers'
import { createDataLoader } from './data-loader'
import { resetSimSignalState, simSignalState } from './sim-signal'
import { parseCnBarTime } from './utils'
import type { Locale } from '../i18n'
import type { SignalPoint } from '../trading/signal'

/** 信息表格快照（控制器 → React 单向数据流） */
export interface InfoSnapshot {
  dataList: KLineData[]
  hovered: KLineData | null
  fundamental: FundamentalData
  intraday: boolean
}

export interface ChartTerminalOptions {
  container: HTMLElement
  symbol: { market: string; ticker: string }
  initialBars: import('klinecharts').KLineData[] | null
  initialQuote: QuoteSnapshot | null
  locale: Locale
  /** 初始深色主题：客户端导航保留 #app.dark 时，画布须以当前主题初始化（默认浅色） */
  dark?: boolean
  /** 自定义数据加载器（极速模拟回放页注入；缺省走 BFF 实时加载器） */
  dataLoader?: DataLoader
  /** 是否拉取真实行情快照补充基本面（回放页传 false：不混入实时行情，基本面经 setFundamental 注入） */
  pollQuote?: boolean
  /** 信息表格数据变更（十字光标 / 数据刷新 / 基本面到达） */
  onInfoUpdate: (snapshot: InfoSnapshot) => void
  /** 切换标的后行情快照到达（更新按钮文案等） */
  onQuoteArrived?: (quote: QuoteSnapshot) => void
  /** 绘图完成（用于清除工具栏激活态） */
  onDrawingEnd?: () => void
}

/**
 * 图表终端控制器：封装 klinecharts 的全部命令式交互
 * （初始化/注册、数据加载、分时状态机、十字光标联动、主题、绘图、指标参数）。
 * React 层只持有状态与渲染，命令通过本类的方法下发。
 * klinecharts 依赖 DOM 与 Canvas，仅在客户端 effect 中实例化。
 */
export class ChartTerminal {
  private chart: Chart | null = null
  private klinechartsModule: typeof import('klinecharts') | null = null
  private readonly disposers: Array<() => void> = []
  private percentAxisId: string | null = null
  private hoverBar: KLineData | null = null
  private mouseSelectEnabled = true
  private activeTool: string | null = null
  private drawingOverlayId: string | null = null
  private latestFundamental: FundamentalData
  private destroyed = false
  /** 当前是否处于紧凑价格轴形态（移动端视口） */
  private compactAxis = false
  /** 已注入的买卖点签名（判重：点集未变不触发重绘） */
  private simSignalsKey = ''

  constructor(private readonly options: ChartTerminalOptions) {
    this.latestFundamental = options.initialQuote?.fundamental ?? {}
    // 徽记底色随主题（卖出蓝 = --tb-active 双值），初始主题与画布一致
    simSignalState.dark = options.dark === true
  }

  // ==================== 生命周期 ====================

  async init(): Promise<void> {
    const klinecharts = await import('klinecharts')
    if (this.destroyed) {
      return
    }
    this.klinechartsModule = klinecharts
    await setupChartRegisters(this.options.locale)

    const chart = klinecharts.init(this.options.container, {
      locale: this.options.locale,
      timezone: 'Asia/Shanghai',
      // 移动端价格轴悬浮图上（inside 轴不占主区宽度）：layout 是此后所有
      // 新建轴（副图 / 分时百分比轴）的 inside 默认，init 后无法再改，只能 override
      layout: { yAxis: { inside: this.isMobileViewport() } }
    })
    if (!chart) {
      return
    }
    this.chart = chart

    // 初始主题跟随页面：setStyles 整体重置样式，须在 A 股配色/提示框等自定义样式应用前执行
    if (this.options.dark) {
      chart.setStyles('dark')
    }

    chart.setDataLoader(
      this.options.dataLoader ??
        createDataLoader({
          chart,
          applyTimeShareTransforms: () => this.applyTimeShareTransforms(),
          calibrateTimeShareFit: (count) => this.calibrateTimeShareFit(count),
          fitTimeShareBars: (count) => this.fitTimeShareBars(count),
          syncTimeShareLastPriceMark: (lastClose) => this.syncTimeShareLastPriceMark(lastClose),
          initial:
            this.options.initialBars != null && this.options.initialBars.length > 0
              ? { code: symbolCode(this.options.symbol), bars: this.options.initialBars }
              : null
        })
    )
    this.setSymbol(this.options.symbol)
    this.applyCnColorScheme()
    this.applyTooltipStyles()
    this.syncAxisCompactness(true)
    chart.createIndicator({ name: 'MA', paneId: 'candle_pane' }, true)
    // 亚像素影线补画：K 线模式常驻（分时进入时移除、退出时重建）
    chart.createIndicator({ name: 'MIN_SHADOW', paneId: 'candle_pane' }, true)
    // 极速模拟买卖点徽记：常驻空态（/simtrade 与 /trade 的策略信号点经 setSimSignals 注入）
    chart.createIndicator({ name: 'SIM_SIGNAL', paneId: 'candle_pane' }, true)
    chart.createIndicator({ name: 'VOL' })
    chart.createIndicator({ name: 'MACD' })
    chart.setPeriod({ span: 1, type: 'day' })
    this.bindCrosshairBridge()
    this.applyTouchPassthrough()
    this.emitInfo()
    // SSR 未提供基本面（上游超时/失败）时客户端补拉（回放页跳过：不混入实时行情）
    if (this.options.initialQuote == null && this.options.pollQuote !== false) {
      void this.refreshQuote(this.options.symbol)
    }
  }

  destroy(): void {
    this.destroyed = true
    for (const dispose of this.disposers) {
      dispose()
    }
    this.disposers.length = 0
    if (this.klinechartsModule != null && this.chart != null) {
      this.klinechartsModule.dispose(this.options.container)
    }
    this.chart = null
    resetTimeShareState()
    resetSimSignalState()
  }

  /** 容器盒尺寸变化时重算画布布局（klinecharts 不会自动跟随容器伸缩，由钩子的 ResizeObserver 调用） */
  resize(): void {
    // 先同步紧凑形态（跨断点时样式变化会改轴宽），再重算布局
    this.syncAxisCompactness()
    this.chart?.resize()
  }

  /** 滚动到指定时间戳的 K 线柱（/trade 深链定位；柱不在已加载窗口内时无效果） */
  scrollToTimestamp(timestamp: number): void {
    this.chart?.scrollToTimestamp(timestamp)
  }

  // ==================== 标的与行情 ====================

  setSymbol(symbol: { market: string; ticker: string }): void {
    this.chart?.setSymbol({ ticker: symbol.ticker, pricePrecision: 2, volumePrecision: 0, market: symbol.market })
    if (this.options.pollQuote !== false) {
      void this.refreshQuote(symbol)
    }
  }

  /** 外部注入基本面并即时刷新信息表格（回放页：pollQuote=false 时由调用方按回放口径供给，如 replayFundamentalOf） */
  setFundamental(data: FundamentalData): void {
    this.latestFundamental = data
    this.emitInfo()
  }

  // ==================== 极速模拟买卖点标记 ====================

  /**
   * 注入/清除买卖点徽记（/simtrade 与 /trade 策略信号共用：徽记点为客户端本地
   * 对单一用户的展示口径，不入服务端账务）。/simtrade 随虚拟日推进补点（最后一枚
   * 即「当日」提示）；/trade 对已加载日 K 全历史求值整段序列；null/空 = 清空。
   * 点集判重后写入模块态并强制重绘（日推进本有增量重绘，此处兜底开局/换标的等时序）。
   */
  setSimSignals(points: SignalPoint[] | null): void {
    const next = points ?? []
    const key = next.map((p) => `${p.timestamp}:${p.signal}`).join(',')
    if (this.simSignalsKey === key) {
      return
    }
    this.simSignalsKey = key
    simSignalState.points = new Map(next.map((p) => [p.timestamp, p.signal]))
    this.chart?.resize()
  }

  private refreshQuote = async (symbol: { market: string; ticker: string }): Promise<void> => {
    const quote = await fetchQuoteSnapshot(symbolCode(symbol))
    if (quote == null || this.destroyed) {
      // 拉取完成（含失败，失败时指标显示 --）后仍整体刷新信息表格
      this.emitInfo()
      return
    }
    this.latestFundamental = quote.fundamental
    this.options.onQuoteArrived?.(quote)
    this.emitInfo()
  }

  // ==================== A 股配色与 tooltip ====================

  private applyCnColorScheme = (): void => {
    // 仅覆盖配色：klinecharts 默认绿涨红跌为美股式。判定基准保持库默认
    // 「今开 vs 今收」（即 A 股阴阳线惯例，通达信/同花顺/东财一致——高开低走
    // 但收在昨收上方仍为绿「假阴线」）；最新价标线则按「现价 vs 昨收」的
    // 涨跌语义着色（与信息栏涨跌幅同源，分时下由 syncTimeShareLastPriceMark 单色覆盖）
    this.chart?.setStyles({
      candle: {
        bar: {
          compareRule: 'current_open',
          upColor: CN_UP_COLOR,
          downColor: CN_DOWN_COLOR,
          upBorderColor: CN_UP_COLOR,
          downBorderColor: CN_DOWN_COLOR,
          upWickColor: CN_UP_COLOR,
          downWickColor: CN_DOWN_COLOR
        },
        priceMark: {
          last: {
            compareRule: 'previous_close',
            upColor: CN_UP_COLOR,
            downColor: CN_DOWN_COLOR,
            noChangeColor: CN_FLAT_COLOR
          }
        }
      },
      indicator: {
        bars: [
          {
            upColor: CN_UP_COLOR,
            downColor: CN_DOWN_COLOR
          }
        ]
      }
    })
  }

  // 时间/开/高/低/收/量 已移至顶部 K 线信息栏，图上 tooltip 不再重复显示，
  // 仅保留 MA 均线数值（颜色与图上均线一致）。
  // 数值实时取自主图 MA 当前状态（设置弹窗改参数、分时移除 MA 时自动跟随）
  private candleTooltipLegendTemplate: CandleTooltipLegendsCustomCallback = (data): TooltipLegend[] => {
    const legends: TooltipLegend[] = []
    const chart = this.chart
    if (chart == null) {
      return legends
    }
    const ma = chart.getIndicators({ paneId: 'candle_pane', name: 'MA' })[0]
    if (ma != null && ma.calcParams.length > 0) {
      const dataIndex = data.current != null ? chart.getDataList().indexOf(data.current) : -1
      const row = (ma.result[dataIndex] ?? {}) as Record<string, number>
      const lineStyles = chart.getStyles().indicator.lines
      const thousands = chart.getThousandsSeparator()
      const decimalFold = chart.getDecimalFold()
      ma.figures.forEach((figure, i) => {
        const color = lineStyles[i % lineStyles.length]?.color ?? ''
        const value = row[figure.key]
        const text = Number.isFinite(value)
          ? decimalFold.format(thousands.format(value.toFixed(ma_precision(ma.precision))))
          : 'n/a'
        legends.push({
          title: { text: figure.title ?? '', color },
          value: { text, color }
        })
      })
    }
    return legends
  }

  private applyTooltipStyles = (): void => {
    this.chart?.setStyles({
      candle: {
        tooltip: {
          // 隐藏首行「股票代码 · 周期」标题行
          title: { show: false },
          legend: {
            template: this.candleTooltipLegendTemplate
          }
        }
      }
    })
  }

  // ==================== 移动端紧凑价格轴 ====================

  private isMobileViewport = (): boolean => window.innerWidth <= MOBILE_VIEWPORT_MAX

  // 移动端价格轴悬浮图上：inside 轴不参与主区宽度分配，画在主区右缘之上，
  // K 线主体占满整个画布宽；同时压缩轴 auto 宽（刻度文本 / 最新价标签 /
  // 十字光标横标签三者取最大，见 constants.ts 注释）。
  // init 与 setTheme 后样式被整体重置须无条件重放（force）；resize 时仅在形态
  // 翻转（跨断点旋转/缩放窗口）才重放，避免每次布局多余 setStyles。
  private syncAxisCompactness = (force = false): void => {
    const compact = this.isMobileViewport()
    if (!force && compact === this.compactAxis) {
      return
    }
    this.compactAxis = compact
    this.reassertAxisInside()
    this.chart?.setStyles(compact ? COMPACT_AXIS_STYLES : COMPACT_AXIS_STYLES_RESTORE)
  }

  /** 重申全部 y 轴的悬浮形态：init 时 layout 定死的 inside 默认在跨断点后会过期 */
  private reassertAxisInside = (): void => {
    this.chart?.overrideYAxis({ inside: this.compactAxis })
  }

  // ==================== 指标 ====================

  toggleMainIndicator = (name: string, on: boolean): void => {
    if (on) {
      this.chart?.createIndicator({ name, paneId: 'candle_pane' }, true)
    } else {
      this.chart?.removeIndicator({ name, paneId: 'candle_pane' })
    }
  }

  toggleSubIndicator = (name: string, on: boolean): void => {
    if (on) {
      this.chart?.createIndicator({ name })
      // 新副图轴的 inside 取 init 时的视口默认，跨断点后创建的需重申悬浮形态
      this.reassertAxisInside()
    } else {
      this.chart?.removeIndicator({ name })
    }
  }

  getIndicatorSnapshot = (): Array<{ name: string; paneId: string; calcParams: number[] }> =>
    (this.chart?.getIndicators() ?? []).map((indicator) => ({
      name: indicator.name,
      paneId: indicator.paneId,
      calcParams: (indicator.calcParams ?? []).map((p) => Number(p))
    }))

  overrideIndicatorParams = (paneId: string, name: string, calcParams: number[]): void => {
    this.chart?.overrideIndicator({ paneId, name, calcParams })
  }

  // ==================== 周期与分时 ====================

  applyPeriodKey = (key: PeriodKey): void => {
    if (key === 'time') {
      this.activateTimeShare()
      return
    }
    const option = findPeriodOption(key)
    if (option == null) {
      return
    }
    const nextPeriod: Period = { span: option.span, type: option.type }
    if (timeShareState.active) {
      this.deactivateTimeShare(nextPeriod)
    } else {
      this.chart?.setPeriod(nextPeriod)
    }
  }

  private identityAxisRange: AxisCreateRangeCallback = ({ defaultRange }) => defaultRange
  private timeShareAxisRange: AxisCreateRangeCallback = ({ defaultRange }) =>
    // 以昨收为中心对称化，基准线位于面板中线
    symmetricRangeAround(timeShareState.prevClose, defaultRange)

  private applyTimeShareStyles = (): void => {
    // 主图切为面积走势线，隐藏高低点标记
    this.chart?.setStyles({
      candle: {
        type: 'area',
        priceMark: { high: { show: false }, low: { show: false } }
      }
    })
  }

  private restoreCandleStyles = (): void => {
    this.chart?.setStyles({
      candle: {
        type: 'candle_solid',
        priceMark: { high: { show: true }, low: { show: true } }
      }
    })
  }

  // 分时全天一屏：按全天 242 分钟定 bar 宽，未交易时段在右侧留白，
  // 已交易 bar 从左侧 09:30 起铺开，锚点位置全天恒定
  private calibrateTimeShareFit = (dataCount: number): void => {
    const chart = this.chart
    if (chart == null) {
      return
    }
    // 逐轮校准：设置 barSpace 后 y 轴宽度可能随刻度文本变化，内容宽随之
    // 改变，需要用稳定后的画布宽重新计算，直到收敛，保证 242 根恰好铺满
    // 内容区，首尾无空隙也无滚动裁切
    let prevWidth = -1
    for (let i = 0; i < 3; i++) {
      chart.resize()
      const canvas = chart.getDom('candle_pane', 'main')?.querySelector('canvas')
      const width = canvas?.getBoundingClientRect().width ?? 0
      if (width <= 0 || width === prevWidth) {
        break
      }
      prevWidth = width
      const space = width / TIME_SHARE_TOTAL_BARS
      if (space < 1) {
        // 低于 barSpaceLimit 下限，保持默认由用户滚动查看
        break
      }
      chart.setBarSpace(space)
      chart.setOffsetRightDistance(Math.max(0, Math.round((TIME_SHARE_TOTAL_BARS - dataCount) * space)))
    }
    // setOffsetRightDistance 不触发布局，补一次全量布局生效
    chart.resize()
  }

  private calibrateTimers: ReturnType<typeof setTimeout>[] = []

  private fitTimeShareBars = (dataCount: number): void => {
    if (dataCount <= 0) {
      return
    }
    // 兜底：轮询始终无更新时也能完成一次复校
    const timer = setTimeout(() => {
      this.calibrateTimeShareFit(dataCount)
    }, 1500)
    this.calibrateTimers.push(timer)
  }

  // 分时 x 轴：A 股交易时段锚点（默认 tick 估算按日期文本宽度，标签会落在 10:46 之类的任意分钟）
  private coordinateOfDataIndex = (dataIndex: number): number | null => {
    const point = this.chart?.convertToPixel({ dataIndex })
    const x = Array.isArray(point) ? point[0]?.x : point?.x
    return typeof x === 'number' ? x : null
  }

  private timeShareXTicks: AxisCreateTicksCallback = ({ range, bounding, defaultTicks }) => {
    const chart = this.chart
    const dataList = chart?.getDataList() ?? []
    const dayKey = timeShareState.dayKey
    if (dataList.length === 0 || dayKey == null) {
      return defaultTicks
    }
    // 数据自 09:30 起铺开时锚点位置全天恒定，未到时段（如午休时的 14:00/15:00）
    // 也按固定下标渲染在右侧留白；否则（停牌复牌等缺失早盘的日线）退回只标注已有 bar
    const openTimestamp = parseCnBarTime(`${dayKey}0930`)
    const fullDayLayout = Number.isFinite(openTimestamp) && dataList[0]?.timestamp === openTimestamp
    // 窄屏只保留首、午休、尾三个锚点
    const anchors =
      bounding.width < 360
        ? TIME_SHARE_X_ANCHORS.filter((a) => a.hhmm === '0930' || a.mergeNoon === true || a.hhmm === '1500')
        : TIME_SHARE_X_ANCHORS
    const ticks: AxisTick[] = []
    for (const anchor of anchors) {
      const timestamp = parseCnBarTime(`${dayKey}${anchor.hhmm}`)
      if (!Number.isFinite(timestamp)) {
        continue
      }
      const dataIndex = dataList.findIndex((bar) => bar.timestamp === timestamp)
      if (dataIndex < 0 && !fullDayLayout) {
        continue
      }
      // 直接以固定下标换算像素：mergeNoon 取 1130/1300 两根相邻 bar 的交界（+0.5）
      let index = dataIndex >= 0 ? dataIndex : timeShareAnchorIndex(anchor.hhmm)
      if (anchor.mergeNoon === true) {
        index += 0.5
      }
      if (index < range.realFrom - 1 || index > range.realTo) {
        continue
      }
      let coord = this.coordinateOfDataIndex(index)
      if (coord == null) {
        continue
      }
      // 首尾标签向内收缩约半字宽，避免被画布边缘裁剪
      coord = Math.min(Math.max(coord, 17), bounding.width - 17)
      ticks.push({ coord, value: timestamp, text: anchor.text })
    }
    return ticks
  }

  private defaultXTicks: AxisCreateTicksCallback = ({ defaultTicks }) => defaultTicks

  // 分时形态整体切换：在 init 数据就绪后与数据注入同帧执行，
  // 旧图（原周期 K 线）保持显示直至此刻被一次重绘替换，无白屏也无中间形态
  private applyTimeShareTransforms = (): void => {
    const chart = this.chart
    if (chart == null) {
      return
    }
    chart.removeIndicator({ name: 'MA', paneId: 'candle_pane' })
    // 分时是面积线图，蜡烛影线补画不再适用
    chart.removeIndicator({ name: 'MIN_SHADOW', paneId: 'candle_pane' })
    chart.createIndicator({ name: 'TIME', paneId: 'candle_pane' }, true)
    // 跨交易日重载时形态已就位，避免重复创建百分比轴
    if (this.percentAxisId == null) {
      this.percentAxisId = chart.createYAxis({ paneId: 'candle_pane', position: 'left', name: PERCENT_Y_AXIS_NAME })
      // 同副图轴：跨断点后新建的百分比轴需重申悬浮形态
      this.reassertAxisInside()
    }
    chart.overrideYAxis({ paneId: 'candle_pane', createRange: this.timeShareAxisRange, gap: TIME_SHARE_AXIS_GAP })
    chart.overrideXAxis({ createTicks: this.timeShareXTicks })
    this.applyTimeShareStyles()
  }

  /**
   * 分时最新价标线/标签着色：库的 compareRule 只有「今开 / 前一根收盘」两种，
   * 分时下前一根收盘是上一分钟价格——下跌日末分钟回拉即整条线误显红色。
   * 改按「现价 vs 全天昨收」定色（与左轴百分比、信息表涨跌同源）；
   * 三色同置方向色后，库内部任一比较分支取到的都是同一颜色。
   * lastClose 缺省取图上最新一根（主题切换重放时数据已在图上）。
   */
  private syncTimeShareLastPriceMark = (lastClose?: number): void => {
    if (!timeShareState.active) {
      return
    }
    const prevClose = timeShareState.prevClose
    const dataList = this.chart?.getDataList() ?? []
    const close = lastClose ?? dataList[dataList.length - 1]?.close
    if (!Number.isFinite(prevClose) || prevClose <= 0 || close == null || !Number.isFinite(close)) {
      return
    }
    const color = close > prevClose ? CN_UP_COLOR : close < prevClose ? CN_DOWN_COLOR : CN_FLAT_COLOR
    this.chart?.setStyles({
      candle: { priceMark: { last: { upColor: color, downColor: color, noChangeColor: color } } }
    })
  }

  private activateTimeShare = (): void => {
    timeShareState.active = true
    // 仅切换周期触发数据加载；指标/坐标轴/样式等形态变更延迟到数据就绪后
    // 与注入同帧应用，加载期间旧图原样保留（与普通周期切换行为一致）
    this.chart?.setPeriod({ span: 1, type: 'minute' })
  }

  private deactivateTimeShare = (nextPeriod: Period | null): void => {
    timeShareState.active = false
    timeShareState.dayKey = null
    timeShareState.prevClose = Number.NaN
    timeShareState.dayOpen = Number.NaN
    timeShareState.dayHigh = Number.NaN
    timeShareState.dayLow = Number.NaN
    timeShareState.lotSize = 100
    timeShareState.isIndex = false
    for (const timer of this.calibrateTimers) {
      clearTimeout(timer)
    }
    this.calibrateTimers = []
    this.chart?.removeIndicator({ name: 'TIME', paneId: 'candle_pane' })
    if (this.percentAxisId != null && this.chart != null) {
      this.chart.removeYAxis({ id: this.percentAxisId })
      this.percentAxisId = null
    }
    this.chart?.overrideYAxis({ paneId: 'candle_pane', createRange: this.identityAxisRange, gap: DEFAULT_AXIS_GAP })
    this.chart?.overrideXAxis({ createTicks: this.defaultXTicks })
    this.restoreCandleStyles()
    // 最新价标线在分时下被置为「vs 昨收」单色，退出时恢复 K 线红涨绿跌语义
    this.applyCnColorScheme()
    this.chart?.createIndicator({ name: 'MA', paneId: 'candle_pane' }, true)
    this.chart?.createIndicator({ name: 'MIN_SHADOW', paneId: 'candle_pane' }, true)
    if (nextPeriod != null) {
      this.chart?.setPeriod(nextPeriod)
    }
  }

  // ==================== 鼠标 K 线选择（右键切换） ====================

  // 开启：klinecharts 默认效果，十字光标 + tooltip 跟随鼠标
  // 关闭：无十字光标，tooltip 固定显示最后一根
  private setMouseSelect = (enabled: boolean) => {
    this.mouseSelectEnabled = enabled
    this.chart?.setStyles({ crosshair: { show: enabled } })
    // 信息表格与 tooltip 行为保持一致：开启跟鼠标，关闭固定最后一根
    this.hoverBar = null
    this.emitInfo()
    if (enabled) {
      // 清除关闭期间钉住的带 paneId 的 crosshair，否则十字线残留在最后一根
      this.chart?.executeAction('onCrosshairChange', null as never)
    } else {
      // 无 x 的 crosshair 会被库归一化指向最后一根，tooltip 随之固定
      this.chart?.executeAction('onCrosshairChange', {})
    }
  }

  private bindCrosshairBridge = (): void => {
    const chart = this.chart
    if (chart == null) {
      return
    }
    // 关闭状态下鼠标移动仍会写入带 x 的 crosshair 使 tooltip 跟随，监听变化重新钉回最后一根
    chart.subscribeAction('onCrosshairChange', (data) => {
      if (!this.mouseSelectEnabled && typeof (data as { x?: number })?.x === 'number') {
        chart.executeAction('onCrosshairChange', {})
      }
    })
    // 十字光标悬停时信息栏跟随对应 K 线。
    // 注意：库派发的回调参数是原始 {x, y, paneId}，不含 K 线数据，
    // 需用 x 通过 convertFromPixel 反查 dataIndex 再取 K 线。
    chart.subscribeAction('onCrosshairChange', (data) => {
      const x = (data as { x?: number }).x
      // 关闭鼠标选择时 tooltip 钉在最后一根，信息表格保持一致
      if (!this.mouseSelectEnabled || typeof x !== 'number') {
        this.hoverBar = null
        this.emitInfo()
        return
      }
      const points = chart.convertFromPixel([{ x }]) as Array<{ dataIndex?: number }>
      const dataList = chart.getDataList()
      const index = points[0]?.dataIndex ?? -1
      this.hoverBar = index >= 0 && index < dataList.length ? dataList[index] : null
      this.emitInfo()
    })
    // 数据加载/轮询刷新/周期切换后，若未在悬停则刷新为最新一根
    chart.subscribeAction('onVisibleRangeChange', () => {
      if (this.hoverBar == null) {
        this.emitInfo()
      }
    })

    const container = this.options.container
    const onMouseLeave = () => {
      // 鼠标移出画布时库不派发 onCrosshairChange，需自行恢复显示最后一根
      this.hoverBar = null
      this.emitInfo()
    }
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault()
      this.setMouseSelect(!this.mouseSelectEnabled)
    }
    container.addEventListener('mouseleave', onMouseLeave)
    container.addEventListener('contextmenu', onContextMenu)
    this.disposers.push(() => {
      container.removeEventListener('mouseleave', onMouseLeave)
      container.removeEventListener('contextmenu', onContextMenu)
    })
  }

  // ==================== 移动端触摸穿透 ====================

  /**
   * klinecharts 给内部容器写死 touch-action: none，移动端整张图吃掉所有触摸，
   * 手指落在副指标等区域时页面无法滚动。这里仅保留主图（candle_pane 主绘图区）
   * 的完整手势（拖动平移 / 双指缩放 / 点按十字光标），其余区域放行浏览器纵向滚动。
   * 同时以 capture 拦截这些区域的 touchstart，让 klinecharts 完全不感知触摸：
   * 浏览器接管滚动后只派发 touchcancel，而库不会在 touchcancel 上复位内部手势
   * 状态，若放任其监听触发，会导致下一次触摸整图无响应。桌面端鼠标交互不受影响。
   */
  private applyTouchPassthrough = (): void => {
    const chart = this.chart
    const candleMain = chart?.getDom('candle_pane', 'main')
    const root = chart?.getDom()
    if (chart == null || candleMain == null || root == null) {
      return
    }
    // 容器放宽为纵向可滚（touch-action 取触点元素与祖先的交集，祖先为 none 时后代无法放宽）
    root.style.touchAction = 'pan-y'
    // overflow:hidden 会让根容器成为触点最近的滚动容器，纵向平移止步于此、
    // 不再向外链到页面滚动容器（.trade-scroll），必须改为 visible 才能滚动页面
    root.style.overflow = 'visible'
    // 主图主区收紧回 none，保持库默认的完全接管行为不变
    candleMain.style.touchAction = 'none'

    const container = this.options.container
    const onTouchStart = (event: TouchEvent) => {
      // 任一触点落在主图主区之外（副指标、坐标轴、分隔条等）即拦截，
      // klinecharts 的触摸监听挂在子容器上，capture 拦截后不触发任何图表手势
      const rect = candleMain.getBoundingClientRect()
      const inMainPane = (touch: Touch) =>
        touch.clientX >= rect.left &&
        touch.clientX <= rect.right &&
        touch.clientY >= rect.top &&
        touch.clientY <= rect.bottom
      if (!Array.from(event.touches).every(inMainPane)) {
        event.stopImmediatePropagation()
      }
    }
    container.addEventListener('touchstart', onTouchStart, { capture: true, passive: true })
    this.disposers.push(() => {
      container.removeEventListener('touchstart', onTouchStart, { capture: true })
    })
  }

  // ==================== 绘图 ====================

  startDrawing = (name: string): void => {
    if (this.activeTool === name) {
      this.stopDrawing()
      return
    }
    this.clearActiveTool()
    this.activeTool = name
    const id = this.chart?.createOverlay({
      name,
      onDrawEnd: () => {
        this.clearActiveTool()
        this.options.onDrawingEnd?.()
      }
    })
    this.drawingOverlayId = typeof id === 'string' ? id : null
  }

  stopDrawing = (): void => {
    if (this.drawingOverlayId != null) {
      this.chart?.removeOverlay({ id: this.drawingOverlayId })
    }
    this.clearActiveTool()
  }

  private clearActiveTool = (): void => {
    this.activeTool = null
    this.drawingOverlayId = null
  }

  clearDrawings = (): void => {
    this.chart?.removeOverlay()
    this.clearActiveTool()
  }

  // ==================== 主题 ====================

  setTheme = (dark: boolean): void => {
    this.chart?.setStyles(dark ? 'dark' : 'light')
    // 主题切换会整体替换样式，A 股配色与分时面积图样式需重新应用
    this.applyCnColorScheme()
    // 买卖点徽记底色随主题（卖出蓝 = --tb-active 双值）
    simSignalState.dark = dark
    // 紧凑价格轴样式同理，随主题样式整体替换后恢复
    this.syncAxisCompactness(true)
    if (timeShareState.active) {
      this.applyTimeShareStyles()
      // 主题样式整体替换后，分时最新价标线的「vs 昨收」单色需按当前数据重放
      this.syncTimeShareLastPriceMark()
    }
    // 十字光标显隐同理，随主题样式整体替换后恢复
    this.setMouseSelect(this.mouseSelectEnabled)
  }

  // ==================== 信息快照 ====================

  private emitInfo = (): void => {
    const chart = this.chart
    const period = chart?.getPeriod() ?? null
    this.options.onInfoUpdate({
      dataList: chart?.getDataList() ?? [],
      hovered: this.hoverBar,
      fundamental: this.latestFundamental,
      intraday: timeShareState.active || (period != null && !['day', 'week', 'month', 'year'].includes(period.type))
    })
  }
}

// klinecharts indicator precision 类型为 number | undefined，toFixed 需要具体数字
const ma_precision = (precision: number | undefined): number => precision ?? 2
