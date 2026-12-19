# Backend Setup & Authentication Guide

English | [中文](backend-setup.zh.md)

This document is the canonical setup, authentication, PATH discovery, and error-code guide for ACP Bridge (`DSH >= 0.3.0-rc.1`, ACP v1). Backend CLI flags evolve over time; verify exact flags with each CLI's `--help` output and official docs.

## Quick checklist

1. Install at least one ACP v1 backend CLI.
2. Sign in with that backend's own CLI, or set its API key explicitly inside `backends.<id>.env`.
3. Restart DSH, then run `/acp-status` or open **Settings → General → ACP backends** and click **Check**.
4. Create a new session and choose the backend preset; unresolved backends still appear with install commands in their descriptions.

> **Desktop PATH:** GUI processes often inherit a narrower `PATH` than interactive shells. ACP Bridge probes common directories automatically (Homebrew, `~/.local/bin`, pnpm, volta, nvm, fnm, `OpenCode.app`), and supports optional `shellPathProbe: true`. If a binary is still not found, set `backends.<id>.command` to the absolute path printed by `which <command>`.
>
> **API keys:** DSH's `ctx.subprocess` scrubs inherited environment variables matching `KEY`, `PASSWORD`, `SECRET`, `TOKEN`, and all `DSH_*` variables. Pass API keys explicitly under `backends.<id>.env` rather than relying on shell exports.
>
> **Sign-in reuse:** ACP Bridge never copies or reads backend credentials; it launches the CLI with `HOME` preserved so the CLI reuses its own stored login state.
>
> **macOS System Proxy:** When DSH Desktop launches from Finder/Dock without shell `HTTP_PROXY`/`HTTPS_PROXY` variables, ACP Bridge automatically reads active macOS System Proxy settings (`scutil --proxy`) for spawned CLIs (`systemProxyFallback: true`, default). Explicit `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` values in the host environment or `backends.<id>.env` always take precedence.

## Status and guidance surfaces

| Surface | Behavior |
|---|---|
| **Settings → General → ACP backends** | Shows executable resolution and sign-in status for every enabled backend; **Check** spawns the CLI for `initialize` and reads `auth.status` when advertised. |
| `/acp-status` | Runs in any session; prints cached readiness, install, sign-in, and verify commands. |
| `/acp-status refresh` | Re-resolves backend executables without spawning CLIs. |
| `/acp-status check [backend]` | Explicitly initializes one or all backends and reads advertised auth/quota state. |
| `/acp-usage [refresh\|all\|<backend>]` | Displays plan quota windows, reset countdowns, context occupancy, and cumulative session cost. |
| `/acp-doctor [refresh\|check]` | Combines backend status with the active session's FSM state, cwd/worktree info, selected options, and recent redacted diagnostics. |
| Preset & model descriptions | Show install commands or `not installed` / `startup failed` before a turn fails. |

## Codex CLI

### Install

The `codex` CLI itself does not provide a `codex acp` subcommand; install the official ACP adapter package instead:

```sh
npm install -g @agentclientprotocol/codex-acp
```

Verify installation:

```sh
which codex-acp
codex-acp --version
codex --version
```

### Sign in

```sh
codex login
# Headless / remote environments:
codex login --device-auth
# Or feed an API key via stdin:
printenv OPENAI_API_KEY | codex login --with-api-key
codex login status
```

Alternatively, pass an explicit key in `cordis.patch.yml` (`CODEX_API_KEY` takes precedence over `OPENAI_API_KEY`; `NO_BROWSER: '1'` is set by default):

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    backends:
      codex:
        env:
          OPENAI_API_KEY: sk-...
```

### Troubleshooting

- **`codex-acp` not found:** `codex` and `codex-acp` are separate packages. Set `backends.codex.command` to the absolute path from `which codex-acp` if Desktop cannot locate it. To point the adapter at a specific `codex` binary, set `backends.codex.env.CODEX_PATH`.
- **`codex login` works in terminal but DSH reports auth required:** Confirm `backends.codex.env` does not override `HOME` or `CODEX_HOME`, then restart DSH.
- **Remote machines:** Run `codex login --device-auth` on the host running DSH.

Official docs: <https://github.com/agentclientprotocol/codex-acp> · <https://developers.openai.com/codex/cli/>

## Claude Code

### Install

```sh
npm install -g @agentclientprotocol/claude-agent-acp
```

The adapter bundles its own Claude Code CLI (you can also set `CLAUDE_CODE_EXECUTABLE` to an existing `claude` binary). Verify:

```sh
which claude-agent-acp
claude-agent-acp --version 2>/dev/null || true
```

### Sign in

If `claude` is installed on `PATH`:

```sh
claude auth login
claude auth status
```

Using the adapter's bundled CLI:

```sh
claude-agent-acp --cli auth login --claudeai   # Claude subscription
claude-agent-acp --cli auth login --console    # Anthropic Console / API billing
claude-agent-acp --cli auth status --json
```

Or configure credentials explicitly in `backends.claude-code.env`:

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    backends:
      claude-code:
        env:
          # Choose one:
          ANTHROPIC_API_KEY: sk-ant-api03-...        # API billing
          # CLAUDE_CODE_OAUTH_TOKEN: sk-ant-oat01-... # OAuth token
```

### Troubleshooting

- **API key vs OAuth token:** `ANTHROPIC_API_KEY` bills against API credits and may override an existing OAuth login when both are present; `CLAUDE_CODE_OAUTH_TOKEN` is an OAuth token.
- **macOS Keychain in GUI processes:** Claude Code often stores credentials in macOS Keychain, which GUI-launched DSH child processes may not be able to read. If terminal `claude` works while DSH reports authentication required, set `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in `backends.claude-code.env`.
- **Login command name:** Use `claude auth login` or `claude-agent-acp --cli auth login` (not `claude login`).

Official docs: <https://github.com/agentclientprotocol/claude-agent-acp> · <https://code.claude.com/docs/en/cli-reference>

## Antigravity (`agy`)

### Install

macOS / Linux:

```sh
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

The installer places `agy` in `~/.local/bin/agy`. Verify:

```sh
which agy
agy --version
agy acp --help
```

### Sign in

```sh
agy acp --login
# Or sign in via interactive `agy`:
agy
```

Or pass `GEMINI_API_KEY` in `backends.antigravity.env`:

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    backends:
      antigravity:
        env:
          GEMINI_API_KEY: ...
```

On remote/SSH hosts without a browser, `agy acp --login` prints an authorization URL so you can finish sign-in locally and paste the code back.

### Troubleshooting

- **`agy acp --help` missing:** Upgrade `agy` to a version that includes the `acp` subcommand.
- **Orchestrator models and `/acp-effort`:** Duplicate `Orchestrator` variants are disambiguated by option value (`Orchestrator (Neon)`, `Orchestrator (Argon)`, `Orchestrator (Pro)`). When `agy acp` manages planner/executor models and thinking depth server-side without exposing sub-model config options, switch to a standalone model with `/acp-model` to control thinking depth directly; whenever `agy acp` advertises custom `configOptions`, ACP Bridge surfaces them automatically in the header menu and via `/acp-orchestrator` / `/acp-option`.
- **Antigravity slash commands:** ACP Bridge registers Antigravity commands directly in the ACP session autocomplete (for example `/grill-me`, `/boost`, `/teamwork`, and workspace skills). Commands that collide with DSH built-ins are automatically aliased with the `agy-` prefix (for example `/agy-plan`, `/agy-compact`, `/agy-goal`) while forwarding the exact wire command to `agy`.
- **Enterprise / ADC auth:** Refer to Antigravity's authentication docs if your environment requires `AGY_ADC_AUTH=true` and Application Default Credentials.

Official docs: <https://antigravity.google/docs/cli/acp> · <https://antigravity.google/docs/cli/install/>

## OpenCode

### Install

OpenCode 2.x includes `opencode acp` natively:

```sh
# Official installer
curl -fsSL https://opencode.ai/v2/install | bash

# npm (OpenCode 2; do not use the legacy OpenCode 1 `opencode-ai` package)
npm install -g @opencode/cli

# macOS Homebrew
brew install anomalyco/tap/opencode-v2
```

Verify:

```sh
which opencode
opencode --version
opencode acp --help
```

On macOS, `ExecutableResolver` also probes `/Applications/OpenCode.app/Contents/Resources/opencode-cli` and `~/.opencode/bin/opencode` automatically when `opencode` is not on `PATH`.

### Sign in and models

OpenCode uses its own provider credentials rather than DSH's DeepSeek key:

```sh
opencode auth login
opencode auth list
opencode models
```

Ensure at least one model is usable from your session's working directory (`cwd`); `session/new` uses that directory's default model and primary agent.

### Troubleshooting and backend-specific behavior

- **Verbose stderr logs:** For troubleshooting only, set `backends.opencode.args: ['--print-logs', 'acp']` so OpenCode routes internal server logs to stderr without corrupting stdout NDJSON.
- **Keep `cwd` constant for resume:** OpenCode requires `session/resume` and `session/load` to pass the original session `cwd`. If you intentionally move a workspace, set `resume: never` for that backend.
- **Memory footprint:** Each DSH session spawns one `opencode acp` process with its own private OpenCode server; tune `maxConcurrentSessions` (default `4`) to fit machine memory.
- **Titles:** If OpenCode does not push `session_info_update.title`, ACP Bridge falls back to a best-effort `session/list` query after the first turn and keeps the local title otherwise.
- **Child-session permissions:** If an OpenCode child session emits `session/request_permission` with a mismatched `sessionId`, ACP Bridge intentionally fails closed (`cancelled`).

Official docs: <https://opencode.ai/docs/> · <https://opencode.ai/docs/cli/acp/>

## Custom ACP backends

With `includeBuiltins: true` (the default), adding a custom backend under `backends:` preserves all built-in backends:

```yaml
- id: acp-bridge
  config:
    includeBuiltins: true
    backends:
      my-agent:
        enabled: true
        label: My Agent
        command: /usr/local/bin/my-agent-acp
        args: ['--stdio']
        icon: generic
        env:
          MY_AGENT_API_KEY: ...
        authHint: 'Run `my-agent login` first, or set MY_AGENT_API_KEY in this backend env.'
        installHint: 'npm install -g my-agent-acp'
        docsUrl: 'https://example.com/my-agent'
```

Requirements:

- Backend IDs must match `^[a-z0-9-]+$`.
- `presetId` defaults to `acp-<id>` and must be unique across backends.
- Arguments are passed directly via `ctx.subprocess` and are never shell-interpreted.

## Error code reference

| Code | Meaning | Resolution |
|---|---|---|
| `ACP_BINARY_NOT_FOUND` | Executable resolution or spawn failed | Run the install command from `/acp-status`, or set `command` to the absolute path from `which`. |
| `ACP_CONFIG_INVALID` | Invalid plugin config value | Fix the reported field in Settings or `cordis.patch.yml`. |
| `ACP_INVALID_CWD` | Session `cwd` is not an absolute path or no longer exists on disk | Verify the workspace or session header working directory. |
| `ACP_WORKTREE_MISSING` | Recorded DSH worktree directory was deleted or cleaned up on archive | Use DSH Forge's missing-worktree card to restore the worktree or continue in the main repository. |
| `ACP_START_TIMEOUT` | `initialize` handshake timed out | Upgrade the CLI, inspect stderr in logs, or increase `startupTimeoutMs`. |
| `ACP_AUTH_REQUIRED` | Backend requires authentication | Run the command in `authHint`, or set the backend API key in `backends.<id>.env`. |
| `ACP_QUOTA_EXCEEDED` | Plan allowance or rate limit exhausted (`-32003`) | Inspect `/acp-usage` for the reset time, wait for window rollover, or switch models with `/acp-model`. |
| `ACP_INCOMPATIBLE_PROTOCOL` | Backend did not negotiate ACP v1 | Use an ACP v1 adapter/version; this plugin locks `protocolVersion: 1`. |
| `ACP_PROTOCOL_ERROR` | Malformed NDJSON or JSON-RPC frame | Common when wrapping a CLI with `npx` (download output pollutes stdout); install a fixed binary. |
| `ACP_RESUME_UNAVAILABLE` | Backend rejected `session/resume` and `session/load` | Next turn opens a fresh ACP context while keeping DSH session history intact. |
| `ACP_TIMEOUT` | No session update within `promptTimeoutMs` | Inspect `/acp-doctor` and logs; waiting on approvals or user questions pauses the timer. |
| `ACP_SESSION_LIMIT` | Live CLI processes reached `maxConcurrentSessions` | Increase `maxConcurrentSessions` or close/archive unused ACP sessions. |

## Recommended diagnostic order

1. Verify `command -v <command>` and `<command> --version` in a terminal.
2. Launch the ACP server directly (for example `codex-acp` or `opencode acp`); staying open waiting on stdio is expected — press `Ctrl+C` to exit.
3. Complete backend sign-in and run the backend's verification command.
4. In DSH, open **Settings → General → ACP backends → Check** or run `/acp-status check` and `/acp-doctor`.
5. If Desktop still misses a working terminal binary, set `backends.<id>.command` to its absolute path (or enable `shellPathProbe: true`) and restart DSH.
