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
