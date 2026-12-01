import type { BackendDescriptor, BackendDialect } from '../types'
import { antigravityDescriptor, antigravityDialect } from './antigravity'
import { claudeCodeDescriptor, claudeCodeDialect } from './claude-code'
import { codexDescriptor, codexDialect } from './codex'
import { opencodeDescriptor, opencodeDialect } from './opencode'

export const BUILTIN_DESCRIPTORS: readonly BackendDescriptor[] = Object.freeze([
  codexDescriptor,
  claudeCodeDescriptor,
  antigravityDescriptor,
  opencodeDescriptor,
])

export const BUILTIN_DESCRIPTOR_MAP: Readonly<Record<string, BackendDescriptor>> = Object.freeze({
  codex: codexDescriptor,
  'claude-code': claudeCodeDescriptor,
  antigravity: antigravityDescriptor,
  opencode: opencodeDescriptor,
})

export const BUILTIN_DIALECTS: readonly BackendDialect[] = Object.freeze([
  codexDialect,
  claudeCodeDialect,
  antigravityDialect,
  opencodeDialect,
])

export {
  antigravityDescriptor,
  antigravityDialect,
  claudeCodeDescriptor,
  claudeCodeDialect,
  codexDescriptor,
  codexDialect,
  opencodeDescriptor,
  opencodeDialect,
}
