# docs/AGENTS.md — Documentation standard

This file defines the documentation tiers, writing rules, bilingual pairing policy, and audit checklist for `dsh-acp-adapter`. It is modeled on DeepSeek Harness's documentation standard so human contributors and AI agents find each fact in one predictable place.

## Tier taxonomy: one home per fact

Every fact belongs in exactly one owning document; all other documents link there instead of duplicating it.

| File | Role | Does NOT belong here |
|---|---|---|
| [README.md](../README.md) / [README.zh.md](../README.zh.md) | Landing page: what the plugin does, quick install, backend summary table, slash-command summary, minimal config snippet, navigation links | Exhaustive config schema, per-backend troubleshooting deep dives, architecture internals, testing walkthroughs |
| [AGENTS.md](../AGENTS.md) (`CLAUDE.md` symlink) | Standing orders for AI agents and contributors: repo layout, commands, hard invariants, change checklist | Tutorials, full option tables, design history, troubleshooting guides |
| [CONTRIBUTING.md](../CONTRIBUTING.md) / [CONTRIBUTING.zh.md](../CONTRIBUTING.zh.md) | Contributor workflow: issue/PR rules, local verification gates, adding a new backend checklist, doc/locale requirements, security disclosure | Runtime architecture details (→ `docs/architecture.md`), setup tutorials (→ `docs/development.md`) |
| [docs/AGENTS.md](AGENTS.md) | Documentation standard and review checklist | Product behavior or engineering instructions already in root `AGENTS.md` |
| [docs/DETAIL.md](DETAIL.md) / [docs/DETAIL.zh.md](DETAIL.zh.md) | Plugin detail reference loaded via `locale/*.json` `meta.detail`: full configuration field table, session interactions, troubleshooting table, uninstall semantics | Step-by-step backend CLI installation guides (→ `docs/backend-setup.md`), internal module map (→ `docs/architecture.md`) |
| [docs/backend-setup.md](backend-setup.md) / [docs/backend-setup.zh.md](backend-setup.zh.md) | Canonical backend CLI installation, authentication, PATH/Desktop discovery, custom backend configuration, and `ACP_*` error code reference | Plugin source architecture (→ `docs/architecture.md`), contributor test commands (→ `docs/development.md`) |
| [docs/architecture.md](architecture.md) / [docs/architecture.zh.md](architecture.zh.md) | Ordered technical map: Cordis integration points, layered module responsibilities, dual FSM and session lifecycle, security and fidelity boundaries, Client `HostCompat` isolation | End-user install tutorials (→ `README.md`, `docs/backend-setup.md`), milestone plans or historical drafts |
| [docs/development.md](development.md) / [docs/development.zh.md](development.zh.md) | Contributor setup tutorial, build/bundle invariants, 4-layer testing matrix, adding a built-in backend guide, packaging and GitHub/tarball distribution | End-user CLI login troubleshooting (→ `docs/backend-setup.md`), PR etiquette (→ `CONTRIBUTING.md`) |

## Writing rules

- **Document current state only.** Describe how the repository works right now in present tense. Never commit milestone execution plans, design drafts, screenshot debugging notes, or machine-specific smoke dumps into `docs/` or `test/`. Keep historical rationale in commits, pull requests, and issues.
- **Separate tutorials from references.** Tutorials follow an ordered path from prerequisites to a verified outcome; references state lookup facts concisely without narrative steps.
- **One physical line per paragraph.** Let editors soft-wrap prose; keep code fences, lists, and Markdown tables normally formatted.
- **Bilingual pairs update together.** Every human-facing Markdown file (`README`, `CONTRIBUTING`, and every `docs/*.md` except `docs/AGENTS.md`) has an English `.md` file and a Chinese `.zh.md` file with a language switcher on line 3 (`English | [中文](...)` and `[English](...) | 中文`). When changing either file, update its counterpart in the same change.
- **Direct, concrete language.** Name real files, exports, config keys, error codes, and commands. Avoid metaphors, narration of how code was derived, and implementation-status tags such as "implemented", "WIP", or "TBD".
- **Relative links and verified targets.** Use relative Markdown links for repository files and verify every target exists before committing. Keep `locale/en.json` (`docs/DETAIL.md`) and `locale/zh.json` (`docs/DETAIL.zh.md`) synchronized with the files on disk.

## Audit checklist

Reject or fix any of the following before merging:

- **Duplicated facts:** the same command table, config field list, or troubleshooting section copied across multiple docs instead of linked.
- **Process residue:** drafts, execution plans, personal machine paths (such as `/Users/<name>/...`), temporary `/tmp/...` paths, or dated local probe logs.
- **Drifted references:** links to deleted docs, stale file paths, outdated config behavior (e.g., claiming `cordis.patch.yml` requires listing all built-in backends when `includeBuiltins: true` is the default), or obsolete CLI flags.
- **Missing bilingual updates:** an English doc changed without updating its `.zh.md` counterpart, or vice versa.
- **Broken manifest contracts:** `locale/en.json` or `locale/zh.json` referencing a missing `meta.detail` file, or mismatched i18n keys/placeholders.
