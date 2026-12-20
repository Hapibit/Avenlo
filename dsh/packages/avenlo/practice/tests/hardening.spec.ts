import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
  provideWorkingDirectoryFixture,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import { SessionId } from '@deepseek-ai/dsh-session'
import { renderContextSnapshot } from '@deepseek-ai/dsh-system-prompt'
import { defineContentToolFixture, type ToolExecutionResult, type ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import UserQuestions, { UserQuestionError, type AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as practice from '../src/index.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

function textContent(result: ToolExecutionResult): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
}

interface HardeningHarnessOptions {
  readonly workspaceRoot?: string
  readonly dshHome?: string
  readonly useEnvDshHome?: boolean
  readonly locale?: 'zh' | 'en'
  readonly withUserQuestions?: boolean
  readonly sessionId?: string
  readonly ptcMode?: boolean
  readonly beforeRawSettlement?: () => Promise<void>
}

async function createHardeningHarness(options: HardeningHarnessOptions = {}) {
  const workspaceDir = options.workspaceRoot ?? mkdtempSync(join(tmpdir(), 'dsh-practice-ws-'))
  if (options.workspaceRoot === undefined) {
    cleanups.push(() => { rmSync(workspaceDir, { recursive: true, force: true }) })
  }
  const dshHome = options.dshHome ?? mkdtempSync(join(tmpdir(), 'dsh-practice-home-'))
  if (options.dshHome === undefined) {
    cleanups.push(() => { rmSync(dshHome, { recursive: true, force: true }) })
  }

  let restoreEnv: (() => void) | undefined
  if (options.useEnvDshHome === true) {
    const previous = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
    restoreEnv = () => {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
    cleanups.push(restoreEnv)
  }

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false },
    ...options.ptcMode === true ? { tools: { mode: 'ptc' } } : {},
  })
  const executedCalls: Array<{ readonly tool: string; readonly args: unknown }> = []
  if (options.ptcMode === true) {
    ctx.provide('ptcRuntime')
    ctx.set('ptcRuntime', {
      language: 'typescript',
      programFormat: 'function-body',
      isolation: 'fake',
      resolve: (request: Record<string, unknown>) => ({ ...request, cwd: workspaceDir, timeoutMs: 120_000 }),
      run: async (request: { program: string; bindings: Array<{ functions: Record<string, (args: unknown) => Promise<unknown>> }> }) => {
        executedCalls.push({ tool: 'run_code', args: { code: request.program } })
        if (request.program.includes('tools.read')) {
          const readFn = request.bindings[0]?.functions.read
          if (readFn !== undefined) await readFn({ file_path: 'tests/algorithm.spec.ts' })
        }
        return { logs: [], value: 'ok:run_code' }
      },
      release: () => Promise.resolve(),
    } as never)
  }
  provideWorkingDirectoryFixture(ctx, workspaceDir)
  await ctx.plugin(PluginState)

  let approveUserClear = false
  if (options.withUserQuestions !== false) {
    await ctx.plugin(UserQuestions)
    ctx.on('user-questions/request', (request) => {
      if (!approveUserClear && request.questions.some(question => question.id !== 'avenlo-practice-protect')) {
        return Promise.reject(new UserQuestionError('declined', 'ASK_CANCELLED'))
      }
      return Promise.resolve({
        answers: request.questions.map((question: AskUserQuestionItem) => ({
          id: question.id,
          selected: [question.id === 'avenlo-practice-protect' ? practice.CONFIRM_PROTECT_LABEL : practice.CONFIRM_CLEAR_LABEL],
        })),
      })
    })
  }

  const fixtureTools = [
    'write',
    'edit',
    'rename_file',
    'move_file',
    'bash',
    'pwsh',
    'persistent_shell',
    'terminal_send',
    'read',
  ]
  for (const toolName of fixtureTools) {
    ctx.tools.register(defineContentToolFixture({
      name: toolName,
      description: `fixture ${toolName}`,
      ...toolName === 'read' ? { planAccess: 'read' as const } : {},
      parameters: {},
      execute: (args) => {
        executedCalls.push({ tool: toolName, args })
        if (toolName === 'bash' && options.beforeRawSettlement !== undefined) {
          return options.beforeRawSettlement().then(() => [{ type: 'text' as const, text: `ok:${toolName}` }])
        }
        return Promise.resolve([{ type: 'text', text: `ok:${toolName}` }])
      },
    }))
  }

  const pluginFiber = await ctx.plugin(practice, {
    ...options.useEnvDshHome === true ? {} : { dshHome },
    ...options.locale === undefined ? {} : { locale: options.locale },
  })
  await mountAgentLoopTestHarness(ctx)

  const sessionId = SessionId(options.sessionId ?? 'practice-hardening-root')
  const handle = await ctx.agents.create({
    sessionId,
    meta: { cwd: workspaceDir },
    agentOptions: { provider: 'mock', model: 'mock' },
  })

  let counter = 0
  const executeTool = (name: string, args: Record<string, unknown> = {}, caller: Agent = handle.agent) =>
    ctx.tools.execute({
      name,
      callId: ToolCallId(`hardening-call-${String(++counter)}`),
      arguments: args,
      agent: caller,
      signal: new AbortController().signal,
    })

  return {
    ctx,
    workspaceDir,
    dshHome,
    agent: handle.agent,
    pluginFiber,
    executedCalls,
    setApproveClear: (value: boolean) => { approveUserClear = value },
    executeTool,
  }
}

describe('@deepseek-ai/dsh-avenlo-practice hardening', () => {
  it('rejects commands from an unverified process provider while allowing a structured perimeter write', async () => {
    const h = await createHardeningHarness({ locale: 'en' })
    const boundary = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect', protectedGlobs: ['src/core/**'], allowGlobs: ['tests/**'],
    })
    expect(boundary.isError).toBe(false)
    const shell = await h.executeTool('bash', { command: 'echo ready' })
    const terminal = await h.executeTool('terminal_send', { sessionId: 'terminal-fixture', text: 'echo ready' })
    const allowed = await h.executeTool('write', { file_path: 'tests/algorithm.spec.ts', content: 'synthetic' })
    expect(shell.isError).toBe(true)
    expect(terminal.isError).toBe(true)
    expect(allowed.isError).toBe(false)
    expect(h.executedCalls.map(call => call.tool)).toEqual(['write'])
  })

  it('does not activate while an earlier raw tool is still running', async () => {
    const entered = Promise.withResolvers<undefined>(), finish = Promise.withResolvers<undefined>()
    const h = await createHardeningHarness({ beforeRawSettlement: () => { entered.resolve(undefined); return finish.promise } })
    const running = h.executeTool('bash', { command: 'echo ready' })
    try {
      await entered.promise
      const early = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'protect', protectedGlobs: ['src/core/**'] })
      expect(early.isError).toBe(true)
      expect((await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' })).value).toMatchObject({ mode: 'free' })
    } finally { finish.resolve(undefined); await running }
    const applied = await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'protect', protectedGlobs: ['src/core/**'] })
    expect(applied.value).toMatchObject({ mode: 'protected-core' })
  })

  it('never strips leading slashes from matched or out-of-workspace absolute paths (Windows & POSIX)', async () => {
    // 1. Matched POSIX workspace root must NOT also emit workspace-prefixed relative candidate.
    expect(
      practice.toWorkspaceRelativeCandidates('/workspace/avenlo-demo/src/core/engine.ts', '/workspace/avenlo-demo'),
    ).toEqual(['src/core/engine.ts'])

    // 2. Out-of-workspace Windows drive & UNC paths must yield [].
    expect(
      practice.toWorkspaceRelativeCandidates('/D:/outside/tests/fake.spec.ts', 'D:\\workspace\\avenlo-demo'),
    ).toEqual([])
    expect(
      practice.toWorkspaceRelativeCandidates('C:\\outside\\tests\\fake.spec.ts', 'D:\\workspace\\avenlo-demo'),
    ).toEqual([])
    expect(
      practice.toWorkspaceRelativeCandidates('//server/share/tests/fake.spec.ts', '/workspace/avenlo-demo'),
    ).toEqual([])

    // 3. Out-of-workspace POSIX paths must yield [] instead of matching allowGlobs after slash stripping.
    expect(
      practice.toWorkspaceRelativeCandidates('/tmp/outside/tests/fake.spec.ts', '/tmp/ws-root'),
    ).toEqual([])
    expect(
      practice.toWorkspaceRelativeCandidates('/etc/passwd', '/workspace/avenlo-demo'),
    ).toEqual([])
    expect(
      practice.toWorkspaceRelativeCandidates('/workspace/other/tests/fake.spec.ts', '/workspace/avenlo-demo'),
    ).toEqual([])

    // 4. Virtual editor paths still work for workspace-relative edits.
    expect(
      practice.toWorkspaceRelativeCandidates('/src/core/engine.ts', '/workspace/avenlo-demo'),
    ).toEqual(['src/core/engine.ts'])

    // 5. End-to-end bypass check: allowGlobs covering root directory name ('tmp/**') cannot leak protected core file.
    const h = await createHardeningHarness()
    mkdirSync(join(h.workspaceDir, 'src', 'core'), { recursive: true })
    await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['tmp/**', 'workspace/**', 'tests/**'],
    })

    const blockedAbsolute = await h.executeTool('write', {
      file_path: resolve(h.workspaceDir, 'src/core/engine.ts'),
      content: 'bypass',
    })
    expect(blockedAbsolute.isError).toBe(true)
    expect(h.executedCalls).toHaveLength(0)
  })

  it('blocks symlinks pointing to protected files or escaping the workspace root (including dangling links)', async () => {
    const h = await createHardeningHarness()
    const outsideDir = mkdtempSync(join(tmpdir(), 'dsh-practice-outside-'))
    cleanups.push(() => { rmSync(outsideDir, { recursive: true, force: true }) })

    mkdirSync(join(h.workspaceDir, 'src', 'core'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'tests'), { recursive: true })
    writeFileSync(join(h.workspaceDir, 'src', 'core', 'engine.ts'), 'core', 'utf8')
    writeFileSync(join(outsideDir, 'secret.ts'), 'secret', 'utf8')

    // Directory junction/symlink inside allowed tests/ pointing to protected src/core.
    const coreAliasDir = join(h.workspaceDir, 'tests', 'core-alias')
    symlinkSync(join(h.workspaceDir, 'src', 'core'), coreAliasDir, process.platform === 'win32' ? 'junction' : 'dir')

    // Directory junction/symlink inside allowed tests/ escaping outside workspace root.
    const escapeAliasDir = join(h.workspaceDir, 'tests', 'escape-dir')
    symlinkSync(outsideDir, escapeAliasDir, process.platform === 'win32' ? 'junction' : 'dir')

    // File symlink (including dangling symlink) when OS supports file symlinks without elevation.
    let fileSymlinksSupported = false
    const fileToCore = join(h.workspaceDir, 'tests', 'engine.spec.ts')
    const danglingToCore = join(h.workspaceDir, 'tests', 'future.spec.ts')
    try {
      symlinkSync(join(h.workspaceDir, 'src', 'core', 'engine.ts'), fileToCore, 'file')
      symlinkSync(join(h.workspaceDir, 'src', 'core', 'not-created-yet.ts'), danglingToCore, 'file')
      fileSymlinksSupported = true
    } catch {
      fileSymlinksSupported = false
    }

    await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['tests/**', '**/*.spec.ts'],
    })

    // Existing file & non-existent file through allowed dir symlink into src/core are blocked!
    const viaDirLinkExisting = await h.executeTool('write', {
      file_path: 'tests/core-alias/engine.ts',
      content: 'overwrite via dir symlink',
    })
    expect(viaDirLinkExisting.isError).toBe(true)

    const viaDirLinkNew = await h.executeTool('write', {
      file_path: 'tests/core-alias/new-module.ts',
      content: 'new file inside core via dir symlink',
    })
    expect(viaDirLinkNew.isError).toBe(true)

    // Escaping outside workspace through allowed tests/escape-dir is blocked!
    const viaEscapeDir = await h.executeTool('write', {
      file_path: 'tests/escape-dir/secret.ts',
      content: 'escaped workspace',
    })
    expect(viaEscapeDir.isError).toBe(true)

    const viaEscapeNewFile = await h.executeTool('write', {
      file_path: 'tests/escape-dir/new-outside.ts',
      content: 'escaped workspace new file',
    })
    expect(viaEscapeNewFile.isError).toBe(true)

    if (fileSymlinksSupported) {
      const viaFileLink = await h.executeTool('write', {
        file_path: 'tests/engine.spec.ts',
        content: 'overwrite via file symlink',
      })
      expect(viaFileLink.isError).toBe(true)

      const viaDanglingLink = await h.executeTool('write', {
        file_path: 'tests/future.spec.ts',
        content: 'overwrite via dangling symlink',
      })
      expect(viaDanglingLink.isError).toBe(true)
    }

    // Real file inside tests/ still succeeds!
    const realTestWrite = await h.executeTool('write', {
      file_path: 'tests/real.spec.ts',
      content: 'test()',
    })
    expect(realTestWrite.isError).toBe(false)
    expect(h.executedCalls).toHaveLength(1)
  })

  it('expands symlinks segment-by-segment before folding `..` and preserves symlink entry protection when targets fall in allowGlobs', async () => {
    const h = await createHardeningHarness()
    mkdirSync(join(h.workspaceDir, 'a', 'b', 'c', 'd'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'a', 'src', 'core'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'src', 'core'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'tests'), { recursive: true })
    writeFileSync(join(h.workspaceDir, 'a', 'src', 'core', 'secret.ts'), 'secret', 'utf8')
    writeFileSync(join(h.workspaceDir, 'tests', 'real.spec.ts'), 'test()', 'utf8')

    // Deep directory symlink/junction inside allowGlobs pointing to a/b/c/d.
    const deepLink = join(h.workspaceDir, 'tests', 'deep-link')
    symlinkSync(join(h.workspaceDir, 'a', 'b', 'c', 'd'), deepLink, process.platform === 'win32' ? 'junction' : 'dir')

    // Directory junction/symlink inside protected src/core pointing to allowed tests/.
    const coreAliasDir = join(h.workspaceDir, 'tests', 'core-alias')
    symlinkSync(join(h.workspaceDir, 'src', 'core'), coreAliasDir, process.platform === 'win32' ? 'junction' : 'dir')
    const protectedEscapeDir = join(h.workspaceDir, 'src', 'core', 'escape-dir')
    symlinkSync(join(h.workspaceDir, 'tests'), protectedEscapeDir, process.platform === 'win32' ? 'junction' : 'dir')

    // File symlink inside protected src/core pointing to allowed tests/real.spec.ts (when OS supports unprivileged file symlinks).
    let fileSymlinkSupported = false
    const protectedEscapeFile = join(h.workspaceDir, 'src', 'core', 'escape.ts')
    try {
      symlinkSync('../../tests/real.spec.ts', protectedEscapeFile, 'file')
      fileSymlinkSupported = true
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
      if (code !== 'EPERM') throw error
    }

    // Symlink loop inside workspace for loop-depth guard coverage.
    const loopA = join(h.workspaceDir, 'tests', 'loop-a')
    const loopB = join(h.workspaceDir, 'tests', 'loop-b')
    symlinkSync(loopB, loopA, process.platform === 'win32' ? 'junction' : 'dir')
    symlinkSync(loopA, loopB, process.platform === 'win32' ? 'junction' : 'dir')

    // 1. toWorkspaceRelativeCandidates must expand symlinks before folding `..`.
    const rawDeepLinkAbs = `${deepLink}${sep}..${sep}..${sep}..${sep}src${sep}core${sep}secret.ts`
    expect(
      practice.toWorkspaceRelativeCandidates('tests/deep-link/../../../src/core/secret.ts', h.workspaceDir),
    ).toEqual(['a/src/core/secret.ts'])
    expect(
      practice.toWorkspaceRelativeCandidates(rawDeepLinkAbs, h.workspaceDir),
    ).toEqual(['a/src/core/secret.ts'])
    expect(
      practice.toWorkspaceRelativeCandidates('/tests/deep-link/../../../src/core/secret.ts', h.workspaceDir),
    ).toEqual(['a/src/core/secret.ts'])
    expect(
      practice.toWorkspaceRelativeCandidates('tests/deep-link/../../../src/core/future-secret.ts', h.workspaceDir),
    ).toEqual(['a/src/core/future-secret.ts'])
    expect(
      practice.toWorkspaceRelativeCandidates('tests/deep-link/../x.ts', h.workspaceDir),
    ).toEqual(['a/b/c/x.ts', 'tests/x.ts'])
    expect(
      practice.toWorkspaceRelativeCandidates('../../src/core/secret.ts', h.workspaceDir, 'tests/deep-link/..'),
    ).toEqual(['a/src/core/secret.ts'])

    await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['a/src/core/**', 'a/b/c/**', 'src/core/**'],
      allowGlobs: ['tests/**'],
    })

    // 2. write and bash targeting a/src/core/secret.ts via deep-link/../../../ must be blocked!
    const writeViaDeepLink = await h.executeTool('write', {
      file_path: 'tests/deep-link/../../../src/core/secret.ts',
      content: 'bypass',
    })
    expect(writeViaDeepLink.isError).toBe(true)
    expect(textContent(writeViaDeepLink)).toContain('a/src/core/secret.ts')

    const writeViaDeepLinkAbs = await h.executeTool('write', {
      file_path: rawDeepLinkAbs,
      content: 'bypass',
    })
    expect(writeViaDeepLinkAbs.isError).toBe(true)

    const bashViaDeepLink = await h.executeTool('bash', {
      command: 'echo hack > tests/deep-link/../../../src/core/secret.ts',
    })
    expect(bashViaDeepLink.isError).toBe(true)
    expect(textContent(bashViaDeepLink)).toContain('a/src/core/secret.ts')

    const bashCdDeepLink = await h.executeTool('bash', {
      command: 'cd tests/deep-link && rm ../../../src/core/secret.ts',
    })
    expect(bashCdDeepLink.isError).toBe(true)

    const writeShallowDotDot = await h.executeTool('write', {
      file_path: 'tests/deep-link/../x.ts',
      content: 'bypass into a/b/c',
    })
    expect(writeShallowDotDot.isError).toBe(true)
    expect(textContent(writeShallowDotDot)).toContain('a/b/c/x.ts')

    // 3. Symlink/junction entry inside protected src/core pointing to allowGlobs must STILL be blocked!
    const writeEscapeDirEntry = await h.executeTool('write', {
      file_path: 'src/core/escape-dir/real.spec.ts',
      content: 'overwrite via protected dir symlink',
    })
    expect(writeEscapeDirEntry.isError).toBe(true)

    const bashRemoveEscapeDir = await h.executeTool('bash', {
      command: 'rm -rf src/core/escape-dir',
    })
    expect(bashRemoveEscapeDir.isError).toBe(true)

    const escapeDirWithSpecAllow = practice.evaluatePathProtection(
      'src/core/escape-dir/helper.ts',
      h.workspaceDir,
      ['src/core/**'],
      ['tests/**', '**/*.spec.ts'],
    )
    expect(escapeDirWithSpecAllow.protected).toBe(true)

    if (fileSymlinkSupported) {
      const writeEscapeFile = await h.executeTool('write', {
        file_path: 'src/core/escape.ts',
        content: 'overwrite via protected file symlink',
      })
      expect(writeEscapeFile.isError).toBe(true)
      expect(textContent(writeEscapeFile)).toContain('src/core/escape.ts')

      const escapeFileWithSpecAllow = practice.evaluatePathProtection(
        'src/core/escape.ts',
        h.workspaceDir,
        ['src/core/**'],
        ['tests/**', '**/*.spec.ts'],
      )
      expect(escapeFileWithSpecAllow).toEqual({
        protected: true,
        matchedPath: 'src/core/escape.ts',
        matchedGlob: 'src/core/**',
      })

      const bashRemoveEscapeFile = await h.executeTool('bash', {
        command: 'rm src/core/escape.ts',
      })
      expect(bashRemoveEscapeFile.isError).toBe(true)

      const writeViaCoreAlias = await h.executeTool('write', {
        file_path: 'tests/core-alias/escape.ts',
        content: 'overwrite protected symlink entry via allowed dir alias',
      })
      expect(writeViaCoreAlias.isError).toBe(true)
    }

    // 4. Symlink loop inside workspace fails closed with <symlink-loop>.
    const loopVerdict = practice.evaluatePathProtection(
      'tests/loop-a/file.ts',
      h.workspaceDir,
      ['src/core/**'],
      ['tests/**'],
    )
    expect(loopVerdict.protected).toBe(true)
    expect(loopVerdict.matchedGlob).toBe('<symlink-loop>')

    // 5. Deep junction/symlink (`tests/up -> tests/x/y`) collapsing `..` lexically back into protected `src/core` must ALSO fail closed!
    mkdirSync(join(h.workspaceDir, 'tests', 'x', 'y'), { recursive: true })
    const upLink = join(h.workspaceDir, 'tests', 'up')
    symlinkSync(join(h.workspaceDir, 'tests', 'x', 'y'), upLink, process.platform === 'win32' ? 'junction' : 'dir')

    expect(
      practice.toWorkspaceRelativeCandidates('tests/up/../../src/core/secret.ts', h.workspaceDir),
    ).toEqual(['tests/src/core/secret.ts', 'src/core/secret.ts'])
    expect(
      practice.evaluatePathProtection(
        'tests/up/../../src/core/secret.ts',
        h.workspaceDir,
        ['src/core/**'],
        ['tests/**'],
      ),
    ).toMatchObject({
      protected: true,
      matchedPath: 'src/core/secret.ts',
      matchedGlob: 'src/core/**',
    })
    expect((await h.executeTool('write', {
      file_path: 'tests/up/../../src/core/secret.ts',
      content: 'win32 lexical bypass',
    })).isError).toBe(true)
    expect((await h.executeTool('write', {
      file_path: `${upLink}${sep}..${sep}..${sep}src${sep}core${sep}secret.ts`,
      content: 'win32 abs lexical bypass',
    })).isError).toBe(true)
    expect((await h.executeTool('write', {
      file_path: '/tests/up/../../src/core/secret.ts',
      content: 'virtual lexical bypass',
    })).isError).toBe(true)
    expect((await h.executeTool('bash', {
      command: 'cd tests/up && rm ../../src/core/secret.ts',
    })).isError).toBe(true)
    expect((await h.executeTool('pwsh', {
      command: 'Set-Content -Path .\\tests\\up\\..\\..\\src\\core\\secret.ts -Value "hack"',
    })).isError).toBe(true)

    // 6. Legitimate write to tests/real.spec.ts still succeeds!
    const allowedRealWrite = await h.executeTool('write', {
      file_path: 'tests/real.spec.ts',
      content: 'still allowed',
    })
    expect(allowedRealWrite.isError).toBe(false)
    expect(h.executedCalls).toHaveLength(1)
  })

  it('blocks unverified interpreters while preserving permitted structured files and rename operations', async () => {
    const h = await createHardeningHarness({ locale: 'zh' })
    mkdirSync(join(h.workspaceDir, 'src', 'core'), { recursive: true })
    mkdirSync(join(h.workspaceDir, 'tests'), { recursive: true })

    await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/engine.ts', 'algorithm.ts'],
      allowGlobs: ['**/*.spec.ts', 'tests/**'],
    })

    const blockedInvocations: Array<{ readonly name: string; readonly args: Record<string, unknown> }> = [
      { name: 'bash', args: { command: 'echo hack > src/core/engine.ts' } },
      { name: 'bash', args: { command: 'cd src/core && sed -i s/a/b/ engine.ts' } },
      { name: 'bash', args: { command: 'rm -rf src/core' } },
      { name: 'pwsh', args: { command: 'Set-Content -Path .\\src\\core\\engine.ts -Value "hack"' } },
      { name: 'persistent_shell', args: { command: 'cp tests/a.spec.ts algorithm.ts' } },
      { name: 'terminal_send', args: { sessionId: 'term-1', text: 'mv algorithm.ts tests/moved.ts\n' } },
      { name: 'rename_file', args: { old_path: 'src/core/engine.ts', new_path: 'tests/stolen.ts' } },
      { name: 'move_file', args: { source: 'tests/helper.spec.ts', destination: 'algorithm.ts' } },
    ]

    for (const call of blockedInvocations) {
      const res = await h.executeTool(call.name, call.args)
      expect(res.isError, `${call.name} with ${JSON.stringify(call.args)} should fail`).toBe(true)
      expect(textContent(res)).toContain('这是你的练习区，需要我改吗？')
    }
    expect(h.executedCalls).toHaveLength(0)

    const unverified = await h.executeTool('bash', { command: 'echo ready' })
    expect(unverified.isError).toBe(true)
    const rename = await h.executeTool('rename_file', { old_path: 'tests/old.spec.ts', new_path: 'tests/new.spec.ts' })
    expect(rename.isError).toBe(false)
    expect(h.executedCalls.map(entry => entry.tool)).toEqual(['rename_file'])

    // The fixture's interpreter advertises no isolation proof, independent of its program text.
    const ptcHarness = await createHardeningHarness({ ptcMode: true, locale: 'zh' })
    await ptcHarness.ctx.tools.execute({
      name: practice.PRACTICE_BOUNDARY_TOOL,
      callId: ToolCallId('ptc-protect'),
      arguments: {
        action: 'protect',
        protectedGlobs: ['src/core/engine.ts', 'algorithm.ts'],
        allowGlobs: ['**/*.spec.ts', 'tests/**'],
      },
      agent: ptcHarness.agent,
      parent: Symbol('ptc-setup-parent') as ToolExecutionToken,
      signal: new AbortController().signal,
    })

    const blockedRunCode = await ptcHarness.executeTool('run_code', { code: 'return 7', description: 'Check raw program admission' })
    expect(blockedRunCode.isError).toBe(true)
    expect(textContent(blockedRunCode)).toContain('无法证明进程受到完整只读限制')
    expect(ptcHarness.executedCalls).toHaveLength(0)

    // English locale emits the matching English confirmation question.
    const enHarness = await createHardeningHarness({ locale: 'en' })
    await enHarness.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
    })
    const enBlocked = await enHarness.executeTool('bash', { command: 'rm src/core/engine.ts' })
    expect(enBlocked.isError).toBe(true)
    expect(textContent(enBlocked)).toContain('This is your practice area')
  })

  it('persists boundaries atomically to $DSH_HOME/avenlo/practice/<sessionId>.json, restores across Host reload, and fails closed with backup on corruption', async () => {
    const sharedHome = mkdtempSync(join(tmpdir(), 'dsh-practice-persist-'))
    const sharedWorkspace = mkdtempSync(join(tmpdir(), 'dsh-practice-ws-persist-'))
    cleanups.push(() => {
      rmSync(sharedHome, { recursive: true, force: true })
      rmSync(sharedWorkspace, { recursive: true, force: true })
    })

    const sessionId = 'persist-session-1'
    const first = await createHardeningHarness({
      dshHome: sharedHome,
      useEnvDshHome: true,
      workspaceRoot: sharedWorkspace,
      sessionId,
    })

    const protectedResult = await first.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**', 'algorithm.ts'],
      allowGlobs: ['**/*.spec.ts'],
      note: 'Persist me across restarts',
    })
    expect(protectedResult.isError).toBe(false)

    const persistedPath = join(sharedHome, 'avenlo', 'practice', `${sessionId}.json`)
    expect(existsSync(persistedPath)).toBe(true)
    const persistedRaw = JSON.parse(readFileSync(persistedPath, 'utf8')) as {
      mode: string
      protectedGlobs: string[]
      allowGlobs: string[]
    }
    expect(persistedRaw.mode).toBe('protected-core')
    expect(persistedRaw.protectedGlobs).toEqual(['src/core/**', 'algorithm.ts'])

    // Dispose the first Host completely and start a brand new Host & plugin instance.
    await first.ctx.fiber.dispose()
    expect(existsSync(persistedPath)).toBe(true)

    const second = await createHardeningHarness({
      dshHome: sharedHome,
      useEnvDshHome: true,
      workspaceRoot: sharedWorkspace,
      sessionId,
    })

    const restoredStatus = JSON.parse(
      textContent(await second.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' })),
    ) as { mode: string; protectedGlobs: string[]; allowGlobs: string[] }
    expect(restoredStatus.mode).toBe('protected-core')
    expect(restoredStatus.protectedGlobs).toEqual(['src/core/**', 'algorithm.ts'])
    expect(restoredStatus.allowGlobs).toEqual(['**/*.spec.ts'])

    const restoredContext = renderContextSnapshot(await second.ctx.systemPrompt.assemble({ agent: second.agent }))
    expect(restoredContext).toContain('avenlo-practice')
    expect(restoredContext).toContain('src/core/**')

    expect((await second.executeTool('write', { file_path: 'src/core/engine.ts', content: 'x' })).isError).toBe(true)
    expect((await second.executeTool('write', { file_path: 'tests/a.spec.ts', content: 'x' })).isError).toBe(false)

    // User-confirmed clear writes 'free' atomically and persists across next reload.
    second.setApproveClear(true)
    const cleared = await second.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'clear' })
    expect(cleared.isError).toBe(false)
    await second.ctx.fiber.dispose()

    const third = await createHardeningHarness({
      dshHome: sharedHome,
      useEnvDshHome: true,
      workspaceRoot: sharedWorkspace,
      sessionId,
    })
    const thirdStatus = JSON.parse(
      textContent(await third.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'status' })),
    ) as { mode: string }
    expect(thirdStatus.mode).toBe('free')
    await third.ctx.fiber.dispose()

    // Corrupt JSON must be backed up and fail closed across restarts!
    const brokenContent = '{ "mode": "protected-core", corrupt_json'
    writeFileSync(persistedPath, brokenContent, 'utf8')

    const fourth = await createHardeningHarness({
      dshHome: sharedHome,
      useEnvDshHome: true,
      workspaceRoot: sharedWorkspace,
      sessionId,
      withUserQuestions: false,
    })

    const blockedOnCorrupt = await fourth.executeTool('write', {
      file_path: 'tests/a.spec.ts',
      content: 'should fail closed when store is corrupt',
    })
    expect(blockedOnCorrupt.isError).toBe(true)

    const practiceDir = join(sharedHome, 'avenlo', 'practice')
    const backups = readdirSync(practiceDir).filter(name => name.startsWith(`${sessionId}.corrupt.`))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(practiceDir, backups[0]!), 'utf8')).toBe(brokenContent)

    // Cannot clear without user confirmation even after corruption.
    const unconfirmedClear = await fourth.executeTool(practice.PRACTICE_BOUNDARY_TOOL, { action: 'clear' })
    expect(unconfirmedClear.isError).toBe(true)
    expect((await fourth.executeTool('bash', { command: 'rm tests/a.spec.ts' })).isError).toBe(true)
  })

  it('normalizes OS absolute paths containing `..` segments and splits unspaced redirections cleanly', async () => {
    expect(
      practice.toWorkspaceRelativeCandidates('D:\\workspace\\avenlo-demo\\sub\\..\\src\\core\\secret.ts', 'D:\\workspace\\avenlo-demo'),
    ).toEqual(['src/core/secret.ts'])
    expect(
      practice.toWorkspaceRelativeCandidates('/workspace/avenlo-demo/sub/../src/core/secret.ts', '/workspace/avenlo-demo'),
    ).toEqual(['src/core/secret.ts'])
    expect(
      practice.toWorkspaceRelativeCandidates('D:\\workspace\\avenlo-demo\\..\\outside\\secret.ts', 'D:\\workspace\\avenlo-demo'),
    ).toEqual([])
    expect(
      practice.toWorkspaceRelativeCandidates('/workspace/avenlo-demo/../outside/secret.ts', '/workspace/avenlo-demo'),
    ).toEqual([])

    const h = await createHardeningHarness()
    await h.executeTool(practice.PRACTICE_BOUNDARY_TOOL, {
      action: 'protect',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['tests/**'],
    })
    const absDotDot = join(h.workspaceDir, 'sub', '..', 'src', 'core', 'secret.ts')
    expect((await h.executeTool('write', { file_path: absDotDot, content: 'x' })).isError).toBe(true)
    expect((await h.executeTool('bash', { command: 'echo x>src/core/secret.ts' })).isError).toBe(true)
    expect((await h.executeTool('bash', { command: 'cat<tests/allowed.spec.ts' })).isError).toBe(true)
    expect((await h.executeTool('read', { file_path: 'tests/allowed.spec.ts' })).isError).toBe(false)
    expect(h.executedCalls).toHaveLength(1)
  })

  it('serializes teardownSession with in-flight protect/clear and purges disk/memory residue when session disposes mid-persist', async () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-practice-race-'))
    const workspaceDir = mkdtempSync(join(tmpdir(), 'dsh-practice-race-ws-'))
    cleanups.push(() => {
      rmSync(dshHome, { recursive: true, force: true })
      rmSync(workspaceDir, { recursive: true, force: true })
    })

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
    await mountAgentLoopTestHarness(ctx)

    // Case 1: Session tears down while `store.write` is in flight during `protect()`.
    const session1Id = SessionId('race-protect-session')
    const handle1 = await ctx.agents.create({
      sessionId: session1Id,
      meta: { cwd: workspaceDir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })

    const states = new practice.PracticeStateRegistry(ctx)
    cleanups.push(() => states.dispose())

    let notifyWriteStarted: (() => void) | undefined
    const writeStarted = new Promise<void>((resolveWriteStarted) => {
      notifyWriteStarted = resolveWriteStarted
    })
    let releaseWrite: (() => void) | undefined
    const allowWriteFinish = new Promise<void>((resolveAllowWrite) => {
      releaseWrite = resolveAllowWrite
    })

    class ControlledStore extends practice.PracticeBoundaryStore {
      override async write(state: practice.PracticeBoundaryState): Promise<void> {
        notifyWriteStarted?.()
        await allowWriteFinish
        await super.write(state)
      }
    }

    const store = new ControlledStore(dshHome)
    const controller = new practice.PracticeBoundaryController(ctx, states, store)
    cleanups.push(() => { controller.dispose() })

    const protectPromise = controller.protect(
      handle1.agent,
      { protectedGlobs: ['src/core/**'], allowGlobs: ['tests/**'], note: 'in-flight race' },
      new AbortController().signal,
    )

    await writeStarted
    // Concurrently dispose the root agent and invoke teardownSession while store.write is mid-flight.
    const disposePromise = handle1.dispose()
    const teardownPromise = controller.teardownSession(session1Id)
    releaseWrite?.()

    await expect(protectPromise).rejects.toMatchObject({ code: 'CALLER_NOT_LIVE' })
    await Promise.all([disposePromise, teardownPromise])

    const persistedPath1 = store.filePathFor(session1Id)
    expect(existsSync(persistedPath1)).toBe(false)
    expect(controller.boundaryForSession(session1Id).mode).toBe('free')
    const snapshotAfterRace = renderContextSnapshot(await ctx.systemPrompt.assemble({}))
    expect(snapshotAfterRace).not.toContain('race-protect-session')

    // Case 2: Session tears down while `clear()` is persisting after user confirmation.
    const session2Id = SessionId('race-clear-session')
    const handle2 = await ctx.agents.create({
      sessionId: session2Id,
      meta: { cwd: workspaceDir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const normalStore = new practice.PracticeBoundaryStore(dshHome)
    let blockClearWrite = false
    let notifyClearWriteStarted: (() => void) | undefined
    const clearWriteStarted = new Promise<void>((resolveClearStarted) => {
      notifyClearWriteStarted = resolveClearStarted
    })
    let releaseClearWrite: (() => void) | undefined
    const allowClearWriteFinish = new Promise<void>((resolveAllowClear) => {
      releaseClearWrite = resolveAllowClear
    })
    const origWrite = normalStore.write.bind(normalStore)
    normalStore.write = async (state) => {
      if (blockClearWrite) {
        notifyClearWriteStarted?.()
        await allowClearWriteFinish
      }
      await origWrite(state)
    }

    const controller2 = new practice.PracticeBoundaryController(ctx, states, normalStore)
    cleanups.push(() => { controller2.dispose() })

    await controller2.protect(
      handle2.agent,
      { protectedGlobs: ['algorithm.ts'] },
      new AbortController().signal,
    )
    expect(existsSync(normalStore.filePathFor(session2Id))).toBe(true)

    blockClearWrite = true
    const clearPromise = controller2.clear(handle2.agent, new AbortController().signal)
    await clearWriteStarted
    const teardown2 = Promise.all([handle2.dispose(), controller2.teardownSession(session2Id)])
    releaseClearWrite?.()

    await expect(clearPromise).rejects.toMatchObject({ code: 'CALLER_NOT_LIVE' })
    await teardown2
    expect(existsSync(normalStore.filePathFor(session2Id))).toBe(false)
    expect(controller2.boundaryForSession(session2Id).mode).toBe('free')
  })

  it('catches and logs teardownSession rejections during session disposal without unhandled promise rejections', async () => {
    const h = await createHardeningHarness({ sessionId: 'teardown-catch-session' })
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    cleanups.push(() => { process.off('unhandledRejection', onUnhandled) })

    const warnSpy = vi.spyOn(h.ctx.logger, 'warn')
    vi.spyOn(practice.PracticeBoundaryController.prototype, 'teardownSession').mockRejectedValueOnce(new Error('teardown boom'))

    h.ctx.emit('session/disposed', h.agent.session)
    await new Promise(resolveDelay => setTimeout(resolveDelay, 20))

    expect(unhandled).toEqual([])
    expect(warnSpy).toHaveBeenCalledWith(
      'Practice boundary teardown failed for %s (%s)',
      h.agent.session.id,
      'Error',
    )
  })
})
