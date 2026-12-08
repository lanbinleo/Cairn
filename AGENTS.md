# Cairn Development Notes

Cairn is a local-first desktop app for trade journaling and review. It uses React 19, Vite, TypeScript, Tauri 2, Rust, and SQLite. Windows and macOS are the primary targets. NixOS has a pinned development shell and local build workflow.

## Working with Leo

- 默认用中文沟通。Tauri、SQLite、TradingView、Execution、ChartData 等术语可保留英文。
- 直接说结论、改动和验证结果。有实质歧义时先问。Leo 说「开始干」后，说明会动哪些文件或技术，再执行。
- 指出事实上的误解并说明原因。
- 只改当前任务涉及的文件。保留现有页面设计、布局、文案和行为，除非任务要求调整。迁移时优先复用现有组件和指标计算。

## Before editing

- Run `git status --short --branch`. If development starts on `main`, move to `dev/x.y.z`. Use the next patch version if Leo did not specify one.
- Read [Project Map](docs/project-map.md) for file locations and ownership before exploring. Use it before delegating a location search.
- Read [Software Design](docs/software-design.md) for product behavior and storage rules, and [Implementation Notes](docs/implementation-notes.md) for feature-specific invariants and regressions.
- Follow [Copy Style](docs/copy-style.md) for user-visible text. Use [Development Workflow](docs/development-workflow.md) for NixOS, profile migration, verification, and releases.
- Update this file when the structure or workflow changes. Update the project map when files are added, removed, or change ownership. Check both before finishing.

## Architecture and invariants

- Pages live in `app/`, components in `components/`, domain logic in `lib/`, and routes in `src/App.tsx`.
- Native code lives in `src-tauri/src/`. `lib.rs` owns commands and setup, `db.rs` SQLite, `api.rs` the loopback REST API, `ai.rs` the AI pipelines, and `diagnostics.rs` per-day logs. AI calls are task-based. The batch card routes dispatch before taking the DB mutex.
- `tray.rs` owns the tray and main-window activation. Linux uses StatusNotifierItem for primary clicks.
- Time is UTC epoch milliseconds. Chart bars use symbol, timeframe, and bar time. Case BAR references are UTC-day indices, resolved against the Trade’s first-fill day.
- Position-changing Executions drive trade metrics. Management Executions are review events. Use `hasExitFill` for exit-fill presence. PnL is net of fees, and imported `feeOverride` takes precedence over estimated rates.
- Preserve imported row identity through `sourceRef`. Keep long and short positions independent during import. Normal deletes set `deleted_at`. Keep cascades transactional and reject idempotent creates for soft-deleted IDs.
- Keep attachment paths relative to app data. Full restore can replace database contents. WebDAV snapshots include the active data and its local files. Follow `docs/backup-format.md` when changing backup formats or retention.
- A Case can precede trade import. Active Case–Trade bindings are one-to-one. Card text edits preserve history through `save_case_card`. AI output stays in derived fields or user-reviewed drafts.
- Use `useConfirm()` for destructive and overwriting actions, and Sonner for action feedback. Follow the existing inline validation and AI task surfaces.
- Bump the `@version` in `scripts/cairn-case-widget.user.js` when changing the widget. The app bundles the script and checks GitHub `main` for updates.

## Commands and verification

- On NixOS, enter `nix develop path:./nix` before running pnpm and Cargo commands.
- Install with `pnpm install --frozen-lockfile`. Run `pnpm dev` for the frontend or `pnpm tauri:dev` for the desktop app.
- Isolate app data with `pnpm tauri:dev:isolated` on Windows, or set `CAIRN_DATA_DIR` to a separate absolute path before `pnpm tauri:dev` on Linux.
- Check frontend changes with `pnpm typecheck`, `pnpm test`, and `pnpm build`. Check native changes with `cargo test --locked --manifest-path src-tauri/Cargo.toml`.
- Build the local executable on NixOS with `pnpm tauri build --no-bundle`. Use `pnpm tauri:build:local` for local Windows installers.
- Run `git diff --check` and read through docs-only changes. Use targeted desktop checks when native startup or behavior changes.
- The Windows release workflow builds installers for signing on the release machine.
- Follow the release checklist and `docs/release-x.y.z.md` for the version. Update all version surfaces together and run `pnpm release:check x.y.z` on Windows. Group requested commits by intent with Conventional Commits.
