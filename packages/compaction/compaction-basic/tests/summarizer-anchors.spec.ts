/**
 * Unit & contract tests for deterministic checkpoint anchor extraction,
 * Tier-1 overflow protection, and single-parse `toolCallById` optimization.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  codePointLength,
  extractStructuredAnchors,
  formatStructuredAnchors,
  isTransientContextMessage,
  MAX_ANCHOR_BLOCK_CHARS,
  truncateCodePoints,
  type StructuredCheckpointAnchors,
} from '@deepseek-ai/dsh-compaction-basic/src/summarizer-anchors.ts'
import {
  extractStructuredAnchors as reExportedExtract,
  formatStructuredAnchors as reExportedFormat,
  MAX_ANCHOR_BLOCK_CHARS as reExportedMaxChars,
} from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import {
  createMessage,
  createToolResultMessage,
  createUserMessage,
  type ContextFormed,
  type RequestMessage,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'repeat-tool-reminder': { kind: 'repeat-tool-reminder' } & ContextFormed
  }
}

const MODEL = 'mock-model'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('summarizer-anchors module split and re-exports', () => {
  it('re-exports anchor APIs from summarizer.ts without breaking importers', () => {
    expect(reExportedExtract).toBe(extractStructuredAnchors)
    expect(reExportedFormat).toBe(formatStructuredAnchors)
    expect(reExportedMaxChars).toBe(MAX_ANCHOR_BLOCK_CHARS)
  })

  it('truncates UTF-16 astral code points safely without splitting surrogate pairs', () => {
    const emojis = '😀😁😂😃😄'
    expect(codePointLength(emojis)).toBe(5)
    expect(truncateCodePoints(emojis, 5)).toBe(emojis)
    const cut = truncateCodePoints(emojis, 3)
    expect(codePointLength(cut)).toBe(3)
    expect(cut).toBe('😀😁…')
  })
})

describe('Tier-1 overflow priority in formatStructuredAnchors', () => {
  it('preserves 100% of Tier-1 spill locators, open errors, rejected approaches, and constraints under >8000 chars of Tier-2 noise', () => {
    const noisyFilePaths = Array.from(
      { length: 60 },
      (_, i) => `packages/avenlo/feature-module-${String(i)}/src/internal/noisy-inspected-handler-${String(i)}.ts`,
    )
    const noisyModifiedPaths = Array.from(
      { length: 25 },
      (_, i) => `packages/avenlo/feature-module-${String(i)}/src/edited-service-${String(i)}.ts`,
    )
    const noisySymbols = Array.from(
      { length: 40 },
      (_, i) => `handleVerboseNoisyWorkflowTransition_${String(i)}`,
    )
    const noisyChecks = Array.from(
      { length: 12 },
      (_, i) => `PASS packages/avenlo/mod-${String(i)}/tests/suite-${String(i)}.spec.ts (all tests passed, 0 failed)`,
    )

    const criticalSpills = [
      'C:\\Users\\dev\\AppData\\Local\\avenlo\\spill\\trace-auth-01.log',
      '/tmp/avenlo-spill/crash-stack-02.txt',
      'spill://artifact/run-9821/full-diff',
    ]
    const criticalErrors = [
      'FAIL tests/auth-refresh.spec.ts: AssertionError: expected token rotation to reject replayed nonce',
      'packages/avenlo/auth/src/session.ts(42,9): error TS2345: Argument of type string is not assignable',
      'Process exited with code 1 while running verify-avenlo-invariants',
    ]
    const criticalRejected = [
      'Rejected: caching JWT signature verification in process-global WeakMap caused cross-tenant leakage',
      'Abandoned: polling SQLite WAL every 50ms triggered disk contention on Windows',
    ]
    const criticalConstraints = [
      'Must preserve strict backwards compatibility for session replay format v2',
      '严禁修改 dsh/packages/core/* 下的受保护核心文件',
    ]

    const totalNoiseChars =
      noisyFilePaths.join(', ').length
      + noisyModifiedPaths.join(', ').length
      + noisySymbols.join(', ').length
      + noisyChecks.join('\n').length
    expect(totalNoiseChars).toBeGreaterThan(8_000)

    const anchors: StructuredCheckpointAnchors = {
      filePaths: noisyFilePaths,
      modifiedFilePaths: noisyModifiedPaths,
      symbolsAndIdentifiers: noisySymbols,
      verifiedChecks: noisyChecks,
      spillLocators: criticalSpills,
      openErrors: criticalErrors,
      rejectedApproaches: criticalRejected,
      constraintsAndDecisions: criticalConstraints,
    }

    for (const cap of [MAX_ANCHOR_BLOCK_CHARS, 1_600]) {
      const formatted = formatStructuredAnchors(anchors, cap)
      expect(codePointLength(formatted)).toBeLessThanOrEqual(cap)

      for (const spill of criticalSpills) {
        expect(formatted).toContain(spill)
      }
      for (const err of criticalErrors) {
        expect(formatted).toContain(err)
      }
      for (const rej of criticalRejected) {
        expect(formatted).toContain(rej)
      }
      for (const constraint of criticalConstraints) {
        expect(formatted).toContain(constraint)
      }
    }

    // Under tight cap, Tier-2 inspected file noise was trimmed/dropped to protect Tier-1.
    const tight = formatStructuredAnchors(anchors, 1_600)
    expect(tight).not.toContain(noisyFilePaths[59])
  })

  it('truncates Tier-1 only when Tier-1 itself alone exceeds the entire hard cap', () => {
    const anchors: StructuredCheckpointAnchors = {
      filePaths: ['src/noisy-a.ts', 'src/noisy-b.ts'],
      openErrors: [
        'FAIL tests/very-important-error-one.spec.ts: TypeError: undefined payload in dispatcher',
        'FAIL tests/very-important-error-two.spec.ts: AssertionError: mismatch on checkpoint header',
      ],
      constraintsAndDecisions: ['Must keep strict schema validation at system boundary'],
      spillLocators: ['spill://artifact/critical-01'],
      rejectedApproaches: ['Rejected: bypassing lockfile verification'],
    }

    const tinyCap = 140
    const formatted = formatStructuredAnchors(anchors, tinyCap)
    expect(codePointLength(formatted)).toBeLessThanOrEqual(tinyCap)
    // Spill locator (highest Tier-1 priority) survives even when boilerplate header is omitted.
    expect(formatted).toContain('spill://artifact/critical-01')
    expect(formatted).not.toContain('src/noisy-a.ts')
  })

  it('returns empty string for empty anchors or zero cap', () => {
    const empty: StructuredCheckpointAnchors = {
      filePaths: [],
      openErrors: [],
      constraintsAndDecisions: [],
    }
    expect(formatStructuredAnchors(empty)).toBe('')
    expect(formatStructuredAnchors({
      filePaths: ['src/app.ts'],
      openErrors: [],
      constraintsAndDecisions: [],
    }, 0)).toBe('')
  })
})

describe('single-parse JSON.parse on toolCallById', () => {
  it('parses each tool-call arguments string at most once across extraction and linter-origin checks', () => {
    const tcEdit = brandString<ToolCallId>('tc-edit-1')
    const tcView = brandString<ToolCallId>('tc-view-1')
    const tcLint = brandString<ToolCallId>('tc-lint-1')
    const tcTsc = brandString<ToolCallId>('tc-tsc-1')
    const tcBad = brandString<ToolCallId>('tc-bad-1')

    const editArgs = JSON.stringify({
      path: 'packages/avenlo/core/src/handler.ts',
      symbolName: 'dispatchTurnLifecycle',
    })
    const viewArgs = JSON.stringify({
      command: 'view',
      path: 'packages/avenlo/core/src/readonly.ts',
    })
    const lintArgs = JSON.stringify({
      command: 'pnpm exec oxlint packages/avenlo/core/src/handler.ts',
    })
    const tscArgs = JSON.stringify({
      command: 'pnpm exec tsc --noEmit',
    })
    const badArgs = '{broken json referencing src/fallback/recovery.ts'

    const messages: RequestMessage[] = [
      createMessage({
        role: 'assistant',
        content: [
          { type: 'tool-call', id: tcEdit, name: 'edit_file', arguments: editArgs },
          { type: 'tool-call', id: tcView, name: 'str_replace_editor', arguments: viewArgs },
          { type: 'tool-call', id: tcLint, name: 'bash', arguments: lintArgs },
          { type: 'tool-call', id: tcTsc, name: 'bash', arguments: tscArgs },
          { type: 'tool-call', id: tcBad, name: 'edit_file', arguments: badArgs },
        ],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: tcEdit,
        content: [{ type: 'text', text: 'packages/avenlo/core/src/handler.ts(10,2): error TS2322: Type mismatch' }],
        isError: true,
      }),
      // Linter returns 0 errors -> calls isLinterOnlyResult -> reads cached parsedArgs for tcLint!
      createToolResultMessage({
        callId: tcLint,
        content: [{ type: 'text', text: 'Found 0 warnings and 0 errors.' }],
        isError: false,
      }),
      // Typecheck returns 0 errors -> calls isLinterOnlyResult -> reads cached parsedArgs for tcTsc!
      createToolResultMessage({
        callId: tcTsc,
        content: [{ type: 'text', text: 'TypeScript check finished with 0 errors.' }],
        isError: false,
      }),
    ]

    const parseSpy = vi.spyOn(JSON, 'parse')
    const anchors = extractStructuredAnchors(messages)

    const countsByArg = new Map<string, number>()
    for (const call of parseSpy.mock.calls) {
      const arg = call[0]
      countsByArg.set(arg, (countsByArg.get(arg) ?? 0) + 1)
    }

    for (const rawArg of [editArgs, viewArgs, lintArgs, tscArgs, badArgs]) {
      expect(countsByArg.get(rawArg) ?? 0).toBeLessThanOrEqual(1)
    }
    expect(parseSpy.mock.calls.length).toBeLessThanOrEqual(5)

    // Verify extraction semantics stayed intact alongside single-parse caching.
    expect(anchors.filePaths).toContain('packages/avenlo/core/src/handler.ts')
    expect(anchors.filePaths).toContain('packages/avenlo/core/src/readonly.ts')
    expect(anchors.filePaths).toContain('src/fallback/recovery.ts')
    expect(anchors.modifiedFilePaths).toContain('packages/avenlo/core/src/handler.ts')
    expect(anchors.modifiedFilePaths).toContain('src/fallback/recovery.ts')
    expect(anchors.modifiedFilePaths).not.toContain('packages/avenlo/core/src/readonly.ts')
    expect(anchors.symbolsAndIdentifiers).toContain('dispatchTurnLifecycle')
    // TS error was cleared by tcTsc (not by tcLint).
    expect(anchors.openErrors).toHaveLength(0)
  })
})

describe('anchor extraction accuracy (Windows paths, CJK lines, error non-clearing, spill dedup)', () => {
  it('preserves Windows paths, CJK continuity, spill dedup, and prevents read_file/grep from clearing openErrors', () => {
    const tcFail = brandString<ToolCallId>('tc-fail')
    const tcRead = brandString<ToolCallId>('tc-read')
    const tcGrep = brandString<ToolCallId>('tc-grep')
    const tcLint = brandString<ToolCallId>('tc-lint')

    const winSource = 'C:\\Users\\dev\\Avenlo\\src\\engine.ts'
    const winSpillA = 'C:\\Users\\dev\\AppData\\Local\\avenlo\\spill\\run-01.log'
    const winSpillB = '/tmp/avenlo-spill/grep-02.txt'

    const messages: RequestMessage[] = [
      createUserMessage({
        content: [{
          type: 'text',
          text: [
            `请检查 ${winSource} 和 packages/avenlo/auth/src/token.ts 中的边界条件。`,
            '必须保持向后兼容，严禁在核心域内吞异常。',
            '以后叫我阿星就好，说好了周五晚上一起复盘这周的进展。',
          ].join('\n'),
        }],
        source: { kind: 'user' },
      }),
      createMessage({
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: [
              'Decision: keep single-parse ToolCallOrigin cache for anchor extraction.',
              'Rejected: re-parsing JSON arguments inside every extractor helper.',
              'Next step: verify Windows path extraction and spill deduplication.',
            ].join('\n'),
          },
          { type: 'tool-call', id: tcFail, name: 'bash', arguments: JSON.stringify({ command: 'pnpm exec tsc --noEmit' }) },
          { type: 'tool-call', id: tcRead, name: 'read_file', arguments: JSON.stringify({ path: winSource }) },
          { type: 'tool-call', id: tcGrep, name: 'grep', arguments: JSON.stringify({ pattern: '0 errors' }) },
          { type: 'tool-call', id: tcLint, name: 'oxlint', arguments: JSON.stringify({ path: winSource }) },
        ],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
      createToolResultMessage({
        callId: tcFail,
        content: [{
          type: 'text',
          text: [
            `${winSource}(18,5): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.`,
            'FAIL tests/engine.spec.ts: AssertionError: expected true to be false',
            `Full tool output saved at: ${winSpillA} (240 lines, 12800 bytes). Inspect with read_file.`,
          ].join('\n'),
        }],
        isError: true,
      }),
      // read_file and grep mentioning "0 errors" and "all tests passed" MUST NOT clear openErrors!
      createToolResultMessage({
        callId: tcRead,
        content: [{
          type: 'text',
          text: [
            '// Fixture comment: all tests passed with 0 errors',
            `Full output saved: ${winSpillA} (12.5 KB); inspect on demand`,
            'Also see spill://artifact/dedup-01.',
          ].join('\n'),
        }],
        isError: false,
      }),
      createToolResultMessage({
        callId: tcGrep,
        content: [{
          type: 'text',
          text: [
            'Found 0 errors and all tests passed in archived log.',
            `Full grep result stored at: ${winSpillB} (8.2 KB); use read_file`,
            'Duplicate pointer: spill://artifact/dedup-01',
          ].join('\n'),
        }],
        isError: false,
      }),
      // oxlint returning 0 errors MUST NOT clear TypeScript TS2345 errors either!
      createToolResultMessage({
        callId: tcLint,
        content: [{ type: 'text', text: '0 warnings and 0 errors' }],
        isError: false,
      }),
    ]

    const anchors = extractStructuredAnchors(messages)

    // Windows path & repo path preserved.
    expect(anchors.filePaths).toContain(winSource)
    expect(anchors.filePaths).toContain('packages/avenlo/auth/src/token.ts')

    // CJK constraints, decisions, emotional continuity, rejected approaches, next steps preserved.
    expect(anchors.constraintsAndDecisions.some(c => c.includes('必须保持向后兼容'))).toBe(true)
    expect(anchors.constraintsAndDecisions.some(c => c.includes('ToolCallOrigin'))).toBe(true)
    expect(anchors.emotionalAndRelationalAnchors?.some(e => e.includes('阿星'))).toBe(true)
    expect(anchors.rejectedApproaches?.some(r => r.includes('re-parsing JSON arguments'))).toBe(true)
    expect(anchors.nextSteps?.some(n => n.includes('Windows path extraction'))).toBe(true)

    // read_file, grep, and oxlint MUST NOT have cleared TS2345 or FAIL tests/engine.spec.ts.
    expect(anchors.openErrors.some(e => e.includes('TS2345'))).toBe(true)
    expect(anchors.openErrors.some(e => e.includes('tests/engine.spec.ts'))).toBe(true)

    // Spill locators extracted cleanly with metadata stripped and duplicates removed.
    const spills = anchors.spillLocators ?? []
    expect(spills).toEqual([winSpillA, 'spill://artifact/dedup-01', winSpillB])
  })

  it('excludes repeat-tool-reminder injected messages from compaction anchor extraction', () => {
    const reminderMsg = createUserMessage({
      content: [{
        type: 'text',
        text: [
          '<task_anchor>',
          'Unverified edits: packages/noise/guard-injected.ts (last check failed: bash)',
          'FAIL tests/guard-injected.spec.ts: AssertionError: transient guard text',
          'Full output saved: /tmp/guard-transient-spill.log',
          'Must never leak `GuardTransientSymbol` into extracted anchors.',
          '</task_anchor>',
        ].join('\n'),
      }],
      source: { kind: 'repeat-tool-reminder', form: 'notice', summary: 'task anchor step 6' },
    })
    const realUserMsg = createUserMessage({
      content: [{
        type: 'text',
        text: 'Please inspect packages/core/real-target.ts and must preserve backwards compatibility.',
      }],
      source: { kind: 'user' },
    })

    expect(isTransientContextMessage(reminderMsg)).toBe(true)
    expect(isTransientContextMessage(realUserMsg)).toBe(false)

    const anchors = extractStructuredAnchors([reminderMsg, realUserMsg])
    expect(anchors.filePaths).toEqual(['packages/core/real-target.ts'])
    expect(anchors.filePaths).not.toContain('packages/noise/guard-injected.ts')
    expect(anchors.openErrors).toHaveLength(0)
    expect(anchors.spillLocators).toBeUndefined()
    expect(anchors.symbolsAndIdentifiers).toBeUndefined()
    expect(anchors.constraintsAndDecisions).toEqual([
      'Please inspect packages/core/real-target.ts and must preserve backwards compatibility.',
    ])
  })
})

describe('edge-case truncation, tiny-cap constraint preservation, and linear-time ReDoS immunity', () => {
  it('truncates fractional maxChars cleanly without collapsing to bare ellipsis', () => {
    expect(truncateCodePoints('abcd', 2.5)).toBe('a…')
    expect(truncateCodePoints('😀😁😂😃', 2.9)).toBe('😀…')
    expect(truncateCodePoints('abcd', 0.5)).toBe('')
  })

  it('omits boilerplate header when maxChars is tiny and only constraintsAndDecisions are present', () => {
    const constraint = 'Must preserve strict backwards compatibility for checkpoint schema v2'
    const anchors: StructuredCheckpointAnchors = {
      filePaths: [],
      openErrors: [],
      constraintsAndDecisions: [constraint],
    }

    const formatted = formatStructuredAnchors(anchors, 190)
    expect(codePointLength(formatted)).toBeLessThanOrEqual(190)
    expect(formatted).toContain(constraint)
  })

  it('completes in < 50 ms on each 50-100 KB adversarial ReDoS and quadratic input', () => {
    const cases: Array<{ readonly label: string; readonly messages: RequestMessage[] }> = [
      {
        label: 'spill spaces remainder',
        messages: [
          createUserMessage({
            content: [{ type: 'text', text: `Full output saved: a${' '.repeat(50_000)}x` }],
            source: { kind: 'user' },
          }),
        ],
      },
      {
        label: 'spill trailing dots remainder',
        messages: [
          createUserMessage({
            content: [{ type: 'text', text: `Full output saved: ${'.'.repeat(50_000)}a` }],
            source: { kind: 'user' },
          }),
        ],
      },
      {
        label: 'spill unbalanced parens remainder',
        messages: [
          createUserMessage({
            content: [{ type: 'text', text: `Full tool output saved at: a${')'.repeat(30_000)}` }],
            source: { kind: 'user' },
          }),
        ],
      },
      {
        label: 'path punctuation trim',
        messages: [
          createMessage({
            role: 'assistant',
            content: [
              {
                type: 'tool-call',
                id: brandString<ToolCallId>('tc-adv-path'),
                name: 'read_file',
                arguments: JSON.stringify({ path: `a${'.'.repeat(50_000)}a` }),
              },
              {
                type: 'text',
                text: `src/a${'.'.repeat(50_000)}a.ts`,
              },
            ],
            source: { kind: 'model', provider: MODEL, model: MODEL },
          }),
        ],
      },
      {
        label: 'verified check line backtracking',
        messages: [
          createMessage({
            role: 'assistant',
            content: [{
              type: 'tool-call',
              id: brandString<ToolCallId>('tc-adv-check'),
              name: 'bash',
              arguments: JSON.stringify({ command: 'pnpm run test' }),
            }],
            source: { kind: 'model', provider: MODEL, model: MODEL },
          }),
          createToolResultMessage({
            callId: brandString<ToolCallId>('tc-adv-check'),
            content: [{ type: 'text', text: 'test '.repeat(20_000) }],
            isError: false,
          }),
        ],
      },
    ]

    for (const testCase of cases) {
      const startMs = performance.now()
      const anchors = extractStructuredAnchors(testCase.messages)
      const elapsedMs = performance.now() - startMs
      expect(elapsedMs, `${testCase.label} took ${elapsedMs.toFixed(1)} ms`).toBeLessThan(50)
      if (testCase.label === 'spill unbalanced parens remainder') {
        expect(anchors.spillLocators).toEqual(['a'])
      }
    }
  })
})
