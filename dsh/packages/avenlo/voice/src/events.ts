import type { LiveConnectionCode, LiveFailureKind } from './kinds.js'
import type { LivePhase, LiveUsageMetric, LiveUsageSource } from './protocol.js'
import type { LiveTaskReceipt } from './receipts.js'
import type { LiveTranscript } from './transcript.js'

export type LiveUiEvent =
  | { type: 'ready' }
  | { type: 'phase'; phase: LivePhase }
  | { type: 'silent'; silent: boolean }
  | { type: 'transcript'; transcript: LiveTranscript | undefined }
  | { type: 'reply-text-only' }
  | { type: 'task-receipt'; receipt: LiveTaskReceipt }
  | { type: 'usage'; source: LiveUsageSource; metrics: readonly LiveUsageMetric[] }
  | { type: 'error'; message: string; kind?: LiveFailureKind; code?: LiveConnectionCode }
  | { type: 'closed' }
