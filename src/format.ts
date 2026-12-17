export function duration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function costSummary(attempts: { costUsd?: number }[], extraUnknown = 0): string {
  const costs = attempts.flatMap(a => a.costUsd === undefined ? [] : [a.costUsd])
  if (!costs.length) return '费用未知'
  const total = Number(costs.reduce((sum, cost) => sum + cost, 0).toPrecision(10))
  const missing = attempts.length - costs.length + extraUnknown
  return missing ? `已知费用 $${total}（${missing} 次未知）` : `费用 $${total}`
}
