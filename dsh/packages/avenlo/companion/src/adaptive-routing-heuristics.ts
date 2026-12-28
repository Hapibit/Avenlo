/**
 * Deterministic zero-LLM step-complexity heuristics and reasoning-effort tier resolver
 * for main-session adaptive routing (`@deepseek-ai/dsh-avenlo-companion/adaptive-routing`).
 *
 * @module @deepseek-ai/dsh-avenlo-companion/adaptive-routing-heuristics
 */

import type { LlmResolvedModelInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'

/** Default reasoning-effort preference order for `'light'` steps (scales within active non-off thinking levels). */
export const DEFAULT_LIGHT_EFFORT_ORDER: readonly string[] = ['low', 'minimal']

/** Reasoning-effort IDs representing thinking-disabled mode (`enable_thinking = false`). */
export const OFF_EFFORT_IDS: ReadonlySet<string> = new Set(['off', 'none'])

/** Default reasoning-effort preference order for `'medium'` steps when no baseline effort exists. */
export const DEFAULT_MEDIUM_EFFORT_ORDER: readonly string[] = ['medium', 'high', 'low']

/** Default reasoning-effort preference order for `'heavy'` steps (5-level -> `'xhigh'`, 2-level -> `'high'`). */
export const DEFAULT_HEAVY_EFFORT_ORDER: readonly string[] = ['xhigh', 'high']

/** Escalated reasoning-effort preference order for severe multi-failure / deep-architecture `'heavy'` steps. */
export const DEFAULT_MAX_EFFORT_ORDER: readonly string[] = ['max', 'xhigh', 'high']

/** Message source kinds injected internally by runtime hooks rather than typed by the user. */
export const INTERNAL_INJECTED_MESSAGE_SOURCES: ReadonlySet<string> = new Set([
  'runtime-context', 'repeat-tool-reminder', 'memory-recall', 'avenlo-memory',
  'time-context', 'tmux-context', 'agent-instructions', 'session-reference',
])

/** Bidirectional step complexity tier produced by {@link classifyStepComplexity}. */
export type StepComplexityTier = 'light' | 'medium' | 'heavy'

/** Deterministic inputs evaluated on every `'agent/request'` step without any LLM call. */
export interface StepComplexityInput {
  /** Latest user prompt text for the active turn. */
  readonly userText: string
  /** Step index inside the active turn (`ReactLoopAgent` passes 1-based `step >= 1`). */
  readonly step: number
  /** Tool names invoked across completed steps in the active turn. */
  readonly turnToolNames: readonly string[]
  /** Count of `tool/result` events with `isError === true` in the active turn. */
  readonly turnErrorCount: number
  /** Tool names executed in the immediately preceding step of the active turn. */
  readonly lastStepToolNames: readonly string[]
  /** Whether any tool result in the immediately preceding step failed (`isError === true`). */
  readonly lastStepHadError: boolean
  /** Count of distinct file paths targeted by `edit`/`write` calls in the active turn. */
  readonly distinctWriteTargets: number
  /** True when `/plan` mode is active or pending entry on the agent, elevating planning reasoning. */
  readonly planModeActive?: boolean
  /** True when an active same-session `/goal` is in progress, preventing downward drops to `'light'`. */
  readonly activeGoal?: boolean
  /** Resolved active agent preset (`standard`, `minimal`, `super-agent`, `ptc`, `cordis`), if any. */
  readonly agentPreset?: string | undefined
  /** Count of error-free GUI automation steps already completed in the active turn. */
  readonly healthyGuiStepCount?: number
  /** Count of consecutive failed GUI automation steps leading into the current step. */
  readonly consecutiveGuiErrors?: number
  /** Explicit escalation signal overriding GUI step-count exemption. */
  readonly guiEscalated?: boolean
  /** Live consecutive `invalid_args`/`malformed_json`/`unknown_tool` streak from tool telemetry. */
  readonly toolCallFailureStreak?: number
  /** True when the step runs inside a spawned subagent (`origin === 'subagent'`). */
  readonly isSubagent?: boolean
}

/** Result of deterministic step-complexity classification. */
export interface StepComplexityClassification {
  /** Target reasoning-effort tier for this step. */
  readonly tier: StepComplexityTier
  /** True when severe multi-failure, deep loop, or architecture cues justify `'max'` over `'xhigh'`. */
  readonly escalateToMax: boolean
  /** Short machine-readable attribution reason for diagnostics and tests. */
  readonly reason: string
}

/** Effort preference lists and elevation toggle consumed by {@link resolveEffortForTier}. */
export interface EffortResolutionConfig {
  /** Elevate hard/failing/architecture steps to `'xhigh'`/`'max'` when supported by the model. */
  readonly enableCapabilityElevation: boolean
  /** Ordered effort preference list for `'light'` steps. */
  readonly lightEffortOrder: readonly string[]
  /** Ordered effort preference list for `'medium'` steps. */
  readonly mediumEffortOrder: readonly string[]
  /** Ordered effort preference list for `'heavy'` steps. */
  readonly heavyEffortOrder: readonly string[]
}

const LIGHTWEIGHT_TOOLS: ReadonlySet<string> = new Set([
  'read', 'glob', 'grep', 'ls', 'list_dir', 'read_image',
  'avenlo_batch_read', 'avenlo_batch_search', 'avenlo_code_outline',
  'avenlo_memory_search', 'avenlo_memory_index', 'avenlo_recent_note',
  'avenlo_kb_search', 'avenlo_kb_outline', 'avenlo_kb_read', 'avenlo_graph_read',
  'todo_write', 'avenlo_pet_action', 'avenlo_pet_get', 'avenlo_pet_catalog',
  'avenlo_companion_get', 'avenlo_explain_widget', 'list_agents', 'job_list', 'job_output', 'web_search',
])

const HEAVY_ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
  'subagent', 'subagent_fork', 'workflow', 'workflow_run', 'tool_workflow', 'avenlo_readonly_ptc', 'avenlo_observe_ptc',
])

const MINIMAL_EXTRA_LIGHT_TOOLS: ReadonlySet<string> = new Set(['pwsh', 'bash'])
const CORDIS_INSPECT_TOOLS: ReadonlySet<string> = new Set(['cordis_inspect_list', 'cordis_inspect_query'])
const CORDIS_PATH_HINT_RE = /(?:cordis|patch\.yml)/iu
const GUI_AUTOMATION_TOOL_PREFIXES: readonly string[] = [
  'avenlo_observe_', 'avenlo_browser_', 'avenlo_cua_', 'browser_', 'cua_',
]

/**
 * Determine whether `toolName` is a routine GUI automation/observation tool whose healthy
 * multi-step loops should not trigger code-reasoning `deepStepThreshold`/`max` escalation.
 * `avenlo_observe_ptc` is excluded because it performs multi-step TypeScript code synthesis.
 * @param toolName - Invoked tool name to classify.
 * @returns `true` when `toolName` matches a routine GUI/browser/CUA observation or control prefix.
 */
export function isGuiAutomationToolName(toolName: string): boolean {
  if (toolName === 'avenlo_observe_ptc') return false
  return GUI_AUTOMATION_TOOL_PREFIXES.some(prefix => toolName.startsWith(prefix))
}

const STACK_TRACE_OR_ERROR_RE = new RegExp(
  [
    '\\b(?:TypeError|ReferenceError|SyntaxError|RangeError|AggregateError|UnhandledRejection',
    'ENOENT|EACCES|ECONNREFUSED|SIGKILL|SIGTERM|traceback|stack\\s*trace|panic:|fatal:)\\b',
    'at\\s+\\S+\\s+\\([^)]+:\\d+:\\d+\\)',
    '^\\s+at\\s+\\S+:\\d+:\\d+',
    '\\bexit\\s+code\\s+[1-9]\\d*\\b',
    '\\bFAIL\\b.*\\.(?:spec|test)\\.',
  ].join('|'),
  'imu',
)

const DEEP_ARCHITECTURE_KEYWORD_RE = new RegExp(
  [
    '\\b(?:architect|architecture|race\\s+condition|deadlock|memory\\s+leak|root\\s+cause',
    'deep\\s+dive|concurrency|distributed|state\\s+machine|invariant|algorithm',
    'time\\s+complexity|security\\s+audit|vulnerability|redesign)\\b',
    '架构设计|架构重构|系统架构|根因分析|根本原因|竞态|死锁|内存泄漏|并发|状态机|不变量|算法设计|时间复杂度|安全审计|深度分析|彻底重构',
  ].join('|'),
  'iu',
)

const HEAVY_ENGINEERING_KEYWORD_RE = new RegExp(
  [
    '(?:^|[^a-z0-9_])(?:debug|diagnose|troubleshoot|refactor|optimize|benchmark|locking',
    'multi-?file|cross-module|investigate|regression|flaky|stack',
    'error|errors|exception|fail|failed|failing|failure|crash|bug)(?=$|[^a-z0-9_])',
    '排障|调试|排查|根因|设计|架构|重构|优化|性能|报错|异常|崩溃|失败|错误|故障|定位问题|跨模块|多文件|深度',
  ].join('|'),
  'iu',
)

const CODE_EDIT_INTENT_RE = new RegExp(
  [
    '\\b(?:edit|write|fix|implement|update|modify|add|create|patch|rename|delete|remove|test|build|run)\\b',
    '修改|修复|加上|添加|实现|编写|写一个|改一下|重构|新增|删除|运行测试',
  ].join('|'),
  'iu',
)

const HIGH_STAKES_DECISION_OR_CRITIQUE_RE = new RegExp(
  [
    '\\b(?:compare|trade-?off|pros?\\s+and\\s+cons|which\\s+(?:one|option)|pitfalls?|critique)\\b',
    '对比一下|对比这|比较一下|权衡|取舍|选哪个|怎么选|哪个更|优缺点|利弊|靠谱吗|值不值得|有没有坑|避坑|踩坑|风险|隐患|盲区|挑刺|审查|评审|复盘',
  ].join('|'),
  'iu',
)

const HIGH_VALUE_PLAIN_INTENT_RE = new RegExp(
  [
    '\\b(?:interview|proposal|roadmap|explain\\s+why|how\\s+does|walk\\s+me\\s+through|polish|improve)\\b',
    '答辩|面试|简历|自我介绍|提案|方案|规划|策略|路线图|拆解|梳理|提炼|大纲|讲明白|讲透|通俗|原理|机制|为什么会|怎么理解|复习|备考|写文案|宣传文案|推广文案|润色|改高级|弄好看|改得更好|更好看|更高级|重做|迷茫|纠结|焦虑|怎么办才好|换工作|跳槽|职业规划|给我建议|帮我想想',
  ].join('|'),
  'iu',
)

const GREETING_OR_COMPANION_RE = new RegExp(
  '^(?:' + [
    'hi|hello|hey|yo|good\\s+(?:morning|afternoon|evening|night)|thanks?(?:\\s+you)?',
    'ok(?:ay)?|got\\s+it|cool|nice|sounds\\s+good|how\\s+are\\s+you|miss\\s+you|bye|good\\s*bye',
    '你好(?:呀|啊)?|早安(?:呀|啊)?|早上好(?:呀|啊)?|午安(?:呀|啊)?|晚安(?:呀|啊)?|在吗|谢谢(?:啦|呀|你)?|多谢(?:啦)?|好的(?:谢谢|啦|呀)?|好呀|收到(?:啦|谢谢)?|明白(?:啦)?|嗯嗯|哈哈+',
    '今天好累|有点难过|好开心|开心|陪我聊聊|抱抱|摸摸|辛苦了|休息一下|吃饭了吗',
  ].join('|') + ')[!！?？~～。\\s,.，]*$',
  'iu',
)

const COMPANION_PHRASE_RE = new RegExp(
  [
    '陪我聊|今天好累|有点累|有点难过|心情|抱抱|晚安|早安|辛苦了|吃饭了吗|聊两句|聊聊天|好开心',
    'cheer\\s+up|how\\s+are\\s+you|feel(?:ing)?\\s+(?:tired|down|sad|happy|stressed)',
  ].join('|'),
  'iu',
)

const CODE_FENCE_RE = /```/
const FILE_OR_SYMBOL_PATH_RE = new RegExp(
  '(?:[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+|\\b[A-Za-z0-9_.-]+\\.(?:ts|tsx|js|jsx|py|go|rs|java|yml|yaml|json|md)\\b)',
  'u',
)

type NormalizedAgentPreset = 'standard' | 'chat' | 'minimal' | 'super-agent' | 'ptc' | 'cordis'

function normalizeAgentPreset(preset: string | undefined): NormalizedAgentPreset {
  const t = preset?.trim()
  return t === 'chat' || t === 'minimal' || t === 'super-agent' || t === 'ptc' || t === 'cordis' ? t : 'standard'
}

const isLightweightToolName = (n: string): boolean => LIGHTWEIGHT_TOOLS.has(n)
const isMinimalLightToolName = (n: string): boolean => LIGHTWEIGHT_TOOLS.has(n) || MINIMAL_EXTRA_LIGHT_TOOLS.has(n)
const isPtcLightToolName = (n: string): boolean => LIGHTWEIGHT_TOOLS.has(n) || n === 'run_code'
const isCordisInspectToolName = (n: string): boolean => CORDIS_INSPECT_TOOLS.has(n)
const isHeavyOrchestrationTool = (n: string): boolean =>
  HEAVY_ORCHESTRATION_TOOLS.has(n) || n.startsWith('workflow_') || n.startsWith('goal_')

function classifyInitialUserPromptTier(trimmed: string): StepComplexityTier {
  const hasHighValuePlain = HIGH_STAKES_DECISION_OR_CRITIQUE_RE.test(trimmed)
    || HIGH_VALUE_PLAIN_INTENT_RE.test(trimmed)
  const hasCodeFence = CODE_FENCE_RE.test(trimmed)
  const hasFileOrSymbolPath = FILE_OR_SYMBOL_PATH_RE.test(trimmed)
  const hasEditIntent = CODE_EDIT_INTENT_RE.test(trimmed)
  if (
    !hasHighValuePlain
    && !hasCodeFence
    && !hasFileOrSymbolPath
    && !hasEditIntent
    && (GREETING_OR_COMPANION_RE.test(trimmed) || (trimmed.length <= 160 && COMPANION_PHRASE_RE.test(trimmed)))
  ) {
    return 'light'
  }
  return 'medium'
}

const PRESET_LIMITS: Record<NormalizedAgentPreset, {
  readonly writeMax: number
  readonly stepMax: number
  readonly writeEsc: number
  readonly stepEsc: number
  readonly denseMin: number
}> = {
  minimal: { writeMax: 3, stepMax: 7, writeEsc: 3, stepEsc: 8, denseMin: 1200 },
  'super-agent': { writeMax: 3, stepMax: 5, writeEsc: 4, stepEsc: 7, denseMin: 800 },
  chat: { writeMax: 2, stepMax: 5, writeEsc: 3, stepEsc: 6, denseMin: 600 },
  standard: { writeMax: 2, stepMax: 5, writeEsc: 3, stepEsc: 6, denseMin: 600 },
  ptc: { writeMax: 2, stepMax: 5, writeEsc: 3, stepEsc: 6, denseMin: 600 },
  cordis: { writeMax: 2, stepMax: 5, writeEsc: 3, stepEsc: 6, denseMin: 600 },
}

/**
 * Deterministically classify a single agent step into `'light'`, `'medium'`, or `'heavy'`
 * with zero LLM calls (<0.2ms). Heavy signals are evaluated first so hard debugging,
 * error recovery, and architecture steps are never under-routed; pure companion/greeting
 * prompts stay `'light'` across all presets; preset-specific escalation and cost-saving rules
 * calibrate `standard`, `minimal`, `super-agent`, `ptc`, and `cordis`.
 *
 * @param input - Turn/step context observed before the model call.
 * @returns Tier classification, `'max'` escalation flag, and attribution reason.
 */
export function classifyStepComplexity(input: StepComplexityInput): StepComplexityClassification {
  const preset = normalizeAgentPreset(input.agentPreset)
  const limits = PRESET_LIMITS[preset]
  const trimmed = input.userText.trim()
  const failureStreak = Math.max(0, input.toolCallFailureStreak ?? 0)
  const isInitialStep = input.step <= 1 && input.turnToolNames.length === 0
  const hasStackTrace = STACK_TRACE_OR_ERROR_RE.test(trimmed)
  const hasDeepArch = DEEP_ARCHITECTURE_KEYWORD_RE.test(trimmed)
  const hasHeavyEngineering = HEAVY_ENGINEERING_KEYWORD_RE.test(trimmed)
  const hasCodeFence = CODE_FENCE_RE.test(trimmed)
  const hasFileOrSymbolPath = FILE_OR_SYMBOL_PATH_RE.test(trimmed)
  const hasHighStakesDecision = HIGH_STAKES_DECISION_OR_CRITIQUE_RE.test(trimmed)
  const hasHighValuePlainIntent = HIGH_VALUE_PLAIN_INTENT_RE.test(trimmed)
  const hasAnyOrchestrationTool = input.lastStepToolNames.some(isHeavyOrchestrationTool)
    || input.turnToolNames.some(isHeavyOrchestrationTool)

  const consecutiveGuiErrors = input.consecutiveGuiErrors ?? (
    input.lastStepHadError && input.lastStepToolNames.length > 0 && input.lastStepToolNames.every(isGuiAutomationToolName)
      ? input.turnErrorCount
      : 0
  )
  const guiEscalationTriggered = input.guiEscalated === true || consecutiveGuiErrors >= 2
  const guiCallsInTurn = input.turnToolNames.filter(isGuiAutomationToolName).length
  const rawHealthyGuiSteps = input.healthyGuiStepCount
    ?? (!input.lastStepHadError && input.turnErrorCount === 0 ? Math.min(Math.max(0, input.step - 1), guiCallsInTurn) : 0)
  const healthyGuiSteps = guiEscalationTriggered ? 0 : Math.min(Math.max(0, input.step - 1), Math.max(0, rawHealthyGuiSteps))
  const effectiveStep = Math.max(1, input.step - healthyGuiSteps)

  const escalateToMax = input.turnErrorCount >= 2
    || failureStreak >= 3
    || input.distinctWriteTargets >= limits.writeEsc
    || effectiveStep >= limits.stepEsc
    || hasDeepArch
    || (preset === 'super-agent'
      ? ((hasAnyOrchestrationTool && input.step >= 4) || (hasStackTrace && input.turnErrorCount >= 1))
      : (preset !== 'minimal' && hasStackTrace && (input.turnErrorCount >= 1 || effectiveStep >= 4)))

  const heavy = (reason: string, max = escalateToMax): StepComplexityClassification => ({ tier: 'heavy', escalateToMax: max, reason })
  const light = (reason: string): StepComplexityClassification => ({ tier: 'light', escalateToMax: false, reason })
  const medium = (reason: string): StepComplexityClassification => ({ tier: 'medium', escalateToMax: false, reason })

  if (input.turnErrorCount >= 2) return heavy('repeated-tool-errors', true)
  if (failureStreak >= 2) return heavy('tool-call-failure-streak', escalateToMax)
  if (consecutiveGuiErrors >= 2) return heavy('consecutive-gui-errors', true)
  if (input.lastStepHadError) return heavy('last-step-tool-error')
  if (input.distinctWriteTargets >= limits.writeMax) return heavy('multi-file-edit')
  if (effectiveStep >= limits.stepMax) return heavy('deep-multi-step')
  if (hasStackTrace) return heavy('stack-trace-or-error')
  if (hasDeepArch) return heavy('deep-architecture-prompt', true)
  if (input.planModeActive === true) {
    return heavy('plan-mode-active', preset === 'minimal' ? escalateToMax : (escalateToMax || input.step >= 3 || trimmed.length >= 240))
  }
  if (
    !isInitialStep && consecutiveGuiErrors === 0 && input.turnErrorCount === 0 && failureStreak === 0 && !guiEscalationTriggered
    && input.distinctWriteTargets === 0 && input.lastStepToolNames.length > 0 && input.lastStepToolNames.every(isGuiAutomationToolName)
  ) {
    return light('routine-gui-continuation')
  }
  if (hasHeavyEngineering) return heavy('heavy-engineering-prompt')
  // 只读/探索型子代理在无报错、无写入、无重型工程信号时降档为 light，避免继承昂贵的高思考档。
  if (
    input.isSubagent === true
    && input.turnErrorCount === 0
    && failureStreak === 0
    && input.distinctWriteTargets === 0
    && !hasAnyOrchestrationTool
  ) {
    const stepTools = input.lastStepToolNames.length > 0 ? input.lastStepToolNames : input.turnToolNames
    if (
      !isInitialStep
      && stepTools.length > 0
      && stepTools.every(isLightweightToolName)
      && input.turnToolNames.every(isLightweightToolName)
    ) {
      return light('subagent-readonly-exploration')
    }
    if (isInitialStep && !CODE_EDIT_INTENT_RE.test(trimmed) && !hasHighStakesDecision && trimmed.length <= 400) {
      return light('subagent-readonly-exploration')
    }
  }
  if (
    isInitialStep && failureStreak === 0 && !hasCodeFence && !hasFileOrSymbolPath && !hasHighStakesDecision && !hasHighValuePlainIntent
    && input.activeGoal !== true && !hasAnyOrchestrationTool
    && (GREETING_OR_COMPANION_RE.test(trimmed) || (trimmed.length <= 160 && COMPANION_PHRASE_RE.test(trimmed)))
  ) {
    return light('companionship-or-greeting')
  }
  if (preset !== 'minimal' && hasHighStakesDecision) return heavy('high-stakes-decision-or-critique', escalateToMax)
  if (preset === 'super-agent' ? hasAnyOrchestrationTool : input.lastStepToolNames.some(isHeavyOrchestrationTool)) {
    return heavy('heavy-orchestration-synthesis', preset === 'super-agent' ? escalateToMax : (escalateToMax || input.turnErrorCount >= 1))
  }

  const promptTier = classifyInitialUserPromptTier(trimmed)
  if (preset === 'ptc' && hasCodeFence && trimmed.length >= 450) return heavy('ptc-dense-code-prompt')
  if (preset === 'ptc' && promptTier !== 'light' && input.lastStepToolNames.includes('run_code') && (input.step >= 4 || input.turnToolNames.length >= 2)) {
    return heavy('ptc-batch-processing')
  }
  if (preset === 'cordis') {
    const hasCordisInspectTool = input.turnToolNames.some(isCordisInspectToolName) || input.lastStepToolNames.some(isCordisInspectToolName)
    const hasCordisFilePath = hasFileOrSymbolPath && CORDIS_PATH_HINT_RE.test(trimmed)
    const hasMultiTargetWiring = hasCordisInspectTool && input.turnToolNames.includes('edit') && input.turnToolNames.includes('write')
    if ((input.step >= 4 && (hasCordisInspectTool || hasCordisFilePath)) || hasMultiTargetWiring) return heavy('cordis-plugin-authoring')
  }
  if (trimmed.length >= limits.denseMin && (hasCodeFence || hasFileOrSymbolPath)) return heavy('dense-technical-prompt')

  const goalFloorOrLight = (lightReason: string) =>
    failureStreak >= 1
      ? medium('tool-call-recovery-pressure')
      : input.activeGoal === true
        ? medium('active-goal-floor')
        : light(lightReason)
  if (preset === 'minimal') {
    if (failureStreak >= 1) return medium('tool-call-recovery-pressure')
    if (input.activeGoal === true) return medium('active-goal-floor')
    if (input.turnErrorCount === 0 && input.distinctWriteTargets <= 1 && trimmed.length <= 280) {
      if (isInitialStep) return light(promptTier === 'light' ? 'short-qa-or-chat' : 'minimal-shell-task')
      const stepTools = input.lastStepToolNames.length > 0 ? input.lastStepToolNames : input.turnToolNames
      if (
        input.step <= 5 && stepTools.length > 0
        && stepTools.every(isMinimalLightToolName) && input.turnToolNames.every(isMinimalLightToolName)
      ) {
        return light('minimal-shell-continuation')
      }
    }
    return medium('minimal-moderate-task')
  }
  if (!isInitialStep && input.turnErrorCount === 0 && input.distinctWriteTargets === 0) {
    const stepTools = input.lastStepToolNames.length > 0 ? input.lastStepToolNames : input.turnToolNames
    if (promptTier === 'light' && stepTools.length > 0) {
      if (stepTools.every(isLightweightToolName)) return goalFloorOrLight('lightweight-tool-continuation')
      if (preset === 'ptc' && input.step <= 2 && stepTools.every(isPtcLightToolName) && input.turnToolNames.every(isPtcLightToolName)) {
        return goalFloorOrLight('ptc-light-continuation')
      }
    }
    return medium('read-then-edit-or-synthesis')
  }
  if (isInitialStep && promptTier === 'light') return goalFloorOrLight('short-qa-or-chat')
  return medium('standard-task')
}

/**
 * Pick the concrete adapter-supported {@link ReasoningEffortId} for a classified tier.
 * - Never flips thinking-off sessions (`off`/`none`) into thinking-on (`off -> on` prohibition).
 * - For binary thinking models (`['off', 'high']` / `['none', 'high']`), safely downgrades `'light'`
 *   steps to `'off'`/`'none'` via single-step ephemeral override while leaving `'medium'`/`'heavy'` untouched.
 * - For multi-level models, scales within active thinking levels (`low` / baseline / `xhigh` / `max`).
 *
 * @param tier - Classified complexity tier.
 * @param escalateToMax - Whether severe heavy signals permit `'max'` escalation.
 * @param modelInfo - Exact resolved model capabilities from `ctx.llm.resolveModelInfo`.
 * @param baselineEffort - Session baseline effort captured prior to router overrides.
 * @param config - Effort preference lists and elevation toggle.
 * @returns Validated effort ID advertised by `modelInfo`, or `undefined` to leave untouched.
 */
export function resolveEffortForTier(
  tier: StepComplexityTier,
  escalateToMax: boolean,
  modelInfo: Readonly<LlmResolvedModelInfo>,
  baselineEffort: ReasoningEffortId | undefined,
  config: EffortResolutionConfig,
): ReasoningEffortId | undefined {
  const efforts = modelInfo.reasoning?.efforts
  if (efforts === undefined || efforts.length <= 1) return undefined
  const offEffort = efforts.find(effort => OFF_EFFORT_IDS.has(effort.id))
  const hasOffEffort = offEffort !== undefined
  const effectiveBaseline = baselineEffort ?? modelInfo.reasoning?.defaultEffort
  if (hasOffEffort && effectiveBaseline !== undefined && OFF_EFFORT_IDS.has(effectiveBaseline)) return undefined
  const pool = hasOffEffort ? efforts.filter(effort => !OFF_EFFORT_IDS.has(effort.id)) : efforts
  if (hasOffEffort && pool.length <= 1) {
    return tier === 'light' ? offEffort.id : undefined
  }

  const findSupported = (candidates: readonly string[]): ReasoningEffortId | undefined => {
    for (const candidate of candidates) {
      const match = pool.find(effort => effort.id === candidate)
      if (match !== undefined) return match.id
    }
    return undefined
  }
  if (tier === 'light') return findSupported(config.lightEffortOrder) ?? pool[0]?.id
  if (tier === 'medium') {
    if (baselineEffort !== undefined && pool.some(effort => effort.id === baselineEffort)) return baselineEffort
    const defaultEffort = modelInfo.reasoning?.defaultEffort
    const safeDefault = defaultEffort !== undefined && pool.some(effort => effort.id === defaultEffort) ? defaultEffort : undefined
    return safeDefault ?? findSupported(config.mediumEffortOrder)
  }
  if (!config.enableCapabilityElevation) {
    if (baselineEffort !== undefined && pool.some(effort => effort.id === baselineEffort)) return baselineEffort
    return findSupported(['high', 'medium']) ?? pool.at(-1)?.id
  }
  if (escalateToMax) return findSupported([...DEFAULT_MAX_EFFORT_ORDER, ...config.heavyEffortOrder]) ?? pool.at(-1)?.id
  return findSupported([...config.heavyEffortOrder, ...DEFAULT_MAX_EFFORT_ORDER]) ?? pool.at(-1)?.id
}
