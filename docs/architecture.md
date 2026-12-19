# Architecture

English | [中文](architecture.zh.md)

Read this document before changing `src/`. `dsh-acp-adapter` integrates external Agent Client Protocol (ACP) v1 and experimental ACP v2 agent CLIs into DeepSeek Harness (DSH) as ordinary DSH sessions without replacing the host `AgentFactory`, adding custom `SessionEvent` types, or routing through subagents.

## Core design

The plugin registers a custom `LlmAdapter` under provider `acp` so the standard DSH agent loop continues to own session persistence, timeline replay, cancellation, inbox queuing, archiving, and approvals. Each ACP session corresponds to at most one live child CLI process spawned lazily on demand.

```mermaid
flowchart TB
  subgraph Backends["Backend Registry & SPI (src/backends/)"]
    Desc["BackendDescriptor & BackendDialect\n(builtins/codex, claude-code, antigravity, opencode)"]
    Resolver["ExecutableResolver\n(L1 explicit → L2 PATH → L3 well-known → L4 login shell)"]
  end

  subgraph AcpCore["Zero-SDK ACP v1/v2 Client (src/acp/)"]
    Transport["AcpTransport (ctx.subprocess)\n+ NdjsonFramer + JsonRpcPeer"]
    Client["StdioAcpClient + AcpOptionManager\n+ AcpNormalizer + ToolCallTracker + AcpBackgroundTracker + PermissionGate"]
    Queue["AcpEventQueue\n(control lane prioritized over data lane)"]
  end

  subgraph HostBridge["DSH Host Bridge (src/ & src/bridge/)"]
    Service["AcpBridgeService + AcpSessionBinding + AcpBackgroundJobBridge\n+ SessionBindingFSM + DiagnosticsLog"]
    Seams["LlmAdapter (acp) · acp_tool · agentPresets · ctx.jobs\nsessionProjections (acp) · commands · Typert remotes"]
    Storage["Storage Domains\n(acp_bridge sessions, acp_bridge_cache catalog/prefs)"]
  end

  subgraph Shared["Shared Pure Logic (src/shared/)"]
    SharedLogic["ErrorCatalog · FileLinks · PlanModel · QuestionModel · QuotaModel · ToolPresentation"]
  end

  subgraph ClientUI["DSH Web Client (src/client/)"]
    Compat["host-compat/ (capability probes + ErrorBoundary)"]
    UI["Sidebar Icons · Composer Controls · AcpStatusDock\nAcpHeaderPill · Kind-aware tool.call.toolview Router"]
  end

  Backends --> AcpCore
  AcpCore --> HostBridge
  HostBridge <--> Shared
  Shared <--> ClientUI
  Compat --> UI
```

## DSH integration seams

Host entry [`src/index.ts`](../src/index.ts) declares `inject = ['llm', 'tools', 'agents', 'subprocess', 'sessionProjections']` and queries optional services (`approval`, `storageDomain`, `agentPresets`, `workingDirectory`, `userQuestions`, `sessionTitle`, `jobs`, `commands`, `typert`) via `ctx.get`:

| Seam | Host registration | Responsibility |
|---|---|---|
| Provider route | `ctx.llm.registerAdapter(['acp'], bridge.adapter)` | Routes preset-bound `acp/<backend>` model calls to external ACP CLIs and handles local `purpose: 'session-title'` requests without invoking the CLI. Returns an empty `listModels('acp')` catalog so DSH's native model picker on non-ACP presets omits `acp`. |
| Mirrored tool | `ctx.tools.include(createAcpToolSource(bridge.acpTool))` (`host: 'independent'`) | Mirrors ACP `tool_call` / `tool_call_update` frames as native `tool/call` and `tool/result` session events without executing commands in DSH, scoped only to agents routed to `provider === 'acp'`. |
| Session identity | `ctx.agentPresets.register({ id: 'acp-<id>', plugins: [] })` | Registers one empty identity preset per enabled backend with concise localized descriptions (`en` / `zh`) synchronized with DSH's `locale` setting and client `ctx.locale`. |
| Plugin configuration | Volatile `Config` (`dsh-settings`) + `plugins.bundle.config` | Exposes live-editable runtime settings (`maxConcurrentSessions`, `catalogCacheTtlMs`, general toggles, per-backend overrides) in DSH's Plugins page via `ctx.configForms.get('acp-bridge')` and applies updates on `loader/volatile-update` without restarting the plugin. |
| Sidebar projection | `ctx.sessionProjections.register({ wire, summary })` | Derives `{ backend, label, icon }` from session preset or `model/selection` events for sidebar icons. |
| Prompt and tool isolation | `system-prompt/assemble`, `tools/post-execute`, `agent/pre-step`, `agent/inbox/inserted` | Strips host system prompts and repeat-tool reminders on ACP sessions, admits both `user` and native DSH `schedule` prompts, and drops global `dsh-tool-jobs` completion notices so external CLIs keep their own prompt and tool context. |
| Background jobs | `agent.ctx.get('jobs', false)?.attachController('acp-bridge')` + `src/jobs.ts` + `src/bridge/task-log-tailer.ts` | Mirrors ACP v2 background terminals/tasks and dialect-observed ACP v1 background tasks (`run_command`, `schedule`, `manage_task`, Claude `Bash`) into DSH's session-scoped `ctx.jobs` registry for the native Session panel **Background jobs** UI with allowlisted `task-*.log` streaming, honest cancellation semantics, and paused idle recycling while live (including `IsDaemon: true` daemons). |
| Host–Client RPC | `src/remotes.ts` (`acpComposer`, `acpStatus`) | Single Typert host contribution exposing live session streams, model/effort/mode/`extraOptions` catalogs, context usage, plan quota & session cost, readiness checks, and session actions. |
| Slash commands | `src/commands.ts` + `src/backend-commands.ts` | Registers global `/acp-status`, `/acp-usage`, `/acp-model`, `/acp-effort`, `/acp-permissions`, `/acp-option`, `/acp-orchestrator`, `/acp-pause`, `/acp-resume`, `/acp-restart`, `/acp-doctor`, `/acp-cmd`, and `/acp-interrupt`, plus agent-scoped (`agent.ctx`) conflict-free backend slash commands with cold-start cache/static-seed hydration and prefix aliasing for DSH collisions. |
| Plugin storage | `src/storage.ts` | Persists ACP session IDs (`acp_bridge`) and 24-hour catalog cache / backend option preferences (`acp_bridge_cache`) outside session JSONL logs. |

## Layered module map

### 1. Backend SPI and executable resolution (`src/backends/`)

- **`builtins/*.ts` & `registry.ts`**: Single source of truth for each built-in backend's `BackendDescriptor` (id, aliases, command, args, env, icon, setup metadata, timeouts, probe candidates) and `BackendDialect` (agent detection, post-cancel recycle policy, stderr noise filters, companion question field rules, option normalization, error classification, in-band turn error detection, `usage_update._meta` quota extraction, bounded local/CLI quota probes such as Codex local session JSONL tail scanning and `agy usage --json`, and streaming assistant-text normalization such as `antigravity-links.ts` rewriting Antigravity `file://` and worktree document references into DSH-clickable links).
- **`executable-resolver.ts`**: Four-tier resolution for narrow GUI `PATH` environments: L1 explicit absolute path → L2 host `PATH` → L3 platform/backend well-known directories (Homebrew, `~/.local/bin`, pnpm, volta, nvm, fnm, OpenCode.app) → L4 optional non-interactive login-shell probe (`shellPathProbe: true`).

### 2. Zero-SDK ACP v1/v2 client (`src/acp/`)

- **`transport.ts` + `dsh-spawner.ts`**: Spawns CLIs through `ctx.subprocess` with scrubbed host credentials and a 4-stage teardown ladder (stdin EOF → SIGTERM → SIGKILL → exit verification) so no orphan processes survive.
- **`ndjson.ts` + `jsonrpc.ts` + `wire-schema.ts`**: Bounded NDJSON framer (8 MiB line cap, startup noise tolerance), JSON-RPC 2.0 peer with experimental ACP v2 negotiation (`experimentalAcpV2: true` default) and automatic ACP v1 fallback, and Zod validation of ACP v1/v2 wire payloads. `@agentclientprotocol/sdk` stays strictly in `devDependencies` for v1/v2 contract schema tests.
- **`client.ts` + `option-manager.ts` + `normalizer.ts` + `tool-tracker.ts` + `background-tracker.ts` + `permission-gate.ts`**: Manages `initialize` (v2→v1 fallback with executable-fingerprint v1 caching), optional `authenticate` / `auth/login`, `auth/status`, `quota/status` & `quota/status_update`, `usage_update` (`used`/`size` context occupancy, cumulative session `cost`, and `_meta`), `session/new`, `session/resume`, `session/load` (with replay suppression), `session/prompt` (v1 response or v2 acceptance + `state_update`), `session/cancel`, `terminal/cancel`, `tool_call/cancel`, `session/close`, `session/set_config_option`, `session/set_mode`, `session/set_title`, `session/list`, background terminal/task streaming, and reverse RPCs (`session/request_permission` v1/v2, `elicitation/create`).
- **`event-queue.ts`**: Dual-lane bounded queue that delivers control events (permissions, questions, tool-state transitions) ahead of streaming text/thought deltas so `acp_tool.execute()` cannot deadlock under text bursts.

### 3. Host bridge and dual FSM (`src/`, `src/bridge/`)

- **`bridge/session-fsm.ts`**: Tracks independent connection phases (`idle`, `connecting`, `ready`, `closing`, `error`) and turn phases (`idle`, `running`, `cancelling`, `paused`) with generation guards so stale teardown callbacks never corrupt a newer turn or process.
- **`bridge/diagnostics.ts`**: Bounded per-session redacted diagnostics ring surfaced by `/acp-doctor` and `AcpHeaderPill`.
- **`bindings.ts`, `bridge.ts`, & `jobs.ts`**: Own per-session bindings, lazy CLI startup, concurrent session cap (`maxConcurrentSessions`), inactivity timeout paused while awaiting approvals or questions and bounded by `openToolTimeoutMs` while mirrored tool calls remain open, quiet idle recycling (paused while background jobs are live), agent-scoped `ctx.jobs` mirroring with bounded cancellation fallback, snapshot-bounded ACP v1 task log flushing on `end_turn`, archive cleanup, option persistence/replay across restarts, and title synchronization (`session_info_update.title` → `session/list` fallback → `session/set_title` pushback).
- **`worktree.ts`**: Detects linked Git worktrees via pure filesystem `.git` inspection, reads DSH/Forge worktree projections without importing experimental Forge packages, preserves missing worktree working directories during `working-directory/access` (`ensure`) and read-only `workingDirectory.get()` attachment so DSH Forge can present its restore/continue card, syncs DSH Forge worktree checkouts and restorations before the next turn, and passes the shared Git common directory through `additionalDirectories` when advertised by the backend.

### 4. Shared logic and Web Client (`src/shared/`, `src/client/`)

- **`src/shared/`**: Pure modules shared by Host and Client for structured error metadata (`error-catalog.ts`), `file://` and worktree path link parsing/addressing (`file-links.ts`), 5-state cross-backend step/checklist normalization (`plan-model.ts`), concise localized preset descriptions (`preset-descriptions.ts`), companion question folding (`question-model.ts` for Codex `user_note`, Antigravity `_other`, OpenCode `_custom`), canonical plan quota pools/meters and session cost formatting (`quota-model.ts`), and tool presentation metadata (`tool-presentation.ts`).
- **`src/client/index.ts`**: Minified IIFE bundle registered via `window.__ModuleLoader__`, consuming host `react` without bundling it. Mounts sidebar icons (`sidebar.session.row.leading` / `trailing` / `hover`), composer model/effort/permission controls, `AcpStatusDock`, `AcpHeaderPill`, the DSH Plugins page configuration form (`plugin-settings.ts` → `plugins.bundle.config`), the Settings → General backend readiness group card (`status.ts` → `settings.general.group`), and kind-aware `tool.call.toolview` routing (terminal, diff, read, search, web, question, generic fallback).
- **`src/client/host-compat/`**: Isolates every DSH host UI integration (`model-directory-bridge.ts`, `permission-slot-bridge.ts`, `context-projection-bridge.ts`, `file-link-bridge.ts` for ACP chat and right-sidebar Markdown preview `file://` links, `preset-i18n-bridge.ts`, `ui-primitives.ts`, `error-boundary.ts`) behind runtime capability probes and React error boundaries so host UI changes degrade safely.

## Session lifecycle

1. User picks an ACP preset (`acp-<id>`) when creating a new session (the `acp` provider is hidden from DSH's native model picker on default and third-party presets).
2. `agent/created` / `agent-preset/selected` switches `agent.model` to `acp/<backend>` and attaches a binding without spawning the CLI.
3. First prompt or session option lookup starts the CLI lazily, completes `initialize` (ACP v2 with automatic v1 fallback when `experimentalAcpV2` is enabled, or v1 when disabled), and opens or resumes an ACP session (`session/resume`, or `session/load` with replay suppressed, falling back to `session/new`).
4. Streaming deltas map to standard assistant text/reasoning chunks; ACP tool calls map to `acp_tool` calls and settle when ACP reports completion; ACP v2 background terminals and tasks mirror into DSH `ctx.jobs`; permissions route to `ctx.approval.request()` and form elicitations route to `ctx.userQuestions`.
5. Idle timeout recycles the process once no background jobs are running while preserving the persisted ACP session ID; archiving or plugin disposal cancels pending turns/permissions, settles mirrored jobs, and terminates every CLI process.

## Security and fidelity boundaries

- **No DSH sandbox coverage:** External ACP CLIs run with DSH Host user privileges.
- **Credential scrubbing:** `ctx.subprocess` strips `DSH_*`, `DEEPSEEK_*`, and variables matching `KEY`/`PASSWORD`/`SECRET`/`TOKEN`; backend credentials come from the CLI's own login state or explicit `backends.<id>.env`.
- **Fail-closed approvals:** Unavailable `ctx.approval` always resolves permissions as `cancelled`. DSH `allowed-once` maps strictly to ACP `allow_once` and never silently upgrades to `allow_always`. Every `cancel()` or `close()` flushes pending permissions as `cancelled`.
- **Bounded payloads and redaction:** Raw tool inputs cap at 16 KiB, structured questions and tool outputs at 64 KiB, outbound attachment payloads at 7 MiB, and inbound NDJSON lines at 8 MiB. Diagnostic stderr tails redact common API keys and bearer tokens.
- **Fidelity split:** DSH session logs store user-visible messages, reasoning, mirrored tool cards/results, and approvals; external CLI system prompts, private history, and internal compaction stay owned by the backend CLI.
