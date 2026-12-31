import { describe, expect, it } from 'vitest'
import {
  DEFAULT_STUDY_PEDAGOGY_MODE,
  hasBlockedWindowsDevicePrefix,
  isSafeRelativeStudyPath,
  isStudyPedagogyMode,
  isStudyReactionOutcome,
  sanitizeStudyEventId,
  sanitizeStudySourceRef,
  scrubStudyOutboundText,
  SHARED_AUX_STUDY_CALLS_WINDOW_PREFIX,
  SHARED_AUX_STUDY_DEFAULT_CALL_LIMIT,
  SHARED_AUX_STUDY_DEFAULT_TOKEN_GRANT,
  SHARED_AUX_STUDY_WINDOW_PREFIX,
  STUDY_FIELD_LIMITS,
  STUDY_PEDAGOGY_MODES,
  STUDY_REACTION_OUTCOMES,
} from '../src/index.ts'

describe('@deepseek-ai/dsh-avenlo-contracts study contracts', () => {
  it('exports stable study sub-budget constants and pedagogy defaults', () => {
    expect(SHARED_AUX_STUDY_WINDOW_PREFIX).toBe('bg:aux-study')
    expect(SHARED_AUX_STUDY_CALLS_WINDOW_PREFIX).toBe('bg:aux-study-calls')
    expect(SHARED_AUX_STUDY_DEFAULT_TOKEN_GRANT).toBe(25_000)
    expect(SHARED_AUX_STUDY_DEFAULT_CALL_LIMIT).toBe(20)
    expect(DEFAULT_STUDY_PEDAGOGY_MODE).toBe('gentle-scaffold')
    expect(STUDY_PEDAGOGY_MODES).toEqual(['off', 'gentle-scaffold', 'strict-socratic'])
    expect(STUDY_REACTION_OUTCOMES).toEqual(['correct', 'partial', 'wrong', 'skipped'])
  })

  it('validates pedagogy mode and reaction outcome enums strictly', () => {
    expect(isStudyPedagogyMode('off')).toBe(true)
    expect(isStudyPedagogyMode('gentle-scaffold')).toBe(true)
    expect(isStudyPedagogyMode('strict-socratic')).toBe(true)
    expect(isStudyPedagogyMode('invalid')).toBe(false)

    expect(isStudyReactionOutcome('correct')).toBe(true)
    expect(isStudyReactionOutcome('partial')).toBe(true)
    expect(isStudyReactionOutcome('wrong')).toBe(true)
    expect(isStudyReactionOutcome('skipped')).toBe(true)
    expect(isStudyReactionOutcome('aha')).toBe(false)
  })

  it('sanitizes valid StudySourceRef payloads and blocks Windows device paths', () => {
    const clean = sanitizeStudySourceRef({
      libraryId: ' lib-ml ',
      workspaceId: ' ws-ml-1 ',
      path: 'notes/transformers.pdf',
      title: 'Attention Is All You Need',
      page: 5,
      startLine: 42,
      expectedSha256: 'ABCDEF0123456789ABCDEF0123456789',
      graphFilePath: 'graphs/ml.graph.json',
      nodeId: 'node_attn',
    })
    expect(clean).toEqual({
      libraryId: 'lib-ml',
      workspaceId: 'ws-ml-1',
      path: 'notes/transformers.pdf',
      title: 'Attention Is All You Need',
      page: 5,
      startLine: 42,
      expectedSha256: 'abcdef0123456789abcdef0123456789',
      graphFilePath: 'graphs/ml.graph.json',
      nodeId: 'node_attn',
    })
    expect(sanitizeStudySourceRef({ workspaceId: '../escape' })).toBeUndefined()
    expect(sanitizeStudySourceRef({ workspaceId: 'ws/nested' })).toBeUndefined()
    expect(sanitizeStudySourceRef({ workspaceId: 'ws\x00bad' })).toBeUndefined()
    expect(sanitizeStudySourceRef({ workspaceId: 'a'.repeat(97) })).toBeUndefined()

    expect(sanitizeStudySourceRef({ path: '\\??\\C:\\Windows\\win.ini', graphFilePath: '\\\\.\\pipe\\x' })).toBeUndefined()
    expect(sanitizeStudySourceRef({ path: '\\\\??\\C:\\Windows\\win.ini', graphFilePath: '//??/C:/Windows/win.ini' })).toBeUndefined()
    expect(sanitizeStudySourceRef({ path: '../../.env', graphFilePath: 'file:///C:/Windows/win.ini' })).toBeUndefined()
    expect(sanitizeStudySourceRef({ path: 'C:\\Users\\demo\\secret.txt', graphFilePath: '/etc/passwd' })).toBeUndefined()
    expect(hasBlockedWindowsDevicePrefix('\\\\??\\C:\\Windows')).toBe(true)
    expect(hasBlockedWindowsDevicePrefix('//??/C:/Windows')).toBe(true)
    expect(isSafeRelativeStudyPath('notes/transformers.pdf')).toBe(true)
    expect(isSafeRelativeStudyPath('../.env')).toBe(false)
    expect(isSafeRelativeStudyPath('file:///a/b')).toBe(false)
    expect(sanitizeStudySourceRef({ page: 0, startLine: -2, expectedSha256: 'not-hex!' })).toBeUndefined()
    expect(sanitizeStudySourceRef(null)).toBeUndefined()
  })

  it('exports STUDY_FIELD_LIMITS, rejects control/surrogate/overlong paths before truncation, and scrubs outbound secrets', () => {
    expect(STUDY_FIELD_LIMITS).toEqual({
      topicMaxChars: 48,
      detailMaxChars: 160,
      errorTagMaxChars: 48,
      pathMaxChars: 240,
      titleMaxChars: 120,
      libraryIdMaxChars: 96,
      quoteMaxChars: 240,
      sha256MaxChars: 64,
      pageMax: 50_000,
      lineMax: 500_000,
    })

    // Control characters, lone surrogates, Windows device prefixes, and overlong paths (>240)
    expect(isSafeRelativeStudyPath('notes/\x07bad.md')).toBe(false)
    expect(isSafeRelativeStudyPath('notes/line\nbreak.md')).toBe(false)
    expect(isSafeRelativeStudyPath('notes/del\x7ffile.md')).toBe(false)
    expect(isSafeRelativeStudyPath('notes/lone\uD800high.md')).toBe(false)
    expect(isSafeRelativeStudyPath('notes/lone\uDC00low.md')).toBe(false)
    expect(isSafeRelativeStudyPath('notes/valid-🚀.md')).toBe(true)
    const exactMax = `${'a'.repeat(237)}.md`
    const overMax = `${'a'.repeat(238)}.md`
    expect(exactMax.length).toBe(240)
    expect(overMax.length).toBe(241)
    expect(isSafeRelativeStudyPath(exactMax)).toBe(true)
    expect(isSafeRelativeStudyPath(overMax)).toBe(false)
    expect(sanitizeStudySourceRef({ path: overMax })).toBeUndefined()
    expect(sanitizeStudySourceRef({ graphFilePath: `notes/${overMax}` })).toBeUndefined()
    expect(sanitizeStudySourceRef({ path: 'notes/bad\uD800.md' })).toBeUndefined()
    expect(sanitizeStudySourceRef({ path: '\\?\\C:\\Windows\\win.ini' })).toBeUndefined()

    // F4: nested JSON objects and secret key-value / token formats
    const nested1 = scrubStudyOutboundText('{"a":{"b":1},"password":"myPassword123"}', 160)
    expect(nested1).not.toContain('myPassword123')
    expect(nested1).not.toContain('password')
    expect(nested1).not.toContain('{')

    const nested2 = scrubStudyOutboundText('{"meta":{"v":1},"api_key":"sk_realSecret9999","password":"myPassword123"}', 160)
    expect(nested2).not.toContain('sk_realSecret9999')
    expect(nested2).not.toContain('myPassword123')
    expect(nested2).not.toContain('{')

    const unclosed = scrubStudyOutboundText('note {"meta":{"v":1},"api_key":"sk_realSecret9999","password":"myPassword123"', 160)
    expect(unclosed).not.toContain('sk_realSecret9999')
    expect(unclosed).not.toContain('myPassword123')

    const mixedTokens = scrubStudyOutboundText(
      'auth: Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghij.klmnopqrst ghp_1234567890abcdef AIzaSyAbCdEfGhIjKl 密码是mySecret88',
      200,
    )
    expect(mixedTokens).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(mixedTokens).not.toContain('ghp_1234567890abcdef')
    expect(mixedTokens).not.toContain('AIzaSyAbCdEfGhIjKl')
    expect(mixedTokens).not.toContain('mySecret88')

    expect(scrubStudyOutboundText('   你好\n\t世界   ', 20)).toBe('你好 世界')
    expect(scrubStudyOutboundText('   ', 20)).toBe('')
    expect(scrubStudyOutboundText('ab🚀cd', 3)).toBe('ab')

    expect(sanitizeStudyEventId('  study_evt:123/../../x\x00y  ')).toBe('study_evt:123-x-y')
    expect(sanitizeStudyEventId('///')).toBe('')
    expect(sanitizeStudyEventId('evt-1234567890', 6)).toBe('evt-12')
  })
})
