/**
 * KV-Cache-safe main-session adaptive reasoning-effort routing (`@deepseek-ai/dsh-avenlo-companion/adaptive-routing`).
 *
 * Wraps outside `installModelSelection` via `ctx.on('agent/request', ..., { prepend: true, global: true })`
 * so intra-model `reasoningEffort` scales bidirectionally per step without cross-model KV-cache breaks,
 * without header poisoning across turns/resumes, and without overriding explicit user `model/selection` locks.
 *
 * @module @deepseek-ai/dsh-avenlo-companion/adaptive-routing
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  LlmError,
  ReasoningEffortId,
  type LlmCallConfig,
  type LlmResolvedModelInfo,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import { getOptionalService, isRecord, lruSet, pickDefined } from './shared.ts'

/** Cordis plugin name for main-session adaptive reasoning-effort routing. */
export const name = 'avenlo-adaptive-routing'

/** Required host services injected before registering the adaptive routing hooks. */
export const inject = ['agents', 'llm']

/** Host-only session-projection key folded over `0 .. session.seq - 1` (including resumed seeds). */
const ADAPTIVE_ROUTING_PROJECTION_KEY = 'avenloAdaptiveRouting'

/** Default reasoning-effort preference order for `'light'` steps (scales within active non-off thinking levels). */
const DEFAULT_LIGHT_EFFORT_ORDER: readonly string[] = ['low', 'minimal']

/** Reasoning-effort IDs representing thinking-disabled mode (`enable_thinking = false`). */
const OFF_EFFORT_IDS: ReadonlySet<string> = new Set(['off', 'none'])

/** Default reasoning-effort preference order for `'medium'` steps when no baseline effort exists. */
const DEFAULT_MEDIUM_EFFORT_ORDER: readonly string[] = ['medium', 'high', 'low']

/** Default reasoning-effort preference order for `'heavy'` steps (5-level -> `'xhigh'`, 2-level -> `'high'`). */
const DEFAULT_HEAVY_EFFORT_ORDER: readonly string[] = ['xhigh', 'high']

/** Escalated reasoning-effort preference order for severe multi-failure / deep-architecture `'heavy'` steps. */
const DEFAULT_MAX_EFFORT_ORDER: readonly string[] = ['max', 'xhigh', 'high']

const MAX_TRACKED_SESSIONS = 256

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

/** Configuration for the adaptive reasoning-effort routing plugin. */
export interface Config {
  /** Enable adaptive reasoning-effort routing (default `true`). */
  enabled?: boolean
  /** Restrict routing to live root main-session agents, leaving subagents untouched (default `true`). */
  rootAgentsOnly?: boolean
  /** Preserve explicit user `model/selection` effort locks untouched (default `true`). */
  preserveExplicitEffort?: boolean
  /** Elevate hard/failing/architecture steps to `'xhigh'`/`'max'` when supported by the model (default `true`). */
  enableCapabilityElevation?: boolean
  /** Ordered effort preference list for `'light'` steps. */
  lightEffortOrder?: string[]
  /** Ordered effort preference list for `'medium'` steps. */
  mediumEffortOrder?: string[]
  /** Ordered effort preference list for `'heavy'` steps. */
  heavyEffortOrder?: string[]
}

/** Resolved configuration with all defaults applied. */
export interface ResolvedAdaptiveRoutingConfig {
  readonly enabled: boolean
  readonly rootAgentsOnly: boolean
  readonly preserveExplicitEffort: boolean
  readonly enableCapabilityElevation: boolean
  readonly lightEffortOrder: string[]
  readonly mediumEffortOrder: string[]
  readonly heavyEffortOrder: string[]
}

/** Schemastery schema validating adaptive reasoning-effort routing configuration. */
export const Config: z<Config, ResolvedAdaptiveRoutingConfig> = z.object({
  enabled: z.boolean().default(true),
  rootAgentsOnly: z.boolean().default(true),
  preserveExplicitEffort: z.boolean().default(true),
  enableCapabilityElevation: z.boolean().default(true),
  lightEffortOrder: z.array(z.string().min(1)).default([...DEFAULT_LIGHT_EFFORT_ORDER]),
  mediumEffortOrder: z.array(z.string().min(1)).default([...DEFAULT_MEDIUM_EFFORT_ORDER]),
  heavyEffortOrder: z.array(z.string().min(1)).default([...DEFAULT_HEAVY_EFFORT_ORDER]),
})

const LIGHTWEIGHT_TOOLS: ReadonlySet<string> = new Set([
  'read', 'glob', 'grep', 'ls', 'list_dir', 'read_image',
  'avenlo_tools_search', 'avenlo_memory_search', 'avenlo_memory_index', 'avenlo_recent_note',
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
const INTERNAL_INJECTED_MESSAGE_SOURCES: ReadonlySet<string> = new Set([
  'runtime-context', 'repeat-tool-reminder', 'memory-recall', 'avenlo-memory',
  'time-context', 'tmux-context', 'agent-instructions', 'session-reference',
])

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
    '你好|早安|早上好|午安|晚安|在吗|谢谢|多谢|好的|好呀|收到|明白|嗯嗯|哈哈+',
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

type NormalizedAgentPreset = 'standard' | 'minimal' | 'super-agent' | 'ptc' | 'cordis'

function normalizeAgentPreset(preset: string | undefined): NormalizedAgentPreset {
  const t = preset?.trim()
  return t === 'minimal' || t === 'super-agent' || t === 'ptc' || t === 'cordis' ? t : 'standard'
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
  if (!hasHighValuePlain && (GREETING_OR_COMPANION_RE.test(trimmed) || (trimmed.length <= 160 && COMPANION_PHRASE_RE.test(trimmed)))) {
    return 'light'
  }
  const hasCodeFence = CODE_FENCE_RE.test(trimmed)
  const hasEditIntent = CODE_EDIT_INTENT_RE.test(trimmed)
  if (trimmed.length <= 160 && !hasCodeFence && !hasEditIntent && !hasHighValuePlain) {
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
  'super-agent': { writeMax: 1, stepMax: 3, writeEsc: 2, stepEsc: 4, denseMin: 600 },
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
  const isGuiTurn = guiCallsInTurn > 0 || input.lastStepToolNames.some(isGuiAutomationToolName)
  const searchSetupSteps = isGuiTurn && !guiEscalationTriggered && !input.lastStepHadError && input.turnErrorCount === 0
    ? input.turnToolNames.filter(toolName => toolName === 'avenlo_tools_search').length
    : 0
  const effectiveStep = Math.max(1, input.step - healthyGuiSteps - searchSetupSteps)

  const escalateToMax = input.turnErrorCount >= 2
    || failureStreak >= 3
    || input.distinctWriteTargets >= limits.writeEsc
    || effectiveStep >= limits.stepEsc
    || hasDeepArch
    || (preset === 'super-agent'
      ? ((hasAnyOrchestrationTool && input.step >= 3) || (hasStackTrace && input.turnErrorCount >= 1))
      : (preset !== 'minimal' && hasStackTrace && (input.turnErrorCount >= 1 || effectiveStep >= 4)))

  const heavy = (reason: string, max = escalateToMax): StepComplexityClassification => ({ tier: 'heavy', escalateToMax: max, reason })
  const light = (reason: string): StepComplexityClassification => ({ tier: 'light', escalateToMax: false, reason })
  const medium = (reason: string): StepComplexityClassification => ({ tier: 'medium', escalateToMax: false, reason })

  if (input.turnErrorCount >= 2) return heavy('repeated-tool-errors', true)
  if (failureStreak >= 2) return heavy('tool-call-failure-streak', escalateToMax)
  if (consecutiveGuiErrors >= 2) return heavy('consecutive-gui-errors', true)
  if (preset === 'super-agent' && input.turnErrorCount >= 1) return heavy('super-agent-tool-error')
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
  if (
    isInitialStep && failureStreak === 0 && !hasCodeFence && !hasFileOrSymbolPath && !hasHighStakesDecision && !hasHighValuePlainIntent
    && input.activeGoal !== true && !hasAnyOrchestrationTool
    && (GREETING_OR_COMPANION_RE.test(trimmed) || (trimmed.length <= 160 && COMPANION_PHRASE_RE.test(trimmed)))
  ) {
    return light('companionship-or-greeting')
  }
  if (preset !== 'minimal' && hasHighStakesDecision) return heavy('high-stakes-decision-or-critique', preset === 'super-agent' ? true : escalateToMax)
  if (preset === 'super-agent' && hasHighValuePlainIntent) return heavy('super-agent-high-value-plain-prompt')
  if (preset === 'super-agent' ? hasAnyOrchestrationTool : input.lastStepToolNames.some(isHeavyOrchestrationTool)) {
    return heavy('heavy-orchestration-synthesis', preset === 'super-agent' ? escalateToMax : (escalateToMax || input.turnErrorCount >= 1))
  }
  if (preset === 'super-agent' && (hasCodeFence || hasFileOrSymbolPath || trimmed.length >= 240)) return heavy('super-agent-technical-escalation')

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
 * Returns `undefined` for single-level models, binary-thinking models (`off`/`none` + 1 active level),
 * or sessions pinned to thinking-off so `enable_thinking` polarity never flips mid-session.
 *
 * @param tier - Classified complexity tier.
 * @param escalateToMax - Whether severe heavy signals permit `'max'` escalation.
 * @param modelInfo - Exact resolved model capabilities from `ctx.llm.resolveModelInfo`.
 * @param baselineEffort - Session baseline effort captured prior to router overrides.
 * @param config - Resolved adaptive-routing configuration.
 * @returns Validated effort ID advertised by `modelInfo`, or `undefined` to leave untouched.
 */
export function resolveEffortForTier(
  tier: StepComplexityTier,
  escalateToMax: boolean,
  modelInfo: Readonly<LlmResolvedModelInfo>,
  baselineEffort: ReasoningEffortId | undefined,
  config: Pick<
    ResolvedAdaptiveRoutingConfig,
    'enableCapabilityElevation' | 'lightEffortOrder' | 'mediumEffortOrder' | 'heavyEffortOrder'
  >,
): ReasoningEffortId | undefined {
  const efforts = modelInfo.reasoning?.efforts
  if (efforts === undefined || efforts.length <= 1) return undefined
  const hasOffEffort = efforts.some(effort => OFF_EFFORT_IDS.has(effort.id))
  const pool = hasOffEffort ? efforts.filter(effort => !OFF_EFFORT_IDS.has(effort.id)) : efforts
  if (hasOffEffort && pool.length <= 1) return undefined
  const effectiveBaseline = baselineEffort ?? modelInfo.reasoning?.defaultEffort
  if (hasOffEffort && effectiveBaseline !== undefined && OFF_EFFORT_IDS.has(effectiveBaseline)) return undefined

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
    return findSupported(config.mediumEffortOrder) ?? safeDefault
  }
  if (!config.enableCapabilityElevation) {
    if (baselineEffort !== undefined && pool.some(effort => effort.id === baselineEffort)) return baselineEffort
    return findSupported(['high', 'medium']) ?? pool.at(-1)?.id
  }
  if (escalateToMax) return findSupported([...DEFAULT_MAX_EFFORT_ORDER, ...config.heavyEffortOrder]) ?? pool.at(-1)?.id
  return findSupported([...config.heavyEffortOrder, ...DEFAULT_MAX_EFFORT_ORDER]) ?? pool.at(-1)?.id
}

interface RouteKey {
  readonly provider: string
  readonly model: string
}

const routeKeySchema = zod.object({
  provider: zod.string(),
  model: zod.string(),
})

const adaptiveRoutingProjectionSchema = zod.object({
  route: routeKeySchema.nullable(),
  explicitUserEffort: zod.string().nullable(),
  explicitRoute: routeKeySchema.nullable(),
  lastHeaderRoute: routeKeySchema.nullable(),
  lastHeaderEffort: zod.string().nullable(),
  lastUserText: zod.string(),
  activeTurn: zod.number().int().nonnegative(),
  turnToolNames: zod.array(zod.string()),
  turnErrorCount: zod.number().int().nonnegative(),
  currentStepToolNames: zod.array(zod.string()),
  currentStepHadError: zod.boolean(),
  lastStepToolNames: zod.array(zod.string()),
  lastStepHadError: zod.boolean(),
  writeTargets: zod.array(zod.string()),
  healthyGuiStepCount: zod.number().int().nonnegative().default(0),
  consecutiveGuiErrors: zod.number().int().nonnegative().default(0),
  lastDefaultEffort: zod.string().nullable().default(null),
})

type AdaptiveRoutingProjectionState = zod.infer<typeof adaptiveRoutingProjectionSchema>

function initProjectionState(): AdaptiveRoutingProjectionState {
  return {
    route: null, explicitUserEffort: null, explicitRoute: null, lastDefaultEffort: null,
    lastHeaderRoute: null, lastHeaderEffort: null, lastUserText: '', activeTurn: 0,
    turnToolNames: [], turnErrorCount: 0, currentStepToolNames: [], currentStepHadError: false,
    lastStepToolNames: [], lastStepHadError: false, writeTargets: [], healthyGuiStepCount: 0, consecutiveGuiErrors: 0,
  }
}

function extractTextFromUserMessage(message: UserMessage): string {
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text.length > 0) parts.push(block.text)
  }
  return parts.join('\n')
}

function extractWritePath(toolName: string, rawArgs: string): string | undefined {
  if (toolName !== 'edit' && toolName !== 'write') return undefined
  try {
    const parsed: unknown = JSON.parse(rawArgs)
    if (!isRecord(parsed)) return undefined
    const candidate = parsed['path'] ?? parsed['file_path'] ?? parsed['filePath'] ?? parsed['targetFile']
    return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : undefined
  } catch {
    return undefined
  }
}

function parseModelSelectionEvent(event: SessionEvent): {
  readonly route: RouteKey
  readonly reasoningEffort: string | null
  readonly defaultEffort: string | null
} | undefined {
  if ((event.type as string) !== 'model/selection') return undefined
  const payload: unknown = (event as { readonly data?: unknown }).data
  if (!isRecord(payload)) return undefined
  const provider = payload['provider']
  const model = payload['model']
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  const effort = payload['reasoningEffort']
  const effortStr = typeof effort === 'string' && effort.length > 0 ? effort : null
  const isDefaultEffort = payload['effortSource'] === 'default'
  return {
    route: { provider, model },
    reasoningEffort: isDefaultEffort ? null : effortStr,
    defaultEffort: isDefaultEffort ? effortStr : null,
  }
}

function applyProjectionEvent(
  state: AdaptiveRoutingProjectionState,
  event: SessionEvent,
): AdaptiveRoutingProjectionState {
  const modelSelection = parseModelSelectionEvent(event)
  if (modelSelection !== undefined) {
    return {
      ...state,
      route: modelSelection.route,
      explicitUserEffort: modelSelection.reasoningEffort,
      explicitRoute: modelSelection.reasoningEffort === null ? null : modelSelection.route,
      lastDefaultEffort: modelSelection.defaultEffort,
    }
  }

  switch (event.type) {
    case 'request/header': {
      const cfg = event.data.header.config
      return {
        ...state,
        lastHeaderRoute: { provider: cfg.provider, model: cfg.model },
        lastHeaderEffort: cfg.reasoningEffort ?? null,
      }
    }
    case 'turn/start':
      return {
        ...state,
        activeTurn: event.data.turn,
        lastUserText: '',
        turnToolNames: [],
        turnErrorCount: 0,
        currentStepToolNames: [],
        currentStepHadError: false,
        lastStepToolNames: [],
        lastStepHadError: false,
        writeTargets: [],
        healthyGuiStepCount: 0,
        consecutiveGuiErrors: 0,
      }
    case 'user/message': {
      const kind = event.data.source.kind
      const text = extractTextFromUserMessage(event.data).trim()
      if (text.length === 0 || text === state.lastUserText) return state
      if (kind === 'user') return { ...state, lastUserText: text }
      if (!INTERNAL_INJECTED_MESSAGE_SOURCES.has(kind) && state.lastUserText.length === 0) {
        return { ...state, lastUserText: text }
      }
      return state
    }
    case 'tool/call': {
      const target = extractWritePath(event.data.name, event.data.arguments)
      const nextTargets = target !== undefined && !state.writeTargets.includes(target)
        ? [...state.writeTargets, target]
        : state.writeTargets
      return {
        ...state,
        turnToolNames: [...state.turnToolNames, event.data.name],
        currentStepToolNames: [...state.currentStepToolNames, event.data.name],
        writeTargets: nextTargets,
      }
    }
    case 'tool/result':
      if (!event.data.message.isError) return state
      return {
        ...state,
        turnErrorCount: state.turnErrorCount + 1,
        currentStepHadError: true,
      }
    case 'step/end': {
      const stepHadOnlyGuiTools = state.currentStepToolNames.length > 0
        && state.currentStepToolNames.every(isGuiAutomationToolName)
      const stepHadAnyGuiTool = state.currentStepToolNames.some(isGuiAutomationToolName)
      const healthyGuiStepCount = stepHadOnlyGuiTools && !state.currentStepHadError
        ? state.healthyGuiStepCount + 1
        : state.healthyGuiStepCount
      const consecutiveGuiErrors = !state.currentStepHadError
        ? 0
        : stepHadAnyGuiTool
          ? state.consecutiveGuiErrors + 1
          : state.consecutiveGuiErrors
      return {
        ...state,
        lastStepToolNames: state.currentStepToolNames,
        lastStepHadError: state.currentStepHadError,
        currentStepToolNames: [],
        currentStepHadError: false,
        healthyGuiStepCount,
        consecutiveGuiErrors,
      }
    }
    default:
      return state
  }
}

interface ModelSelectionSnapshot {
  readonly lastUsed: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
    readonly effortSource?: string
  } | null
  readonly pending: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
    readonly effortSource?: string
  } | null
}

interface SessionProjectionsService {
  register?(definition: {
    readonly key: string
    readonly stateVersion: number
    readonly stateSchema: zod.ZodType<AdaptiveRoutingProjectionState>
    readonly init: () => AdaptiveRoutingProjectionState
    readonly apply: (state: AdaptiveRoutingProjectionState, event: SessionEvent) => AdaptiveRoutingProjectionState
  }): () => void
  stateOf?(session: Session, key: string): unknown
}

interface DynamicInjector {
  inject(deps: readonly string[], callback: (scoped: Context) => void): unknown
}

function readSessionProjectionState(ctx: Context, session: Session, key: string): unknown {
  const projections = getOptionalService(ctx, 'sessionProjections')
  if (!isRecord(projections)) return undefined
  const reader = projections as SessionProjectionsService
  if (typeof reader.stateOf !== 'function') return undefined
  return reader.stateOf(session, key)
}

function readModelSelectionProjection(ctx: Context, session: Session): ModelSelectionSnapshot | undefined {
  const raw = readSessionProjectionState(ctx, session, 'modelSelection')
  if (!isRecord(raw)) return undefined
  const parseEntry = (entry: unknown) => {
    if (!isRecord(entry) || typeof entry['provider'] !== 'string' || typeof entry['model'] !== 'string') return null
    const effort = entry['reasoningEffort'], effortSource = entry['effortSource']
    return {
      provider: entry['provider'], model: entry['model'],
      ...pickDefined({
        reasoningEffort: typeof effort === 'string' && effort.length > 0 ? effort : undefined,
        effortSource: typeof effortSource === 'string' && effortSource.length > 0 ? effortSource : undefined,
      }),
    }
  }
  return { lastUsed: parseEntry(raw['lastUsed']), pending: parseEntry(raw['pending']) }
}

function readAdaptiveProjection(ctx: Context, session: Session): AdaptiveRoutingProjectionState | undefined {
  const raw = readSessionProjectionState(ctx, session, ADAPTIVE_ROUTING_PROJECTION_KEY)
  if (!isRecord(raw)) return undefined
  const parsed = adaptiveRoutingProjectionSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

interface PlanModeGuardLookup {
  isRestricted?(agent: Agent): boolean
}

interface PresetServiceLookup {
  serviceFor?(agent: Agent, name: string): unknown
  composedPreset?(targetCtx: Context): unknown
}

function normalizeNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function readAgentPresetsComposed(ctx: Context, agentCtx: Context): string | undefined {
  const presets = getOptionalService(ctx, 'agentPresets')
  if (!isRecord(presets)) return undefined
  const presetLookup: PresetServiceLookup = presets
  if (typeof presetLookup.composedPreset !== 'function') return undefined
  return normalizeNonEmptyString(presetLookup.composedPreset(agentCtx))
}

function readAgentPresetProjection(ctx: Context, session: Session): string | undefined {
  return normalizeNonEmptyString(readSessionProjectionState(ctx, session, 'agentPreset'))
}

function resolveAgentPreset(ctx: Context, agent: Agent, fallbackAgentPreset: string | undefined): string | undefined {
  return readAgentPresetsComposed(ctx, agent.ctx)
    ?? readAgentPresetProjection(ctx, agent.session)
    ?? fallbackAgentPreset
    ?? normalizeNonEmptyString(agent.session.header.agentPreset)
}

function checkPlanModeRestricted(candidate: unknown, agent: Agent): boolean {
  if (!isRecord(candidate)) return false
  const plan: PlanModeGuardLookup = candidate
  return typeof plan.isRestricted === 'function' && plan.isRestricted(agent)
}

function readPlanModeActive(ctx: Context, agent: Agent, fallbackPlanActive: boolean): boolean {
  const presets = getOptionalService(agent.ctx, 'agentPresets')
  if (isRecord(presets)) {
    const presetLookup: PresetServiceLookup = presets
    if (typeof presetLookup.serviceFor === 'function'
      && checkPlanModeRestricted(presetLookup.serviceFor(agent, 'planMode'), agent)) {
      return true
    }
  }
  if (checkPlanModeRestricted(getOptionalService(agent.ctx, 'planMode'), agent)) return true
  if (checkPlanModeRestricted(getOptionalService(ctx, 'planMode'), agent)) return true

  const raw = readSessionProjectionState(ctx, agent.session, 'plan')
  if (isRecord(raw)) {
    if (
      raw['active'] === true
      || raw['wanted'] === true
      || raw['ownActive'] === true
      || raw['ownWanted'] === true
    ) {
      return true
    }
    const running = raw['running']
    return isRecord(running) && running['wanted'] === true
  }
  return fallbackPlanActive
}

function readActiveGoal(ctx: Context, agent: Agent, fallbackGoalActive: boolean): boolean {
  const raw = readSessionProjectionState(ctx, agent.session, 'goal')
  if (isRecord(raw)) {
    const current = raw['current']
    if (current === null) return false
    if (isRecord(current)) {
      return current['phase'] === 'active'
    }
  }
  return fallbackGoalActive
}

interface ToolDeferralStatsLookup { getToolCallStats?(agent: Agent): unknown }

function readNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
}

function readToolCallFailureStreak(ctx: Context, agent: Agent): number {
  const candidate = getOptionalService(agent.ctx, 'avenloToolDeferral') ?? getOptionalService(ctx, 'avenloToolDeferral')
  if (!isRecord(candidate)) return 0
  const lookup: ToolDeferralStatsLookup = candidate
  if (typeof lookup.getToolCallStats !== 'function') return 0
  const raw = lookup.getToolCallStats(agent)
  if (!isRecord(raw)) return 0
  if (typeof raw['consecutiveSchemaOrUnknownErrors'] === 'number') {
    return readNonNegativeInt(raw['consecutiveSchemaOrUnknownErrors'])
  }
  const byKind = raw['byErrorKind']
  if (!isRecord(byKind)) return 0
  const protocolErrors = readNonNegativeInt(byKind['invalid_args'])
    + readNonNegativeInt(byKind['malformed_json'])
    + readNonNegativeInt(byKind['unknown_tool'])
  if (protocolErrors === 0) return 0
  const unresolved = Math.max(0, readNonNegativeInt(raw['recoveryOpportunities']) - readNonNegativeInt(raw['selfHealedRecoveries']))
  return unresolved > 0 ? Math.min(protocolErrors, unresolved) : 0
}

interface SessionRuntimeState {
  route?: RouteKey | undefined
  baselineCaptured: boolean
  baselineEffort?: ReasoningEffortId | undefined
  lastRoutedEffort?: ReasoningEffortId | undefined
  pendingUserText?: { readonly turn: number; readonly text: string; readonly isUser: boolean } | undefined
  fallbackPlanActive: boolean
  fallbackGoalActive: boolean
  fallbackAgentPreset?: string | undefined
  fallbackProjection: AdaptiveRoutingProjectionState
}

function createInitialRuntimeState(): SessionRuntimeState {
  return {
    baselineCaptured: false,
    fallbackPlanActive: false,
    fallbackGoalActive: false,
    fallbackProjection: initProjectionState(),
  }
}

function applyFallbackLifecycleFlags(runtime: SessionRuntimeState, event: SessionEvent): void {
  const eventType = event.type as string
  const eventData: unknown = event.data
  if (eventType === 'plan/mode') {
    if (isRecord(eventData) && typeof eventData['active'] === 'boolean') runtime.fallbackPlanActive = eventData['active']
  } else if (eventType === 'command/run' && isRecord(eventData) && eventData['name'] === 'plan') {
    const args = typeof eventData['args'] === 'string' ? eventData['args'] : ''
    runtime.fallbackPlanActive = args.trim().toLowerCase() !== 'off'
  } else if (eventType === 'goal/change' && isRecord(eventData)) {
    const action = typeof eventData['action'] === 'string' ? eventData['action'] : ''
    const phase = typeof eventData['phase'] === 'string' ? eventData['phase'] : ''
    if (action === 'clear' || phase === 'complete' || phase === 'paused' || phase === 'blocked') runtime.fallbackGoalActive = false
    else if (phase === 'active' || action === 'create' || action === 'resume') runtime.fallbackGoalActive = true
  } else if (eventType === 'agent-preset/selected') {
    const selected = isRecord(eventData) ? normalizeNonEmptyString(eventData['agentPreset']) : undefined
    if (selected !== undefined) runtime.fallbackAgentPreset = selected
  }
}

function sameRoute(left: RouteKey | null | undefined, right: RouteKey): boolean {
  return left !== null && left !== undefined && left.provider === right.provider && left.model === right.model
}

/**
 * Install KV-cache-safe bidirectional adaptive reasoning-effort routing on `ctx`.
 *
 * @param ctx - Host or test Cordis context providing `agents` and `llm`.
 * @param rawConfig - Optional plugin configuration overrides.
 */
export function apply(ctx: Context, rawConfig: Config = {}): void {
  const config = Config(rawConfig)
  const sessions = new Map<SessionId, SessionRuntimeState>()
  const modelInfoCache = new Map<string, Promise<LlmResolvedModelInfo | undefined>>()
  let hasLiveProjection = false

  const injector: DynamicInjector = ctx
  injector.inject(['sessionProjections'], (scoped) => {
    const projections = getOptionalService(scoped, 'sessionProjections')
    if (typeof projections !== 'object' || projections === null) return
    const service = projections as SessionProjectionsService
    if (typeof service.register !== 'function') return
    const unregister = service.register({
      key: ADAPTIVE_ROUTING_PROJECTION_KEY,
      stateVersion: 3,
      stateSchema: adaptiveRoutingProjectionSchema,
      init: initProjectionState,
      apply: applyProjectionEvent,
    })
    hasLiveProjection = true
    scoped.effect(() => () => {
      hasLiveProjection = false
      unregister()
    })
  })

  const touchRuntimeState = (sessionId: SessionId): SessionRuntimeState => {
    const state = sessions.get(sessionId) ?? createInitialRuntimeState()
    lruSet(sessions, sessionId, state, MAX_TRACKED_SESSIONS)
    return state
  }

  const isEligibleAgent = (agent: Agent): boolean => {
    if (!config.rootAgentsOnly) return true
    if (agent.session.header.origin === 'subagent') return false
    const agents = ctx.get('agents')
    if (agents === undefined) return false
    return agents.roots().includes(agent)
  }

  const resolveCachedModelInfo = async (
    provider: string,
    model: string,
    signal: AbortSignal,
  ): Promise<LlmResolvedModelInfo | undefined> => {
    signal.throwIfAborted()
    const cacheKey = `${provider}\0${model}`
    let pending = modelInfoCache.get(cacheKey)
    if (pending === undefined) {
      pending = ctx.llm.resolveModelInfo(provider, model).catch((error: unknown) => {
        modelInfoCache.delete(cacheKey)
        if (error instanceof LlmError && (error.code === 'NO_ADAPTER' || error.code === 'UNKNOWN_MODEL')) {
          return undefined
        }
        throw error
      })
      modelInfoCache.set(cacheKey, pending)
    }
    const resolved = await pending
    signal.throwIfAborted()
    return resolved
  }

  ctx.on('llm/adapters-updated', () => {
    modelInfoCache.clear()
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    sessions.delete(agent.session.id)
  }, { global: true })

  ctx.on('session/disposed', (session) => {
    sessions.delete(session.id)
  }, { global: true })

  ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
    if (!config.enabled || !isEligibleAgent(agent)) return
    const text = extractTextFromUserMessage(message).trim()
    const isUser = message.source.kind === 'user'
    const runtime = touchRuntimeState(agent.session.id)
    if (isUser) {
      if (text.length > 0) runtime.pendingUserText = { turn, text, isUser: true }
    } else if (runtime.pendingUserText?.turn !== turn || !runtime.pendingUserText.isUser) {
      runtime.pendingUserText = { turn, text, isUser: false }
    }
  }, { global: true })

  ctx.on('agent/pre-step', async ({ agent, messages, turn, step }, next) => {
    const decision = await next()
    if (!config.enabled || decision.kind !== 'enter' || !isEligibleAgent(agent)) return decision
    const userMessages = decision.messages.filter(message => message.source.kind === 'user')
    if (userMessages.length > 0) {
      const combined = userMessages.map(extractTextFromUserMessage).filter(text => text.trim().length > 0).join('\n').trim()
      if (combined.length > 0) {
        touchRuntimeState(agent.session.id).pendingUserText = { turn, text: combined, isUser: true }
      }
    } else if (step === 1 && messages.length > 0) {
      const combined = messages.map(extractTextFromUserMessage).filter(text => text.trim().length > 0).join('\n').trim()
      const runtime = touchRuntimeState(agent.session.id)
      if (runtime.pendingUserText?.turn !== turn || !runtime.pendingUserText.isUser) {
        runtime.pendingUserText = { turn, text: combined, isUser: false }
      }
    }
    return decision
  }, { prepend: true, global: true })

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 'turn/end') {
      const runtime = sessions.get(session.id)
      if (runtime?.pendingUserText?.turn === event.data.turn) runtime.pendingUserText = undefined
    }
    const eventType: string = event.type
    const existing = sessions.get(session.id)
    const runtime = existing ?? createInitialRuntimeState()
    applyFallbackLifecycleFlags(runtime, event)
    if (!hasLiveProjection) {
      runtime.fallbackProjection = applyProjectionEvent(runtime.fallbackProjection, event)
    }
    if (existing !== undefined || !hasLiveProjection
      || eventType === 'plan/mode' || eventType === 'command/run'
      || eventType === 'goal/change' || eventType === 'agent-preset/selected') {
      lruSet(sessions, session.id, runtime, MAX_TRACKED_SESSIONS)
    }
  }, { global: true })

  ctx.on('agent/request', async ({ agent, turn, step, signal }, next): Promise<LlmCallConfig> => {
    const baseConfig = await next()
    signal.throwIfAborted()
    if (!config.enabled || !isEligibleAgent(agent)) return baseConfig
    if (!baseConfig.provider || !baseConfig.model) return baseConfig
    // Skip transient ephemeral requests (`tryGenerateEphemeral` invokes `prepareRequest(lastTurn, 0)` while idle).
    if (step < 0 || turn <= 0 || (step === 0 && agent.status === 'idle')) return baseConfig

    const runtime = touchRuntimeState(agent.session.id)
    const activeRoute: RouteKey = { provider: baseConfig.provider, model: baseConfig.model }
    if (!sameRoute(runtime.route, activeRoute)) {
      runtime.route = activeRoute
      runtime.baselineCaptured = false
      runtime.baselineEffort = undefined
      runtime.lastRoutedEffort = undefined
    }

    const projected = (hasLiveProjection ? readAdaptiveProjection(ctx, agent.session) : undefined)
      ?? runtime.fallbackProjection

    if (config.preserveExplicitEffort) {
      const pending = readModelSelectionProjection(ctx, agent.session)?.pending
      const pendingMatches = pending != null && pending.provider === baseConfig.provider
        && pending.model === baseConfig.model && pending.reasoningEffort !== undefined
      const isPendingExplicit = pendingMatches && pending.effortSource !== 'default' && (
        pending.effortSource === 'explicit' || projected.explicitUserEffort !== null
        || !sameRoute(projected.route, activeRoute) || pending.reasoningEffort !== projected.lastDefaultEffort
      )
      if (isPendingExplicit) return baseConfig
      if (projected.explicitUserEffort !== null && sameRoute(projected.explicitRoute, activeRoute)) return baseConfig
      if (
        runtime.lastRoutedEffort !== undefined
        && baseConfig.reasoningEffort !== undefined
        && baseConfig.reasoningEffort !== runtime.lastRoutedEffort
        && (!runtime.baselineCaptured || baseConfig.reasoningEffort !== runtime.baselineEffort)
      ) {
        return baseConfig
      }
    }

    const modelInfo = await resolveCachedModelInfo(baseConfig.provider, baseConfig.model, signal)
    if (modelInfo?.reasoning === undefined || modelInfo.reasoning.efforts.length <= 1) {
      return baseConfig
    }

    if (!runtime.baselineCaptured) {
      runtime.baselineCaptured = true
      const sessionHeaderCfg = typeof agent.session.requestHeader === 'function'
        ? agent.session.requestHeader()?.config
        : undefined
      const sessionHeaderRoute = sessionHeaderCfg !== undefined
        ? { provider: sessionHeaderCfg.provider, model: sessionHeaderCfg.model }
        : undefined
      const priorHeaderEffort = sameRoute(projected.lastHeaderRoute, activeRoute)
        ? projected.lastHeaderEffort
        : (sameRoute(sessionHeaderRoute, activeRoute) ? sessionHeaderCfg?.reasoningEffort : undefined)
      const hadPriorHeaderOnRoute = sameRoute(projected.lastHeaderRoute, activeRoute)
        || sameRoute(sessionHeaderRoute, activeRoute)
      runtime.baselineEffort = priorHeaderEffort != null && OFF_EFFORT_IDS.has(priorHeaderEffort)
        ? ReasoningEffortId(priorHeaderEffort)
        : hadPriorHeaderOnRoute
          ? modelInfo.reasoning.defaultEffort
          : (baseConfig.reasoningEffort ?? modelInfo.reasoning.defaultEffort)
    }

    const inActiveProjectedTurn = projected.activeTurn === turn
    const userText = runtime.pendingUserText?.turn === turn
      ? runtime.pendingUserText.text
      : (inActiveProjectedTurn ? projected.lastUserText : '')

    const planModeActive = readPlanModeActive(ctx, agent, runtime.fallbackPlanActive)
    const activeGoal = readActiveGoal(ctx, agent, runtime.fallbackGoalActive)
    const agentPreset = resolveAgentPreset(ctx, agent, runtime.fallbackAgentPreset)
    const toolCallFailureStreak = readToolCallFailureStreak(ctx, agent)

    const classification = classifyStepComplexity({
      userText,
      step,
      turnToolNames: inActiveProjectedTurn ? projected.turnToolNames : [],
      turnErrorCount: inActiveProjectedTurn ? projected.turnErrorCount : 0,
      lastStepToolNames: inActiveProjectedTurn ? projected.lastStepToolNames : [],
      lastStepHadError: inActiveProjectedTurn ? projected.lastStepHadError : false,
      distinctWriteTargets: inActiveProjectedTurn ? projected.writeTargets.length : 0,
      planModeActive,
      activeGoal,
      agentPreset,
      healthyGuiStepCount: inActiveProjectedTurn ? projected.healthyGuiStepCount : 0,
      consecutiveGuiErrors: inActiveProjectedTurn ? projected.consecutiveGuiErrors : 0,
      toolCallFailureStreak,
    })

    const chosenEffort = resolveEffortForTier(
      classification.tier,
      classification.escalateToMax,
      modelInfo,
      runtime.baselineEffort,
      config,
    )
    if (chosenEffort === undefined) return baseConfig

    runtime.lastRoutedEffort = chosenEffort
    if (baseConfig.reasoningEffort === chosenEffort) return baseConfig
    return {
      ...baseConfig,
      reasoningEffort: chosenEffort,
    }
  }, { prepend: true, global: true })

  ctx.effect(() => () => {
    sessions.clear()
    modelInfoCache.clear()
  })
}

/** Cordis plugin definition for `@deepseek-ai/dsh-avenlo-companion/adaptive-routing`. */
export default { name, inject, Config, apply }
