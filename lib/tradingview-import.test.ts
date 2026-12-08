import { describe, expect, it } from 'vitest'

import { groupRows, type RawImportRow } from './tradingview-import'

const T = 1_700_000_000_000

/**
 * 同毫秒三行：entry / exit / 非进非出（无法归类动作）。旧比较器「entry 优先、
 * 其余按 index」在这种组合下违反传递性（E<X、X<U、U<E 的环），TimSort 结果
 * 依赖输入排列——归组与动作归类跟着变。修复后是全序：entry → 非进非出 → exit。
 */
function sameMillisecondRows(withTradeNo: boolean): RawImportRow[] {
  // 带 TV 编号时三行同属编号 "1"（进 compareRowsWithinSourceTrade 的同编号分支）
  const no = () => (withTradeNo ? '1' : undefined)
  return [
    { sourceRef: 'tv:0', sourceTradeNo: no(), type: '平多', time: T, price: 110, quantity: 1 },
    { sourceRef: 'tv:1', sourceTradeNo: no(), type: 'Funding', time: T, price: 0, quantity: 0 },
    { sourceRef: 'tv:2', sourceTradeNo: no(), type: '开多', time: T, price: 100, quantity: 1 },
  ]
}

/** [0,1,2] 的全部排列 */
const PERMUTATIONS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
]

describe('groupRows 同毫秒比较器', () => {
  it.each(PERMUTATIONS.map((order) => ({ order })))(`净仓位模拟：排列 $order 结果一致`, ({ order }) => {
    const rows = order.map((index) => sameMillisecondRows(false)[index])
    const proposed = groupRows(rows)
    // 全序下同一组行的任意输入排列产出完全相同的归组（老实现此处依赖排列）
    expect(proposed).toEqual(groupRows(sameMillisecondRows(false)))
    expect(proposed[0]?.executions[0]?.action).toBe('entry')
    expect(proposed[0]?.executions[0]?.price).toBe(100)
  })

  it.each(PERMUTATIONS.map((order) => ({ order })))(`TV 编号归组：排列 $order 结果一致`, ({ order }) => {
    const rows = order.map((index) => sameMillisecondRows(true)[index])
    const proposed = groupRows(rows)
    expect(proposed).toEqual(groupRows(sameMillisecondRows(true)))
    expect(proposed).toHaveLength(1)
    // 全序：开多(entry) → Funding → 平多(exit)
    expect(proposed[0]?.executions.map((execution) => execution.price)).toEqual([100, 0, 110])
  })
})
