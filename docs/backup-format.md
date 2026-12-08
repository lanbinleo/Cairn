# Cairn 备份格式

备份格式版本独立于 Cairn 应用版本和 SQLite schema 版本。

| 版本 | 格式 | 恢复入口 |
| --- | --- | --- |
| 旧版 | 裸 JSON 数据快照或含 `state` 的 JSON 对象 | 设置 → 数据 → 恢复备份 |
| 3 | 本地 JSON 对象，包含 `version`、`backupKind`、`exportedAt`、`state` | 设置 → 数据 → 恢复备份 |
| 4 | WebDAV 完整备份，扩展名 `.cairn-backup`，自 0.4.0 起写入 | 设置 → 数据 → WebDAV 备份 → 恢复 |

本地 JSON 的附件和行情源文件以路径保存。跨设备使用本地 JSON 时，一并复制应用数据目录下的 `attachments/`。

## 完整备份 v4

归档采用 ZIP 的 Stored 方法，文件名区分大小写。归档最多 16 GiB，清单最多 16 MiB，支持 ZIP64。

| 条目 | 内容 |
| --- | --- |
| `manifest.json` | UTF-8 JSON 清单 |
| `state.json` | UTF-8 JSON，当前可见数据的 `AppState`，包括嵌在 Trade 里的 Executions、计划和复盘数据 |
| `files/0`、`files/1` 等 | 活跃附件和行情源文件的原始字节。按清单中原相对路径的 UTF-8 字节顺序排列，从 0 编号 |

清单字段如下。

| 字段 | 约定 |
| --- | --- |
| `format` | 固定为 `cairn-full-backup` |
| `version` | 整数 `4` |
| `appVersion` | 生成端 Cairn 版本，供诊断使用 |
| `exportedAt` | UTC Unix 毫秒 |
| `backupKind` | `daily` 或 `manual` |
| `state` | `state.json` 的 `bytes` 和小写十六进制 `sha256` |
| `files` | 以 `attachments/` 下的原相对路径为键。每个值包含该文件的 `bytes` 和小写十六进制 `sha256` |

同一路径的引用在归档中共用一个条目。历史记录中的外部图片 URL 与内联 `data:` URL 随数据保存。WebDAV 密码、AI 密钥、本地 API token、代理配置、日志和历史备份均留在本机。归档内容可直接读取，传输使用 HTTPS。SHA-256 用来检测损坏。

恢复按清单检查格式版本、字节数、哈希和附件引用。校验通过后，附件按内容哈希写入 `attachments/restored/`，引用随恢复的数据更新。之前的附件文件保留原路径。应用先把当前数据写成 `backups/cairn-before-webdav-restore-*.json`，再在 SQLite 事务中替换数据。如果下载期间本机有写入，应用要求重新确认。

## WebDAV 文件与保留规则

- 应用在配置的 HTTPS 目录下使用 `cairn-backups/`，通过 `PROPFIND Depth: 1` 列出备份。
- 每日文件名为 `cairn-daily-YYYY-MM-DD-v4.cairn-backup`，日期以 UTC 为准。同一目录每天保留第一个成功发布的快照。
- 手动文件名为 `cairn-manual-<Unix 毫秒>-<32 位小写十六进制随机值>-v4.cairn-backup`，由用户管理保留时间。
- 上传先写入唯一的 `cairn-upload-<Unix 毫秒>-<随机值>.part`，再用 `MOVE` 和 `Overwrite: F` 发布。备份列表由文件名生成。
- 开启每日备份后，运行中的 Cairn 定时保留最近 5 份成功发布的每日备份，并清理 48 小时前遗留的临时上传。手动上传后也会执行清理。

## 版本维护

更改归档布局、条目绑定方式或不向后兼容的数据字段时，递增格式版本，并同步更新文件名、读写器、本页和发行说明。新增读取支持时保留 v4 的恢复路径和测试样本。将新版本加入每日备份保留逻辑前，先确认混用旧客户端时仍然有可恢复的备份。
