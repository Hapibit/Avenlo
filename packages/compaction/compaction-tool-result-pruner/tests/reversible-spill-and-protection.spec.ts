import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  createMessage,
  createToolResultMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolResultPruner, {
  DEFAULT_PROTECTED_AGED_TOOL_NAMES,
  isProtectedToolName,
  normalizeSpillDir,
  PRUNE_MARKER,
  sanitizeSpillSegment,
  sweepStaleAutoSpillDirs,
} from '../src/index.ts'

function appendToolTurn(
  session: Session,
  turn: number,
  toolName: string,
  callIdStr: string,
  outputText: string,
  isError = false,
): void {
  const callId = ToolCallId(callIdStr)
  session.append('user/message', createUserMessage({
    content: [{ type: 'text', text: `turn ${turn} request` }],
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('assistant/message', {
    stream: [],
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: toolName, arguments: '{}' }],
      source: { kind: 'model', provider: 'test', model: 'test' },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: toolName, arguments: '{}' })
  session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text: outputText }],
      isError,
    }),
  }, { surfaceOp: 'append' })
}

function makeSession(rawId: string): Session {
  return Session.create(SessionId(rawId))
}

describe('reversible spill-to-disk pruning and protected tool aged-masking immunity', () => {
  const tempDirs: string[] = []
  let ctx: Context | undefined

  afterEach(async () => {
    await ctx?.fiber.dispose()
    ctx = undefined
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('spills oversized tool results atomically to disk and preserves lossless recovery via spill locator', async () => {
    const spillDir = mkdtempSync(join(tmpdir(), 'dsh-spill-test-'))
    tempDirs.push(spillDir)

    ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir,
      spillMinChars: 2048,
    })

    const session = makeSession('sess-spill-1')
    const midSentinel = 'EXACT_MIDDLE_SENTINEL_LINE_42_DO_NOT_LOSE=0xDEADBEEF'
    const lines = [
      'HEAD_LINE_START',
      ...Array.from({ length: 120 }, (_, i) => `log_line_${i}: ${'A'.repeat(60)}`),
      midSentinel,
      ...Array.from({ length: 120 }, (_, i) => `tail_line_${i}: ${'B'.repeat(60)}`),
      'TAIL_LINE_END',
    ]
    const fullPayload = lines.join('\n')
    appendToolTurn(session, 1, 'pwsh', 'call-spill-1', fullPayload)

    const result = ctx.toolResultPruner.pruneSession(session)
    expect(result.pruned).toHaveLength(1)
    const entry = result.pruned[0]
    expect(entry?.spillPath).toBeDefined()
    expect(entry?.charsAfter).toBeLessThanOrEqual(2048)

    const replacementEvent = session.eventAt(entry!.replacementSeq)
    const replacementMsg = replacementEvent !== undefined ? session.deriveEventMessage(replacementEvent) : undefined
    const prunedText = replacementMsg?.role === 'tool' && replacementMsg.content[0]?.type === 'text'
      ? replacementMsg.content[0].text
      : ''
    expect(prunedText).toContain(PRUNE_MARKER)
    expect(prunedText).toContain('Full tool output saved at:')
    expect(prunedText).not.toContain(midSentinel)

    const recovered = readFileSync(entry!.spillPath!, 'utf8')
    expect(recovered).toBe(fullPayload)
    expect(recovered).toContain(midSentinel)
  })

  it('keeps estimateLayer1Savings strictly read-only without creating spill files', async () => {
    const spillDir = mkdtempSync(join(tmpdir(), 'dsh-spill-dryrun-'))
    tempDirs.push(spillDir)

    ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 8192,
      headChars: 4096,
      tailChars: 1024,
      spillDir,
      spillMinChars: 2048,
    })

    const session = makeSession('sess-dryrun')
    appendToolTurn(session, 1, 'bash', 'c1', 'X'.repeat(4000))
    appendToolTurn(session, 2, 'read', 'c2', 'short')
    appendToolTurn(session, 3, 'read', 'c3', 'short')

    const estimate = ctx.toolResultPruner.estimateLayer1Savings(session)
    expect(estimate.byPass.agedMaskChars).toBeGreaterThan(0)
    expect(() => readFileSync(join(spillDir, 'sess-dryrun', 'seq-3.txt'), 'utf8')).toThrow()
  })

  it('protects memory, goal, todo, plan, and tool-search results from aged observation masking by default', async () => {
    ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner)

    expect(isProtectedToolName('avenlo_memory_search', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(true)
    expect(isProtectedToolName('avenlo_memory_remember', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(true)
    expect(isProtectedToolName('get_goal', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(true)
    expect(isProtectedToolName('todo_write', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(true)
    expect(isProtectedToolName('exit_plan_mode', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(true)
    expect(isProtectedToolName('avenlo_tools_search', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(true)
    expect(isProtectedToolName('bash', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(false)

    const session = makeSession('sess-protected')
    appendToolTurn(session, 1, 'avenlo_memory_search', 'c-mem', 'M'.repeat(4000))
    appendToolTurn(session, 2, 'todo_write', 'c-todo', 'T'.repeat(4000))
    appendToolTurn(session, 3, 'get_goal', 'c-goal', 'G'.repeat(4000))
    appendToolTurn(session, 4, 'bash', 'c-bash', 'B'.repeat(4000))
    appendToolTurn(session, 5, 'read', 'c-r1', 'recent 1')
    appendToolTurn(session, 6, 'read', 'c-r2', 'recent 2')

    const masked = ctx.toolResultPruner.pruneAgedToolResults(session)
    expect(masked.pruned).toHaveLength(1)
    expect(masked.pruned[0]?.callId).toBe(ToolCallId('c-bash'))

    // Explicitly passing empty protectedToolNames disables protection when requested.
    const unmasked = ctx.toolResultPruner.pruneAgedToolResults(session, {
      protectedToolNames: [],
    })
    expect(unmasked.pruned.map(item => item.callId)).toEqual([
      ToolCallId('c-mem'),
      ToolCallId('c-todo'),
      ToolCallId('c-goal'),
    ])
  })

  it('uses private auto spill dirs with collision-free hashes, atomic writes, 0o700/0o600 modes, and full cleanup', async () => {
    expect(normalizeSpillDir('auto', 'Test')).toBe('auto')
    expect(sanitizeSpillSegment('session:a/b')).not.toBe(sanitizeSpillSegment('session_a_b'))
    expect(sanitizeSpillSegment(`${'prefix_'.repeat(12)}one`)).not.toBe(
      sanitizeSpillSegment(`${'prefix_'.repeat(12)}two`),
    )
    expect(sanitizeSpillSegment('.')).not.toBe('.')
    expect(sanitizeSpillSegment('..')).not.toBe('..')

    const ctx1 = new Context()
    await ctx1.plugin(SessionProjectionRegistry)
    await ctx1.plugin(TokenMeter)
    await ctx1.plugin(ToolResultPruner, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir: 'auto',
      spillMinChars: 2048,
    })

    const ctx2 = new Context()
    await ctx2.plugin(SessionProjectionRegistry)
    await ctx2.plugin(TokenMeter)
    await ctx2.plugin(ToolResultPruner, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir: 'auto',
      spillMinChars: 2048,
    })

    try {
      const s1 = makeSession('auto/sess:one')
      const s2 = makeSession('auto_sess_one')
      appendToolTurn(s1, 1, 'pwsh', 'c-auto-1', 'A'.repeat(4000))
      appendToolTurn(s2, 1, 'pwsh', 'c-auto-2', 'B'.repeat(4000))

      const res1 = ctx1.toolResultPruner.pruneSession(s1)
      const res2 = ctx2.toolResultPruner.pruneSession(s2)
      const path1 = res1.pruned[0]?.spillPath
      const path2 = res2.pruned[0]?.spillPath
      expect(path1).toBeDefined()
      expect(path2).toBeDefined()
      if (path1 === undefined || path2 === undefined) throw new Error('expected auto spill paths')

      const sessionDir1 = dirname(path1)
      const root1 = dirname(sessionDir1)
      const root2 = dirname(dirname(path2))

      // Private per-pruner mkdtemp root (`dsh-tool-spill-*`), distinct across pruners and never shared `dsh-tool-spill`.
      expect(basename(root1)).toMatch(/^dsh-tool-spill-[A-Za-z0-9]{6}$/)
      expect(basename(root2)).toMatch(/^dsh-tool-spill-[A-Za-z0-9]{6}$/)
      expect(root1).not.toBe(root2)
      expect(root1).not.toBe(join(tmpdir(), 'dsh-tool-spill'))

      // Atomic write leaves no stray `.tmp` files.
      expect(readdirSync(sessionDir1).some(name => name.endsWith('.tmp'))).toBe(false)

      if (process.platform !== 'win32') {
        expect(statSync(root1).mode & 0o777).toBe(0o700)
        expect(statSync(sessionDir1).mode & 0o777).toBe(0o700)
        expect(statSync(path1).mode & 0o777).toBe(0o600)
      }

      // Disposing s1 removes its owned spill dir (and empty auto root).
      ctx1.emit('session/disposed', s1)
      expect(existsSync(sessionDir1)).toBe(false)
      expect(existsSync(root1)).toBe(false)

      // Disposing ctx2 removes root2 completely.
      await ctx2.fiber.dispose()
      expect(existsSync(root2)).toBe(false)
    } finally {
      await ctx1.fiber.dispose()
      await ctx2.fiber.dispose()
    }
  })

  it('sweeps orphaned stale auto-spill dirs by TTL while keeping active and unrelated dirs intact', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'dsh-spill-ttl-base-'))
    tempDirs.push(baseDir)

    const staleDir = join(baseDir, 'dsh-tool-spill-old123')
    const freshDir = join(baseDir, 'dsh-tool-spill-new456')
    const activeDir = join(baseDir, 'dsh-tool-spill-act789')
    const unrelatedDir = join(baseDir, 'dsh-spill-test-keep')
    for (const dir of [staleDir, freshDir, activeDir, unrelatedDir]) {
      mkdirSync(dir, { recursive: true })
    }
    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000)
    utimesSync(staleDir, oldTime, oldTime)
    utimesSync(activeDir, oldTime, oldTime)
    utimesSync(unrelatedDir, oldTime, oldTime)

    const removed = sweepStaleAutoSpillDirs(baseDir, 24 * 60 * 60 * 1000, activeDir)
    expect(removed).toBe(1)
    expect(existsSync(staleDir)).toBe(false)
    expect(existsSync(freshDir)).toBe(true)
    expect(existsSync(activeDir)).toBe(true)
    expect(existsSync(unrelatedDir)).toBe(true)
  })

  it('emits an explicit non-spilled notice when output exceeds MAX_SPILL_BYTES (2 MiB)', async () => {
    const spillDir = mkdtempSync(join(tmpdir(), 'dsh-spill-cap-'))
    tempDirs.push(spillDir)

    ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir,
      spillMinChars: 2048,
    })

    const session = makeSession('sess-over-2mib')
    const over2MiB = `HEAD_2MIB\n${'X'.repeat(2 * 1024 * 1024 + 1024)}\nTAIL_2MIB`
    appendToolTurn(session, 1, 'bash', 'c-over-2mib', over2MiB)

    const result = ctx.toolResultPruner.pruneSession(session)
    expect(result.pruned).toHaveLength(1)
    const entry = result.pruned[0]
    expect(entry?.spillPath).toBeUndefined()
    expect(readdirSync(spillDir)).toEqual([])

    const replEvent = session.eventAt(entry!.replacementSeq)
    const replMsg = replEvent !== undefined ? session.deriveEventMessage(replEvent) : undefined
    const text = replMsg?.role === 'tool' && replMsg.content[0]?.type === 'text'
      ? replMsg.content[0].text
      : ''
    expect(text).toContain('exceeded 2.00 MiB spill cap and was NOT saved to disk')
    expect(text).toContain('HEAD_2MIB')
    expect(text).toContain('TAIL_2MIB')
  })
})
