# Cairn 0.3.10

## NixOS

- 新增锁定版本的 Nix 开发环境，可在 NixOS 构建并运行 Tauri 桌面程序。
- Linux 在创建 WebView 前补齐缺省 GTK 字体 DPI，避免 WebKitGTK 2.54 把首页压成窄列或在创建图表时崩溃。
- 新增 Windows 用户资料迁移脚本。它在导入目录中合并 SQLite WAL 并检查数据库完整性，再将资料放入 Linux 的数据目录。

安装、构建和迁移命令见[开发流程](./development-workflow.md#nixos)。

并行审查记录了备份与恢复、交易导入与指标、Case 与浮窗中的待修缺陷。触发条件和源码位置见 [0.3.10 代码审查](./review-0.3.10.md)。
