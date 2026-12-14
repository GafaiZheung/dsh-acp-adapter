import { defaultAuthHint } from '../../backend-guidance'
import type { BackendSetup } from '../../backend-guidance'
import type { AcpQuotaMeter, AcpQuotaMeterStatus, AcpQuotaSnapshot } from '../../shared/quota-model'
import { normalizeQuotaPercent, normalizeResetTimestamp } from '../../shared/quota-model'
import type { BackendDescriptor, BackendDialect } from '../types'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function mapClaudeStatus(raw: unknown): AcpQuotaMeterStatus | undefined {
  if (typeof raw !== 'string') return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === 'rejected' || lower === 'rate_limited' || lower === 'exhausted') return 'exhausted'
  if (lower === 'allowed_warning' || lower === 'warning') return 'warning'
  if (lower === 'allowed' || lower === 'ok') return 'ok'
  return undefined
}

function parseClaudeRateLimitEntry(raw: unknown, fallbackId = 'five_hour'): AcpQuotaMeter | undefined {
  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  const meterId = typeof rec['rateLimitType'] === 'string' && rec['rateLimitType'].trim() !== ''
    ? rec['rateLimitType'].trim()
    : typeof rec['meterId'] === 'string' && rec['meterId'].trim() !== ''
      ? rec['meterId'].trim()
      : fallbackId
  let usedPercent: number | undefined
  if (typeof rec['usedPercent'] === 'number' && Number.isFinite(rec['usedPercent'])) {
    usedPercent = normalizeQuotaPercent(rec['usedPercent'], 1000)
  } else if (typeof rec['utilization'] === 'number' && Number.isFinite(rec['utilization'])) {
    const util = rec['utilization']
    // Anthropic unified rate-limit headers report utilization as 0.0–1.0 float.
    usedPercent = normalizeQuotaPercent(util <= 1.5 ? util * 100 : util, 1000)
  }
  const resetsAt = normalizeResetTimestamp(rec['resetsAt'] ?? rec['resets_at'])
  const status = mapClaudeStatus(rec['status'])
  const window = meterId === 'five_hour' ? 'PT5H' : meterId.startsWith('seven_day') ? 'P7D' : undefined
  if (usedPercent === undefined && resetsAt === undefined && status === undefined) return undefined
  return {
    meterId,
    ...(usedPercent === undefined ? {} : { usedPercent }),
    ...(window === undefined ? {} : { window }),
    ...(resetsAt === undefined ? {} : { resetsAt }),
    ...(status === undefined ? {} : { status }),
  }
}

/** Extract Claude rate-limit telemetry from ACP `usage_update._meta` payloads. */
export function extractClaudeUsageMeta(
  meta: Readonly<Record<string, unknown>>,
  updatedAt = Date.now(),
): AcpQuotaSnapshot | undefined {
  const candidate = meta['_claude/rateLimit']
    ?? meta['claude/rateLimit']
    ?? meta['rateLimit']
    ?? meta['rate_limit_info']
  if (candidate === undefined || candidate === null) return undefined

  const meters: AcpQuotaMeter[] = []
  if (Array.isArray(candidate)) {
    candidate.forEach((item, index) => {
      const parsed = parseClaudeRateLimitEntry(item, index === 0 ? 'five_hour' : `limit-${String(index)}`)
      if (parsed !== undefined) meters.push(parsed)
    })
  } else {
    const rec = asRecord(candidate)
    if (rec !== undefined) {
      const direct = parseClaudeRateLimitEntry(rec)
      if (direct !== undefined && ('rateLimitType' in rec || 'utilization' in rec || 'usedPercent' in rec || 'status' in rec)) {
        meters.push(direct)
      } else {
        for (const key of ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_opus', 'overage']) {
          if (key in rec) {
            const parsed = parseClaudeRateLimitEntry(rec[key], key)
            if (parsed !== undefined) meters.push(parsed)
          }
        }
      }
    }
  }
  if (meters.length === 0) return undefined
  return {
    pools: [{
      poolId: 'claude',
      label: 'Claude',
      meters,
    }],
    updatedAt,
    source: 'meta',
  }
}

const CLAUDE_SETUP: BackendSetup = {
  install: ['npm install -g @agentclientprotocol/claude-agent-acp'],
  login: ['claude auth login', 'claude-agent-acp --cli auth login --claudeai'],
  env: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
  verify: ['claude auth status', 'claude-agent-acp --cli auth status --json'],
  docs: 'https://github.com/agentclientprotocol/claude-agent-acp',
  note: 'On macOS the adapter may not reach the Keychain from a GUI process; set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY in backend env. ANTHROPIC_API_KEY uses API billing; CLAUDE_CODE_OAUTH_TOKEN is an OAuth token.',
}

export const claudeCodeDialect: BackendDialect = {
  id: 'claude-code',
  matches({ backendId, agentInfo }) {
    return backendId === 'claude-code'
      || backendId === 'claude'
      || agentInfo?.name === '@agentclientprotocol/claude-agent-acp'
      || (agentInfo?.name?.toLowerCase().includes('claude') ?? false)
  },
  quirks: {
    recycleAfterCancel: false,
    stderrNoisePatterns: [/UNDICI-EHPA|--trace-warnings/u],
  },
  classifyError(error) {
    if (/402|insufficient balance|credit balance/i.test(error.message)) {
      return {
        hint: 'Check your Anthropic API billing balance or switch to Claude OAuth (`claude auth login`).',
        retryable: false,
      }
    }
    if (/429|rate[ _-]?limit|usage limit/i.test(error.message)) {
      return {
        hint: 'Claude plan window or API rate limit reached. Wait for the window reset or switch models with /acp-model.',
        retryable: true,
      }
    }
    return undefined
  },
  extractQuotaFromUsageMeta(meta) {
    return extractClaudeUsageMeta(meta)
  },
}

export const claudeCodeDescriptor: BackendDescriptor = {
  id: 'claude-code',
  aliases: ['claude'],
  label: 'Claude Code',
  command: 'claude-agent-acp',
  args: [],
  v1Env: { CLAUDE_AGENT_ACP_PROTOCOL: 'v1' },
  icon: 'claude',
  authHint: defaultAuthHint(CLAUDE_SETUP) ?? 'Run `claude auth login` in a terminal first.',
  setup: CLAUDE_SETUP,
  resumeStrategy: 'resume-or-load-drop-replay',
  dialect: claudeCodeDialect,
}
