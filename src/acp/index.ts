/**
 * Public surface of the ACP client core: the `AcpClient` contract, normalized
 * events, error taxonomy, the zero-SDK stdio implementation, and the spawner
 * seams (DSH host subprocess adapter / test-only Node child_process spawner).
 */
export { StdioAcpClient, createAcpClient, ACP_CLIENT_INFO, ACP_TIMEOUT_DEFAULTS } from './client'
export type { CreateAcpClientOptions } from './client'
export { AcpBackgroundTracker, decodeTerminalBase64, terminalKey, toolCallKey, subagentKey } from './background-tracker'
export type { AcpBackgroundTrackerOptions } from './background-tracker'
export { AcpError, isAcpError, isAbortError, createAbortError, redactSecrets, formatStderrTail, mapJsonRpcError, ACP_ERROR_CODES } from './errors'
export type { AcpErrorCode, AcpErrorOptions } from './errors'
export { JsonRpcPeer, JsonRpcRemoteError, MethodNotSupportedError } from './jsonrpc'
export { NdjsonFramer, encodeNdjson, DEFAULT_MAX_LINE_BYTES, DEFAULT_STARTUP_NOISE } from './ndjson'
export { AcpEventQueue, DEFAULT_MAX_BYTES, DEFAULT_MAX_ITEMS, DEFAULT_LOW_WATERMARK } from './event-queue'
export { ToolCallTracker, boundedRawInput, renderToolContent, safeStringify, truncateUtf8, RAW_INPUT_LIMIT, OUTPUT_TEXT_LIMIT, STRUCTURED_DIFF_LIMIT, MAX_DIFF_FILES } from './tool-tracker'
export { PermissionGate, decideForApproval } from './permission-gate'
export { AcpNormalizer, extractContentText } from './normalizer'
export { AcpTransport } from './transport'
export type { AcpTransportOptions, AcpTransportSpec, AcpTransportTimeouts, AcpProcessStartInfo } from './transport'
export { createDshProcessSpawner } from './dsh-spawner'
export type { DshSubprocessLike } from './dsh-spawner'
export {
  BUILTIN_BACKENDS,
  ICON_KEYS,
  normalizeIconKey,
  resolveBackendSpec,
  sanitizeBackendEnv,
} from './presets'
export type { BuiltinBackendTemplate, IconKey } from './presets'
export {
  authStatusResponseSchema,
  contentBlockSchema,
  initializeResultSchema,
  newSessionResultSchema,
  parseEnvelope,
  parseWith,
  promptResultSchema,
  promptResultV2Schema,
  quotaMeterSchema,
  quotaPoolSchema,
  quotaStatusResponseSchema,
  requestPermissionParamsSchema,
  resumeSessionResultSchema,
  sessionListResultSchema,
  sessionUpdateEnvelopeSchema,
  stateUpdateSchema,
  terminalOutputChunkSchema,
  terminalUpdateSchema,
  toolCallContentChunkSchema,
  toolCallSchema,
  usageCostSchema,
} from './wire-schema'
export type {
  JsonRpcErrorObject,
  JsonRpcId,
  ParsedEnvelope,
  RequestPermissionParams,
  SessionUpdate,
  SessionUpdateEnvelope,
  StateUpdatePayload,
  TerminalOutputChunkPayload,
  TerminalUpdatePayload,
  ToolCallContentChunkPayload,
} from './wire-schema'
export type {
  AcpAuthAccount,
  AcpAuthMethod,
  AcpAuthState,
  AcpAuthStatus,
  AcpAvailableCommand,
  AcpBackgroundEvent,
  AcpBackgroundItemKind,
  AcpClient,
  AcpEvent,
  AcpInitializeResult,
  AcpLogger,
  AcpPermissionDecision,
  AcpPermissionOption,
  AcpProcessHandle,
  AcpProcessSpawner,
  AcpProtocolVersion,
  AcpQuotaMeter,
  AcpQuotaMeterStatus,
  AcpQuotaPool,
  AcpQuotaSnapshot,
  AcpQuotaSource,
  AcpSessionCost,
  AcpSessionInfo,
  AcpSessionInfoUpdate,
  AcpSessionListItem,
  AcpSpawnSpec,
  AcpToolDetails,
  AcpToolUpdateStatus,
  BackendSpec,
  DshApprovalOutcome,
  ResumeMode,
  ResumeStrategy,
} from './types'
