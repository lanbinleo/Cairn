import { hasPositionFill } from './executions'
import type { ChartBar, Execution } from './types'

const DEFAULT_BAR_INTERVAL_MS = 5 * 60_000

export interface DisplayExecution extends Execution {
  aggregateCount: number
  aggregateExecutionIds: string[]
  aggregateOriginals: Execution[]
}

function executionBucket(time: number, barIntervalMs: number) {
  return Math.floor(time / barIntervalMs) * barIntervalMs
}

/** 仓位方向：入场侧（entry/scale-in）或离场侧（exit/scale-out）；管理动作不参与 */
function fillSide(action: Execution['action']): 'entry' | 'exit' | null {
  if (action === 'entry' || action === 'scale-in') return 'entry'
  if (action === 'exit' || action === 'scale-out') return 'exit'
  return null
}

/**
 * 同一根 K 线内同价同侧的成交聚合为一笔展示（冰山拆单：一次下单被交易所
 * 拆成多笔 fill，数据层保持原样，仅展示合并）。
 */
function canAggregate(execution: Execution) {
  return hasPositionFill(execution) && fillSide(execution.action) != null
}

function aggregateGroup(group: Execution[]): DisplayExecution {
  if (group.length === 1) {
    return {
      ...group[0],
      aggregateCount: 1,
      aggregateExecutionIds: [group[0].id],
      aggregateOriginals: group,
    }
  }

  const side = fillSide(group[0].action) ?? 'exit'
  const quantity = group.reduce((sum, execution) => sum + (execution.quantity ?? 0), 0)
  const weightedPrice = quantity > 0
    ? group.reduce((sum, execution) => sum + (execution.quantity ?? 0) * (execution.price ?? 0), 0) / quantity
    : group[0].price
  const signals = [...new Set(group.map((execution) => execution.signal).filter(Boolean))]
  const notes = [...new Set(group.map((execution) => execution.note).filter(Boolean))]

  return {
    ...group[0],
    action:
      side === 'entry'
        ? (group.some((execution) => execution.action === 'entry') ? 'entry' : 'scale-in')
        : (group.some((execution) => execution.action === 'exit') ? 'exit' : 'scale-out'),
    time: Math.min(...group.map((execution) => execution.time)),
    price: weightedPrice,
    quantity,
    signal: signals.length > 0 ? signals.join(', ') : group[0].signal,
    note: notes.length > 0 ? notes.join(' | ') : group[0].note,
    aggregateCount: group.length,
    aggregateExecutionIds: group.map((execution) => execution.id),
    aggregateOriginals: group,
  }
}

export function aggregateDisplayExecutions(executions: Execution[], barIntervalMs = DEFAULT_BAR_INTERVAL_MS): DisplayExecution[] {
  const groups = new Map<string, Execution[]>()
  const passthrough: DisplayExecution[] = []

  for (const execution of executions) {
    const side = canAggregate(execution) ? fillSide(execution.action) : null
    if (side == null) {
      passthrough.push({
        ...execution,
        aggregateCount: 1,
        aggregateExecutionIds: [execution.id],
        aggregateOriginals: [execution],
      })
      continue
    }

    const key = [
      executionBucket(execution.time, barIntervalMs),
      execution.price,
      side,
    ].join(':')
    groups.set(key, [...(groups.get(key) ?? []), execution])
  }

  const aggregated = [...groups.values()].map((group) =>
    aggregateGroup([...group].sort((a, b) => a.time - b.time)),
  )
  return [...passthrough, ...aggregated].sort((a, b) => a.time - b.time)
}

export function inferChartBarIntervalMs(bars: ChartBar[]) {
  if (bars.length < 2) return DEFAULT_BAR_INTERVAL_MS
  const sorted = [...bars].sort((a, b) => a.time - b.time)
  // 间隔取中位数而非首两根的间距：数据开头恰好有缺口时（停盘/导出缺行），
  // 首间距会把 bar 间隔估大/估小，同 bar 冰山单的聚合桶随之错位。
  // 与 import-dataset-dialog 的 detectIntervalMs 同口径（抽样前 64 个间距）。
  const gaps: number[] = []
  for (let index = 1; index < sorted.length && gaps.length < 64; index += 1) {
    const gap = sorted[index].time - sorted[index - 1].time
    if (gap > 0) gaps.push(gap)
  }
  if (gaps.length === 0) return DEFAULT_BAR_INTERVAL_MS
  gaps.sort((a, b) => a - b)
  return gaps[Math.floor(gaps.length / 2)]
}
