/**
 * Code-point-safe truncation and Tier-1-prioritized formatting for structured
 * compaction checkpoint anchors (Contract 4).
 *
 * @module @deepseek-ai/dsh-compaction-basic/summarizer-anchors-format
 */

/** Opening XML tag wrapping the structured summary inside a landed checkpoint node. */
export const SUMMARY_OPEN_TAG = '<compacted-summary>'

/** Closing XML tag wrapping the structured summary inside a landed checkpoint node. */
export const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/** Opening XML tag wrapping recorded recent messages inside a landed checkpoint node. */
export const RECENT_OPEN_TAG = '<recent-messages>'

/** Closing XML tag wrapping recorded recent messages inside a landed checkpoint node. */
export const RECENT_CLOSE_TAG = '</recent-messages>'

/** Framing sentence introducing a synthesized compaction checkpoint replacement message. */
export const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. '
  + 'Treat the captured context as established background and build on it without restating it. Do not acknowledge '
  + 'this checkpoint: respond to the messages that follow it, or, when none follow, continue the task from the next '
  + `steps in ${SUMMARY_OPEN_TAG}.`

/** Hard independent character quota on the formatted anchor block appended to the tail instruction. */
export const MAX_ANCHOR_BLOCK_CHARS = 4_000

/** Header introducing the deterministic factual anchor block appended to compaction instructions. */
export const ANCHOR_HEADER =
  'Extracted factual anchors from the span above (verify and retain every still-relevant item in the sections above; '
  + 'omit any item already resolved or superseded):'

/**
 * Deterministically extracted structural anchors from a conversation span
 * so compacted checkpoints preserve exact file paths, symbols, open errors,
 * user constraints, and emotional/relational continuity.
 */
export interface StructuredCheckpointAnchors {
  /** Deduplicated modified or inspected file paths observed in tool calls or text. */
  readonly filePaths: readonly string[]
  /** Deduplicated open error diagnostics or failing check outcomes observed in the span. */
  readonly openErrors: readonly string[]
  /** Deduplicated active user constraints, requirements, and explicit decisions. */
  readonly constraintsAndDecisions: readonly string[]
  /** Deduplicated file paths explicitly modified by edit/write tool calls or prior checkpoints. */
  readonly modifiedFilePaths?: readonly string[]
  /** Deduplicated verified passing checks or test outcomes observed in the span. */
  readonly verifiedChecks?: readonly string[]
  /** Deduplicated spilled or persisted output locators observed in tool outputs or prior checkpoints. */
  readonly spillLocators?: readonly string[]
  /** Deduplicated rejected or abandoned approaches recorded in the span. */
  readonly rejectedApproaches?: readonly string[]
  /** Deduplicated key code symbols or identifiers inspected or modified in the span. */
  readonly symbolsAndIdentifiers?: readonly string[]
  /** Deduplicated user preferences, emotional/relational cues, and shared promises/commitments. */
  readonly emotionalAndRelationalAnchors?: readonly string[]
  /** Deduplicated open blockers or explicit next steps observed in the span or prior checkpoints. */
  readonly nextSteps?: readonly string[]
}

/** Rendering layout style for a formatted anchor section. */
export type AnchorSectionStyle = 'inline' | 'bullets'

/** Overflow-protection tier controlling section allocation order under tight budgets. */
export type AnchorSectionTier = 'tier1-core' | 'tier1-constraints' | 'tier2'

/** Descriptor for one non-empty section rendered by {@link formatStructuredAnchors}. */
export interface AnchorSectionSpec {
  /** Canonical output ordering index among all anchor sections. */
  readonly order: number
  /** Higher values receive budget first within the same overflow tier. */
  readonly priority: number
  /** Protection tier controlling truncation and drop order on overflow. */
  readonly tier: AnchorSectionTier
  /** Inline comma-separated list or indented Markdown bullet list. */
  readonly style: AnchorSectionStyle
  /** Section heading prefix rendered before the section items. */
  readonly prefix: string
  /** Non-empty deduplicated items belonging to this section. */
  readonly items: readonly string[]
}

interface RenderedAnchorSection {
  readonly spec: AnchorSectionSpec
  readonly full: string
  readonly cpLen: number
}

/**
 * Count Unicode scalar values (code points) without allocating an intermediate array.
 * @param text - UTF-16 input string.
 * @returns Number of Unicode code points in `text`.
 */
export function codePointLength(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

const ANCHOR_HEADER_CP_LEN = codePointLength(ANCHOR_HEADER)

/**
 * Truncate text to at most `maxChars` Unicode code points without splitting UTF-16
 * surrogate pairs, appending an ellipsis (`…`) when truncated.
 * @param text - Input text to bound.
 * @param maxChars - Maximum allowed Unicode code points (fractional values are truncated toward zero).
 * @returns Original `text` when within `maxChars`, or a surrogate-safe truncated string.
 */
export function truncateCodePoints(text: string, maxChars: number): string {
  const limit = Math.trunc(maxChars)
  if (!Number.isFinite(limit) || limit <= 0) {
    return limit === Number.POSITIVE_INFINITY ? text : ''
  }
  // Every Unicode code point takes 1 or 2 UTF-16 units, so codePointLength <= text.length.
  if (text.length <= limit) return text
  const keepPoints = limit - 1
  let count = 0
  let cutIndex = 0
  for (let i = 0; i < text.length; i += 1) {
    if (count === keepPoints) cutIndex = i
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
    if (count > limit) {
      return `${text.slice(0, cutIndex)}…`
    }
  }
  return text
}

/**
 * Build the ordered list of non-empty anchor section specifications from extracted anchors.
 * @param anchors - Deterministically extracted checkpoint anchors.
 * @returns Ordered non-empty section descriptors with tier and priority metadata.
 */
export function buildAnchorSectionSpecs(anchors: StructuredCheckpointAnchors): AnchorSectionSpec[] {
  const specs: AnchorSectionSpec[] = []
  const add = (
    order: number,
    priority: number,
    tier: AnchorSectionTier,
    style: AnchorSectionStyle,
    prefix: string,
    items: readonly string[] | undefined,
  ): void => {
    if (items !== undefined && items.length > 0) {
      specs.push({ order, priority, tier, style, prefix, items })
    }
  }

  add(0, 1, 'tier2', 'inline', '- Modified/inspected files: ', anchors.filePaths)
  add(1, 4, 'tier2', 'inline', '- Modified files (edited/written): ', anchors.modifiedFilePaths)
  add(2, 2, 'tier2', 'inline', '- Key symbols/identifiers: ', anchors.symbolsAndIdentifiers)
  add(3, 10, 'tier1-core', 'bullets', '- Open errors / failing checks:', anchors.openErrors)
  add(4, 3, 'tier2', 'bullets', '- Verified passing checks:', anchors.verifiedChecks)
  add(5, 7, 'tier1-constraints', 'bullets', '- Active user constraints & decisions:', anchors.constraintsAndDecisions)
  add(6, 5, 'tier2', 'bullets', '- User preferences, emotional & relational continuity:', anchors.emotionalAndRelationalAnchors)
  add(7, 6, 'tier2', 'bullets', '- Open blockers & next steps:', anchors.nextSteps)
  add(8, 11, 'tier1-core', 'inline', '- Spilled output locators (preserve for on-demand rehydration): ', anchors.spillLocators)
  add(9, 9, 'tier1-core', 'bullets', '- Rejected / abandoned approaches (do not retry):', anchors.rejectedApproaches)
  return specs
}

function renderSectionFull(spec: AnchorSectionSpec): string {
  if (spec.style === 'inline') {
    return `${spec.prefix}${spec.items.join(', ')}`
  }
  return `${spec.prefix}\n  - ${spec.items.join('\n  - ')}`
}

function minSectionFirstItemLen(spec: AnchorSectionSpec): number {
  const prefixLen = codePointLength(spec.prefix)
  const firstItem = spec.items[0]
  if (firstItem === undefined) return prefixLen
  const itemLen = codePointLength(firstItem)
  return spec.style === 'inline' ? prefixLen + itemLen : prefixLen + 5 + itemLen
}

function fitSectionItems(spec: AnchorSectionSpec, budget: number): string {
  const prefixLen = codePointLength(spec.prefix)
  if (prefixLen >= budget) return ''
  let used = prefixLen
  const kept: string[] = []
  if (spec.style === 'inline') {
    for (const item of spec.items) {
      const sepLen = kept.length === 0 ? 0 : 2
      const itemLen = codePointLength(item)
      if (used + sepLen + itemLen > budget) break
      kept.push(item)
      used += sepLen + itemLen
    }
    return kept.length === 0 ? '' : `${spec.prefix}${kept.join(', ')}`
  }
  for (const item of spec.items) {
    const bulletLen = 5 + codePointLength(item)
    if (used + bulletLen > budget) break
    kept.push(item)
    used += bulletLen
  }
  return kept.length === 0 ? '' : `${spec.prefix}\n  - ${kept.join('\n  - ')}`
}

/**
 * Render non-empty structured checkpoint anchors as a compact factual checklist
 * appended to the engineering compaction instruction, bounded by an independent
 * hard character quota (`maxChars`, default {@link MAX_ANCHOR_BLOCK_CHARS}).
 *
 * When the full formatted block exceeds `maxChars`, strict Tier-1 overflow
 * priority is enforced: Tier-1 protected sections (`spillLocators`,
 * `openErrors`, `rejectedApproaches`, and `constraintsAndDecisions`) are
 * allocated first while lower-priority Tier-2 sections (`filePaths`,
 * `symbolsAndIdentifiers`, `verifiedChecks`, `modifiedFilePaths`, etc.) are
 * trimmed or dropped first so Tier-1 anchors survive intact.
 * @param anchors - Deterministically extracted anchors.
 * @param maxChars - Independent hard character ceiling on the formatted anchor block.
 * @returns Formatted Markdown anchor block within `maxChars`, or an empty string when no anchors exist.
 */
export function formatStructuredAnchors(
  anchors: StructuredCheckpointAnchors,
  maxChars: number = MAX_ANCHOR_BLOCK_CHARS,
): string {
  const truncatedLimit = Math.trunc(maxChars)
  const limit = Number.isNaN(truncatedLimit) ? MAX_ANCHOR_BLOCK_CHARS : Math.max(0, truncatedLimit)
  if (limit === 0) return ''

  const activeSpecs = buildAnchorSectionSpecs(anchors)
  if (activeSpecs.length === 0) return ''

  const renderedFull: string[] = []
  let utf16Total = ANCHOR_HEADER.length
  for (const spec of activeSpecs) {
    const full = renderSectionFull(spec)
    renderedFull.push(full)
    utf16Total += 1 + full.length
  }

  // Fast path: UTF-16 length upper-bounds code point count, avoiding code-point scans when under budget.
  if (utf16Total <= limit) {
    return `${ANCHOR_HEADER}\n${renderedFull.join('\n')}`
  }

  const renderedEntries: RenderedAnchorSection[] = []
  let cpTotal = ANCHOR_HEADER_CP_LEN
  for (let i = 0; i < activeSpecs.length; i += 1) {
    const spec = activeSpecs[i]
    const full = renderedFull[i]
    if (spec === undefined || full === undefined) continue
    const cpLen = codePointLength(full)
    renderedEntries.push({ spec, full, cpLen })
    cpTotal += 1 + cpLen
  }

  if (cpTotal <= limit) {
    return `${ANCHOR_HEADER}\n${renderedFull.join('\n')}`
  }

  // Overflow path: protect Tier-1 core & constraints first, then fit Tier-2 in priority order.
  const tier1Core = renderedEntries
    .filter(entry => entry.spec.tier === 'tier1-core')
    .sort((a, b) => b.spec.priority - a.spec.priority)
  const tier1Constraints = renderedEntries.filter(entry => entry.spec.tier === 'tier1-constraints')
  const tier2 = renderedEntries
    .filter(entry => entry.spec.tier === 'tier2')
    .sort((a, b) => b.spec.priority - a.spec.priority)

  let tier1CoreFullLen = 0
  for (let i = 0; i < tier1Core.length; i += 1) {
    const entry = tier1Core[i]
    if (entry !== undefined) {
      tier1CoreFullLen += (i === 0 ? 0 : 1) + entry.cpLen
    }
  }

  let includeHeader: boolean
  if (tier1Core.length > 0) {
    includeHeader = ANCHOR_HEADER_CP_LEN + 1 + tier1CoreFullLen <= limit
  } else if (tier1Constraints.length > 0) {
    const firstConstraint = tier1Constraints[0]
    const minFirstConstraintLen = firstConstraint === undefined ? 20 : minSectionFirstItemLen(firstConstraint.spec)
    includeHeader = ANCHOR_HEADER_CP_LEN + 1 + minFirstConstraintLen <= limit
  } else {
    includeHeader = ANCHOR_HEADER_CP_LEN + 20 <= limit
  }

  const selectedByOrder = new Map<number, string>()
  let used = includeHeader ? ANCHOR_HEADER_CP_LEN : 0

  const allocateGroup = (group: readonly RenderedAnchorSection[], allowTruncateFallback: boolean): boolean => {
    let allFull = true
    for (const entry of group) {
      const sep = used > 0 ? 1 : 0
      const available = limit - used - sep
      if (available <= 0) {
        allFull = false
        break
      }
      if (entry.cpLen <= available) {
        selectedByOrder.set(entry.spec.order, entry.full)
        used += sep + entry.cpLen
        continue
      }
      allFull = false
      const fitted = fitSectionItems(entry.spec, available)
      if (fitted.length > 0) {
        selectedByOrder.set(entry.spec.order, fitted)
        used += sep + codePointLength(fitted)
      } else if (allowTruncateFallback && selectedByOrder.size === 0) {
        const truncated = truncateCodePoints(entry.full, available)
        if (truncated.length > 0) {
          selectedByOrder.set(entry.spec.order, truncated)
          used += sep + codePointLength(truncated)
        }
      }
    }
    return allFull
  }

  if (allocateGroup(tier1Core, true) && allocateGroup(tier1Constraints, tier1Core.length === 0)) {
    allocateGroup(tier2, false)
  }

  const outLines: string[] = []
  if (includeHeader) outLines.push(ANCHOR_HEADER)
  for (const entry of renderedEntries) {
    const chosen = selectedByOrder.get(entry.spec.order)
    if (chosen !== undefined) outLines.push(chosen)
  }

  if (outLines.length === 0 || (includeHeader && outLines.length === 1)) {
    const top = tier1Core[0] ?? tier1Constraints[0] ?? tier2[0]
    return top === undefined ? '' : truncateCodePoints(top.full, limit)
  }

  const joined = outLines.join('\n')
  return codePointLength(joined) <= limit ? joined : truncateCodePoints(joined, limit)
}
