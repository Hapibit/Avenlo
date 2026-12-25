/**
 * Enforce Avenlo architectural, security, isolation, and lock invariants via TypeScript AST and
 * repository checks, replacing unstructured prose rules with executable CI verification.
 *
 * Modular rule owners live under `scripts/avenlo-gates/`:
 * - `corpus.ts`: single source of truth for governed paths and protected zones
 * - `remote-auth.ts`: `@Remote` owner-auth guard enforcement (no exemption contagion)
 * - `type-and-catch.ts`: comment hygiene, type-escape blocking, silent catches, dual-cap ratchet
 * - `boundaries.ts`: alias-aware service guards, dominance-checked `planMode`, tool contracts
 * - `skydive-parity.ts`: frame atomicity, 5-file fast-action parity, destructive reflex key ban
 * - `repo-wiring.ts`: fail-closed upstream lock, YAML DeepSeek disabled locks, Freefall license
 * - `portability-lock.ts`: fail-closed core/ui-primitives/tsdown/deep-src portability freezes
 *
 * @module scripts/verify-avenlo-invariants
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  ALLOWED_PLUGIN_STATE_DOMAINS,
  findCompanionBoundaryViolations,
  findCompanionBoundaryViolationsFromAst,
  findPluginStateViolations,
  findPluginStateViolationsFromAst,
  findPotetoBoundaryViolations,
  findPotetoBoundaryViolationsFromAst,
  findProtectedContextViolations,
  findProtectedContextViolationsFromAst,
  findReflectAndToolArgViolations,
  findReflectAndToolArgViolationsFromAst,
  findToolContractViolations,
  findToolContractViolationsFromAst,
} from './avenlo-gates/boundaries.ts'
import {
  avenloHostPackageName,
  classifyAvenloFile,
  collectRepositoryCorpus,
  isAvenloGovernedScript,
  isAvenloSourceFile,
  isProtectedChange,
  isScannedByVerifyInvariants,
  isStrictAvenloSource,
  PROTECTED_EXACT_PATHS,
  PROTECTED_PRESERVE_PREFIXES,
  PROTECTED_STRICT_PREFIXES,
} from './avenlo-gates/corpus.ts'
import {
  findCoreAvenloCouplingViolations,
  findDeepSrcImportViolations,
  findPortabilityLockViolations,
  findTsdownClientAvenloViolations,
  findUiPrimitivesAvenloCouplingViolations,
  PINNED_CORE_AVENLO_HIT_CEILINGS,
  PINNED_CORE_AVENLO_LEGACY_PACKAGES,
  PINNED_DEEP_SRC_IMPORT_CEILINGS,
  PINNED_TSDOWN_CLIENT_AVENLO_INLINE_SAFE,
  PINNED_UI_PRIMITIVES_AVENLO_COMMENT_CEILINGS,
} from './avenlo-gates/portability-lock.ts'
import {
  findRemoteAuthViolations,
  findRemoteAuthViolationsFromAst,
  REMOTE_AUTH_EXEMPT_MARKER,
} from './avenlo-gates/remote-auth.ts'
import {
  findBundlePrivacyLockViolationsFromYaml,
  findBundleWiringViolations,
  findCoreBaselineViolations,
  findOuterMarkdownLinkViolations,
  PINNED_DSH_UPSTREAM_LOCK,
  PINNED_FREEFALL_LICENSE_SHA256,
  REQUIRED_DISABLED_BASE_ROWS,
  REQUIRED_DISABLED_WEB_APP_ROWS,
} from './avenlo-gates/repo-wiring.ts'
import {
  findObservationFrameAtomicityViolations,
  findObservationFrameAtomicityViolationsFromAst,
  findSkydiveFastActionParityViolations,
  findSkydiveFastActionParityViolationsFromSources,
  findSkydiveReflexSafetyViolations,
  findSkydiveReflexSafetyViolationsFromAst,
} from './avenlo-gates/skydive-parity.ts'
import {
  findConsoleStdoutViolations,
  findConsoleStdoutViolationsFromAst,
  findEmptyCatchViolations,
  findEmptyCatchViolationsFromAst,
  findEslintDisableViolations,
  findEslintDisableViolationsFromAst,
  findFileSizeRatchetViolations,
  findIncompleteWindowsDeviceRegexViolations,
  findIncompleteWindowsDeviceRegexViolationsFromAst,
  findLocalLeakViolations,
  findLocalLeakViolationsFromAst,
  findUnjustifiedOxlintDisableViolations,
  findUnjustifiedOxlintDisableViolationsFromAst,
  findUnknownCastViolations,
  findUnknownCastViolationsFromAst,
  findUnsafeTypeEscapeViolations,
  findUnsafeTypeEscapeViolationsFromAst,
  findWorkaroundCommentViolations,
  findWorkaroundCommentViolationsFromAst,
  loadFileSizeRatchet,
} from './avenlo-gates/type-and-catch.ts'
import { collectStringConstants, type AvenloInvariantViolation, type FileSizeRatchetConfig } from './avenlo-gates/types.ts'
import { findPresetPromptSyncViolations } from './sync-preset-prompts.ts'

export {
  ALLOWED_PLUGIN_STATE_DOMAINS,
  classifyAvenloFile,
  findBundlePrivacyLockViolationsFromYaml,
  findBundleWiringViolations,
  findCompanionBoundaryViolations,
  findConsoleStdoutViolations,
  findConsoleStdoutViolationsFromAst,
  findCoreAvenloCouplingViolations,
  findCoreBaselineViolations,
  findDeepSrcImportViolations,
  findEmptyCatchViolations,
  findEmptyCatchViolationsFromAst,
  findEslintDisableViolations,
  findEslintDisableViolationsFromAst,
  findFileSizeRatchetViolations,
  findIncompleteWindowsDeviceRegexViolations,
  findLocalLeakViolations,
  findObservationFrameAtomicityViolations,
  findOuterMarkdownLinkViolations,
  findPluginStateViolations,
  findPortabilityLockViolations,
  findPresetPromptSyncViolations,
  findPotetoBoundaryViolations,
  findPotetoBoundaryViolationsFromAst,
  findProtectedContextViolations,
  findReflectAndToolArgViolations,
  findRemoteAuthViolations,
  findSkydiveFastActionParityViolationsFromSources,
  findSkydiveReflexSafetyViolations,
  findToolContractViolations,
  findTsdownClientAvenloViolations,
  findUiPrimitivesAvenloCouplingViolations,
  findUnjustifiedOxlintDisableViolations,
  findUnjustifiedOxlintDisableViolationsFromAst,
  findUnknownCastViolations,
  findUnknownCastViolationsFromAst,
  findUnsafeTypeEscapeViolations,
  findUnsafeTypeEscapeViolationsFromAst,
  findWorkaroundCommentViolations,
  findWorkaroundCommentViolationsFromAst,
  isAvenloGovernedScript,
  isAvenloSourceFile,
  isProtectedChange,
  isScannedByVerifyInvariants,
  isStrictAvenloSource,
  loadFileSizeRatchet,
  PINNED_CORE_AVENLO_HIT_CEILINGS,
  PINNED_CORE_AVENLO_LEGACY_PACKAGES,
  PINNED_DEEP_SRC_IMPORT_CEILINGS,
  PINNED_DSH_UPSTREAM_LOCK,
  PINNED_FREEFALL_LICENSE_SHA256,
  PINNED_TSDOWN_CLIENT_AVENLO_INLINE_SAFE,
  PINNED_UI_PRIMITIVES_AVENLO_COMMENT_CEILINGS,
  PROTECTED_EXACT_PATHS,
  PROTECTED_PRESERVE_PREFIXES,
  PROTECTED_STRICT_PREFIXES,
  REMOTE_AUTH_EXEMPT_MARKER,
  REQUIRED_DISABLED_BASE_ROWS,
  REQUIRED_DISABLED_WEB_APP_ROWS,
}
export type { AvenloInvariantViolation, FileSizeRatchetConfig }

const defaultDshRoot = resolve(import.meta.dirname, '..')

function silentCatchAllowance(ratchet: FileSizeRatchetConfig, file: string): number {
  const table = ratchet.legacySilentPromiseCatchCeilings
  if (table === undefined) return 0
  return Object.hasOwn(table, file) ? (table[file] ?? 0) : 0
}

/**
 * Run all executable Avenlo invariants against a `dsh` workspace root.
 */
export function scanRepository(
  dshRoot: string = defaultDshRoot,
  options: { readonly checkOuterDocs?: boolean } = {},
): {
  readonly checkedFiles: number
  readonly remoteClasses: number
  readonly remoteMethods: number
  readonly violations: AvenloInvariantViolation[]
} {
  const { hostFiles, uiFiles, desktopFiles, controllerFiles, avenloScriptFiles } = collectRepositoryCorpus(dshRoot)
  const sizeRatchet = loadFileSizeRatchet(dshRoot)

  const hostPackages = new Set(hostFiles.map(f => f.split('/')[2]).filter(Boolean))
  const uiPackages = new Set(uiFiles.map(f => f.split('/')[2]).filter(Boolean))
  if (hostPackages.size < 9 || uiPackages.size < 7) {
    throw new Error(
      `verify-avenlo-invariants: unexpected corpus size (${String(hostPackages.size)} host packages, ${String(uiPackages.size)} UI packages).`,
    )
  }

  const constantsByPkg = new Map<string, Map<string, string>>()
  const hostEntries: Array<{
    readonly file: string
    readonly src: string
    readonly sf: ts.SourceFile
    readonly pkg: string | undefined
  }> = []
  for (const file of hostFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    const pkg = avenloHostPackageName(file)
    if (pkg !== undefined) {
      let map = constantsByPkg.get(pkg)
      if (map === undefined) {
        map = new Map<string, string>()
        constantsByPkg.set(pkg, map)
      }
      collectStringConstants(sf, map)
    }
    hostEntries.push({ file, src, sf, pkg })
  }

  const violations: AvenloInvariantViolation[] = []
  const seenAvenloToolNames = new Map<string, { readonly file: string; readonly line: number }>()
  let remoteClasses = 0
  let remoteMethods = 0

  for (const { file, src, sf, pkg } of hostEntries) {
    const pkgConstants = pkg === undefined ? new Map<string, string>() : (constantsByPkg.get(pkg) ?? new Map<string, string>())
    violations.push(...findPluginStateViolationsFromAst(file, sf, pkgConstants))
    violations.push(...findProtectedContextViolationsFromAst(file, sf))
    const remoteRes = findRemoteAuthViolationsFromAst(file, sf, src)
    remoteClasses += remoteRes.remoteClasses
    remoteMethods += remoteRes.remoteMethods
    violations.push(...remoteRes.violations)
    violations.push(...findLocalLeakViolationsFromAst(file, sf))
    violations.push(...findIncompleteWindowsDeviceRegexViolationsFromAst(file, sf))
    violations.push(...findCompanionBoundaryViolationsFromAst(file, sf))
    violations.push(...findWorkaroundCommentViolationsFromAst(file, sf, src))
    violations.push(...findEslintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
    violations.push(...findConsoleStdoutViolationsFromAst(file, sf))
    violations.push(...findEmptyCatchViolationsFromAst(file, sf, {
      maxLegacySilentPromiseCatches: silentCatchAllowance(sizeRatchet, file),
    }))
    violations.push(...findUnsafeTypeEscapeViolationsFromAst(file, sf, src))
    violations.push(...findReflectAndToolArgViolationsFromAst(file, sf))
    violations.push(...findToolContractViolationsFromAst(file, sf, pkgConstants, seenAvenloToolNames))
    violations.push(...findPotetoBoundaryViolationsFromAst(file, sf))
    violations.push(...findObservationFrameAtomicityViolationsFromAst(file, sf))
    violations.push(...findSkydiveReflexSafetyViolationsFromAst(file, sf))
    violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet, sf))
  }

  for (const file of controllerFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findPotetoBoundaryViolationsFromAst(file, sf))
  }

  if (remoteClasses < 7) {
    throw new Error(`verify-avenlo-invariants: expected >= 7 @Remote classes, found ${String(remoteClasses)}.`)
  }

  for (const file of uiFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    const remoteRes = findRemoteAuthViolationsFromAst(file, sf, src)
    remoteClasses += remoteRes.remoteClasses
    remoteMethods += remoteRes.remoteMethods
    violations.push(...remoteRes.violations)
    violations.push(...findPluginStateViolationsFromAst(file, sf))
    violations.push(...findLocalLeakViolationsFromAst(file, sf))
    violations.push(...findIncompleteWindowsDeviceRegexViolationsFromAst(file, sf))
    violations.push(...findWorkaroundCommentViolationsFromAst(file, sf, src))
    violations.push(...findEslintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
    violations.push(...findEmptyCatchViolationsFromAst(file, sf, {
      maxLegacySilentPromiseCatches: silentCatchAllowance(sizeRatchet, file),
    }))
    violations.push(...findUnsafeTypeEscapeViolationsFromAst(file, sf, src))
    violations.push(...findReflectAndToolArgViolationsFromAst(file, sf))
    violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet, sf))
  }

  for (const file of desktopFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    const remoteRes = findRemoteAuthViolationsFromAst(file, sf, src)
    remoteClasses += remoteRes.remoteClasses
    remoteMethods += remoteRes.remoteMethods
    violations.push(...remoteRes.violations)
    violations.push(...findLocalLeakViolationsFromAst(file, sf))
    violations.push(...findIncompleteWindowsDeviceRegexViolationsFromAst(file, sf))
    violations.push(...findWorkaroundCommentViolationsFromAst(file, sf, src))
    violations.push(...findEslintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
    violations.push(...findEmptyCatchViolationsFromAst(file, sf, {
      maxLegacySilentPromiseCatches: silentCatchAllowance(sizeRatchet, file),
    }))
    violations.push(...findUnsafeTypeEscapeViolationsFromAst(file, sf, src))
    violations.push(...findReflectAndToolArgViolationsFromAst(file, sf))
    violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet, sf))
  }

  for (const file of avenloScriptFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    violations.push(...findLocalLeakViolationsFromAst(file, sf))
    violations.push(...findIncompleteWindowsDeviceRegexViolationsFromAst(file, sf))
    violations.push(...findWorkaroundCommentViolationsFromAst(file, sf, src))
    violations.push(...findEslintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
    violations.push(...findEmptyCatchViolationsFromAst(file, sf, {
      maxLegacySilentPromiseCatches: silentCatchAllowance(sizeRatchet, file),
    }))
    violations.push(...findUnsafeTypeEscapeViolationsFromAst(file, sf, src))
    violations.push(...findReflectAndToolArgViolationsFromAst(file, sf))
    violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet, sf))
  }

  violations.push(...findCoreBaselineViolations(dshRoot))
  violations.push(...findPortabilityLockViolations(dshRoot))
  violations.push(...findBundleWiringViolations(dshRoot))
  violations.push(...findPresetPromptSyncViolations(dshRoot))
  violations.push(...findSkydiveFastActionParityViolations(
    dshRoot,
    new Map(hostEntries.map(entry => [entry.file, entry.src])),
  ))

  const outerRoot = resolve(dshRoot, '..')
  if (
    options.checkOuterDocs !== false
    && (
      existsSync(resolve(outerRoot, 'README.md'))
      || existsSync(resolve(outerRoot, 'AGENTS.md'))
      || existsSync(resolve(outerRoot, 'docs/upstream/dsh-source.json'))
    )
  ) {
    violations.push(...findOuterMarkdownLinkViolations(outerRoot))
  }

  return {
    checkedFiles: hostFiles.length + uiFiles.length + desktopFiles.length + avenloScriptFiles.length,
    remoteClasses,
    remoteMethods,
    violations,
  }
}

function main(): void {
  const codeOnly = process.argv.includes('--code-only')
  const result = scanRepository(defaultDshRoot, { checkOuterDocs: !codeOnly })
  if (result.violations.length === 0) {
    console.log(
      `verify-avenlo-invariants: PASS (${String(result.checkedFiles)} Avenlo source files, ${String(result.remoteClasses)} @Remote classes / ${String(result.remoteMethods)} methods verified).`,
    )
    return
  }
  console.error(`verify-avenlo-invariants: FAIL (${String(result.violations.length)} violation(s)):\n`)
  for (const v of result.violations) {
    console.error(`  ${v.file}:${String(v.line)} [${v.rule}] ${v.what}`)
  }
  process.exit(1)
}

if (import.meta.filename === resolve(process.argv[1] ?? '')) main()
