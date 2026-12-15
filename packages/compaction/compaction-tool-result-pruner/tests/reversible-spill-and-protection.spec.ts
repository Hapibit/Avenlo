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
import { AttachmentId } from '@deepseek-ai/dsh-attachment'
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
  isNoSpillToolName,
  isProtectedToolName,
  isSupersededObservationNotice,
  NO_SPILL_TOOL_PREFIXES,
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

  it('protects GUI observation/browser/cua tools from aged masking and enforces zero disk spill even under aggressive pruning', async () => {
    expect(NO_SPILL_TOOL_PREFIXES).toEqual(['avenlo_observe_', 'avenlo_browser_', 'avenlo_cua_', 'avenlo_readonly_ptc'])
    expect(isNoSpillToolName('avenlo_observe_screen')).toBe(true)
    expect(isNoSpillToolName('avenlo_observe_windows')).toBe(true)
    expect(isNoSpillToolName('avenlo_browser_navigate')).toBe(true)
    expect(isNoSpillToolName('avenlo_cua_click')).toBe(true)
    expect(isNoSpillToolName('avenlo_readonly_ptc')).toBe(true)
    expect(isNoSpillToolName('bash')).toBe(false)

    expect(isProtectedToolName('avenlo_observe_screen', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(true)
    expect(isProtectedToolName('avenlo_browser_navigate', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(true)
    expect(isProtectedToolName('avenlo_cua_click', DEFAULT_PROTECTED_AGED_TOOL_NAMES)).toBe(true)
    expect(isNoSpillToolName('avenlo_readonly_ptc')).toBe(true)

    const explicitSpillDir = mkdtempSync(join(tmpdir(), 'dsh-gui-nospill-'))
    tempDirs.push(explicitSpillDir)
    const beforeAutoSpillDirs = new Set(
      readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tool-spill-')),
    )

    ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 2048,
      headChars: 512,
      tailChars: 512,
      spillDir: 'auto',
      spillMinChars: 1024,
    })

    const session = makeSession('sess-gui-zero-spill')
    const guiPayload = `UIA_SECRET_PASSWORD_12345\n${'N'.repeat(5_000)}\nOCR_TAIL_END`
    appendToolTurn(session, 1, 'avenlo_observe_screen', 'c-obs-1', guiPayload)
    appendToolTurn(session, 2, 'avenlo_browser_navigate', 'c-brw-1', guiPayload)
    appendToolTurn(session, 3, 'avenlo_cua_click', 'c-cua-1', guiPayload)
    appendToolTurn(session, 4, 'read', 'c-r1', 'recent 1')
    appendToolTurn(session, 5, 'read', 'c-r2', 'recent 2')

    // 1. Aged masking protects avenlo_observe_*, avenlo_browser_*, avenlo_cua_* by default.
    const agedDefault = ctx.toolResultPruner.pruneAgedToolResults(session)
    expect(agedDefault.pruned).toEqual([])

    // 2. Even if aged masking is forced with protectedToolNames: [] and explicit spillDir, zero spill files are written.
    const agedForced = ctx.toolResultPruner.pruneAgedToolResults(session, {
      protectedToolNames: [],
      agedThresholdChars: 1500,
      agedHeadChars: 400,
      agedTailChars: 400,
      spillDir: explicitSpillDir,
    })
    expect(agedForced.pruned).toHaveLength(3)
    for (const entry of agedForced.pruned) {
      expect(entry.spillPath).toBeUndefined()
    }
    expect(readdirSync(explicitSpillDir)).toEqual([])

    // 3. Aggressive pruneSession with spillDir: 'auto' trims GUI + avenlo_readonly_ptc in RAM with ZERO spill dirs.
    const sessionAggressive = makeSession('sess-gui-aggressive-prune')
    appendToolTurn(sessionAggressive, 1, 'avenlo_observe_screen', 'c-obs-aggr', 'G'.repeat(8_000))
    appendToolTurn(sessionAggressive, 2, 'avenlo_readonly_ptc', 'c-ptc-aggr', 'R'.repeat(8_000))
    const forcedPrune = ctx.toolResultPruner.pruneSession(sessionAggressive)
    expect(forcedPrune.pruned).toHaveLength(2)
    expect(forcedPrune.pruned[0]?.spillPath).toBeUndefined()
    expect(forcedPrune.pruned[1]?.spillPath).toBeUndefined()

    const replEvent = sessionAggressive.eventAt(forcedPrune.pruned[0]!.replacementSeq)
    const replMsg = replEvent !== undefined ? sessionAggressive.deriveEventMessage(replEvent) : undefined
    const prunedText = replMsg?.role === 'tool' && replMsg.content[0]?.type === 'text'
      ? replMsg.content[0].text
      : ''
    expect(prunedText).toContain(PRUNE_MARKER)
    expect(prunedText).not.toContain('Full tool output saved at:')

    const afterAutoSpillDirs = new Set(
      readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tool-spill-')),
    )
    const createdAutoDirs = [...afterAutoSpillDirs].filter(name => !beforeAutoSpillDirs.has(name))
    expect(createdAutoDirs).toEqual([])
  })

  it('folds superseded observation outputs per target/windowId strictly in RAM while keeping newest 2 verbatim and image blocks intact', async () => {
    const beforeAutoSpillDirs = new Set(
      readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tool-spill-')),
    )

    ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(ToolResultPruner, {
      thresholdChars: 50_000,
      spillDir: 'auto',
      spillMinChars: 512,
    })

    const session = makeSession('sess-fold-obs-ram')
    const appendScreenTurn = (
      turn: number,
      callIdStr: string,
      target: string,
      windowId: string,
      marker: string,
      withImage: boolean,
    ): void => {
      const callId = ToolCallId(callIdStr)
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: `turn ${String(turn)}` }],
        source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      session.append('assistant/message', {
        stream: [],
        turn,
        step: 1,
        message: createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: callId, name: 'avenlo_observe_screen', arguments: JSON.stringify({ target }) }],
          source: { kind: 'model', provider: 'test', model: 'test' },
        }),
      }, { surfaceOp: 'append' })
      session.append('tool/call', { turn, step: 1, callId, name: 'avenlo_observe_screen', arguments: JSON.stringify({ target }) })
      const payload = JSON.stringify({
        target,
        uiTree: { windowId, elementsCompact: [`${marker}|${'U'.repeat(600)}`] },
      })
      session.append('tool/result', {
        turn,
        step: 1,
        message: createToolResultMessage({
          callId,
          content: [
            { type: 'text', text: payload },
            ...(withImage
              ? [{
                type: 'image' as const,
                attachment: {
                  attachmentId: AttachmentId(`sha256:${String(turn).repeat(64).slice(0, 64)}`),
                  name: `shot-${String(turn)}.png`,
                  mediaType: 'image/png' as const,
                  bytes: 128,
                  width: 800,
                  height: 600,
                },
              }]
              : []),
          ],
          isError: false,
        }),
      }, { surfaceOp: 'append' })
    }

    // 4 observations of WeChat (windowId=1001) + 2 observations of Excel (windowId=2002) + 3 avenlo_observe_windows calls
    appendScreenTurn(1, 'wc-1', 'WeChat', '1001', 'WC_OLD_1', true)
    appendScreenTurn(2, 'wc-2', 'WeChat', '1001', 'WC_OLD_2', false)
    appendScreenTurn(3, 'ex-1', 'Excel', '2002', 'EX_KEEP_1', false)
    appendScreenTurn(4, 'wc-3', 'WeChat', '1001', 'WC_KEEP_3', true)
    appendScreenTurn(5, 'ex-2', 'Excel', '2002', 'EX_KEEP_2', false)
    appendScreenTurn(6, 'wc-4', 'WeChat', '1001', 'WC_KEEP_4', true)
    appendToolTurn(session, 7, 'avenlo_observe_windows', 'win-1', JSON.stringify({ windows: [{ title: `W1_${'X'.repeat(500)}` }] }))
    appendToolTurn(session, 8, 'avenlo_observe_windows', 'win-2', JSON.stringify({ windows: [{ title: `W2_${'Y'.repeat(500)}` }] }))
    appendToolTurn(session, 9, 'avenlo_observe_windows', 'win-3', JSON.stringify({ windows: [{ title: `W3_${'Z'.repeat(500)}` }] }))

    const folded = ctx.toolResultPruner.foldSupersededObservationOutputs(session)
    expect(folded.pruned.map(p => p.callId)).toEqual([
      ToolCallId('wc-1'),
      ToolCallId('wc-2'),
      ToolCallId('win-1'),
    ])
    for (const entry of folded.pruned) {
      expect(entry.spillPath).toBeUndefined()
    }

    const derivedByCall = new Map<string, ReturnType<Session['deriveEventMessage']>>()
    for (const seq of session.surface.nodes) {
      const ev = session.eventAt(seq)
      if (ev?.type !== 'tool/result') continue
      const msg = session.deriveEventMessage(ev)
      if (msg?.role === 'tool') derivedByCall.set(msg.source.callId, msg)
    }

    // Folded wc-1 kept its non-text image block intact while replacing text with omission notice.
    const wc1 = derivedByCall.get('wc-1')!
    expect(wc1.content.some(b => b.type === 'text' && isSupersededObservationNotice(b.text))).toBe(true)
    expect(wc1.content.some(b => b.type === 'image')).toBe(true)
    expect(JSON.stringify(wc1.content)).not.toContain('WC_OLD_1')

    // Newest 2 WeChat, both Excel, and newest 2 windows observations remain 100% verbatim.
    expect(JSON.stringify(derivedByCall.get('wc-3'))).toContain('WC_KEEP_3')
    expect(JSON.stringify(derivedByCall.get('wc-4'))).toContain('WC_KEEP_4')
    expect(JSON.stringify(derivedByCall.get('ex-1'))).toContain('EX_KEEP_1')
    expect(JSON.stringify(derivedByCall.get('ex-2'))).toContain('EX_KEEP_2')
    expect(JSON.stringify(derivedByCall.get('win-1'))).not.toContain('W1_')
    expect(JSON.stringify(derivedByCall.get('win-2'))).toContain('W2_')
    expect(JSON.stringify(derivedByCall.get('win-3'))).toContain('W3_')

    // Zero %TEMP%/dsh-tool-spill-* directories created.
    const afterAutoSpillDirs = new Set(
      readdirSync(tmpdir()).filter(name => name.startsWith('dsh-tool-spill-')),
    )
    expect([...afterAutoSpillDirs].filter(name => !beforeAutoSpillDirs.has(name))).toEqual([])
  })
})
