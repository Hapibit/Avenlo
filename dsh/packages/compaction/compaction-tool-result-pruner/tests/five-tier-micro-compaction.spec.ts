/**
 * Hard-assertion verification suite for Wave 1 Contract 5:
 * - `pruneContent(blocks, limits?)` is strictly pure in-memory, ZERO-spill, dedicated to
 *   upstream `shorten()` calls (strictly obeying `PRUNE_MARKER_CHARS = 39` without JSON mutation).
 * - `pruneSession()` executes full 5-tier 0-LLM micro-compaction:
 *   1. SHA-256 deduplication,
 *   2. Stale file-read / superseded search / RAM-only GUI observation folding,
 *   3. Valid-JSON 6-tier sampling,
 *   4. Unresolved-error tail preservation budget (`max(budget, 3072)` / default tail `1536`),
 *   5. `spillDir: 'auto'` atomic disk write + `NO_SPILL_TOOL_PREFIXES` privacy protection.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import ToolResultPruner, { codePointLength, PRUNE_MARKER } from '@deepseek-ai/dsh-compaction-tool-result-pruner'
import { isNoSpillToolName, NO_SPILL_TOOL_PREFIXES } from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/config.ts'
import { buildPrunedJsonText } from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/json-prune.ts'
import {
  AutoSpillManager,
  compactSpillLocator,
  spillToolOutputToDisk,
  type SpillDiagnostic,
} from '@deepseek-ai/dsh-compaction-tool-result-pruner/src/spill.ts'
import { createMessage, createToolResultMessage, createUserMessage, type ContentBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'

function listAutoSpillDirs(): string[] {
  return readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tool-spill-'))
}

function appendToolTurn(
  session: Session,
  turn: number,
  toolName: string,
  callIdStr: string,
  text: string,
  options: { readonly args?: Record<string, unknown>; readonly isError?: boolean } = {},
): void {
  const callId = brandString<ToolCallId>(callIdStr)
  const serializedArgs = JSON.stringify(options.args ?? {})
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `Turn ${turn}` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    turn,
    step: 1,
    stream: [],
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: toolName, arguments: serializedArgs }],
      source: { kind: 'model', provider: 'mock', model: 'mock' },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: toolName, arguments: serializedArgs })
  session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text }],
      isError: options.isError ?? false,
    }),
  }, { surfaceOp: 'append' })
}

function textForCall(session: Session, callIdStr: string): string {
  const id = brandString<ToolCallId>(callIdStr)
  for (const msg of session.deriveMessages()) {
    if (msg.role === 'tool' && msg.toolCallId === id) {
      return msg.content.map(b => (b.type === 'text' ? b.text : '')).join('')
    }
  }
  return ''
}

const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    await activeContexts.pop()?.fiber.dispose()
  }
})

describe('Contract 5 — shorten() zero-spill isolation & 5-tier pruneSession()', () => {
  it('keeps pruneContent(blocks, limits?) strictly pure in-memory, zero-spill, and 39-char marker exact', () => {
    const before = new Set(listAutoSpillDirs())
    const ctx = new Context()
    activeContexts.push(ctx)
    new MemorySessionDataService(ctx)
    new SessionProjectionRegistry(ctx)
    new TokenMeter(ctx)
    const pruner = new ToolResultPruner(ctx, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir: 'auto',
      spillMinChars: 512,
    })

    expect(codePointLength(PRUNE_MARKER)).toBe(39)

    // Oversized valid JSON passed to pruneContent() MUST use exact head/marker/tail (no JSON mutation, no disk spill!).
    const jsonPayload = JSON.stringify({ ok: true, items: Array.from({ length: 200 }, (_, i) => `item_${i}_${'x'.repeat(30)}`) })
    const blocks: ContentBlock[] = [{ type: 'text', text: jsonPayload }]
    const shortened = pruner.pruneContent(blocks, { thresholdChars: 200, headChars: 40, tailChars: 30 })
    expect(shortened).toEqual([{
      type: 'text',
      text: `${jsonPayload.slice(0, 40)}${PRUNE_MARKER}${jsonPayload.slice(-30)}`,
    }])

    // Zero auto-spill directories were created by pruneContent().
    const after = listAutoSpillDirs().filter(name => !before.has(name))
    expect(after).toEqual([])
  })

  it('runs all 5 tiers inside pruneSession() with spillDir: auto and NO_SPILL_TOOL_PREFIXES privacy protection', async () => {
    const before = new Set(listAutoSpillDirs())
    const ctx = new Context()
    activeContexts.push(ctx)
    new MemorySessionDataService(ctx)
    new SessionProjectionRegistry(ctx)
    new TokenMeter(ctx)
    const pruner = new ToolResultPruner(ctx, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir: 'auto',
      spillMinChars: 2048,
    })
    const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('five-tier-session') })

    // Tier 1: SHA-256 duplicate outputs
    const dupBody = `duplicate output line\n${'D'.repeat(800)}`
    appendToolTurn(session, 1, 'bash', 'dup-old', dupBody, { args: { command: 'echo dup' } })
    appendToolTurn(session, 2, 'bash', 'dup-new', dupBody, { args: { command: 'echo dup' } })

    // Tier 2: Stale read superseded by edit + superseded grep
    appendToolTurn(session, 3, 'read_file', 'stale-read', `// v1\n${'const a = 1;\n'.repeat(80)}`, {
      args: { path: 'src/mod.ts', start_line: 1, end_line: 50 },
    })
    appendToolTurn(session, 4, 'edit_file', 'edit-mod', 'Updated src/mod.ts', { args: { path: 'src/mod.ts' } })
    appendToolTurn(session, 5, 'grep', 'stale-grep', `src/mod.ts:1: const a\n${'match\n'.repeat(120)}`, {
      args: { pattern: 'const a', path: 'src/mod.ts' },
    })
    appendToolTurn(session, 6, 'edit_file', 'edit-mod-2', 'Updated src/mod.ts again', { args: { path: 'src/mod.ts' } })

    // Tier 3: Oversized valid JSON payload -> 6-tier valid-JSON sampling + spill-to-disk
    const largeJson = JSON.stringify({
      ok: true,
      status: 'completed',
      records: Array.from({ length: 120 }, (_, i) => ({ id: i, detail: 'payload_'.repeat(12) })),
    })
    appendToolTurn(session, 7, 'bash', 'json-big', largeJson, { args: { command: 'cat report.json' } })

    // Tier 4: Unresolved error with critical tail stack trace (preserves >= 1536 tail / <= 3072 budget)
    const stackTail = 'FATAL_TAIL_SENTINEL: ReferenceError at src/core/runner.ts:404'
    const errorPayload = `${'build noise '.repeat(400)}\n${'mid '.repeat(250)}\n${stackTail}`
    appendToolTurn(session, 8, 'bash', 'open-err', errorPayload, {
      args: { command: 'pnpm test packages/core' },
      isError: true,
    })

    // Tier 5: Privacy-protected NO_SPILL_TOOL_PREFIXES MUST remain RAM-only (zero disk spill!)
    expect(NO_SPILL_TOOL_PREFIXES).toContain('avenlo_observe_')
    expect(NO_SPILL_TOOL_PREFIXES).toContain('avenlo_readonly_ptc')
    appendToolTurn(session, 9, 'avenlo_observe_screen', 'priv-obs', 'S'.repeat(5000))
    appendToolTurn(session, 10, 'avenlo_readonly_ptc', 'priv-ptc', 'P'.repeat(5000))

    // Two recent turns so search/stale-read recent-turn protection boundaries are satisfied
    appendToolTurn(session, 11, 'read_file', 'recent-1', 'recent 1')
    appendToolTurn(session, 12, 'read_file', 'recent-2', 'recent 2')

    const result = pruner.pruneSession(session)
    expect(result.pruned.length).toBeGreaterThanOrEqual(7)

    // Verify Tier 1 (dedup)
    expect(textForCall(session, 'dup-old')).toContain('[Duplicate output of bash')
    expect(textForCall(session, 'dup-new')).toBe(dupBody)

    // Verify Tier 2 (stale read + superseded search)
    expect(textForCall(session, 'stale-read')).toContain('[Stale file read of src/mod.ts')
    expect(textForCall(session, 'stale-grep')).toContain('[Superseded search output of grep')

    // Verify Tier 3 (valid JSON + reversible spill)
    const prunedJsonText = textForCall(session, 'json-big')
    const parsedJson: unknown = JSON.parse(prunedJsonText)
    expect(parsedJson).toMatchObject({ ok: true, status: 'completed' })
    const jsonEntry = result.pruned.find(p => p.callId === brandString<ToolCallId>('json-big'))
    expect(jsonEntry?.spillPath).toBeDefined()
    expect(readFileSync(jsonEntry!.spillPath!, 'utf8')).toBe(largeJson)

    // Verify Tier 4 (unresolved error tail preservation)
    const openErrText = textForCall(session, 'open-err')
    expect(openErrText).toContain(stackTail)
    const openErrEntry = result.pruned.find(p => p.callId === brandString<ToolCallId>('open-err'))
    expect(openErrEntry?.charsAfter).toBeLessThanOrEqual(3072)
    expect(openErrEntry?.charsAfter).toBeGreaterThan(1536)

    // Verify Tier 5 (NO_SPILL_TOOL_PREFIXES stayed strictly RAM-only)
    const obsEntry = result.pruned.find(p => p.callId === brandString<ToolCallId>('priv-obs'))
    const ptcEntry = result.pruned.find(p => p.callId === brandString<ToolCallId>('priv-ptc'))
    expect(obsEntry?.spillPath).toBeUndefined()
    expect(ptcEntry?.spillPath).toBeUndefined()
    expect(textForCall(session, 'priv-obs')).not.toContain('Full tool output saved at:')
    expect(textForCall(session, 'priv-ptc')).not.toContain('Full tool output saved at:')

    // Idempotency: second pass is a no-op
    expect(pruner.pruneSession(session)).toEqual({ pruned: [], charsRemoved: 0 })

    // Disposal cleans up all ephemeral auto-spill directories
    ctx.emit('session/disposed', session)
    await ctx.fiber.dispose()
    activeContexts.pop()
    const leaked = listAutoSpillDirs().filter(name => !before.has(name))
    expect(leaked).toEqual([])
  })

  it('reaches compactJoinedLocator in buildPrunedJsonText when raw locator exceeds budget', () => {
    const rawLocator =
      'Full tool output saved at: /tmp/dsh-tool-spill-abc123/s/seq-7.txt '
      + '(420 lines, 18432 bytes; use `read` with offset/limit to inspect omitted lines).'
    const compacted = compactSpillLocator(rawLocator)
    expect(compacted).not.toBe(rawLocator)

    const payload = { ok: true, items: Array.from({ length: 40 }, (_, i) => `item_${i}`) }
    const tightBudget = codePointLength(JSON.stringify({ _pruned: true, _spill: compacted }))
    expect(tightBudget).toBeLessThan(codePointLength(JSON.stringify({ _pruned: true, _spill: rawLocator })))

    const prunedJson = buildPrunedJsonText(payload, tightBudget, tightBudget, [rawLocator])
    expect(prunedJson).toBeDefined()
    expect(codePointLength(prunedJson!)).toBeLessThanOrEqual(tightBudget)
    expect(prunedJson).toContain(compacted)
    expect(JSON.parse(prunedJson!)).toEqual({ _pruned: true, _spill: compacted })
  })

  it('fails closed for unknown tool names and hardens spill seq validation and symlink spillDir checks', async () => {
    expect(isNoSpillToolName(undefined)).toBe(true)
    expect(isNoSpillToolName('')).toBe(true)
    expect(isNoSpillToolName('bash')).toBe(false)

    // Orphaned tool result without a matching tool/call must NEVER spill to disk.
    const ctx = new Context()
    activeContexts.push(ctx)
    new MemorySessionDataService(ctx)
    new SessionProjectionRegistry(ctx)
    new TokenMeter(ctx)
    const pruner = new ToolResultPruner(ctx, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir: 'auto',
      spillMinChars: 512,
    })
    const session = await createUnpublishedSession(ctx, { id: brandString<SessionId>('orphan-no-spill') })
    const orphanId = brandString<ToolCallId>('orphan-call')
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId: orphanId,
        content: [{ type: 'text', text: 'O'.repeat(5000) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    const pruned = pruner.pruneSession(session)
    expect(pruned.pruned).toHaveLength(1)
    expect(pruned.pruned[0]?.spillPath).toBeUndefined()
    expect(textForCall(session, 'orphan-call')).not.toContain('Full tool output saved at:')

    // Surrogate-pair safety in zero-alloc pruneContent().
    const emojiHead = '😀'.repeat(10)
    const emojiTail = '🚀'.repeat(10)
    const emojiBody = `${emojiHead}${'x'.repeat(200)}${emojiTail}`
    const sliced = pruner.pruneContent(
      [{ type: 'text', text: emojiBody }],
      { thresholdChars: 80, headChars: 10, tailChars: 10 },
    )
    expect(sliced).toEqual([{ type: 'text', text: `${emojiHead}${PRUNE_MARKER}${emojiTail}` }])

    // Spill seq validation and explicit symlink spillDir rejection.
    const tempBase = mkdtempSync(join(tmpdir(), 'dsh-spill-hardening-'))
    const realTarget = join(tempBase, 'real-target')
    const linkDir = join(tempBase, 'link-dir')
    try {
      expect(() => spillToolOutputToDisk(tempBase, 's1', -1 as SessionSeq, [{ type: 'text', text: 'abc' }]))
        .toThrow(RangeError)
      expect(() => spillToolOutputToDisk(tempBase, 's1', 1.5 as SessionSeq, [{ type: 'text', text: 'abc' }]))
        .toThrow(RangeError)

      const seed = spillToolOutputToDisk(realTarget, 's1', 1 as SessionSeq, [{ type: 'text', text: 'seed' }])
      expect(seed?.info.path).toBeDefined()
      symlinkSync(realTarget, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

      const directDiagnostics: SpillDiagnostic[] = []
      const directAttempt = spillToolOutputToDisk(
        linkDir,
        's1',
        2 as SessionSeq,
        [{ type: 'text', text: 'secret payload' }],
        d => directDiagnostics.push(d),
      )
      expect(directAttempt).toBeUndefined()
      expect(directDiagnostics.some(d => d.message.includes('symbolic link'))).toBe(true)

      const managerDiagnostics: SpillDiagnostic[] = []
      const manager = new AutoSpillManager({ onError: d => managerDiagnostics.push(d) })
      const managedAttempt = manager.maybeSpillOriginalContent({
        sessionId: 's1',
        seq: 3 as SessionSeq,
        blocks: [{ type: 'text', text: 'A'.repeat(5000) }],
        totalChars: 5000,
        spillDir: linkDir,
        spillMinChars: 512,
        toolName: 'bash',
      })
      expect(managedAttempt).toBeUndefined()
      expect(managerDiagnostics.some(d => d.message.includes('symbolic link'))).toBe(true)

      const nestedUnderLink = join(linkDir, 'nested-subdir')
      const nestedDiagnostics: SpillDiagnostic[] = []
      const nestedAttempt = spillToolOutputToDisk(
        nestedUnderLink,
        's1',
        4 as SessionSeq,
        [{ type: 'text', text: 'A'.repeat(5000) }],
        d => nestedDiagnostics.push(d),
      )
      expect(nestedAttempt).toBeUndefined()
      expect(nestedDiagnostics.some(d => d.message.includes('symbolic link'))).toBe(true)
      expect(isNoSpillToolName('   ')).toBe(true)
    } finally {
      rmSync(tempBase, { recursive: true, force: true })
    }
  })
})
