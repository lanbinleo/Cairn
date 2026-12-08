import { describe, expect, it } from 'vitest'

import { groupRows, parseTradingViewRows, parseChartBars, type RawImportRow } from './tradingview-import'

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

describe('TradingView Replay CSV', () => {
  const csv = (rows: string[]) => new File([rows.join('\n')], 'example.csv')
  const header = '交易编号,类型,日期和时间,价格,大小（数量）,手续费 USD'
  const epoch = Date.UTC(2004, 6, 14, 6, 12)

  it('converts a zone-free UTF-8 fill and preserves explicit UTC and epoch times', async () => {
    const rows = await parseTradingViewRows(csv([header,
      'example-A,多头进场,2004年7月14日 11:42,300,3,2',
      'example-A,多头出场,2004年7月14日 12:42,320,3,',
      'example-B,多头进场,2004-07-14T06:12:00Z,310,7,',
      ['example-B', '多头出场', epoch / 1000, 330, 7, ''].join(','),
    ]), 330)
    expect(rows.map(r => r.time)).toEqual([epoch, epoch + 3_600_000, epoch, epoch])
    expect(rows[0].commission).toBe(2)
  })

  it('identifies order lists and empty positions', async () => {
    await expect(parseTradingViewRows(csv(['买/卖,状态,类型,成交价', '买入,已取消,限价,']))).rejects.toThrow('订单列表')
    await expect(parseTradingViewRows(csv([]))).rejects.toThrow('文件为空')
  })

  it('skips incomplete bars and leaves absent EMA values unset', async () => {
    const bars = await parseChartBars(csv(['time,open,high,low,close',
      [epoch / 1000, 300, 350, 250, 320].join(','),
      [epoch / 1000 + 60, '', 350, 250, 320].join(','),
    ]))
    expect(bars).toEqual([{ time: epoch, open: 300, high: 350, low: 250, close: 320, ema20: undefined }])
  })
})
