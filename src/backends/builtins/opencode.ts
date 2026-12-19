import { defaultAuthHint } from '../../backend-guidance'
import type { BackendSetup } from '../../backend-guidance'
import { extractTodoWriteSteps } from '../../shared/plan-model'
import type { AcpQuotaMeter, AcpQuotaPool, AcpQuotaSnapshot } from '../../shared/quota-model'
import { normalizeQuotaPercent, normalizeResetTimestamp } from '../../shared/quota-model'
import { opencodeCompanionRule } from '../../shared/question-model'
import type { BackendDescriptor, BackendDialect } from '../types'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Extract optional OpenCode `_meta` quota metrics when advertised by OpenCode extensions/Go/Zen. */
export function extractOpencodeUsageMeta(
  meta: Readonly<Record<string, unknown>>,
  updatedAt = Date.now(),
): AcpQuotaSnapshot | undefined {
  const candidate = asRecord(meta['opencode'] ?? meta['_opencode/usage'] ?? meta['_opencode/quota'] ?? meta['quota'])
  if (candidate === undefined) return undefined

  if (Array.isArray(candidate['pools'])) {
    const pools: AcpQuotaPool[] = []
    for (const rawPool of candidate['pools']) {
      const poolRec = asRecord(rawPool)
      const poolId = typeof poolRec?.['poolId'] === 'string' ? poolRec['poolId'].trim() : ''
      if (poolRec === undefined || poolId === '' || !Array.isArray(poolRec['meters'])) continue
      const meters: AcpQuotaMeter[] = []
      for (const rawMeter of poolRec['meters']) {
        const m = asRecord(rawMeter)
        const meterId = typeof m?.['meterId'] === 'string' ? m['meterId'].trim() : ''
        if (m === undefined || meterId === '') continue
        const rawPct = m['usedPercent'] ?? m['used_percent']
        const pct = typeof rawPct === 'number' && Number.isFinite(rawPct)
          ? normalizeQuotaPercent(rawPct, 1000)
          : undefined
        const used = typeof m['used'] === 'number' && Number.isFinite(m['used']) ? m['used'] : undefined
        const limit = typeof m['limit'] === 'number' && Number.isFinite(m['limit']) ? m['limit'] : undefined
        const remaining = typeof m['remaining'] === 'number' && Number.isFinite(m['remaining']) ? m['remaining'] : undefined
        const resetsAt = normalizeResetTimestamp(m['resetsAt'] ?? m['resets_at'])
        meters.push({
          meterId,
          ...(typeof m['label'] === 'string' && m['label'].trim() !== '' ? { label: m['label'].trim() } : {}),
          ...(pct === undefined ? {} : { usedPercent: pct }),
          ...(used === undefined ? {} : { used }),
          ...(limit === undefined ? {} : { limit }),
          ...(remaining === undefined ? {} : { remaining }),
          ...(typeof m['unit'] === 'string' && m['unit'].trim() !== '' ? { unit: m['unit'].trim() } : {}),
          ...(typeof m['window'] === 'string' && m['window'].trim() !== '' ? { window: m['window'].trim() } : {}),
          ...(resetsAt === undefined ? {} : { resetsAt }),
          ...(typeof m['status'] === 'string' && m['status'].trim() !== '' ? { status: m['status'].trim() } : {}),
        })
      }
      if (meters.length > 0) {
        pools.push({
          poolId,
          ...(typeof poolRec['label'] === 'string' && poolRec['label'].trim() !== '' ? { label: poolRec['label'].trim() } : {}),
          meters,
        })
      }
    }
    if (pools.length > 0) return { pools, updatedAt, source: 'meta' }
  }

  const meters: AcpQuotaMeter[] = []
  for (const [key, win] of [
    ['five_hour', 'PT5H'],
    ['fiveHour', 'PT5H'],
    ['weekly', 'P7D'],
    ['seven_day', 'P7D'],
    ['monthly', 'P30D'],
  ] as const) {
    const entry = asRecord(candidate[key])
    if (entry === undefined) continue
    const rawPct = entry['usedPercent'] ?? entry['used_percent']
    const usedPercent = typeof rawPct === 'number' && Number.isFinite(rawPct)
      ? normalizeQuotaPercent(rawPct, 1000)
      : undefined
    const resetsAt = normalizeResetTimestamp(entry['resetsAt'] ?? entry['resets_at'])
    if (usedPercent !== undefined || resetsAt !== undefined) {
      meters.push({
        meterId: key,
        window: win,
        ...(usedPercent === undefined ? {} : { usedPercent }),
        ...(resetsAt === undefined ? {} : { resetsAt }),
      })
    }
  }
  if (meters.length === 0) return undefined
  return {
    pools: [{ poolId: 'opencode', label: 'OpenCode', meters }],
    updatedAt,
    source: 'meta',
  }
}

const OPENCODE_SETUP: BackendSetup = {
  install: ['curl -fsSL https://opencode.ai/v2/install | bash', 'npm install -g @opencode/cli'],
  login: ['opencode auth login'],
  env: [],
  verify: ['opencode auth list', 'opencode --version', 'opencode acp --help'],
  docs: 'https://opencode.ai/docs/',
  note: 'Use OpenCode 2.x (`@opencode/cli`); the old npm package `opencode-ai` installs OpenCode 1.',
}

export const opencodeDialect: BackendDialect = {
  id: 'opencode',
  slashPrefix: 'opencode',
  matches({ backendId, agentInfo }) {
    return backendId === 'opencode'
      || (agentInfo?.name?.toLowerCase().includes('opencode') ?? false)
  },
  quirks: {
    recycleAfterCancel: false,
  },
  companionFieldRule: opencodeCompanionRule,
  extractPlanFromToolCall(input) {
    return extractTodoWriteSteps(input)
  },
  extractQuotaFromUsageMeta(meta) {
    return extractOpencodeUsageMeta(meta)
  },
}

export const opencodeDescriptor: BackendDescriptor = {
  id: 'opencode',
  label: 'OpenCode',
  command: 'opencode',
  args: ['acp'],
  icon: 'opencode',
  authHint: defaultAuthHint(OPENCODE_SETUP) ?? 'Run `opencode auth login` in a terminal first.',
  setup: OPENCODE_SETUP,
  resumeStrategy: 'resume-or-load-drop-replay',
  startupTimeoutMs: 30_000,
  probeCandidates: {
    darwin: [
      '~/.opencode/bin/opencode',
      '~/.local/bin/opencode',
      '/opt/homebrew/bin/opencode',
      '/usr/local/bin/opencode',
      '/Applications/OpenCode.app/Contents/Resources/opencode-cli',
    ],
    linux: ['~/.opencode/bin/opencode', '~/.local/bin/opencode', '/usr/local/bin/opencode'],
  },
  dialect: opencodeDialect,
}
