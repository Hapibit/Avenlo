/**
 * Single source of truth for Avenlo-governed source corpus classification and protected-zone rules.
 * Shared by both `verify-avenlo-invariants.ts` and `control-avenlo.ts` so repository scans and
 * diff audits never disagree on which files are governed.
 *
 * @module scripts/avenlo-gates/corpus
 */

import { globSync } from 'node:fs'
import { normalizePosix } from './types.ts'

/** Repository path prefixes that Avenlo work must never modify or add to. */
export const PROTECTED_STRICT_PREFIXES = [
  'packages/core/',
] as const

/** Repository path prefixes whose existing tracked assets must never be modified or deleted. */
export const PROTECTED_PRESERVE_PREFIXES = [
  'docs/assets/showcase/',
] as const

/** Exact repository paths that Avenlo work must never modify. */
export const PROTECTED_EXACT_PATHS = new Set<string>([
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
])

/** Return whether a repository-relative POSIX path change violates a protected-zone boundary. */
export function isProtectedChange(relPosix: string, status: string): boolean {
  if (PROTECTED_EXACT_PATHS.has(relPosix)) return true
  if (PROTECTED_STRICT_PREFIXES.some(prefix => relPosix.startsWith(prefix))) return true
  if (PROTECTED_PRESERVE_PREFIXES.some(prefix => relPosix.startsWith(prefix))) {
    return status !== '??'
  }
  return false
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
  ) {
    return 'auxiliary-test'
  }
  if (
    /^packages\/client\/ui-conversation\/src\/.+$/.test(norm)
    || /^packages\/experimental\/client-ui-voice-input\/src\/.+$/.test(norm)
    || /^packages\/attachment\/attachment-local\/src\/.+$/.test(norm)
    || /^packages\/compaction\/.+$/.test(norm)
    || /^packages\/guard\/.+$/.test(norm)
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
 * and `no-unsafe-type-escape` apply in both `verify-avenlo-invariants` and `control-avenlo`.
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
 * Used by `control-avenlo diff-audit` to emit accurate `nextCommand` hints without self-locking.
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
    || norm === 'scripts/eval-compaction-probes.ts'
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
    ...clean('scripts/{verify-avenlo-invariants,control-avenlo,eval-avenlo-harness,eval-memory-sota,eval-compaction-probes}.ts'),
  ].filter(isAvenloGovernedScript).sort()

  return { hostFiles, uiFiles, desktopFiles, controllerFiles, avenloScriptFiles }
}
