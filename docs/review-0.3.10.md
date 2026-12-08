# Cairn 0.3.10 代码审查

审查覆盖 SQLite 与备份、交易导入与指标、Case 与 AI、TradingView 浮窗，以及本地构建。P1 表示可能破坏或改写有效数据，或造成错误的交易结果。P2 表示局部功能、统计或界面异常。复核采用源码走读、合成交易、内存 SQLite 和模拟异步响应。

## P1

1. **恢复与清空可能被旧写入覆盖。** 普通编辑进入 Promise 写队列，导出和恢复直接发 Tauri IPC。让写入 A 等待，把 B 排在 A 后面，然后恢复，B 可在恢复后把旧记录重新写进去。用 Promise 模拟复现。导出也会漏掉尚在排队的编辑。修复时应让保存、删除、导出和恢复共享顺序，并在应用快照前防止在途读取覆盖新的本地改动。 [local-db.ts](../lib/local-db.ts#L67) · [store.tsx](../lib/store.tsx#L1008)
2. **格式不完整的备份能替换现有数据库。** 导入只检查集合是否为数组。将笔记项写成 `{"id":"n"}`，后端接受该行并提交恢复，前端之后读取 `note.tags.length` 时出错。应在替换事务提交前校验并规范化记录。 [backup-card.tsx](../components/backup-card.tsx#L13) · [db.rs](../src-tauri/src/db.rs#L445) · [store.tsx](../lib/store.tsx#L181)
3. **浮窗拆卡可能投错 Case，提交期间的新草稿可能被清空。** 延迟 A 的预览响应，切到 B 再放行，预览会读取当前 Case B。延迟单卡保存，在它完成前输入下一张卡，完成回调会清空新文字。两项均用实际浮窗函数和模拟 REST 响应复现。应在发请求时固定 Case 和草稿，完成时仅清理对应输入。 [cairn-case-widget.user.js](../scripts/cairn-case-widget.user.js#L1490)
4. **空白成交价格被当成 0。** `Number('')` 会把空白成交价或 OHLC 写成 0，EMA20 缺列也会变为零值均线。合成导入可复现。应先区分空值与显式零，再按字段验证。新建 Trade 表单的空计划价和空成交字段有同类问题。 [tradingview-import.ts](../lib/tradingview-import.ts#L104) · [trades/new/page.tsx](../app/trades/new/page.tsx#L49)
5. **保存备注也可能改变历史手续费。** EditTradeDialog 会把既有成交的 `take-profit`、`stop-loss` 和 `trailing-stop` 统一改成 `market`。其中 take-profit 当前按 Maker 计费，改写后按 Taker 计费。导入另有一个独立问题，信号名中的 SL/TP 会抢在显式订单类型前匹配。应保存已有成交的原始类型，并给显式导入列优先级。 [edit-trade-dialog.tsx](../components/edit-trade-dialog.tsx#L145) · [tradingview-import.ts](../lib/tradingview-import.ts#L210) · [fee.ts](../lib/fee.ts)
6. **同毫秒、部分缺编号的成交归组依赖行顺序。** 旧仓离场编号 1、新仓入场编号 2、另一笔入场无编号，三条同毫秒行会形成比较循环。仅调整行顺序，合成样本就会得到一笔或两笔 Trade。需要为整组定义同一套排序规则。 [tradingview-import.ts](../lib/tradingview-import.ts#L181)
7. **持仓中的 Trade 可能被 Case 自动错绑。** 只有入场的 Trade，其 `exitTime` 会回退到最后一笔入场。若 Case 有邻近的 Entry 与 Closing 卡，匹配仍可能判成强关联并自动绑定。合成样本已复现，应以实际离场 fill 为 Closing 匹配的前提。 [case-import-matching.ts](../lib/case-import-matching.ts#L231) · [metrics.ts](../lib/metrics.ts#L117)
8. **并行备份共用临时文件，保留策略会先删除旧备份。** 同日备份任务会写同一个 `.json.tmp`，其中一个重命名后，另一个仍可能在写。间隔一周以上首次启动时，即使新备份写入失败，已有自动备份也可能已按日期被删完。应各用独立临时文件，并在新备份发布后按数量保留最近七份。 [db.rs](../src-tauri/src/db.rs#L482)

## P2

### 持久化与备份

- **关联可以先于 Trade 保存。** 导入先后台保存 Trade，自动匹配随后独立保存 CaseTradeBinding。用实际 DDL 在内存 SQLite 验证，开启外键也可插入父记录缺失的关联。应按依赖顺序写入，并在绑定事务中确认两侧记录有效。 [import/page.tsx](../app/import/page.tsx#L309) · [store.tsx](../lib/store.tsx#L800)
- **手动清除 BAR 会在重新加载后被推断回来。** 清除移除字段，hydrate 把字段缺失当成旧数据并从原文搜索 BAR。应区分用户清除与尚未迁移，同时防止后续 AI 将已清除的值补回。 [store.tsx](../lib/store.tsx#L193) · [store.tsx](../lib/store.tsx#L468)
- **JSON 备份的附件只保存路径。** 新机器只有 JSON 时，附件文件和原始图表导入文件仍需随资料目录转移。用户指南已补充这项区别。 [db.rs](../src-tauri/src/db.rs#L502) · [用户指南](./user-guide.md)

### 交易、图表与指标

- **历史日期存在非对称校验。** 部分 1990–2001 年的数字时间戳会因固定位数阈值被误判单位，ISO 文本 `9999-01-01` 却能绕过 1990–2100 年限制。应对所有格式校验最终时间，并在区间内判断 epoch 单位。 [tradingview-import.ts](../lib/tradingview-import.ts#L109)
- **入场前权益依赖平仓顺序。** 两笔 Trade 交叠时，先平仓的交易盈亏可能被计入另一笔更早入场的分母。应按另一笔 Trade 入场时已实现的资金变化计算 PnL%。 [metrics.ts](../lib/metrics.ts#L162)
- **分批加减仓会让早先的已实现盈亏被后续加仓改写。** 入场 2 @ 100、减仓 1 @ 110、加仓 1 @ 160，当前按全局均价算出已实现毛利 −10。减仓时的成本是 100，对应 +10。应沿成交顺序更新仓位成本。 [metrics.ts](../lib/metrics.ts#L78)
- **最大回撤百分比可能取错区间。** 权益 `100 → 50 → 1000 → 900` 返回最大回撤额 100 和 10%，而最大的百分比跌幅为 50%。如果展示口径是独立的百分比最大值，应独立跟踪两个最大值。 [metrics.ts](../lib/metrics.ts#L177)
- **查重会跨账户或品种误判。** 查重只对比动作、时间和数量，忽略账户、品种、方向、价格。预览会默认取消这些行的导入勾选。 [trade-duplicates.ts](../lib/trade-duplicates.ts#L34) · [import/page.tsx](../app/import/page.tsx#L221)
- **重复图表时间与工作表选择不一致。** 图表独立导入没有把同批新接受的 K 线加入查重表，重复行会多计新增。Trade 附带图表数据时，重复时间可到达画图组件，Lightweight Charts 开发版会拒绝。另因 OHLC 和 SL/TP 的表头条件不同，两者可能读到不同工作表。 [import-dataset-dialog.tsx](../components/import-dataset-dialog.tsx#L143) · [trade-chart.tsx](../components/trade-chart.tsx#L247) · [tradingview-import.ts](../lib/tradingview-import.ts#L255)
- **导入的异步解析可重复推进向导。** 第一步解析文件期间仍可点「下一步」，两次完成各将步骤加一，有机会越过导入确认。应在等待读取时阻止重复推进，并对新一轮文件选择作废旧结果。 [import/page.tsx](../app/import/page.tsx#L209)

### Case、AI 与浮窗

- **浮窗的旧 GET 可能覆盖刚完成的修改。** 列表刷新检查请求序号，提交、编辑、删除完成后没有统一推进序号。旧快照后到时，卡片可能从列表消失或重新出现。 [cairn-case-widget.user.js](../scripts/cairn-case-widget.user.js#L1017)
- **批量幂等重放可能返回另一 Case 的卡片。** 服务用全局请求 ID 查找历史结果，重放路径缺少 Case 校验。直接拆卡只用首段是否包含于当前原文判断一致性，后半段不同的请求也可能得到旧结果。需要校验 Case 和整个提交载荷。 [lib.rs](../src-tauri/src/lib.rs#L1705) · [lib.rs](../src-tauri/src/lib.rs#L1789)
- **AI 响应返回时可能已脱离当前记录。** 卡片分析等待期间用户可修改原文，旧分析仍能用旧原文补 BAR。建议写回也会沿用等待前的 Trade、绑定和卡片。应在写回前核对任务输入是否仍有效。 [lib.rs](../src-tauri/src/lib.rs#L870) · [lib.rs](../src-tauri/src/lib.rs#L1223)
- **来源卡删除或移动后，仍可能采纳旧建议。** REST 删卡只删除卡片及附件，桌面删卡另有清理建议。补录界面找不到来源时会回退到当前时间，可能把今天的时间写入历史交易。删除、移动、展示和采纳应共享来源有效性检查。 [api.rs](../src-tauri/src/api.rs#L854) · [case-execution-suggestions.tsx](../components/case-execution-suggestions.tsx#L89)
- **拟题和文本辅助可能覆盖较新的编辑。** 自动拟题仅在发起前检查占位标题。AI 重写和校对返回时也缺少编辑内容版本检查。Case 标题按 Escape 时同步触发 blur，保存逻辑可能读到取消前的草稿。 [store.tsx](../lib/store.tsx#L774) · [case-card-timeline.tsx](../components/case-card-timeline.tsx#L281) · [Case 详情](../app/cases/%5BcaseId%5D/page.tsx#L172)
- **批量识别失败仍可能显示成功。** 单卡识别捕获异常后正常返回，批量调用者无法得到失败状态。即使所有卡失败，汇总任务也可以显示成功。 [case-card-timeline.tsx](../components/case-card-timeline.tsx#L162)
- **批量 AI 拆卡会拖住其他本地 REST 请求。** 服务循环同步等待 AI 调用完成。数据库锁虽然释放了，浮窗的其他 REST 操作仍留在同一队列中等待。 [api.rs](../src-tauri/src/api.rs#L331)

## 0.3.10 验证

- 源码、Tauri 配置与 Cargo 锁文件版本一致。
- NixOS 构建包含 TypeScript 类型检查与前端打包。前端 104 项测试和 Rust 73 项测试通过，3 项真实 AI Provider 测试按配置跳过。
- 在 NixOS 生成了 Release 可执行文件。Windows 安装器和签名验证需在 Windows 构建环境执行。
