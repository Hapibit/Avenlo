/**
 * Single source of truth for Avenlo-governed source corpus classification and protected-zone rules.
 * Shared by both `verify-avenlo-invariants.ts` and diff-audit tooling so repository scans and
 * diff audits never disagree on which files are governed.
 *
 * `packages/core/` is governed by the ledger-verified mode (`docs/architecture/avenlo-base-modifications.md`),
 * `packages/client/ui-primitives/` stays unconditionally 0-diff, `docs/assets/showcase/` stays preserved,
 * and `pnpm-lock.yaml` / `pnpm-workspace.yaml` require an explicit controlled allowlist.
 *
 * @module scripts/avenlo-gates/corpus
 */

import { globSync } from 'node:fs'
import { loadBaseModLedger } from './base-mod-ledger.ts'
import { normalizePosix } from './types.ts'

/** Repository path prefixes that Avenlo work must never modify or add to (100% 0-diff). */
export const PROTECTED_STRICT_PREFIXES = [
  'packages/client/ui-primitives/',
] as const

/** Repository path prefixes governed by `docs/architecture/avenlo-base-modifications.md` (unregistered edits fail closed). */
export const LEDGER_GOVERNED_CORE_PREFIXES = [
  'packages/core/',
] as const

/** Repository path prefixes whose existing tracked assets must never be modified or deleted. */
export const PROTECTED_PRESERVE_PREFIXES = [
  'docs/assets/showcase/',
] as const

/** Exact repository paths that remain protected unless explicitly admitted by a controlled allowlist. */
export const PROTECTED_EXACT_PATHS = new Set<string>([
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
])

/** Options governing ledger-verified core access and controlled lockfile allowlisting. */
export interface ProtectedChangeOptions {
  /** Pre-loaded set of paths registered in `docs/architecture/avenlo-base-modifications.md`. */
  readonly registeredBaseModPaths?: ReadonlySet<string>
  /** Workspace root from which to load the base-modifications ledger when `registeredBaseModPaths` is omitted. */
  readonly dshRoot?: string
  /** Controlled allowlist permitting intentional `pnpm-lock.yaml` or `pnpm-workspace.yaml` updates. */
  readonly allowControlledLockfiles?: ReadonlySet<string>
}

function resolveRegisteredCorePaths(options: ProtectedChangeOptions): ReadonlySet<string> | undefined {
  if (options.registeredBaseModPaths !== undefined) return options.registeredBaseModPaths
  if (options.dshRoot === undefined) return undefined
  const ledger = loadBaseModLedger(options.dshRoot)
  if (ledger.parseViolations.length > 0) return undefined
  return new Set(ledger.byPath.keys())
}

/** Return whether a repository-relative POSIX path change violates a protected-zone boundary. */
export function isProtectedChange(
  relPosix: string,
  status: string,
  options: ProtectedChangeOptions = {},
): boolean {
  const norm = normalizePosix(relPosix)
  if (PROTECTED_EXACT_PATHS.has(norm)) {
    return options.allowControlledLockfiles?.has(norm) !== true
  }
  if (PROTECTED_STRICT_PREFIXES.some(prefix => norm.startsWith(prefix))) return true
  if (LEDGER_GOVERNED_CORE_PREFIXES.some(prefix => norm.startsWith(prefix))) {
    const registered = resolveRegisteredCorePaths(options)
    return registered?.has(norm) !== true
  }
  if (PROTECTED_PRESERVE_PREFIXES.some(prefix => norm.startsWith(prefix))) {
    return status !== '??'
  }
  return false
}

/**
 * Resolve an explicit operator opt-in (`AVENLO_CONTROLLED_LOCKFILES=pnpm-lock.yaml`)
 * into a controlled lockfile allowlist. Only exact paths in {@link PROTECTED_EXACT_PATHS}
 * are admitted, and `pnpm-lock.yaml` is admitted only when at least one `package.json`
 * is also changed in the same working tree diff.
 */
export function resolveControlledLockfileAllowlist(
  changedPaths: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlySet<string> | undefined {
  const raw = env.AVENLO_CONTROLLED_LOCKFILES?.trim()
  if (!raw) return undefined
  const hasPackageManifestChange = changedPaths.some(p => p === 'package.json' || p.endsWith('/package.json'))
  const allowed = new Set<string>()
  for (const token of raw.split(',')) {
    const norm = normalizePosix(token.trim())
    if (!PROTECTED_EXACT_PATHS.has(norm)) continue
    if (norm === 'pnpm-lock.yaml' && !hasPackageManifestChange) continue
    allowed.add(norm)
  }
  return allowed.size > 0 ? allowed : undefined
}

/** Governance category for one repository file. */
export type AvenloFileCategory =
  | 'host'
  | 'ui'
  | 'desktop'
  | 'session-controller'
  | 'auxiliary-src'
  | 'auxiliary-test'
  | 'script'
  | 'unmanaged'

const AVENLO_SOURCE_EXT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const TEST_FILE_RE = /(?:^|\/)tests\/|\.(?:spec|test|e2e)\.(?:[cm]?[jt]s|[jt]sx)$/

/** Extract the Avenlo host package directory name from `packages/avenlo/<pkg>/src/...`. */
export function avenloHostPackageName(file: string): string | undefined {
  const match = /^packages\/avenlo\/([^/]+)\/src\//.exec(normalizePosix(file))
  return match?.[1]
}

/**
 * Classify a repository-relative POSIX path into its exact Avenlo governance bucket.
 * Every gate reads this single table rather than duplicating ad-hoc regexes.
 */
export function classifyAvenloFile(relPath: string): AvenloFileCategory {
  const norm = normalizePosix(relPath)
  if (!AVENLO_SOURCE_EXT_RE.test(norm) || norm.endsWith('.d.ts')) return 'unmanaged'
  if (/(?:^|\/)(?:lib|node_modules)\//.test(norm)) return 'unmanaged'
  if (/^packages\/avenlo\/[^/]+\/src\/.+\.tsx?$/.test(norm)) return 'host'
  if (/^packages\/client\/ui-avenlo-[^/]+\/src\/.+\.tsx?$/.test(norm)) return 'ui'
  if (/^apps\/desktop\/(?:src\/.+\.tsx?|renderer\/.+\.(?:js|tsx?))$/.test(norm)) return 'desktop'
  if (/^packages\/api\/session-controller\/src\/.+\.tsx?$/.test(norm)) return 'session-controller'
  if (
    /^packages\/avenlo\/[^/]+\/tests\/.+$/.test(norm)
    || /^packages\/client\/ui-avenlo-[^/]+\/tests\/.+$/.test(norm)
    || /^packages\/api\/session-controller\/tests\/.+$/.test(norm)
    || /^packages\/client\/ui-conversation\/tests\/.+$/.test(norm)
    || /^packages\/experimental\/client-ui-voice-input\/tests\/.+$/.test(norm)
    || /^packages\/attachment\/attachment-local\/tests\/.+$/.test(norm)
    || /^packages\/compaction\/.+\/tests\/.+$/.test(norm)
    || /^packages\/guard\/.+\/tests\/.+$/.test(norm)
    || /^packages\/llm\/.+\/tests\/.+$/.test(norm)
    || /^packages\/fs\/.+\/tests\/.+$/.test(norm)
    || /^packages\/mcp\/.+\/tests\/.+$/.test(norm)
    || /^packages\/util\/file-operations\/tests\/.+$/.test(norm)
  ) {
    return 'auxiliary-test'
  }
  if (
    /^packages\/client\/ui-conversation\/src\/.+$/.test(norm)
    || /^packages\/experimental\/client-ui-voice-input\/src\/.+$/.test(norm)
    || /^packages\/attachment\/attachment-local\/src\/.+$/.test(norm)
    || /^packages\/compaction\/.+$/.test(norm)
    || /^packages\/guard\/.+$/.test(norm)
    || /^packages\/llm\/.+$/.test(norm)
    || /^packages\/fs\/.+$/.test(norm)
    || /^packages\/mcp\/.+$/.test(norm)
    || /^packages\/util\/file-operations\/.+$/.test(norm)
  ) {
    return TEST_FILE_RE.test(norm) ? 'auxiliary-test' : 'auxiliary-src'
  }
  if (/^scripts\/.+$/.test(norm)) {
    return TEST_FILE_RE.test(norm) ? 'auxiliary-test' : 'script'
  }
  return 'unmanaged'
}

/**
 * Determine whether a repository-relative POSIX path is an Avenlo-governed source or test file
 * subject to diff-audit checks.
 */
export function isAvenloSourceFile(relPosix: string): boolean {
  return classifyAvenloFile(relPosix) !== 'unmanaged'
}

/**
 * Return whether a file belongs to Avenlo's strict production corpus (`host`, `ui`, `desktop`,
 * or Avenlo-governed scripts) where full AST hygiene rules such as `no-empty-catch-in-avenlo`
 * and `no-unsafe-type-escape` apply in both `verify-avenlo-invariants` and diff audits.
 */
export function isStrictAvenloSource(relPosix: string): boolean {
  const category = classifyAvenloFile(relPosix)
  return category === 'host'
    || category === 'ui'
    || category === 'desktop'
    || isAvenloGovernedScript(relPosix)
}

/**
 * Return whether `verify-avenlo-invariants.ts` scans this file during full repository verification.
 */
export function isScannedByVerifyInvariants(relPosix: string): boolean {
  return isStrictAvenloSource(relPosix) || classifyAvenloFile(relPosix) === 'session-controller'
}

/** Return whether a file under `scripts/` is an Avenlo-owned runtime/gate/eval script scanned in full runs. */
export function isAvenloGovernedScript(relPosix: string): boolean {
  const norm = normalizePosix(relPosix)
  if (!AVENLO_SOURCE_EXT_RE.test(norm) || norm.endsWith('.d.ts') || TEST_FILE_RE.test(norm)) return false
  return norm === 'scripts/verify-avenlo-invariants.ts'
    || norm === 'scripts/control-avenlo.ts'
    || norm === 'scripts/eval-avenlo-harness.ts'
    || norm === 'scripts/eval-memory-sota.ts'
    || norm === 'scripts/eval-memory-sota-helpers.ts'
    || norm === 'scripts/eval-memory-sota-opt.ts'
    || norm === 'scripts/eval-compaction-probes.ts'
    || norm === 'scripts/eval-compaction-probes-opt.ts'
    || norm === 'scripts/eval-compaction-probes-harness.ts'
    || norm === 'scripts/sync-preset-prompts.ts'
    || /^scripts\/avenlo-gates\/.+\.ts$/.test(norm)
}

/** Corpus partitions collected from one `dsh` workspace root. */
export interface RepositoryCorpus {
  readonly hostFiles: readonly string[]
  readonly uiFiles: readonly string[]
  readonly desktopFiles: readonly string[]
  readonly controllerFiles: readonly string[]
  readonly avenloScriptFiles: readonly string[]
}

/** Collect all repository source files scanned by `verify-avenlo-invariants`. */
export function collectRepositoryCorpus(dshRoot: string): RepositoryCorpus {
  const clean = (pattern: string): string[] =>
    globSync(pattern, { cwd: dshRoot })
      .map(normalizePosix)
      .filter(file => !file.endsWith('.d.ts'))
      .sort()

  const hostFiles = clean('packages/avenlo/*/src/**/*.{ts,tsx}')
  const uiFiles = clean('packages/client/ui-avenlo-*/src/**/*.{ts,tsx}')
  const desktopFiles = [
    ...clean('apps/desktop/src/**/*.{ts,tsx}'),
    ...clean('apps/desktop/renderer/**/*.{js,ts,tsx}'),
  ].sort()
  const controllerFiles = clean('packages/api/session-controller/src/**/*.{ts,tsx}')
  const avenloScriptFiles = [
    ...clean('scripts/avenlo-gates/**/*.ts'),
    ...clean('scripts/{verify-avenlo-invariants,control-avenlo,eval-avenlo-harness,sync-preset-prompts}.ts'),
    ...clean('scripts/{eval-memory-sota,eval-memory-sota-helpers,eval-memory-sota-opt}.ts'),
    ...clean('scripts/{eval-compaction-probes,eval-compaction-probes-opt,eval-compaction-probes-harness}.ts'),
  ].filter(isAvenloGovernedScript).sort()

  return { hostFiles, uiFiles, desktopFiles, controllerFiles, avenloScriptFiles }
}
