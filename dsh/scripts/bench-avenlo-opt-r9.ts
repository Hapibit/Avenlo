/**
 * Opt Round 9 deterministic type-safety, boundary-invariant, and 7-layer structural gate benchmark:
 * measures remaining silent promise-catch debt, Avenlo test double-unknown casts, unencoded
 * historical bug AST/bundle gates, and targeted loose boolean-bag/boundary-contract smells.
 *
 * @module scripts/bench-avenlo-opt-r9
 */

import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import type { MetricSummary } from './bench-avenlo-opt.ts'
import { findUnknownCastViolationsFromAst } from './avenlo-gates/type-and-catch.ts'
import { normalizePosix } from './avenlo-gates/types.ts'

const DSH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

type SummarizeFn = (
  name: string,
  unit: MetricSummary['unit'],
  values: readonly number[],
  note?: string,
) => MetricSummary

interface RatchetFileShape {
  readonly legacySilentPromiseCatchCeilings: Readonly<Record<string, number>>
}

const REQUIRED_HISTORICAL_GATE_RULES = [
  'no-webserver-re-admit',
  'no-static-t-in-toolview-inject',
  'no-remote-http-in-preview-url-prefix',
  'no-tool-call-images-slot-collision',
  'no-runtime-tool-deferral-in-avenlo',
  'no-non-null-assertion-in-avenlo',
  'no-unknown-casts-in-avenlo-tests',
  'no-non-client-chunk-files',
] as const

function countAvenloTestUnknownCasts(): { total: number; files: number } {
  const testFiles = [
    ...globSync('packages/avenlo/*/tests/**/*.{ts,tsx}', { cwd: DSH_ROOT }),
    ...globSync('packages/client/ui-avenlo-*/tests/**/*.{ts,tsx}', { cwd: DSH_ROOT }),
  ].map(normalizePosix)
  let total = 0
  let files = 0
  for (const relPath of testFiles) {
    const abs = resolve(DSH_ROOT, relPath)
    const source = readFileSync(abs, 'utf8')
    if (!source.includes('unknown')) continue
    const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true)
    const hits = findUnknownCastViolationsFromAst(relPath, sf)
    if (hits.length > 0) {
      total += hits.length
      files += 1
    }
  }
  return { total, files }
}

function countUnencodedHistoricalGates(): { missing: number; detail: string } {
  const gateModulePath = resolve(DSH_ROOT, 'scripts/avenlo-gates/historical-regressions.ts')
  const gateTestPath = resolve(DSH_ROOT, 'scripts/tests/historical-regressions.spec.ts')
  const verifyPath = resolve(DSH_ROOT, 'scripts/verify-avenlo-invariants.ts')
  const gateSrc = existsSync(gateModulePath) ? readFileSync(gateModulePath, 'utf8') : ''
  const testSrc = existsSync(gateTestPath) ? readFileSync(gateTestPath, 'utf8') : ''
  const verifySrc = existsSync(verifyPath) ? readFileSync(verifyPath, 'utf8') : ''
  const missingRules: string[] = []
  for (const rule of REQUIRED_HISTORICAL_GATE_RULES) {
    const encoded = gateSrc.includes(`'${rule}'`)
      && testSrc.includes(`'${rule}'`)
      && verifySrc.includes('historical-regressions.ts')
    if (!encoded) missingRules.push(rule)
  }
  return {
    missing: missingRules.length,
    detail: missingRules.length === 0 ? 'all 8 encoded & verified' : `missing: ${missingRules.join(', ')}`,
  }
}

function hasPattern(relPath: string, pattern: RegExp): boolean {
  const abs = resolve(DSH_ROOT, relPath)
  if (!existsSync(abs)) return false
  return pattern.test(readFileSync(abs, 'utf8'))
}

function countTargetedBoundarySmells(): { total: number; detail: string } {
  const checks: Array<{ readonly label: string; readonly present: boolean }> = [
    {
      label: 'qq_napcat_bool_bag',
      present: hasPattern(
        'packages/avenlo/qq/src/napcat-provisioner.ts',
        /export interface NapCatStartResult\s*\{[\s\S]*?ok:\s*boolean[\s\S]*?needsInstall\?:\s*boolean/u,
      ),
    },
    {
      label: 'obs_dual_ocr_bool_bag',
      present: hasPattern(
        'packages/avenlo/observation/src/types-extensions.ts',
        /export interface DualLayerOcrResult\s*\{[\s\S]*?readonly ok:\s*boolean/u,
      ),
    },
    {
      label: 'obs_browser_lane_bool_bag',
      present: hasPattern(
        'packages/avenlo/observation/src/types-extensions.ts',
        /export interface BrowserLaneResult\s*\{[\s\S]*?readonly ok:\s*boolean/u,
      ),
    },
    {
      label: 'obs_vision_grounder_bool_bag',
      present: hasPattern(
        'packages/avenlo/observation/src/types-extensions.ts',
        /export interface VisionGrounderResult\s*\{[\s\S]*?readonly ok:\s*boolean/u,
      ),
    },
    {
      label: 'obs_l1_connector_bool_bag',
      present: hasPattern(
        'packages/avenlo/observation/src/types-extensions.ts',
        /export interface L1ConnectorResult\s*\{[\s\S]*?readonly ok:\s*boolean/u,
      ),
    },
    {
      label: 'obs_macos_silent_opened_true',
      present: hasPattern(
        'packages/avenlo/observation/src/backend-macos.ts',
        /openMacOSScreenRecordingSettings\(\)\.catch\(\(\)\s*=>\s*undefined\)/u,
      ),
    },
    {
      label: 'plugin_state_loose_event_kind',
      present: hasPattern(
        'packages/avenlo/plugin-state/src/avenlo-events.ts',
        /readonly kind:\s*string\b/u,
      ),
    },
    {
      label: 'plugin_state_dead_ancestor_branch',
      present: hasPattern(
        'packages/avenlo/plugin-state/src/index.ts',
        /ancestorIds\.size\s*>\s*0/u,
      ),
    },
    {
      label: 'voice_redundant_ctx_typeof_guards',
      present: hasPattern(
        'packages/avenlo/voice/src/index.ts',
        /typeof ctx\.on === 'function'|typeof ctx\.inject === 'function'/u,
      ),
    },
  ]
  const total = checks.reduce((sum, c) => sum + (c.present ? 1 : 0), 0)
  const active = checks.filter(c => c.present).map(c => c.label)
  return {
    total,
    detail: active.length === 0 ? 'all 9 resolved' : active.join(', '),
  }
}

/**
 * Measure Opt Round 9 type-safety, boundary-invariant, and 7-layer structural gate metrics.
 * @param summarize - Statistical summary formatter supplied by `bench-avenlo-opt.ts`.
 * @returns Array of 5 Opt Round 9 deterministic safety & gate metrics.
 */
export function benchRound9(summarize: SummarizeFn): MetricSummary[] {
  const ratchetPath = resolve(DSH_ROOT, 'scripts/avenlo-file-size-ratchet.json')
  const ratchet = JSON.parse(readFileSync(ratchetPath, 'utf8')) as RatchetFileShape
  const catchEntries = Object.entries(ratchet.legacySilentPromiseCatchCeilings)
  const catchSum = catchEntries.reduce((sum, [, count]) => sum + count, 0)
  const unknownCasts = countAvenloTestUnknownCasts()
  const historicalGates = countUnencodedHistoricalGates()
  const boundarySmells = countTargetedBoundarySmells()

  return [
    summarize(
      'r9.silent_promise_catch_ceilings',
      'count',
      [catchSum],
      `Sum of legacySilentPromiseCatchCeilings across ${String(catchEntries.length)} files`,
    ),
    summarize(
      'r9.silent_promise_catch_files',
      'count',
      [catchEntries.length],
      'Count of files still carrying legacySilentPromiseCatchCeilings debt',
    ),
    summarize(
      'r9.avenlo_test_unknown_casts',
      'count',
      [unknownCasts.total],
      `AST count of as-unknown-as double casts across Avenlo test files (${String(unknownCasts.files)} file(s))`,
    ),
    summarize(
      'r9.unencoded_historical_bug_gates',
      'count',
      [historicalGates.missing],
      `Historical Wave 0-3 & Opt R1-R8 bug classes not yet encoded as permanent AST/bundle gates (${historicalGates.detail})`,
    ),
    summarize(
      'r9.targeted_boolean_bag_and_boundary_smells',
      'count',
      [boundarySmells.total],
      `Targeted loose boolean-bag / redundant boundary-guard defects (${boundarySmells.detail})`,
    ),
  ]
}
