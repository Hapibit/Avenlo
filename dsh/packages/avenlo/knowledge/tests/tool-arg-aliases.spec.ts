/**
 * Regression tests for strict camelCase/snake_case alias normalization and
 * zero-silent-drop unknown-key rejection on `@deepseek-ai/dsh-avenlo-knowledge` tools.
 */

import { ToolArgsError } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import {
  normalizeKnowledgeOutlineArgs,
  normalizeKnowledgeReadArgs,
  normalizeKnowledgeSearchArgs,
  normalizeKnowledgeStatusArgs,
  normalizeKnowledgeSyncArgs,
} from '../src/tools-arg-aliases.ts'

describe('knowledge tool strict alias normalization & unknown-key guards', () => {
  it('normalizes camelCase search-output aliases cleanly and preserves CAS pins', () => {
    expect(normalizeKnowledgeReadArgs({
      path: 'notes/guide.md',
      libraryId: 'lib-1',
      documentId: 'doc-1',
      chunkId: 'chunk-1',
      expectedSha256: '  ABCDEF  ',
      expectedRevisionId: 'rev-2',
      nextOffsetChars: 1200,
      section: 'Sheet1',
      startLine: 10,
      endLine: 40,
      verifyClaim: 'claim',
    } as never)).toEqual({
      path: 'notes/guide.md',
      library_id: 'lib-1',
      document_id: 'doc-1',
      chunk_id: 'chunk-1',
      expected_sha256: 'abcdef',
      expected_revision_id: 'rev-2',
      content_offset: 1200,
      sheet: 'Sheet1',
      start_line: 10,
      end_line: 40,
      verify_claim: 'claim',
    })

    expect(normalizeKnowledgeSearchArgs({ query: 'rag', topK: 6, pathPrefix: 'notes/', libraryId: 'lib-1' } as never))
      .toEqual({ query: 'rag', top_k: 6, path_prefix: 'notes/', library_id: 'lib-1' })

    expect(normalizeKnowledgeOutlineArgs({ path: 'notes/guide.md', libraryId: 'lib-1' } as never))
      .toEqual({ path: 'notes/guide.md', library_id: 'lib-1' })
  })

  it('rejects unknown keys and conflicting dual keys loudly across read, search, and outline', () => {
    expect(() => normalizeKnowledgeReadArgs({ path: 'a.md', unknown_filter: true } as never))
      .toThrow('不支持的参数字段 unknown_filter')
    expect(() => normalizeKnowledgeSearchArgs({ query: 'rag', max_results: 5 } as never))
      .toThrow('不支持的参数字段 max_results')
    expect(() => normalizeKnowledgeOutlineArgs({ path: 'a.md', depth: 2 } as never))
      .toThrow('不支持的参数字段 depth')
    expect(() => normalizeKnowledgeSearchArgs({ query: 'rag', top_k: 5, topK: 6 } as never))
      .toThrow(ToolArgsError)
    expect(() => { normalizeKnowledgeStatusArgs({ library_id: 'lib-1' }) })
      .toThrow(ToolArgsError)
    expect(() => normalizeKnowledgeSyncArgs({ path: 'notes/a.md' } as never, false))
      .toThrow(ToolArgsError)
    expect(() => normalizeKnowledgeSyncArgs({ paths: ['notes/a.md'] }, true))
      .toThrow(ToolArgsError)
    expect(normalizeKnowledgeSyncArgs({ paths: ['notes/a.md'] }, false)).toEqual({ paths: ['notes/a.md'] })
  })
})
