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

/** Cordis plugin name for main-session adaptive reasoning-effort routing. */
export const name = 'avenlo-adaptive-routing'

/** Required host services injected before registering the adaptive routing hooks. */
export const inject = ['agents', 'llm']

/** Host-only session-projection key folded over `0 .. session.seq - 1` (including resumed seeds). */
const ADAPTIVE_ROUTING_PROJECTION_KEY = 'avenloAdaptiveRouting'

/** Default reasoning-effort preference order for `'light'` steps (5-level -> `'low'`, 2-level -> `'off'`). */
const DEFAULT_LIGHT_EFFORT_ORDER: readonly string[] = ['low', 'minimal', 'off']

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
  'read',
  'glob',
  'grep',
  'ls',
  'list_dir',
  'read_image',
  'avenlo_tools_search',
  'avenlo_memory_search',
  'avenlo_memory_recent',
  'avenlo_kb_search',
  'avenlo_kb_outline',
  'avenlo_kb_read',
  'avenlo_graph_read',
  'todo_write',
  'avenlo_pet_action',
  'avenlo_pet_status',
  'avenlo_companion_status',
  'list_agents',
  'job_list',
  'job_output',
  'web_search',
])

const HEAVY_ORCHESTRATION_TOOLS: ReadonlySet<string> = new Set([
  'subagent',
  'subagent_fork',
  'workflow',
  'workflow_run',
  'tool_workflow',
  'avenlo_readonly_ptc',
  'avenlo_observe_ptc',
])

const MINIMAL_EXTRA_LIGHT_TOOLS: ReadonlySet<string> = new Set(['pwsh', 'bash'])
const CORDIS_INSPECT_TOOLS: ReadonlySet<string> = new Set(['cordis_inspect_list', 'cordis_inspect_query'])
const CORDIS_PATH_HINT_RE = /(?:cordis|patch\.yml)/iu
const GUI_AUTOMATION_TOOL_PREFIXES: readonly string[] = [
  'avenlo_observe_',
  'avenlo_browser_',
  'avenlo_cua_',
  'browser_',
  'cua_',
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
  const trimmed = preset?.trim()
  if (
    trimmed === 'minimal'
    || trimmed === 'super-agent'
    || trimmed === 'ptc'
    || trimmed === 'cordis'
  ) {
    return trimmed
  }
  return 'standard'
}

function isLightweightToolName(toolName: string): boolean {
  return LIGHTWEIGHT_TOOLS.has(toolName)
}

function isMinimalLightToolName(toolName: string): boolean {
  return LIGHTWEIGHT_TOOLS.has(toolName) || MINIMAL_EXTRA_LIGHT_TOOLS.has(toolName)
}

function isPtcLightToolName(toolName: string): boolean {
  return LIGHTWEIGHT_TOOLS.has(toolName) || toolName === 'run_code'
}

function isCordisInspectToolName(toolName: string): boolean {
  return CORDIS_INSPECT_TOOLS.has(toolName)
}

function isHeavyOrchestrationTool(toolName: string): boolean {
  if (HEAVY_ORCHESTRATION_TOOLS.has(toolName)) return true
  return toolName.startsWith('workflow_') || toolName.startsWith('goal_')
}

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
  const trimmed = input.userText.trim()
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
    input.lastStepHadError
      && input.lastStepToolNames.length > 0
      && input.lastStepToolNames.every(isGuiAutomationToolName)
      ? input.turnErrorCount
      : 0
  )
  const guiEscalationTriggered = input.guiEscalated === true || consecutiveGuiErrors >= 2
  const guiCallsInTurn = input.turnToolNames.filter(isGuiAutomationToolName).length
  const rawHealthyGuiSteps = input.healthyGuiStepCount
    ?? (!input.lastStepHadError && input.turnErrorCount === 0
      ? Math.min(Math.max(0, input.step - 1), guiCallsInTurn)
      : 0)
  const healthyGuiSteps = guiEscalationTriggered
    ? 0
    : Math.min(Math.max(0, input.step - 1), Math.max(0, rawHealthyGuiSteps))
  const isGuiTurn = guiCallsInTurn > 0 || input.lastStepToolNames.some(isGuiAutomationToolName)
  const searchSetupSteps = isGuiTurn && !guiEscalationTriggered && !input.lastStepHadError && input.turnErrorCount === 0
    ? input.turnToolNames.filter(toolName => toolName === 'avenlo_tools_search').length
    : 0
  const effectiveStep = Math.max(1, input.step - healthyGuiSteps - searchSetupSteps)

  let escalateToMax: boolean
  if (preset === 'minimal') {
    escalateToMax = input.turnErrorCount >= 2
      || input.distinctWriteTargets >= 3
      || effectiveStep >= 8
      || hasDeepArch
  } else if (preset === 'super-agent') {
    escalateToMax = input.turnErrorCount >= 2
      || input.distinctWriteTargets >= 2
      || effectiveStep >= 4
      || hasDeepArch
      || (hasAnyOrchestrationTool && input.step >= 3)
      || (hasStackTrace && input.turnErrorCount >= 1)
  } else {
    escalateToMax = input.turnErrorCount >= 2
      || input.distinctWriteTargets >= 3
      || effectiveStep >= 6
      || hasDeepArch
      || (hasStackTrace && (input.turnErrorCount >= 1 || effectiveStep >= 4))
  }

  if (input.turnErrorCount >= 2) {
    return { tier: 'heavy', escalateToMax: true, reason: 'repeated-tool-errors' }
  }
  if (consecutiveGuiErrors >= 2) {
    return { tier: 'heavy', escalateToMax: true, reason: 'consecutive-gui-errors' }
  }
  if (preset === 'super-agent' && input.turnErrorCount >= 1) {
    return { tier: 'heavy', escalateToMax, reason: 'super-agent-tool-error' }
  }
  if (input.lastStepHadError) {
    return {
      tier: 'heavy',
      escalateToMax,
      reason: 'last-step-tool-error',
    }
  }
  const writeTargetThreshold = preset === 'minimal' ? 3 : preset === 'super-agent' ? 1 : 2
  if (input.distinctWriteTargets >= writeTargetThreshold) {
    return {
      tier: 'heavy',
      escalateToMax,
      reason: 'multi-file-edit',
    }
  }
  const deepStepThreshold = preset === 'minimal' ? 7 : preset === 'super-agent' ? 3 : 5
  if (effectiveStep >= deepStepThreshold) {
    return {
      tier: 'heavy',
      escalateToMax,
      reason: 'deep-multi-step',
    }
  }
  if (hasStackTrace) {
    return {
      tier: 'heavy',
      escalateToMax,
      reason: 'stack-trace-or-error',
    }
  }
  if (hasDeepArch) {
    return { tier: 'heavy', escalateToMax: true, reason: 'deep-architecture-prompt' }
  }
  if (input.planModeActive === true) {
    return {
      tier: 'heavy',
      escalateToMax: preset === 'minimal' ? escalateToMax : (escalateToMax || input.step >= 3 || trimmed.length >= 240),
      reason: 'plan-mode-active',
    }
  }

  // Error-free routine GUI continuation steps stay 'light' ('low' thinking effort),
  // shielded from false HEAVY_ENGINEERING_KEYWORD_RE ('修改'/'优化'/'报错') hijacks.
  // (`input.lastStepHadError` is already guaranteed `false` by the earlier guard.)
  if (
    !isInitialStep
    && consecutiveGuiErrors === 0
    && input.turnErrorCount === 0
    && !guiEscalationTriggered
    && input.distinctWriteTargets === 0
    && input.lastStepToolNames.length > 0
    && input.lastStepToolNames.every(isGuiAutomationToolName)
  ) {
    return { tier: 'light', escalateToMax: false, reason: 'routine-gui-continuation' }
  }

  if (hasHeavyEngineering) {
    return {
      tier: 'heavy',
      escalateToMax,
      reason: 'heavy-engineering-prompt',
    }
  }

  if (
    isInitialStep
    && !hasCodeFence
    && !hasFileOrSymbolPath
    && !hasHighStakesDecision
    && !hasHighValuePlainIntent
    && input.activeGoal !== true
    && !hasAnyOrchestrationTool
    && (GREETING_OR_COMPANION_RE.test(trimmed) || (trimmed.length <= 160 && COMPANION_PHRASE_RE.test(trimmed)))
  ) {
    return { tier: 'light', escalateToMax: false, reason: 'companionship-or-greeting' }
  }

  if (preset !== 'minimal' && hasHighStakesDecision) {
    return {
      tier: 'heavy',
      escalateToMax: preset === 'super-agent' ? true : escalateToMax,
      reason: 'high-stakes-decision-or-critique',
    }
  }
  if (preset === 'super-agent' && hasHighValuePlainIntent) {
    return {
      tier: 'heavy',
      escalateToMax,
      reason: 'super-agent-high-value-plain-prompt',
    }
  }

  if (preset === 'super-agent' ? hasAnyOrchestrationTool : input.lastStepToolNames.some(isHeavyOrchestrationTool)) {
    return {
      tier: 'heavy',
      escalateToMax: preset === 'super-agent' ? escalateToMax : (escalateToMax || input.turnErrorCount >= 1),
      reason: 'heavy-orchestration-synthesis',
    }
  }
  if (preset === 'super-agent' && (hasCodeFence || hasFileOrSymbolPath || trimmed.length >= 240)) {
    return { tier: 'heavy', escalateToMax, reason: 'super-agent-technical-escalation' }
  }

  const promptTier = classifyInitialUserPromptTier(trimmed)

  if (preset === 'ptc' && hasCodeFence && trimmed.length >= 450) {
    return { tier: 'heavy', escalateToMax, reason: 'ptc-dense-code-prompt' }
  }
  if (
    preset === 'ptc'
    && promptTier !== 'light'
    && input.lastStepToolNames.includes('run_code')
    && (input.step >= 4 || input.turnToolNames.length >= 2)
  ) {
    return { tier: 'heavy', escalateToMax, reason: 'ptc-batch-processing' }
  }
  if (preset === 'cordis') {
    const hasCordisInspectTool = input.turnToolNames.some(isCordisInspectToolName)
      || input.lastStepToolNames.some(isCordisInspectToolName)
    const hasCordisFilePath = hasFileOrSymbolPath && CORDIS_PATH_HINT_RE.test(trimmed)
    const hasMultiTargetWiring = hasCordisInspectTool
      && input.turnToolNames.includes('edit')
      && input.turnToolNames.includes('write')
    if ((input.step >= 4 && (hasCordisInspectTool || hasCordisFilePath)) || hasMultiTargetWiring) {
      return { tier: 'heavy', escalateToMax, reason: 'cordis-plugin-authoring' }
    }
  }

  const denseTechnicalThreshold = preset === 'minimal' ? 1200 : 600
  if (trimmed.length >= denseTechnicalThreshold && (hasCodeFence || hasFileOrSymbolPath)) {
    return { tier: 'heavy', escalateToMax, reason: 'dense-technical-prompt' }
  }

  if (preset === 'minimal') {
    if (input.activeGoal === true) {
      return { tier: 'medium', escalateToMax: false, reason: 'active-goal-floor' }
    }
    if (input.turnErrorCount === 0 && input.distinctWriteTargets <= 1 && trimmed.length <= 280) {
      if (isInitialStep) {
        return {
          tier: 'light',
          escalateToMax: false,
          reason: promptTier === 'light' ? 'short-qa-or-chat' : 'minimal-shell-task',
        }
      }
      const stepTools = input.lastStepToolNames.length > 0 ? input.lastStepToolNames : input.turnToolNames
      if (
        input.step <= 5
        && stepTools.length > 0
        && stepTools.every(isMinimalLightToolName)
        && input.turnToolNames.every(isMinimalLightToolName)
      ) {
        return { tier: 'light', escalateToMax: false, reason: 'minimal-shell-continuation' }
      }
    }
    return { tier: 'medium', escalateToMax: false, reason: 'minimal-moderate-task' }
  }

  if (!isInitialStep && input.turnErrorCount === 0 && input.distinctWriteTargets === 0) {
    const stepTools = input.lastStepToolNames.length > 0 ? input.lastStepToolNames : input.turnToolNames
    if (promptTier === 'light' && stepTools.length > 0) {
      if (stepTools.every(isLightweightToolName)) {
        if (input.activeGoal === true) {
          return { tier: 'medium', escalateToMax: false, reason: 'active-goal-floor' }
        }
        return { tier: 'light', escalateToMax: false, reason: 'lightweight-tool-continuation' }
      }
      if (
        preset === 'ptc'
        && input.step <= 2
        && stepTools.every(isPtcLightToolName)
        && input.turnToolNames.every(isPtcLightToolName)
      ) {
        if (input.activeGoal === true) {
          return { tier: 'medium', escalateToMax: false, reason: 'active-goal-floor' }
        }
        return { tier: 'light', escalateToMax: false, reason: 'ptc-light-continuation' }
      }
    }
    return { tier: 'medium', escalateToMax: false, reason: 'read-then-edit-or-synthesis' }
  }

  if (isInitialStep && promptTier === 'light') {
    if (input.activeGoal === true) {
      return { tier: 'medium', escalateToMax: false, reason: 'active-goal-floor' }
    }
    return { tier: 'light', escalateToMax: false, reason: 'short-qa-or-chat' }
  }

  return { tier: 'medium', escalateToMax: false, reason: 'standard-task' }
}

/**
 * Pick the concrete adapter-supported {@link ReasoningEffortId} for a classified tier.
 * Returns `undefined` when the model exposes zero or one reasoning level (no-op).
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

  const findSupported = (candidates: readonly string[]): ReasoningEffortId | undefined => {
    for (const candidate of candidates) {
      const match = efforts.find(effort => effort.id === candidate)
      if (match !== undefined) return match.id
    }
    return undefined
  }

  if (tier === 'light') {
    return findSupported(config.lightEffortOrder) ?? efforts[0]?.id
  }

  if (tier === 'medium') {
    if (baselineEffort !== undefined && efforts.some(effort => effort.id === baselineEffort)) {
      return baselineEffort
    }
    return findSupported(config.mediumEffortOrder) ?? modelInfo.reasoning?.defaultEffort
  }

  if (!config.enableCapabilityElevation) {
    if (baselineEffort !== undefined && efforts.some(effort => effort.id === baselineEffort)) {
      return baselineEffort
    }
    return findSupported(['high', 'medium']) ?? efforts.at(-1)?.id
  }

  if (escalateToMax) {
    return findSupported([...DEFAULT_MAX_EFFORT_ORDER, ...config.heavyEffortOrder]) ?? efforts.at(-1)?.id
  }

  return findSupported([...config.heavyEffortOrder, ...DEFAULT_MAX_EFFORT_ORDER]) ?? efforts.at(-1)?.id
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
})

type AdaptiveRoutingProjectionState = zod.infer<typeof adaptiveRoutingProjectionSchema>

function initProjectionState(): AdaptiveRoutingProjectionState {
  return {
    route: null,
    explicitUserEffort: null,
    explicitRoute: null,
    lastHeaderRoute: null,
    lastHeaderEffort: null,
    lastUserText: '',
    activeTurn: 0,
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
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
    if (!isPlainRecord(parsed)) return undefined
    const candidate = parsed['path'] ?? parsed['file_path'] ?? parsed['filePath'] ?? parsed['targetFile']
    return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim() : undefined
  } catch {
    return undefined
  }
}

function parseModelSelectionEvent(event: SessionEvent): {
  readonly route: RouteKey
  readonly reasoningEffort: string | null
} | undefined {
  if ((event.type as string) !== 'model/selection') return undefined
  const payload: unknown = (event as { readonly data?: unknown }).data
  if (!isPlainRecord(payload)) return undefined
  const provider = payload['provider']
  const model = payload['model']
  if (typeof provider !== 'string' || typeof model !== 'string') return undefined
  const effort = payload['reasoningEffort']
  return {
    route: { provider, model },
    reasoningEffort: typeof effort === 'string' && effort.length > 0 ? effort : null,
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
      if (event.data.source.kind !== 'user') return state
      const text = extractTextFromUserMessage(event.data).trim()
      if (text.length === 0 || text === state.lastUserText) return state
      return {
        ...state,
        lastUserText: text,
      }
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
  } | null
  readonly pending: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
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

interface OptionalServiceLookup {
  get(name: string): unknown
}

interface DynamicInjector {
  inject(deps: readonly string[], callback: (scoped: Context) => void): unknown
}

function readSessionProjectionState(ctx: Context, session: Session, key: string): unknown {
  const lookup: OptionalServiceLookup = ctx
  const projections = lookup.get('sessionProjections')
  if (!isPlainRecord(projections)) return undefined
  const reader = projections as SessionProjectionsService
  if (typeof reader.stateOf !== 'function') return undefined
  return reader.stateOf(session, key)
}

function readModelSelectionProjection(ctx: Context, session: Session): ModelSelectionSnapshot | undefined {
  const raw = readSessionProjectionState(ctx, session, 'modelSelection')
  if (!isPlainRecord(raw)) return undefined
  const parseEntry = (entry: unknown) => {
    if (!isPlainRecord(entry)) return null
    if (typeof entry['provider'] !== 'string' || typeof entry['model'] !== 'string') return null
    const effort = entry['reasoningEffort']
    return {
      provider: entry['provider'],
      model: entry['model'],
      ...(typeof effort === 'string' && effort.length > 0 ? { reasoningEffort: effort } : {}),
    }
  }
  return {
    lastUsed: parseEntry(raw['lastUsed']),
    pending: parseEntry(raw['pending']),
  }
}

function readAdaptiveProjection(ctx: Context, session: Session): AdaptiveRoutingProjectionState | undefined {
  const raw = readSessionProjectionState(ctx, session, ADAPTIVE_ROUTING_PROJECTION_KEY)
  if (!isPlainRecord(raw)) return undefined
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
  const rootLookup: OptionalServiceLookup = ctx
  const presets = rootLookup.get('agentPresets')
  if (!isPlainRecord(presets)) return undefined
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
  if (!isPlainRecord(candidate)) return false
  const plan: PlanModeGuardLookup = candidate
  return typeof plan.isRestricted === 'function' && plan.isRestricted(agent)
}

function readPlanModeActive(ctx: Context, agent: Agent, fallbackPlanActive: boolean): boolean {
  const agentLookup: OptionalServiceLookup = agent.ctx
  const presets = agentLookup.get('agentPresets')
  if (isPlainRecord(presets)) {
    const presetLookup: PresetServiceLookup = presets
    if (typeof presetLookup.serviceFor === 'function'
      && checkPlanModeRestricted(presetLookup.serviceFor(agent, 'planMode'), agent)) {
      return true
    }
  }
  if (checkPlanModeRestricted(agentLookup.get('planMode'), agent)) return true
  const rootLookup: OptionalServiceLookup = ctx
  if (checkPlanModeRestricted(rootLookup.get('planMode'), agent)) return true

  const raw = readSessionProjectionState(ctx, agent.session, 'plan')
  if (isPlainRecord(raw)) {
    if (
      raw['active'] === true
      || raw['wanted'] === true
      || raw['ownActive'] === true
      || raw['ownWanted'] === true
    ) {
      return true
    }
    const running = raw['running']
    return isPlainRecord(running) && running['wanted'] === true
  }
  return fallbackPlanActive
}

function readActiveGoal(ctx: Context, agent: Agent, fallbackGoalActive: boolean): boolean {
  const raw = readSessionProjectionState(ctx, agent.session, 'goal')
  if (isPlainRecord(raw)) {
    const current = raw['current']
    if (current === null) return false
    if (isPlainRecord(current)) {
      return current['phase'] === 'active'
    }
  }
  return fallbackGoalActive
}

interface SessionRuntimeState {
  route?: RouteKey | undefined
  baselineCaptured: boolean
  baselineEffort?: ReasoningEffortId | undefined
  lastRoutedEffort?: ReasoningEffortId | undefined
  pendingUserText?: { readonly turn: number; readonly text: string } | undefined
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
    const lookup: OptionalServiceLookup = scoped
    const projections = lookup.get('sessionProjections')
    if (typeof projections !== 'object' || projections === null) return
    const service = projections as SessionProjectionsService
    if (typeof service.register !== 'function') return
    const unregister = service.register({
      key: ADAPTIVE_ROUTING_PROJECTION_KEY,
      stateVersion: 2,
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
    const existing = sessions.get(sessionId)
    if (existing !== undefined) {
      sessions.delete(sessionId)
      sessions.set(sessionId, existing)
      return existing
    }
    const created = createInitialRuntimeState()
    sessions.set(sessionId, created)
    while (sessions.size > MAX_TRACKED_SESSIONS) {
      for (const oldest of sessions.keys()) {
        sessions.delete(oldest)
        break
      }
    }
    return created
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
    if (message.source.kind !== 'user') return
    const text = extractTextFromUserMessage(message).trim()
    if (text.length === 0) return
    const runtime = touchRuntimeState(agent.session.id)
    runtime.pendingUserText = { turn, text }
  }, { global: true })

  ctx.on('agent/pre-step', async ({ agent, turn }, next) => {
    const decision = await next()
    if (!config.enabled || decision.kind !== 'enter' || !isEligibleAgent(agent)) return decision
    const userMessages = decision.messages.filter(message => message.source.kind === 'user')
    if (userMessages.length > 0) {
      const combined = userMessages.map(extractTextFromUserMessage).filter(text => text.trim().length > 0).join('\n').trim()
      if (combined.length > 0) {
        const runtime = touchRuntimeState(agent.session.id)
        runtime.pendingUserText = { turn, text: combined }
      }
    }
    return decision
  }, { prepend: true, global: true })

  ctx.on('session/event', (session: Session, event: SessionEvent) => {
    if (event.type === 'turn/end') {
      const runtime = sessions.get(session.id)
      if (runtime?.pendingUserText?.turn === event.data.turn) {
        runtime.pendingUserText = undefined
      }
    }
    const eventType = event.type as string
    const eventData: unknown = event.data
    if (eventType === 'plan/mode') {
      if (isPlainRecord(eventData) && typeof eventData['active'] === 'boolean') {
        touchRuntimeState(session.id).fallbackPlanActive = eventData['active']
      }
    } else if (eventType === 'command/run' && isPlainRecord(eventData) && eventData['name'] === 'plan') {
      const args = typeof eventData['args'] === 'string' ? eventData['args'] : ''
      touchRuntimeState(session.id).fallbackPlanActive = args.trim().toLowerCase() !== 'off'
    } else if (eventType === 'goal/change') {
      if (isPlainRecord(eventData)) {
        const action = typeof eventData['action'] === 'string' ? eventData['action'] : ''
        const phase = typeof eventData['phase'] === 'string' ? eventData['phase'] : ''
        if (action === 'clear' || phase === 'complete' || phase === 'paused' || phase === 'blocked') {
          touchRuntimeState(session.id).fallbackGoalActive = false
        } else if (phase === 'active' || action === 'create' || action === 'resume') {
          touchRuntimeState(session.id).fallbackGoalActive = true
        }
      }
    } else if (eventType === 'agent-preset/selected') {
      const selected = isPlainRecord(eventData) ? normalizeNonEmptyString(eventData['agentPreset']) : undefined
      if (selected !== undefined) {
        touchRuntimeState(session.id).fallbackAgentPreset = selected
      }
    }
    if (hasLiveProjection) return
    const runtime = touchRuntimeState(session.id)
    runtime.fallbackProjection = applyProjectionEvent(runtime.fallbackProjection, event)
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
      const selectionProjection = readModelSelectionProjection(ctx, agent.session)
      if (
        selectionProjection?.pending !== null
        && selectionProjection?.pending !== undefined
        && selectionProjection.pending.provider === baseConfig.provider
        && selectionProjection.pending.model === baseConfig.model
        && selectionProjection.pending.reasoningEffort !== undefined
      ) {
        return baseConfig
      }
      if (projected.explicitUserEffort !== null && sameRoute(projected.explicitRoute, activeRoute)) {
        return baseConfig
      }
      const seededEffort = sameRoute(projected.lastHeaderRoute, activeRoute)
        ? (projected.lastHeaderEffort ?? undefined)
        : undefined
      const knownRoutedEffort = runtime.lastRoutedEffort
        ?? (seededEffort === undefined ? undefined : ReasoningEffortId(seededEffort))
      if (
        knownRoutedEffort !== undefined
        && baseConfig.reasoningEffort !== undefined
        && baseConfig.reasoningEffort !== knownRoutedEffort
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
      const hadPriorHeaderOnRoute = sameRoute(projected.lastHeaderRoute, activeRoute)
      runtime.baselineEffort = hadPriorHeaderOnRoute
        ? modelInfo.reasoning.defaultEffort
        : (baseConfig.reasoningEffort ?? modelInfo.reasoning.defaultEffort)
    }

    const userText = runtime.pendingUserText?.turn === turn
      ? runtime.pendingUserText.text
      : projected.lastUserText
    const inActiveProjectedTurn = projected.activeTurn === turn

    const planModeActive = readPlanModeActive(ctx, agent, runtime.fallbackPlanActive)
    const activeGoal = readActiveGoal(ctx, agent, runtime.fallbackGoalActive)
    const agentPreset = resolveAgentPreset(ctx, agent, runtime.fallbackAgentPreset)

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
