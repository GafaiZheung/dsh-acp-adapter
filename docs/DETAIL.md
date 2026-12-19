# ACP Bridge — Reference

English | [中文](DETAIL.zh.md)

`dsh-acp-adapter` connects external Agent Client Protocol (ACP) v1 and experimental ACP v2 agent CLIs — **Codex CLI**, **Claude Code**, **Antigravity**, **OpenCode**, and custom ACP CLIs — to DeepSeek Harness (DSH) as normal DSH sessions.

For backend CLI installation, login, and error-code troubleshooting, see [Backend Setup & Authentication Guide](backend-setup.md). For internal plugin architecture, see [Architecture](architecture.md).

## Entry points in DSH

1. **New Session preset picker:** Choose `Codex CLI`, `Claude Code`, `Antigravity`, `OpenCode`, or a custom backend preset directly in the hero preset picker when creating a new session. Preset descriptions stay concise and follow DSH's active UI language (`en` / `zh`); uninstalled backends note `/acp-status` for setup steps. The internal `acp` provider is omitted from the native model picker on DSH's default and third-party presets.
2. **Plugins → ACP Bridge (`plugins.bundle.config`):** Configure runtime limits (`maxConcurrentSessions`, `catalogCacheTtlMs`), general toggles (`includeBuiltins`, `registerPresets`, `registerBackendCommands`, `experimentalAcpV2`, `sidebarIconPlacement`, `shellPathProbe`, `debug`), and per-backend enable switches, executable overrides, idle timeouts, and prompt inactivity timeouts directly in DSH's plugin settings page with live hot-apply.
3. **Settings → General → ACP backends:** Inspect resolved binaries, click **Check** to run `initialize` and read advertised sign-in status, or run `/acp-status` in any session.

## Configuration reference

The default [`cordis.patch.yml`](../cordis.patch.yml) sets `includeBuiltins: true`, so overriding a single built-in backend or adding a custom one in your profile patch only needs the fields you want to change.

### Top-level options

| Field | Default | Description |
|---|---|---|
| `includeBuiltins` | `true` | Include all built-in backends (`codex`, `claude-code`, `antigravity`, `opencode`) and merge partial overrides from `backends`. |
| `backends` | `{}` | Backend overrides (when `includeBuiltins: true`) or explicit backend map keyed by `^[a-z0-9-]+$`. |
| `registerPresets` | `true` | Register one `acp-<id>` identity preset per enabled backend. |
| `registerBackendCommands` | `true` | Register active ACP backend slash commands (e.g. `/grill-me`) into that session's `/` menu on `agent.ctx` without colliding with DSH built-in commands. |
| `experimentalAcpV2` | `true` | Negotiate experimental ACP v2 (with automatic fallback to ACP v1 for v1-only CLIs) and mirror ACP v2 and ACP v1 background terminals/tasks into DSH's Session panel (`ctx.jobs`). |
| `sidebarIconPlacement` | `trailing` | Place sidebar backend icon `leading` (before title when idle) or `trailing` (after timestamp). |
| `shellPathProbe` | `false` | Probe login-shell `PATH` once if Desktop `PATH` and well-known directories cannot locate a CLI. |
| `systemProxyFallback` | `true` | Inherit active macOS System Proxy (`scutil --proxy`) for spawned ACP CLIs when `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` are unset in the host and backend environment. |
| `maxConcurrentSessions` | `4` | Maximum simultaneously live ACP CLI processes (`ACP_SESSION_LIMIT` when exceeded). |
| `catalogCacheTtlMs` | `86400000` | Persistent model/mode catalog cache TTL in ms (24 hours; `0` disables persistent caching). |
| `debug` | `false` | Enable verbose ACP protocol and lifecycle logging. |

### Per-backend options (`backends.<id>`)

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Set `false` to disable a built-in backend and hide its preset. |
| `label` | Built-in or `<id>` | Display name in the preset picker and sidebar tooltip. |
| `command` | Built-in (required for custom) | Executable name or absolute path (`which <command>`). |
| `args` | Built-in or `[]` | CLI arguments passed directly without a shell. |
| `env` | Built-in or `{}` | Explicit environment variables merged after host credential scrubbing (`DSH_*` and `DEEPSEEK_*` are stripped). |
| `icon` | Built-in or `<id>` | `codex`, `claude`, `antigravity`, `opencode`, or `generic` (unknown keys fall back to `generic`). |
| `presetId` | `acp-<id>` | Globally unique DSH agent preset ID. |
| `dialect` | `auto` | Optional dialect override (`auto`, `codex`, `claude-code`, `antigravity`, `opencode`, `generic`). |
| `startupTimeoutMs` | `20000` (`30000` for OpenCode) | Timeout for ACP `initialize` handshake. |
| `sessionSetupTimeoutMs` | `20000` (`35000` for Antigravity) | Timeout for `session/new`, `session/resume`, or `session/load`. |
| `promptTimeoutMs` | `600000` | Inactivity timeout with no session updates during a turn (`0` disables it). Automatically paused while awaiting approvals or questions, and extended to an upper `openToolTimeoutMs` ceiling (default 60 minutes) while mirrored tool calls remain open. |
| `cancelGraceMs` | `3000` | Grace period after `session/cancel` before recycling the CLI process. |
| `idleTimeoutMs` | `600000` | Idle process recycle interval; keeps the persisted ACP session ID for later resume. |
| `resume` | `auto` | `auto` resumes when supported; `never` always starts a new ACP context. |
| `resumeStrategy` | `resume-or-load-drop-replay` | Prefer `session/resume`, falling back to `session/load` with replay suppressed, or `resume-only`. |
| `authMethodId` | — | Optional ACP auth method ID to invoke via `authenticate` after `initialize`. |
| `authHint` | Built-in | Actionable sign-in instructions shown on `ACP_AUTH_REQUIRED` and in status views. |
| `installHint` | Built-in | Install instructions shown when the executable cannot be resolved. |
| `docsUrl` | Built-in | Documentation link shown in status and diagnostics. |

## Session interaction and UI behavior

- **Model, effort, permissions, and extra `configOptions`:** Composer controls, `AcpHeaderPill`, and `/acp-model`, `/acp-effort`, `/acp-permissions`, `/acp-option`, and `/acp-orchestrator` display backend-confirmed values and persist choices per session and per backend so they cascade-replay across idle recycle, `--fresh` restarts, and new sessions on the same backend. Duplicate Antigravity `Orchestrator` model labels are disambiguated by variant (`Orchestrator (Neon)`, `Orchestrator (Argon)`).
- **Conflict-free backend slash commands:** When `registerBackendCommands: true`, each ACP session registers its backend's slash commands strictly on `agent.ctx` (seeded before first spawn from per-workspace `acp_bridge_cache` or dialect baseline commands, and synced live on `available_commands_update`). Non-conflicting commands (such as `/grill-me`, `/boost`, `/teamwork`, and workspace skills) register directly; names colliding with DSH client `commandUi` (`/model`, `/file`), DSH Host built-ins (`/plan`, `/compact`, `/goal`, `/feedback`, `/permission`, `/export`, `/timeline`), `/acp-*`, or other global commands register under a backend-prefixed alias (such as `/agy-plan`, `/agy-compact`, `/claude-compact`) while forwarding the backend's original `/<command>` and attachments verbatim.
- **Kind-aware native tool views & 5-state steps:** Mirrored `acp_tool` calls route by ACP `kind` to DSH native terminal, diff, read, search, web, question, `todo_write` (for 3-state checklists), and compact 5-state step / `manage_task` cards behind an `ErrorBoundary`.
- **Status dock, header pill, & plan quota:** `AcpStatusDock` stays quiet during healthy turns and surfaces missing CLIs, auth prompts, paused sessions, high-usage quota warnings (`>= 85%` used / `<= 15%` left) or exhaustion reset countdowns with circular progress rings, and 5-state ACP `plan` / `update_steps` / `TodoWrite` / `update_plan` progress (auto-hiding once all steps finish as `completed` or `skipped` with no failures); `AcpHeaderPill` displays a grouped **Usage** panel (remaining `% left`, circular progress rings, reset countdowns, and cumulative `usage_update.cost`) inside DSH's native `Menu` alongside extra `configOptions` controls, restart/fresh-context controls, pause/resume, option & usage refresh, and one-click redacted diagnostic copy, surfacing a compact remaining-quota badge in the pill when usage reaches `>= 80%`. Global backend quota cards also appear in **Settings → General → ACP backends** after **Check** and via `/acp-usage` or `/acp-status`.
- **Structured questions:** ACP form elicitations render as native DSH question forms and fold vendor companion fields (Codex `user_note`, Antigravity `_other`, OpenCode `_custom`) into the original question's custom-text input.
- **Attachments:** Images and files are validated against negotiated `promptCapabilities` (`image`, `embeddedContext`) within the 7 MiB outbound budget before sending; `/acp-interrupt`, `/acp-cmd`, and registered backend slash commands all forward attachments alongside the text prompt.
- **Session titles:** Backend `session_info_update.title` updates pin via `ctx.sessionTitle.rename()` (with `session/list` fallback after turn 1 when a backend does not push titles). Manual user renames are never overwritten and sync back via `session/set_title` when advertised.
- **Background jobs and scheduled prompts:** On ACP v2 connections (`codex-acp` 2.12+, `claude-agent-acp`) and ACP v1 dialect-observed background tools (Antigravity backgrounded `run_command` / `schedule` / `manage_task` with allowlisted `.system_generated/tasks/task-*.log` incremental tailing, and Claude Code v1 background `Bash` / `TaskStop`), background terminals and tasks register in DSH's Session panel **Background jobs** (`ctx.jobs`) with live output streaming and paused idle recycling while live (including Antigravity `IsDaemon: true` services after `end_turn`). DSH's native `/schedule` (`source.kind === 'schedule'`) is also admitted on ACP sessions.
- **Worktrees and idle recycling:** Linked Git worktrees are detected automatically, DSH Forge worktree checkouts synchronize before the next turn, missing or archive-cleaned worktrees keep their recorded path (using read-only `workingDirectory.get()` and `working-directory/access` guards) so DSH Forge can offer Restore worktree / Continue in project without prematurely resetting ACP context, and idle CLI processes recycle quietly without altering DSH session history (paused while background jobs are running).

## Security and fidelity summary

- External ACP CLIs execute with DSH Host user privileges and are **not covered by the DSH sandbox**.
- Host model keys, `DSH_*`, and `DEEPSEEK_*` variables are never forwarded to external CLIs.
- Approvals are fail-closed (`allowed-once` maps strictly to `allow_once`; cancelling or closing flushes pending permissions as `cancelled`).
- DSH session logs store user messages, assistant text/reasoning, mirrored tool cards/results, and approvals; external CLI system prompts and internal histories remain inside the backend CLI.

## Troubleshooting quick table

| Symptom | Action |
|---|---|
| Unsure which backend is missing or signed out | Run `/acp-status` or open **Settings → General → ACP backends**. |
| `ACP_BINARY_NOT_FOUND` | Install the CLI per [Backend Setup](backend-setup.md), or set `command` to `which <command>`'s absolute path. |
| `ACP_AUTH_REQUIRED` | Run the login command shown in the error, or set the API key in `backends.<id>.env`. |
| `ACP_QUOTA_EXCEEDED` | Backend plan window or API rate limit is exhausted; check `/acp-usage` for the reset countdown or switch models with `/acp-model`. |
| Claude Code fails auth in macOS Desktop | Set `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in `backends.claude-code.env`. |
| `ACP_PROTOCOL_ERROR` | Avoid `npx` wrappers that write download logs to stdout; install a fixed binary. |
| `ACP_RESUME_UNAVAILABLE` | Backend rejected resume/load; the next turn starts a new ACP context while DSH history stays intact. |
| `ACP_SESSION_LIMIT` | Increase `maxConcurrentSessions` or close/archive other ACP sessions. |
| Turn appears stuck | Run `/acp-doctor`, enable `debug: true`, or restart via `/acp-restart`. |

## Updating and uninstalling

When installed from npm as `dsh-acp-adapter`, open **Plugins → ACP Bridge** (or click **Refresh** on the **Plugins** list) in DSH to check for newer releases and update in place. Profiles migrating from an earlier `@local/dsh-acp-bridge` checkout can run `dsh plugin --profile <profile> remove @local/dsh-acp-bridge && dsh plugin --profile <profile> add dsh-acp-adapter`; session storage (`acp_bridge`, `acp_bridge_cache`) and `id: acp-bridge` settings remain intact.

Disable or remove `dsh-acp-adapter` through DSH's plugin manager or `dsh plugin --profile <profile> remove dsh-acp-adapter`. Disposal rejects new streams, cancels active prompts, terminates every child CLI process, releases presets and the `acp` projection, and closes the storage domain while keeping saved mapping records on disk.
