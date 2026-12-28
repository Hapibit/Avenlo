/**
 * Advisory per-agent detector for model-direct repeat calls, oscillation,
 * error streaks, edit thrashing, pre-completion verification, recovery
 * self-critique, context pressure metering, and tail task anchoring.
 * Enriches post-execute and pre-step decisions with logged model context
 * without vetoing or rewriting calls. Configuration and chain semantics live
 * in the package README; rationale lives in the repeat-tool-reminder Agent Note.
 * @module @deepseek-ai/dsh-repeat-tool-reminder
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContextFormed, MessageSource } from '@deepseek-ai/dsh-llm'
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'repeat-tool-reminder': { kind: 'repeat-tool-reminder' } & ContextFormed
  }
}

import type { Session, UserMessage } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'

export const name = 'repeat-tool-reminder'

/**
 * Plugin config, validated by the same-named schemastery schema plus the
 * load-time checks in `apply` (misconfiguration fails loud: an empty
 * `thresholds` list, a non-integer, a value below 2, or a duplicate throws at
 * plugin load, never a silent fall-back). `include`/`exclude`/`restartCountAfter` entries are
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
   * Tool-name patterns whose successful calls end the chain without counting,
   * such as waits and job reads that observe changing state, so repeating them
   * or repeating a call between them is not reported. Matched before
   * `include`/`exclude`; a failed call is counted like any other call.
   */
  restartCountAfter?: string[]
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
   * When `true`, inspects `agent/turn-stopping` and steers at most once per turn with read-only
   * recovery verification guidance when `preCompletionVerify` did not steer and the turn
   * recovered after `>= 2` tool errors. Defaults to `false`.
   */
  selfCritiqueOnRecovery?: boolean
  /**
   * When `true`, injects a coarse, cache-safe 1-line resource meter notice at most once per
   * pressure tier (`>= 72%`, `>= 88%` of `contextWindow`) per compaction generation.
   * Defaults to `false`.
   */
  contextPressureMeter?: boolean
  /**
   * When `true`, appends a compact (`<= 150` tokens) tail `<task_anchor>` recency recitation
   * on long-horizon turns (`step >= tailAnchorStepInterval`) or immediately after compaction
   * whenever active goal, unfinished todos, or unverified edits exist — without mutating prefix.
   * Defaults to `false`.
   */
  tailTaskAnchor?: boolean
  /**
   * Step interval for emitting tail `<task_anchor>` recitations within a single turn (integer `>= 2`, default `6`).
   */
  tailAnchorStepInterval?: number
}

export const Config: z<Config> = z.object({
  thresholds: z.array(z.number()).default([3, 5, 8]),
  include: z.array(z.string()).default([]),
  exclude: z.array(z.string()).default([]),
  restartCountAfter: z.array(z.string()).default([]),
  argumentsPreviewChars: z.number().default(500),
  crossToolErrorThresholds: z.array(z.number()).default([]),
  fileEditThresholds: z.array(z.number()).default([4, 7]),
  preCompletionVerify: z.boolean().default(false),
  selfCritiqueOnRecovery: z.boolean().default(false),
  contextPressureMeter: z.boolean().default(false),
  tailTaskAnchor: z.boolean().default(false),
  tailAnchorStepInterval: z.number().default(6),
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

const INVALID_CALL_CODES: ReadonlySet<string> = new Set([
  'UNKNOWN_TOOL',
  'INVALID_ARGS',
  'TOOL_ARGS_INVALID',
  'JSON_SCHEMA_INVALID',
])

interface ToolSearchVisibility {
  readonly hasToolsSearch: boolean
  readonly isPtcMode: boolean
  readonly schemaHint?: string
}

/** Extract a compact, bounded parameter roster from a visible tool's live JSON Schema. */
function summarizeVisibleToolSchema(ctx: Context, agent: Agent, toolName: string): string | undefined {
  const registry = readOptionalToolRegistry(agent.ctx) ?? readOptionalToolRegistry(ctx)
  const def: unknown = registry?.get(toolName, agent)
  if (typeof def !== 'object' || def === null) return undefined
  const params: unknown = Reflect.get(def, 'parameters')
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined
  const props: unknown = Reflect.get(params, 'properties')
  if (typeof props !== 'object' || props === null || Array.isArray(props)) return undefined
  const rawReq: unknown = Reflect.get(params, 'required')
  const requiredSet = new Set(Array.isArray(rawReq) ? rawReq.filter((v): v is string => typeof v === 'string') : [])
  const reqList: string[] = []
  const optList: string[] = []
  for (const [key, node] of Object.entries(props as Record<string, unknown>)) {
    let typeStr = 'any'
    let enumRaw: unknown
    if (typeof node === 'object' && node !== null) {
      const directType: unknown = Reflect.get(node, 'type')
      if (typeof directType === 'string') {
        typeStr = directType
      } else {
        const oneOf: unknown = Reflect.get(node, 'oneOf')
        const anyOf: unknown = Reflect.get(node, 'anyOf')
        const branches = Array.isArray(oneOf) && oneOf.length > 0 ? oneOf : anyOf
        if (Array.isArray(branches) && branches.length > 0) {
          const types = branches.map((branch) => {
            if (typeof branch === 'object' && branch !== null) {
              const branchType: unknown = Reflect.get(branch, 'type')
              if (typeof branchType === 'string') return branchType
            }
            return 'any'
          })
          typeStr = types.join('|')
        }
      }
      enumRaw = Reflect.get(node, 'enum')
    }
    const enumSuffix = Array.isArray(enumRaw) && enumRaw.length > 0 && enumRaw.length <= 6
      ? `(${enumRaw.map(v => JSON.stringify(v)).join('|')})`
      : ''
    const label = `${key}:${typeStr}${enumSuffix}`
    if (requiredSet.has(key)) reqList.push(label)
    else optList.push(label)
  }
  if (reqList.length === 0 && optList.length === 0) return '(no parameters; pass {})'
  const parts: string[] = []
  if (reqList.length > 0) {
    const reqSuffix = reqList.length > 8 ? ', ...' : ''
    parts.push(`required=[${reqList.slice(0, 8).join(', ')}${reqSuffix}]`)
  }
  if (optList.length > 0) {
    const optSuffix = optList.length > 8 ? ', ...' : ''
    parts.push(`optional=[${optList.slice(0, 8).join(', ')}${optSuffix}]`)
  }
  const summary = parts.join('; ')
  return summary.length <= 280 ? summary : `${summary.slice(0, 277)}...`
}

/** Crisp recovery guidance after 2 (or 4) consecutive invalid-tool or schema-argument errors. */
function invalidCallStreakReminder(
  toolName: string,
  errorCode: string,
  visibility: ToolSearchVisibility,
  streakCount = 2,
): string {
  const streakLabel = streakCount === 2 ? 'twice in a row' : `${String(streakCount)} times in a row`
  if (errorCode === 'UNKNOWN_TOOL') {
    const header = `Repeated invalid tool call ("${toolName}" failed with UNKNOWN_TOOL ${streakLabel}). `
    if (visibility.hasToolsSearch && visibility.isPtcMode) {
      return `${header}Stop guessing tool names: inspect the declared \`tools.*\` SDK or call \`await tools.avenlo_tools_search(...)\` inside \`run_code\` to discover and activate the right tool (never call SDK tools directly outside \`run_code\`).`
    }
    if (visibility.hasToolsSearch) {
      return `${header}Stop guessing tool names: inspect your currently visible tools or call \`avenlo_tools_search\` to discover and activate the right tool before retrying.`
    }
    if (visibility.isPtcMode) {
      return `${header}Stop guessing tool names: inspect the declared \`tools.*\` SDK inside \`run_code\` and call an available tool through \`run_code\` (never call SDK tools directly outside \`run_code\`).`
    }
    return `${header}Stop guessing tool names: inspect your currently visible tools and their parameters directly before retrying.`
  }
  const schemaSuffix = visibility.schemaHint !== undefined
    ? ` Live schema for "${toolName}": ${visibility.schemaHint}.`
    : ''
  return `Repeated invalid tool arguments ("${toolName}" failed with ${errorCode} ${streakLabel}). `
    + `Stop retrying with guessed parameters: verify the exact required schema field names, types, and formats before calling again.${schemaSuffix}`
}

const SHELL_READ_NUDGE_MESSAGE =
  'Dedicated `read` tool tip: a dedicated `read` tool (and file/search tools) is visible in this session. '
  + 'Prefer `read` / `glob` / `grep` over shell `cat`/`Get-Content`/`grep`/`ls` for plain file reading, listing, and searching.'

/**
 * Strictly read-only post-error recovery verification guidance.
 * Never forces or pushes memory-writing or discovery tools on recovery.
 */
function buildSelfCritiqueOnRecoveryMessage(ctx: Context, agent: Agent): string {
  const hasDedicatedRead = isToolVisible(ctx, agent, 'read')
  const verifySource = hasDedicatedRead ? '`read`, test, or lint output' : 'inspection, test, or lint output'
  return 'Self-critique gate (post-error recovery): before concluding, briefly verify that '
    + `edge cases, untested assumptions, and the original end-state goal actually pass real read-only verification (${verifySource}). `
    + 'Report any remaining gaps directly instead of forcing extra side effects or unrelated tool calls.'
}

const FILE_MUTATION_TOOLS: ReadonlySet<string> = new Set([
  'edit',
  'write',
  'edit_file',
  'write_file',
  'apply_patch',
  'patch',
  'multi_edit',
  'str_replace_editor',
  'avenlo_graph_write',
  'avenlo_graph_patch',
])

const SHELL_EXEC_TOOL_RE = /^(?:bash|pwsh|powershell|shell|run_command|run_shell|terminal|exec)$/iu
const NON_SHELL_VERIFICATION_TOOL_RE = /^(?:avenlo_graph_read|avenlo_kb_search)$/iu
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

interface ToolRegistryLike {
  get(name: string, scope?: Agent): unknown
}

function readOptionalToolRegistry(holder: Context | undefined): ToolRegistryLike | undefined {
  if (holder === undefined) return undefined
  const getter: unknown = Reflect.get(holder, 'get')
  if (typeof getter !== 'function') return undefined
  const service: unknown = Reflect.apply(getter, holder, ['tools'])
  if (typeof service !== 'object' || service === null) return undefined
  const getFn: unknown = Reflect.get(service, 'get')
  return typeof getFn === 'function' ? service as ToolRegistryLike : undefined
}

function isToolVisible(ctx: Context, agent: Agent, toolName: string): boolean {
  const registry = readOptionalToolRegistry(agent.ctx) ?? readOptionalToolRegistry(ctx)
  if (registry === undefined) return false
  return registry.get(toolName, agent) !== undefined
}

function isDedicatedReadVisible(ctx: Context, agent: Agent): boolean {
  return isToolVisible(ctx, agent, 'read')
}

const PLAIN_READ_SHELL_COMMANDS: ReadonlySet<string> = new Set([
  'cat',
  'get-content',
  'gc',
  'type',
  'head',
  'tail',
  'grep',
  'rg',
  'select-string',
  'sls',
  'ls',
  'dir',
  'get-childitem',
  'gci',
])

const EXCLUDED_SHELL_COMMANDS: ReadonlySet<string> = new Set([
  'git',
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'npx',
  'pnpx',
  'vitest',
  'jest',
  'pytest',
  'cargo',
  'tsc',
  'tsx',
  'oxlint',
  'eslint',
  'prettier',
  'node',
  'python',
  'python3',
  'pwsh',
  'powershell',
  'bash',
  'sh',
  'rm',
  'mv',
  'cp',
  'mkdir',
  'touch',
  'chmod',
  'chown',
  'tee',
  'xargs',
  'curl',
  'wget',
  'make',
  'cmake',
  'docker',
  'kubectl',
  'sed',
  'awk',
  'set-content',
  'add-content',
  'out-file',
  'remove-item',
  'move-item',
  'copy-item',
  'new-item',
  'invoke-webrequest',
  'iwr',
])

function stripQuotedText(input: string): string {
  return input
    .replaceAll(/\\["'\\]/g, ' ')
    .replaceAll(/"[^"]*"/g, ' ')
    .replaceAll(/'[^']*'/g, ' ')
}

function isPlainShellReadOrListCommand(args: unknown): boolean {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return false
  const record = args as Record<string, unknown>
  let raw = ''
  if (typeof record['command'] === 'string') {
    raw = record['command']
  } else if (typeof record['cmd'] === 'string') {
    raw = record['cmd']
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  if (/[\r\n]/u.test(trimmed)) return false

  const unquoted = stripQuotedText(trimmed)
  const withoutStdMerge = unquoted.replaceAll(/(?:^|\s)[12]?&?>&[12](?=\s|$)/gu, ' ')
  if (/[`<>]/u.test(withoutStdMerge) || withoutStdMerge.includes('$(')) return false

  const segments = unquoted
    .split(/&&|\|\||[;|]/u)
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0)
  if (segments.length === 0) return false

  let firstCmd: string | undefined
  for (const segment of segments) {
    const match = /^([A-Za-z0-9_.-]+)/u.exec(segment)
    if (match === null) return false
    const cmd = (match[1] ?? '').toLowerCase()
    if (EXCLUDED_SHELL_COMMANDS.has(cmd)) return false
    if (firstCmd === undefined) {
      firstCmd = cmd
    }
  }
  return firstCmd !== undefined && PLAIN_READ_SHELL_COMMANDS.has(firstCmd)
}

function isSkydiveTurnActive(agent: Agent): boolean {
  const getter: unknown = Reflect.get(agent.ctx, 'get')
  if (typeof getter !== 'function') return false
  const turns: unknown = Reflect.apply(getter, agent.ctx, ['avenloSkydiveTurns'])
  if (typeof turns !== 'object' || turns === null) return false
  const hasFn: unknown = Reflect.get(turns, 'has')
  return typeof hasFn === 'function' && Reflect.apply(hasFn, turns, [agent.session.id]) === true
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
  const readService = (holder: Context, serviceName: string): unknown => {
    const getter: unknown = Reflect.get(holder, 'get')
    return typeof getter === 'function' ? Reflect.apply(getter, holder, [serviceName]) : undefined
  }
  const presets = (readService(agent.ctx, 'agentPresets') ?? readService(ctx, 'agentPresets')) as OptionalPresetLookup | undefined
  const fromPreset = typeof presets?.serviceFor === 'function' ? presets.serviceFor(agent, 'compaction') : undefined
  const candidate = (fromPreset ?? readService(agent.ctx, 'compaction') ?? readService(ctx, 'compaction')) as CompactionBudgetLike | undefined
  if (typeof candidate?.resolveActivePressureBudgetTokens !== 'function') return undefined
  const budget = candidate.resolveActivePressureBudgetTokens(agent)
  return typeof budget === 'number' && Number.isFinite(budget) && budget > 0 ? budget : undefined
}

const NON_VERIFYING_SHELL_COMMANDS: ReadonlySet<string> = new Set([
  'pwd',
  'get-location',
  'gl',
  'cd',
  'set-location',
  'sl',
  'pushd',
  'popd',
  'echo',
  'write-output',
  'write-host',
  'printf',
  'which',
  'where',
  'get-command',
  'gcm',
  'stat',
  'wc',
  'find',
  'fd',
  'tree',
  'file',
  'du',
  'df',
  'more',
  'less',
  'bat',
  'uname',
  'whoami',
  'hostname',
  'date',
  'env',
  'printenv',
  'true',
  'false',
  'sleep',
  'start-sleep',
  'sort',
  'uniq',
  'cut',
  'tr',
  'readlink',
  'realpath',
  'basename',
  'dirname',
  'id',
  'test-path',
  'get-item',
  'gi',
  'get-itemproperty',
  'select-object',
  'select',
  'where-object',
  'measure-object',
  'measure',
  'sort-object',
  'format-table',
  'ft',
  'format-list',
  'fl',
  'out-string',
  'out-null',
])

const SHELL_VERIFICATION_COMMANDS: ReadonlySet<string> = new Set([
  'pnpm',
  'npm',
  'yarn',
  'bun',
  'bunx',
  'npx',
  'pnpx',
  'deno',
  'vitest',
  'jest',
  'mocha',
  'ava',
  'playwright',
  'cypress',
  'pytest',
  'cargo',
  'rustc',
  'tsc',
  'tsgo',
  'tsx',
  'oxlint',
  'eslint',
  'biome',
  'prettier',
  'stylelint',
  'ruff',
  'mypy',
  'pyright',
  'flake8',
  'pylint',
  'shellcheck',
  'node',
  'python',
  'python3',
  'py',
  'go',
  'mvn',
  'mvnw',
  'gradle',
  'gradlew',
  'make',
  'gmake',
  'nmake',
  'cmake',
  'ctest',
  'ninja',
  'dotnet',
  'flutter',
  'dart',
  'swift',
  'xcodebuild',
  'bazel',
  'just',
  'turbo',
  'nx',
  'gcc',
  'g++',
  'clang',
  'clang++',
  'javac',
  'java',
  'ruby',
  'rspec',
  'php',
  'phpunit',
  'mix',
  'zig',
  'uv',
  'poetry',
  'tox',
])

interface TargetPath {
  readonly normalized: string
  readonly display: string
}

const DIRECT_PATH_KEYS = ['path', 'file_path', 'filePath', 'target_file', 'targetFile'] as const
const PATCH_TEXT_KEYS = ['patch', 'input'] as const
const PATCH_FILE_HEADER_RE = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/gmu
const PATCH_MOVE_HEADER_RE = /^\*\*\*\s+Move\s+to:\s+(.+?)\s*$/gmu

function normalizeTargetPath(raw: string): TargetPath | undefined {
  const trimmed = raw.trim().replace(/^["']|["']$/gu, '').trim()
  if (trimmed.length === 0) return undefined
  const display = trimmed.length > 160 ? `…${trimmed.slice(-159)}` : trimmed
  const normalized = trimmed.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()
  return { normalized, display }
}

function extractTargetPaths(args: unknown): TargetPath[] {
  const results: TargetPath[] = []
  const seen = new Set<string>()
  const add = (raw: unknown): void => {
    if (typeof raw !== 'string') return
    const target = normalizeTargetPath(raw)
    if (target === undefined || seen.has(target.normalized)) return
    seen.add(target.normalized)
    results.push(target)
  }
  const addFromPatchText = (text: string): void => {
    for (const pattern of [PATCH_FILE_HEADER_RE, PATCH_MOVE_HEADER_RE]) {
      pattern.lastIndex = 0
      for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
        add(match[1])
      }
    }
  }

  if (typeof args === 'string') {
    addFromPatchText(args)
    return results
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return results
  const record = args as Record<string, unknown>
  for (const key of DIRECT_PATH_KEYS) {
    add(record[key])
  }
  const edits = record['edits']
  if (Array.isArray(edits)) {
    for (const entry of edits) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
      const editRecord = entry as Record<string, unknown>
      for (const key of DIRECT_PATH_KEYS) {
        add(editRecord[key])
      }
    }
  }
  if (results.length === 0) {
    for (const key of PATCH_TEXT_KEYS) {
      const val = record[key]
      if (typeof val === 'string' && val.length > 0) {
        addFromPatchText(val)
      }
    }
  }
  return results
}

function extractShellCommandText(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const record = args as Record<string, unknown>
  for (const key of ['command', 'cmd', 'CommandLine', 'script']) {
    const val = record[key]
    if (typeof val === 'string') return val.trim()
  }
  return undefined
}

function splitShellSegments(input: string): string[] {
  const segments: string[] = []
  let start = 0
  let quote: '"' | '\'' | undefined
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quote !== undefined) {
      if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        i += 1
        continue
      }
      if (ch === quote) quote = undefined
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      const seg = input.slice(start, i).trim()
      if (seg.length > 0) segments.push(seg)
      start = i + 1
      continue
    }
    if (ch === '|' || (ch === '&' && input[i + 1] === '&')) {
      const isDouble = input[i + 1] === ch
      const seg = input.slice(start, i).trim()
      if (seg.length > 0) segments.push(seg)
      if (isDouble) i += 1
      start = i + 1
    }
  }
  const tail = input.slice(start).trim()
  if (tail.length > 0) segments.push(tail)
  return segments
}

function extractSegmentCommand(segment: string): string | undefined {
  let remaining = segment.trim()
  while (remaining.length > 0) {
    if (remaining.startsWith('(') || remaining.startsWith('!')) {
      remaining = remaining.slice(1).trimStart()
      continue
    }
    if ((remaining.startsWith('&') || remaining.startsWith('.')) && remaining.length > 1 && /\s/u.test(remaining[1] ?? '')) {
      remaining = remaining.slice(1).trimStart()
      continue
    }
    break
  }
  for (let iter = 0; iter < 8 && remaining.length > 0; iter += 1) {
    const envMatch = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s*/u.exec(remaining)
    if (envMatch !== null) {
      remaining = remaining.slice(envMatch[0].length)
      continue
    }
    const wrapperMatch = /^(?:env|time|nohup|nice|sudo|command)\s+(?:-[a-z0-9-]+\s+)*/iu.exec(remaining)
    if (wrapperMatch !== null) {
      remaining = remaining.slice(wrapperMatch[0].length)
      continue
    }
    break
  }
  if (remaining.length === 0) return undefined

  let token = ''
  const first = remaining[0]
  if (first === '"' || first === '\'') {
    const closeIdx = remaining.indexOf(first, 1)
    token = closeIdx === -1 ? remaining.slice(1) : remaining.slice(1, closeIdx)
  } else {
    const wsIdx = remaining.search(/\s/u)
    token = wsIdx === -1 ? remaining : remaining.slice(0, wsIdx)
  }
  const slashIdx = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'))
  const base = (slashIdx === -1 ? token : token.slice(slashIdx + 1)).toLowerCase()
  const cmd = base.replace(/\.(?:exe|cmd|bat|ps1|sh)$/u, '')
  return cmd.length > 0 ? cmd : undefined
}

function isVerificationCall(toolName: string, args: unknown): boolean {
  if (NON_SHELL_VERIFICATION_TOOL_RE.test(toolName) || VERIFICATION_NAME_HINT_RE.test(toolName)) {
    return true
  }
  if (!SHELL_EXEC_TOOL_RE.test(toolName)) return false
  const rawCommand = extractShellCommandText(args)
  if (rawCommand === undefined) return true
  if (rawCommand.length === 0 || isPlainShellReadOrListCommand(args)) return false
  const segments = splitShellSegments(rawCommand)
  if (segments.length === 0) return false
  return segments.some((segment) => {
    const cmd = extractSegmentCommand(segment)
    if (cmd === undefined) return false
    if (
      PLAIN_READ_SHELL_COMMANDS.has(cmd)
      || NON_VERIFYING_SHELL_COMMANDS.has(cmd)
      || cmd === 'git'
    ) {
      return false
    }
    return SHELL_VERIFICATION_COMMANDS.has(cmd) || VERIFICATION_NAME_HINT_RE.test(cmd)
  })
}

function validateOptionalThresholds(values: number[], fieldName: string): number[] {
  for (const value of values) {
    if (!Number.isInteger(value) || value < 2) {
      throw /* plain-error: fail-loud plugin config validation at load time */ new Error(
        `repeat-tool-reminder: invalid ${fieldName} entry ${value} — every threshold must be an integer >= 2`,
      )
    }
  }
  if (new Set(values).size !== values.length) {
    throw /* plain-error: fail-loud plugin config validation at load time */ new Error(
      `repeat-tool-reminder: \`${fieldName}\` must not contain duplicates`,
    )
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
  /** Consecutive invalid-tool or schema-argument error streak within the current turn. */
  consecutiveSchemaOrUnknownErrors: number
  /** Whether the at-most-once-per-turn shell-vs-dedicated-`read` nudge has fired this turn. */
  shellReadNudgedThisTurn: boolean
  /** Total failed tool calls (including downstream blocks) observed in the current turn. */
  turnErrorCount: number
  /** Whether a non-blocked successful call occurred after `turnErrorCount >= 2` in the current turn. */
  turnRecoveredAfterError: boolean
  /** Whether the turn-stopping recovery self-critique steer has already fired this turn. */
  selfCritiqueSteered: boolean
  /** Highest context pressure tier (`0 | 1 | 2`) emitted for the current Layer-2 compaction count. */
  meterGen: number
  meterTier: 0 | 1 | 2
  /** Last Layer-2 `compaction/summary` count observed by tail `<task_anchor>` recitation. */
  anchorGen: number
  /** Last turn step number where a tail `<task_anchor>` was emitted (0 if none yet in this turn). */
  lastAnchoredStep: number
}

function createEmptyAgentState(meterGen: number, meterTier: 0 | 1 | 2, anchorGen = meterGen): AgentState {
  return {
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
    consecutiveSchemaOrUnknownErrors: 0,
    shellReadNudgedThisTurn: false,
    turnErrorCount: 0,
    turnRecoveredAfterError: false,
    selfCritiqueSteered: false,
    meterGen,
    meterTier,
    anchorGen,
    lastAnchoredStep: 0,
  }
}

/** Reset consecutive repeat, oscillation, and consecutive-error streaks while keeping per-turn edit/verify/meter state. */
function resetStreakCounters(state: AgentState | undefined): void {
  if (state === undefined) return
  state.lastKey = ''
  state.repeatCount = 0
  state.recentCalls.length = 0
  state.oscillationRun = 0
  state.errorTool = undefined
  state.errorCount = 0
  state.anyErrorStreak = 0
  state.recentErrorTools.length = 0
  state.consecutiveSchemaOrUnknownErrors = 0
}

interface SessionProjectionStateReader {
  stateOf?(session: Agent['session'], key: string): unknown
}

function readOptionalSessionProjection(ctx: Context, agent: Agent, key: string): unknown {
  const readonlyViewFn: unknown = Reflect.get(agent.session, 'readonlyView')
  if (typeof readonlyViewFn === 'function') {
    const view: unknown = Reflect.apply(readonlyViewFn, agent.session, [])
    if (typeof view === 'object' && view !== null) {
      const getStateFn: unknown = Reflect.get(view, 'getState')
      if (typeof getStateFn === 'function') {
        const entry: unknown = Reflect.apply(getStateFn, view, [key])
        if (typeof entry === 'object' && entry !== null) {
          const meta: unknown = Reflect.get(entry, 'meta')
          const hasError = typeof meta === 'object' && meta !== null && Reflect.get(meta, 'error') === true
          if (!hasError) {
            return Reflect.get(entry, 'value')
          }
        }
      }
    }
  }
  const readService = (holder: Context): unknown => {
    const getter: unknown = Reflect.get(holder, 'get')
    return typeof getter === 'function' ? Reflect.apply(getter, holder, ['sessionProjections']) : undefined
  }
  const candidate = readService(agent.ctx) ?? readService(ctx)
  if (typeof candidate !== 'object' || candidate === null) return undefined
  const reader = candidate as SessionProjectionStateReader
  return typeof reader.stateOf === 'function' ? reader.stateOf(agent.session, key) : undefined
}

function clipAnchorText(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/gu, ' ').trim()
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, maxChars - 1)}…`
}

function buildTailTaskAnchorText(ctx: Context, agent: Agent, state: AgentState | undefined): string | undefined {
  const lines: string[] = []
  const rawGoal = readOptionalSessionProjection(ctx, agent, 'goal')
  if (typeof rawGoal === 'object' && rawGoal !== null) {
    const current: unknown = Reflect.get(rawGoal, 'current')
    if (typeof current === 'object' && current !== null) {
      const goalObj: unknown = Reflect.get(current, 'goal')
      const target = typeof goalObj === 'object' && goalObj !== null ? goalObj : current
      const phase: unknown = Reflect.get(target, 'phase')
      const objective: unknown = Reflect.get(target, 'objective')
      if (typeof phase === 'string' && phase !== 'complete' && typeof objective === 'string' && objective.trim().length > 0) {
        lines.push(`Goal (${phase}): ${clipAnchorText(objective, 130)}`)
      }
    }
  }

  const rawTodos = readOptionalSessionProjection(ctx, agent, 'todos')
  if (Array.isArray(rawTodos) && rawTodos.length > 0) {
    let completed = 0
    const openItems: string[] = []
    for (const item of rawTodos) {
      if (typeof item !== 'object' || item === null) continue
      const status: unknown = Reflect.get(item, 'status')
      const content: unknown = Reflect.get(item, 'content')
      if (status === 'completed') {
        completed += 1
      } else if ((status === 'in_progress' || status === 'pending') && typeof content === 'string' && content.trim().length > 0) {
        if (openItems.length < 3) {
          openItems.push(`[${status}] ${clipAnchorText(content, 64)}`)
        }
      }
    }
    if (openItems.length > 0) {
      lines.push(`Todos (${completed}/${rawTodos.length} done): ${openItems.join('; ')}`)
    }
  }

  if (state !== undefined && state.mutatedPathsSinceCheck.size > 0) {
    const paths = [...state.mutatedPathsSinceCheck.values()].slice(0, 4).join(', ')
    const failSuffix = state.lastVerifyFailed !== undefined ? ` (last check failed: ${state.lastVerifyFailed})` : ''
    lines.push(`Unverified edits: ${paths}${failSuffix}`)
  } else if (state?.lastVerifyFailed !== undefined) {
    lines.push(`Last verification failed: ${state.lastVerifyFailed}`)
  }

  if (lines.length === 0) return undefined
  return `<task_anchor>\n${lines.join('\n')}\nStay focused on the next incomplete step and verify with real output before concluding.\n</task_anchor>`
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
  const selfCritiqueOnRecovery = config.selfCritiqueOnRecovery === true
  const contextPressureMeter = config.contextPressureMeter === true
  const tailTaskAnchor = config.tailTaskAnchor === true
  const tailAnchorStepInterval = config.tailAnchorStepInterval ?? 6
  if (!Number.isInteger(tailAnchorStepInterval) || tailAnchorStepInterval < 2) {
    throw /* plain-error: fail-loud plugin config validation at load time */ new Error(
      `repeat-tool-reminder: invalid tailAnchorStepInterval ${tailAnchorStepInterval} — must be an integer >= 2`,
    )
  }
  const includePatterns = (config.include as string[]).map(wildcardToRegExp)
  const excludePatterns = (config.exclude as string[]).map(wildcardToRegExp)
  const restartPatterns = (config.restartCountAfter as string[]).map(wildcardToRegExp)
  const argumentsPreviewChars = config.argumentsPreviewChars as number
  if (!Number.isInteger(argumentsPreviewChars) || argumentsPreviewChars < 1) {
    throw new Error(`repeat-tool-reminder: invalid argumentsPreviewChars ${argumentsPreviewChars} — must be an integer >= 1`)
  }

  const states = new WeakMap<Agent, AgentState>()
  const compactionCounts = new WeakMap<Session, number>()

  function readCompactionCount(session: Session): number {
    return compactionCounts.get(session) ?? 0
  }

  ctx.on('session/event', (session, event) => {
    const eventType: string = event.type
    if (eventType !== 'compaction/summary') return
    compactionCounts.set(session, (compactionCounts.get(session) ?? 0) + 1)
  }, { global: true })

  /** Whether a tool participates in the guard (untracked calls are transparent: they neither count nor reset). */
  function tracked(toolName: string): boolean {
    if (includePatterns.length > 0 && !includePatterns.some(pattern => pattern.test(toolName))) return false
    return !excludePatterns.some(pattern => pattern.test(toolName))
  }

  /**
   * Advance the calling agent's detection state for one model-direct attempt
   * and return at most one reminder to deliver:
   * 1. Consecutive identical-call threshold (highest priority).
   * 2. 2-step oscillation (`A -> B -> A -> B`, firing on complete cycles >= 2).
   * 3. Same-tool consecutive error threshold (`result.isError === true`).
   * 4. Cross-tool consecutive error threshold (`crossToolErrorThresholds`).
   * 5. Same-file edit thrashing threshold (`fileEditThresholds`).
   * 6. Repeated invalid-call streak (`UNKNOWN_TOOL` / schema-arg errors).
   * Nested executions (`exec.parent !== undefined`) neither count nor reset.
   * Counting happens here — in post-execute — because denied calls also flow
   * through this waterfall (`ToolRuntime.execute` routes a deny through the
   * same pipeline), and a model hammering a denied call is exactly the loop
   * worth breaking.
   */
  function observe(exec: ToolExecution, result: Readonly<ToolExecutionResult>): UserMessage | undefined {
    if (!exec.agent || exec.parent !== undefined) return undefined
    if (isSkydiveTurnActive(exec.agent)) return undefined
    if (!result.isError && restartPatterns.some(pattern => pattern.test(exec.name))) {
      resetStreakCounters(states.get(exec.agent))
      return undefined
    }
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

    // 3. Update same-tool, cross-tool, and invalid-call consecutive error counts.
    let errorTool: string | undefined
    let errorCount = 0
    let anyErrorStreak = 0
    const recentErrorTools = prev ? [...prev.recentErrorTools] : []
    const errorCode = result.error?.info?.code ?? ''
    let consecutiveSchemaOrUnknownErrors = prev?.consecutiveSchemaOrUnknownErrors ?? 0
    let turnErrorCount = prev?.turnErrorCount ?? 0
    let turnRecoveredAfterError = prev?.turnRecoveredAfterError ?? false
    if (result.isError) {
      errorTool = exec.name
      errorCount = prev !== undefined && prev.errorTool === exec.name ? prev.errorCount + 1 : 1
      anyErrorStreak = (prev?.anyErrorStreak ?? 0) + 1
      recentErrorTools.push(exec.name)
      if (recentErrorTools.length > 5) recentErrorTools.shift()
      consecutiveSchemaOrUnknownErrors = INVALID_CALL_CODES.has(errorCode)
        ? consecutiveSchemaOrUnknownErrors + 1
        : 0
      turnErrorCount += 1
      turnRecoveredAfterError = false
    } else {
      recentErrorTools.length = 0
      consecutiveSchemaOrUnknownErrors = 0
    }

    // 4. Track per-file edit thrashing and mutation/verification state for pre-completion checks.
    const fileEditCounts = prev ? prev.fileEditCounts : new Map<string, number>()
    const mutatedPathsSinceCheck = prev ? prev.mutatedPathsSinceCheck : new Map<string, string>()
    let lastVerifyFailed = prev?.lastVerifyFailed
    let editedPathDisplay: string | undefined
    let editedPathCount = 0
    if (FILE_MUTATION_TOOLS.has(exec.name)) {
      const targetPaths = extractTargetPaths(exec.arguments)
      if (targetPaths.length > 0) {
        for (const targetPath of targetPaths) {
          const nextCount = (fileEditCounts.get(targetPath.normalized) ?? 0) + 1
          fileEditCounts.set(targetPath.normalized, nextCount)
          if (editedPathDisplay === undefined && fileEditThresholdSet.has(nextCount)) {
            editedPathDisplay = targetPath.display
            editedPathCount = nextCount
          }
          if (!result.isError) {
            mutatedPathsSinceCheck.set(targetPath.normalized, targetPath.display)
            lastVerifyFailed = undefined
          }
        }
      } else if (!result.isError) {
        mutatedPathsSinceCheck.set(exec.name, exec.name)
        lastVerifyFailed = undefined
      }
    } else if (isVerificationCall(exec.name, exec.arguments)) {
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
      consecutiveSchemaOrUnknownErrors,
      shellReadNudgedThisTurn: prev?.shellReadNudgedThisTurn ?? false,
      turnErrorCount,
      turnRecoveredAfterError,
      selfCritiqueSteered: prev?.selfCritiqueSteered ?? false,
      meterGen: prev?.meterGen ?? readCompactionCount(exec.agent.session),
      meterTier: prev?.meterTier ?? 0,
      anchorGen: prev?.anchorGen ?? readCompactionCount(exec.agent.session),
      lastAnchoredStep: prev?.lastAnchoredStep ?? 0,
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

    // Priority 6: repeated invalid-call streak (`=== 2` or `=== 4` for unknown tool or schema/arg error).
    if (result.isError && (consecutiveSchemaOrUnknownErrors === 2 || consecutiveSchemaOrUnknownErrors === 4)) {
      const schemaHint = errorCode === 'UNKNOWN_TOOL'
        ? undefined
        : summarizeVisibleToolSchema(ctx, exec.agent, exec.name)
      const visibility: ToolSearchVisibility = {
        hasToolsSearch: isToolVisible(ctx, exec.agent, 'avenlo_tools_search'),
        isPtcMode: isToolVisible(ctx, exec.agent, 'run_code'),
        ...(schemaHint === undefined ? {} : { schemaHint }),
      }
      return createUserMessage({
        content: [{ type: 'text', text: invalidCallStreakReminder(exec.name, errorCode, visibility, consecutiveSchemaOrUnknownErrors) }],
        source: { ...REMINDER_SOURCE, form: 'notice', summary: `${exec.name} invalid × ${consecutiveSchemaOrUnknownErrors}` },
      })
    }

    return undefined
  }

  // Observe-and-enrich, never veto: count first (state advances regardless of
  // the downstream outcome), DELEGATE so a later listener can still block or
  // replace, update post-downstream recovery/shell-read state, then fold any
  // reminders onto whatever came back — additionalContexts rides both decision
  // variants (preserving downstream block feedback and structured error info),
  // while block decisions suppress recovery confirmation and shell nudges.
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const reminder = observe(exec, result)
    const downstream = await next()
    let shellNotice: UserMessage | undefined
    const isRestartSuccess = !result.isError && restartPatterns.some(pattern => pattern.test(exec.name))
    if (
      exec.agent !== undefined
      && exec.parent === undefined
      && !isSkydiveTurnActive(exec.agent)
      && !isRestartSuccess
      && tracked(exec.name)
    ) {
      const state = states.get(exec.agent)
      if (state !== undefined) {
        if (downstream.kind === 'block') {
          if (!result.isError) {
            state.turnErrorCount += 1
          }
          state.turnRecoveredAfterError = false
        } else if (!result.isError) {
          if (state.turnErrorCount >= 2) {
            state.turnRecoveredAfterError = true
          }
          if (
            !state.shellReadNudgedThisTurn
            && (exec.name === 'pwsh' || exec.name === 'bash')
            && isDedicatedReadVisible(ctx, exec.agent)
            && isPlainShellReadOrListCommand(exec.arguments)
          ) {
            state.shellReadNudgedThisTurn = true
            shellNotice = createUserMessage({
              content: [{ type: 'text', text: SHELL_READ_NUDGE_MESSAGE }],
              source: { ...REMINDER_SOURCE, form: 'notice', summary: 'prefer-dedicated-read-tool' },
            })
          }
        }
      }
    }
    if (reminder === undefined && shellNotice === undefined) return downstream
    if (downstream.kind === 'block') {
      return reminder !== undefined
        ? { ...downstream, additionalContexts: prependContext(reminder, downstream.additionalContexts) }
        : downstream
    }
    let additionalContexts: UserMessage[] = [...downstream.additionalContexts ?? []]
    if (reminder !== undefined) {
      additionalContexts = prependContext(reminder, additionalContexts)
    }
    if (shellNotice !== undefined) {
      additionalContexts.push(shellNotice)
    }
    return {
      ...downstream,
      additionalContexts,
    }
  })

  // A user interjection changes the context; repetition, oscillation, edit thrashing,
  // and error streaks across it are not a loop. When `contextPressureMeter` or
  // `tailTaskAnchor` is enabled, appends tail notices without mutating the static prefix.
  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next): Promise<PreStepDecision> => {
    const isFreshUserInput = messages.some(message => message.source.kind === 'user')
    const prevMeter = states.get(agent)
    const preNextGen = readCompactionCount(agent.session)
    if (isFreshUserInput) {
      if (step > 1 && prevMeter !== undefined) {
        // Mid-run steer (`step > 1`): reset only repeat, oscillation, and consecutive-error
        // streak counters while preserving per-turn edit/verify tracking and meter/anchor state.
        resetStreakCounters(prevMeter)
      } else if (prevMeter !== undefined && (contextPressureMeter || tailTaskAnchor)) {
        states.set(agent, createEmptyAgentState(prevMeter.meterGen, prevMeter.meterTier, prevMeter.anchorGen))
      } else {
        states.delete(agent)
      }
    } else if (step === 1 && prevMeter !== undefined) {
      // Non-user turn starters (pet/voice/goal/schedule) begin a fresh turn: reset per-turn
      // edit-thrashing, recovery, and pre-completion state without disturbing cross-turn repeat history.
      prevMeter.fileEditCounts.clear()
      prevMeter.mutatedPathsSinceCheck.clear()
      prevMeter.lastVerifyFailed = undefined
      prevMeter.preCompletionSteered = false
      prevMeter.consecutiveSchemaOrUnknownErrors = 0
      prevMeter.shellReadNudgedThisTurn = false
      prevMeter.turnErrorCount = 0
      prevMeter.turnRecoveredAfterError = false
      prevMeter.selfCritiqueSteered = false
      prevMeter.lastAnchoredStep = 0
    }
    const decision = await next()
    if (
      (!contextPressureMeter && !tailTaskAnchor)
      || isSkydiveTurnActive(agent)
      || decision.kind !== 'enter'
      || signal.aborted
      || (decision.messages.length === 0 && (step === 1 || messages.length > 0))
    ) {
      return decision
    }

    const appendedNotices: UserMessage[] = []
    const currentGen = readCompactionCount(agent.session)

    if (contextPressureMeter) {
      const meter = readOptionalTokenMeter(agent.ctx) ?? readOptionalTokenMeter(ctx)
      const contextWindow = agent.session.requestContext()?.contextWindow
      if (meter !== undefined && contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0) {
        const usedTokens = meter.measure(agent.session).totalTokens
        const compactionBudget = readOptionalCompactionBudget(ctx, agent)
        const effectiveBudget = compactionBudget !== undefined
          ? Math.min(compactionBudget, contextWindow)
          : contextWindow
        const ratio = usedTokens / effectiveBudget
        let tier: 0 | 1 | 2 = 0
        if (ratio >= 0.88) {
          tier = 2
        } else if (ratio >= 0.72) {
          tier = 1
        }
        if (tier > 0) {
          const cur = states.get(agent)
          const prevTier = cur !== undefined && cur.meterGen === currentGen ? cur.meterTier : 0
          if (tier > prevTier) {
            if (cur !== undefined) {
              cur.meterGen = currentGen
              cur.meterTier = tier
            } else {
              states.set(agent, createEmptyAgentState(currentGen, tier, preNextGen))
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
            appendedNotices.push(createUserMessage({
              content: [{ type: 'text', text: noticeText }],
              source: { ...REMINDER_SOURCE, form: 'notice', summary: `context ${pct}%` },
            }))
          }
        }
      }
    }

    if (tailTaskAnchor) {
      let cur = states.get(agent)
      if (cur === undefined) {
        cur = createEmptyAgentState(preNextGen, 0, preNextGen)
        states.set(agent, cur)
      }
      const postCompaction = currentGen > cur.anchorGen
      const hitStepCadence = step >= tailAnchorStepInterval
        && (cur.lastAnchoredStep === 0 || step - cur.lastAnchoredStep >= tailAnchorStepInterval)
      if (postCompaction || hitStepCadence) {
        const anchorText = buildTailTaskAnchorText(ctx, agent, cur)
        cur.anchorGen = currentGen
        if (anchorText !== undefined) {
          cur.lastAnchoredStep = step
          appendedNotices.push(createUserMessage({
            content: [{ type: 'text', text: anchorText }],
            source: { ...REMINDER_SOURCE, form: 'notice', summary: postCompaction ? 'post-compaction task anchor' : `task anchor step ${step}` },
          }))
        }
      }
    }

    if (appendedNotices.length === 0) return decision
    return {
      ...decision,
      messages: [...decision.messages, ...appendedNotices],
    }
  })

  // Optional Pre-Completion Verification & Recovery Self-Critique Gates:
  // each fires AT MOST ONCE per turn, and self-critique is suppressed whenever pre-completion already steered.
  if (preCompletionVerify || selfCritiqueOnRecovery) {
    ctx.on('agent/turn-stopping', ({ agent, signal }) => {
      if (signal.aborted || isSkydiveTurnActive(agent)) return
      const state = states.get(agent)
      if (state === undefined) return
      if (
        preCompletionVerify
        && !state.preCompletionSteered
        && (state.mutatedPathsSinceCheck.size > 0 || state.lastVerifyFailed !== undefined)
      ) {
        state.preCompletionSteered = true
        const paths = [...state.mutatedPathsSinceCheck.values()].slice(0, 6).join(', ')
        const text = state.lastVerifyFailed !== undefined
          ? `Pre-completion verification: the latest check (${state.lastVerifyFailed}) failed after modifying ${paths || 'workspace files'}. Run a passing verification check or explicitly report the remaining failure before concluding.`
          : `Pre-completion verification: you modified ${paths || 'workspace files'} in this turn without running a verification check (test, typecheck, build, or read-back) after the last edit. Run a targeted check or explicitly state what remains unverified before concluding.`
        agent.steer(createUserMessage({
          content: [{ type: 'text', text }],
          source: { ...REMINDER_SOURCE, form: 'notice', summary: 'pre-completion verification' },
        }))
        return
      }
      if (
        selfCritiqueOnRecovery
        && !state.preCompletionSteered
        && !state.selfCritiqueSteered
        && state.turnErrorCount >= 2
        && state.turnRecoveredAfterError
      ) {
        state.selfCritiqueSteered = true
        agent.steer(createUserMessage({
          content: [{ type: 'text', text: buildSelfCritiqueOnRecoveryMessage(ctx, agent) }],
          source: { ...REMINDER_SOURCE, form: 'notice', summary: 'recovery-self-critique' },
        }))
      }
    })
  }
}
