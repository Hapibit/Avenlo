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
  'packages/fs/',
  'packages/mcp/',
  'packages/client/ui-theme/',
  'packages/client/ui-primitives/',
  'packages/bundle/',
  'apps/desktop/',
  'apps/desktop-host/',
] as const

/** Exact upstream shared files governed by the base-modification ledger. */
export const GOVERNED_BASE_MOD_EXACT_PATHS: ReadonlySet<string> = new Set([
  'packages/client/tsdown.client.ts',
  'packages/client/web/src/platform.ts',
  'scripts/check-workspace-constraints.ts',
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

/** Return whether a repo-relative path belongs to an upstream shared tree governed by the ledger. */
export function isGovernedBaseModPath(relPath: string): boolean {
  const norm = normalizePosix(relPath)
  if (GOVERNED_BASE_MOD_EXACT_PATHS.has(norm)) return true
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
