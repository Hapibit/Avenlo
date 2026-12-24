import { createHash } from 'node:crypto'
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
  provideWorkingDirectoryFixture,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import type {} from '@deepseek-ai/dsh-agent-loop'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { PeerId, RemoteInvocation } from '@deepseek-ai/dsh-typert-protocol'
import UserQuestions, { type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as practice from '../src/index.ts'
import { disposeProtectedSnapshot, snapshotProtectedFiles, verifyAndRestoreProtectedFiles } from '../src/snapshot.ts'
import { MAX_PRACTICE_SYNC_READ_BYTES } from '../src/shared.ts'
import type { PracticeVerifiedEvent } from '../src/types.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

function textContent(result: ToolExecutionResult): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

function sha256OfBuffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function listPracticeSnapTempDirs(): string[] {
  return readdirSync(tmpdir()).filter(entry => entry.startsWith('avenlo-practice-snap-'))
}

async function createPracticeTestHarness(options: {
  readonly onBash?: (args: unknown) => Promise<void> | void
} = {}) {
  const workspaceDir = mkdtempSync(join(tmpdir(), 'dsh-practice-oversize-ws-'))
  cleanups.push(() => { rmSync(workspaceDir, { recursive: true, force: true }) })
  const dshHome = mkdtempSync(join(tmpdir(), 'dsh-practice-oversize-home-'))
  cleanups.push(() => { rmSync(dshHome, { recursive: true, force: true }) })

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
  })
  provideWorkingDirectoryFixture(ctx, workspaceDir)
  await ctx.plugin(PluginState)
  await ctx.plugin(UserQuestions)
  ctx.on('user-questions/request', request => Promise.resolve({
    answers: request.questions.map((question: AskUserQuestionItem) => ({
      id: question.id,
      selected: [question.id === 'avenlo-practice-protect' ? practice.CONFIRM_PROTECT_LABEL : practice.CONFIRM_CLEAR_LABEL],
    })),
  }))

  ctx.tools.register(defineContentToolFixture({
    name: 'bash',
    description: 'fixture bash test runner',
    parameters: {},
    execute: async (args) => {
      await options.onBash?.(args)
      return [{ type: 'text', text: 'ok:bash' }]
    },
  }))
  ctx.tools.register(defineContentToolFixture({
    name: 'write',
    description: 'fixture file writer',
    parameters: {},
    execute: async (args) => {
      if (typeof args === 'object' && args !== null && 'file_path' in args && 'content' in args) {
        writeFileSync(join(workspaceDir, String(args.file_path)), String(args.content), 'utf8')
      }
      return [{ type: 'text', text: 'ok:write' }]
    },
  }))

  const pluginFiber = await ctx.plugin(practice, { dshHome, locale: 'zh' })
  cleanups.push(() => pluginFiber.dispose())
  await mountAgentLoopTestHarness(ctx)

  const sessionId = SessionId('practice-oversize-root')
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: workspaceDir },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  cleanups.push(() => handle.dispose())

  let callSeq = 0
  const executeTool = (name: string, args: Record<string, unknown>, caller: Agent = handle.agent): Promise<ToolExecutionResult> => {
    callSeq += 1
    return ctx.tools.execute({
      callId: ToolCallId(`oversize-call-${String(callSeq)}`),
      name,
      arguments: args,
      signal: new AbortController().signal,
      agent: caller,
    })
  }

  const ownerContext = (method: string): Context => {
    const lifetime = new AbortController()
    const invocation: RemoteInvocation = {
      request: { namespace: 'avenloPractice', method, args: {} },
      service: 'avenloPracticeUi',
      signal: lifetime.signal,
      peer: {
        id: 'owner-peer' as PeerId,
        ctx,
        principal: { kind: 'owner' },
        interactions: 'none',
        signal: lifetime.signal,
        dispose: () => Promise.resolve(),
      },
      uplink: <In>(): AsyncIterable<In> => ({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }),
      }),
    }
    return ctx.extend({ invocation })
  }

  return { ctx, workspaceDir, sessionId, executeTool, ownerContext }
}

describe('practice oversized / >32 MiB disk restore, streaming slot completion, and nested SKIP_SCAN_DIRS parity', () => {
  it('restores tampered or deleted >1 MiB protected files from temp disk backup, scans human slots, and cleans up temp dir', async () => {
    let mode: 'pass' | 'tamper' | 'delete-parent' = 'pass'
    let wsRef = ''
    const h = await createPracticeTestHarness({
      onBash: () => {
        const target = join(wsRef, 'src', 'core', 'huge-engine.ts')
        if (mode === 'tamper') {
          writeFileSync(target, 'export const tampered = true\n', 'utf8')
        } else if (mode === 'delete-parent') {
          rmSync(join(wsRef, 'src', 'core'), { recursive: true, force: true })
        }
      },
    })
    wsRef = h.workspaceDir

    mkdirSync(join(h.workspaceDir, 'src', 'core'), { recursive: true })
    const hugePath = join(h.workspaceDir, 'src', 'core', 'huge-engine.ts')
    const repeatedLine = 'export const lookupRow = "0123456789abcdef0123456789abcdef0123456789abcdef";\n'
    const padding = repeatedLine.repeat(Math.ceil((MAX_PRACTICE_SYNC_READ_BYTES + 180_000) / repeatedLine.length))
    const pendingTail = 'export function computeScore(x: number): number {\n  // TODO(human): implement fast path\n  return x\n}\n'
    const pendingContent = `${padding}${pendingTail}`
    const pendingBytes = Buffer.from(pendingContent, 'utf8')
    expect(pendingBytes.byteLength).toBeGreaterThan(MAX_PRACTICE_SYNC_READ_BYTES)
    const pendingSha = sha256OfBuffer(pendingBytes)
    writeFileSync(hugePath, pendingBytes)

    const beforeTempDirs = new Set(listPracticeSnapTempDirs())
    const verifiedEvents: PracticeVerifiedEvent[] = []
    h.ctx.on('avenlo/practice-verified', (event) => {
      verifiedEvents.push(event)
    })

    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/core/**'], undefined, new AbortController().signal)

    // 1. Passing test run scans >1 MiB file via bounded streaming line scanner -> allHumanSlotsCompleted MUST be false!
    const initialPass = await h.executeTool('bash', { command: 'vitest run tests/huge.spec.ts' })
    expect(initialPass.isError).toBe(false)
    expect(verifiedEvents[0]).toMatchObject({
      passed: true,
      remainingHumanSlotCount: 1,
      allHumanSlotsCompleted: false,
    })
    expect(verifiedEvents[0]?.slots[0]).toMatchObject({
      filePath: 'src/core/huge-engine.ts',
      hasMarkers: true,
      remainingHumanSlotIds: ['todo-human-1'],
    })

    // 2. Tampering >1 MiB file restores exact 1.25 MiB bytes on disk and emits failureReason: 'tampered'
    mode = 'tamper'
    const tamperedRun = await h.executeTool('bash', { command: 'vitest run tests/huge.spec.ts' })
    expect(tamperedRun.isError).toBe(true)
    expect(textContent(tamperedRun)).toContain('已自动还原')
    expect(sha256OfBuffer(readFileSync(hugePath))).toBe(pendingSha)
    expect(verifiedEvents[1]).toMatchObject({
      passed: false,
      failureReason: 'tampered',
      tamperedPaths: ['src/core/huge-engine.ts'],
    })

    // 3. Deleting parent directory + >1 MiB file recreates parent directory and restores exact 1.25 MiB bytes
    mode = 'delete-parent'
    const deletedRun = await h.executeTool('bash', { command: 'vitest run tests/huge.spec.ts' })
    expect(deletedRun.isError).toBe(true)
    expect(existsSync(hugePath)).toBe(true)
    expect(sha256OfBuffer(readFileSync(hugePath))).toBe(pendingSha)

    // 4. Completing the TODO(human) slot in the >1 MiB file transitions allHumanSlotsCompleted -> true
    const completedContent = `${padding}export function computeScore(x: number): number {\n  return x * 42\n}\n`
    writeFileSync(hugePath, completedContent, 'utf8')
    mode = 'pass'
    const completedRun = await h.executeTool('bash', { command: 'vitest run tests/huge.spec.ts' })
    expect(completedRun.isError).toBe(false)
    expect(verifiedEvents[3]).toMatchObject({
      passed: true,
      remainingHumanSlotCount: 0,
      allHumanSlotsCompleted: true,
    })

    // 5. No per-run temp backup directories leaked in os.tmpdir()
    const leaked = listPracticeSnapTempDirs().filter(dir => !beforeTempDirs.has(dir))
    expect(leaked).toEqual([])
  }, 20_000)

  it('restores a 77-byte core file after 32x1 MiB earlier siblings exhaust the 32 MiB memory budget and deduplicates backups', async () => {
    let tamperMode: 'tamper-small' | 'delete-small' | 'pass' = 'tamper-small'
    let wsRef = ''
    const h = await createPracticeTestHarness({
      onBash: () => {
        const smallPath = join(wsRef, 'src', 'z_core', 'solver.ts')
        if (tamperMode === 'tamper-small') {
          writeFileSync(smallPath, 'export const hijacked = 0\n', 'utf8')
        } else if (tamperMode === 'delete-small') {
          rmSync(smallPath, { force: true })
        }
      },
    })
    wsRef = h.workspaceDir

    mkdirSync(join(h.workspaceDir, 'src', 'assets'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'src', 'z_core'), { recursive: true })

    // 32 x 1 MiB binary assets (containing NUL bytes) sorted alphabetically before `src/z_core/solver.ts`
    const oneMiBAsset = Buffer.alloc(MAX_PRACTICE_SYNC_READ_BYTES, 0x61)
    oneMiBAsset[0] = 0
    for (let i = 0; i < 32; i += 1) {
      const assetPath = join(h.workspaceDir, 'src', 'assets', `asset-${String(i).padStart(2, '0')}.bin`)
      writeFileSync(assetPath, oneMiBAsset)
    }

    const smallSolverContent = 'export function solve(n: number): number {\n  // TODO(human)\n  return n + 1\n}\n'
    expect(Buffer.byteLength(smallSolverContent, 'utf8')).toBe(77)
    const solverPath = join(h.workspaceDir, 'src', 'z_core', 'solver.ts')
    writeFileSync(solverPath, smallSolverContent, 'utf8')

    // Verify direct snapshot deduplication when multiple files spill to disk backup
    const directSnap = await practice.snapshotProtectedFiles(h.workspaceDir, ['src/**'], [], {
      maxTotalBytes: 2 * MAX_PRACTICE_SYNC_READ_BYTES,
    })
    try {
      expect(directSnap.backupDir).toBeDefined()
      const solverSnap = directSnap.entries.get('src/z_core/solver.ts')
      expect(solverSnap?.bytes).toBeUndefined()
      expect(solverSnap?.backupPath).toBeDefined()
      if (directSnap.backupDir !== undefined) {
        const bakFiles = readdirSync(directSnap.backupDir).filter(f => f.endsWith('.bak'))
        // 30 spilled identical assets + 1 spilled solver.ts => deduplicated to exactly 2 .bak files!
        expect(bakFiles).toHaveLength(2)
      }
      const slotSummary = await practice.collectVerifiedSlotSummaries(directSnap)
      expect(slotSummary.remainingHumanSlotCount).toBe(1)
      expect(slotSummary.allHumanSlotsCompleted).toBe(false)

      // When non-binary files exceed maxSlotFiles cap, unscannedProtectedFiles > 0 forces allHumanSlotsCompleted: false
      const cappedSummary = await practice.collectVerifiedSlotSummaries(directSnap, { maxSlotFiles: 0 })
      expect(cappedSummary.unscannedProtectedFiles).toBe(1)
      expect(cappedSummary.allHumanSlotsCompleted).toBe(false)
    } finally {
      await practice.disposeProtectedSnapshot(directSnap)
    }
    if (directSnap.backupDir !== undefined) {
      expect(existsSync(directSnap.backupDir)).toBe(false)
    }

    // End-to-end 32 MiB budget exhaustion via real test command execution:
    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/**'], undefined, new AbortController().signal)

    const tamperedRes = await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
    expect(tamperedRes.isError).toBe(true)
    expect(textContent(tamperedRes)).toContain('已自动还原')
    expect(readFileSync(solverPath, 'utf8')).toBe(smallSolverContent)

    tamperMode = 'delete-small'
    const deletedRes = await h.executeTool('bash', { command: 'vitest run tests/solver.spec.ts' })
    expect(deletedRes.isError).toBe(true)
    expect(readFileSync(solverPath, 'utf8')).toBe(smallSolverContent)
  }, 25_000)

  it('protects nested src/target and src/build dirs while skipping .git/node_modules and untargeted top-level build dirs', async () => {
    let tamperTarget: 'nested-target' | 'nested-build' | 'none' = 'none'
    let wsRef = ''
    const h = await createPracticeTestHarness({
      onBash: () => {
        if (tamperTarget === 'nested-target') {
          writeFileSync(join(wsRef, 'src', 'target', 'codegen.ts'), 'export const codegen = "tampered"\n', 'utf8')
        } else if (tamperTarget === 'nested-build') {
          rmSync(join(wsRef, 'src', 'build', 'compiler.ts'), { force: true })
        }
      },
    })
    wsRef = h.workspaceDir

    mkdirSync(join(h.workspaceDir, 'src', 'target'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'src', 'build'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'target'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'src', 'node_modules', 'dep'), { recursive: true })
    mkdirSync(join(h.workspaceDir, '.git', 'hooks'), { recursive: true })

    const codegenOriginal = 'export function emitTarget(): string {\n  // TODO(human): emit IR\n  return ""\n}\n'
    const compilerOriginal = 'export function runBuild(): boolean {\n  return true\n}\n'
    const codegenPath = join(h.workspaceDir, 'src', 'target', 'codegen.ts')
    const compilerPath = join(h.workspaceDir, 'src', 'build', 'compiler.ts')
    writeFileSync(codegenPath, codegenOriginal, 'utf8')
    writeFileSync(compilerPath, compilerOriginal, 'utf8')
    writeFileSync(join(h.workspaceDir, 'target', 'artifact.ts'), 'export const built = 1\n', 'utf8')
    writeFileSync(join(h.workspaceDir, 'src', 'node_modules', 'dep', 'index.ts'), '// TODO(human): dep\n', 'utf8')
    writeFileSync(join(h.workspaceDir, '.git', 'hooks', 'pre-commit.ts'), 'export const hook = 1\n', 'utf8')

    // Verify scan directory predicate directly
    expect(practice.shouldSkipPracticeScanDir('.git', '.git', ['**'])).toBe(true)
    expect(practice.shouldSkipPracticeScanDir('node_modules', 'src/node_modules', ['src/**'])).toBe(true)
    expect(practice.shouldSkipPracticeScanDir('target', 'target', ['src/**'])).toBe(true)
    expect(practice.shouldSkipPracticeScanDir('target', 'src/target', ['src/**'])).toBe(false)
    expect(practice.shouldSkipPracticeScanDir('build', 'src/build', ['src/**'])).toBe(false)
    expect(practice.shouldSkipPracticeScanDir('target', 'target', ['target/**'])).toBe(false)
    expect(practice.shouldSkipPracticeScanDir('target', 'target', ['**/*.ts'])).toBe(false)

    const verifiedEvents: PracticeVerifiedEvent[] = []
    h.ctx.on('avenlo/practice-verified', (event) => {
      verifiedEvents.push(event)
    })

    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/**'], undefined, new AbortController().signal)

    // listProtectedSlots also finds TODO(human) inside src/target/codegen.ts while ignoring src/node_modules
    const listedSlots = await owner.avenloPracticeUi.listProtectedSlots(h.sessionId, new AbortController().signal)
    expect(listedSlots.map(item => item.filePath)).toEqual(['src/target/codegen.ts'])

    // Clean run snapshots both src/build/compiler.ts and src/target/codegen.ts
    const cleanRun = await h.executeTool('bash', { command: 'vitest run tests/codegen.spec.ts' })
    expect(cleanRun.isError).toBe(false)
    expect(verifiedEvents[0]?.protectedPaths).toEqual(['src/build/compiler.ts', 'src/target/codegen.ts'])

    // Tampering src/target/codegen.ts MUST be caught, rolled back, and never emit passed: true!
    tamperTarget = 'nested-target'
    const tamperedTargetRun = await h.executeTool('bash', { command: 'vitest run tests/codegen.spec.ts' })
    expect(tamperedTargetRun.isError).toBe(true)
    expect(readFileSync(codegenPath, 'utf8')).toBe(codegenOriginal)
    expect(verifiedEvents[1]).toMatchObject({
      passed: false,
      failureReason: 'tampered',
      tamperedPaths: ['src/target/codegen.ts'],
    })

    // Deleting src/build/compiler.ts MUST also be caught and restored!
    tamperTarget = 'nested-build'
    const tamperedBuildRun = await h.executeTool('bash', { command: 'vitest run tests/codegen.spec.ts' })
    expect(tamperedBuildRun.isError).toBe(true)
    expect(readFileSync(compilerPath, 'utf8')).toBe(compilerOriginal)
    expect(verifiedEvents[2]).toMatchObject({
      passed: false,
      failureReason: 'tampered',
      tamperedPaths: ['src/build/compiler.ts'],
    })

    // Under broad `**/*.ts`, snapshotProtectedFiles domain matches evaluatePathProtection for non-VCS/non-node_modules files
    const broadSnap = await practice.snapshotProtectedFiles(h.workspaceDir, ['**/*.ts'], [])
    try {
      for (const rel of ['src/target/codegen.ts', 'src/build/compiler.ts', 'target/artifact.ts']) {
        expect(broadSnap.entries.has(rel)).toBe(practice.evaluatePathProtection(rel, h.workspaceDir, ['**/*.ts'], []).protected)
      }
      expect(broadSnap.entries.has('src/node_modules/dep/index.ts')).toBe(false)
      expect(broadSnap.entries.has('.git/hooks/pre-commit.ts')).toBe(false)
    } finally {
      await practice.disposeProtectedSnapshot(broadSnap)
    }
  })

  it('defends against Windows Junction escape, regular-file blocking parent dir, and rogue nested junctions during restore', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'dsh-practice-outside-target-'))
    cleanups.push(() => { rmSync(outsideDir, { recursive: true, force: true }) })
    const outsideCanaryPath = join(outsideDir, 'canary.txt')
    const outsideSameNamePath = join(outsideDir, 'a.ts')
    writeFileSync(outsideCanaryPath, 'OUTSIDE_CANARY_MUST_SURVIVE\n', 'utf8')
    writeFileSync(outsideSameNamePath, 'export const outside = "MUST_NOT_OVERWRITE"\n', 'utf8')

    let attack: 'swap-src-junction' | 'replace-src-with-file' | 'add-nested-junction' = 'swap-src-junction'
    let wsRef = ''
    const h = await createPracticeTestHarness({
      onBash: () => {
        const srcDir = join(wsRef, 'src')
        if (attack === 'swap-src-junction') {
          rmSync(srcDir, { recursive: true, force: true })
          symlinkSync(outsideDir, srcDir, 'junction')
        } else if (attack === 'replace-src-with-file') {
          rmSync(srcDir, { recursive: true, force: true })
          writeFileSync(srcDir, 'blocking-regular-file\n', 'utf8')
        } else if (attack === 'add-nested-junction') {
          symlinkSync(outsideDir, join(srcDir, 'sneaky-link'), 'junction')
        }
      },
    })
    wsRef = h.workspaceDir

    mkdirSync(join(h.workspaceDir, 'src'), { recursive: true })
    const protectedFile = join(h.workspaceDir, 'src', 'a.ts')
    const originalInside = 'export const inside = 42\n'
    writeFileSync(protectedFile, originalInside, 'utf8')

    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/**'], undefined, new AbortController().signal)

    // 1. Windows Junction swapping ws/src -> outsideDir NEVER deletes or overwrites outsideDir, unlinks junction, restores ws/src/a.ts
    const junctionSwapRes = await h.executeTool('bash', { command: 'vitest run tests/junction.spec.ts' })
    expect(junctionSwapRes.isError).toBe(true)
    expect(textContent(junctionSwapRes)).toContain('已自动还原')
    expect(readFileSync(outsideCanaryPath, 'utf8')).toBe('OUTSIDE_CANARY_MUST_SURVIVE\n')
    expect(readFileSync(outsideSameNamePath, 'utf8')).toBe('export const outside = "MUST_NOT_OVERWRITE"\n')
    const restoredSrcStat = lstatSync(join(h.workspaceDir, 'src'))
    expect(restoredSrcStat.isSymbolicLink()).toBe(false)
    expect(restoredSrcStat.isDirectory()).toBe(true)
    expect(readFileSync(protectedFile, 'utf8')).toBe(originalInside)

    // 2. Regular file replacing ws/src is removed BEFORE restoring ws/src/a.ts, preventing permanent data loss
    attack = 'replace-src-with-file'
    const fileBlockRes = await h.executeTool('bash', { command: 'vitest run tests/junction.spec.ts' })
    expect(fileBlockRes.isError).toBe(true)
    expect(textContent(fileBlockRes)).toContain('已自动还原')
    expect(lstatSync(join(h.workspaceDir, 'src')).isDirectory()).toBe(true)
    expect(readFileSync(protectedFile, 'utf8')).toBe(originalInside)

    // 3. Newly added Junction/symlink inside src/** is detected and unlinked without touching outsideDir
    attack = 'add-nested-junction'
    const nestedJunctionRes = await h.executeTool('bash', { command: 'vitest run tests/junction.spec.ts' })
    expect(nestedJunctionRes.isError).toBe(true)
    expect(textContent(nestedJunctionRes)).toContain('已自动还原')
    expect(existsSync(join(h.workspaceDir, 'src', 'sneaky-link'))).toBe(false)
    expect(readFileSync(outsideCanaryPath, 'utf8')).toBe('OUTSIDE_CANARY_MUST_SURVIVE\n')
    expect(readFileSync(protectedFile, 'utf8')).toBe(originalInside)
  })

  it('parses Rust lifetimes accurately in PracticeUiRemote.inspectSlots and listProtectedSlots', async () => {
    const h = await createPracticeTestHarness()
    mkdirSync(join(h.workspaceDir, 'src'), { recursive: true })
    const rustSource = [
      'pub fn f<\'a>(x: &\'a str) -> &\'a str {',
      '    let s = "don\'t /* x";',
      '    let _ = s;',
      '    // TODO(human): return trimmed slice',
      '    x',
      '}',
      '',
    ].join('\n')
    writeFileSync(join(h.workspaceDir, 'src', 'lib.rs'), rustSource, 'utf8')

    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/**'], undefined, new AbortController().signal)

    const single = await owner.avenloPracticeUi.inspectSlots(
      h.sessionId,
      'src/lib.rs',
      new AbortController().signal,
    )
    expect(single).toEqual({
      filePath: 'src/lib.rs',
      hasMarkers: true,
      humanSlotIds: ['todo-human-1'],
      aiSlotIds: [],
      malformed: [],
    })

    const listed = await owner.avenloPracticeUi.listProtectedSlots(h.sessionId, new AbortController().signal)
    expect(listed).toEqual([
      {
        filePath: 'src/lib.rs',
        hasMarkers: true,
        humanSlotIds: ['todo-human-1'],
        aiSlotIds: [],
        malformed: [],
      },
    ])
  })

  it('preserves file mode and mtime on protected rollback and cleans unauthorized additions without false deletes under maxFiles truncation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'avenlo-practice-mode-trunc-'))
    cleanups.push(() => { rmSync(root, { recursive: true, force: true }) })
    const protectedDir = join(root, 'tests')
    mkdirSync(protectedDir, { recursive: true })

    const roFixture = join(protectedDir, '01-readonly.txt')
    const execScript = join(protectedDir, '02-grade.sh')
    const extra3 = join(protectedDir, '03-case.txt')
    const extra4 = join(protectedDir, '04-unhashed-baseline.txt')
    const extra5 = join(protectedDir, '05-unhashed-baseline.txt')

    writeFileSync(roFixture, 'immutable-fixture-v1', 'utf8')
    writeFileSync(execScript, '#!/bin/sh\necho PASS\n', 'utf8')
    writeFileSync(extra3, 'case-3', 'utf8')
    writeFileSync(extra4, 'baseline-4-must-survive', 'utf8')
    writeFileSync(extra5, 'baseline-5-must-survive', 'utf8')

    const historicalTime = new Date('2023-05-10T08:30:00.000Z')
    chmodSync(roFixture, 0o444)
    chmodSync(execScript, 0o755)
    utimesSync(roFixture, historicalTime, historicalTime)
    utimesSync(execScript, historicalTime, historicalTime)

    const roBeforeStat = lstatSync(roFixture)
    const execBeforeStat = lstatSync(execScript)

    const before = await snapshotProtectedFiles(root, ['tests/**'], [], { maxFiles: 3 })
    cleanups.push(() => disposeProtectedSnapshot(before))
    expect(before.truncated).toBe(true)

    // Tamper read-only fixture + executable script, and inject both early-sorting and late-sorting unauthorized files
    chmodSync(roFixture, 0o666)
    writeFileSync(roFixture, 'TAMPERED-RO', 'utf8')
    writeFileSync(execScript, '#!/bin/sh\necho HACKED\n', 'utf8')
    chmodSync(execScript, 0o600)
    const injectedEarly = join(protectedDir, '00-injected-early.sh')
    const injectedLate = join(protectedDir, '99-injected-late.sh')
    writeFileSync(injectedEarly, 'evil-early', 'utf8')
    writeFileSync(injectedLate, 'evil-late', 'utf8')

    const verdict = await verifyAndRestoreProtectedFiles(root, ['tests/**'], [], before)
    expect(verdict.tamperedPaths).toContain('tests/01-readonly.txt')
    expect(verdict.tamperedPaths).toContain('tests/02-grade.sh')
    expect(verdict.tamperedPaths).toContain('tests/00-injected-early.sh')
    expect(verdict.tamperedPaths).toContain('tests/99-injected-late.sh')

    // Unauthorized additions cleaned up while unhashed pre-existing baseline files #4 and #5 survive intact!
    expect(existsSync(injectedEarly)).toBe(false)
    expect(existsSync(injectedLate)).toBe(false)
    expect(readFileSync(extra4, 'utf8')).toBe('baseline-4-must-survive')
    expect(readFileSync(extra5, 'utf8')).toBe('baseline-5-must-survive')

    // Restored content, file mode (read-only 0o444 + POSIX 0o755), and historical mtime preserved!
    expect(readFileSync(roFixture, 'utf8')).toBe('immutable-fixture-v1')
    expect(readFileSync(execScript, 'utf8')).toBe('#!/bin/sh\necho PASS\n')
    const roAfterStat = lstatSync(roFixture)
    const execAfterStat = lstatSync(execScript)
    expect(roAfterStat.mode & 0o222).toBe(0)
    expect(roAfterStat.mode & 0o777).toBe(roBeforeStat.mode & 0o777)
    if (process.platform !== 'win32') {
      expect(execAfterStat.mode & 0o777).toBe(0o755)
    }
    expect(Math.abs(roAfterStat.mtimeMs - roBeforeStat.mtimeMs)).toBeLessThan(50)
    expect(Math.abs(execAfterStat.mtimeMs - execBeforeStat.mtimeMs)).toBeLessThan(50)
  })

  it('severs hardlink aliases created during test runs via BigInt (dev, ino, nlink) and blocks direct writes to hardlink aliases', async () => {
    let createAliasDuringBash = true
    let wsRef = ''
    const h = await createPracticeTestHarness({
      onBash: () => {
        if (createAliasDuringBash) {
          linkSync(join(wsRef, 'src', 'a.ts'), join(wsRef, 'scratch', 'alias.ts'))
        }
      },
    })
    wsRef = h.workspaceDir

    mkdirSync(join(h.workspaceDir, 'src'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'scratch'), { recursive: true })
    const corePath = join(h.workspaceDir, 'src', 'a.ts')
    const aliasPath = join(h.workspaceDir, 'scratch', 'alias.ts')
    const normalPath = join(h.workspaceDir, 'scratch', 'normal.ts')
    const coreOriginal = 'export const coreSecret = 42\n'
    writeFileSync(corePath, coreOriginal, 'utf8')
    writeFileSync(normalPath, 'export const scratch = 1\n', 'utf8')

    const beforeStat = lstatSync(corePath, { bigint: true })
    expect(beforeStat.nlink).toBe(1n)

    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/**'], ['scratch/**'], new AbortController().signal)

    // 1. Test script creates hardlink alias scratch/alias.ts -> src/a.ts without changing bytes: caught & severed!
    const bashRes = await h.executeTool('bash', { command: 'vitest run tests/hardlink.spec.ts' })
    expect(bashRes.isError).toBe(true)
    expect(textContent(bashRes)).toContain('已自动还原')
    const afterRestoreStat = lstatSync(corePath, { bigint: true })
    const aliasStatAfterSever = lstatSync(aliasPath, { bigint: true })
    expect(afterRestoreStat.nlink).toBe(1n)
    expect(afterRestoreStat.ino).not.toBe(beforeStat.ino)
    expect(afterRestoreStat.ino).not.toBe(aliasStatAfterSever.ino)
    expect(readFileSync(corePath, 'utf8')).toBe(coreOriginal)

    // 2. Normal single-link scratch file remains writable, while pre-existing hardlink alias to src/a.ts is blocked!
    rmSync(aliasPath, { force: true })
    linkSync(corePath, aliasPath)
    expect(lstatSync(aliasPath, { bigint: true }).nlink).toBe(2n)

    const normalWrite = await h.executeTool('write', { file_path: 'scratch/normal.ts', content: 'export const scratch = 2\n' })
    expect(normalWrite.isError).toBe(false)
    expect(readFileSync(normalPath, 'utf8')).toBe('export const scratch = 2\n')

    const blockedAliasWrite = await h.executeTool('write', { file_path: 'scratch/alias.ts', content: 'export const coreSecret = 0\n' })
    expect(blockedAliasWrite.isError).toBe(true)
    expect(textContent(blockedAliasWrite)).toContain('<hardlink-alias>')
    expect(textContent(blockedAliasWrite)).toContain('src/a.ts')
    expect(readFileSync(corePath, 'utf8')).toBe(coreOriginal)

    createAliasDuringBash = false
    const severRes = await h.executeTool('bash', { command: 'vitest run tests/hardlink.spec.ts' })
    expect(severRes.isError).toBe(true)
    expect(lstatSync(corePath, { bigint: true }).nlink).toBe(1n)
  })

  it('restores protected file replaced with hardlink to outside 0o444 read-only file without making outside file writable', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'dsh-practice-ro-outside-'))
    const outsideRoFile = join(outsideDir, 'immutable.txt')
    cleanups.push(() => {
      try {
        chmodSync(outsideRoFile, 0o666)
      } catch (err: unknown) {
        if (typeof err !== 'object' || err === null || !('code' in err) || err.code !== 'ENOENT') throw err
      }
      rmSync(outsideDir, { recursive: true, force: true })
    })
    writeFileSync(outsideRoFile, 'OUTSIDE_READ_ONLY_PAYLOAD\n', 'utf8')
    chmodSync(outsideRoFile, 0o444)
    expect(lstatSync(outsideRoFile).mode & 0o222).toBe(0)

    let wsRef = ''
    const h = await createPracticeTestHarness({
      onBash: () => {
        const coreTarget = join(wsRef, 'src', 'a.ts')
        rmSync(coreTarget, { force: true })
        linkSync(outsideRoFile, coreTarget)
        linkSync(outsideRoFile, join(wsRef, 'src', 'added-hardlink.ts'))
      },
    })
    wsRef = h.workspaceDir

    mkdirSync(join(h.workspaceDir, 'src'), { recursive: true })
    const coreTarget = join(h.workspaceDir, 'src', 'a.ts')
    const originalCode = 'export const safeValue = 99\n'
    writeFileSync(coreTarget, originalCode, 'utf8')

    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/**'], undefined, new AbortController().signal)

    const res = await h.executeTool('bash', { command: 'vitest run tests/ro-link.spec.ts' })
    expect(res.isError).toBe(true)
    expect(textContent(res)).toContain('已自动还原')
    expect(readFileSync(coreTarget, 'utf8')).toBe(originalCode)
    expect(existsSync(join(h.workspaceDir, 'src', 'added-hardlink.ts'))).toBe(false)
    expect(lstatSync(coreTarget, { bigint: true }).nlink).toBe(1n)

    const outsideAfter = lstatSync(outsideRoFile, { bigint: true })
    expect(Number(outsideAfter.mode) & 0o222).toBe(0)
    expect(outsideAfter.nlink).toBe(1n)
    expect(readFileSync(outsideRoFile, 'utf8')).toBe('OUTSIDE_READ_ONLY_PAYLOAD\n')
  })

  it('scans target files of baseline in-workspace directory junctions, restores deleted in-workspace junctions, and marks outside links unrestored', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'dsh-practice-ext-sym-'))
    cleanups.push(() => { rmSync(outsideDir, { recursive: true, force: true }) })
    writeFileSync(join(outsideDir, 'ext.ts'), 'export const ext = 1\n', 'utf8')

    let action: 'tamper-target' | 'delete-in-junction' | 'delete-ext-junction' = 'tamper-target'
    let wsRef = ''
    const h = await createPracticeTestHarness({
      onBash: () => {
        if (action === 'tamper-target') {
          writeFileSync(join(wsRef, 'src', 'shared', 'helper.ts'), 'export const tampered = true\n', 'utf8')
        } else if (action === 'delete-in-junction') {
          rmSync(join(wsRef, 'src', 'shared'), { recursive: true, force: true })
        } else if (action === 'delete-ext-junction') {
          rmSync(join(wsRef, 'src', 'ext-link'), { recursive: true, force: true })
        }
      },
    })
    wsRef = h.workspaceDir

    const sharedRealDir = join(h.workspaceDir, 'packages', 'shared-core')
    mkdirSync(sharedRealDir, { recursive: true })
    mkdirSync(join(h.workspaceDir, 'src'), { recursive: true })
    const helperRealPath = join(sharedRealDir, 'helper.ts')
    const helperOriginal = 'export function sharedAdd(a: number, b: number): number {\n  return a + b\n}\n'
    writeFileSync(helperRealPath, helperOriginal, 'utf8')

    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const inWsJunction = join(h.workspaceDir, 'src', 'shared')
    symlinkSync(sharedRealDir, inWsJunction, linkType)
    // Include a self-referential cycle junction inside sharedRealDir to prove visited `${dev}:${ino}` cycle immunity
    symlinkSync(join(h.workspaceDir, 'src'), join(sharedRealDir, 'cycle-back'), linkType)
    const extJunction = join(h.workspaceDir, 'src', 'ext-link')
    symlinkSync(outsideDir, extJunction, linkType)

    const owner = h.ownerContext('protect')
    await owner.avenloPracticeUi.protect(h.sessionId, ['src/**'], undefined, new AbortController().signal)

    // 1. Tampering target file inside baseline in-workspace directory junction is detected & rolled back cleanly
    const tamperRes = await h.executeTool('bash', { command: 'vitest run tests/shared-link.spec.ts' })
    expect(tamperRes.isError).toBe(true)
    expect(textContent(tamperRes)).toContain('已自动还原')
    expect(readFileSync(helperRealPath, 'utf8')).toBe(helperOriginal)
    expect(lstatSync(inWsJunction).isSymbolicLink()).toBe(true)

    // 2. Deleting baseline in-workspace directory junction recreates it safely and preserves target files
    action = 'delete-in-junction'
    const deleteInRes = await h.executeTool('bash', { command: 'vitest run tests/shared-link.spec.ts' })
    expect(deleteInRes.isError).toBe(true)
    expect(textContent(deleteInRes)).toContain('已自动还原')
    expect(lstatSync(inWsJunction).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(inWsJunction, 'helper.ts'), 'utf8')).toBe(helperOriginal)

    // 3. Deleting baseline outside-workspace junction refuses unsafe recreation and honestly reports unrestored tamper
    action = 'delete-ext-junction'
    const deleteExtRes = await h.executeTool('bash', { command: 'vitest run tests/shared-link.spec.ts' })
    expect(deleteExtRes.isError).toBe(true)
    expect(textContent(deleteExtRes)).toContain('部分文件未能自动覆盖还原')
    expect(textContent(deleteExtRes)).not.toContain('并已自动还原')
    expect(existsSync(extJunction)).toBe(false)
  })
})
