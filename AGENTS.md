# AGENTS.md

`dsh-acp-adapter` is a DeepSeek Harness (DSH) Cordis plugin bundle that runs external Agent Client Protocol (ACP) v1 CLIs as ordinary DSH sessions. Read [docs/architecture.md](docs/architecture.md) before modifying `src/`; follow [docs/AGENTS.md](docs/AGENTS.md) for all documentation changes.

## Repository layout

```text
src/
  index.ts                Host Cordis plugin entry (`apply`, `Config`, `inject`)
  config.ts               Schemastery `Config` schema and `resolveConfig`
  bridge.ts               `AcpBridgeService`: session lifecycle, presets, projections, title sync
  bindings.ts             Per-session ACP process binding, cancellation, option persistence
  adapter.ts              Custom `LlmAdapter` (`provider: 'acp'`)
  tools.ts                Mirrored `acp_tool` definition and result/call presentation
  commands.ts             Slash commands (`/acp-status`, `/acp-usage`, `/acp-model`, `/acp-effort`, `/acp-permissions`, `/acp-option`, `/acp-orchestrator`, `/acp-pause`, `/acp-resume`, `/acp-restart`, `/acp-doctor`, `/acp-cmd`, `/acp-interrupt`)
  backend-commands.ts     Agent-scoped backend slash-command registration, conflict-free prefix aliasing, and attachment forwarding
  composer.ts             Host Typert `acpComposer` remote and catalog/context-usage/quota bridge
  status.ts               Host Typert `acpStatus` remote for Settings and `/acp-status`
  remotes.ts              Single Typert host contribution registering both remotes
  presets.ts              ACP identity preset registration (`acp-<id>`)
  projections.ts          `acp` session projection (`wire` + `summary`) driving sidebar icons
  questions.ts            ACP form elicitation bridge to DSH `userQuestions`
  jobs.ts                 ACP v2 background work bridge to DSH `ctx.jobs`
  attachments.ts          Inbound attachment validation and ACP content-block encoding
  storage.ts              Plugin storage domains (`acp_bridge` sessions, `acp_bridge_cache` catalog/prefs)
  worktree.ts             Linked Git worktree detection and Forge worktree record sync
  backend-guidance.ts     Install/login/verify metadata formatting
  errors.ts               Bridge-layer error codes and user-facing messages
  acp/                    Zero-SDK ACP v1/v2 NDJSON JSON-RPC 2.0 client, normalizer, tool/background trackers, permission gate
  backends/               `BackendDescriptor` & `BackendDialect` SPI, registry, `ExecutableResolver`, built-ins
  bridge/                 Dual session/turn FSM (`session-fsm.ts`), redacted diagnostics ring (`diagnostics.ts`), and allowlisted ACP v1 task log tailer (`task-log-tailer.ts`)
  shared/                 Pure Host/Client shared contracts (`error-catalog.ts`, `file-links.ts`, `plan-model.ts`, `question-model.ts`, `quota-model.ts`, `tool-presentation.ts`)
  client/                 Browser IIFE bundle: sidebar icons, composer controls, status dock, header pill, `tool.call.toolview` router, `host-compat/`
locale/
  en.json, zh.json        Client i18n dictionaries and `meta.detail` pointers (must stay key- and placeholder-identical)
scripts/
  setup.mjs               Zero-dependency `prepare`, `verify-bundle`, `market-index`, `release-check`, `doctor`, `pack`, and `install` CLI
index.json                DSH Plugin Market Index Format 1 catalog for `dsh-acp-adapter`
.github/workflows/        CI (`ci.yml`) and npm + market-index + GitHub Release automation (`release.yml`)
test/
  acp-unit/               Layer 1: `src/acp/` unit tests
  acp-contract/           Layer 2: real-pipe `StdioAcpClient` vs `test/fake-acp.mjs` + SDK schema validation
  dsh-unit/               Layer 1: Host bridge, config, presets, projection, storage, worktree unit tests
  client-unit/            Layer 1: Client plugin, composer, status, dock/header, tool-views, locale parity tests
  integration/            Layer 3: isolated `DSH_HOME` composition test (`layer3.mjs`)
  acp-smoke/              Layer 4: manual real-CLI probes (`probe.mjs`, `smoke.mjs`)
docs/                     Bilingual user, architecture, setup, and contributor documentation (see `docs/AGENTS.md`)
```

## Commands

```sh
pnpm install              # Node.js >= 22; runs `prepare` to build index.js and client.js
pnpm run typecheck        # tsc --noEmit (strict + noUncheckedIndexedAccess)
pnpm run build            # esbuild host ESM (index.js) + client IIFE (client.js)
pnpm run verify:bundle    # enforces zero-SDK host, external React client, < 200 KB client budget
pnpm run release:index    # regenerate and validate root DSH Plugin Market Index (index.json)
pnpm run release:check    # full pre-release manifest, locale, bundle, and market-index validation
pnpm test                 # all Vitest suites (acp-unit, acp-contract, dsh-unit, client-unit)
pnpm run test:layer3      # isolated DSH_HOME composition check (requires local `dsh` binary)
pnpm run doctor           # inspect Node, DSH, build artifacts, and installed backend CLIs
```

## Non-negotiable invariants

- **Ordinary DSH sessions only.** Never replace `ctx.agents`'s `AgentFactory`, add custom `SessionEvent` types, or route sessions through subagents. Keep ACP state in plugin storage (`src/storage.ts`).
- **ACP v1/v2 wire discipline.** Negotiate ACP v2 when `experimentalAcpV2` is enabled (default `true`) with automatic fallback to `protocolVersion: 1` for v1-only CLIs, or lock `initialize` to `protocolVersion: 1` when disabled. Never bundle `@agentclientprotocol/sdk` into `index.js`; keep it in `devDependencies` for v1/v2 contract schema validation only.
- **Client bundle isolation.** `client.js` registers through `window.__ModuleLoader__` and consumes host `react`; never bundle React/ReactDOM, and keep `client.js` under the 200 KB budget enforced by `scripts/setup.mjs verify-bundle`. Isolate every DSH host-internal seam inside `src/client/host-compat/` behind capability probes and `ErrorBoundary`.
- **Fail-closed security and teardown.** Never pass `DSH_*`, `DEEPSEEK_*`, or host model credentials to external CLIs. If `ctx.approval` is unavailable, reject/cancel permissions; map DSH `allowed-once` strictly to ACP `allow_once`. On `cancel()` or `close()`, flush all pending `session/request_permission` requests as `cancelled`, and leave zero orphan CLI processes.
- **Control plane over data plane.** Route permission requests, questions, and tool-state updates through the priority control lane in `src/acp/event-queue.ts` so text bursts cannot deadlock `acp_tool.execute()`.
- **Backend extensibility.** Add vendor quirks, companion question rules, and setup metadata through `BackendDescriptor` and `BackendDialect` in `src/backends/builtins/` rather than scattering vendor checks across `src/acp/` or `src/bridge.ts`.
- **Projection versioning.** Whenever a built-in backend's `label` or `icon` changes, increment `ACP_PROJECTION_STATE_VERSION` in `src/projections.ts` so persisted sidebar summaries refresh.
- **Locale and manifest parity.** Keep `locale/en.json` and `locale/zh.json` identical in key sets and `{placeholder}` variables, and keep `meta.detail` pointing to existing files (`docs/DETAIL.md` / `docs/DETAIL.zh.md`).

## Change checklist

Before finishing any code or doc change:

1. Run `pnpm run typecheck && pnpm run build && pnpm run verify:bundle && pnpm test`.
2. When modifying Host lifecycle, presets, projections, or storage, also run `pnpm run test:layer3` when `dsh` is installed locally.
3. Update affected bilingual documentation pairs (`*.md` and `*.zh.md`) in the same change per [docs/AGENTS.md](docs/AGENTS.md).
4. Ensure no personal paths, tokens, or temporary `test/acp-smoke/results-*.json` files are tracked.
5. Ensure all edited text files end with a single trailing newline (`git diff --check`).

## Editing these instructions

`CLAUDE.md` is a symlink to `AGENTS.md`; always edit `AGENTS.md`. Keep rules concise and self-contained; move detailed explanations to `docs/architecture.md`, `docs/development.md`, or `docs/AGENTS.md` and link them here.
