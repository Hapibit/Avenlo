import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import UserQuestions, { type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { PracticeBoundaryStore } from '../src/store.ts'
import { MAX_PRACTICE_SYNC_READ_BYTES } from '../src/shared.ts'
import { reconstructCandidateContent } from '../src/tools-patch.ts'
import { PracticeBoundaryController, PracticeStateRegistry } from '../src/tools.ts'
import { CONFIRM_PROTECT_LABEL } from '../src/types.ts'

const fsMockState = vi.hoisted(() => ({
  readFailures: [] as Array<{ readonly pathPart: string; readonly code: string }>,
  renameFailures: [] as Array<{ readonly pathPart: string; readonly code: string }>,
  readCalls: [] as string[],
  renameCalls: [] as string[],
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: ((path: Parameters<typeof actual.readFileSync>[0], options?: Parameters<typeof actual.readFileSync>[1]) => {
      const pathStr = String(path)
      fsMockState.readCalls.push(pathStr)
      const idx = fsMockState.readFailures.findIndex(item => pathStr.includes(item.pathPart))
      if (idx >= 0) {
        const [failure] = fsMockState.readFailures.splice(idx, 1)
        if (failure !== undefined) {
          throw Object.assign(new Error(`${failure.code}: transient read lock`), { code: failure.code })
        }
      }
      return actual.readFileSync(path, options as never)
    }) as typeof actual.readFileSync,
    renameSync: (oldPath: Parameters<typeof actual.renameSync>[0], newPath: Parameters<typeof actual.renameSync>[1]) => {
      const newStr = String(newPath)
      fsMockState.renameCalls.push(newStr)
      const idx = fsMockState.renameFailures.findIndex(item => newStr.includes(item.pathPart))
      if (idx >= 0) {
        const [failure] = fsMockState.renameFailures.splice(idx, 1)
        if (failure !== undefined) {
          throw Object.assign(new Error(`${failure.code}: transient rename lock`), { code: failure.code })
        }
      }
      actual.renameSync(oldPath, newPath)
    },
  }
})

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  fsMockState.readFailures.length = 0
  fsMockState.renameFailures.length = 0
  fsMockState.readCalls.length = 0
  fsMockState.renameCalls.length = 0
  vi.restoreAllMocks()
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

describe('practice win32 sync I/O lock retries and bounded file read caps', () => {
  it('retries transient Windows EBUSY/EPERM/EACCES on loadSync read and writeAtomicSync rename without failing closed', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const home = mkdtempSync(join(tmpdir(), 'dsh-practice-win32-retry-'))
    cleanups.push(() => { rmSync(home, { recursive: true, force: true }) })

    const store = new PracticeBoundaryStore(home)
    const sid = SessionId('win32-sync-retry-session')
    await store.write({
      sessionId: sid,
      mode: 'protected-core',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['tests/**'],
      updatedAt: '2026-12-17T00:00:00.000Z',
    })

    // 1. Transient EBUSY -> EPERM -> EACCES on readFileSync must recover cleanly without failClosedBoundary
    fsMockState.readFailures.push(
      { pathPart: `${sid}.json`, code: 'EBUSY' },
      { pathPart: `${sid}.json`, code: 'EPERM' },
      { pathPart: `${sid}.json`, code: 'EACCES' },
    )
    const loaded = store.loadSync(sid)
    expect(loaded.corrupt).toBe(false)
    expect(loaded.state).toMatchObject({
      sessionId: sid,
      mode: 'protected-core',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['tests/**'],
    })

    // 2. Persistent read lock exceeding retry budget degrades cleanly to failClosedBoundary
    fsMockState.readFailures.push(
      ...Array.from({ length: 6 }, () => ({ pathPart: `${sid}.json`, code: 'EBUSY' })),
    )
    const exhausted = store.loadSync(sid)
    expect(exhausted.corrupt).toBe(true)
    expect(exhausted.state.protectedGlobs).toEqual(['**'])

    // 3. Corrupt file rewrite invokes writeAtomicSync -> transient Windows renameSync locks retry cleanly
    const corruptSid = SessionId('win32-corrupt-rename-session')
    const corruptFile = store.filePathFor(corruptSid)
    writeFileSync(corruptFile, '{broken-json', 'utf8')
    fsMockState.renameFailures.push(
      { pathPart: `${corruptSid}.corrupt.`, code: 'EACCES' },
      { pathPart: `${corruptSid}.json`, code: 'EBUSY' },
      { pathPart: `${corruptSid}.json`, code: 'EPERM' },
      { pathPart: `${corruptSid}.json`, code: 'EACCES' },
    )
    const repaired = store.loadSync(corruptSid)
    expect(repaired.corrupt).toBe(true)
    expect(repaired.backupPath).toBeTruthy()
    const reloaded = store.loadSync(corruptSid)
    expect(reloaded.corrupt).toBe(false)
    expect(reloaded.state.protectedGlobs).toEqual(['**'])
    const practiceDir = join(home, 'avenlo', 'practice')
    expect(readdirSync(practiceDir).filter(name => name.includes('.tmp'))).toEqual([])
  })

  it('rejects oversized files (> 1 MiB) before calling readFileSync in reconstructCandidateContent and matchesHandoffSymbolHint', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dsh-practice-sizecap-ws-'))
    const home = mkdtempSync(join(tmpdir(), 'dsh-practice-sizecap-home-'))
    cleanups.push(() => { rmSync(ws, { recursive: true, force: true }) })
    cleanups.push(() => { rmSync(home, { recursive: true, force: true }) })

    mkdirSync(join(ws, 'src', 'core'), { recursive: true })
    const hugePath = join(ws, 'src', 'core', 'huge.ts')
    writeFileSync(hugePath, 'a'.repeat(MAX_PRACTICE_SYNC_READ_BYTES + 1), 'utf8')
    const normalPath = join(ws, 'src', 'core', 'small.ts')
    writeFileSync(normalPath, 'export function giantTargetSymbol() { return 1 }\n', 'utf8')

    // 1. reconstructCandidateContent must fail closed without reading huge file into memory
    fsMockState.readCalls.length = 0
    const candidate = reconstructCandidateContent('edit', { old_string: 'a', new_string: 'b' }, hugePath)
    expect(candidate).toEqual({ known: false })
    expect(fsMockState.readCalls.filter(call => call.includes('huge.ts'))).toEqual([])

    // 2. matchesHandoffSymbolHint must return false without reading huge file into memory (while small file matches)
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map((question: AskUserQuestionItem) => ({
        id: question.id,
        selected: [CONFIRM_PROTECT_LABEL],
      })),
    }))
    const states = new PracticeStateRegistry(ctx)
    cleanups.push(() => states.dispose())
    const store = new PracticeBoundaryStore(home)
    const controller = new PracticeBoundaryController(ctx, states, store)
    cleanups.push(() => { controller.dispose() })
    await mountAgentLoopTestHarness(ctx)
    const sid = SessionId('sizecap-handoff-session')
    const created = await ctx.agents.create({
      sessionId: sid,
      meta: { cwd: ws },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    await controller.protect(created.agent, { protectedGlobs: ['src/core/**'] }, new AbortController().signal)

    const handoffMsg = createUserMessage({
      source: { kind: 'user', rpcId: 'rpc-sizecap-symbol' },
      content: [{ type: 'text', text: '请直接帮我写完 giantTargetSymbol' }],
    })
    const handoffEvent = created.agent.session.append('user/message', handoffMsg, { surfaceOp: 'append' })
    controller.onSessionEvent(created.agent.session, handoffEvent)

    expect(controller.isProtectedTargetAllowedByTurnLease(sid, 'src/core/small.ts', normalPath)).toBe(true)

    fsMockState.readCalls.length = 0
    expect(controller.isProtectedTargetAllowedByTurnLease(sid, 'src/core/huge.ts', hugePath)).toBe(false)
    expect(fsMockState.readCalls.filter(call => call.includes('huge.ts'))).toEqual([])
  })
})
