/**
 * Advisory per-agent repeat-call detector. It enriches post-execute decisions
 * with logged model context without vetoing or rewriting calls. Configuration
 * and chain semantics live in the package README; rationale lives in the
 * repeat-tool-reminder Agent Note.
 * @module @deepseek-ai/dsh-repeat-tool-reminder
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'repeat-tool-reminder': { kind: 'repeat-tool-reminder' } & ContextFormed
  }
}

import type { MessageSource } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'

export const name = 'repeat-tool-reminder'

/**
 * Plugin config, validated by the same-named schemastery schema plus the
 * load-time checks in `apply` (misconfiguration fails loud: an empty
 * `thresholds` list, a non-integer, a value below 2, or a duplicate throws at
 * plugin load, never a silent fall-back). `include`/`exclude` entries are
 * `*`-wildcard predicates over tool names at call time, not references to
 * registry entries — a pattern matching no currently registered tool is valid
 * (`exclude: [mcp_*]` must stay legal in a deployment that loads no MCP tools).
 */
export interface Config {
  /** Consecutive-repeat counts that trigger a reminder (default `[3, 5, 8]`). */
  thresholds?: number[]
  /** Tool-name patterns to track; empty means every tool is tracked. */
  include?: string[]
  /** Tool-name patterns transparent to the chain (neither count nor reset). */
  exclude?: string[]
  /**
   * Maximum characters of canonical arguments quoted in the DETAILED reminder
   * (default 500). Large payloads (a `write` body, a long command) would
   * otherwise ride into the next request unbounded — precisely in a loop
   * scenario; the cap bounds the reminder, never the detection (the chain key
   * always compares the FULL canonical string).
   */
  argumentsPreviewChars?: number
  /**
   * Consecutive error-count thresholds across *different* tools (`isError === true`)
   * that trigger a cross-tool pivot reminder (default `[]` disabled; e.g. `[3, 5, 8]`).
   */
  crossToolErrorThresholds?: number[]
  /**
   * Per-turn edit-count thresholds on the same file path that trigger an edit-thrash
   * pivot reminder (default `[4, 7]`; pass `[]` to disable).
   */
  fileEditThresholds?: number[]
  /**
   * When `true`, inspects the official `agent/turn-stopping` boundary and steers at most once
   * per turn if mutating edits occurred without a subsequent passing verification check.
   * Defaults to `false` for zero impact on callers that do not opt in.
   */
  preCompletionVerify?: boolean
  /**
   * When `true`, injects a coarse, cache-safe 1-line resource meter notice at most once per
   * pressure tier (`>= 72%`, `>= 88%` of `contextWindow`) per compaction generation.
   * Defaults to `false`.
   */
  contextPressureMeter?: boolean
}

export const Config: z<Config> = z.object({
  thresholds: z.array(z.number()).default([3, 5, 8]),
  include: z.array(z.string()).default([]),
  exclude: z.array(z.string()).default([]),
  argumentsPreviewChars: z.number().default(500),
  crossToolErrorThresholds: z.array(z.number()).default([]),
  fileEditThresholds: z.array(z.number()).default([4, 7]),
  preCompletionVerify: z.boolean().default(false),
  contextPressureMeter: z.boolean().default(false),
})

/**
 * The `{kind:'repeat-tool-reminder'}` producer source stamped on every reminder
 * this guard injects — the label is load-bearing (an unlabeled context would
 * render as a user prompt in derived history).
 */
const REMINDER_SOURCE: MessageSource = { kind: 'repeat-tool-reminder' }

/**
 * The gentle first-threshold reminder. Keyed to `thresholds[0]`, not a literal
 * count, so a custom first threshold keeps the gentle-then-detailed escalation.
 */
const GENTLE_REMINDER =
  'You are repeating the exact same tool call with identical arguments. '
  + 'Carefully analyze the previous result before calling again: if the task is '
  + 'not complete, try a different approach or different arguments instead of '
  + 'repeating the call.'

/** The detailed later-threshold reminder naming the tool, the run length, and the canonical arguments. */
function detailedReminder(toolName: string, count: number, canonicalArguments: string): string {
  return 'Repeated tool call detected:\n'
    + `- tool: ${toolName}\n`
    + `- consecutive_calls: ${count}\n`
    + `- arguments: ${canonicalArguments}\n`
    + 'The repeated calls are not making progress. Do not call this tool with '
    + 'these exact arguments again. Inspect the latest result and choose a '
    + 'different action, different arguments, or finish the task if enough '
    + 'evidence has been gathered.'
}

/** Gentle reminder when an agent alternates between two identical calls (`A -> B -> A -> B`). */
function oscillationReminder(toolA: string, toolB: string, cycles: number): string {
  const pair = toolA === toolB ? toolA : `${toolA} and ${toolB}`
  return `You are oscillating back and forth between two identical tool calls (${pair}, ${cycles} consecutive cycles). `
    + 'Pause and reflect on why you are switching between these two calls without making progress: '
    + 'inspect the previous results and try a different approach instead of continuing to alternate.'
}

/** Diagnostic reminder when the same tool returns errors consecutively (even with tweaked arguments). */
function consecutiveErrorReminder(toolName: string, count: number): string {
  return `Consecutive tool errors detected: "${toolName}" has failed ${count} times in a row. `
    + 'Stop tweaking arguments and retrying the same tool. Inspect the error messages, '
    + 'verify the tool parameters and preconditions, or switch to a different diagnostic approach.'
}

/** Diagnostic reminder when multiple different tools fail consecutively without forward progress. */
function crossToolErrorReminder(tools: readonly string[], count: number): string {
  const trail = tools.slice(-4).join(' -> ')
  return `Consecutive cross-tool errors detected (${count} failing calls in a row: ${trail}). `
    + 'Pause and re-examine your root assumption, inspect actual files/environment state, '
    + 'or change strategy before invoking another failing tool.'
}

/** Diagnostic reminder when the agent repeatedly edits the same file in one turn without resolving the issue. */
function fileEditThrashReminder(displayPath: string, count: number): string {
  return `Edit thrashing detected on "${displayPath}" (${count} edits in this turn). `
    + 'Re-read the full relevant section and failure output to isolate the root cause '
    + 'instead of making incremental patch-on-patch edits.'
}

const FILE_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'edit_file',
  'write_file',
  'str_replace_editor',
  'avenlo_graph_write',
  'avenlo_graph_patch',
])

const VERIFICATION_TOOL_RE = /^(?:bash|pwsh|powershell|shell|run_command|run_shell|terminal|exec|avenlo_graph_read|avenlo_kb_search)$/iu
const VERIFICATION_NAME_HINT_RE = /(?:test|check|lint|verify|build|tsc|vitest|pytest|cargo)/iu

interface TokenMeterLike {
  measure(session: Agent['session']): { readonly totalTokens: number }
}

interface CompactionBudgetLike {
  resolveActivePressureBudgetTokens?(agent: Agent): number | undefined
}

interface OptionalPresetLookup {
  serviceFor?(agent: Agent, name: string): unknown
}

function readOptionalTokenMeter(ctx: Context): TokenMeterLike | undefined {
  const getter: unknown = Reflect.get(ctx, 'get')
  if (typeof getter !== 'function') return undefined
  const service: unknown = Reflect.apply(getter, ctx, ['tokenMeter'])
  if (typeof service !== 'object' || service === null) return undefined
  const measureFn: unknown = Reflect.get(service, 'measure')
  return typeof measureFn === 'function' ? service as TokenMeterLike : undefined
}

function readOptionalCompactionBudget(ctx: Context, agent: Agent): number | undefined {
  const readService = (holder: Context, name: string): unknown => {
    const getter: unknown = Reflect.get(holder, 'get')
    return typeof getter === 'function' ? Reflect.apply(getter, holder, [name]) : undefined
  }
  const presets = (readService(agent.ctx, 'agentPresets') ?? readService(ctx, 'agentPresets')) as OptionalPresetLookup | undefined
  const fromPreset = typeof presets?.serviceFor === 'function' ? presets.serviceFor(agent, 'compaction') : undefined
  const candidate = (fromPreset ?? readService(agent.ctx, 'compaction') ?? readService(ctx, 'compaction')) as CompactionBudgetLike | undefined
  if (typeof candidate?.resolveActivePressureBudgetTokens !== 'function') return undefined
  const budget = candidate.resolveActivePressureBudgetTokens(agent)
  return typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? budget : undefined
}

function extractTargetPath(args: unknown): { readonly normalized: string; readonly display: string } | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const record = args as Record<string, unknown>
  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'targetFile']) {
    const val = record[key]
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length > 0) {
        const display = trimmed.length > 160 ? `…${trimmed.slice(-159)}` : trimmed
        const normalized = trimmed.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()
        return { normalized, display }
      }
    }
  }
  return undefined
}

function isVerificationToolName(toolName: string): boolean {
  return VERIFICATION_TOOL_RE.test(toolName) || VERIFICATION_NAME_HINT_RE.test(toolName)
}

function validateOptionalThresholds(values: number[], fieldName: string): number[] {
  for (const value of values) {
    if (!Number.isInteger(value) || value < 2) {
      throw new Error(`repeat-tool-reminder: invalid ${fieldName} entry ${value} — every threshold must be an integer >= 2`)
    }
  }
  if (new Set(values).size !== values.length) {
    throw new Error(`repeat-tool-reminder: \`${fieldName}\` must not contain duplicates`)
  }
  return [...values].sort((a, b) => a - b)
}

/** Sliding-window capacity for tracking recent calls used in 2-step oscillation detection. */
const OSCILLATION_WINDOW_SIZE = 6

/**
 * Deep key-sort of a parsed-JSON value so two argument objects that differ
 * only in property order canonicalize identically. Arguments reach the guard
 * as the loop's `JSON.parse` output (or its raw-string fallback for malformed
 * argument JSON), so JSON's value domain is the whole input domain — no
 * bigint, cycle, or `undefined` handling exists because no input path can
 * produce them.
 */
function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonValue(record[key])
    }
    return sorted
  }
  return value
}

/** Canonical string form of a call's arguments: deep key-sort, then stringify. */
function canonicalize(argumentsValue: unknown): string {
  return JSON.stringify(sortJsonValue(argumentsValue))
}

/** Compile one `*`-wildcard pattern to an anchored RegExp (every other regex metacharacter is matched literally). */
function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`)
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

/**
 * Head-truncate the canonical arguments for quoting in the detailed reminder,
 * marking how much was omitted. Bounds only the model-visible text — the
 * chain key always uses the full canonical string.
 */
function previewArguments(canonical: string, cap: number): string {
  if (canonical.length <= cap) return canonical
  return `${canonical.slice(0, cap)}… (+${canonical.length - cap} more chars)`
}

/**
 * Validate `thresholds` per the fail-loud contract and return them sorted
 * ascending (the escalation rule reads `thresholds[0]` as the gentle tier, so
 * order is normalized here, once).
 */
function validateThresholds(values: number[]): number[] {
  if (values.length === 0) {
    throw new Error('repeat-tool-reminder: `thresholds` must not be empty')
  }
  for (const value of values) {
    if (!Number.isInteger(value) || value < 2) {
      throw new Error(`repeat-tool-reminder: invalid threshold ${value} — every threshold must be an integer >= 2`)
    }
  }
  if (new Set(values).size !== values.length) {
    throw new Error('repeat-tool-reminder: `thresholds` must not contain duplicates')
  }
  return [...values].sort((a, b) => a - b)
}

/**
 * Prepend the guard's reminder while preserving every downstream context's
 * source and metadata.
 */
function prependContext(ours: UserMessage, theirs: UserMessage[] | undefined): UserMessage[] {
  return [ours, ...theirs ?? []]
}

/** One entry in an agent's short sliding window for 2-step oscillation detection. */
interface WindowEntry {
  key: string
  toolName: string
}

/** Per-agent loop-detection, edit-thrashing, verification, and resource-meter state. */
interface AgentState {
  /** Last tracked call's identity key for consecutive exact-repeat detection. */
  lastKey: string
  /** Run length of consecutive identical calls matching `lastKey`. */
  repeatCount: number
  /** Short sliding window of recent tracked calls (newest at the end). */
  recentCalls: WindowEntry[]
  /** Current run length of an `A -> B -> A -> B` alternating sequence (0 when not oscillating). */
  oscillationRun: number
  /** Tool name currently on a consecutive `isError === true` streak, if any. */
  errorTool: string | undefined
  /** Consecutive `isError === true` count for `errorTool`. */
  errorCount: number
  /** Consecutive `isError === true` count across any tracked tools. */
  anyErrorStreak: number
  /** Trailing failing tool names in the current cross-tool error streak. */
  recentErrorTools: string[]
  /** Per-turn mutation counts keyed by normalized file path. */
  fileEditCounts: Map<string, number>
  /** Paths mutated in this turn since the last passing verification check (normalized -> display). */
  mutatedPathsSinceCheck: Map<string, string>
  /** Failing verification tool observed after mutations, cleared once a verification succeeds. */
  lastVerifyFailed: string | undefined
  /** Whether the turn-stopping pre-completion verification nudge already fired in this turn. */
  preCompletionSteered: boolean
  /** Highest context pressure tier (`0 | 1 | 2`) emitted for the current compaction generation. */
  meterGen: number
  meterTier: 0 | 1 | 2
}

/**
 * Install the guard's listeners.
 * @param ctx - plugin context; listeners are scoped to it and disposed with it.
 * @param config - validated {@link Config}; `thresholds` is re-checked fail-loud here.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery's .default() guarantees the fields are set after validation.
  const thresholds = validateThresholds(config.thresholds as number[])
  const thresholdSet = new Set(thresholds)
  const crossToolErrorThresholds = validateOptionalThresholds(
    config.crossToolErrorThresholds ?? [],
    'crossToolErrorThresholds',
  )
  const crossToolErrorThresholdSet = new Set(crossToolErrorThresholds)
  const fileEditThresholds = validateOptionalThresholds(config.fileEditThresholds ?? [4, 7], 'fileEditThresholds')
  const fileEditThresholdSet = new Set(fileEditThresholds)
  const preCompletionVerify = config.preCompletionVerify === true
  const contextPressureMeter = config.contextPressureMeter === true
  const includePatterns = (config.include as string[]).map(wildcardToRegExp)
  const excludePatterns = (config.exclude as string[]).map(wildcardToRegExp)
  const argumentsPreviewChars = config.argumentsPreviewChars as number
  if (!Number.isInteger(argumentsPreviewChars) || argumentsPreviewChars < 1) {
    throw new Error(`repeat-tool-reminder: invalid argumentsPreviewChars ${argumentsPreviewChars} — must be an integer >= 1`)
  }

  const states = new WeakMap<Agent, AgentState>()

  /** Whether a tool participates in the guard (untracked calls are transparent: they neither count nor reset). */
  function tracked(toolName: string): boolean {
    if (includePatterns.length > 0 && !includePatterns.some(pattern => pattern.test(toolName))) return false
    return !excludePatterns.some(pattern => pattern.test(toolName))
  }

  /**
   * Advance the calling agent's detection state for one attempt and return at
   * most one reminder to deliver:
   * 1. Consecutive identical-call threshold (highest priority).
   * 2. 2-step oscillation (`A -> B -> A -> B`, firing on complete cycles >= 2).
   * 3. Same-tool consecutive error threshold (`result.isError === true`).
   * Counting happens here — in post-execute — because denied calls also flow
   * through this waterfall (`ToolRuntime.execute` routes a deny through the
   * same pipeline), and a model hammering a denied call is exactly the loop
   * worth breaking.
   */
  function observe(exec: ToolExecution, result: Readonly<ToolExecutionResult>): UserMessage | undefined {
    // A direct `ctx.tools.execute()` caller has no model to remind and no id
    // to key on; only agent-loop calls participate.
    if (!exec.agent) return undefined
    if (!tracked(exec.name)) return undefined

    const canonical = canonicalize(exec.arguments)
    const key = JSON.stringify([exec.name, canonical])
    const prev = states.get(exec.agent)

    // 1. Update exact consecutive-repeat count.
    const repeatCount = prev !== undefined && prev.lastKey === key ? prev.repeatCount + 1 : 1

    // 2. Update short sliding window & 2-step oscillation run (`A -> B -> A -> B`).
    const recentCalls = prev ? prev.recentCalls : []
    recentCalls.push({ key, toolName: exec.name })
    if (recentCalls.length > OSCILLATION_WINDOW_SIZE) {
      recentCalls.shift()
    }
    let oscillationRun = 0
    const prevTwo = recentCalls.at(-3)
    const prevOne = recentCalls.at(-2)
    if (prevTwo !== undefined && prevOne !== undefined && key === prevTwo.key && key !== prevOne.key) {
      oscillationRun = prev !== undefined && prev.oscillationRun >= 3 ? prev.oscillationRun + 1 : 3
    }

    // 3. Update same-tool & cross-tool consecutive error counts.
    let errorTool: string | undefined
    let errorCount = 0
    let anyErrorStreak = 0
    const recentErrorTools = prev ? [...prev.recentErrorTools] : []
    if (result.isError) {
      errorTool = exec.name
      errorCount = prev !== undefined && prev.errorTool === exec.name ? prev.errorCount + 1 : 1
      anyErrorStreak = (prev?.anyErrorStreak ?? 0) + 1
      recentErrorTools.push(exec.name)
      if (recentErrorTools.length > 5) recentErrorTools.shift()
    } else {
      recentErrorTools.length = 0
    }

    // 4. Track per-file edit thrashing and mutation/verification state for pre-completion checks.
    const fileEditCounts = prev ? prev.fileEditCounts : new Map<string, number>()
    const mutatedPathsSinceCheck = prev ? prev.mutatedPathsSinceCheck : new Map<string, string>()
    let lastVerifyFailed = prev?.lastVerifyFailed
    let editedPathDisplay: string | undefined
    let editedPathCount = 0
    if (FILE_MUTATION_TOOLS.has(exec.name)) {
      const targetPath = extractTargetPath(exec.arguments)
      if (targetPath !== undefined) {
        editedPathDisplay = targetPath.display
        editedPathCount = (fileEditCounts.get(targetPath.normalized) ?? 0) + 1
        fileEditCounts.set(targetPath.normalized, editedPathCount)
        if (!result.isError) {
          mutatedPathsSinceCheck.set(targetPath.normalized, targetPath.display)
          lastVerifyFailed = undefined
        }
      } else if (!result.isError) {
        mutatedPathsSinceCheck.set(exec.name, exec.name)
        lastVerifyFailed = undefined
      }
    } else if (isVerificationToolName(exec.name)) {
      if (!result.isError) {
        mutatedPathsSinceCheck.clear()
        lastVerifyFailed = undefined
      } else if (mutatedPathsSinceCheck.size > 0) {
        lastVerifyFailed = exec.name
      }
    }

    states.set(exec.agent, {
      lastKey: key,
      repeatCount,
      recentCalls,
      oscillationRun,
      errorTool,
      errorCount,
      anyErrorStreak,
      recentErrorTools,
      fileEditCounts,
      mutatedPathsSinceCheck,
      lastVerifyFailed,
      preCompletionSteered: prev?.preCompletionSteered ?? false,
      meterGen: prev?.meterGen ?? exec.agent.session.surface.replaceGeneration,
      meterTier: prev?.meterTier ?? 0,
    })

    // Priority 1: existing exact consecutive-repeat reminder (never stacked with other reminders).
    if (thresholdSet.has(repeatCount)) {
      const text = repeatCount === thresholds[0]
        ? GENTLE_REMINDER
        : detailedReminder(exec.name, repeatCount, previewArguments(canonical, argumentsPreviewChars))
      return createUserMessage({
        content: [{ type: 'text', text }],
        source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} × ${repeatCount}` },
      })
    }

    // Priority 2: 2-step oscillation reminder on complete cycles (4th, 6th, ... alternating call).
    if (oscillationRun >= 4 && oscillationRun % 2 === 0 && prevOne !== undefined) {
      const cycles = oscillationRun / 2
      const prevToolName = prevOne.toolName
      return createUserMessage({
        content: [{ type: 'text', text: oscillationReminder(prevToolName, exec.name, cycles) }],
        source: { ...REMINDER_SOURCE, form: 'notice', summary: `${prevToolName} ↔ ${exec.name} × ${cycles}` },
      })
    }

    // Priority 3: same-tool consecutive error reminder when hitting configured thresholds.
    if (result.isError && thresholdSet.has(errorCount)) {
      return createUserMessage({
        content: [{ type: 'text', text: consecutiveErrorReminder(exec.name, errorCount) }],
        source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} errors × ${errorCount}` },
      })
    }

    // Priority 4: cross-tool consecutive error streak (e.g. edit fail -> bash fail -> mcp fail).
    if (result.isError && anyErrorStreak > errorCount && crossToolErrorThresholdSet.has(anyErrorStreak)) {
      return createUserMessage({
        content: [{ type: 'text', text: crossToolErrorReminder(recentErrorTools, anyErrorStreak) }],
        source: { ...REMINDER_SOURCE, form: 'notice', summary: `cross-tool errors × ${anyErrorStreak}` },
      })
    }

    // Priority 5: same-file edit thrashing across interleaved steps (e.g. edit -> test fail -> edit).
    if (editedPathDisplay !== undefined && fileEditThresholdSet.has(editedPathCount)) {
      return createUserMessage({
        content: [{ type: 'text', text: fileEditThrashReminder(editedPathDisplay, editedPathCount) }],
        source: { ...REMINDER_SOURCE, form: 'notice', summary: `edit thrash ${editedPathDisplay} × ${editedPathCount}` },
      })
    }

    return undefined
  }

  // Observe-and-enrich, never veto: count first (state advances regardless of
  // the downstream outcome), DELEGATE so a later listener can still block or
  // replace, then fold the reminder onto whatever came back — additionalContexts
  // rides both decision variants, so a blocked call still gets the nudge.
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const reminder = observe(exec, result)
    const downstream = await next()
    if (!reminder) return downstream
    if (downstream.kind === 'block') {
      return { kind: 'block', feedback: downstream.feedback, additionalContexts: prependContext(reminder, downstream.additionalContexts) }
    }
    return {
      ...downstream,
      additionalContexts: prependContext(reminder, downstream.additionalContexts),
    }
  })

  // A user interjection changes the context; repetition, oscillation, edit thrashing,
  // and error streaks across it are not a loop. When `contextPressureMeter` is enabled,
  // emits a coarse 1-line resource meter notice at most once per pressure tier (>=72%, >=88%)
  // per compaction generation without touching the static prefix.
  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next): Promise<PreStepDecision> => {
    const isFreshUserInput = messages.some(message => message.source.kind === 'user')
    const prevMeter = states.get(agent)
    if (isFreshUserInput) {
      if (prevMeter !== undefined && contextPressureMeter) {
        states.set(agent, {
          lastKey: '',
          repeatCount: 0,
          recentCalls: [],
          oscillationRun: 0,
          errorTool: undefined,
          errorCount: 0,
          anyErrorStreak: 0,
          recentErrorTools: [],
          fileEditCounts: new Map(),
          mutatedPathsSinceCheck: new Map(),
          lastVerifyFailed: undefined,
          preCompletionSteered: false,
          meterGen: prevMeter.meterGen,
          meterTier: prevMeter.meterTier,
        })
      } else {
        states.delete(agent)
      }
    } else if (step === 1 && prevMeter !== undefined) {
      // Non-user turn starters (pet/voice/goal/schedule) begin a fresh turn: reset per-turn
      // edit-thrashing and pre-completion verification state without disturbing cross-turn repeat history.
      prevMeter.fileEditCounts.clear()
      prevMeter.mutatedPathsSinceCheck.clear()
      prevMeter.lastVerifyFailed = undefined
      prevMeter.preCompletionSteered = false
    }
    const decision = await next()
    if (
      !contextPressureMeter
      || decision.kind !== 'enter'
      || signal.aborted
      || (decision.messages.length === 0 && (step === 1 || messages.length > 0))
    ) {
      return decision
    }

    const meter = readOptionalTokenMeter(agent.ctx) ?? readOptionalTokenMeter(ctx)
    const contextWindow = agent.session.requestContext()?.contextWindow
    if (meter === undefined || contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
      return decision
    }
    const usedTokens = meter.measure(agent.session).totalTokens
    const compactionBudget = readOptionalCompactionBudget(ctx, agent)
    const effectiveBudget = compactionBudget !== undefined
      ? Math.min(compactionBudget, contextWindow)
      : contextWindow
    const ratio = usedTokens / effectiveBudget
    const tier: 0 | 1 | 2 = ratio >= 0.88 ? 2 : ratio >= 0.72 ? 1 : 0
    if (tier === 0) return decision

    const currentGen = agent.session.surface.replaceGeneration
    const cur = states.get(agent)
    const prevTier = cur !== undefined && cur.meterGen === currentGen ? cur.meterTier : 0
    if (tier <= prevTier) return decision

    if (cur !== undefined) {
      cur.meterGen = currentGen
      cur.meterTier = tier
    } else {
      states.set(agent, {
        lastKey: '',
        repeatCount: 0,
        recentCalls: [],
        oscillationRun: 0,
        errorTool: undefined,
        errorCount: 0,
        anyErrorStreak: 0,
        recentErrorTools: [],
        fileEditCounts: new Map(),
        mutatedPathsSinceCheck: new Map(),
        lastVerifyFailed: undefined,
        preCompletionSteered: false,
        meterGen: currentGen,
        meterTier: tier,
      })
    }

    const pct = Math.min(99, Math.round(ratio * 100))
    const usedK = Math.round(usedTokens / 1000)
    const budgetK = Math.round(effectiveBudget / 1000)
    const winK = Math.round(contextWindow / 1000)
    const budgetLabel = effectiveBudget < contextWindow
      ? `compaction budget used (~${usedK}k/${budgetK}k tokens; window ${winK}k)`
      : `context window used (~${usedK}k/${winK}k tokens)`
    const noticeText = tier === 2
      ? `[Context Meter] ${pct}% of ${budgetLabel}. Wrap up the current step cleanly, run only targeted checks, and avoid large file dumps before compaction.`
      : `[Context Meter] ${pct}% of ${budgetLabel}. Prefer scoped reads and batched checks to preserve context headroom.`
    const notice = createUserMessage({
      content: [{ type: 'text', text: noticeText }],
      source: { ...REMINDER_SOURCE, form: 'notice', summary: `context ${pct}%` },
    })
    return {
      ...decision,
      messages: [...decision.messages, notice],
    }
  })

  // Optional Freehand-compliant Pre-Completion Verification Gate: fires AT MOST ONCE per turn,
  // strictly when mutating file/graph edits occurred without a subsequent passing check.
  if (preCompletionVerify) {
    ctx.on('agent/turn-stopping', ({ agent, signal }) => {
      if (signal.aborted) return
      const state = states.get(agent)
      if (state === undefined || state.preCompletionSteered) return
      if (state.mutatedPathsSinceCheck.size === 0 && state.lastVerifyFailed === undefined) return
      state.preCompletionSteered = true
      const paths = [...state.mutatedPathsSinceCheck.values()].slice(0, 6).join(', ')
      const text = state.lastVerifyFailed !== undefined
        ? `Pre-completion verification: the latest check (${state.lastVerifyFailed}) failed after modifying ${paths || 'workspace files'}. Run a passing verification check or explicitly report the remaining failure before concluding.`
        : `Pre-completion verification: you modified ${paths || 'workspace files'} in this turn without running a verification check (test, typecheck, build, or read-back) after the last edit. Run a targeted check or explicitly state what remains unverified before concluding.`
      agent.steer(createUserMessage({
        content: [{ type: 'text', text }],
        source: { ...REMINDER_SOURCE, form: 'notice', summary: 'pre-completion verification' },
      }))
    })
  }
}
