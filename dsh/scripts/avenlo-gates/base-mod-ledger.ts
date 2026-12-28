/**
 * Fail-closed parser and validator for `docs/architecture/avenlo-base-modifications.md`.
 *
 * Governs every intentional Avenlo modification to shared upstream DeepSeek Harness trees:
 * - Wave 0 enforces a clean baseline (`packages/core/*` and `packages/client/ui-primitives/*`
 *   have zero ledger entries) while validating all registered Wave 0 shared modifications.
 * - Wave 1+ validates every registered core/shared modification carries non-empty motivation,
 *   conservation invariant, and regression test, and rejects unregistered modifications when
 *   changed paths are supplied or linked with `portability-lock.ts`.
 * - `packages/client/ui-primitives/*` stays strictly 0-diff across every wave.
 *
 * @module scripts/avenlo-gates/base-mod-ledger
 */

import { existsSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import {
  normalizePosix,
  type AvenloInvariantViolation,
  type AvenloUpgradeWave,
} from './types.ts'

/** Canonical repo-relative location (under `dsh/`) of the base-modification ledger. */
export const BASE_MOD_LEDGER_REL_PATH = 'docs/architecture/avenlo-base-modifications.md'

/** Upstream shared directory prefixes governed by the base-modification ledger. */
export const GOVERNED_BASE_MOD_PREFIXES = [
  'packages/core/',
  'packages/llm/',
  'packages/compaction/',
  'packages/guard/',
  'packages/util/file-operations/',
  'packages/util/values/',
  'packages/fs/',
  'packages/mcp/',
  'packages/subagent/',
  'packages/boot/app-boot/',
  'packages/client/ui-theme/',
  'packages/client/ui-primitives/',
  'packages/client/ui-conversation/',
  'packages/client/ui-model-selection/',
  'packages/client/ui-settings-general/',
  'packages/client/ui-settings-models/',
  'packages/client/ui-sidebar/',
  'packages/client/ui-sidebar-right/',
  'packages/bundle/',
  'apps/cli/',
  'apps/desktop/',
  'apps/desktop-host/',
] as const

/** Exact upstream shared files governed by the base-modification ledger. */
export const GOVERNED_BASE_MOD_EXACT_PATHS: ReadonlySet<string> = new Set([
  'packages/client/tsdown.client.ts',
  'packages/client/web/src/platform.ts',
  'packages/computer-use/app-cast/native/build.mjs',
  'scripts/check-workspace-constraints.ts',
])

/**
 * Pure Avenlo-owned subdirectories added under `apps/desktop/` (zero upstream files).
 * Only these dedicated asset/module subtrees are prefix-exempt from the upstream ledger;
 * every upstream-derived `apps/desktop/*` file remains fail-closed governed.
 */
export const AVENLO_OWNED_DESKTOP_DIR_PREFIXES = [
  'apps/desktop/src/client/memes/',
  'apps/desktop/src/client/pet-motion/',
  'apps/desktop/src/client/voices/',
] as const

/**
 * Explicit allowlist of pure Avenlo-added files under `apps/desktop/` (Wave 3 additions that
 * never existed in upstream DeepSeek Harness). Unlisted paths under `apps/desktop/` remain
 * strictly governed and fail closed unless registered in `docs/architecture/avenlo-base-modifications.md`.
 */
export const AVENLO_OWNED_DESKTOP_EXACT_PATHS: ReadonlySet<string> = new Set([
  'apps/desktop/THIRD_PARTY_NOTICES.md',
  'apps/desktop/renderer/skydive.css',
  'apps/desktop/renderer/skydive.d.ts',
  'apps/desktop/renderer/skydive.html',
  'apps/desktop/renderer/skydive.js',
  'apps/desktop/scripts/prepare-bundled-ocr.ts',
  'apps/desktop/scripts/render-windows-brand.ts',
  'apps/desktop/src/capture-exclusion.ts',
  'apps/desktop/src/client/memes.ts',
  'apps/desktop/src/client/pet-action-choreography.ts',
  'apps/desktop/src/client/pet-affect.ts',
  'apps/desktop/src/client/pet-behavior-brain.ts',
  'apps/desktop/src/client/pet-bubble-controller.ts',
  'apps/desktop/src/client/pet-bubble-history.ts',
  'apps/desktop/src/client/pet-bubble-view.ts',
  'apps/desktop/src/client/pet-chat-overlay.ts',
  'apps/desktop/src/client/pet-context-menu.ts',
  'apps/desktop/src/client/pet-document-dom.ts',
  'apps/desktop/src/client/pet-document-interactions.ts',
  'apps/desktop/src/client/pet-document-layout.ts',
  'apps/desktop/src/client/pet-document-protocol.ts',
  'apps/desktop/src/client/pet-document-types.ts',
  'apps/desktop/src/client/pet-document.ts',
  'apps/desktop/src/client/pet-drop-files.ts',
  'apps/desktop/src/client/pet-edge-peek.ts',
  'apps/desktop/src/client/pet-living-rig.ts',
  'apps/desktop/src/client/pet-motion-runner.ts',
  'apps/desktop/src/client/pet-speech-sfx.ts',
  'apps/desktop/src/client/pet-stage-fx.ts',
  'apps/desktop/src/client/pet-tactile-reactions.ts',
  'apps/desktop/src/client/pet-todo.ts',
  'apps/desktop/src/client/pet-voice-pack.ts',
  'apps/desktop/src/client/pet-work-rail.ts',
  'apps/desktop/src/client/pet.css',
  'apps/desktop/src/client/pet.html',
  'apps/desktop/src/client/pet.ts',
  'apps/desktop/src/client/spotlight.html',
  'apps/desktop/src/client/spotlight.ts',
  'apps/desktop/src/ghost-spotlight-protocol.ts',
  'apps/desktop/src/ghost-spotlight-win32.ts',
  'apps/desktop/src/ghost-spotlight-window.ts',
  'apps/desktop/src/ghost-spotlight.ts',
  'apps/desktop/src/locale-en-zh.ts',
  'apps/desktop/src/locale-fr-de.ts',
  'apps/desktop/src/locale-ja-es.ts',
  'apps/desktop/src/locale-ru-pt.ts',
  'apps/desktop/src/login-item.ts',
  'apps/desktop/src/main-helpers.ts',
  'apps/desktop/src/main-ipc-handlers.ts',
  'apps/desktop/src/main-mandatory-policy.ts',
  'apps/desktop/src/main-menu-and-tray.ts',
  'apps/desktop/src/main-pet-skydive.ts',
  'apps/desktop/src/main-recovery.ts',
  'apps/desktop/src/main-updates.ts',
  'apps/desktop/src/main-window-factory.ts',
  'apps/desktop/src/memory-hygiene.ts',
  'apps/desktop/src/pet-desktop-assets.ts',
  'apps/desktop/src/pet-desktop-ipc.ts',
  'apps/desktop/src/pet-desktop.ts',
  'apps/desktop/src/pet-ipc-validators.ts',
  'apps/desktop/src/pet-ipc.ts',
  'apps/desktop/src/pet-window-win32.ts',
  'apps/desktop/src/pet-window.ts',
  'apps/desktop/src/preload-pet-control.ts',
  'apps/desktop/src/preload-pet.ts',
  'apps/desktop/src/preload-skydive.ts',
  'apps/desktop/src/preload-spotlight.ts',
  'apps/desktop/src/record-guard.ts',
  'apps/desktop/src/skydive-protocol.ts',
  'apps/desktop/src/skydive-window.ts',
  'apps/desktop/src/startup-bootstrap.ts',
  'apps/desktop/src/voice-cloud.ts',
  'apps/desktop/src/win32-koffi.ts',
  'apps/desktop/src/wm-input-lease.ts',
  'apps/desktop/src/wm-kill-switch.ts',
  'apps/desktop/tests/bundled-ocr-mode.spec.ts',
  'apps/desktop/tests/capture-exclusion-and-deadzone.spec.ts',
  'apps/desktop/tests/clipboard-image-ssrf.spec.ts',
  'apps/desktop/tests/ghost-spotlight-skydive.spec.ts',
  'apps/desktop/tests/login-item.spec.ts',
  'apps/desktop/tests/memory-hygiene.spec.ts',
  'apps/desktop/tests/pass3-desktop-renderer.spec.ts',
  'apps/desktop/tests/pet-affect.client.spec.ts',
  'apps/desktop/tests/pet-behavior-brain.client.spec.ts',
  'apps/desktop/tests/pet-bubble-history-and-skydive-passive.client.spec.ts',
  'apps/desktop/tests/pet-codrive.client.spec.tsx',
  'apps/desktop/tests/pet-desktop.spec.ts',
  'apps/desktop/tests/pet-document.client.spec.ts',
  'apps/desktop/tests/pet-edge-peek.client.spec.ts',
  'apps/desktop/tests/pet-ipc-validators.spec.ts',
  'apps/desktop/tests/pet-living-rig.client.spec.ts',
  'apps/desktop/tests/pet-motion.client.spec.ts',
  'apps/desktop/tests/pet-preload-race.client.spec.ts',
  'apps/desktop/tests/pet-speech-sfx.client.spec.ts',
  'apps/desktop/tests/pet-todo-sync.client.spec.tsx',
  'apps/desktop/tests/pet-todo.test.mjs',
  'apps/desktop/tests/pet-window.spec.ts',
  'apps/desktop/tests/phase-b-desktop-refactor.spec.ts',
  'apps/desktop/tests/poteto-v2-codrive.spec.ts',
  'apps/desktop/tests/poteto-v2-pet-desktop.client.spec.ts',
  'apps/desktop/tests/preload-pet.spec.ts',
  'apps/desktop/tests/skydive-annotations-and-telemetry.client.spec.ts',
  'apps/desktop/tests/skydive-renderer.client.spec.ts',
  'apps/desktop/tests/skydive-window.spec.ts',
  'apps/desktop/tests/spotlight-renderer.client.spec.tsx',
  'apps/desktop/tests/sprint-b-poteto-regressions.spec.ts',
  'apps/desktop/tests/startup-bootstrap.spec.ts',
  'apps/desktop/tests/wm-input-lease.spec.ts',
])

const PLACEHOLDER_CELL_RE = /^(?:-|—|--|tbd|todo|n\/a|none|placeholder)$/iu
const WAVE_CELL_RE = /^(?:wave\s+)?([0-3])$/iu
const TABLE_SEPARATOR_CELL_RE = /^:?-{3,}:?$/u

const EXPECTED_HEADERS = [
  'file path',
  'wave',
  'motivation',
  'conservation invariant',
  'regression test',
] as const

/** One validated row parsed from `docs/architecture/avenlo-base-modifications.md`. */
export interface BaseModLedgerEntry {
  readonly filePath: string
  readonly wave: AvenloUpgradeWave
  readonly motivation: string
  readonly conservationInvariant: string
  readonly regressionTest: string
  readonly line: number
}

/** Parsed state of `docs/architecture/avenlo-base-modifications.md`. */
export interface LoadedBaseModLedger {
  readonly ledgerPath: string
  readonly entries: readonly BaseModLedgerEntry[]
  readonly byPath: ReadonlyMap<string, BaseModLedgerEntry>
  readonly parseViolations: readonly AvenloInvariantViolation[]
}

/**
 * Return whether a repo-relative path is an explicitly allowlisted pure Avenlo-owned addition
 * under `apps/desktop/` (zero upstream lineage). Normalizes POSIX segments to reject `..` traversal.
 */
export function isAvenloOwnedDesktopPath(relPath: string): boolean {
  const norm = normalizeIncomingPath(relPath)
  if (norm.length === 0 || norm.startsWith('/') || norm.startsWith('../')) return false
  if (AVENLO_OWNED_DESKTOP_EXACT_PATHS.has(norm)) return true
  return AVENLO_OWNED_DESKTOP_DIR_PREFIXES.some(prefix => norm.startsWith(prefix))
}

/** Return whether a repo-relative path belongs to an upstream shared tree governed by the ledger. */
export function isGovernedBaseModPath(relPath: string): boolean {
  const norm = normalizePosix(relPath)
  if (GOVERNED_BASE_MOD_EXACT_PATHS.has(norm)) return true
  if (isAvenloOwnedDesktopPath(norm)) return false
  return GOVERNED_BASE_MOD_PREFIXES.some(prefix => norm.startsWith(prefix))
}

function splitMarkdownTableRow(line: string): string[] | undefined {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return undefined
  const inner = trimmed.slice(1, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === undefined) continue
    if (ch === '\\') {
      const next = inner[i + 1]
      if (next === '|' || next === '\\') {
        current += next
        i += 1
        continue
      }
      current += ch
      continue
    }
    if (ch === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

function stripInlineCodeTicks(cell: string): string {
  const trimmed = cell.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function isMeaningfulCell(cell: string): boolean {
  const cleaned = stripInlineCodeTicks(cell)
  return cleaned.length > 0 && !PLACEHOLDER_CELL_RE.test(cleaned)
}

function parseWaveCell(cell: string): AvenloUpgradeWave | undefined {
  const match = WAVE_CELL_RE.exec(stripInlineCodeTicks(cell))
  if (match?.[1] === undefined) return undefined
  const num = Number.parseInt(match[1], 10)
  if (num === 0 || num === 1 || num === 2 || num === 3) return num
  return undefined
}

function isNormalizedRelativePath(pathStr: string): boolean {
  if (pathStr.length === 0) return false
  if (pathStr.startsWith('/') || pathStr.startsWith('./') || pathStr.startsWith('dsh/')) return false
  if (/^[a-zA-Z]:/u.test(pathStr) || pathStr.includes('\\')) return false
  const segments = pathStr.split('/')
  return segments.every(seg => seg.length > 0 && seg !== '.' && seg !== '..')
}

/**
 * Parse the Markdown table inside `docs/architecture/avenlo-base-modifications.md` fail-closed.
 */
export function parseBaseModLedger(
  markdown: string,
  ledgerRelPath: string = BASE_MOD_LEDGER_REL_PATH,
): LoadedBaseModLedger {
  const lines = markdown.split(/\r?\n/u)
  const entries: BaseModLedgerEntry[] = []
  const byPath = new Map<string, BaseModLedgerEntry>()
  const parseViolations: AvenloInvariantViolation[] = []

  let inFence = false
  let tableHeaderLine: number | undefined
  let expectingSeparator = false
  let inTableBody = false

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? ''
    const lineNo = i + 1
    if (/^\s*```/u.test(rawLine)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const cells = splitMarkdownTableRow(rawLine)
    if (cells === undefined) {
      if (expectingSeparator) {
        parseViolations.push({
          file: ledgerRelPath,
          line: lineNo,
          rule: 'base-mod-ledger-format',
          what: 'expected Markdown table separator row directly beneath ledger header',
        })
        expectingSeparator = false
      }
      if (inTableBody) inTableBody = false
      continue
    }

    if (tableHeaderLine === undefined) {
      const normalizedHeaders = cells.map(c => c.toLowerCase())
      const matchesExpected = normalizedHeaders.length === EXPECTED_HEADERS.length
        && EXPECTED_HEADERS.every((header, idx) => normalizedHeaders[idx] === header)
      if (matchesExpected) {
        tableHeaderLine = lineNo
        expectingSeparator = true
      }
      continue
    }

    if (expectingSeparator) {
      const isValidSep = cells.length === EXPECTED_HEADERS.length
        && cells.every(c => TABLE_SEPARATOR_CELL_RE.test(c))
      if (!isValidSep) {
        parseViolations.push({
          file: ledgerRelPath,
          line: lineNo,
          rule: 'base-mod-ledger-format',
          what: 'malformed Markdown table separator row in base-modifications ledger',
        })
      }
      expectingSeparator = false
      inTableBody = true
      continue
    }

    if (!inTableBody) continue

    if (cells.length !== EXPECTED_HEADERS.length) {
      parseViolations.push({
        file: ledgerRelPath,
        line: lineNo,
        rule: 'base-mod-ledger-format',
        what: `ledger row has ${String(cells.length)} column(s), expected ${String(EXPECTED_HEADERS.length)} (File Path | Wave | Motivation | Conservation Invariant | Regression Test)`,
      })
      continue
    }

    const rawPath = stripInlineCodeTicks(cells[0] ?? '')
    const wave = parseWaveCell(cells[1] ?? '')
    const motivation = (cells[2] ?? '').trim()
    const conservationInvariant = (cells[3] ?? '').trim()
    const regressionTest = stripInlineCodeTicks(cells[4] ?? '')

    if (!isNormalizedRelativePath(rawPath)) {
      parseViolations.push({
        file: ledgerRelPath,
        line: lineNo,
        rule: 'base-mod-ledger-format',
        what: `invalid ledger File Path "${rawPath}" (must be normalized POSIX path relative to dsh/, without leading "./" or "dsh/")`,
      })
      continue
    }

    if (!isGovernedBaseModPath(rawPath)) {
      parseViolations.push({
        file: ledgerRelPath,
        line: lineNo,
        rule: 'base-mod-ledger-scope',
        what: `path "${rawPath}" is outside the governed shared-upstream modification scope`,
      })
    }

    if (wave === undefined) {
      parseViolations.push({
        file: ledgerRelPath,
        line: lineNo,
        rule: 'base-mod-ledger-format',
        what: `invalid Wave value "${cells[1] ?? ''}" for "${rawPath}" (expected Wave 0..Wave 3)`,
      })
    }

    if (!isMeaningfulCell(motivation)) {
      parseViolations.push({
        file: ledgerRelPath,
        line: lineNo,
        rule: 'base-mod-ledger-incomplete',
        what: `ledger entry "${rawPath}" must provide a non-empty Motivation`,
      })
    }

    if (!isMeaningfulCell(conservationInvariant)) {
      parseViolations.push({
        file: ledgerRelPath,
        line: lineNo,
        rule: 'base-mod-ledger-incomplete',
        what: `ledger entry "${rawPath}" must provide a non-empty Conservation Invariant`,
      })
    }

    if (!isMeaningfulCell(regressionTest)) {
      parseViolations.push({
        file: ledgerRelPath,
        line: lineNo,
        rule: 'base-mod-ledger-incomplete',
        what: `ledger entry "${rawPath}" must provide a non-empty Regression Test`,
      })
    }

    const prev = byPath.get(rawPath)
    if (prev !== undefined) {
      parseViolations.push({
        file: ledgerRelPath,
        line: lineNo,
        rule: 'base-mod-ledger-duplicate',
        what: `duplicate ledger entry for "${rawPath}" (first declared at line ${String(prev.line)})`,
      })
      continue
    }

    if (wave !== undefined) {
      const entry: BaseModLedgerEntry = {
        filePath: rawPath,
        wave,
        motivation,
        conservationInvariant,
        regressionTest,
        line: lineNo,
      }
      entries.push(entry)
      byPath.set(rawPath, entry)
    }
  }

  if (tableHeaderLine === undefined) {
    parseViolations.push({
      file: ledgerRelPath,
      line: 1,
      rule: 'base-mod-ledger-format',
      what: 'missing ledger table header "| File Path | Wave | Motivation | Conservation Invariant | Regression Test |"',
    })
  }

  return {
    ledgerPath: ledgerRelPath,
    entries,
    byPath,
    parseViolations,
  }
}

/**
 * Load and parse `docs/architecture/avenlo-base-modifications.md` from a `dsh` workspace root.
 * Missing ledgers fail closed by populating `parseViolations`.
 */
export function loadBaseModLedger(dshRoot: string): LoadedBaseModLedger {
  const absPath = resolve(dshRoot, BASE_MOD_LEDGER_REL_PATH)
  if (!existsSync(absPath)) {
    return {
      ledgerPath: BASE_MOD_LEDGER_REL_PATH,
      entries: [],
      byPath: new Map(),
      parseViolations: [{
        file: BASE_MOD_LEDGER_REL_PATH,
        line: 1,
        rule: 'base-mod-ledger-missing',
        what: 'missing required base-modifications ledger docs/architecture/avenlo-base-modifications.md (fail-closed)',
      }],
    }
  }
  return parseBaseModLedger(readFileSync(absPath, 'utf8'), BASE_MOD_LEDGER_REL_PATH)
}

/** Options controlling wave-aware base-modification ledger validation. */
export interface BaseModLedgerCheckOptions {
  /** Active upgrade wave (defaults to `3`). */
  readonly wave?: AvenloUpgradeWave
  /**
   * Optional list of modified repository-relative paths (e.g. from diff audits or tests)
   * whose governed upstream paths must be registered in the ledger.
   */
  readonly modifiedPaths?: readonly string[]
}

function normalizeIncomingPath(rawRel: string): string {
  const trimmed = normalizePosix(rawRel).trim()
  if (trimmed.length === 0) return ''
  let norm = posix.normalize(trimmed)
  for (;;) {
    if (norm.startsWith('./')) {
      norm = norm.slice(2)
      continue
    }
    if (norm.startsWith('dsh/')) {
      norm = norm.slice(4)
      continue
    }
    break
  }
  return norm
}

/**
 * Validate `docs/architecture/avenlo-base-modifications.md` against the workspace tree and wave rules:
 * - Ledger file exists, parses cleanly, and has at least one valid entry.
 * - Every registered path exists on disk under `dshRoot`.
 * - `packages/client/ui-primitives/*` has 0 ledger entries and 0 modified paths in every wave.
 * - Wave 0 enforces 0 `packages/core/*` ledger entries and 0 modified `packages/core/*` paths.
 * - When `modifiedPaths` is supplied, every modified governed shared file must be registered in the
 *   ledger with non-empty motivation, conservation invariant, and regression test.
 */
export function findBaseModLedgerViolations(
  dshRoot: string,
  options: BaseModLedgerCheckOptions = {},
): AvenloInvariantViolation[] {
  const wave: AvenloUpgradeWave = options.wave ?? 3
  const ledger = loadBaseModLedger(dshRoot)
  const violations: AvenloInvariantViolation[] = [...ledger.parseViolations]

  if (ledger.parseViolations.length === 0 && ledger.entries.length === 0) {
    violations.push({
      file: ledger.ledgerPath,
      line: 1,
      rule: 'base-mod-ledger-empty',
      what: 'base-modifications ledger must register at least one Wave 0 shared modification',
    })
  }

  for (const entry of ledger.entries) {
    if (entry.filePath.startsWith('packages/client/ui-primitives/')) {
      violations.push({
        file: ledger.ledgerPath,
        line: entry.line,
        rule: 'base-mod-ledger-ui-primitives-zero-diff',
        what: `packages/client/ui-primitives/* must remain 100% 0-diff; remove "${entry.filePath}" and move Avenlo UI primitives to packages/client/ui-avenlo-kit`,
      })
    }
    if (wave === 0 && entry.filePath.startsWith('packages/core/')) {
      violations.push({
        file: ledger.ledgerPath,
        line: entry.line,
        rule: 'base-mod-ledger-wave0-core-clean',
        what: `Wave 0 requires a clean packages/core/* baseline (0 entries), but ledger registers "${entry.filePath}"`,
      })
    }
    if (entry.wave > wave) {
      violations.push({
        file: ledger.ledgerPath,
        line: entry.line,
        rule: 'base-mod-ledger-future-wave',
        what: `ledger entry "${entry.filePath}" is tagged Wave ${String(entry.wave)} during Wave ${String(wave)} verification`,
      })
    }
    if (!existsSync(resolve(dshRoot, entry.filePath))) {
      violations.push({
        file: ledger.ledgerPath,
        line: entry.line,
        rule: 'base-mod-ledger-missing-file',
        what: `registered base-modification path "${entry.filePath}" does not exist under dsh/`,
      })
    }
  }

  if (options.modifiedPaths !== undefined) {
    for (const rawRel of options.modifiedPaths) {
      const rel = normalizeIncomingPath(rawRel)
      if (!isGovernedBaseModPath(rel)) continue
      if (rel.startsWith('packages/client/ui-primitives/')) {
        violations.push({
          file: rel,
          line: 1,
          rule: 'base-mod-ledger-ui-primitives-zero-diff',
          what: `packages/client/ui-primitives/* must remain 100% 0-diff; do not modify "${rel}"`,
        })
        continue
      }
      if (wave === 0 && rel.startsWith('packages/core/')) {
        violations.push({
          file: rel,
          line: 1,
          rule: 'base-mod-ledger-wave0-core-clean',
          what: `Wave 0 forbids modifying packages/core/* ("${rel}"); defer core modifications to Wave 1+ with ledger registration`,
        })
        continue
      }
      if (!ledger.byPath.has(rel)) {
        violations.push({
          file: rel,
          line: 1,
          rule: 'base-mod-ledger-unregistered',
          what: `modified shared upstream file "${rel}" is not registered in ${BASE_MOD_LEDGER_REL_PATH} (add File Path, Wave, Motivation, Conservation Invariant, and Regression Test)`,
        })
      }
    }
  }

  return violations
}
