import ts from 'typescript'
import type { AvenloInvariantViolation } from './types.ts'

const SHARED_AVENLO_TOOLS: ReadonlySet<string> = new Set([
  'avenlo_memory_search',
  'avenlo_memory_remember',
  'avenlo_memory_correct',
  'avenlo_memory_forget',
  'avenlo_memory_index',
  'avenlo_memory_review',
  'avenlo_memory_study_review',
  'avenlo_kb_outline',
  'avenlo_kb_search',
  'avenlo_kb_read',
  'avenlo_kb_status',
  'avenlo_kb_sync',
])

/** Captures verified tool outcomes for the Standard and Companion presets. */
export const EXPERIENCE_TOOL_NAME = 'avenlo_memory_experience'

/** Maximum allowed static Avenlo tools in a default idle `super-agent` session. */
export const DEFAULT_SUPER_AGENT_AVENLO_TOOL_CEILING = 30

/** Retired tool identifiers that must never reappear in catalogs or diagnostics. */
export const RETIRED_AVENLO_TOOL_NAMES: ReadonlySet<string> = new Set(['avenlo_tools_search'])

/** Optional companion simulation/lifestyle tools statically omitted from default `super-agent` sessions. */
export const SUPER_AGENT_PRUNED_COMPANION_TOOLS: readonly string[] = [
  'avenlo_companion_growth',
  'avenlo_companion_mood',
  'avenlo_companion_vitals',
  'avenlo_companion_life',
  'avenlo_companion_body',
]

/** Default idle `super-agent` static Avenlo tool catalog (29 on Windows, 30 on non-Windows with `avenlo_readonly_ptc`). */
export const DEFAULT_SUPER_AGENT_AVENLO_TOOLS: readonly string[] = [
  // memory (8)
  'avenlo_memory_search',
  'avenlo_memory_remember',
  'avenlo_memory_correct',
  'avenlo_memory_forget',
  'avenlo_memory_index',
  'avenlo_memory_study_review',
  'avenlo_memory_review',
  'avenlo_memory_experience',
  // knowledge (5)
  'avenlo_kb_status',
  'avenlo_kb_sync',
  'avenlo_kb_search',
  'avenlo_kb_read',
  'avenlo_kb_outline',
  // graph (4)
  'avenlo_graph_read',
  'avenlo_graph_write',
  'avenlo_graph_patch',
  'avenlo_graph_read_material',
  // explain (4 on Windows, +avenlo_readonly_ptc on non-Windows = 5)
  'avenlo_explain_widget',
  'avenlo_batch_read',
  'avenlo_batch_search',
  'avenlo_code_outline',
  'avenlo_readonly_ptc',
  // observation read-only default (enableControl: false, 4)
  'avenlo_observe_windows',
  'avenlo_observe_screen',
  'avenlo_observe_zoom',
  'avenlo_observe_clear',
  // companion core (4; 5 optional simulation/lifestyle tools pruned)
  'avenlo_companion_get',
  'avenlo_companion_profile_set',
  'avenlo_companion_posture',
  'avenlo_companion_todo',
]

/** Parsed host entry shape passed from `verify-avenlo-invariants.ts`. */
export interface PresetToolScopeHostEntry {
  readonly file: string
  readonly src: string
  readonly sf: ts.SourceFile
}

/**
 * Identify tools outside the Avenlo allowlist for a mounted preset.
 * @param preset - The preset under test. Chat has the full Avenlo catalog.
 * @param toolNames - Avenlo tool names from the actual mounted catalog.
 * @returns Tools that should not be present in the preset.
 */
export function findUnexpectedPresetTools(preset: string, toolNames: readonly string[]): string[] {
  if (preset === 'chat') return []
  return toolNames.filter(name => !SHARED_AVENLO_TOOLS.has(name) && !(preset === 'standard' && name === EXPERIENCE_TOOL_NAME))
}

function findRetiredToolStringLiterals(entry: PresetToolScopeHostEntry): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const visit = (node: ts.Node): void => {
    let text: string | undefined
    if (ts.isStringLiteralLike(node)) text = node.text
    if (text !== undefined) {
      for (const retired of RETIRED_AVENLO_TOOL_NAMES) {
        if (text.includes(retired)) {
          const line = entry.sf.getLineAndCharacterOfPosition(node.getStart(entry.sf)).line + 1
          violations.push({
            file: entry.file,
            line,
            rule: 'no-avenlo-tools-search-reference',
            what: `retired tool reference "${retired}" must not appear in Avenlo source code`,
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(entry.sf)
  return violations
}

/**
 * Verify static `super-agent` Avenlo tool ceiling, absence of retired `avenlo_tools_search`
 * string references, and presence of static companion/pet `super-agent` pruning guards.
 * @param hostEntries - Parsed Avenlo host source entries from `verify-avenlo-invariants.ts`.
 * @returns List of preset tool scope violations.
 */
export function findPresetToolScopeViolationsFromEntries(
  hostEntries: readonly PresetToolScopeHostEntry[],
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const uniqueTools = new Set(DEFAULT_SUPER_AGENT_AVENLO_TOOLS)
  if (uniqueTools.size !== DEFAULT_SUPER_AGENT_AVENLO_TOOLS.length) {
    violations.push({
      file: 'scripts/avenlo-gates/preset-tool-scope.ts',
      line: 1,
      rule: 'super-agent-avenlo-tool-ceiling',
      what: 'DEFAULT_SUPER_AGENT_AVENLO_TOOLS contains duplicate tool names',
    })
  }
  if (DEFAULT_SUPER_AGENT_AVENLO_TOOLS.length > DEFAULT_SUPER_AGENT_AVENLO_TOOL_CEILING) {
    violations.push({
      file: 'scripts/avenlo-gates/preset-tool-scope.ts',
      line: 1,
      rule: 'super-agent-avenlo-tool-ceiling',
      what: `DEFAULT_SUPER_AGENT_AVENLO_TOOLS has ${String(DEFAULT_SUPER_AGENT_AVENLO_TOOLS.length)} tools, exceeding ceiling ${String(DEFAULT_SUPER_AGENT_AVENLO_TOOL_CEILING)}`,
    })
  }
  for (const name of RETIRED_AVENLO_TOOL_NAMES) {
    if (uniqueTools.has(name)) {
      violations.push({
        file: 'scripts/avenlo-gates/preset-tool-scope.ts',
        line: 1,
        rule: 'no-avenlo-tools-search-reference',
        what: `DEFAULT_SUPER_AGENT_AVENLO_TOOLS must not include retired tool "${name}"`,
      })
    }
  }
  for (const entry of hostEntries) {
    if (entry.file.startsWith('packages/avenlo/') && entry.file.includes('/src/')) {
      violations.push(...findRetiredToolStringLiterals(entry))
    }
    if (entry.file === 'packages/avenlo/companion/src/index.ts') {
      if (!entry.src.includes('scopeCompanionToolRegistration')) {
        violations.push({
          file: entry.file,
          line: 1,
          rule: 'super-agent-avenlo-tool-ceiling',
          what: 'companion must statically prune optional lifestyle/simulation tools from super-agent via scopeCompanionToolRegistration',
        })
      }
      for (const pruned of SUPER_AGENT_PRUNED_COMPANION_TOOLS) {
        if (!entry.src.includes(`'${pruned}'`)) {
          violations.push({
            file: entry.file,
            line: 1,
            rule: 'super-agent-avenlo-tool-ceiling',
            what: `companion must exclude optional tool "${pruned}" from default super-agent sessions`,
          })
        }
      }
    }
    if (entry.file === 'packages/avenlo/pet/src/index.ts') {
      if (!entry.src.includes('renderer.ready') || !entry.src.includes("agentPreset === 'super-agent'")) {
        violations.push({
          file: entry.file,
          line: 1,
          rule: 'super-agent-avenlo-tool-ceiling',
          what: 'pet must statically gate super-agent pet tools on an enabled pet with renderer.ready === true',
        })
      }
    }
  }
  return violations
}
