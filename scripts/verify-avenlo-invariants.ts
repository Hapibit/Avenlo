/**
 * Enforce Avenlo architectural, security, isolation, ledger, and lock invariants via TypeScript
 * AST and repository checks, replacing unstructured prose rules with executable CI verification.
 *
 * Supports wave-staged verification via `--wave=<0|1|2|3>` (defaults to `3` when omitted):
 * - `--wave=0`: clean 0.4 baseline (`!existsSync('dsh/.git')`, upstream lock, 3-end privacy locks,
 *   Wave 0 `avenlo.patch.yml` mounts, `base-mod-ledger` clean baseline, AST checks on present files).
 * - `--wave=1`: adds full `base-mod-ledger` + `portability-lock` linkage.
 * - `--wave=2`: enables Wave 2 host/UI wiring, AST, `@Remote`, and prompt-sync checks.
 * - `--wave=3`: zero exemptions, full repository verification.
 *
 * Modular rule owners live under `scripts/avenlo-gates/`:
 * - `base-mod-ledger.ts`: fail-closed `docs/architecture/avenlo-base-modifications.md` parser/validator
 * - `corpus.ts`: single source of truth for governed paths and ledger-verified protected zones
 * - `remote-auth.ts`: `@Remote` owner-auth guard enforcement (no exemption contagion)
 * - `type-and-catch.ts`: comment hygiene, type-escape blocking, silent catches, dual-cap ratchet
 * - `boundaries.ts`: alias-aware service guards, dominance-checked `planMode`, tool contracts
 * - `skydive-parity.ts`: frame atomicity, fast-action parity, destructive reflex key ban
 * - `historical-regressions.ts`: 8 permanent structural regression gates (Wave 0-3 & Opt R1-R8)
 * - `repo-wiring.ts`: fail-closed upstream lock, 3-end YAML privacy locks, static tool-freeze, Freefall license
 * - `portability-lock.ts`: fail-closed core/ui-primitives/tsdown/deep-src portability freezes
 *
 * @module scripts/verify-avenlo-invariants
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  AVENLO_OWNED_DESKTOP_DIR_PREFIXES,
  AVENLO_OWNED_DESKTOP_EXACT_PATHS,
  BASE_MOD_LEDGER_REL_PATH,
  findBaseModLedgerViolations,
  GOVERNED_BASE_MOD_EXACT_PATHS,
  GOVERNED_BASE_MOD_PREFIXES,
  isAvenloOwnedDesktopPath,
  isGovernedBaseModPath,
  loadBaseModLedger,
  parseBaseModLedger,
  type BaseModLedgerCheckOptions,
  type BaseModLedgerEntry,
  type LoadedBaseModLedger,
} from './avenlo-gates/base-mod-ledger.ts'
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
  LEDGER_GOVERNED_CORE_PREFIXES,
  PROTECTED_EXACT_PATHS,
  PROTECTED_PRESERVE_PREFIXES,
  PROTECTED_STRICT_PREFIXES,
  type ProtectedChangeOptions,
} from './avenlo-gates/corpus.ts'
import {
  ALLOWED_CLIENT_CHUNK_RE,
  findAvenloTestUnknownCastViolations,
  findAvenloTestUnknownCastViolationsForSource,
  findAvenloTestUnknownCastViolationsFromAst,
  findNonClientChunkFileViolations,
  findNonNullAssertionViolations,
  findNonNullAssertionViolationsFromAst,
  findRemoteHttpInPreviewUrlPrefixViolations,
  findRemoteHttpInPreviewUrlPrefixViolationsFromAst,
  findRuntimeToolDeferralViolations,
  findRuntimeToolDeferralViolationsFromAst,
  findStaticTInToolViewInjectViolations,
  findStaticTInToolViewInjectViolationsFromAst,
  findToolCallImagesSlotCollisionViolations,
  findToolCallImagesSlotCollisionViolationsFromAst,
  findWebServerReAdmitViolations,
  findWebServerReAdmitViolationsFromAst,
  FORBIDDEN_PREVIEW_URL_PROBES,
  TOOL_DEFERRAL_HELPER_FILES,
} from './avenlo-gates/historical-regressions.ts'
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
  type CorePortabilityOptions,
} from './avenlo-gates/portability-lock.ts'
import {
  findRemoteAuthViolations,
  findRemoteAuthViolationsFromAst,
  REMOTE_AUTH_EXEMPT_MARKER,
} from './avenlo-gates/remote-auth.ts'
import { findUiCraftHygieneViolations } from './avenlo-gates/ui-craft-hygiene.ts'
import {
  findBundlePrivacyLockViolationsFromYaml,
  findBundleWiringViolations,
  findCoreBaselineViolations,
  findNestedDshGitViolations,
  findOuterMarkdownLinkViolations,
  PINNED_DSH_UPSTREAM_LOCK,
  PINNED_FREEFALL_LICENSE_SHA256,
  REQUIRED_DISABLED_BASE_ROWS,
  REQUIRED_DISABLED_DESKTOP_HOST_ROWS,
  REQUIRED_DISABLED_PACKAGE_NAMES,
  REQUIRED_DISABLED_SDK_MINIMAL_ROWS,
  REQUIRED_DISABLED_WEB_APP_ROWS,
  REQUIRED_WAVE0_HOST_PACKAGES,
  REQUIRED_WAVE0_UI_PACKAGES,
  REQUIRED_WAVE2_HOST_PACKAGES,
  REQUIRED_WAVE2_UI_PACKAGES,
  REQUIRED_WEB_APP_HOST_PACKAGES,
  REQUIRED_WEB_APP_UI_PACKAGES,
} from './avenlo-gates/repo-wiring.ts'
import {
  findObservationFrameAtomicityViolations,
  findObservationFrameAtomicityViolationsFromAst,
  findSkydiveDangerousBrowserUriViolations,
  findSkydiveDangerousBrowserUriViolationsForSource,
  findSkydiveDangerousBrowserUriViolationsFromAst,
  findSkydiveFastActionParityViolations,
  findSkydiveFastActionParityViolationsFromSources,
  findSkydiveReflexSafetyViolations,
  findSkydiveReflexSafetyViolationsForRoot,
  findSkydiveReflexSafetyViolationsFromAst,
  REQUIRED_SKYDIVE_BROWSER_URI_GUARD_FILES,
  SKYDIVE_REFLEX_REL_PATH,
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
import {
  collectStringConstants,
  type AvenloInvariantViolation,
  type AvenloUpgradeWave,
  type FileSizeRatchetConfig,
} from './avenlo-gates/types.ts'
import {
  DEFAULT_SUPER_AGENT_AVENLO_TOOL_CEILING,
  DEFAULT_SUPER_AGENT_AVENLO_TOOLS,
  findPresetToolScopeViolationsFromEntries,
} from './avenlo-gates/preset-tool-scope.ts'
import { findPresetPromptSyncViolations } from './sync-preset-prompts.ts'

export {
  ALLOWED_CLIENT_CHUNK_RE,
  ALLOWED_PLUGIN_STATE_DOMAINS,
  AVENLO_OWNED_DESKTOP_DIR_PREFIXES,
  AVENLO_OWNED_DESKTOP_EXACT_PATHS,
  BASE_MOD_LEDGER_REL_PATH,
  classifyAvenloFile,
  findAvenloTestUnknownCastViolations,
  findAvenloTestUnknownCastViolationsForSource,
  findAvenloTestUnknownCastViolationsFromAst,
  findBaseModLedgerViolations,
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
  findNestedDshGitViolations,
  findNonClientChunkFileViolations,
  findNonNullAssertionViolations,
  findNonNullAssertionViolationsFromAst,
  findObservationFrameAtomicityViolations,
  findOuterMarkdownLinkViolations,
  findPluginStateViolations,
  findPortabilityLockViolations,
  DEFAULT_SUPER_AGENT_AVENLO_TOOL_CEILING,
  DEFAULT_SUPER_AGENT_AVENLO_TOOLS,
  findPresetPromptSyncViolations,
  findPresetToolScopeViolationsFromEntries,
  findPotetoBoundaryViolations,
  findPotetoBoundaryViolationsFromAst,
  findProtectedContextViolations,
  findReflectAndToolArgViolations,
  findRemoteAuthViolations,
  findRemoteHttpInPreviewUrlPrefixViolations,
  findRemoteHttpInPreviewUrlPrefixViolationsFromAst,
  findRuntimeToolDeferralViolations,
  findRuntimeToolDeferralViolationsFromAst,
  findSkydiveDangerousBrowserUriViolations,
  findSkydiveDangerousBrowserUriViolationsForSource,
  findSkydiveDangerousBrowserUriViolationsFromAst,
  findSkydiveFastActionParityViolations,
  findSkydiveFastActionParityViolationsFromSources,
  findSkydiveReflexSafetyViolations,
  findSkydiveReflexSafetyViolationsForRoot,
  findStaticTInToolViewInjectViolations,
  findStaticTInToolViewInjectViolationsFromAst,
  findToolCallImagesSlotCollisionViolations,
  findToolCallImagesSlotCollisionViolationsFromAst,
  findToolContractViolations,
  findTsdownClientAvenloViolations,
  findUiPrimitivesAvenloCouplingViolations,
  findUnjustifiedOxlintDisableViolations,
  findUnjustifiedOxlintDisableViolationsFromAst,
  findUnknownCastViolations,
  findUnknownCastViolationsFromAst,
  findUnsafeTypeEscapeViolations,
  findUnsafeTypeEscapeViolationsFromAst,
  findWebServerReAdmitViolations,
  findWebServerReAdmitViolationsFromAst,
  findWorkaroundCommentViolations,
  findWorkaroundCommentViolationsFromAst,
  FORBIDDEN_PREVIEW_URL_PROBES,
  GOVERNED_BASE_MOD_EXACT_PATHS,
  GOVERNED_BASE_MOD_PREFIXES,
  isAvenloGovernedScript,
  isAvenloOwnedDesktopPath,
  isAvenloSourceFile,
  isGovernedBaseModPath,
  isProtectedChange,
  isScannedByVerifyInvariants,
  isStrictAvenloSource,
  LEDGER_GOVERNED_CORE_PREFIXES,
  loadBaseModLedger,
  loadFileSizeRatchet,
  parseBaseModLedger,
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
  REQUIRED_DISABLED_DESKTOP_HOST_ROWS,
  REQUIRED_DISABLED_PACKAGE_NAMES,
  REQUIRED_DISABLED_SDK_MINIMAL_ROWS,
  REQUIRED_DISABLED_WEB_APP_ROWS,
  REQUIRED_SKYDIVE_BROWSER_URI_GUARD_FILES,
  REQUIRED_WAVE0_HOST_PACKAGES,
  REQUIRED_WAVE0_UI_PACKAGES,
  REQUIRED_WAVE2_HOST_PACKAGES,
  REQUIRED_WAVE2_UI_PACKAGES,
  REQUIRED_WEB_APP_HOST_PACKAGES,
  REQUIRED_WEB_APP_UI_PACKAGES,
  SKYDIVE_REFLEX_REL_PATH,
  TOOL_DEFERRAL_HELPER_FILES,
}
export type {
  AvenloInvariantViolation,
  AvenloUpgradeWave,
  BaseModLedgerCheckOptions,
  BaseModLedgerEntry,
  CorePortabilityOptions,
  FileSizeRatchetConfig,
  LoadedBaseModLedger,
  ProtectedChangeOptions,
}

const defaultDshRoot = resolve(import.meta.dirname, '..')

function silentCatchAllowance(ratchet: FileSizeRatchetConfig, file: string): number {
  const table = ratchet.legacySilentPromiseCatchCeilings
  if (table === undefined) return 0
  return Object.hasOwn(table, file) ? (table[file] ?? 0) : 0
}

/**
 * Parse `--wave=<0|1|2|3>` (or `--wave <0|1|2|3>`) from CLI arguments.
 * Defaults to `3` when omitted; throws on malformed or out-of-range wave values.
 */
export function parseWaveFlag(argv: readonly string[]): AvenloUpgradeWave {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    let raw: string | undefined
    if (arg.startsWith('--wave=')) {
      raw = arg.slice('--wave='.length)
    } else if (arg === '--wave') {
      raw = argv[i + 1]
    }
    if (raw !== undefined || arg === '--wave') {
      if (raw === '0') return 0
      if (raw === '1') return 1
      if (raw === '2') return 2
      if (raw === '3') return 3
      throw new Error(`verify-avenlo-invariants: invalid --wave value "${raw ?? ''}" (expected 0, 1, 2, or 3).`)
    }
  }
  return 3
}

/**
 * Parse `--modified-paths=<comma-separated-list>` (or `--modified-paths <list>`) from CLI arguments.
 * Returns `undefined` when omitted; throws if the flag is provided with no value.
 */
export function parseModifiedPathsFlag(argv: readonly string[]): string[] | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === undefined) continue
    let raw: string | undefined
    if (arg.startsWith('--modified-paths=')) {
      raw = arg.slice('--modified-paths='.length)
    } else if (arg === '--modified-paths') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error('verify-avenlo-invariants: missing value for --modified-paths (expected comma-separated paths).')
      }
      raw = next
    }
    if (raw !== undefined || arg === '--modified-paths') {
      if (raw === undefined) {
        throw new Error('verify-avenlo-invariants: missing value for --modified-paths (expected comma-separated paths).')
      }
      return raw
        .split(',')
        .map(part => part.trim())
        .filter(part => part.length > 0)
    }
  }
  return undefined
}

/** Options controlling `scanRepository`. */
export interface ScanRepositoryOptions {
  /** Active upgrade wave (defaults to `3`: zero exemptions). */
  readonly wave?: AvenloUpgradeWave
  /** Override whether outer repository Markdown links are checked (defaults to `wave === 3`). */
  readonly checkOuterDocs?: boolean
  /** Optional list of modified repository-relative paths validated against `base-mod-ledger`. */
  readonly modifiedPaths?: readonly string[]
}

/**
 * Run all executable Avenlo invariants against a `dsh` workspace root according to the wave matrix.
 */
export function scanRepository(
  dshRoot: string = defaultDshRoot,
  options: ScanRepositoryOptions = {},
): {
  readonly wave: AvenloUpgradeWave
  readonly checkedFiles: number
  readonly remoteClasses: number
  readonly remoteMethods: number
  readonly violations: AvenloInvariantViolation[]
} {
  const wave: AvenloUpgradeWave = options.wave ?? 3
  const { hostFiles, uiFiles, desktopFiles, controllerFiles, avenloScriptFiles } = collectRepositoryCorpus(dshRoot)
  const sizeRatchet = loadFileSizeRatchet(dshRoot)

  const hostPackages = new Set(hostFiles.map(f => f.split('/')[2]).filter(Boolean))
  const uiPackages = new Set(uiFiles.map(f => f.split('/')[2]).filter(Boolean))
  if (wave === 3 && (hostPackages.size < 9 || uiPackages.size < 7)) {
    throw new Error(
      `verify-avenlo-invariants: unexpected Wave 3 corpus size (${String(hostPackages.size)} host packages, ${String(uiPackages.size)} UI packages).`,
    )
  }
  if (wave === 2 && (hostPackages.size < 5 || uiPackages.size < 6)) {
    throw new Error(
      `verify-avenlo-invariants: unexpected Wave 2 corpus size (${String(hostPackages.size)} host packages, ${String(uiPackages.size)} UI packages).`,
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
    violations.push(...findWebServerReAdmitViolationsFromAst(file, sf))
    violations.push(...findRemoteHttpInPreviewUrlPrefixViolationsFromAst(file, sf))
    violations.push(...findRuntimeToolDeferralViolationsFromAst(file, sf, pkgConstants))
    if (file.includes('/src/client/')) {
      violations.push(...findStaticTInToolViewInjectViolationsFromAst(file, sf))
      violations.push(...findToolCallImagesSlotCollisionViolationsFromAst(file, sf))
    }
    violations.push(...findNonNullAssertionViolationsFromAst(file, sf))
    if (wave < 3) {
      violations.push(...findSkydiveReflexSafetyViolationsFromAst(file, sf))
    }
    violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet, sf))
  }

  for (const file of controllerFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findPotetoBoundaryViolationsFromAst(file, sf))
  }

  if (wave === 3 && remoteClasses < 7) {
    throw new Error(`verify-avenlo-invariants: expected >= 7 @Remote classes in Wave 3, found ${String(remoteClasses)}.`)
  }
  if (wave === 2 && remoteClasses < 4) {
    throw new Error(`verify-avenlo-invariants: expected >= 4 @Remote classes in Wave 2, found ${String(remoteClasses)}.`)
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
    violations.push(...findStaticTInToolViewInjectViolationsFromAst(file, sf))
    violations.push(...findRemoteHttpInPreviewUrlPrefixViolationsFromAst(file, sf))
    violations.push(...findToolCallImagesSlotCollisionViolationsFromAst(file, sf))
    violations.push(...findNonNullAssertionViolationsFromAst(file, sf))
    violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet, sf))
  }

  // apps/desktop remains unmodified upstream 0.4 until Wave 3.
  const scannedDesktopFiles = wave >= 3 ? desktopFiles : []
  for (const file of scannedDesktopFiles) {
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
    violations.push(...findNonNullAssertionViolationsFromAst(file, sf))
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
    violations.push(...findNonNullAssertionViolationsFromAst(file, sf))
    violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet, sf))
  }

  violations.push(...findCoreBaselineViolations(dshRoot, { wave }))
  violations.push(...findBaseModLedgerViolations(dshRoot, {
    wave,
    ...(options.modifiedPaths !== undefined ? { modifiedPaths: options.modifiedPaths } : {}),
  }))
  violations.push(...findPortabilityLockViolations(dshRoot, { wave }))
  violations.push(...findBundleWiringViolations(dshRoot, { wave }))
  violations.push(...findAvenloTestUnknownCastViolations(dshRoot))
  violations.push(...findNonClientChunkFileViolations(dshRoot))

  if (wave >= 2) {
    violations.push(...findPresetPromptSyncViolations(dshRoot))
  }
  if (wave >= 3) {
    violations.push(...findPresetToolScopeViolationsFromEntries(hostEntries))
    const hostAsts = new Map(hostEntries.map(entry => [entry.file, entry.sf]))
    violations.push(...findSkydiveReflexSafetyViolationsForRoot(dshRoot, hostAsts))
    violations.push(...findSkydiveFastActionParityViolations(
      dshRoot,
      new Map(hostEntries.map(entry => [entry.file, entry.src])),
    ))
    violations.push(...findSkydiveDangerousBrowserUriViolations(dshRoot, hostAsts))
    violations.push(...findUiCraftHygieneViolations(dshRoot))
  }

  const outerRoot = dshRoot
  const checkOuterDocs = options.checkOuterDocs ?? (wave === 3)
  if (
    checkOuterDocs
    && (
      existsSync(resolve(outerRoot, 'README.md'))
      || existsSync(resolve(outerRoot, 'AGENTS.md'))
      || existsSync(resolve(outerRoot, 'docs/upstream/dsh-source.json'))
    )
  ) {
    violations.push(...findOuterMarkdownLinkViolations(outerRoot))
  }

  return {
    wave,
    checkedFiles: hostFiles.length + uiFiles.length + scannedDesktopFiles.length + avenloScriptFiles.length,
    remoteClasses,
    remoteMethods,
    violations,
  }
}

function main(): void {
  const argv = process.argv.slice(2)
  const wave = parseWaveFlag(argv)
  const codeOnly = argv.includes('--code-only')
  const modifiedPaths = parseModifiedPathsFlag(argv)
  const result = scanRepository(defaultDshRoot, {
    wave,
    ...(codeOnly ? { checkOuterDocs: false } : {}),
    ...(modifiedPaths !== undefined ? { modifiedPaths } : {}),
  })
  if (result.violations.length === 0) {
    console.log(
      `verify-avenlo-invariants [wave=${String(result.wave)}]: PASS (${String(result.checkedFiles)} Avenlo source files, ${String(result.remoteClasses)} @Remote classes / ${String(result.remoteMethods)} methods verified).`,
    )
    return
  }
  console.error(`verify-avenlo-invariants [wave=${String(result.wave)}]: FAIL (${String(result.violations.length)} violation(s)):\n`)
  for (const v of result.violations) {
    console.error(`  ${v.file}:${String(v.line)} [${v.rule}] ${v.what}`)
  }
  process.exit(1)
}

if (import.meta.filename === resolve(process.argv[1] ?? '')) main()
