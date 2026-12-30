/** 每轮 `agent/pre-step` 动态记忆注入块的统一 token 估算与优先级预算裁剪。 */
import { escapeXmlAngles, safeXmlJson, stripUnsafeControlChars } from './internal-helpers.ts'

/** 每轮动态记忆注入块（`<memory_update>` + `<recalled_memory>` + `<study_review_due>` + v3 块）默认 token 上限。 */
export const DEFAULT_TURN_DYNAMIC_TOKEN_BUDGET = 2_400

/** `<memory_update>` 动态增量块的规范说明头行（唯一允许保留字面 `<core_memory>` 提及的固定前缀）。 */
export const CORE_UPDATE_HEADER =
  '以下本会话中途新增或更正的核心记忆已生效（为保护前缀缓存未改写前文 <core_memory>）：'

/** 供预算裁剪与精准送达记账使用的单条 `<memory_update>` 结构化条目。 */
export interface CoreUpdateBudgetEntry<TId extends string = string> {
  readonly id: TId
  readonly line: string
}

let configuredTurnDynamicBudget: number | undefined

function normalizePositiveInt(value: number): number | undefined {
  if (!Number.isSafeInteger(value) || value <= 0) return undefined
  return value
}

/**
 * 估算文本近似 token 数（CJK 字符按 1.5 权重、其余非空白字符按 0.25 权重上取整）。
 * @param text - 待估算文本。
 * @returns 非空文本返回正整数 token 估算值，空字符串返回 0。
 */
export function estimateMemoryTokenCount(text: string): number {
  if (text.length === 0) return 0
  let cjkChars = 0
  let otherChars = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)) {
      cjkChars += 1
    } else {
      otherChars += 1
    }
  }
  return Math.max(1, Math.ceil(cjkChars * 1.5 + otherChars / 3.5))
}

/**
 * 配置单轮 `agent/pre-step` 动态记忆注入块（`<memory_update>` / `<recalled_memory>` / `<study_review_due>` / v3 块）的 token 硬上限。
 * @param maxTokens - 正整数 token 上限；传入 `undefined` 恢复默认值。
 */
export function configureTurnDynamicTokenBudget(maxTokens: number | undefined): void {
  if (maxTokens === undefined) {
    configuredTurnDynamicBudget = undefined
    return
  }
  const safe = normalizePositiveInt(maxTokens)
  if (safe === undefined) throw new RangeError('memory: turn dynamic token budget must be a positive integer')
  configuredTurnDynamicBudget = safe
}

function parseTaggedJsonItems(block: string, tagName: string): {
  readonly openTag: string
  readonly closeTag: string
  readonly inner: string
  readonly items: readonly unknown[]
} | undefined {
  const pattern = new RegExp(`^\\s*(<${tagName}>)([\\s\\S]*?)(<\\/${tagName}>)\\s*$`, 'u')
  const match = pattern.exec(block)
  if (match === null) return undefined
  const openTag = match[1] ?? `<${tagName}>`
  const inner = (match[2] ?? '').trim()
  const closeTag = match[3] ?? `</${tagName}>`
  if (!inner.startsWith('[')) return undefined
  try {
    const parsed: unknown = JSON.parse(inner)
    return Array.isArray(parsed) ? { openTag, closeTag, inner, items: parsed } : undefined
  } catch {
    return undefined
  }
}

function trimTaggedJsonArrayToTokens(
  parsed: { readonly openTag: string; readonly closeTag: string; readonly items: readonly unknown[] },
  tokenBudget: number,
): { readonly block: string; readonly keptCount: number } {
  const keptItems: unknown[] = []
  for (const item of parsed.items) {
    const candidate = `${parsed.openTag}\n${safeXmlJson([...keptItems, item])}\n${parsed.closeTag}`
    if (estimateMemoryTokenCount(candidate) > tokenBudget) break
    keptItems.push(item)
  }
  if (keptItems.length === 0) return { block: '', keptCount: 0 }
  return {
    block: `${parsed.openTag}\n${safeXmlJson(keptItems)}\n${parsed.closeTag}`,
    keptCount: keptItems.length,
  }
}

function countBulletRecalledLines(block: string): number {
  return block.split('\n').filter(line => line.trim().startsWith('- ')).length
}

function countRecalledItemsInBlock(block: string): number {
  if (block.length === 0) return 0
  const jsonParsed = parseTaggedJsonItems(block, 'recalled_memory')
  if (jsonParsed !== undefined) return jsonParsed.items.length
  return countBulletRecalledLines(block)
}

function trimRecalledMemoryBlockToTokens(
  block: string,
  tokenBudget: number,
): { readonly block: string; readonly keptCount: number } {
  if (block.length === 0 || tokenBudget <= 0) return { block: '', keptCount: 0 }
  if (estimateMemoryTokenCount(block) <= tokenBudget) {
    return { block, keptCount: countRecalledItemsInBlock(block) }
  }
  const jsonBlock = parseTaggedJsonItems(block, 'recalled_memory')
  if (jsonBlock !== undefined) {
    return trimTaggedJsonArrayToTokens(jsonBlock, tokenBudget)
  }
  const lines = block.split('\n')
  if (lines.length <= 2) {
    return estimateMemoryTokenCount(block) <= tokenBudget
      ? { block, keptCount: countBulletRecalledLines(block) }
      : { block: '', keptCount: 0 }
  }
  const openTag = lines[0] ?? '<recalled_memory>'
  const closeIdx = lines.findLastIndex(line => line.trim() === '</recalled_memory>')
  const closeTag = closeIdx >= 0 ? lines[closeIdx] ?? '</recalled_memory>' : '</recalled_memory>'
  const bodyLines = lines.slice(1, closeIdx >= 1 ? closeIdx : lines.length)
  const kept: string[] = []
  for (const line of bodyLines) {
    const candidate = [openTag, ...kept, line, closeTag].join('\n')
    if (estimateMemoryTokenCount(candidate) > tokenBudget) break
    kept.push(line)
  }
  const bulletCount = kept.filter(line => line.trim().startsWith('- ')).length
  if (kept.length === 0 || bulletCount === 0) return { block: '', keptCount: 0 }
  return { block: [openTag, ...kept, closeTag].join('\n'), keptCount: bulletCount }
}

function trimStudyDueBlockToTokens(block: string, tokenBudget: number): string {
  if (block.length === 0 || tokenBudget <= 0) return ''
  if (estimateMemoryTokenCount(block) <= tokenBudget) return block
  const jsonBlock = parseTaggedJsonItems(block, 'study_review_due')
  if (jsonBlock !== undefined) {
    return trimTaggedJsonArrayToTokens(jsonBlock, tokenBudget).block
  }
  const lines = block.split('\n')
  if (lines.length <= 2) return ''
  const openTag = lines[0] ?? '<study_review_due>'
  const closeIdx = lines.findLastIndex(line => line.trim() === '</study_review_due>')
  const closeTag = closeIdx >= 0 ? lines[closeIdx] ?? '</study_review_due>' : '</study_review_due>'
  const bodyLines = lines.slice(1, closeIdx >= 1 ? closeIdx : lines.length)
  const kept: string[] = []
  for (const line of bodyLines) {
    const candidate = [openTag, ...kept, line, closeTag].join('\n')
    if (estimateMemoryTokenCount(candidate) > tokenBudget) break
    kept.push(line)
  }
  return kept.length === 0 ? '' : [openTag, ...kept, closeTag].join('\n')
}

function splitTopLevelXmlSections(block: string): string[] {
  const sections: string[] = []
  let currentTag: string | undefined
  let currentLines: string[] = []
  for (const line of block.split('\n')) {
    if (currentTag === undefined) {
      const single = /^\s*<([a-z_][a-z0-9_]*)>.*<\/\1>\s*$/iu.exec(line)
      if (single !== null) {
        sections.push(line)
        continue
      }
      const open = /^\s*<([a-z_][a-z0-9_]*)>\s*$/iu.exec(line)
      if (open !== null && open[1] !== undefined) {
        currentTag = open[1]
        currentLines = [line]
        continue
      }
      if (line.trim().length > 0) sections.push(line)
      continue
    }
    currentLines.push(line)
    const closePattern = new RegExp(`^\\s*<\\/${currentTag}>\\s*$`, 'iu')
    if (closePattern.test(line)) {
      sections.push(currentLines.join('\n'))
      currentTag = undefined
      currentLines = []
    }
  }
  if (currentLines.length > 0) sections.push(currentLines.join('\n'))
  return sections
}

function trimXmlSectionItemsToTokens(
  section: string,
  keptPrefix: readonly string[],
  tokenBudget: number,
): string | undefined {
  const lines = section.split('\n')
  if (lines.length < 4) return undefined
  const openTag = lines[0]
  const closeTag = lines.at(-1)
  if (openTag === undefined || closeTag === undefined) return undefined
  const openMatch = /^\s*<([a-z_][a-z0-9_]*)>\s*$/iu.exec(openTag)
  if (openMatch === null || openMatch[1] === undefined) return undefined
  if (!new RegExp(`^\\s*<\\/${openMatch[1]}>\\s*$`, 'iu').test(closeTag)) return undefined
  const bodyLines = lines.slice(1, -1)
  if (bodyLines.length < 2) return undefined
  const firstBody = bodyLines[0] ?? ''
  const hasHeader = !/^\s*(?:\d+\.|-)\s/u.test(firstBody)
  const prefixLines = hasHeader ? [openTag, firstBody] : [openTag]
  const itemLines = hasHeader ? bodyLines.slice(1) : bodyLines
  if (itemLines.length === 0) return undefined
  const keptItems: string[] = []
  for (const item of itemLines) {
    const candidateSection = [...prefixLines, ...keptItems, item, closeTag].join('\n')
    const candidateTotal = [...keptPrefix, candidateSection].join('\n')
    if (estimateMemoryTokenCount(candidateTotal) > tokenBudget) break
    keptItems.push(item)
  }
  if (keptItems.length === 0) return undefined
  return [...prefixLines, ...keptItems, closeTag].join('\n')
}

const SAFETY_V3_SECTION_RE = /^\s*<(?:memory_conflict_clarify|memory_forgotten_tombstone)\b/iu

function trimV3SectionsToTokens(
  sections: readonly string[],
  tokenBudget: number,
  keptPrefix: readonly string[] = [],
): string[] {
  if (sections.length === 0 || tokenBudget <= 0) return []
  const kept: string[] = []
  for (const section of sections) {
    const candidate = [...keptPrefix, ...kept, section].join('\n')
    if (estimateMemoryTokenCount(candidate) <= tokenBudget) {
      kept.push(section)
      continue
    }
    const partial = trimXmlSectionItemsToTokens(section, [...keptPrefix, ...kept], tokenBudget)
    if (partial !== undefined) {
      kept.push(partial)
      break
    }
  }
  return kept
}

function partitionV3Sections(block: string): {
  readonly safety: readonly string[]
  readonly other: readonly string[]
} {
  if (block.length === 0) return { safety: [], other: [] }
  const safety: string[] = []
  const other: string[] = []
  for (const section of splitTopLevelXmlSections(block)) {
    if (SAFETY_V3_SECTION_RE.test(section)) safety.push(section)
    else other.push(section)
  }
  return { safety, other }
}

function sanitizeCoreUpdateLine(line: string): string {
  return escapeXmlAngles(line).replaceAll(/[\r\n]+/gu, ' ').trim()
}

function formatCoreUpdateEntriesBlock(lines: readonly string[]): string {
  if (lines.length === 0) return ''
  return `<memory_update>\n${CORE_UPDATE_HEADER}\n${lines.join('\n')}\n</memory_update>`
}

function extractMemoryUpdateBody(block: string): {
  readonly hasWrapper: boolean
  readonly body: string
} {
  const openMatch = /^\s*<memory_update>(?:\r?\n)?/u.exec(block)
  if (openMatch === null) {
    return { hasWrapper: false, body: block }
  }
  const withoutOpen = block.slice(openMatch[0].length)
  const closeMatch = /(?:\r?\n)?<\/memory_update>\s*$/u.exec(withoutOpen)
  const body = closeMatch === null
    ? withoutOpen
    : withoutOpen.slice(0, withoutOpen.length - closeMatch[0].length)
  const hasCanonicalWrapper = block.startsWith('<memory_update>\n') && block.endsWith('\n</memory_update>')
  return { hasWrapper: hasCanonicalWrapper, body }
}

function sanitizeMemoryUpdateBlock(block: string): string {
  if (block.length === 0) return ''
  const jsonBlock = parseTaggedJsonItems(block, 'memory_update')
  if (jsonBlock !== undefined) {
    if (stripUnsafeControlChars(jsonBlock.inner) === jsonBlock.inner && !/[<>&]/u.test(jsonBlock.inner)) {
      return block
    }
    return `${jsonBlock.openTag}\n${safeXmlJson(jsonBlock.items)}\n${jsonBlock.closeTag}`
  }
  const { hasWrapper, body } = extractMemoryUpdateBody(block)
  const safeBody = body.startsWith(CORE_UPDATE_HEADER)
    ? `${CORE_UPDATE_HEADER}${escapeXmlAngles(body.slice(CORE_UPDATE_HEADER.length))}`
    : escapeXmlAngles(body)
  if (hasWrapper && safeBody === body) return block
  if (safeBody.trim().length === 0) return ''
  return `<memory_update>\n${safeBody}\n</memory_update>`
}

function trimCoreUpdateEntriesToTokens<TId extends string>(
  entries: readonly CoreUpdateBudgetEntry<TId>[],
  tokenBudget: number,
): { readonly block: string; readonly keptIds: readonly TId[] } {
  if (entries.length === 0 || tokenBudget <= 0) return { block: '', keptIds: [] }
  const keptLines: string[] = []
  const keptIds: TId[] = []
  for (const entry of entries) {
    const candidate = formatCoreUpdateEntriesBlock([...keptLines, entry.line])
    if (estimateMemoryTokenCount(candidate) > tokenBudget) break
    keptLines.push(entry.line)
    keptIds.push(entry.id)
  }
  return {
    block: formatCoreUpdateEntriesBlock(keptLines),
    keptIds,
  }
}

function trimMemoryUpdateBlockToTokens(block: string, tokenBudget: number): string {
  if (block.length === 0 || tokenBudget <= 0) return ''
  if (estimateMemoryTokenCount(block) <= tokenBudget) return block
  const jsonBlock = parseTaggedJsonItems(block, 'memory_update')
  if (jsonBlock !== undefined) {
    return trimTaggedJsonArrayToTokens(jsonBlock, tokenBudget).block
  }
  const { body } = extractMemoryUpdateBody(block)
  if (body.length === 0) return ''
  if (body.startsWith(CORE_UPDATE_HEADER)) {
    const tail = body.slice(CORE_UPDATE_HEADER.length)
    if (tail.startsWith('\n') || tail.includes('\n')) {
      const items = tail.split('\n').map(sanitizeCoreUpdateLine).filter(Boolean)
      const keptItems: string[] = []
      for (const item of items) {
        const candidate = formatCoreUpdateEntriesBlock([...keptItems, item])
        if (estimateMemoryTokenCount(candidate) > tokenBudget) break
        keptItems.push(item)
      }
      return formatCoreUpdateEntriesBlock(keptItems)
    }
    const legacyItems = tail.split('；').map(sanitizeCoreUpdateLine).filter(Boolean)
    const keptLegacy: string[] = []
    for (const item of legacyItems) {
      const candidate = `<memory_update>\n${CORE_UPDATE_HEADER}${[...keptLegacy, item].join('；')}\n</memory_update>`
      if (estimateMemoryTokenCount(candidate) > tokenBudget) break
      keptLegacy.push(item)
    }
    if (keptLegacy.length === 0) return ''
    return `<memory_update>\n${CORE_UPDATE_HEADER}${keptLegacy.join('；')}\n</memory_update>`
  }
  const lines = body.split('\n').map(sanitizeCoreUpdateLine).filter(Boolean)
  const keptLines: string[] = []
  for (const line of lines) {
    const candidate = `<memory_update>\n${[...keptLines, line].join('\n')}\n</memory_update>`
    if (estimateMemoryTokenCount(candidate) > tokenBudget) break
    keptLines.push(line)
  }
  if (keptLines.length === 0) return ''
  return `<memory_update>\n${keptLines.join('\n')}\n</memory_update>`
}

function countInvalidationItemsInBlock(block: string): number {
  if (block.length === 0) return 0
  const lines = block.split('\n')
  if (lines.length <= 2) return 0
  const closeIdx = lines.findLastIndex(line => line.trim() === '</memory_invalidation>')
  const body = lines.slice(1, closeIdx >= 1 ? closeIdx : lines.length).join('\n')
  const colonIdx = body.indexOf('：')
  if (colonIdx !== -1) {
    return body.slice(colonIdx + 1).split('；').map(item => item.trim()).filter(Boolean).length
  }
  return body.split('\n').filter(Boolean).length
}

function trimInvalidationBlockToTokens(
  block: string,
  tokenBudget: number,
): { readonly block: string; readonly keptCount: number } {
  if (block.length === 0 || tokenBudget <= 0) return { block: '', keptCount: 0 }
  if (estimateMemoryTokenCount(block) <= tokenBudget) {
    return { block, keptCount: countInvalidationItemsInBlock(block) }
  }
  const lines = block.split('\n')
  if (lines.length <= 2) return { block: '', keptCount: 0 }
  const openTag = lines[0] ?? '<memory_invalidation>'
  const closeIdx = lines.findLastIndex(line => line.trim() === '</memory_invalidation>')
  const closeTag = closeIdx >= 0 ? lines[closeIdx] ?? '</memory_invalidation>' : '</memory_invalidation>'
  const body = lines.slice(1, closeIdx >= 1 ? closeIdx : lines.length).join('\n')
  const colonIdx = body.indexOf('：')
  if (colonIdx !== -1) {
    const prefix = body.slice(0, colonIdx + 1)
    const items = body.slice(colonIdx + 1).split('；').map(item => item.trim()).filter(Boolean)
    const kept: string[] = []
    for (const item of items) {
      const candidate = `${openTag}\n${prefix}${[...kept, item].join('；')}\n${closeTag}`
      if (estimateMemoryTokenCount(candidate) > tokenBudget) break
      kept.push(item)
    }
    return kept.length === 0
      ? { block: '', keptCount: 0 }
      : { block: `${openTag}\n${prefix}${kept.join('；')}\n${closeTag}`, keptCount: kept.length }
  }
  const keptLines: string[] = []
  for (const line of body.split('\n').filter(Boolean)) {
    const candidate = [openTag, ...keptLines, line, closeTag].join('\n')
    if (estimateMemoryTokenCount(candidate) > tokenBudget) break
    keptLines.push(line)
  }
  return keptLines.length === 0
    ? { block: '', keptCount: 0 }
    : { block: [openTag, ...keptLines, closeTag].join('\n'), keptCount: keptLines.length }
}

function countPitfallItemsInBlock(block: string): number {
  if (block.length === 0) return 0
  return block.split('\n').filter(line => line.trim().startsWith('- ')).length
}

function trimPitfallGuidanceBlockToTokens(
  block: string,
  tokenBudget: number,
): { readonly block: string; readonly keptCount: number } {
  if (block.length === 0 || tokenBudget <= 0) return { block: '', keptCount: 0 }
  if (estimateMemoryTokenCount(block) <= tokenBudget) {
    return { block, keptCount: countPitfallItemsInBlock(block) }
  }
  const lines = block.split('\n')
  if (lines.length <= 2) return { block: '', keptCount: 0 }
  const openTag = lines[0] ?? '<pitfall_guidance>'
  const closeIdx = lines.findLastIndex(line => line.trim() === '</pitfall_guidance>')
  const closeTag = closeIdx >= 0 ? lines[closeIdx] ?? '</pitfall_guidance>' : '</pitfall_guidance>'
  const bodyLines = lines.slice(1, closeIdx >= 1 ? closeIdx : lines.length)
  const headerLines: string[] = []
  const bulletLines: string[] = []
  for (const line of bodyLines) {
    if (bulletLines.length === 0 && !line.trim().startsWith('- ')) headerLines.push(line)
    else if (line.trim().startsWith('- ')) bulletLines.push(line)
  }
  const kept: string[] = []
  for (const line of bulletLines) {
    const candidate = [openTag, ...headerLines, ...kept, line, closeTag].join('\n')
    if (estimateMemoryTokenCount(candidate) > tokenBudget) break
    kept.push(line)
  }
  if (kept.length === 0) return { block: '', keptCount: 0 }
  return { block: [openTag, ...headerLines, ...kept, closeTag].join('\n'), keptCount: kept.length }
}

/**
 * 仅对 `agent/pre-step` 的动态记忆注入块执行每轮 token 预算裁剪；严禁修改 `<core_memory>` 冻结前缀。
 * 按 `invalidationBlock -> coreUpdateBlock -> safetyV3 -> pitfallGuidanceBlock -> recalledBlock -> studyDueBlock -> otherV3`
 * 优先级共享单轮动态预算硬上限，返回实际保留的增量核心 ID、避坑 ID 与召回 ID 切片，确保送达/用量记账只统计保留条目。
 * @param options - 动态 `<memory_invalidation>`、`<memory_update>`、`<pitfall_guidance>`、`<recalled_memory>`、`<study_review_due>`、v3 上下文块与硬顶参数。
 * @returns 裁剪后的动态注入文本、`trimmed` 标记、估算 token 数及实际保留的各通道 ID 列表。
 */
export function budgetDynamicPreStepBlocks<TId extends string = string>(options: {
  readonly invalidationBlock?: string
  readonly invalidationIds?: readonly TId[]
  readonly coreUpdateBlock: string
  readonly coreUpdateEntries?: readonly CoreUpdateBudgetEntry<TId>[]
  readonly pitfallGuidanceBlock?: string
  readonly pitfallGuidanceIds?: readonly TId[]
  readonly recalledBlock: string
  readonly studyDueBlock?: string
  readonly v3Block?: string
  readonly maxTurnTokens?: number
  readonly recalledIds?: readonly TId[]
}): {
  readonly invalidationBlock: string
  readonly coreUpdateBlock: string
  readonly pitfallGuidanceBlock: string
  readonly recalledBlock: string
  readonly studyDueBlock: string
  readonly v3Block: string
  readonly trimmed: boolean
  readonly totalTokens: number
  readonly keptInvalidationIds: readonly TId[]
  readonly keptCoreUpdateIds: readonly TId[]
  readonly keptPitfallGuidanceIds: readonly TId[]
  readonly keptRecalledCount: number
  readonly keptRecalledIds: readonly TId[]
} {
  const budget = options.maxTurnTokens ?? configuredTurnDynamicBudget ?? DEFAULT_TURN_DYNAMIC_TOKEN_BUDGET
  const rawInvalidation = options.invalidationBlock ?? ''
  const rawPitfallGuidance = options.pitfallGuidanceBlock ?? ''
  const rawStudyDue = options.studyDueBlock ?? ''
  const rawV3 = options.v3Block ?? ''
  const structuredEntries = options.coreUpdateEntries !== undefined && options.coreUpdateEntries.length > 0
    ? options.coreUpdateEntries
      .map(entry => ({ id: entry.id, line: sanitizeCoreUpdateLine(entry.line) }))
      .filter(entry => entry.line.length > 0)
    : undefined
  const sanitizedCoreUpdate = structuredEntries !== undefined
    ? formatCoreUpdateEntriesBlock(structuredEntries.map(entry => entry.line))
    : sanitizeMemoryUpdateBlock(options.coreUpdateBlock)
  let nextInvalidation = rawInvalidation
  let nextCoreUpdate = sanitizedCoreUpdate
  let keptCoreUpdateIds: readonly TId[] = structuredEntries !== undefined
    ? structuredEntries.map(entry => entry.id)
    : []
  let nextPitfallGuidance = rawPitfallGuidance
  let nextRecalled = options.recalledBlock
  let nextStudyDue = rawStudyDue
  let nextV3 = rawV3
  const initialTokens =
    estimateMemoryTokenCount(nextInvalidation)
    + estimateMemoryTokenCount(nextCoreUpdate)
    + estimateMemoryTokenCount(nextPitfallGuidance)
    + estimateMemoryTokenCount(nextRecalled)
    + estimateMemoryTokenCount(nextStudyDue)
    + estimateMemoryTokenCount(nextV3)
  const resolveKeptCount = (block: string): number => {
    if (block.length === 0) return 0
    const rawCount = countRecalledItemsInBlock(block)
    return rawCount > 0 ? rawCount : (options.recalledIds?.length ?? 0)
  }
  const resolveKeptInvalidationCount = (block: string): number => {
    if (block.length === 0) return 0
    const rawCount = countInvalidationItemsInBlock(block)
    return rawCount > 0 ? rawCount : (options.invalidationIds?.length ?? 0)
  }
  const resolveKeptPitfallCount = (block: string): number => {
    if (block.length === 0) return 0
    const rawCount = countPitfallItemsInBlock(block)
    return rawCount > 0 ? rawCount : (options.pitfallGuidanceIds?.length ?? 0)
  }
  if (initialTokens <= budget) {
    const keptInvalidationCount = resolveKeptInvalidationCount(nextInvalidation)
    const keptInvalidationIds = options.invalidationIds === undefined || keptInvalidationCount === 0
      ? []
      : options.invalidationIds.slice(0, keptInvalidationCount)
    const keptRecalledCount = resolveKeptCount(nextRecalled)
    const keptRecalledIds = options.recalledIds === undefined || keptRecalledCount === 0
      ? []
      : options.recalledIds.slice(0, keptRecalledCount)
    const keptPitfallCount = resolveKeptPitfallCount(nextPitfallGuidance)
    const keptPitfallGuidanceIds = options.pitfallGuidanceIds === undefined || keptPitfallCount === 0
      ? []
      : options.pitfallGuidanceIds.slice(0, keptPitfallCount)
    return {
      invalidationBlock: nextInvalidation,
      coreUpdateBlock: nextCoreUpdate,
      pitfallGuidanceBlock: nextPitfallGuidance,
      recalledBlock: nextRecalled,
      studyDueBlock: nextStudyDue,
      v3Block: nextV3,
      trimmed: false,
      totalTokens: initialTokens,
      keptInvalidationIds,
      keptCoreUpdateIds,
      keptPitfallGuidanceIds,
      keptRecalledCount,
      keptRecalledIds,
    }
  }
  let remaining = budget
  let keptInvalidationCount = resolveKeptInvalidationCount(nextInvalidation)
  if (nextInvalidation.length > 0 && estimateMemoryTokenCount(nextInvalidation) > remaining) {
    const trimmedInvalidation = trimInvalidationBlockToTokens(nextInvalidation, remaining)
    nextInvalidation = trimmedInvalidation.block
    keptInvalidationCount = trimmedInvalidation.keptCount
  }
  remaining = Math.max(0, remaining - estimateMemoryTokenCount(nextInvalidation))

  if (nextCoreUpdate.length > 0 && estimateMemoryTokenCount(nextCoreUpdate) > remaining) {
    if (structuredEntries !== undefined) {
      const trimmedCore = trimCoreUpdateEntriesToTokens(structuredEntries, remaining)
      nextCoreUpdate = trimmedCore.block
      keptCoreUpdateIds = trimmedCore.keptIds
    } else {
      nextCoreUpdate = trimMemoryUpdateBlockToTokens(nextCoreUpdate, remaining)
    }
  }
  remaining = Math.max(0, remaining - estimateMemoryTokenCount(nextCoreUpdate))

  // 安全元认知门控（冲突澄清 / 遗忘墓碑）优先级高于 <pitfall_guidance> 与 <recalled_memory> 尾部，防止紧预算下先被裁掉。
  const v3Parts = partitionV3Sections(rawV3)
  const keptSafetyV3 = trimV3SectionsToTokens(v3Parts.safety, remaining)
  const safetyV3Tokens = keptSafetyV3.length > 0 ? estimateMemoryTokenCount(keptSafetyV3.join('\n')) : 0
  remaining = Math.max(0, remaining - safetyV3Tokens)

  let keptPitfallCount = 0
  if (nextPitfallGuidance.length > 0) {
    const trimmedPitfall = trimPitfallGuidanceBlockToTokens(nextPitfallGuidance, remaining)
    nextPitfallGuidance = trimmedPitfall.block
    keptPitfallCount = nextPitfallGuidance === rawPitfallGuidance
      ? resolveKeptPitfallCount(nextPitfallGuidance)
      : trimmedPitfall.keptCount
  }
  remaining = Math.max(0, remaining - estimateMemoryTokenCount(nextPitfallGuidance))

  let keptRecalledCount = 0
  if (nextRecalled.length > 0) {
    const trimmedRecalled = trimRecalledMemoryBlockToTokens(nextRecalled, remaining)
    nextRecalled = trimmedRecalled.block
    keptRecalledCount = nextRecalled === options.recalledBlock
      ? resolveKeptCount(nextRecalled)
      : trimmedRecalled.keptCount
  }
  remaining = Math.max(0, remaining - estimateMemoryTokenCount(nextRecalled))

  if (nextStudyDue.length > 0) {
    nextStudyDue = trimStudyDueBlockToTokens(nextStudyDue, remaining)
  }
  remaining = Math.max(0, remaining - estimateMemoryTokenCount(nextStudyDue))

  const keptOtherV3 = trimV3SectionsToTokens(v3Parts.other, safetyV3Tokens + remaining, keptSafetyV3)
  nextV3 = [...keptSafetyV3, ...keptOtherV3].join('\n')

  const keptInvalidationIds = options.invalidationIds === undefined || keptInvalidationCount === 0
    ? []
    : options.invalidationIds.slice(0, keptInvalidationCount)
  const keptPitfallGuidanceIds = options.pitfallGuidanceIds === undefined || keptPitfallCount === 0
    ? []
    : options.pitfallGuidanceIds.slice(0, keptPitfallCount)
  const keptRecalledIds = options.recalledIds === undefined || keptRecalledCount === 0
    ? []
    : options.recalledIds.slice(0, keptRecalledCount)
  const totalTokens =
    estimateMemoryTokenCount(nextInvalidation)
    + estimateMemoryTokenCount(nextCoreUpdate)
    + estimateMemoryTokenCount(nextPitfallGuidance)
    + estimateMemoryTokenCount(nextRecalled)
    + estimateMemoryTokenCount(nextStudyDue)
    + estimateMemoryTokenCount(nextV3)
  return {
    invalidationBlock: nextInvalidation,
    coreUpdateBlock: nextCoreUpdate,
    pitfallGuidanceBlock: nextPitfallGuidance,
    recalledBlock: nextRecalled,
    studyDueBlock: nextStudyDue,
    v3Block: nextV3,
    trimmed:
      nextInvalidation !== rawInvalidation
      || nextCoreUpdate !== sanitizedCoreUpdate
      || nextPitfallGuidance !== rawPitfallGuidance
      || nextRecalled !== options.recalledBlock
      || nextStudyDue !== rawStudyDue
      || nextV3 !== rawV3,
    totalTokens,
    keptInvalidationIds,
    keptCoreUpdateIds,
    keptPitfallGuidanceIds,
    keptRecalledCount,
    keptRecalledIds,
  }
}
