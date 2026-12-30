/**
 * Unified deterministic control-plane CLI for Avenlo verification, overhead audits, diff safety,
 * and safe ephemeral cache cleanup (Poteto Build-the-Lever pattern).
 *
 * Subcommands:
 *   doctor     Run environment, AST invariants, 24-task offline eval, and repo gates
 *   eval       Run the 24-task offline trace harness (optionally writing score.json + trace.jsonl)
 *   overhead   Measure Turn-1 static preset tool footprint (`standard` vs `chat` isolation)
 *   gates      Run curated repository verification gates (avenlo | docs | full)
 *   diff-audit Audit git working tree for protected-zone edits (ledger-aware), whitespace issues, and banned markers
 *   cleanup    Inspect or clean ephemeral `.dsh-build/avenlo-eval` outputs (dry-run by default)
 *
 * @module scripts/control-avenlo
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import {
  BASE_MOD_LEDGER_REL_PATH,
  loadBaseModLedger,
} from './avenlo-gates/base-mod-ledger.ts'
import {
  measureRealMountedToolOverhead,
  runAvenloOfflineEval,
  type AvenloOfflineEvalReport,
  type RealMountedToolOverheadReport,
  type StaticPresetIsolationSummary,
} from './eval-avenlo-harness.ts'
import {
  runCompactionProbes,
  type CompactionProbesReport,
} from './eval-compaction-probes.ts'
import {
  runMemorySotaEvaluation,
  type MemorySotaEvalReport,
} from './eval-memory-sota.ts'
import {
  isAvenloSourceFile, isProtectedChange, isScannedByVerifyInvariants, isStrictAvenloSource,
  PROTECTED_EXACT_PATHS, PROTECTED_PRESERVE_PREFIXES, PROTECTED_STRICT_PREFIXES, resolveControlledLockfileAllowlist,
} from './avenlo-gates/corpus.ts'
import {
  findEmptyCatchViolationsFromAst,
  findEslintDisableViolationsFromAst,
  findPotetoBoundaryViolationsFromAst,
  findUnjustifiedOxlintDisableViolationsFromAst,
  findUnknownCastViolationsFromAst,
  findUnsafeTypeEscapeViolationsFromAst,
  findWorkaroundCommentViolationsFromAst,
  loadFileSizeRatchet,
  scanRepository,
  type AvenloInvariantViolation,
} from './verify-avenlo-invariants.ts'

export {
  isAvenloSourceFile,
  PROTECTED_EXACT_PATHS,
  PROTECTED_PRESERVE_PREFIXES,
  PROTECTED_STRICT_PREFIXES,
}

const DEFAULT_DSH_ROOT = resolve(import.meta.dirname, '..')

/** Supported top-level subcommands for `control-avenlo.ts`. */
export type ControlSubcommand =
  | 'doctor'
  | 'eval'
  | 'overhead'
  | 'gates'
  | 'diff-audit'
  | 'cleanup'

/** Supported gate bundle scopes for `gates --scope`. */
export type GateScope = 'avenlo' | 'docs' | 'full'

/** Parsed CLI invocation request or usage error. */
export type ParsedControlRequest =
  | {
    readonly kind: 'help'
    readonly subcommand?: ControlSubcommand
  }
  | {
    readonly kind: 'error'
    readonly message: string
    readonly nextCommand: string
  }
  | {
    readonly kind: 'command'
    readonly subcommand: ControlSubcommand
    readonly json: boolean
    readonly quick: boolean
    readonly apply: boolean
    readonly scope: GateScope
    readonly outDir?: string
  }

/** Result of one executable verification check. */
export interface ControlCheckOutcome {
  readonly id: string
  readonly label: string
  readonly passed: boolean
  readonly durationMs: number
  readonly detail: string
  readonly nextCommand?: string
}

/** Structured report for `doctor`. */
export interface DoctorReport {
  readonly command: 'doctor'
  readonly ok: boolean
  readonly quick: boolean
  readonly dshRoot: string
  readonly nodeVersion: string
  readonly passedCount: number
  readonly totalCount: number
  readonly checks: readonly ControlCheckOutcome[]
  readonly nextCommands: readonly string[]
}

/** Structured report for `overhead`. */
export interface OverheadReport {
  readonly command: 'overhead'
  readonly ok: boolean
  readonly minAvenloSavedPercent: number
  readonly isolation: StaticPresetIsolationSummary
  readonly presets: RealMountedToolOverheadReport
  readonly nextCommand?: string
}

/** Structured report for `gates`. */
export interface GatesReport {
  readonly command: 'gates'
  readonly ok: boolean
  readonly scope: GateScope
  readonly passedCount: number
  readonly totalCount: number
  readonly gates: readonly ControlCheckOutcome[]
  readonly nextCommands: readonly string[]
}

/** One issue surfaced by `diff-audit`. */
export interface DiffAuditIssue {
  readonly category:
    | 'protected-zone'
    | 'git-diff-check'
    | 'git-status-error'
    | 'banned-comment'
    | 'unknown-cast'
    | 'empty-catch'
    | 'unsafe-type-escape'
    | 'poteto-boundary'
  readonly file: string
  readonly detail: string
  readonly nextCommand: string
}

/** Structured report for `diff-audit`. */
export interface DiffAuditReport {
  readonly command: 'diff-audit'
  readonly ok: boolean
  readonly dshRoot: string
  readonly gitRoot: string
  readonly changedFiles: readonly string[]
  readonly issues: readonly DiffAuditIssue[]
  readonly nextCommands: readonly string[]
}

/** One ephemeral artifact entry discovered by `cleanup`. */
export interface CleanupTargetEntry {
  readonly relativePath: string
  readonly exists: boolean
  readonly bytes: number
  readonly fileCount: number
  readonly deleted: boolean
}

/** Structured report for `cleanup`. */
export interface CleanupReport {
  readonly command: 'cleanup'
  readonly ok: boolean
  readonly dryRun: boolean
  readonly dshRoot: string
  readonly targets: readonly CleanupTargetEntry[]
  readonly totalBytes: number
  readonly nextCommand?: string
}

const VALID_SUBCOMMANDS = new Set<string>([
  'doctor',
  'eval',
  'overhead',
  'gates',
  'diff-audit',
  'cleanup',
])

const VALID_SCOPES = new Set<string>(['avenlo', 'docs', 'full'])

/** One parsed entry from `git status --porcelain=v1`. */
export interface ChangedFileEntry {
  readonly status: string
  readonly path: string
}

const SAFE_CLEANUP_TARGETS = [
  '.dsh-build/avenlo-eval',
] as const

interface RepoScriptGateSpec {
  readonly id: string
  readonly label: string
  readonly script: string
  readonly args?: readonly string[]
  readonly npmScript: string
  readonly scopes: readonly GateScope[]
}

const REPO_GATES: readonly RepoScriptGateSpec[] = [
  { id: 'verify-avenlo-invariants', label: 'Avenlo AST & wiring invariants', script: 'scripts/verify-avenlo-invariants.ts', npmScript: 'verify-avenlo-invariants', scopes: ['avenlo', 'full'] },
  { id: 'verify-cordis-config', label: 'Cordis bundle & patch config', script: 'scripts/verify-cordis-config.ts', npmScript: 'verify-cordis-config', scopes: ['avenlo', 'full'] },
  { id: 'verify-no-unknown-casts', label: 'No new `as unknown as` assertions', script: 'scripts/verify-no-unknown-casts.ts', npmScript: 'verify-no-unknown-casts', scopes: ['avenlo', 'full'] },
  { id: 'verify-concrete-terms', label: 'Concrete terms check', script: 'scripts/verify-concrete-terms.ts', npmScript: 'verify-concrete-terms', scopes: ['avenlo', 'docs', 'full'] },
  { id: 'verify-md-links', label: 'Markdown relative links', script: 'scripts/verify-md-links.ts', npmScript: 'verify-md-links', scopes: ['docs', 'full'] },
  { id: 'verify-md-wrap', label: 'Markdown single-line paragraphs', script: 'scripts/verify-md-wrap.ts', npmScript: 'verify-md-wrap', scopes: ['docs', 'full'] },
  { id: 'verify-doc-budgets', label: 'Standing doc wordcount ceilings', script: 'scripts/verify-doc-budgets.ts', npmScript: 'verify-doc-budgets', scopes: ['docs', 'full'] },
  { id: 'verify-skill-invocation-metadata', label: 'Skill invocation metadata alignment', script: 'scripts/verify-skill-invocation-metadata.ts', npmScript: 'verify-skill-invocation-metadata', scopes: ['docs', 'full'] },
  { id: 'verify-package-readme-model-experience', label: 'Package README model-experience sections', script: 'scripts/verify-package-readme-model-experience.ts', npmScript: 'verify-package-readme-model-experience', scopes: ['docs', 'full'] },
  { id: 'verify-package-readme-limitations', label: 'Package README limitations sections', script: 'scripts/verify-package-readme-limitations.ts', npmScript: 'verify-package-readme-limitations', scopes: ['docs', 'full'] },
]

function isControlSubcommand(value: string): value is ControlSubcommand {
  return VALID_SUBCOMMANDS.has(value)
}

function isGateScope(value: string): value is GateScope {
  return VALID_SCOPES.has(value)
}

function normalizePosix(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

/**
 * Render top-level or subcommand-specific `--help` text.
 */
export function renderHelp(subcommand?: ControlSubcommand): string {
  if (subcommand === undefined) {
    return [
      'Avenlo Deterministic Control CLI (`scripts/control-avenlo.ts`)',
      '',
      'Usage:',
      '  pnpm run control-avenlo -- <subcommand> [options]',
      '  pnpm exec tsx scripts/control-avenlo.ts <subcommand> [options]',
      '',
      'Subcommands:',
      '  doctor       Run health checks: Node runtime, invariants, 24-task eval, compaction/memory probes, and gates',
      '  eval         Run the 24-task offline trace harness (optional --out <dir>)',
      '  overhead     Measure Turn-1 static preset tool footprint (`standard` vs `chat` isolation)',
      '  gates        Run curated repository verification gates (--scope avenlo|docs|full)',
      '  diff-audit   Inspect working tree for protected-zone edits (ledger-aware), whitespace issues, and banned markers',
      '  cleanup      Inspect or remove ephemeral `.dsh-build/avenlo-eval` outputs (dry-run by default)',
      '',
      'Global Options:',
      '  --json       Emit single-document machine-readable JSON to stdout',
      '  -h, --help   Show top-level or subcommand help',
      '',
      'Exit Codes:',
      '  0  All checks passed',
      '  1  One or more checks failed (inspect nextCommand in output)',
      '  2  Invalid CLI arguments or unknown subcommand',
      '',
      'Examples:',
      '  pnpm run control-avenlo -- doctor --quick --json',
      '  pnpm run control-avenlo -- eval --out .dsh-build/avenlo-eval --json',
      '  pnpm run control-avenlo -- gates --scope docs --json',
      '  pnpm run control-avenlo -- diff-audit --json',
      '  pnpm run control-avenlo -- cleanup --json',
      '  pnpm run control-avenlo -- cleanup --apply --json',
    ].join('\n')
  }

  switch (subcommand) {
    case 'doctor':
      return [
        'Usage: pnpm run control-avenlo -- doctor [--quick] [--json]',
        '',
        'Checks Node version (^24.22.3 || >=26.13.1), Avenlo AST/wiring invariants, 24-task offline eval,',
        'real mounted Turn-1 static preset isolation (`standard` vs `chat`), compaction probes, memory SOTA',
        'evaluation, ledger-aware working-tree diff-audit, and repository verification gates.',
        '',
        'Options:',
        '  --quick   Skip slower full-corpus Markdown/doc gates; keep invariants + offline eval + compaction/memory probes + diff-audit',
        '  --json    Output structured JSON report',
      ].join('\n')
    case 'eval':
      return [
        'Usage: pnpm run control-avenlo -- eval [--out <dir>] [--json]',
        '',
        'Runs the 24-task deterministic offline trace regression harness across all 6 Avenlo 0.4 domains.',
        '',
        'Options:',
        '  --out <dir>  Persist Meta-Harness `score.json` and `trace.jsonl` into <dir>',
        '  --json       Output structured JSON report',
      ].join('\n')
    case 'overhead':
      return [
        'Usage: pnpm run control-avenlo -- overhead [--json]',
        '',
        'Measures real mounted Turn-1 `ctx.tools.getAll(agent)` static tool bytes and estimated tokens',
        'across booted 0.4 preset registries (`standard`, `chat`, `ptc`, `cordis`, `minimal`).',
        'Fails with exit code 1 if `standard` leaks chat-only/retired tools or Avenlo schema reduction falls below 50%.',
      ].join('\n')
    case 'gates':
      return [
        'Usage: pnpm run control-avenlo -- gates [--scope avenlo|docs|full] [--json]',
        '',
        'Runs deterministic repository verification scripts and returns actionable remediation commands.',
        '',
        'Options:',
        '  --scope <name>  Select gate group: avenlo (default), docs, or full',
        '  --json          Output structured JSON report',
      ].join('\n')
    case 'diff-audit':
      return [
        'Usage: pnpm run control-avenlo -- diff-audit [--json]',
        '',
        'Audits git working tree changes for:',
        '  1. Protected-zone modifications (unregistered `packages/core/*` outside `docs/architecture/avenlo-base-modifications.md`, `packages/client/ui-primitives/*`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `docs/assets/showcase/*`)',
        '  2. Whitespace and conflict markers (`git diff --check`)',
        '  3. Banned workaround comments or `as unknown as` casts in modified Avenlo source files',
      ].join('\n')
    case 'cleanup':
      return [
        'Usage: pnpm run control-avenlo -- cleanup [--apply] [--json]',
        '',
        'Scans allowlisted ephemeral eval/cache directories (`.dsh-build/avenlo-eval`).',
        'Defaults to dry-run mode; pass `--apply` to delete discovered ephemeral files.',
        '',
        'Options:',
        '  --apply   Actually remove allowlisted ephemeral targets (default: dry-run)',
        '  --json    Output structured JSON report',
      ].join('\n')
  }
}

/**
 * Parse raw argv tokens (excluding node executable and script path) into a validated request.
 */
export function parseControlArgs(argv: readonly string[]): ParsedControlRequest {
  const args = argv.filter(token => token !== '--')
  if (args.length === 0) {
    return { kind: 'help' }
  }
  const first = args[0] ?? ''
  if (first === '-h' || first === '--help' || first === 'help') {
    const maybeSub = args[1]
    if (maybeSub !== undefined && isControlSubcommand(maybeSub)) {
      return { kind: 'help', subcommand: maybeSub }
    }
    return { kind: 'help' }
  }
  if (!isControlSubcommand(first)) {
    return {
      kind: 'error',
      message: `Unknown subcommand "${first}". Valid subcommands: doctor, eval, overhead, gates, diff-audit, cleanup.`,
      nextCommand: 'pnpm run control-avenlo -- --help',
    }
  }

  let json = false
  let quick = false
  let apply = false
  let scope: GateScope = 'avenlo'
  let outDir: string | undefined

  for (let i = 1; i < args.length; i += 1) {
    const flag = args[i] ?? ''
    if (flag === '-h' || flag === '--help') {
      return { kind: 'help', subcommand: first }
    }
    if (flag === '--json') {
      json = true
      continue
    }
    if (flag === '--quick' && first === 'doctor') {
      quick = true
      continue
    }
    if (flag === '--apply' && first === 'cleanup') {
      apply = true
      continue
    }
    if (flag === '--dry-run' && first === 'cleanup') {
      apply = false
      continue
    }
    if (flag === '--scope' && first === 'gates') {
      const value = args[i + 1]
      if (value === undefined || !isGateScope(value)) {
        return {
          kind: 'error',
          message: `Invalid --scope value "${value ?? '<missing>'}". Expected one of: avenlo, docs, full.`,
          nextCommand: 'pnpm run control-avenlo -- gates --scope avenlo --json',
        }
      }
      scope = value
      i += 1
      continue
    }
    if (flag === '--out' && first === 'eval') {
      const value = args[i + 1]
      if (value === undefined || value.startsWith('-')) {
        return {
          kind: 'error',
          message: 'Flag --out requires a destination directory path.',
          nextCommand: 'pnpm run control-avenlo -- eval --out .dsh-build/avenlo-eval --json',
        }
      }
      outDir = value
      i += 1
      continue
    }
    return {
      kind: 'error',
      message: `Unsupported option "${flag}" for subcommand "${first}".`,
      nextCommand: `pnpm run control-avenlo -- ${first} --help`,
    }
  }

  return {
    kind: 'command',
    subcommand: first,
    json,
    quick,
    apply,
    scope,
    ...(outDir === undefined ? {} : { outDir }),
  }
}

interface SpawnOutcome {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly error?: Error
}

function spawnCommandAsync(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<SpawnOutcome> {
  return new Promise((resolveOutcome) => {
    const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      resolveOutcome({
        status: null,
        stdout,
        stderr,
        error: new Error(`${command} timed out after ${String(timeoutMs)}ms`),
      })
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer | string) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk: Buffer | string) => { stderr += String(chunk) })
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveOutcome({ status: null, stdout, stderr, error })
    })
    child.once('close', (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveOutcome({ status, stdout, stderr })
    })
  })
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex
      nextIndex += 1
      results[index] = await worker(items[index] as T)
    }
  })
  await Promise.all(runners)
  return results
}

async function runTsxScriptGateAsync(dshRoot: string, spec: RepoScriptGateSpec): Promise<ControlCheckOutcome> {
  const started = performance.now()
  const tsxCli = resolve(dshRoot, 'node_modules/tsx/dist/cli.mjs')
  const scriptPath = resolve(dshRoot, spec.script)
  if (!existsSync(tsxCli)) {
    return {
      id: spec.id,
      label: spec.label,
      passed: false,
      durationMs: Number((performance.now() - started).toFixed(1)),
      detail: `Missing tsx runtime at ${tsxCli}`,
      nextCommand: 'pnpm install --frozen-lockfile',
    }
  }
  const proc = await spawnCommandAsync(
    process.execPath,
    [tsxCli, scriptPath, ...(spec.args ?? [])],
    dshRoot,
    120_000,
  )
  const durationMs = Number((performance.now() - started).toFixed(1))
  const combined = `${proc.stdout}\n${proc.stderr}`.trim()
  const firstLine = combined.split(/\r?\n/).find(line => line.trim().length > 0) ?? ''
  if (proc.status === 0) {
    return {
      id: spec.id,
      label: spec.label,
      passed: true,
      durationMs,
      detail: firstLine || 'PASS',
    }
  }
  return {
    id: spec.id,
    label: spec.label,
    passed: false,
    durationMs,
    detail: firstLine || (proc.error ? proc.error.message : `exit ${String(proc.status ?? -1)}`),
    nextCommand: `pnpm run ${spec.npmScript}`,
  }
}

async function runGatesCommand(
  scope: GateScope,
  dshRoot: string = DEFAULT_DSH_ROOT,
  options: { readonly excludeIds?: ReadonlySet<string> } = {},
): Promise<GatesReport> {
  const selected = REPO_GATES.filter(
    spec => spec.scopes.includes(scope) && !(options.excludeIds?.has(spec.id) ?? false),
  )
  const concurrency = Math.max(1, Math.min(selected.length, availableParallelism(), 6))
  const gates = await mapWithConcurrency(selected, concurrency, spec => runTsxScriptGateAsync(dshRoot, spec))
  const passedCount = gates.filter(g => g.passed).length
  const nextCommands = gates.flatMap(g => g.passed || g.nextCommand === undefined ? [] : [g.nextCommand])
  return {
    command: 'gates',
    ok: passedCount === gates.length,
    scope,
    passedCount,
    totalCount: gates.length,
    gates,
    nextCommands,
  }
}

const DEFAULT_MIN_AVENLO_SAVED_PERCENT = 50

/**
 * Measure live Turn-1 static tool schema footprint across booted 0.4 preset registries
 * (`standard` vs `chat`, plus `ptc`, `cordis`, `minimal`) via `ctx.tools.getAll(agent)`.
 */
export async function runOverheadCommand(
  minAvenloSavedPercent: number = DEFAULT_MIN_AVENLO_SAVED_PERCENT,
  dshRoot: string = DEFAULT_DSH_ROOT,
): Promise<OverheadReport> {
  const presets = await measureRealMountedToolOverhead({ dshRoot })
  const isolation = presets.isolation
  const ok = isolation.zeroRetiredTools
    && isolation.standardHasZeroChatOnlyLeaks
    && isolation.avenloSavedPercentVsChat >= minAvenloSavedPercent
  return {
    command: 'overhead',
    ok,
    minAvenloSavedPercent,
    isolation,
    presets,
    ...(ok ? {} : { nextCommand: 'pnpm exec vitest run scripts/eval-avenlo-harness.spec.ts' }),
  }
}

/** Options controlling `auditChangedFiles` protected-zone and legacy silent-catch allowances. */
export interface AuditChangedFilesOptions {
  readonly silentCatchCeilings?: Readonly<Record<string, number>>
  readonly registeredBaseModPaths?: ReadonlySet<string>
  readonly allowControlledLockfiles?: ReadonlySet<string>
}

/**
 * Pure audit helper inspecting changed repository-relative entries and optional file texts.
 * Uses the shared corpus & ledger-aware protected-zone table from `scripts/avenlo-gates/corpus.ts`.
 */
export function auditChangedFiles(
  changedEntries: readonly (string | ChangedFileEntry)[],
  readSource: (relPosix: string) => string | undefined,
  options: AuditChangedFilesOptions = {},
): DiffAuditIssue[] {
  const issues: DiffAuditIssue[] = []
  const protectedOpts = {
    ...(options.registeredBaseModPaths === undefined ? {} : { registeredBaseModPaths: options.registeredBaseModPaths }),
    ...(options.allowControlledLockfiles === undefined ? {} : { allowControlledLockfiles: options.allowControlledLockfiles }),
  }
  for (const rawEntry of changedEntries) {
    const rawFile = typeof rawEntry === 'string' ? rawEntry : rawEntry.path
    const status = typeof rawEntry === 'string' ? ' M' : rawEntry.status
    const file = normalizePosix(rawFile)
    if (isProtectedChange(file, status, protectedOpts)) {
      const isUntracked = status === '??'
      issues.push({
        category: 'protected-zone',
        file,
        detail: isUntracked
          ? `Protected path "${file}" was added (??) in working tree.`
          : `Protected path "${file}" was modified (${status.trim()}) in working tree.`,
        nextCommand: isUntracked ? `git clean -fd -- "${file}"` : `git checkout -- "${file}"`,
      })
      continue
    }
    if (!isAvenloSourceFile(file)) continue
    const content = readSource(file)
    if (content === undefined) continue
    const isTestFile = /(?:^|\/)tests\/|\.(?:spec|test|e2e)\.(?:[cm]?[jt]s|[jt]sx)$/.test(file)
    const sf = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
    const isFullInvariantFile = isStrictAvenloSource(file)
    const fullInvariantCmd = isFullInvariantFile
      ? 'pnpm run verify-avenlo-invariants'
      : 'pnpm run control-avenlo -- diff-audit --json'
    const potetoInvariantCmd = isScannedByVerifyInvariants(file)
      ? 'pnpm run verify-avenlo-invariants'
      : 'pnpm run control-avenlo -- diff-audit --json'
    if (findWorkaroundCommentViolationsFromAst(file, sf, content).length > 0) {
      issues.push({
        category: 'banned-comment',
        file,
        detail: `Modified Avenlo source "${file}" contains a WORKAROUND/HACK/TEMPORARY marker comment.`,
        nextCommand: fullInvariantCmd,
      })
    }
    if (findEslintDisableViolationsFromAst(file, sf, content).length > 0) {
      issues.push({
        category: 'banned-comment',
        file,
        detail: `Modified Avenlo source "${file}" contains an inert ESLint suppression comment (repo runs oxlint).`,
        nextCommand: fullInvariantCmd,
      })
    }
    if (findUnjustifiedOxlintDisableViolationsFromAst(file, sf, content).length > 0) {
      issues.push({
        category: 'banned-comment',
        file,
        detail: `Modified Avenlo source "${file}" contains an oxlint-disable directive without a non-empty "-- <reason>" justification.`,
        nextCommand: potetoInvariantCmd,
      })
    }
    if (!isTestFile) {
      if (findUnknownCastViolationsFromAst(file, sf).length > 0) {
        issues.push({
          category: 'unknown-cast',
          file,
          detail: `Modified Avenlo source "${file}" introduces an \`as unknown as\` or \`<T><unknown>\` type assertion.`,
          nextCommand: 'pnpm run verify-no-unknown-casts',
        })
      }
      if (isFullInvariantFile) {
        const ceilings = options.silentCatchCeilings
        const maxLegacySilentPromiseCatches = ceilings !== undefined && Object.hasOwn(ceilings, file)
          ? (ceilings[file] ?? 0)
          : 0
        if (findEmptyCatchViolationsFromAst(file, sf, { maxLegacySilentPromiseCatches }).length > 0) {
          issues.push({
            category: 'empty-catch',
            file,
            detail: `Modified Avenlo source "${file}" swallows errors in an empty catch block or silent .catch() handler.`,
            nextCommand: fullInvariantCmd,
          })
        }
        if (findUnsafeTypeEscapeViolationsFromAst(file, sf, content).length > 0) {
          issues.push({
            category: 'unsafe-type-escape',
            file,
            detail: `Modified Avenlo source "${file}" introduces \`as any\`, \`<any>\`, explicit \`any\`, \`as never\`, or an unlinked \`@ts-ignore\`/\`@ts-nocheck\`/\`@ts-expect-error\` directive.`,
            nextCommand: fullInvariantCmd,
          })
        }
      }
    }
    if (findPotetoBoundaryViolationsFromAst(file, sf).length > 0) {
      issues.push({
        category: 'poteto-boundary',
        file,
        detail: `Modified Avenlo source "${file}" violates a Poteto Layer-2 boundary invariant.`,
        nextCommand: potetoInvariantCmd,
      })
    }
  }
  return issues
}

export function resolveAuditGitRoot(dshRoot: string): { readonly gitRoot: string; readonly dshPrefix: string } {
  const parent = resolve(dshRoot, '..')
  if (basename(dshRoot).toLowerCase() === 'dsh' && existsSync(resolve(parent, '.git'))) {
    const tracked = spawnSync('git', ['ls-files', '--error-unmatch', 'dsh/package.json'], {
      cwd: parent,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    })
    if (tracked.status === 0) return { gitRoot: parent, dshPrefix: 'dsh/' }
  }
  return { gitRoot: dshRoot, dshPrefix: '' }
}

/**
 * Parse NUL-delimited `git -c core.quotePath=false status --porcelain=v1 -z` stdout
 * without corrupting non-ASCII paths, spaces, or rename/copy pairs.
 */
export function parseGitStatusPorcelainZ(
  stdout: string,
  dshPrefix: string = '',
  options: {
    readonly registeredBaseModPaths?: ReadonlySet<string>
    readonly allowControlledLockfiles?: ReadonlySet<string>
  } = {},
): ChangedFileEntry[] {
  const entries: ChangedFileEntry[] = []
  const tokens = stdout.split('\0')
  const protectedOpts = {
    ...(options.registeredBaseModPaths === undefined ? {} : { registeredBaseModPaths: options.registeredBaseModPaths }),
    ...(options.allowControlledLockfiles === undefined ? {} : { allowControlledLockfiles: options.allowControlledLockfiles }),
  }
  const pushScoped = (status: string, rawPath: string): void => {
    const finalPath = normalizePosix(rawPath)
    if (finalPath.length === 0) return
    if (dshPrefix.length > 0) {
      if (!finalPath.startsWith(dshPrefix)) return
      entries.push({ status, path: finalPath.slice(dshPrefix.length) })
    } else {
      entries.push({ status, path: finalPath })
    }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? ''
    if (token.length < 4) continue
    const status = token.slice(0, 2)
    const rawPath = token.slice(3)
    const isRenameOrCopy = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C'
    if (isRenameOrCopy) {
      const origRawPath = tokens[i + 1] ?? ''
      i += 1
      const origNorm = normalizePosix(origRawPath)
      // Git reports only byte-identical moves with --find-renames=100%. Keep unstaged edits visible.
      if (status === 'R ' && !dshPrefix && origNorm === `dsh/${rawPath}`) continue
      const origRel = dshPrefix.length > 0
        ? (origNorm.startsWith(dshPrefix) ? origNorm.slice(dshPrefix.length) : '')
        : origNorm
      if (origRel.length > 0 && isProtectedChange(origRel, ' D', protectedOpts)) {
        entries.push({ status: ' D', path: origRel })
      }
    }
    pushScoped(status, rawPath)
  }
  return entries
}

function firstSpawnMessage(proc: SpawnOutcome, fallback: string): string {
  const line = `${proc.stdout}\n${proc.stderr}`.split(/\r?\n/).map(l => l.trim()).find(l => l.length > 0)
  return line ?? (proc.error ? proc.error.message : fallback)
}

function buildDiffAuditReport(
  dshRoot: string,
  gitRoot: string,
  dshPrefix: string,
  statusProc: SpawnOutcome,
  diffCheckProc: SpawnOutcome,
  cachedDiffCheckProc: SpawnOutcome,
): DiffAuditReport {
  const issues: DiffAuditIssue[] = []
  const changedEntries: ChangedFileEntry[] = []

  let registeredBaseModPaths: ReadonlySet<string> | undefined
  if (existsSync(resolve(dshRoot, BASE_MOD_LEDGER_REL_PATH))) {
    const ledger = loadBaseModLedger(dshRoot)
    if (ledger.parseViolations.length === 0) {
      registeredBaseModPaths = new Set(ledger.byPath.keys())
    } else {
      issues.push({
        category: 'protected-zone',
        file: BASE_MOD_LEDGER_REL_PATH,
        detail: `Base-modifications ledger has ${String(ledger.parseViolations.length)} parse error(s); failing closed on protected zones.`,
        nextCommand: 'pnpm run verify-avenlo-invariants',
      })
    }
  }

  if (statusProc.status !== 0) {
    issues.push({
      category: 'git-status-error',
      file: '.',
      detail: firstSpawnMessage(statusProc, `git status failed with exit ${String(statusProc.status ?? -1)}`),
      nextCommand: 'git status --short',
    })
  } else {
    changedEntries.push(...parseGitStatusPorcelainZ(
      statusProc.stdout,
      dshPrefix,
      registeredBaseModPaths === undefined ? {} : { registeredBaseModPaths },
    ))
  }

  if (diffCheckProc.status !== 0) {
    issues.push({
      category: 'git-diff-check',
      file: '.',
      detail: firstSpawnMessage(diffCheckProc, 'git diff --check reported whitespace or conflict marker errors'),
      nextCommand: dshPrefix.length > 0 ? 'git diff --check -- dsh' : 'git diff --check',
    })
  }

  if (cachedDiffCheckProc.status !== 0) {
    issues.push({
      category: 'git-diff-check',
      file: '.',
      detail: `[staged] ${firstSpawnMessage(cachedDiffCheckProc, 'git diff --cached --check reported staged whitespace or conflict marker errors')}`,
      nextCommand: dshPrefix.length > 0 ? 'git diff --cached --check -- dsh' : 'git diff --cached --check',
    })
  }

  let silentCatchCeilings: Readonly<Record<string, number>> | undefined
  if (existsSync(resolve(dshRoot, 'scripts/avenlo-file-size-ratchet.json'))) {
    silentCatchCeilings = loadFileSizeRatchet(dshRoot).legacySilentPromiseCatchCeilings
  }

  const allowControlledLockfiles = resolveControlledLockfileAllowlist(changedEntries.map(e => e.path))
  const fileIssues = auditChangedFiles(changedEntries, (relPosix) => {
    const abs = resolve(dshRoot, relPosix)
    if (!existsSync(abs)) return undefined
    try { return readFileSync(abs, 'utf8') } catch { return undefined }
  }, {
    ...(silentCatchCeilings === undefined ? {} : { silentCatchCeilings }),
    ...(registeredBaseModPaths === undefined ? {} : { registeredBaseModPaths }),
    ...(allowControlledLockfiles === undefined ? {} : { allowControlledLockfiles }),
  })
  issues.push(...fileIssues)

  const nextCommands = [...new Set(issues.map(issue => issue.nextCommand))]
  return {
    command: 'diff-audit',
    ok: issues.length === 0,
    dshRoot,
    gitRoot,
    changedFiles: changedEntries.map(e => e.path),
    issues,
    nextCommands,
  }
}

function diffCheckGitArgs(dshPrefix: string, cached: boolean): readonly string[] {
  const base = cached
    ? ['-c', 'core.quotePath=false', 'diff', '--cached', '--check']
    : ['-c', 'core.quotePath=false', 'diff', '--check']
  return dshPrefix.length > 0 ? [...base, '--', 'dsh'] : base
}

/**
 * Audit the live git working tree (preferring the owning outer Avenlo repo only when it tracks
 * `dsh/package.json`) for protected-zone edits, unstaged + staged whitespace errors, and banned
 * markers in changed Avenlo source files. Fails closed if `git status` exits non-zero.
 */
export function runDiffAuditCommand(dshRoot: string = DEFAULT_DSH_ROOT): DiffAuditReport {
  const { gitRoot, dshPrefix } = resolveAuditGitRoot(dshRoot)
  const opts = { cwd: gitRoot, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' as const, windowsHide: true, timeout: 30_000 }
  const runSync = (args: readonly string[]): SpawnOutcome => {
    const proc = spawnSync('git', args, opts)
    return {
      status: proc.status,
      stdout: proc.stdout || '',
      stderr: proc.stderr || '',
      ...(proc.error === undefined ? {} : { error: proc.error }),
    }
  }
  return buildDiffAuditReport(
    dshRoot,
    gitRoot,
    dshPrefix,
    runSync(['-c', 'core.quotePath=false', 'status', '--find-renames=100%', '--porcelain=v1', '-uall', '-z']),
    runSync(diffCheckGitArgs(dshPrefix, false)),
    runSync(diffCheckGitArgs(dshPrefix, true)),
  )
}

async function runDiffAuditCommandAsync(dshRoot: string = DEFAULT_DSH_ROOT): Promise<DiffAuditReport> {
  const { gitRoot, dshPrefix } = resolveAuditGitRoot(dshRoot)
  const [statusProc, diffCheckProc, cachedDiffCheckProc] = await Promise.all([
    spawnCommandAsync('git', ['-c', 'core.quotePath=false', 'status', '--find-renames=100%', '--porcelain=v1', '-uall', '-z'], gitRoot, 30_000),
    spawnCommandAsync('git', diffCheckGitArgs(dshPrefix, false), gitRoot, 30_000),
    spawnCommandAsync('git', diffCheckGitArgs(dshPrefix, true), gitRoot, 30_000),
  ])
  return buildDiffAuditReport(dshRoot, gitRoot, dshPrefix, statusProc, diffCheckProc, cachedDiffCheckProc)
}

function measureDirectoryStats(absPath: string): { readonly bytes: number; readonly fileCount: number } {
  if (!existsSync(absPath)) return { bytes: 0, fileCount: 0 }
  const st = statSync(absPath)
  if (!st.isDirectory()) return { bytes: st.size, fileCount: 1 }
  let bytes = 0
  let fileCount = 0
  for (const entry of readdirSync(absPath, { withFileTypes: true })) {
    const child = join(absPath, entry.name)
    if (entry.isDirectory()) {
      const sub = measureDirectoryStats(child)
      bytes += sub.bytes
      fileCount += sub.fileCount
    } else if (entry.isFile()) {
      bytes += statSync(child).size
      fileCount += 1
    }
  }
  return { bytes, fileCount }
}

/**
 * Inspect or delete allowlisted ephemeral eval/cache directories.
 * Defaults to `dryRun: true` (Poteto CLI Law 2: destructive commands require explicit `--apply`).
 */
export function runCleanupCommand(
  options: { readonly apply?: boolean; readonly dshRoot?: string } = {},
): CleanupReport {
  const dshRoot = options.dshRoot ?? DEFAULT_DSH_ROOT
  const dryRun = options.apply !== true
  const targets: CleanupTargetEntry[] = []
  let totalBytes = 0

  for (const rel of SAFE_CLEANUP_TARGETS) {
    const abs = resolve(dshRoot, rel)
    const exists = existsSync(abs)
    const stats = exists ? measureDirectoryStats(abs) : { bytes: 0, fileCount: 0 }
    totalBytes += stats.bytes
    let deleted = false
    if (exists && !dryRun) {
      rmSync(abs, { recursive: true, force: true })
      deleted = true
    }
    targets.push({
      relativePath: rel,
      exists,
      bytes: stats.bytes,
      fileCount: stats.fileCount,
      deleted,
    })
  }

  const hasExisting = targets.some(t => t.exists)
  return {
    command: 'cleanup',
    ok: true,
    dryRun,
    dshRoot,
    targets,
    totalBytes,
    ...(dryRun && hasExisting
      ? { nextCommand: 'pnpm run control-avenlo -- cleanup --apply --json' }
      : {}),
  }
}

function checkNodeRuntimeVersion(version: string): { readonly ok: boolean; readonly detail: string } {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (match === null) return { ok: false, detail: `Unrecognized Node version "${version}"` }
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const ok = (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))
    || major > 26
    || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1)))
  return {
    ok,
    detail: ok
      ? `Node ${version} satisfies ^24.22.3 || >=26.13.1`
      : `Node ${version} does not satisfy ^24.22.3 || >=26.13.1`,
  }
}

function summarizeInvariantViolations(violations: readonly AvenloInvariantViolation[]): string {
  const first = violations[0]
  if (first === undefined) return '0 violations'
  return `${String(violations.length)} violation(s); first: ${first.file}:${String(first.line)} [${first.rule}] ${first.what}`
}

/**
 * Run unified Avenlo health check (`doctor`).
 */
export async function runDoctorCommand(
  options: { readonly quick?: boolean; readonly dshRoot?: string; readonly diffAuditRoot?: string } = {},
): Promise<DoctorReport> {
  const dshRoot = options.dshRoot ?? DEFAULT_DSH_ROOT
  const diffAuditRoot = options.diffAuditRoot ?? dshRoot
  const quick = options.quick === true

  const nodeStart = performance.now()
  const nodeCheck = checkNodeRuntimeVersion(process.version)
  const nodeOutcome: ControlCheckOutcome = {
    id: 'node-runtime',
    label: 'Node.js runtime version',
    passed: nodeCheck.ok,
    durationMs: Number((performance.now() - nodeStart).toFixed(1)),
    detail: nodeCheck.detail,
    ...(nodeCheck.ok ? {} : { nextCommand: 'nvm use 24.24.0' }),
  }

  const invStart = performance.now()
  let invOutcome: ControlCheckOutcome
  try {
    const inv = scanRepository(dshRoot)
    const ok = inv.violations.length === 0
    invOutcome = {
      id: 'avenlo-invariants',
      label: 'Avenlo AST & wiring invariants',
      passed: ok,
      durationMs: Number((performance.now() - invStart).toFixed(1)),
      detail: ok
        ? `${String(inv.checkedFiles)} source files, ${String(inv.remoteClasses)} @Remote classes / ${String(inv.remoteMethods)} methods`
        : summarizeInvariantViolations(inv.violations),
      ...(ok ? {} : { nextCommand: 'pnpm run verify-avenlo-invariants' }),
    }
  } catch (error: unknown) {
    invOutcome = {
      id: 'avenlo-invariants',
      label: 'Avenlo AST & wiring invariants',
      passed: false,
      durationMs: Number((performance.now() - invStart).toFixed(1)),
      detail: error instanceof Error ? error.message : String(error),
      nextCommand: 'pnpm run verify-avenlo-invariants',
    }
  }

  // Run env-mutating in-process harnesses (both set process.env['DSH_HOME']) sequentially so they
  // cannot race on temp directories, while overlapping with compaction probes, diff-audit, and gates.
  const envEvalsPromise = (async (): Promise<readonly [ControlCheckOutcome, ControlCheckOutcome]> => {
    const evalStart = performance.now()
    let evalOutcome: ControlCheckOutcome
    try {
      const evalReport: AvenloOfflineEvalReport = await runAvenloOfflineEval({ dshRoot })
      const iso = evalReport.isolationSummary
      const ok = evalReport.failedTasks === 0
        && iso.zeroRetiredTools
        && iso.standardHasZeroChatOnlyLeaks
        && iso.avenloSavedPercentVsChat >= DEFAULT_MIN_AVENLO_SAVED_PERCENT
      evalOutcome = {
        id: 'offline-eval-24',
        label: '24-task offline trace harness & static preset KV-Cache isolation',
        passed: ok,
        durationMs: Number((performance.now() - evalStart).toFixed(1)),
        detail: `${String(evalReport.passedTasks)}/${String(evalReport.totalTasks)} passed (${String(evalReport.passRatePercent)}%), standard=${String(iso.standardAvenloToolCount)} vs chat=${String(iso.chatAvenloToolCount)} Avenlo tools (saved ${String(iso.avenloSavedPercentVsChat)}%)`,
        ...(ok ? {} : { nextCommand: 'pnpm run control-avenlo -- eval --json' }),
      }
    } catch (error: unknown) {
      evalOutcome = {
        id: 'offline-eval-24',
        label: '24-task offline trace harness & static preset KV-Cache isolation',
        passed: false,
        durationMs: Number((performance.now() - evalStart).toFixed(1)),
        detail: error instanceof Error ? error.message : String(error),
        nextCommand: 'pnpm run control-avenlo -- eval --json',
      }
    }

    const memoryStart = performance.now()
    let memoryOutcome: ControlCheckOutcome
    try {
      const memoryReport: MemorySotaEvalReport = await runMemorySotaEvaluation()
      const ok = memoryReport.passed
        && memoryReport.llmCallCount === 0
        && memoryReport.networkCallCount === 0
      const failedScenarios = memoryReport.scenarios.filter(s => !s.passed).map(s => s.id)
      memoryOutcome = {
        id: 'memory-sota',
        label: 'Memory SOTA offline adversarial evaluation',
        passed: ok,
        durationMs: Number((performance.now() - memoryStart).toFixed(1)),
        detail: ok
          ? `${String(memoryReport.passedScenarios)}/${String(memoryReport.totalScenarios)} passed (llmCalls=${String(memoryReport.llmCallCount)}, networkCalls=${String(memoryReport.networkCallCount)}, s5P95=${String(memoryReport.metrics.s5.recallP95Ms)}ms)`
          : `${String(memoryReport.passedScenarios)}/${String(memoryReport.totalScenarios)} passed (llmCalls=${String(memoryReport.llmCallCount)}, networkCalls=${String(memoryReport.networkCallCount)}); failed: ${failedScenarios.join(', ') || 'budget violation'}`,
        ...(ok ? {} : { nextCommand: 'pnpm exec tsx scripts/eval-memory-sota.ts --json' }),
      }
    } catch (error: unknown) {
      memoryOutcome = {
        id: 'memory-sota',
        label: 'Memory SOTA offline adversarial evaluation',
        passed: false,
        durationMs: Number((performance.now() - memoryStart).toFixed(1)),
        detail: error instanceof Error ? error.message : String(error),
        nextCommand: 'pnpm exec tsx scripts/eval-memory-sota.ts --json',
      }
    }

    return [evalOutcome, memoryOutcome]
  })()

  const compactionPromise = (async (): Promise<ControlCheckOutcome> => {
    const compactionStart = performance.now()
    try {
      const compactionReport: CompactionProbesReport = await runCompactionProbes()
      const ok = compactionReport.passed && compactionReport.llmCallCount === 0
      const failedProbes = compactionReport.probes.filter(p => !p.passed).map(p => p.id)
      return {
        id: 'compaction-probes',
        label: 'Compaction fidelity & context-economics probes',
        passed: ok,
        durationMs: Number((performance.now() - compactionStart).toFixed(1)),
        detail: ok
          ? `${String(compactionReport.passedProbes)}/${String(compactionReport.totalProbes)} passed (llmCalls=${String(compactionReport.llmCallCount)})`
          : `${String(compactionReport.passedProbes)}/${String(compactionReport.totalProbes)} passed (llmCalls=${String(compactionReport.llmCallCount)}); failed: ${failedProbes.join(', ') || 'llmCallCount>0'}`,
        ...(ok ? {} : { nextCommand: 'pnpm exec tsx scripts/eval-compaction-probes.ts --json' }),
      }
    } catch (error: unknown) {
      return {
        id: 'compaction-probes',
        label: 'Compaction fidelity & context-economics probes',
        passed: false,
        durationMs: Number((performance.now() - compactionStart).toFixed(1)),
        detail: error instanceof Error ? error.message : String(error),
        nextCommand: 'pnpm exec tsx scripts/eval-compaction-probes.ts --json',
      }
    }
  })()

  const diffPromise = (async (): Promise<ControlCheckOutcome> => {
    const diffStart = performance.now()
    const diffAudit = await runDiffAuditCommandAsync(diffAuditRoot)
    return {
      id: 'diff-audit',
      label: 'Protected-zone & working-tree diff audit',
      passed: diffAudit.ok,
      durationMs: Number((performance.now() - diffStart).toFixed(1)),
      detail: diffAudit.ok
        ? `${String(diffAudit.changedFiles.length)} changed path(s) audited, 0 issues`
        : `${String(diffAudit.issues.length)} issue(s); first: ${diffAudit.issues[0]?.detail ?? ''}`,
      ...(diffAudit.ok ? {} : { nextCommand: 'pnpm run control-avenlo -- diff-audit --json' }),
    }
  })()

  const fullGatesPromise = quick
    ? Promise.resolve<readonly ControlCheckOutcome[]>([])
    : runGatesCommand('full', dshRoot, { excludeIds: new Set(['verify-avenlo-invariants']) })
      .then(report => report.gates)

  const [[evalOutcome, memoryOutcome], compactionOutcome, diffOutcome, fullGates] = await Promise.all([
    envEvalsPromise,
    compactionPromise,
    diffPromise,
    fullGatesPromise,
  ])

  const checks: ControlCheckOutcome[] = [
    nodeOutcome,
    invOutcome,
    evalOutcome,
    compactionOutcome,
    memoryOutcome,
    diffOutcome,
    ...fullGates,
  ]

  const passedCount = checks.filter(c => c.passed).length
  const nextCommands = [...new Set(
    checks.flatMap(c => c.passed || c.nextCommand === undefined ? [] : [c.nextCommand]),
  )]

  return {
    command: 'doctor',
    ok: passedCount === checks.length,
    quick,
    dshRoot,
    nodeVersion: process.version,
    passedCount,
    totalCount: checks.length,
    checks,
    nextCommands,
  }
}

function renderHumanSummary(
  report: DoctorReport | AvenloOfflineEvalReport | OverheadReport | GatesReport | DiffAuditReport | CleanupReport,
): string {
  if ('totalTasks' in report) {
    const lines = [
      `control-avenlo eval: ${String(report.passedTasks)}/${String(report.totalTasks)} passed (${String(report.passRatePercent)}%) in ${String(report.totalDurationMs)}ms`,
    ]
    for (const preset of ['standard', 'chat'] as const) {
      const fp = report.presetOverheads[preset]
      lines.push(
        `  Static Turn-1 [${preset}]: ${String(fp.toolCount)} tools (${String(fp.schemaBytes)} B, ~${String(fp.estimatedTokens)} tok; avenlo=${String(fp.avenloToolNames.length)}, ${String(fp.avenloSchemaBytes)} B)`,
      )
    }
    for (const [domain, stats] of Object.entries(report.byDomain)) {
      lines.push(`  [${domain}] ${String(stats.passed)}/${String(stats.total)}`)
    }
    for (const failed of report.tasks.filter(t => !t.passed)) {
      lines.push(`  FAIL ${failed.id}: ${failed.title} -> ${failed.error ?? 'unknown error'}`)
    }
    return lines.join('\n')
  }

  switch (report.command) {
    case 'doctor': {
      const lines = [
        `control-avenlo doctor (${report.quick ? 'quick' : 'full'}): ${report.ok ? 'PASS' : 'FAIL'} (${String(report.passedCount)}/${String(report.totalCount)})`,
      ]
      for (const c of report.checks) {
        lines.push(`  [${c.passed ? 'PASS' : 'FAIL'}] ${c.id} (${String(c.durationMs)}ms): ${c.detail}`)
        if (!c.passed && c.nextCommand !== undefined) {
          lines.push(`         next: ${c.nextCommand}`)
        }
      }
      return lines.join('\n')
    }
    case 'overhead': {
      const iso = report.isolation
      const lines = [
        `control-avenlo overhead: ${report.ok ? 'PASS' : 'FAIL'} (standard=${String(iso.standardAvenloToolCount)} vs chat=${String(iso.chatAvenloToolCount)} Avenlo tools, saved ${String(iso.avenloSavedPercentVsChat)}%, floor ${String(report.minAvenloSavedPercent)}%)`,
      ]
      for (const preset of ['standard', 'chat'] as const) {
        const fp = report.presets[preset]
        lines.push(
          `  [${preset}] ${String(fp.toolCount)} static Turn-1 tools (${String(fp.schemaBytes)} B, ~${String(fp.estimatedTokens)} tok; avenlo=${String(fp.avenloToolNames.length)}, ${String(fp.avenloSchemaBytes)} B, chatOnlyLeaks=${String(fp.chatOnlyLeakToolNames.length)})`,
        )
      }
      if (report.nextCommand !== undefined) lines.push(`  next: ${report.nextCommand}`)
      return lines.join('\n')
    }
    case 'gates': {
      const lines = [
        `control-avenlo gates (${report.scope}): ${report.ok ? 'PASS' : 'FAIL'} (${String(report.passedCount)}/${String(report.totalCount)})`,
      ]
      for (const g of report.gates) {
        lines.push(`  [${g.passed ? 'PASS' : 'FAIL'}] ${g.id} (${String(g.durationMs)}ms): ${g.detail}`)
        if (!g.passed && g.nextCommand !== undefined) {
          lines.push(`         next: ${g.nextCommand}`)
        }
      }
      return lines.join('\n')
    }
    case 'diff-audit': {
      const lines = [
        `control-avenlo diff-audit: ${report.ok ? 'PASS' : 'FAIL'} (${String(report.changedFiles.length)} changed path(s), ${String(report.issues.length)} issue(s))`,
      ]
      for (const issue of report.issues) {
        lines.push(`  [${issue.category}] ${issue.file}: ${issue.detail}`)
        lines.push(`         next: ${issue.nextCommand}`)
      }
      return lines.join('\n')
    }
    case 'cleanup': {
      const lines = [
        `control-avenlo cleanup (${report.dryRun ? 'dry-run' : 'applied'}): ${String(report.totalBytes)} B across ${String(report.targets.length)} target(s)`,
      ]
      for (const t of report.targets) {
        const status = !t.exists ? 'absent' : t.deleted ? 'deleted' : 'would-delete'
        lines.push(`  [${status}] ${t.relativePath} (${String(t.fileCount)} files, ${String(t.bytes)} B)`)
      }
      if (report.nextCommand !== undefined) lines.push(`  next: ${report.nextCommand}`)
      return lines.join('\n')
    }
  }
}

/**
 * Execute CLI entrypoint and return POSIX exit code.
 */
export async function runControlCli(
  argv: readonly string[],
  dshRoot: string = DEFAULT_DSH_ROOT,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const parsed = parseControlArgs(argv)
  if (parsed.kind === 'help') {
    return { exitCode: 0, stdout: `${renderHelp(parsed.subcommand)}\n`, stderr: '' }
  }
  if (parsed.kind === 'error') {
    const wantsJson = argv.includes('--json')
    const body = wantsJson
      ? `${JSON.stringify({ ok: false, error: parsed.message, nextCommand: parsed.nextCommand }, null, 2)}\n`
      : `control-avenlo: ${parsed.message}\nNext command: ${parsed.nextCommand}\n`
    return { exitCode: 2, stdout: wantsJson ? body : '', stderr: wantsJson ? '' : body }
  }

  switch (parsed.subcommand) {
    case 'doctor': {
      const report = await runDoctorCommand({ quick: parsed.quick, dshRoot })
      const out = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderHumanSummary(report)}\n`
      return { exitCode: report.ok ? 0 : 1, stdout: out, stderr: '' }
    }
    case 'eval': {
      const outDir = parsed.outDir === undefined ? undefined : resolve(dshRoot, parsed.outDir)
      const report = await runAvenloOfflineEval({ dshRoot, ...(outDir === undefined ? {} : { outDir }) })
      const out = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderHumanSummary(report)}\n`
      return { exitCode: report.failedTasks === 0 ? 0 : 1, stdout: out, stderr: '' }
    }
    case 'overhead': {
      const report = await runOverheadCommand(DEFAULT_MIN_AVENLO_SAVED_PERCENT, dshRoot)
      const out = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderHumanSummary(report)}\n`
      return { exitCode: report.ok ? 0 : 1, stdout: out, stderr: '' }
    }
    case 'gates': {
      const report = await runGatesCommand(parsed.scope, dshRoot)
      const out = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderHumanSummary(report)}\n`
      return { exitCode: report.ok ? 0 : 1, stdout: out, stderr: '' }
    }
    case 'diff-audit': {
      const report = await runDiffAuditCommandAsync(dshRoot)
      const out = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderHumanSummary(report)}\n`
      return { exitCode: report.ok ? 0 : 1, stdout: out, stderr: '' }
    }
    case 'cleanup': {
      const report = runCleanupCommand({ apply: parsed.apply, dshRoot })
      const out = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderHumanSummary(report)}\n`
      return { exitCode: report.ok ? 0 : 1, stdout: out, stderr: '' }
    }
  }
}

async function main(): Promise<void> {
  const result = await runControlCli(process.argv.slice(2))
  if (result.stdout.length > 0) process.stdout.write(result.stdout)
  if (result.stderr.length > 0) process.stderr.write(result.stderr)
  process.exitCode = result.exitCode
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`control-avenlo: fatal error: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
