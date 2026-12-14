import type { Metadata } from 'next'
import RadarCenter from '@/components/radar/RadarCenter'

export const metadata: Metadata = {
  title: '选股雷达',
  description: '选股雷达：页面壳（内容待规划）。'
}

/** 选股雷达：页面壳（工具栏 + 空态占位），内容由后续规划填充 */
export default function RadarPage() {
  return <RadarCenter />
}
