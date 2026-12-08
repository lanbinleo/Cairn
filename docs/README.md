# Cairn Docs

Cairn is a local-first desktop app for personal trade journaling and review. It stores data locally, imports TradingView exports, groups executions into trades, and supports manual review, notes, tags, charts, metrics, backup, and restore.

## Document Map

| Document | Purpose |
| --- | --- |
| [Software Design](./software-design.md) | Product scope, architecture, domain model, storage, import rules, metrics, backup, and packaging |
| [0.2.0 Case Recording Discussion](./case-recording-0.2.0.md) | Working design for TradingView capture cards, Case-to-Trade binding, raw-text preservation, and AI-assisted labeling |
| [0.2.0 Development Plan](./development-plan-0.2.0.md) | Staged implementation and acceptance checklist for Cases, Trade integration, AI, and the local REST API |
| [Development Workflow](./development-workflow.md) | NixOS setup, Windows profile migration, verification, and releases |
| [Project Map](./project-map.md) | File locations, module ownership, and storage collections |
| [Implementation Notes](./implementation-notes.md) | Detailed domain rules and regression notes through 0.3.9 |
| [0.3.10 Release Notes](./release-0.3.10.md) | NixOS support and Windows profile migration |
| [0.3.10 Code Review](./review-0.3.10.md) | Reproductions, impact, and source locations for open findings |
| [0.1.2 Release Notes](./release-0.1.2.md) | Trade execution management, chart-data coverage, tag normalization, and dialog safety |
| [0.1.1 Release Notes](./release-0.1.1.md) | Logo refresh, automatic local backups, release metadata, and operational notes |
| [Backup Format](./backup-format.md) | Local JSON and WebDAV archive versions, compatibility and retention |
| [0.4.1 Release Notes](./release-0.4.1.md) | Account evaluation, TradingView replay import and the NixOS file chooser |
| [0.4.0 Release Notes](./release-0.4.0.md) | Daily WebDAV backups and cross-device restore |

## Maintenance Rules

- Keep product and architecture decisions in `docs/software-design.md`.
- Keep release process and verification commands in `docs/development-workflow.md`.
- Add one `docs/release-x.y.z.md` file per release.
- Keep historical migration notes under `reference/legacy/`.
- Update docs before or alongside behavior, storage, release, or packaging changes.
