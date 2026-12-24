/**
 * Public vocabulary, constants, and structured error definitions for
 * `@deepseek-ai/dsh-avenlo-practice`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Session-scoped `pluginState` domain registered while a practice boundary is active. */
export const PRACTICE_STATE_DOMAIN = 'avenlo-practice'

/** Hard UTF-8 byte ceiling for one session's `avenlo-practice` `pluginState` envelope (4 KiB). */
export const PRACTICE_MAX_BYTES = 4096

/** Model-facing tool name managing the root session's optional practice boundary. */
export const PRACTICE_BOUNDARY_TOOL = 'avenlo_practice_boundary'

/** User-confirmation option approving a model request to clear an active practice boundary. */
export const CONFIRM_CLEAR_LABEL = '确认解除核心文件保护（恢复自由协作）'

/** User-confirmation option approving a model request to relax an active practice boundary. */
export const CONFIRM_RELAX_LABEL = '确认放宽当前保护边界'

/** User-confirmation option approving the paths a model proposes to reserve for the user. */
export const CONFIRM_PROTECT_LABEL = '确认这些路径由我亲手完成'

/** User-confirmation option keeping the existing practice boundary unchanged. */
export const KEEP_BOUNDARY_LABEL = '保持当前实践保护边界'

/** Model guidance included in projected `pluginState` while `protected-core` is active. */
export const PRACTICE_GUIDANCE_NOTE
  = '受保护路径由用户亲手完成；可先搭含 TODO(human)/AVENLO:HUMAN-START 空槽脚手架（<=3逻辑行且无控制流）或改 AVENLO:AI-START..END。'
    + '禁止改已有 HUMAN 槽或未标槽保护文件，禁止削弱测试；可用白名单单条测试或 protect allowGlobs 申请放行。'
    + '教程策略：先确认目标与思路，卡点优先给最小失败样例或单步提示，让用户亲手尝试；明确委托时再接手并讲清关键逻辑。'

/** Session practice collaboration mode; defaults to `'free'` with zero restrictions. */
export type PracticeMode = 'free' | 'protected-core'

/** Supported operations on the `avenlo_practice_boundary` tool. */
export type PracticeBoundaryAction = 'status' | 'protect' | 'clear'

/** Active or free practice boundary state owned by one root Session. */
export interface PracticeBoundaryState {
  /** Owning root Session identifier. */
  readonly sessionId: SessionId
  /** Current collaboration mode (`'free'` by default). */
  readonly mode: PracticeMode
  /** Normalized workspace-relative globs protected for user authoring; empty in `'free'` mode. */
  readonly protectedGlobs: readonly string[]
  /** Normalized workspace-relative globs explicitly allowed (higher priority than `protectedGlobs`). */
  readonly allowGlobs: readonly string[]
  /** ISO-8601 UTC timestamp when `'protected-core'` was last updated. */
  readonly updatedAt?: string
  /** Optional short collaboration note describing the agreed division of work. */
  readonly note?: string
}

/** Compact live 4-tier diagnostic scaffolding state projected into `avenlo-practice` `pluginState`. */
export interface PracticeScaffoldingProjection {
  /** Active scaffolding tier (`1..4`). */
  readonly tier: 1 | 2 | 3 | 4
  /** Semantic stage label matching `tier`. */
  readonly tierKind: 'conceptual_question' | 'targeted_clue' | 'structural_outline' | 'worked_micro_example'
  /** Most recently diagnosed learner blocker class. */
  readonly blocker: 'misconception' | 'recall_gap' | 'syntax_friction' | 'overwhelmed'
  /** Current streak of consecutive failed verification runs. */
  readonly consecutiveFailures: number
  /** Concise diagnostic check question bounded for `pluginState`. */
  readonly diagnosticPrompt: string
}

/** Bounded JSON payload written to `avenlo-practice` `pluginState` while `mode === 'protected-core'`. */
export interface PracticePluginStateSnapshot {
  /** Active mode discriminator. */
  readonly mode: 'protected-core'
  /** Protected workspace-relative glob patterns. */
  readonly protectedGlobs: readonly string[]
  /** Allowed workspace-relative glob patterns evaluated before `protectedGlobs`. */
  readonly allowGlobs: readonly string[]
  /** Number of allowed globs omitted when shrinking snapshot to fit byte ceiling. */
  readonly truncatedAllowCount?: number
  /** Number of protected globs omitted when shrinking snapshot to fit byte ceiling. */
  readonly truncatedProtectedCount?: number
  /** Active temporary turn-scoped lease indicator (exact expiry is enforced host-side). */
  readonly turnLease?: { readonly active: true }
  /** Optional short summary of the agreed division of work. */
  readonly note?: string
  /** Live 4-tier diagnostic scaffolding state updated from practice verification outcomes. */
  readonly scaffolding?: PracticeScaffoldingProjection
  /** Concise behavioral reminder for the logical model. */
  readonly guidance: string
}

/** Active or fail-closed note recorded when persisted practice boundary state is corrupt. */
export const PRACTICE_CORRUPT_NOTE
  = '实践边界持久化文件损坏，已备份原始文件并按 fail-closed 全面保护当前工作区；需用户确认解除或重设边界后才恢复修改。'

/** Owner-facing root Session status with optional allow-list, truncation indicator, and turn lease. */
export interface PracticeUiStatus {
  active: boolean
  protectedGlobs: string[]
  allowGlobs?: string[]
  truncatedProtectedCount?: number
  turnLease?: { active: boolean; expiresAt: number }
  updatedAt: string | null
}

/** Inspection summary returned by `inspectSlots` for one workspace file. */
export interface SlotInspectionSummary {
  readonly filePath: string
  readonly hasMarkers: boolean
  readonly humanSlotIds: readonly string[]
  readonly aiSlotIds: readonly string[]
  readonly malformed: readonly string[]
}

/** Per-file human/AI slot completion summary collected during practice test verification. */
export interface PracticeVerifiedSlotSummary {
  /** Workspace-relative POSIX path of the inspected protected file. */
  readonly filePath: string
  /** Whether any `AVENLO:HUMAN-*`, `AVENLO:AI-*`, or `TODO(human)` markers were present. */
  readonly hasMarkers: boolean
  /** Remaining uncompleted human slot identifiers in this file. */
  readonly remainingHumanSlotIds: readonly string[]
  /** AI-owned slot identifiers present in this file. */
  readonly aiSlotIds: readonly string[]
  /** Malformed slot marker diagnostics, if any. */
  readonly malformed: readonly string[]
}

/** Diagnostic counters recorded by a {@link snapshotProtectedFiles} pass. */
export interface PracticeSnapshotDiagnostics {
  /** Number of workspace directories visited during breadth-first traversal. */
  readonly dirsVisited: number
  /** Number of filesystem `lstat` calls executed. */
  readonly lstatCount: number
  /** Number of protected files read/streamed for SHA-256 hashing. */
  readonly hashedFiles: number
  /** Number of unchanged files short-circuited via `(mtimeMs, ctimeMs, size)` cache hits. */
  readonly mtimeCacheHits: number
}

/** Machine-readable failure reason attached to `avenlo/practice-verified` when `passed` is `false`. */
export type PracticeVerificationFailureReason =
  | 'test-failed'
  | 'test-threw'
  | 'background-promoted'
  | 'tampered'
  | 'snapshot-overflow'

/**
 * Structured event payload emitted on `avenlo/practice-verified` whenever a whitelisted
 * test command completes or fails under `'protected-core'` practice protection.
 */
export interface PracticeVerifiedEvent {
  /** Owning root Session identifier. */
  readonly sessionId: SessionId
  /** Workspace root path where the test verification ran. */
  readonly workspaceRoot: string
  /** Whitelisted test command executed. */
  readonly command: string
  /** `true` only when the test succeeded without error, background promotion, or protected-file tampering. */
  readonly passed: boolean
  /** Active protected glob rules at verification time. */
  readonly protectedGlobs: readonly string[]
  /** Workspace-relative paths of all snapshotted protected files covered by this verification. */
  readonly protectedPaths: readonly string[]
  /** Protected file paths that were tampered with and rolled back (empty when untampered). */
  readonly tamperedPaths: readonly string[]
  /** Bounded per-file slot completion inspection across protected files. */
  readonly slots: readonly PracticeVerifiedSlotSummary[]
  /** Total count of remaining uncompleted human slots across inspected protected files. */
  readonly remainingHumanSlotCount: number
  /** Count of non-binary protected files that could not be inspected for human slots, when non-zero. */
  readonly unscannedProtectedFiles?: number
  /** `true` only when every protected non-binary file was inspected with zero remaining human slots and zero malformed markers. */
  readonly allHumanSlotsCompleted: boolean
  /** ISO-8601 UTC timestamp when verification settled. */
  readonly verifiedAt: string
  /** Failure category when `passed` is `false`. */
  readonly failureReason?: PracticeVerificationFailureReason
  /** Post-execution snapshot I/O diagnostic counters captured during verification. */
  readonly snapshotDiagnostics?: PracticeSnapshotDiagnostics
}

/** Structured diagnostic marker embedded into blocked tool guard messages for UI parsing. */
export interface PracticeBlockedDetail {
  readonly marker: 'avenlo-practice-blocked'
  readonly tool: string
  readonly path: string
  readonly reason:
    | 'protected-file'
    | 'human-slot-modified'
    | 'unmarked-protected-file'
    | 'scaffold-violation'
    | 'test-weakening'
    | 'raw-process-blocked'
    | 'workspace-unknown'
  readonly matchedGlob?: string
  readonly canRequestOneTimeAllow: boolean
  readonly slotIds?: readonly string[]
}

/** Configurable byte ceiling and optional persistence overrides for `@deepseek-ai/dsh-avenlo-practice`. */
export interface PracticeLimits {
  /** Maximum UTF-8 bytes per session `pluginState` envelope (512 to 4096, default 4096). */
  readonly maxStateBytes?: number
  /** Optional `$DSH_HOME` root override used to store per-session boundary JSON files. */
  readonly dshHome?: string
  /** Optional guard prompt locale (`'zh'` default or `'en'`). */
  readonly locale?: 'zh' | 'en'
}

/** Stable error codes produced by `@deepseek-ai/dsh-avenlo-practice`. */
export type PracticeErrorCode =
  | 'CALLER_NOT_LIVE'
  | 'SUBAGENT_DENIED'
  | 'INVALID_BOUNDARY'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_DENIED'

/** Structured error raised when a practice boundary operation is invalid or denied. */
export class PracticeError extends Error {
  override readonly name = 'PracticeError'

  /**
   * Construct a structured practice boundary error.
   * @param code - Machine-readable classification code.
   * @param message - Human- and model-readable failure explanation.
   * @param options - Optional error cause metadata.
   */
  constructor(
    readonly code: PracticeErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}
