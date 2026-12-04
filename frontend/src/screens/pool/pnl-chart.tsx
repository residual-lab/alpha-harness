import {
  BaselineSeries,
  type BaselineSeriesPartialOptions,
  ColorType,
  createChart,
  type IChartApi,
  LineSeries,
  LineStyle,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts'
import { useEffect, useMemo, useRef } from 'react'

export const theme = (name: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim()

export const color = (name: string, alpha = 1) => {
  let rgb = RGB.get(name)
  if (rgb === undefined) {
    pixel ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })
    if (!pixel) return theme(name)
    pixel.clearRect(0, 0, 1, 1)
    pixel.fillStyle = theme(name)
    pixel.fillRect(0, 0, 1, 1)
    const [r, g, b] = pixel.getImageData(0, 0, 1, 1).data
    rgb = `${r}, ${g}, ${b}`
    RGB.set(name, rgb)
  }
  return `rgba(${rgb}, ${alpha})`
}

let pixel: CanvasRenderingContext2D | null | undefined
const RGB = new Map<string, string>()

const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 })

export const compact = (price: number) => COMPACT.format(price)

export function baseChart(node: HTMLElement): IChartApi {
  const hairline = color('color-hairline')
  const guide = color('color-ink-tertiary')
  const tag = color('color-surface-4')
  return createChart(node, {
    autoSize: true,
    layout: {
      background: { type: ColorType.Solid, color: 'transparent' },
      textColor: color('color-ink-subtle'),
      fontFamily: theme('font-mono'),
      fontSize: 11,
      attributionLogo: false,
      panes: { separatorColor: hairline, enableResize: false },
    },
    grid: { vertLines: { visible: false }, horzLines: { color: hairline } },
    rightPriceScale: { borderVisible: false },
    timeScale: { borderVisible: false, minBarSpacing: 0.01, lockVisibleTimeRangeOnResize: true },
    crosshair: {
      vertLine: { color: guide, style: LineStyle.Dashed, labelBackgroundColor: tag },
      horzLine: { color: guide, style: LineStyle.Dashed, labelBackgroundColor: tag },
    },
  })
}

export const zeroLine = () => ({
  price: 0,
  color: color('color-ink-tertiary'),
  lineStyle: LineStyle.Dotted,
  lineWidth: 1 as const,
  axisLabelVisible: false,
})

export function addUnderwater(
  chart: IChartApi,
  pane?: number,
  options: BaselineSeriesPartialOptions = {},
) {
  const loss = 'color-pnl-negative'
  return chart.addSeries(
    BaselineSeries,
    {
      baseValue: { type: 'price', price: 0 },
      topLineColor: 'transparent',
      topFillColor1: 'transparent',
      topFillColor2: 'transparent',
      bottomLineColor: color(loss),
      bottomFillColor1: color(loss, 0.05),
      bottomFillColor2: color(loss, 0.35),
      lineWidth: 1,
      priceLineVisible: false,
      lastValueVisible: false,
      ...options,
    },
    pane,
  )
}

export function Sparkline({ values, label }: { values: number[]; label: string }) {
  const points = useMemo(() => {
    if (values.length < 2) return ''
    const low = Math.min(...values)
    const span = Math.max(...values) - low || 1
    const last = values.length - 1
    return values
      .map(
        (v, i) => `${((i / last) * 100).toFixed(2)},${(95 - ((v - low) / span) * 90).toFixed(2)}`,
      )
      .join(' ')
  }, [values])

  return (
    <div role="img" aria-label={label} className="h-12 w-full min-w-0">
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="h-full w-full">
        <title>{label}</title>
        <polyline
          points={points}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          vectorEffect="non-scaling-stroke"
          className="text-ink-muted"
        />
      </svg>
    </div>
  )
}

export function PnlChart({
  values,
  dates,
  label = 'Cumulative PnL',
}: {
  values: number[]
  dates?: string[]
  label?: string
}) {
  const element = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = element.current
    if (!node || values.length < 2) return
    const times = dates && dates.length === values.length ? dates : null
    const time = (index: number): Time => times?.[index] ?? ((index + 1) as UTCTimestamp)
    const chart = baseChart(node)
    chart.applyOptions({
      ...(times ? {} : { timeScale: { tickMarkFormatter: (t: Time) => String(t) } }),
      localization: {
        ...(times
          ? {}
          : { timeFormatter: (t: Time) => `Day ${Number(t).toLocaleString('en-US')}` }),
        priceFormatter: compact,
      },
      handleScroll: false,
      handleScale: false,
    })
    const series = chart.addSeries(LineSeries, {
      color: color('color-ink-muted'),
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
    })
    series.setData(values.map((value, index) => ({ time: time(index), value })))
    series.createPriceLine(zeroLine())
    let peak = Number.NEGATIVE_INFINITY
    addUnderwater(chart, 1).setData(
      values.map((value, index) => {
        peak = Math.max(peak, value)
        return { time: time(index), value: value - peak }
      }),
    )
    chart.panes()[1]?.setStretchFactor(0.35)
    chart.timeScale().fitContent()
    return () => chart.remove()
  }, [values, dates])

  return <div ref={element} role="img" aria-label={label} className="h-72 w-full min-w-0" />
}
