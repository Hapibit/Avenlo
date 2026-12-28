/**
 * Query-conditioned PersonaTree runtime drill-down helper for `<companion_expression>`.
 * Runs strictly on dynamic tail expression projection (never mutating static `systemPrompt` prefix)
 * and enforces a compact `<= 240`-char budget, deduplication against active `subjectiveInsights`,
 * and role-text credential safety.
 */
import { queryPersonaTree } from './persona-tree.ts'
import { isSafeRoleText, sliceUtf16Safe } from './shared.ts'
import type { GrowthTrait, PersonaRecord } from './types.ts'

/** Maximum character budget for the tail-only PersonaTree topic drill-down block. */
export const MAX_PERSONA_DRILLDOWN_CHARS = 240

const DRILLDOWN_PREFIX = '话题相关：'
const DRILLDOWN_SEPARATOR = '；'

function normalizeDedupKey(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function tagForGrowthNode(item: GrowthTrait): string {
  if (item.layer === 'evidence') return '[证据]'
  if (item.layer === 'pattern') return '[规律]'
  if (item.stream === 'subjective_insight') return '[洞察]'
  return '[特质]'
}

function fitsCharBudget(text: string, maxChars: number): boolean {
  return text.length <= maxChars && Array.from(text).length <= maxChars
}

function clipSurrogateSafe(text: string, maxChars: number): string {
  if (fitsCharBudget(text, maxChars)) return text
  if (maxChars <= 1) return sliceUtf16Safe(text, Math.max(0, maxChars))
  const target = maxChars - 1
  const codePoints = Array.from(text)
  let clipped = codePoints.length > target ? codePoints.slice(0, target).join('') : text
  if (clipped.length > target) {
    clipped = sliceUtf16Safe(clipped, target)
  }
  return `${clipped.trimEnd()}…`
}

/**
 * Build a compact, bounded (`<= 240` chars) topic-scoped PersonaTree drill-down summary
 * deduplicated against already-projected `subjectiveInsights`.
 * @param params - Persona growth state, current user query text, already-shown insights, and bounds.
 * @returns Formatted single-line drill-down block, or `undefined` when nothing new matches.
 */
export function buildPersonaTreeDrilldown(params: {
  readonly persona: Pick<PersonaRecord, 'growthEnabled' | 'growth'>
  readonly userText: string
  readonly alreadyShownInsights?: readonly string[] | undefined
  readonly maxNodes?: number | undefined
  readonly maxChars?: number | undefined
}): string | undefined {
  if (!params.persona.growthEnabled || params.persona.growth.length === 0) return undefined
  const query = params.userText.trim()
  if (query.length < 2) return undefined

  const maxNodes = params.maxNodes ?? 4
  const maxChars = Math.max(32, Math.min(MAX_PERSONA_DRILLDOWN_CHARS, Math.trunc(params.maxChars ?? MAX_PERSONA_DRILLDOWN_CHARS)))
  const result = queryPersonaTree(params.persona.growth, query, { maxNodes })
  if (result.combined.length === 0) return undefined

  const seenKeys = new Set<string>()
  for (const shown of params.alreadyShownInsights ?? []) {
    const key = normalizeDedupKey(shown)
    if (key.length > 0) seenKeys.add(key)
  }

  const entries: string[] = []
  for (const node of result.combined) {
    const cleaned = node.text.replaceAll(/\s+/gu, ' ').trim()
    if (cleaned.length === 0) continue
    const key = normalizeDedupKey(cleaned)
    if (key.length === 0 || seenKeys.has(key)) continue
    if (!isSafeRoleText([cleaned])) continue
    seenKeys.add(key)
    entries.push(`${tagForGrowthNode(node)}${cleaned}`)
  }
  if (entries.length === 0) return undefined

  let output = DRILLDOWN_PREFIX
  let added = 0
  for (const entry of entries) {
    const candidate = added === 0 ? `${output}${entry}` : `${output}${DRILLDOWN_SEPARATOR}${entry}`
    if (fitsCharBudget(candidate, maxChars)) {
      output = candidate
      added += 1
      continue
    }
    if (added === 0) {
      const remaining = maxChars - DRILLDOWN_PREFIX.length
      output = `${DRILLDOWN_PREFIX}${clipSurrogateSafe(entry, remaining)}`
      added = 1
    }
    break
  }
  return added > 0 ? output : undefined
}
