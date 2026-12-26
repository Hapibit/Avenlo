/**
 * Model-facing tool result budgeting, evidence pagination, citation grounding, and output schemas.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/tools-output
 */

import {
  type CitationSpanCheckResult,
  type KnowledgePreviewCitation,
  verifyCitationSpans,
} from './raglite/citations.ts'
import type {
  KnowledgePdfCitation,
  KnowledgeReadResult,
  KnowledgeSearchHit,
  KnowledgeSearchResponse,
  RagflowKnowledgeReadResult,
} from './types.ts'

const MAX_TOOL_BYTES = 32 * 1024
const MAX_EVIDENCE_CHARS = 4000
const MAX_VERIFY_CLAIM_CHARS = 1000

const TRIMMABLE_RESULT_ARRAY_KEYS = [
  'hits', 'supportingHits', 'documents', 'entries', 'files',
  'ocrRequiredFiles', 'errorFiles', 'added', 'updated', 'removed', 'ocrRequired', 'errors',
] as const

export interface ModelSearchResult extends KnowledgeSearchResponse {
  readonly hits: readonly (KnowledgeSearchHit & {
    readonly verifiedSource?: (KnowledgeReadResult & { readonly stale: false } | RagflowKnowledgeReadResult)
      & { readonly nextOffsetChars?: number }
  })[]
  readonly sourceVerificationFailed?: true
  readonly queryTokenGrounding?: CitationSpanCheckResult
  readonly avenloKnowledgePreviewCitations?: readonly KnowledgePreviewCitation[]
}

export function modelResult(value: object, contentBaseOffset = 0): { result: string } {
  const result = JSON.stringify(value)
  if (Buffer.byteLength(result, 'utf8') <= MAX_TOOL_BYTES) {
    return { result }
  }
  const record = { ...(value as Record<string, unknown>) }
  let changed = false
  for (let pass = 0; pass < 8; pass += 1) {
    let largestKey: string | undefined
    let largestLen = 0
    for (const key of TRIMMABLE_RESULT_ARRAY_KEYS) {
      const candidate = record[key]
      if (Array.isArray(candidate) && candidate.length > largestLen) {
        largestLen = candidate.length
        largestKey = key
      }
    }
    if (largestKey === undefined || largestLen <= 1) break
    const arr = record[largestKey] as unknown[]
    const nextLen = Math.max(1, Math.floor(arr.length / 2))
    record[largestKey] = arr.slice(0, nextLen)
    changed = true
    const candidateJson = JSON.stringify({
      ...record,
      truncated: true,
      diagnostic: '结果较长，已按工具预算保留靠前条目；可缩小 path_prefix、library_id 或分页参数查看其余部分。',
    })
    if (Buffer.byteLength(candidateJson, 'utf8') <= MAX_TOOL_BYTES) {
      return { result: candidateJson }
    }
  }
  if (typeof record['content'] === 'string' && record['content'].length > 512) {
    const rawContent = record['content']
    const baseOffset = Number.isSafeInteger(contentBaseOffset) && contentBaseOffset >= 0 ? contentBaseOffset : 0
    for (let limit = Math.min(rawContent.length - 256, 2000); limit >= 256; limit = Math.floor(limit / 2)) {
      let end = limit
      if (end < rawContent.length && /[\uDC00-\uDFFF]/u.test(rawContent.charAt(end))) end -= 1
      const candidateJson = JSON.stringify({
        ...record,
        content: rawContent.slice(0, end),
        nextOffsetChars: baseOffset + end,
        truncated: true,
        diagnostic: '正文超出单次工具预算，已截断并返回 nextOffsetChars 供续读。',
      })
      if (Buffer.byteLength(candidateJson, 'utf8') <= MAX_TOOL_BYTES) {
        return { result: candidateJson }
      }
    }
  }
  if (changed) {
    for (const key of TRIMMABLE_RESULT_ARRAY_KEYS) {
      if (Array.isArray(record[key])) record[key] = []
    }
    const emptyTrimmed = JSON.stringify({
      ...record,
      truncated: true,
      diagnostic: '结果超过工具预算，已清空明细列表，请缩小查询范围。',
    })
    if (Buffer.byteLength(emptyTrimmed, 'utf8') <= MAX_TOOL_BYTES) {
      return { result: emptyTrimmed }
    }
  }
  return {
    result: JSON.stringify({ truncated: true, diagnostic: '结果超过工具预算，请缩小查询范围。' }),
  }
}

export function computeQueryTokenGrounding(
  query: string,
  hits: ModelSearchResult['hits'],
  supportingHits?: readonly (KnowledgeSearchHit & {
    readonly verifiedSource?: { readonly content: string }
  })[],
): CitationSpanCheckResult | undefined {
  const evidenceTexts: string[] = []
  for (const hit of hits) {
    if (hit.verifiedSource !== undefined && hit.verifiedSource.content.length > 0) {
      evidenceTexts.push(hit.verifiedSource.content)
    }
    if (hit.snippet.length > 0) evidenceTexts.push(hit.snippet)
  }
  for (const support of supportingHits ?? []) {
    if (support.verifiedSource !== undefined && support.verifiedSource.content.length > 0) {
      evidenceTexts.push(support.verifiedSource.content)
    }
    if (support.snippet.length > 0) evidenceTexts.push(support.snippet)
  }
  if (evidenceTexts.length === 0) return undefined
  const check = verifyCitationSpans(query, evidenceTexts)
  return check.matchedTokens.length + check.unsupportedTokens.length > 0 ? check : undefined
}

export function resolveOptionalClaimCheck(
  rawClaim: string | undefined,
  evidenceText: string,
): CitationSpanCheckResult | undefined {
  if (rawClaim === undefined) return undefined
  const claim = rawClaim.trim()
  if (claim.length === 0) return undefined
  if (claim.length > MAX_VERIFY_CLAIM_CHARS) {
    throw new Error(`knowledge: verify_claim 不能超过 ${String(MAX_VERIFY_CLAIM_CHARS)} 个字符。`)
  }
  if (evidenceText.trim().length === 0) return undefined
  return verifyCitationSpans(claim, [evidenceText])
}

export function modelSearchResult(value: ModelSearchResult) {
  const { avenloKnowledgeCitations, avenloKnowledgePreviewCitations, supportingHits, ...payload } = value
  const hits = [...payload.hits]
  const nearby = [...supportingHits ?? []]
  while (hits.length > 0 || nearby.length > 0) {
    const truncated = hits.length < payload.hits.length || nearby.length < (supportingHits?.length ?? 0)
    const result = JSON.stringify({
      ...payload, hits, ...(nearby.length ? { supportingHits: nearby } : {}), ...(truncated ? { truncated: true } : {}),
    })
    if (Buffer.byteLength(result, 'utf8') <= MAX_TOOL_BYTES) {
      const kept = [...hits, ...nearby]
      const citations = avenloKnowledgeCitations?.filter(c => kept.some(hit =>
        (c.libraryId === undefined || hit.libraryId === c.libraryId)
        && hit.path === c.path
        && hit.sha256 === c.sha256
        && hit.revisionId === c.revisionId
        && hit.page === c.page))
      const previewCitations = avenloKnowledgePreviewCitations?.filter(pc => kept.some(hit =>
        (pc.libraryId === undefined || hit.libraryId === pc.libraryId)
        && hit.path === pc.path
        && hit.sha256 === pc.sha256
        && hit.format !== 'pdf'
        && (hit.revisionId === undefined || pc.revisionId === undefined || hit.revisionId === pc.revisionId)
        && (hit.page === undefined || pc.page === hit.page)
        && (hit.startLine === undefined || pc.startLine === hit.startLine)))
      return {
        result,
        ...(citations?.length ? { avenloKnowledgeCitations: citations } : {}),
        ...(previewCitations?.length ? { avenloKnowledgePreviewCitations: previewCitations } : {}),
      }
    }
    if (hits.length > 2 || !nearby.length) hits.pop()
    else nearby.pop()
  }
  return modelResult({ ...payload, hits, ...(payload.hits.length ? { truncated: true } : {}) })
}

export function evidencePage(content: string, offset: number): { content: string; nextOffsetChars?: number } {
  if (offset > content.length || (offset > 0 && /[\uDC00-\uDFFF]/u.test(content.charAt(offset)))) {
    throw new Error('knowledge: 内容偏移无效，请使用前一次续读返回的 nextOffsetChars。')
  }
  let end = Math.min(content.length, offset + MAX_EVIDENCE_CHARS)
  if (end < content.length && /[\uDC00-\uDFFF]/u.test(content.charAt(end))) end -= 1
  return { content: content.slice(offset, end), ...(end < content.length ? { nextOffsetChars: end } : {}) }
}

export const jsonTextOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      result: { type: 'string', required: true },
    },
  },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

export const citedOutput = {
  ...jsonTextOutput,
  schema: { ...jsonTextOutput.schema, properties: { ...jsonTextOutput.schema.properties,
    avenloKnowledgeCitations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      workspaceId: { type: 'string', required: true }, libraryId: { type: 'string' }, libraryName: { type: 'string' },
      path: { type: 'string', required: true },
      sha256: { type: 'string', required: true }, revisionId: { type: 'string', required: true },
      page: { type: 'integer', required: true }, format: { type: 'string', required: true },
    } } },
    avenloKnowledgePreviewCitations: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      workspaceId: { type: 'string', required: true }, libraryId: { type: 'string' }, libraryName: { type: 'string' },
      path: { type: 'string', required: true },
      sha256: { type: 'string', required: true }, revisionId: { type: 'string' },
      format: { type: 'string', required: true },
      page: { type: 'integer' }, startLine: { type: 'integer' }, endLine: { type: 'integer' },
      quote: { type: 'string', required: true },
    } } },
  } },
  presentationMeta: (
    _args: object,
    value: {
      avenloKnowledgeCitations?: readonly (Omit<KnowledgePdfCitation, 'format'> & { format: string })[]
      avenloKnowledgePreviewCitations?: readonly KnowledgePreviewCitation[]
    },
  ) => ({
    avenloKnowledgeCitations: (value.avenloKnowledgeCitations ?? []).map(citation => ({ ...citation })),
    ...(value.avenloKnowledgePreviewCitations?.length
      ? { avenloKnowledgePreviewCitations: value.avenloKnowledgePreviewCitations.map(citation => ({ ...citation })) }
      : {}),
  }),
} as const
