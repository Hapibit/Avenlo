/**
 * Opt Round 8 deterministic code-health & Poteto gardening benchmark:
 * measures ratchet ceiling bloat, monolith count, max Avenlo file length,
 * silent promise-catch ceilings, and targeted dead code / dormant deferral remnants.
 *
 * @module scripts/bench-avenlo-opt-r8
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { MetricSummary } from './bench-avenlo-opt.ts'

const DSH_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

type SummarizeFn = (
  name: string,
  unit: MetricSummary['unit'],
  values: readonly number[],
  note?: string,
) => MetricSummary

interface RatchetFileShape {
  readonly legacyCeilings: Readonly<Record<string, number>>
  readonly legacySilentPromiseCatchCeilings: Readonly<Record<string, number>>
}

function countLines(absPath: string): number {
  if (!existsSync(absPath)) return 0
  const raw = readFileSync(absPath, 'utf8')
  if (raw.length === 0) return 0
  return raw.split(/\r?\n/u).length
}

function countPatternInFile(relPath: string, re: RegExp): number {
  const abs = resolve(DSH_ROOT, relPath)
  if (!existsSync(abs)) return 0
  const text = readFileSync(abs, 'utf8')
  const matches = text.match(re)
  return matches === null ? 0 : matches.length
}

function countDeadGardenTargets(): { total: number; detail: string } {
  const checks: Array<{ readonly label: string; readonly count: number }> = [
    {
      label: 'knowledge_deferral',
      count: countPatternInFile('packages/avenlo/knowledge/src/tools.ts', /\bavenloToolDeferral\b|\bDEFERRED_KB_ADMIN_KEYWORDS\b/gu),
    },
    {
      label: 'graph_deferral',
      count: countPatternInFile('packages/avenlo/graph/src/tools.ts', /\bavenloToolDeferral\b/gu),
    },
    {
      label: 'dead_kit_controls',
      count: (existsSync(resolve(DSH_ROOT, 'packages/client/ui-avenlo-kit/src/client/AvenloButton.tsx')) ? 1 : 0)
        + (existsSync(resolve(DSH_ROOT, 'packages/client/ui-avenlo-kit/src/client/AvenloSwitch.tsx')) ? 1 : 0),
    },
    {
      label: 'dead_desktop_exports',
      count: countPatternInFile('apps/desktop/src/main-helpers.ts', /\bexport function buildEditMenuItems\b/gu)
        + countPatternInFile('apps/desktop/src/record-guard.ts', /\bexport function asPlainRecord\b/gu),
    },
    {
      label: 'stale_portability_ceiling',
      count: countPatternInFile('scripts/avenlo-gates/portability-lock.ts', /'apps\/desktop\/src\/preload-skydive\.ts'/gu),
    },
    {
      label: 'dead_memory_kb_comp_exports',
      count: countPatternInFile('packages/avenlo/memory/src/internal-helpers.ts', /\bexport function writeTextAtomic\b/gu)
        + countPatternInFile('packages/avenlo/memory/src/ops-log.ts', /\bexport function readCommitHead/gu)
        + countPatternInFile('packages/avenlo/knowledge/src/shared/utils.ts', /\bexport async function mapWithBoundedConcurrency\b/gu)
        + countPatternInFile('packages/avenlo/companion/src/voice-commitment.ts', /\bexport function resolvedCall\b/gu),
    },
    {
      label: 'comment_sicko_round_tags',
      count: countPatternInFile('packages/avenlo/memory/src/code-grounding.ts', /\(R[12]\)/gu)
        + countPatternInFile('packages/avenlo/memory/src/slot-firewall.ts', /\(R[12]\)/gu)
        + countPatternInFile('packages/avenlo/memory/src/tools.ts', /\(R[12]\)/gu),
    },
  ]
  const total = checks.reduce((sum, item) => sum + item.count, 0)
  const detail = checks.map(item => `${item.label}=${String(item.count)}`).join(', ')
  return { total, detail }
}

/**
 * Measure Opt Round 8 Poteto gardening metrics deterministically from repository state.
 * @param summarize - Statistical summary formatter supplied by `bench-avenlo-opt.ts`.
 * @returns Array of 5 Opt Round 8 code-health metrics.
 */
export function benchRound8(summarize: SummarizeFn): MetricSummary[] {
  const ratchetPath = resolve(DSH_ROOT, 'scripts/avenlo-file-size-ratchet.json')
  const ratchet = JSON.parse(readFileSync(ratchetPath, 'utf8')) as RatchetFileShape
  const lineEntries = Object.entries(ratchet.legacyCeilings)
  const catchEntries = Object.entries(ratchet.legacySilentPromiseCatchCeilings)

  let ceilingSum = 0
  let actualSum = 0
  let maxActual = 0
  let maxFile = ''
  for (const [relPath, ceiling] of lineEntries) {
    ceilingSum += ceiling
    const actual = countLines(resolve(DSH_ROOT, relPath))
    actualSum += actual
    if (actual > maxActual) {
      maxActual = actual
      maxFile = relPath
    }
  }
  const catchCeilingSum = catchEntries.reduce((sum, [, count]) => sum + count, 0)
  const deadTargets = countDeadGardenTargets()

  return [
    summarize(
      'r8.ratchet_ceiling_total_lines',
      'lines',
      [ceilingSum],
      `Sum of legacyCeilings across ${String(lineEntries.length)} ratcheted files (actualSum=${String(actualSum)}, slack=${String(ceilingSum - actualSum)})`,
    ),
    summarize(
      'r8.ratchet_entry_count',
      'count',
      [lineEntries.length],
      'Count of Avenlo-governed source files exceeding 900L ceiling',
    ),
    summarize(
      'r8.max_avenlo_file_lines',
      'lines',
      [maxActual],
      `Largest ratcheted Avenlo file: ${maxFile} (${String(maxActual)} lines)`,
    ),
    summarize(
      'r8.silent_catch_ceiling_sum',
      'count',
      [catchCeilingSum],
      `Sum of legacySilentPromiseCatchCeilings across ${String(catchEntries.length)} files`,
    ),
    summarize(
      'r8.dead_garden_targets_count',
      'count',
      [deadTargets.total],
      `Tracked dormant deferral, dead exports/controls, stale lock & Comment Sicko hits (${deadTargets.detail})`,
    ),
  ]
}
