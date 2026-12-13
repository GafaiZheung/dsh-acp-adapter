export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
  build: string[]
}

export interface BundleStats {
  hostBytes: number
  clientBytes: number
}

export interface MarketIndexVersion {
  version: string
  publishTimestamp: number
  source: { type: 'npm'; registry?: string } | { type: 'git'; url: string; commit: string; path?: string }
  engines: { dsh?: string }
}

export interface MarketIndexPlugin {
  name: string
  title?: string | Record<string, string>
  description?: string | Record<string, string>
  icon: string
  author?: string
  homepage?: string
  repository?: { url: string; directory?: string }
  metadata: {
    category?: string
    keywords: string[]
    labels: string[]
    sortKeys: Record<string, number>
  }
  versions: MarketIndexVersion[]
}

export interface MarketIndexDocument {
  format: 1
  title: string | Record<string, string>
  description?: string | Record<string, string>
  metadata: {
    categories: Record<string, { title: string | Record<string, string> }>
    labels: Record<string, { title: string | Record<string, string> }>
    sortKeys: Record<string, { title: string | Record<string, string>; order: 'asc' | 'desc' }>
  }
  plugins: MarketIndexPlugin[]
}

export function verifyBundle(options?: { buildIfMissing?: boolean; repoDir?: string }): BundleStats
export function parseSemver(version: string): ParsedSemver | null
export function compareSemverDesc(left: string, right: string): number
export function validateMarketIndex(doc: unknown): MarketIndexDocument
export function buildMarketIndex(options?: {
  repoDir?: string
  mergeFiles?: string[]
  publishTimestamp?: number
}): MarketIndexDocument
export function runReleaseCheck(
  args?: string[],
  options?: { repoDir?: string },
): BundleStats & { name: string; version: string }
