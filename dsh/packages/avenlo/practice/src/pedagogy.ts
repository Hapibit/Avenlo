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
import { pickDefined } from './shared.ts'
import type { PracticeVerificationFailureReason, PracticeVerifiedEvent } from './types.ts'

export type PedagogyHintTier = 1 | 2 | 3 | 4
export type PedagogyHintTierKind = 'conceptual_question' | 'targeted_clue' | 'structural_outline' | 'worked_micro_example'
export const PEDAGOGY_HINT_TIER_KINDS: Readonly<Record<PedagogyHintTier, PedagogyHintTierKind>> = {
  1: 'conceptual_question', 2: 'targeted_clue', 3: 'structural_outline', 4: 'worked_micro_example',
} as const
export type LearnerBlockerKind = 'misconception' | 'recall_gap' | 'syntax_friction' | 'overwhelmed'
export type PedagogyFsrsRating = 1 | 2 | 3 | 4
export type PedagogyFsrsRatingLabel = 'again' | 'hard' | 'good' | 'easy'
export const PEDAGOGY_CONSECUTIVE_FAILURE_THRESHOLD = 2
export const PEDAGOGY_ANTI_GHOSTWRITING_RULE
  = '严禁替写受保护槽位（TODO(human) / AVENLO:HUMAN-START..END）或受保护核心文件实现代码；'
    + '必须先诊断学习者卡点，再按当前脚手架阶梯给出最小引导，绝不放宽任何防代写硬锁或削弱测试。'

export interface DiagnoseLearnerBlockerInput {
  readonly recentAttempts?: number
  readonly consecutiveFailures?: number
  readonly errorSignals?: readonly string[]
  readonly confusionSignals?: readonly string[]
  readonly usedHintCount?: number
  readonly remainingHumanSlotCount?: number
  readonly userMessage?: string
}

export interface LearnerBlockerDiagnosis {
  readonly blocker: LearnerBlockerKind
  readonly confidence: 'low' | 'medium' | 'high'
  readonly recommendedMinTier: PedagogyHintTier
  readonly evidence: readonly string[]
  readonly diagnosticPrompt: string
}

export interface PedagogyScaffoldState {
  readonly currentTier: PedagogyHintTier
  readonly attemptsAtTier: number
  readonly totalAttempts: number
  readonly consecutiveFailures: number
  readonly consecutiveSuccesses: number
  readonly hintsIssued: number
  readonly lastBlocker?: LearnerBlockerKind
}

export interface ResolveNextHintInput extends DiagnoseLearnerBlockerInput {
  readonly outcome?: 'failed' | 'passed' | 'stuck' | 'requested_hint' | 'explained_correctly'
  readonly protectedPaths?: readonly string[]
  readonly remainingSlotIds?: readonly string[]
  readonly locale?: 'zh' | 'en'
}

export interface PedagogyHintStepResolution {
  readonly tier: PedagogyHintTier
  readonly tierKind: PedagogyHintTierKind
  readonly transition: 'escalated' | 'deescalated' | 'maintained'
  readonly diagnosis: LearnerBlockerDiagnosis
  readonly nextState: PedagogyScaffoldState
  readonly antiGhostwritingLocked: true
  readonly modelGuidance: string
  readonly allowedActions: readonly string[]
  readonly forbiddenActions: readonly string[]
}

export interface PedagogyTransferCheckContext {
  readonly hintsUsed?: number
  readonly priorFailures?: number
  readonly consecutiveFailures?: number
}

export interface PedagogyTransferCheckSlotSummary {
  readonly filePath: string
  readonly remainingHumanSlotIds: readonly string[]
  readonly aiSlotIds: readonly string[]
}

export interface PedagogyTransferCheckEvent {
  readonly sessionId: SessionId
  readonly workspaceRoot: string
  readonly command: string
  readonly verifiedAt: string
  readonly passed: boolean
  readonly outcome: 'clean_pass' | 'assisted_pass' | 'partial_pass' | 'failed' | 'tampered'
  readonly suggestedFsrsRating: PedagogyFsrsRating
  readonly suggestedFsrsLabel: PedagogyFsrsRatingLabel
  readonly hintsUsed: number
  readonly consecutiveFailures: number
  readonly protectedPaths: readonly string[]
  readonly remainingHumanSlotCount: number
  readonly allHumanSlotsCompleted: boolean
  readonly topicSummary: string
  readonly slotSummaries: readonly PedagogyTransferCheckSlotSummary[]
  readonly failureReason?: PracticeVerificationFailureReason
  readonly shouldScheduleTransferCheck: boolean
}

const OVERWHELMED_SIGNAL_RE = new RegExp(
  '无从下手|完全不会|大脑空白|太难了|彻底晕|看不懂了|放弃|崩了|一点思路都没|卡死了'
    + '|\\b(?:overwhelmed|completely\\s+lost|no\\s+idea\\s+where\\s+to\\s+start|give\\s+up|too\\s+complex|totally\\s+stuck)\\b',
  'iu',
)
const SYNTAX_FRICTION_RE = new RegExp(
  '语法错误|类型不匹配|缺少分号|括号不匹配|缩进错误|编译失败|未定义标识符|导入报错|拼写错'
    + '|\\b(?:SyntaxError|TypeError|ReferenceError|ParseError|IndentationError|TS\\d{4}'
    + '|unexpected\\s+token|cannot\\s+find\\s+name|is\\s+not\\s+assignable\\s+to|missing\\s+semicolon|unterminated)\\b',
  'iu',
)
const MISCONCEPTION_SIGNAL_RE = new RegExp(
  '误以为|不是应该|为什么.*不对|逻辑错|边界条件|死循环|off-by-one|结果反了|理解错|搞混了|混淆'
    + '|\\b(?:AssertionError|AssertionFailed|expected\\s+.+\\s+to\\s+(?:equal|be)'
    + '|wrong\\s+assumption|misconception|misunderstand|off[-\\s]by[-\\s]one|invariant|infinite\\s+loop)\\b',
  'iu',
)
const RECALL_GAP_RE = new RegExp(
  '忘了|记不清|不记得|叫什么|哪个方法|怎么写来着|api\\s*是什么|公式忘了|参数顺序'
    + '|\\b(?:forgot|forget|can\'t\\s+remember|don\'t\\s+remember|recall|which\\s+(?:api|method|function)|signature\\s+of)\\b',
  'iu',
)

const FSRS_RATING_LABELS: Readonly<Record<PedagogyFsrsRating, PedagogyFsrsRatingLabel>> = { 1: 'again', 2: 'hard', 3: 'good', 4: 'easy' }
const TRANSFER_STATUS_LABELS: Readonly<Record<PedagogyTransferCheckEvent['outcome'], string>> = {
  clean_pass: '验证通过',
  assisted_pass: '提示辅助后通过',
  partial_pass: '部分通过（尚有未完成槽位）',
  tampered: '检测到受保护文件篡改并已回滚',
  failed: '验证未通过',
}
const FORBIDDEN_ACTIONS: Readonly<Record<'en' | 'zh', readonly string[]>> = {
  en: [
    'Never write or paste working implementation code for protected files or TODO(human)/AVENLO:HUMAN slots.',
    'Never bypass or relax slots.ts protection locks or weaken test assertions.',
    'Never skip diagnosing the learner blocker before escalating hints.',
  ],
  zh: [
    '严禁替写受保护文件或 TODO(human) / AVENLO:HUMAN 槽位的实现代码，也禁止输出可直接原样粘贴通关的答案代码。',
    '严禁放宽 slots.ts 防代写硬锁、申请不必要放行或削弱测试用例与断言。',
    '严禁跳过卡点诊断直接跳到最终实现。',
  ],
}
const TIER_ALLOWED_ACTIONS: Readonly<Record<'en' | 'zh', Readonly<Record<PedagogyHintTier, readonly string[]>>>> = {
  en: {
    1: [
      'Ask one focused conceptual question that surfaces the learner mental model.',
      'Reference the failing input/expected behavior without naming the exact code fix.',
    ],
    2: [
      'Give one targeted clue pointing to the relevant invariant, edge case, or API/type contract.',
      'Invite the learner to test the hypothesis inside their own protected slot.',
    ],
    3: [
      'Provide a concise step-by-step structural outline (numbered prose / pseudocode skeleton without target implementation details).',
      'Break the slot into 2-3 small verifiable checkpoints for the learner to author.',
    ],
    4: [
      'Show one tiny isomorphic worked micro-example on a different domain/data shape to illustrate the pattern.',
      'Ask the learner to adapt the pattern back into their protected human slot.',
    ],
  },
  zh: {
    1: [
      '先提出 1 个聚焦概念或状态不变量的引导问题（conceptual_question），确认学习者当前心智模型。',
      '结合最小失败样例追问预期变化，让学习者先说出自己的判断。',
    ],
    2: [
      '给出 1 条定向线索（targeted_clue），点明关键边界条件、不变量或 API/类型签名约束。',
      '引导学习者亲自在受保护槽位内修改并跑一次测试验证假设。',
    ],
    3: [
      '给出分步结构大纲（structural_outline）：用自然语言或不含目标实现的抽象步骤拆成 2–3 个小检查点。',
      '帮助学习者逐段填充受保护槽位，每次只验证一个小步骤。',
    ],
    4: [
      '提供一个极简同构微例（worked_micro_example，采用不同场景/数据结构演示核心手法，严禁直接写出受保护槽位代码）。',
      '演示完毕后要求学习者自己把思路迁移并写入受保护槽位。',
    ],
  },
}

function clampNonNegativeInt(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function clampTier(raw: number): PedagogyHintTier {
  return raw <= 1 ? 1 : raw === 2 ? 2 : raw === 3 ? 3 : 4
}

function sanitizeSignalText(raw: string, maxChars = 120): string {
  const cleaned = raw.replace(/[\r\n\t]+/gu, ' ').replace(/\p{Cc}/gu, '').trim()
  const codepoints = Array.from(cleaned)
  return codepoints.length <= maxChars ? cleaned : codepoints.slice(0, maxChars).join('')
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

/** Create the initial Tier-1 (`conceptual_question`) scaffolding state for a fresh practice session. */
export function createInitialPedagogyState(): PedagogyScaffoldState {
  return { currentTier: 1, attemptsAtTier: 0, totalAttempts: 0, consecutiveFailures: 0, consecutiveSuccesses: 0, hintsIssued: 0 }
}

/** Deterministically diagnose the learner's primary blocker from recent attempts, errors, and confusion signals. */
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

  const overwhelmedText = OVERWHELMED_SIGNAL_RE.test(combinedConfusion)
  const overwhelmedLoad = consecutiveFailures >= 3
    || (recentAttempts >= 4 && usedHintCount >= 2 && consecutiveFailures >= 1)
    || (remainingSlots >= 4 && consecutiveFailures >= 2)
  if (overwhelmedText || overwhelmedLoad) {
    const evidence: string[] = []
    if (overwhelmedText) evidence.push('confusion:overwhelmed-signal')
    if (consecutiveFailures >= 3) evidence.push(`consecutiveFailures:${String(consecutiveFailures)}`)
    if (recentAttempts >= 4) evidence.push(`recentAttempts:${String(recentAttempts)}`)
    if (remainingSlots >= 4) evidence.push(`remainingHumanSlots:${String(remainingSlots)}`)
    return {
      blocker: 'overwhelmed',
      confidence: overwhelmedText && overwhelmedLoad ? 'high' : 'medium',
      recommendedMinTier: consecutiveFailures >= 4 ? 4 : 3,
      evidence,
      diagnosticPrompt: '我们先拆小一步：目前卡在“不知道第一步怎么拆解”，还是卡在某一个具体输入/输出分支？',
    }
  }

  const syntaxMatch = SYNTAX_FRICTION_RE.test(combinedErrors) || SYNTAX_FRICTION_RE.test(combinedConfusion)
  const misconceptionMatch = MISCONCEPTION_SIGNAL_RE.test(combinedAll)
  const recallMatch = RECALL_GAP_RE.test(combinedConfusion)

  if (syntaxMatch && !misconceptionMatch) {
    return {
      blocker: 'syntax_friction',
      confidence: errorSignals.length > 0 ? 'high' : 'medium',
      recommendedMinTier: 2,
      evidence: ['signal:syntax-or-type-friction', ...(errorSignals[0] !== undefined ? [`error:${errorSignals[0].slice(0, 64)}`] : [])],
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

/** Compute the next scaffolding tier (1..4) and model-facing anti-ghostwriting guidance. */
export function resolveNextHintStep(state: PedagogyScaffoldState, input: ResolveNextHintInput): PedagogyHintStepResolution {
  const prevTier = clampTier(state.currentTier)
  const outcome = input.outcome
    ?? (clampNonNegativeInt(input.consecutiveFailures) > 0 || (input.errorSignals?.length ?? 0) > 0 ? 'failed' : 'requested_hint')
  const isSuccess = outcome === 'passed' || outcome === 'explained_correctly'

  const effectiveConsecutiveFailures = isSuccess
    ? 0
    : Math.max(state.consecutiveFailures + (outcome === 'failed' || outcome === 'stuck' ? 1 : 0), clampNonNegativeInt(input.consecutiveFailures))
  const effectiveTotalAttempts = Math.max(state.totalAttempts + 1, clampNonNegativeInt(input.recentAttempts))
  const effectiveHintsBefore = Math.max(state.hintsIssued, clampNonNegativeInt(input.usedHintCount))

  const diagnosis = diagnoseLearnerBlocker({
    recentAttempts: effectiveTotalAttempts,
    consecutiveFailures: effectiveConsecutiveFailures,
    usedHintCount: effectiveHintsBefore,
    ...pickDefined({
      errorSignals: input.errorSignals,
      confusionSignals: input.confusionSignals,
      remainingHumanSlotCount: input.remainingHumanSlotCount,
      userMessage: input.userMessage,
    }),
  })

  let nextTier: PedagogyHintTier = prevTier
  if (isSuccess) {
    nextTier = clampTier(prevTier - 1)
  } else if (diagnosis.blocker === 'overwhelmed') {
    nextTier = clampTier(Math.max(prevTier + 1, diagnosis.recommendedMinTier))
  } else {
    const shouldStepUp = state.attemptsAtTier >= 1 || effectiveConsecutiveFailures >= 2
      || outcome === 'stuck' || (outcome === 'requested_hint' && state.hintsIssued >= 1)
    nextTier = clampTier(Math.max(shouldStepUp ? clampTier(prevTier + 1) : prevTier, diagnosis.recommendedMinTier))
  }

  const transition: PedagogyHintStepResolution['transition'] = nextTier > prevTier ? 'escalated' : nextTier < prevTier ? 'deescalated' : 'maintained'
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
  const allowedActions = TIER_ALLOWED_ACTIONS[locale][nextTier]
  const protectedSummary = (input.protectedPaths ?? []).slice(0, 6).join(', ')
  const slotSummary = (input.remainingSlotIds ?? []).slice(0, 6).join(', ')
  const modelGuidance = (locale === 'en'
    ? [
      `[Pedagogy Tier ${String(nextTier)}/${tierKind} | blocker=${diagnosis.blocker} | transition=${transition}]`,
      'HARD RULE: Never ghostwrite implementation code for protected files or TODO(human)/AVENLO:HUMAN slots; diagnose first, then deliver only the next-tier scaffolding hint.',
      `Diagnostic check: ${diagnosis.diagnosticPrompt}`,
      `Allowed at Tier ${String(nextTier)}: ${allowedActions.join(' ')}`,
      ...(protectedSummary.length > 0 ? [`Protected paths: ${protectedSummary}`] : []),
      ...(slotSummary.length > 0 ? [`Remaining human slots: ${slotSummary}`] : []),
    ]
    : [
      `[诊断式脚手架第 ${String(nextTier)} 阶 ${tierKind} | 卡点=${diagnosis.blocker} | 升降=${transition}]`,
      `硬约束：${PEDAGOGY_ANTI_GHOSTWRITING_RULE}`,
      `先诊断再提示：${diagnosis.diagnosticPrompt}`,
      `本阶允许动作：${allowedActions.join(' ')}`,
      ...(protectedSummary.length > 0 ? [`受保护路径：${protectedSummary}`] : []),
      ...(slotSummary.length > 0 ? [`待完成 HUMAN 槽位：${slotSummary}`] : []),
    ]).join('\n')

  return {
    tier: nextTier, tierKind, transition, diagnosis, nextState,
    antiGhostwritingLocked: true, modelGuidance, allowedActions, forbiddenActions: FORBIDDEN_ACTIONS[locale],
  }
}

function buildTransferTopicSummary(verified: PracticeVerifiedEvent, outcome: PedagogyTransferCheckEvent['outcome']): string {
  const paths = verified.protectedPaths.slice(0, 4)
  const pathPart = paths.length > 0
    ? paths.join(', ') + (verified.protectedPaths.length > 4 ? ` (+${String(verified.protectedPaths.length - 4)})` : '')
    : verified.protectedGlobs.slice(0, 3).join(', ') || 'protected-core'
  const remainingIds = verified.slots.flatMap(slot => slot.remainingHumanSlotIds).slice(0, 4)
  const slotPart = verified.allHumanSlotsCompleted
    ? '全部受保护槽位已完成'
    : `剩余槽位 ${String(verified.remainingHumanSlotCount)} 个${remainingIds.length > 0 ? `（${remainingIds.join(', ')}）` : ''}`
  return sanitizeSignalText(`受保护主题 [${pathPart}]：${TRANSFER_STATUS_LABELS[outcome]}；${slotPart}`, 240)
}

/** Construct a read-only {@link PedagogyTransferCheckEvent} from a settled `avenlo/practice-verified` event. */
export function buildTransferCheckEvent(
  verified: PracticeVerifiedEvent,
  context: PedagogyTransferCheckContext = {},
): PedagogyTransferCheckEvent {
  const explicitZeroHints = context.hintsUsed === 0
  const hintsUsed = clampNonNegativeInt(context.hintsUsed)
  const priorFailures = clampNonNegativeInt(context.priorFailures)
  const consecutiveFailures = verified.passed ? 0 : Math.max(1, clampNonNegativeInt(context.consecutiveFailures))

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

  return {
    sessionId: verified.sessionId,
    workspaceRoot: verified.workspaceRoot,
    command: verified.command,
    verifiedAt: verified.verifiedAt,
    passed: verified.passed,
    outcome,
    suggestedFsrsRating,
    suggestedFsrsLabel: FSRS_RATING_LABELS[suggestedFsrsRating],
    hintsUsed,
    consecutiveFailures,
    protectedPaths: [...verified.protectedPaths],
    remainingHumanSlotCount: verified.remainingHumanSlotCount,
    allHumanSlotsCompleted: verified.allHumanSlotsCompleted,
    topicSummary: buildTransferTopicSummary(verified, outcome),
    slotSummaries: verified.slots.map(slot => ({
      filePath: slot.filePath, remainingHumanSlotIds: [...slot.remainingHumanSlotIds], aiSlotIds: [...slot.aiSlotIds],
    })),
    ...pickDefined({ failureReason: verified.failureReason }),
    shouldScheduleTransferCheck: verified.passed
      ? verified.allHumanSlotsCompleted
      : outcome !== 'tampered' && consecutiveFailures >= PEDAGOGY_CONSECUTIVE_FAILURE_THRESHOLD,
  }
}
