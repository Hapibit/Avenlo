/**
 * 4-tier diagnostic scaffolding ladder (Harvard RCT / LearnLM style) and read-only
 * FSRS-6 transfer-check event construction for `@deepseek-ai/dsh-avenlo-practice`.
 *
 * Pure functions only — never mutates memory/graph internals and never relaxes any
 * anti-ghostwriting slot lock enforced by `./slots.ts`.
 *
 * @module @deepseek-ai/dsh-avenlo-practice/pedagogy
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PracticeVerificationFailureReason, PracticeVerifiedEvent } from './types.ts'

/** 4-tier progressive scaffolding ladder: 1 conceptual question -> 4 worked micro-example. */
export type PedagogyHintTier = 1 | 2 | 3 | 4

/** Semantic label corresponding to each {@link PedagogyHintTier}. */
export type PedagogyHintTierKind =
  | 'conceptual_question'
  | 'targeted_clue'
  | 'structural_outline'
  | 'worked_micro_example'

/** Mapping from numeric scaffolding tier to its semantic stage identifier. */
export const PEDAGOGY_HINT_TIER_KINDS: Readonly<Record<PedagogyHintTier, PedagogyHintTierKind>> = {
  1: 'conceptual_question',
  2: 'targeted_clue',
  3: 'structural_outline',
  4: 'worked_micro_example',
} as const

/** Diagnosed learner blocker category driving scaffolding tone and tier adjustment. */
export type LearnerBlockerKind =
  | 'misconception'
  | 'recall_gap'
  | 'syntax_friction'
  | 'overwhelmed'

/** FSRS-6 discrete review rating value (`1=again`, `2=hard`, `3=good`, `4=easy`). */
export type PedagogyFsrsRating = 1 | 2 | 3 | 4

/** Human-readable FSRS-6 review rating label aligned with {@link PedagogyFsrsRating}. */
export type PedagogyFsrsRatingLabel = 'again' | 'hard' | 'good' | 'easy'

/** Consecutive failure count threshold that recommends scheduling a spaced transfer check. */
export const PEDAGOGY_CONSECUTIVE_FAILURE_THRESHOLD = 2

/** Non-negotiable anti-ghostwriting invariant repeated in every generated scaffolding directive. */
export const PEDAGOGY_ANTI_GHOSTWRITING_RULE
  = '严禁替写受保护槽位（TODO(human) / AVENLO:HUMAN-START..END）或受保护核心文件实现代码；'
    + '必须先诊断学习者卡点，再按当前脚手架阶梯给出最小引导，绝不放宽任何防代写硬锁或削弱测试。'

/** Structured signals supplied to {@link diagnoseLearnerBlocker}. */
export interface DiagnoseLearnerBlockerInput {
  /** Number of recent learner attempts on the current problem or slot. */
  readonly recentAttempts?: number
  /** Count of consecutive failed test/verification attempts. */
  readonly consecutiveFailures?: number
  /** Error messages, test failure lines, or compiler diagnostics from recent runs. */
  readonly errorSignals?: readonly string[]
  /** Learner-expressed confusion statements or conceptual questions. */
  readonly confusionSignals?: readonly string[]
  /** Number of scaffolding hints already issued for this task. */
  readonly usedHintCount?: number
  /** Number of uncompleted human slots still open in protected files. */
  readonly remainingHumanSlotCount?: number
  /** Optional raw learner utterance supplementing `confusionSignals`. */
  readonly userMessage?: string
}

/** Deterministic diagnostic classification returned by {@link diagnoseLearnerBlocker}. */
export interface LearnerBlockerDiagnosis {
  /** Primary diagnosed blocker class. */
  readonly blocker: LearnerBlockerKind
  /** Diagnostic confidence derived from signal density. */
  readonly confidence: 'low' | 'medium' | 'high'
  /** Minimum scaffolding tier recommended for this blocker without skipping diagnostic framing. */
  readonly recommendedMinTier: PedagogyHintTier
  /** Bounded list of matched objective signals backing the diagnosis. */
  readonly evidence: readonly string[]
  /** Concise diagnostic check question the model should ask or verify before escalating hints. */
  readonly diagnosticPrompt: string
}

/** Immutable scaffolding progression state tracked across learner turns. */
export interface PedagogyScaffoldState {
  /** Current active hint tier (`1..4`). */
  readonly currentTier: PedagogyHintTier
  /** Number of attempts or requests already handled at `currentTier`. */
  readonly attemptsAtTier: number
  /** Cumulative learner attempts tracked in this scaffolding loop. */
  readonly totalAttempts: number
  /** Current streak of consecutive failures or stuck turns. */
  readonly consecutiveFailures: number
  /** Current streak of consecutive successes or self-explained steps. */
  readonly consecutiveSuccesses: number
  /** Total number of scaffolding hints delivered so far. */
  readonly hintsIssued: number
  /** Most recently diagnosed blocker class, if any. */
  readonly lastBlocker?: LearnerBlockerKind
}

/** Input supplied to {@link resolveNextHintStep} combining learner signals and turn outcome. */
export interface ResolveNextHintInput extends DiagnoseLearnerBlockerInput {
  /** Explicit turn outcome guiding tier escalation or fading. */
  readonly outcome?: 'failed' | 'passed' | 'stuck' | 'requested_hint' | 'explained_correctly'
  /** Optional workspace-relative protected file paths currently reserved for the learner. */
  readonly protectedPaths?: readonly string[]
  /** Optional pending `HUMAN` / `TODO(human)` slot identifiers. */
  readonly remainingSlotIds?: readonly string[]
  /** Optional directive language (`'zh'` default or `'en'`). */
  readonly locale?: 'zh' | 'en'
}

/** Structured scaffolding step returned by {@link resolveNextHintStep}. */
export interface PedagogyHintStepResolution {
  /** Resolved scaffolding tier (`1..4`). */
  readonly tier: PedagogyHintTier
  /** Semantic stage identifier matching {@link tier}. */
  readonly tierKind: PedagogyHintTierKind
  /** Direction of tier movement relative to previous state. */
  readonly transition: 'escalated' | 'deescalated' | 'maintained'
  /** Blocker diagnosis backing this step. */
  readonly diagnosis: LearnerBlockerDiagnosis
  /** Updated immutable state to pass into the next turn. */
  readonly nextState: PedagogyScaffoldState
  /** Explicit marker confirming `slots.ts` anti-ghostwriting hard locks remain strictly intact. */
  readonly antiGhostwritingLocked: true
  /** Structured model guidance enforcing diagnosis-first, anti-ghostwriting scaffolding. */
  readonly modelGuidance: string
  /** Permitted scaffolding moves at this tier. */
  readonly allowedActions: readonly string[]
  /** Strictly prohibited moves (never write protected slot solutions or weaken tests). */
  readonly forbiddenActions: readonly string[]
}

/** Optional pedagogical context enriching {@link buildTransferCheckEvent}. */
export interface PedagogyTransferCheckContext {
  /**
   * Explicit count of scaffolding hints consumed before verification settled.
   * Passing `0` alongside zero prior failures signals a zero-hint independent pass (`'easy'` / `4`).
   * Leaving this `undefined` treats a first clean pass conservatively as `'good'` / `3`.
   */
  readonly hintsUsed?: number
  /** Number of prior failed verification runs in the current session before this run. */
  readonly priorFailures?: number
  /** Current streak of consecutive failed verification runs (including this run when failed). */
  readonly consecutiveFailures?: number
}

/** Bounded per-file slot summary included in {@link PedagogyTransferCheckEvent}. */
export interface PedagogyTransferCheckSlotSummary {
  /** Workspace-relative POSIX file path. */
  readonly filePath: string
  /** Uncompleted human slot identifiers remaining in this file. */
  readonly remainingHumanSlotIds: readonly string[]
  /** AI-owned slot identifiers present in this file. */
  readonly aiSlotIds: readonly string[]
}

/**
 * Read-only Cordis event payload broadcast on `'avenlo/pedagogy-transfer-check'`
 * when `avenlo/practice-verified` settles under `'protected-core'`.
 * Downstream consumers (such as optional FSRS-6 review schedulers) may subscribe without
 * `practice` ever writing into `memory` or `graph` stores directly.
 */
export interface PedagogyTransferCheckEvent {
  /** Owning root Session identifier. */
  readonly sessionId: SessionId
  /** Workspace root path where verification settled. */
  readonly workspaceRoot: string
  /** Whitelisted verification command executed. */
  readonly command: string
  /** ISO-8601 UTC timestamp matching the source `avenlo/practice-verified` event. */
  readonly verifiedAt: string
  /** Whether the underlying practice verification passed cleanly. */
  readonly passed: boolean
  /** Classified settlement outcome. */
  readonly outcome: 'clean_pass' | 'assisted_pass' | 'partial_pass' | 'failed' | 'tampered'
  /** Suggested numeric FSRS-6 rating (`1=again`, `2=hard`, `3=good`, `4=easy`). */
  readonly suggestedFsrsRating: PedagogyFsrsRating
  /** Suggested textual FSRS-6 rating label matching {@link suggestedFsrsRating}. */
  readonly suggestedFsrsLabel: PedagogyFsrsRatingLabel
  /** Recorded count of scaffolding hints consumed (`0` when unknown or zero). */
  readonly hintsUsed: number
  /** Consecutive failure count observed at settlement time (`0` on pass). */
  readonly consecutiveFailures: number
  /** Protected workspace-relative paths covered by this verification. */
  readonly protectedPaths: readonly string[]
  /** Remaining uncompleted human slots across inspected protected files. */
  readonly remainingHumanSlotCount: number
  /** `true` when all human slots are completed with zero malformed markers. */
  readonly allHumanSlotsCompleted: boolean
  /** Concise sanitized topic summary naming protected files/slots and settlement status. */
  readonly topicSummary: string
  /** Per-file slot completion summaries. */
  readonly slotSummaries: readonly PedagogyTransferCheckSlotSummary[]
  /** Optional failure reason forwarded when `passed` is `false`. */
  readonly failureReason?: PracticeVerificationFailureReason
  /** `true` when a spaced transfer check or targeted remediation review is recommended. */
  readonly shouldScheduleTransferCheck: boolean
}

const OVERWHELMED_SIGNAL_RE = new RegExp(
  '无从下手|完全不会|大脑空白|太难了|彻底晕|看不懂了|放弃|崩了|一点思路都没|卡死了'
    + '|\\b(?:overwhelmed|completely\\s+lost|no\\s+idea\\s+where\\s+to\\s+start|give\\s+up|too\\s+complex|totally\\s+stuck)\\b',
  'iu',
)

const SYNTAX_FRICTION_RE = new RegExp(
  '语法错误|类型不匹配|缺少分号|括号不匹配|缩进错误|编译失败|未定义标识符|导入报错|拼写错'
    + '|\\b(?:SyntaxError|TypeError|ReferenceError|ParseError|IndentationError|TS\\d{4}|unexpected\\s+token|cannot\\s+find\\s+name|is\\s+not\\s+assignable\\s+to|missing\\s+semicolon|unterminated)\\b',
  'iu',
)

const MISCONCEPTION_SIGNAL_RE = new RegExp(
  '误以为|不是应该|为什么.*不对|逻辑错|边界条件|死循环|off-by-one|结果反了|理解错|搞混了|混淆'
    + '|\\b(?:AssertionError|AssertionFailed|expected\\s+.+\\s+to\\s+(?:equal|be)|wrong\\s+assumption|misconception|misunderstand|off[-\\s]by[-\\s]one|invariant|infinite\\s+loop)\\b',
  'iu',
)

const RECALL_GAP_RE = new RegExp(
  '忘了|记不清|不记得|叫什么|哪个方法|怎么写来着|api\\s*是什么|公式忘了|参数顺序'
    + '|\\b(?:forgot|forget|can\'t\\s+remember|don\'t\\s+remember|recall|which\\s+(?:api|method|function)|signature\\s+of)\\b',
  'iu',
)

function clampNonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return Math.trunc(value)
}

function clampTier(raw: number): PedagogyHintTier {
  if (raw <= 1) return 1
  if (raw === 2) return 2
  if (raw === 3) return 3
  return 4
}

function sanitizeSignalText(raw: string, maxChars = 120): string {
  const cleaned = raw.replace(/[\r\n\t]+/gu, ' ').replace(/\p{Cc}/gu, '').trim()
  const codepoints = Array.from(cleaned)
  if (codepoints.length <= maxChars) return cleaned
  return codepoints.slice(0, maxChars).join('')
}

function collectNormalizedSignals(items: readonly string[] | undefined): string[] {
  if (items === undefined || items.length === 0) return []
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    const cleaned = sanitizeSignalText(item)
    if (cleaned.length > 0) out.push(cleaned)
    if (out.length >= 16) break
  }
  return out
}

/**
 * Create the initial Tier-1 (`conceptual_question`) scaffolding state for a fresh practice session.
 * @returns Immutable initial {@link PedagogyScaffoldState}.
 */
export function createInitialPedagogyState(): PedagogyScaffoldState {
  return {
    currentTier: 1,
    attemptsAtTier: 0,
    totalAttempts: 0,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    hintsIssued: 0,
  }
}

/**
 * Deterministically diagnose the learner's primary blocker (`misconception`, `recall_gap`,
 * `syntax_friction`, or `overwhelmed`) from recent attempts, test/compiler errors, and confusion signals.
 * @param input - Structured attempt counts, error diagnostics, and learner confusion signals.
 * @returns Classified {@link LearnerBlockerDiagnosis} with objective evidence and a diagnostic prompt.
 */
export function diagnoseLearnerBlocker(input: DiagnoseLearnerBlockerInput): LearnerBlockerDiagnosis {
  const recentAttempts = clampNonNegativeInt(input.recentAttempts)
  const consecutiveFailures = clampNonNegativeInt(input.consecutiveFailures)
  const usedHintCount = clampNonNegativeInt(input.usedHintCount)
  const remainingSlots = clampNonNegativeInt(input.remainingHumanSlotCount)
  const errorSignals = collectNormalizedSignals(input.errorSignals)
  const confusionSignals = collectNormalizedSignals(
    input.userMessage === undefined ? input.confusionSignals : [...(input.confusionSignals ?? []), input.userMessage],
  )
  const combinedErrors = errorSignals.join(' | ')
  const combinedConfusion = confusionSignals.join(' | ')
  const combinedAll = [combinedErrors, combinedConfusion].filter(Boolean).join(' | ')

  const overwhelmedTextMatch = OVERWHELMED_SIGNAL_RE.test(combinedConfusion)
  const overwhelmedByLoad = consecutiveFailures >= 3
    || (recentAttempts >= 4 && usedHintCount >= 2 && consecutiveFailures >= 1)
    || (remainingSlots >= 4 && consecutiveFailures >= 2)

  if (overwhelmedTextMatch || overwhelmedByLoad) {
    const evidence: string[] = []
    if (overwhelmedTextMatch) evidence.push('confusion:overwhelmed-signal')
    if (consecutiveFailures >= 3) evidence.push(`consecutiveFailures:${String(consecutiveFailures)}`)
    if (recentAttempts >= 4) evidence.push(`recentAttempts:${String(recentAttempts)}`)
    if (remainingSlots >= 4) evidence.push(`remainingHumanSlots:${String(remainingSlots)}`)
    const recommendedMinTier: PedagogyHintTier = consecutiveFailures >= 4 ? 4 : 3
    return {
      blocker: 'overwhelmed',
      confidence: overwhelmedTextMatch && overwhelmedByLoad ? 'high' : 'medium',
      recommendedMinTier,
      evidence,
      diagnosticPrompt: '我们先拆小一步：目前卡在“不知道第一步怎么拆解”，还是卡在某一个具体输入/输出分支？',
    }
  }

  const syntaxMatch = SYNTAX_FRICTION_RE.test(combinedErrors) || SYNTAX_FRICTION_RE.test(combinedConfusion)
  const misconceptionMatch = MISCONCEPTION_SIGNAL_RE.test(combinedAll)
  const recallMatch = RECALL_GAP_RE.test(combinedConfusion)

  if (syntaxMatch && !misconceptionMatch) {
    const evidence: string[] = ['signal:syntax-or-type-friction']
    if (errorSignals[0] !== undefined) evidence.push(`error:${errorSignals[0].slice(0, 64)}`)
    return {
      blocker: 'syntax_friction',
      confidence: errorSignals.length > 0 ? 'high' : 'medium',
      recommendedMinTier: 2,
      evidence,
      diagnosticPrompt: '你的核心思路方向可能没问题，当前更像是语法或类型签名的局部摩擦：报错定位到的那一行，你原本想表达什么？',
    }
  }

  if (misconceptionMatch || (consecutiveFailures >= 1 && !recallMatch)) {
    const evidence: string[] = []
    if (misconceptionMatch) evidence.push('signal:conceptual-or-assertion-mismatch')
    if (consecutiveFailures >= 1) evidence.push(`consecutiveFailures:${String(consecutiveFailures)}`)
    if (errorSignals[0] !== undefined) evidence.push(`error:${errorSignals[0].slice(0, 64)}`)
    return {
      blocker: 'misconception',
      confidence: misconceptionMatch && errorSignals.length > 0 ? 'high' : 'medium',
      recommendedMinTier: consecutiveFailures >= 2 ? 2 : 1,
      evidence,
      diagnosticPrompt: '在修改代码前先核对一下预期：对于这个失败用例，你预期每一步的状态或返回值应该怎么变化？',
    }
  }

  const evidence: string[] = []
  if (recallMatch) evidence.push('signal:recall-gap')
  if (recentAttempts > 0) evidence.push(`recentAttempts:${String(recentAttempts)}`)
  return {
    blocker: 'recall_gap',
    confidence: recallMatch ? 'high' : 'low',
    recommendedMinTier: recallMatch ? 2 : 1,
    evidence: evidence.length > 0 ? evidence : ['signal:initial-exploration'],
    diagnosticPrompt: '你现在对整体步骤有想法，只是记不清某个 API/公式细节，还是想先一起梳理一下核心概念？',
  }
}

function buildTierActionSpec(
  tier: PedagogyHintTier,
  locale: 'zh' | 'en',
): { readonly allowed: readonly string[]; readonly forbidden: readonly string[] } {
  if (locale === 'en') {
    const forbidden = [
      'Never write or paste working implementation code for protected files or TODO(human)/AVENLO:HUMAN slots.',
      'Never bypass or relax slots.ts protection locks or weaken test assertions.',
      'Never skip diagnosing the learner blocker before escalating hints.',
    ] as const
    switch (tier) {
      case 1:
        return {
          allowed: [
            'Ask one focused conceptual question that surfaces the learner mental model.',
            'Reference the failing input/expected behavior without naming the exact code fix.',
          ],
          forbidden,
        }
      case 2:
        return {
          allowed: [
            'Give one targeted clue pointing to the relevant invariant, edge case, or API/type contract.',
            'Invite the learner to test the hypothesis inside their own protected slot.',
          ],
          forbidden,
        }
      case 3:
        return {
          allowed: [
            'Provide a concise step-by-step structural outline (numbered prose / pseudocode skeleton without target implementation details).',
            'Break the slot into 2-3 small verifiable checkpoints for the learner to author.',
          ],
          forbidden,
        }
      case 4:
        return {
          allowed: [
            'Show one tiny isomorphic worked micro-example on a different domain/data shape to illustrate the pattern.',
            'Ask the learner to adapt the pattern back into their protected human slot.',
          ],
          forbidden,
        }
    }
  }

  const forbidden = [
    '严禁替写受保护文件或 TODO(human) / AVENLO:HUMAN 槽位的实现代码，也禁止输出可直接原样粘贴通关的答案代码。',
    '严禁放宽 slots.ts 防代写硬锁、申请不必要放行或削弱测试用例与断言。',
    '严禁跳过卡点诊断直接跳到最终实现。',
  ] as const
  switch (tier) {
    case 1:
      return {
        allowed: [
          '先提出 1 个聚焦概念或状态不变量的引导问题（conceptual_question），确认学习者当前心智模型。',
          '结合最小失败样例追问预期变化，让学习者先说出自己的判断。',
        ],
        forbidden,
      }
    case 2:
      return {
        allowed: [
          '给出 1 条定向线索（targeted_clue），点明关键边界条件、不变量或 API/类型签名约束。',
          '引导学习者亲自在受保护槽位内修改并跑一次测试验证假设。',
        ],
        forbidden,
      }
    case 3:
      return {
        allowed: [
          '给出分步结构大纲（structural_outline）：用自然语言或不含目标实现的抽象步骤拆成 2–3 个小检查点。',
          '帮助学习者逐段填充受保护槽位，每次只验证一个小步骤。',
        ],
        forbidden,
      }
    case 4:
      return {
        allowed: [
          '提供一个极简同构微例（worked_micro_example，采用不同场景/数据结构演示核心手法，严禁直接写出受保护槽位代码）。',
          '演示完毕后要求学习者自己把思路迁移并写入受保护槽位。',
        ],
        forbidden,
      }
  }
}

/**
 * Compute the next scaffolding tier (1..4) and model-facing anti-ghostwriting guidance
 * from the prior {@link PedagogyScaffoldState} and current learner signals.
 *
 * - Escalates smoothly (1 -> 2 -> 3 -> 4) when attempts stall, consecutive failures rise, or the learner is overwhelmed.
 * - De-escalates (fades) by 1 tier (down to 1) when the learner passes or explains a concept cleanly.
 * - Always keeps `antiGhostwritingLocked: true` and never relaxes `slots.ts` enforcement.
 *
 * @param state - Previous scaffolding progression state (use {@link createInitialPedagogyState} on turn 1).
 * @param input - Current learner attempt signals, errors, confusion markers, and turn outcome.
 * @returns Resolved tier, blocker diagnosis, updated state, and strict model guidance.
 */
export function resolveNextHintStep(
  state: PedagogyScaffoldState,
  input: ResolveNextHintInput,
): PedagogyHintStepResolution {
  const prevTier = clampTier(state.currentTier)
  const outcome = input.outcome ?? (
    clampNonNegativeInt(input.consecutiveFailures) > 0 || (input.errorSignals?.length ?? 0) > 0
      ? 'failed'
      : 'requested_hint'
  )
  const isSuccess = outcome === 'passed' || outcome === 'explained_correctly'

  const effectiveConsecutiveFailures = isSuccess
    ? 0
    : Math.max(
      state.consecutiveFailures + (outcome === 'failed' || outcome === 'stuck' ? 1 : 0),
      clampNonNegativeInt(input.consecutiveFailures),
    )
  const effectiveTotalAttempts = Math.max(
    state.totalAttempts + 1,
    clampNonNegativeInt(input.recentAttempts),
  )
  const effectiveHintsBefore = Math.max(state.hintsIssued, clampNonNegativeInt(input.usedHintCount))

  const diagnosis = diagnoseLearnerBlocker({
    recentAttempts: effectiveTotalAttempts,
    consecutiveFailures: effectiveConsecutiveFailures,
    usedHintCount: effectiveHintsBefore,
    ...(input.errorSignals === undefined ? {} : { errorSignals: input.errorSignals }),
    ...(input.confusionSignals === undefined ? {} : { confusionSignals: input.confusionSignals }),
    ...(input.remainingHumanSlotCount === undefined ? {} : { remainingHumanSlotCount: input.remainingHumanSlotCount }),
    ...(input.userMessage === undefined ? {} : { userMessage: input.userMessage }),
  })

  let nextTier: PedagogyHintTier = prevTier
  if (isSuccess) {
    nextTier = clampTier(prevTier - 1)
  } else {
    const shouldStepUp =
      state.attemptsAtTier >= 1
      || effectiveConsecutiveFailures >= 2
      || outcome === 'stuck'
      || (outcome === 'requested_hint' && state.hintsIssued >= 1)

    if (diagnosis.blocker === 'overwhelmed') {
      const targetFloor = diagnosis.recommendedMinTier
      nextTier = clampTier(Math.max(prevTier + 1, targetFloor))
    } else if (shouldStepUp) {
      const stepped = clampTier(prevTier + 1)
      nextTier = clampTier(Math.max(stepped, diagnosis.recommendedMinTier))
    } else {
      nextTier = clampTier(Math.max(prevTier, diagnosis.recommendedMinTier))
    }
  }

  const transition: PedagogyHintStepResolution['transition'] =
    nextTier > prevTier ? 'escalated' : nextTier < prevTier ? 'deescalated' : 'maintained'

  const nextState: PedagogyScaffoldState = {
    currentTier: nextTier,
    attemptsAtTier: isSuccess || nextTier !== prevTier ? 0 : state.attemptsAtTier + 1,
    totalAttempts: effectiveTotalAttempts,
    consecutiveFailures: effectiveConsecutiveFailures,
    consecutiveSuccesses: isSuccess ? state.consecutiveSuccesses + 1 : 0,
    hintsIssued: isSuccess ? state.hintsIssued : effectiveHintsBefore + 1,
    lastBlocker: diagnosis.blocker,
  }

  const locale = input.locale ?? 'zh'
  const tierKind = PEDAGOGY_HINT_TIER_KINDS[nextTier]
  const spec = buildTierActionSpec(nextTier, locale)
  const protectedSummary = (input.protectedPaths ?? []).slice(0, 6).join(', ')
  const slotSummary = (input.remainingSlotIds ?? []).slice(0, 6).join(', ')

  const modelGuidance = locale === 'en'
    ? [
      `[Pedagogy Tier ${String(nextTier)}/${tierKind} | blocker=${diagnosis.blocker} | transition=${transition}]`,
      'HARD RULE: Never ghostwrite implementation code for protected files or TODO(human)/AVENLO:HUMAN slots; diagnose first, then deliver only the next-tier scaffolding hint.',
      `Diagnostic check: ${diagnosis.diagnosticPrompt}`,
      `Allowed at Tier ${String(nextTier)}: ${spec.allowed.join(' ')}`,
      ...(protectedSummary.length > 0 ? [`Protected paths: ${protectedSummary}`] : []),
      ...(slotSummary.length > 0 ? [`Remaining human slots: ${slotSummary}`] : []),
    ].join('\n')
    : [
      `[诊断式脚手架第 ${String(nextTier)} 阶 ${tierKind} | 卡点=${diagnosis.blocker} | 升降=${transition}]`,
      `硬约束：${PEDAGOGY_ANTI_GHOSTWRITING_RULE}`,
      `先诊断再提示：${diagnosis.diagnosticPrompt}`,
      `本阶允许动作：${spec.allowed.join(' ')}`,
      ...(protectedSummary.length > 0 ? [`受保护路径：${protectedSummary}`] : []),
      ...(slotSummary.length > 0 ? [`待完成 HUMAN 槽位：${slotSummary}`] : []),
    ].join('\n')

  return {
    tier: nextTier,
    tierKind,
    transition,
    diagnosis,
    nextState,
    antiGhostwritingLocked: true,
    modelGuidance,
    allowedActions: spec.allowed,
    forbiddenActions: spec.forbidden,
  }
}

function ratingToLabel(rating: PedagogyFsrsRating): PedagogyFsrsRatingLabel {
  switch (rating) {
    case 1: return 'again'
    case 2: return 'hard'
    case 3: return 'good'
    case 4: return 'easy'
  }
}

function buildTransferTopicSummary(
  verified: PracticeVerifiedEvent,
  outcome: PedagogyTransferCheckEvent['outcome'],
): string {
  const paths = verified.protectedPaths.slice(0, 4)
  const pathPart = paths.length > 0
    ? paths.join(', ') + (verified.protectedPaths.length > 4 ? ` (+${String(verified.protectedPaths.length - 4)})` : '')
    : verified.protectedGlobs.slice(0, 3).join(', ') || 'protected-core'
  const remainingIds = verified.slots
    .flatMap(slot => slot.remainingHumanSlotIds)
    .slice(0, 4)
  const slotPart = verified.allHumanSlotsCompleted
    ? '全部受保护槽位已完成'
    : remainingIds.length > 0
      ? `剩余槽位 ${String(verified.remainingHumanSlotCount)} 个（${remainingIds.join(', ')}）`
      : `剩余槽位 ${String(verified.remainingHumanSlotCount)} 个`
  const statusPart = outcome === 'clean_pass'
    ? '验证通过'
    : outcome === 'assisted_pass'
      ? '提示辅助后通过'
      : outcome === 'partial_pass'
        ? '部分通过（尚有未完成槽位）'
        : outcome === 'tampered'
          ? '检测到受保护文件篡改并已回滚'
          : '验证未通过'
  return sanitizeSignalText(`受保护主题 [${pathPart}]：${statusPart}；${slotPart}`, 240)
}

/**
 * Construct a read-only {@link PedagogyTransferCheckEvent} from a settled `avenlo/practice-verified`
 * event and optional hint/failure history.
 *
 * Suggested FSRS-6 rating mapping:
 * - Failed / tampered verification -> `'again'` (`1`)
 * - Passed cleanly with explicit zero hints (`hintsUsed === 0`), zero prior failures, and all human slots completed -> `'easy'` (`4`)
 * - First clean pass (default when `hintsUsed` is omitted or `<= 1` with zero prior failures) -> `'good'` (`3`)
 * - Passed after multiple hints (`>= 2`), repeated prior failures (`>= 2`), or with remaining uncompleted human slots -> `'hard'` (`2`)
 *
 * @param verified - Settled `avenlo/practice-verified` event emitted under `'protected-core'`.
 * @param context - Optional hint consumption and failure streak metadata.
 * @returns Read-only transfer-check event ready to broadcast on `'avenlo/pedagogy-transfer-check'`.
 */
export function buildTransferCheckEvent(
  verified: PracticeVerifiedEvent,
  context: PedagogyTransferCheckContext = {},
): PedagogyTransferCheckEvent {
  const explicitZeroHints = context.hintsUsed === 0
  const hintsUsed = clampNonNegativeInt(context.hintsUsed)
  const priorFailures = clampNonNegativeInt(context.priorFailures)
  const consecutiveFailures = verified.passed
    ? 0
    : Math.max(1, clampNonNegativeInt(context.consecutiveFailures))

  let outcome: PedagogyTransferCheckEvent['outcome']
  let suggestedFsrsRating: PedagogyFsrsRating

  if (!verified.passed) {
    outcome = verified.failureReason === 'tampered' ? 'tampered' : 'failed'
    suggestedFsrsRating = 1
  } else if (!verified.allHumanSlotsCompleted) {
    outcome = 'partial_pass'
    suggestedFsrsRating = 2
  } else if (explicitZeroHints && priorFailures === 0) {
    outcome = 'clean_pass'
    suggestedFsrsRating = 4
  } else if (hintsUsed >= 2 || priorFailures >= 2) {
    outcome = 'assisted_pass'
    suggestedFsrsRating = 2
  } else {
    outcome = priorFailures > 0 || hintsUsed > 0 ? 'assisted_pass' : 'clean_pass'
    suggestedFsrsRating = 3
  }

  const slotSummaries: PedagogyTransferCheckSlotSummary[] = verified.slots.map(slot => ({
    filePath: slot.filePath,
    remainingHumanSlotIds: [...slot.remainingHumanSlotIds],
    aiSlotIds: [...slot.aiSlotIds],
  }))

  const shouldScheduleTransferCheck = verified.passed
    ? verified.allHumanSlotsCompleted
    : (outcome !== 'tampered' && consecutiveFailures >= PEDAGOGY_CONSECUTIVE_FAILURE_THRESHOLD)

  return {
    sessionId: verified.sessionId,
    workspaceRoot: verified.workspaceRoot,
    command: verified.command,
    verifiedAt: verified.verifiedAt,
    passed: verified.passed,
    outcome,
    suggestedFsrsRating,
    suggestedFsrsLabel: ratingToLabel(suggestedFsrsRating),
    hintsUsed,
    consecutiveFailures,
    protectedPaths: [...verified.protectedPaths],
    remainingHumanSlotCount: verified.remainingHumanSlotCount,
    allHumanSlotsCompleted: verified.allHumanSlotsCompleted,
    topicSummary: buildTransferTopicSummary(verified, outcome),
    slotSummaries,
    ...(verified.failureReason === undefined ? {} : { failureReason: verified.failureReason }),
    shouldScheduleTransferCheck,
  }
}
