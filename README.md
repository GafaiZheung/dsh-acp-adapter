<p align="center">
  <img src="icon.svg" width="96" height="96" alt="ACP Bridge">
</p>

<h1 align="center">ACP Bridge</h1>

<p align="center">Use external ACP v1 agent CLIs (Codex CLI, Claude Code, Antigravity, OpenCode) as ordinary DeepSeek Harness sessions.</p>

<p align="center">English | <a href="README.zh.md">中文</a></p>

ACP Bridge (`dsh-acp-adapter`) connects external [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) v1 agent CLIs to [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness). Connected agents appear in the normal DSH sidebar, timeline, and approval flow while keeping each CLI's own models, tools, permission modes, and sign-in state.

> **Security notice:** Supports ACP **v1** only. External CLIs run with DSH Host user privileges and are **not covered by the DSH sandbox**. Host credentials and `DSH_*` variables are scrubbed before spawning; approvals fail closed.

## Features

- **Backends as ordinary sessions:** Registers an identity preset per backend (`acp-<id>`) without replacing DSH's `AgentFactory`, adding custom `SessionEvent` types, or polluting the native model picker on non-ACP presets.
- **Native conversation experience:** Standard user/assistant messages, reasoning, stop, queuing, `/acp-interrupt`, native approval dialogs, and per-backend sidebar icons.
- **Backend models, effort, permissions, and extra config options:** Displays backend-confirmed models, thinking effort, permission modes, and vendor-advertised extra `configOptions` (with cascading persistent replay across restarts and new sessions) plus `/acp-model`, `/acp-effort`, `/acp-permissions`, `/acp-option`, and `/acp-orchestrator`.
- **Conflict-free backend slash commands:** Registers the active ACP backend's slash commands (such as Antigravity's `/grill-me`, `/boost`, `/teamwork`, and workspace skills) into that session's `/` menu on `agent.ctx` without polluting non-ACP sessions or colliding with DSH built-ins (colliding names like `/plan`, `/compact`, `/goal`, and `/model` auto-alias to `/agy-plan`, `/claude-compact`, etc. while sending the backend's original command).
- **Kind-aware native tool views & 5-state steps:** Routes mirrored ACP tool calls by `kind` to DSH native terminal, diff, read, search, web, question, `todo_write`, and compact 5-state step / `manage_task` views behind an `ErrorBoundary`, and mirrors both ACP v2 and ACP v1 (`agy` `run_command`/`manage_task`, Claude `Bash`) background tasks into DSH's Session panel **Background jobs** (`ctx.jobs`).
- **Live status, plan usage, and diagnostics:** `AcpStatusDock` surfaces missing CLIs, auth prompts, paused sessions, high-usage quota warnings, and 5-state ACP `plan` / `update_steps` / `TodoWrite` checklists (auto-hiding once completed); `AcpHeaderPill` displays plan quota windows, cumulative session cost, extra `configOptions` selectors, restart/reset controls, pause/resume, and redacted diagnostic copy.
- **Attachments, structured questions, and worktrees:** Sends images/files according to negotiated `promptCapabilities`, maps ACP form elicitations to native DSH forms, synchronizes backend session titles, and supports linked Git worktrees and quiet idle recycling.

## Supported backends

| Backend | Command | Install | Sign in / Credentials | Verify |
|---|---|---|---|---|
| Codex CLI | `codex-acp` | `npm install -g @agentclientprotocol/codex-acp` | `codex login`; or `CODEX_API_KEY` / `OPENAI_API_KEY` | `codex login status`, `codex-acp --version` |
| Claude Code | `claude-agent-acp` | `npm install -g @agentclientprotocol/claude-agent-acp` | `claude auth login` or `claude-agent-acp --cli auth login --claudeai`; or `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` | `claude auth status`, `claude-agent-acp --cli auth status --json` |
| Antigravity | `agy acp` | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy acp --login` or `agy`; or `GEMINI_API_KEY` | `agy --version`, `agy acp --help` |
| OpenCode | `opencode acp` | `curl -fsSL https://opencode.ai/v2/install \| bash` or `npm install -g @opencode/cli` | `opencode auth login` | `opencode auth list`, `opencode acp --help` |

Full installation, authentication, Desktop `PATH`, custom backend, and error-code instructions live in [docs/backend-setup.md](docs/backend-setup.md).

## Quick start

### 1. Install the plugin

Requires Node.js `>= 22.0.0` and DSH `>= 0.3.0-rc.1`.

**From npm (recommended — enables native DSH update detection):**

Open **Plugins → Add plugin** in DSH and enter `dsh-acp-adapter`, or install from the CLI:

```sh
dsh plugin --profile <profile> add dsh-acp-adapter
```

Registry installs include prebuilt bundles (`index.js`, `client.js`), require no build-script authorization, and allow DSH to detect and install updates from **Plugins → ACP Bridge** or via **Refresh** on the **Plugins** list.

**From DSH Discover (optional Custom Plugin Index):**

If you enable **Custom Plugin Index** under **Plugins → Experimental plugins**, add `https://raw.githubusercontent.com/GafaiZheung/dsh-acp-adapter/market-index/index.json` (or `https://github.com/GafaiZheung/dsh-acp-adapter`) in the **Discover** tab to browse and install `dsh-acp-adapter`.

**From a local checkout:**

```sh
git clone https://github.com/GafaiZheung/dsh-acp-adapter.git
cd dsh-acp-adapter
pnpm install
pnpm run doctor
pnpm run setup -- install --profile desktop
```

Restart DSH when prompted. When linked via `link:`, run `pnpm run build` after editing `src/`.

### 2. Install and sign in to a backend CLI

Install and sign in to at least one backend from the table above. Because DSH scrubs inherited variables matching `KEY`, `PASSWORD`, `SECRET`, and `TOKEN`, any API key must be placed under `backends.<id>.env` rather than only exported in your shell.

### 3. Verify readiness and start a session

Open **Settings → General → ACP backends** (or run `/acp-status` in any session) to verify detected binaries and sign-in state. Create a new session, choose a backend preset (`Codex CLI`, `Claude Code`, `Antigravity`, `OpenCode`, or a custom backend) from the hero preset picker, and send a message.

## Slash commands

| Command | Purpose |
|---|---|
| `/acp-status [refresh\|check [backend]]` | Inspect backend executable, sign-in readiness, and cached plan quota (`refresh` re-resolves binaries; `check` runs `initialize` and probes auth/quota). |
| `/acp-usage [refresh\|all\|<backend>]` | Show plan quota windows, reset countdowns, context occupancy, and cumulative session cost (`refresh` force-polls quota). |
| `/acp-model [id]` | Open or switch the backend model and persist the choice. |
| `/acp-effort [level]` | Inspect or switch backend reasoning effort (`thought_level`) and persist it. |
| `/acp-permissions [mode]` | Inspect or switch the backend permission mode and persist it. |
| `/acp-option [list\|<id> [value]]` | Inspect or update any ACP `configOptions` entry (including extra vendor controls) by `configId`. |
| `/acp-orchestrator [id]` | Configure advertised Orchestrator planner/executor controls or pick an Antigravity Orchestrator preset. |
| `/acp-pause` / `/acp-resume` | Pause a session while keeping queued items, or resume dispatch. |
| `/acp-restart [--fresh]` | Restart the CLI process (`--fresh` resets the ACP context while preserving selected model and mode). |
| `/acp-doctor [refresh\|check]` | Print backend readiness, active session FSM/worktree state, selected options, and recent redacted diagnostics. |
| `/acp-cmd [list\|<cmd>]` | List resolved backend slash-command shortcuts (including conflict-free aliases) or forward a raw backend command with attachments. |
| `/acp-interrupt <message>` | Cancel the current turn and schedule the new message (and attachments) next. |

## Configuration

Open **Plugins → ACP Bridge** in DSH to configure runtime limits (`maxConcurrentSessions`, `catalogCacheTtlMs`), general toggles (`includeBuiltins`, `registerPresets`, `sidebarIconPlacement`, `shellPathProbe`, `debug`), and per-backend switches or command/idle overrides live — just like DSH's built-in Subagent settings.

The default [`cordis.patch.yml`](cordis.patch.yml) enables `includeBuiltins: true`, so partial overrides in your profile's `cordis.patch.yml` inherit all other built-in backends automatically:

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    sidebarIconPlacement: trailing   # or leading
    shellPathProbe: false            # set true if Desktop PATH + standard dirs miss a CLI
    backends:
      codex:
        env:
          NO_BROWSER: '1'
          # OPENAI_API_KEY: sk-...
```

See [docs/DETAIL.md](docs/DETAIL.md#configuration-reference) for every config field and [docs/backend-setup.md](docs/backend-setup.md#custom-acp-backends) for custom ACP CLIs.

## Documentation

- [Backend Setup & Authentication](docs/backend-setup.md) — per-backend install, login, Desktop `PATH`, custom backends, and `ACP_*` error codes.
- [Feature & Configuration Reference](docs/DETAIL.md) — complete config fields, UI behavior, quick troubleshooting, and uninstall semantics.
- [Architecture](docs/architecture.md) — Cordis seams, layered module map, dual FSM lifecycle, and security boundaries.
- [Development Guide](docs/development.md) — contributor setup, bundle invariants, 4-layer test matrix, adding a built-in backend, and distribution.
- [AGENTS.md](AGENTS.md) & [docs/AGENTS.md](docs/AGENTS.md) — standing orders and documentation standard for AI agents and contributors.

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/development.md](docs/development.md).

## License

[MIT](LICENSE)
