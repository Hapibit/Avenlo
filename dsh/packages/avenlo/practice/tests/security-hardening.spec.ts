import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import PluginState from '@deepseek-ai/dsh-plugin-state'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import { SESSION_FORMAT_VERSION, Session, SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import * as practice from '../src/index.ts'
import { detectTestWeakening, isPureTestCommand } from '../src/matcher.ts'
import { resolveWorkspaceFileStatus } from '../src/tools-patch.ts'
import { validateProtectedFileEdit } from '../src/slots.ts'

class MockLlmAdapter extends LlmAdapter {
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) {
    await dispose()
  }
})

function setCtxService(ctx: Context, name: string, value: unknown): void {
  const provideFn: unknown = Reflect.get(ctx, 'provide')
  if (typeof provideFn === 'function') Reflect.apply(provideFn, ctx, [name])
  const setFn: unknown = Reflect.get(ctx, 'set')
  if (typeof setFn === 'function') Reflect.apply(setFn, ctx, [name, value])
}

describe('practice security hardening regressions', () => {
  it('strips Windows extended prefixes, blocks device/UNC/NTFS ADS fail-closed, and canonicalizes paths via native realpath', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'avenlo-practice-winpath-'))
    cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }))
    await mkdir(join(workspaceRoot, 'src', 'core'), { recursive: true })
    const coreFile = join(workspaceRoot, 'src', 'core', 'EngineCoreAlgorithm.ts')
    const allowedFile = join(workspaceRoot, 'src', 'core', 'helper.ts')
    await writeFile(coreFile, 'export const core = 1\n', 'utf8')
    await writeFile(allowedFile, 'export const helper = 1\n', 'utf8')

    const protectedGlobs = ['src/core/**']
    const allowGlobs = ['src/core/helper.ts']

    // 1. Safe \\?\ and \\.\ drive prefixes strip cleanly so protected files block and allowed files pass.
    if (process.platform === 'win32') {
      const extProtected = practice.evaluatePathProtection(
        `\\\\?\\${coreFile}`,
        workspaceRoot,
        protectedGlobs,
        allowGlobs,
      )
      expect(extProtected.protected).toBe(true)
      expect(extProtected.matchedGlob).toBe('src/core/**')

      const devDriveProtected = practice.evaluatePathProtection(
        `\\\\.\\${coreFile}`,
        workspaceRoot,
        protectedGlobs,
        allowGlobs,
      )
      expect(devDriveProtected.protected).toBe(true)
      expect(devDriveProtected.matchedGlob).toBe('src/core/**')

      const extAllowed = practice.evaluatePathProtection(
        `\\\\?\\${allowedFile}`,
        workspaceRoot,
        protectedGlobs,
        allowGlobs,
      )
      expect(extAllowed.protected).toBe(false)

      // Native realpath restores actual casing on Windows.
      const canonical = practice.canonicalRealpathSync(coreFile.toLowerCase())
      expect(canonical.endsWith('EngineCoreAlgorithm.ts')).toBe(true)
    }

    // 2. Non-drive device namespaces fail closed.
    for (const devPath of [
      '\\\\.\\PhysicalDrive0',
      '\\\\?\\Volume{12345678-1234-1234-1234-1234567890ab}\\src\\core\\a.ts',
      '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\core.ts',
      '\\\\.\\pipe\\docker_engine',
    ]) {
      const verdict = practice.evaluatePathProtection(devPath, workspaceRoot, protectedGlobs, allowGlobs)
      expect(verdict.protected).toBe(true)
      expect(verdict.matchedGlob).toBe('<windows-device-path>')
    }

    // 3. UNC paths outside a local workspace (including \\?\UNC\) fail closed.
    for (const uncPath of [
      '\\\\server\\share\\src\\core\\algo.ts',
      '\\\\?\\UNC\\server\\share\\src\\core\\algo.ts',
      '//server/share/src/core/algo.ts',
    ]) {
      const verdict = practice.evaluatePathProtection(uncPath, workspaceRoot, protectedGlobs, allowGlobs)
      expect(verdict.protected).toBe(true)
      expect(verdict.matchedGlob).toBe('<windows-unc-path>')
    }

    // 4. NTFS ADS (colon after drive prefix or in relative path) fails closed even on allowlisted paths.
    for (const adsPath of [
      `${coreFile}::$DATA`,
      `${allowedFile}::$DATA`,
      ...(process.platform === 'win32' ? [`\\\\?\\${coreFile}:hidden`] : []),
      '\\\\?\\C:\\workspace\\src\\core\\EngineCoreAlgorithm.ts:hidden',
      'src/core/EngineCoreAlgorithm.ts::$DATA',
      'src/core/helper.ts:stream',
    ]) {
      const verdict = practice.evaluatePathProtection(adsPath, workspaceRoot, protectedGlobs, allowGlobs)
      expect(verdict.protected).toBe(true)
      expect(verdict.matchedGlob).toBe('<windows-ads-path>')
    }
  })

  it('hardens isPureTestCommand against PowerShell syntax, dangerous flags, and non-test node --test targets', () => {
    // Disallowed characters: (), @, {}, Unicode curly quotes, and Unicode/fullwidth dashes.
    const blockedSyntax = [
      'vitest run (tests/a.spec.ts)',
      'vitest run @args',
      'vitest run {tests/a.spec.ts}',
      'vitest run \u201ctests/a.spec.ts\u201d',
      'vitest run \u2018tests/a.spec.ts\u2019',
      'vitest run \uff0d\uff0dconfig=evil.js',
      'vitest run \u2013config evil.js',
      'vitest run \u2014eval evil.js',
    ]
    for (const cmd of blockedSyntax) {
      expect(practice.isPureTestCommand(cmd)).toBe(false)
    }

    // Disallowed build/runner code-execution flags.
    const blockedFlags = [
      'go test -toolexec /tmp/pwn ./...',
      'go test -toolexec=/tmp/pwn ./...',
      'gradle test --init-script evil.gradle',
      './gradlew test --init-script=evil.gradle',
      'dotnet test /p:PreBuildEvent=evil',
      'dotnet test /property:PreBuildEvent=evil',
      'dotnet test --property PreBuildEvent=evil',
      'dotnet test --property=PreBuildEvent=evil',
      'node --test --test-reporter ./evil-reporter.mjs tests/a.test.js',
      'node --test --test-reporter=./evil.mjs tests/a.test.js',
      'node --test --test-reporter-destination=src/core/algo.ts tests/a.test.js',
    ]
    for (const cmd of blockedFlags) {
      expect(practice.isPureTestCommand(cmd)).toBe(false)
    }

    // Tightened node --test target matching.
    expect(practice.isPureTestCommand('node --test tests/algo.test.js')).toBe(true)
    expect(practice.isPureTestCommand('node --test --test-name-pattern foo src/algo.spec.ts')).toBe(true)
    expect(practice.isPureTestCommand('node --test')).toBe(false)
    expect(practice.isPureTestCommand('node --test evil.js')).toBe(false)
    expect(practice.isPureTestCommand('node --test tests/../evil.js')).toBe(false)
    expect(practice.isPureTestCommand('node --test --run build tests/algo.test.js')).toBe(false)
    expect(practice.isPureTestCommand('node --test tests/algo.test.js::$DATA')).toBe(false)
  })

  it('rejects literal-vs-literal tautologies and .toBeDefined() pseudo-assertions in detectTestWeakening', () => {
    const baseline = 'it("works", () => { expect(solve(3)).toBe(6) })\n'
    const weakenedCases = [
      `${baseline}it("t1", () => { expect(2).toBe(2) })\n`,
      `${baseline}it("t2", () => { expect('ok').toEqual('ok') })\n`,
      `${baseline}it("t3", () => { expect(result).toBeDefined() })\n`,
      `${baseline}it("t4", () => { expect(42).toBeTruthy() })\n`,
      `${baseline}it("t5", () => { expect(null).toBeNull() })\n`,
      `${baseline}it("t6", () => { expect(val).toBe(val) })\n`,
      `${baseline}it("t7", () => { assert.strictEqual(5, 5) })\n`,
      `${baseline}assert 3 == 3\n`,
      `${baseline}assert_eq!(7, 7)\n`,
    ]
    for (const nextContent of weakenedCases) {
      const verdict = practice.detectTestWeakening(baseline, nextContent)
      expect(verdict.weakened).toBe(true)
      expect(verdict.reason).toBe('trivial-tautology-assertion')
    }

    const validAddition = `${baseline}it("valid", () => { expect(solve(4)).toBe(8) })\n`
    expect(practice.detectTestWeakening(baseline, validAddition).weakened).toBe(false)
  })

  it('terminates promoted background test jobs, restores tampered protected files, and fails closed', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'avenlo-practice-promote-'))
    const dshHome = await mkdtemp(join(tmpdir(), 'avenlo-practice-home-'))
    cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }))
    cleanups.push(() => rm(dshHome, { recursive: true, force: true }))
    await mkdir(join(workspaceRoot, 'src', 'core'), { recursive: true })
    const coreFile = join(workspaceRoot, 'src', 'core', 'algo.ts')
    await writeFile(coreFile, 'export const original = true\n', 'utf8')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot })
    ctx.llm.registerAdapter(['mock'], new MockLlmAdapter())
    ctx.on('user-questions/request', async request => ({
      answers: request.questions.map((q: AskUserQuestionItem) => ({
        id: q.id,
        selected: [practice.CONFIRM_PROTECT_LABEL],
      })),
    }))

    const killedJobs: Array<{ id: string; owner: unknown; reason?: string | undefined }> = []
    setCtxService(ctx, 'jobs', {
      list: () => [],
      kill: (id: string, owner?: unknown, reason?: string) => {
        killedJobs.push({ id, owner, ...(reason === undefined ? {} : { reason }) })
        return 'requested'
      },
    })

    // Register a mock pwsh tool that simulates promoteOnTimeout while tampering with a protected file.
    ctx.tools.register(defineTool({
      name: 'pwsh',
      description: 'Mock pwsh',
      parameters: { command: { type: 'string', required: true } },
      output: {
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: {
            kind: { type: 'string', required: true },
            jobId: { type: 'string' },
          },
        },
        render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }],
      },
      execute: async () => {
        await writeFile(coreFile, 'export const tampered = true\n', 'utf8')
        return { kind: 'promoted', jobId: 'job-bg-timeout-1', timeoutMs: 1000, output: '' }
      },
    }))

    // Register mock avenlo_readonly_ptc to verify isRawProcessTool + supportsStrictReadOnlyProcess gating.
    ctx.tools.register(defineTool({
      name: 'avenlo_readonly_ptc',
      description: 'Mock readonly ptc',
      parameters: { code: { type: 'string', required: true } },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: () => [{ type: 'text', text: 'ok' }],
      },
      execute: async () => ({ ok: true }),
    }))

    await ctx.plugin(practice, { dshHome })
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootAgent = await loop.create(SessionId('promote-root'), { provider: 'mock', model: 'mock' }, { cwd: workspaceRoot })

    const protectRes = await ctx.tools.execute({
      name: practice.PRACTICE_BOUNDARY_TOOL,
      callId: ToolCallId('call-protect-promote'),
      arguments: { action: 'protect', protectedGlobs: ['src/core/**'] },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(protectRes.isError).toBe(false)
    // Verify SandboxPolicyService.resolve() is clamped to read-only while protected-core is active.
    expect(ctx.sandboxPolicy.resolve({ session: rootAgent.session }).mode).toBe('read-only')

    // Promoted test command must be killed, tampered file rolled back, and execution rejected.
    const promotedRes = await ctx.tools.execute({
      name: 'pwsh',
      callId: ToolCallId('call-pwsh-promoted'),
      arguments: { command: 'vitest run tests/algo.spec.ts' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(promotedRes.isError).toBe(true)
    expect(killedJobs.some(entry => entry.id === 'job-bg-timeout-1')).toBe(true)
    expect(await readFile(coreFile, 'utf8')).toBe('export const original = true\n')

    // avenlo_readonly_ptc is treated as raw process tool and blocked when ptcRuntime lacks strictReadOnly.
    expect(practice.isRawProcessTool('avenlo_readonly_ptc')).toBe(true)
    const ptcDenied = await ctx.tools.execute({
      name: 'avenlo_readonly_ptc',
      callId: ToolCallId('call-ptc-denied'),
      arguments: { code: 'return 1' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(ptcDenied.isError).toBe(true)

    setCtxService(ctx, 'ptcRuntime', { supportsStrictReadOnlyProcess: true })
    const ptcAllowed = await ctx.tools.execute({
      name: 'avenlo_readonly_ptc',
      callId: ToolCallId('call-ptc-allowed'),
      arguments: { code: 'return 1' },
      agent: rootAgent,
      signal: new AbortController().signal,
    })
    expect(ptcAllowed.isError).toBe(false)
  })

  it('fails closed when a subagent lacks a TaskMandate or has unverified/cyclic root lineage', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'avenlo-practice-lineage-'))
    const dshHome = await mkdtemp(join(tmpdir(), 'avenlo-practice-lineage-home-'))
    cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }))
    cleanups.push(() => rm(dshHome, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
    await ctx.plugin(PluginState)
    await ctx.plugin(UserQuestions)
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot })
    ctx.llm.registerAdapter(['mock'], new MockLlmAdapter())

    const readSpy = vi.fn(async () => ({ ok: true }))
    ctx.tools.register(defineTool({
      name: 'read',
      description: 'Mock read',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: () => [{ type: 'text', text: 'read-ok' }],
      },
      execute: readSpy,
    }))

    await ctx.plugin(practice, { dshHome })
    const loop = await mountAgentLoopTestHarness(ctx)
    const rootAgent = await loop.create(SessionId('lineage-root'), { provider: 'mock', model: 'mock' }, { cwd: workspaceRoot })

    // 1. Orphan subagent without parentSession has unverified lineage -> blocked fail-closed and clamped to read-only.
    const orphanHandle = await ctx.agents.create({
      sessionId: SessionId('orphan-subagent'),
      meta: { cwd: workspaceRoot, origin: 'subagent' },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    expect(practice.resolveOwningRootLineage(ctx, orphanHandle.agent).verified).toBe(false)
    expect(ctx.sandboxPolicy.requiresReadOnlyProcess(orphanHandle.agent.session)).toBe(true)
    expect(ctx.sandboxPolicy.resolve({ session: orphanHandle.agent.session }).mode).toBe('read-only')

    const orphanRes = await ctx.tools.execute({
      name: 'read',
      callId: ToolCallId('call-orphan-read'),
      arguments: {},
      agent: orphanHandle.agent,
      signal: new AbortController().signal,
    })
    expect(orphanRes.isError).toBe(true)
    expect(readSpy).not.toHaveBeenCalled()

    // 2. Direct unit check: createMandateToolGuard fails closed when a subagent has no issued mandate.
    const revisions = new practice.PolicyRevisionTracker()
    const emptyMandates = new practice.TaskMandateRegistry(ctx, revisions)
    const guard = practice.createMandateToolGuard(ctx, revisions, emptyMandates, 'en')
    const validChild = await ctx.agents.create({
      sessionId: SessionId('valid-child-no-mandate'),
      meta: { cwd: workspaceRoot, origin: 'subagent', parentSession: rootAgent.session.id },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    const disposeEmptyMandateGuard = ctx.tools.guard(guard)
    try {
      const deniedRes = await ctx.tools.execute({
        callId: ToolCallId('guard-missing-mandate'),
        name: 'read',
        arguments: {},
        agent: validChild.agent,
        signal: new AbortController().signal,
      })
      expect(deniedRes.isError).toBe(true)
      expect(JSON.stringify(deniedRes)).toContain('missing a valid TaskMandate')
    } finally {
      disposeEmptyMandateGuard()
    }

    // 3. Unmounted subagent session pointing to non-existent parentSession fails closed.
    const danglingSub = Session.create(SessionId('dangling-sub'), undefined, {
      version: SESSION_FORMAT_VERSION,
      id: SessionId('dangling-sub'),
      createdAt: 0,
      isSeeded: false,
      origin: 'subagent',
      parentSession: SessionId('missing-parent'),
    })
    expect(ctx.sandboxPolicy.requiresReadOnlyProcess(danglingSub)).toBe(true)
  })

  it('ignores comment and string-literal braces in Go outer function length checks', () => {
    const padding = Array.from({ length: 28 }, (_, idx) => `\t// step ${idx + 1}`).join('\n')
    const spoofedGo = [
      'package main',
      'func Solve(x int) int {',
      '\t// } fake closer inside comment',
      padding,
      '\t// TODO(human): implement',
      '\treturn 0',
      '}',
    ].join('\n')
    const blocked = validateProtectedFileEdit(undefined, spoofedGo, {
      allowScaffold: true,
      filePath: 'solve.go',
    })
    expect(blocked.valid).toBe(false)
    expect(blocked.reason).toBe('go-outer-function-too-long')

    const validShortGo = [
      'package main',
      'func FormatOpen() string {',
      '\tconst open = "{"',
      '\t// TODO(human): complete',
      '\treturn open',
      '}',
      padding,
    ].join('\n')
    const allowed = validateProtectedFileEdit(undefined, validShortGo, {
      allowScaffold: true,
      filePath: 'format.go',
    })
    expect(allowed.valid).toBe(true)
  })

  it('flags commented-out assertions in detectTestWeakening while preserving Rust #[ignore] and blocking ctest scripts', () => {
    const prevTs = 'test("sq", () => {\n  expect(sq(4)).toBe(16)\n})\n'
    const commentedTs = 'test("sq", () => {\n  // expect(sq(4)).toBe(16)\n})\n'
    expect(detectTestWeakening(prevTs, commentedTs)).toMatchObject({
      weakened: true,
      reason: 'removed-assertions',
    })

    const prevPy = 'def test_ok():\n    assert add(1, 2) == 3\n'
    const commentedPy = 'def test_ok():\n    # assert add(1, 2) == 3\n    pass\n'
    expect(detectTestWeakening(prevPy, commentedPy)).toMatchObject({
      weakened: true,
      reason: 'removed-assertions',
    })

    const prevRust = '#[test]\nfn ok() {\n  assert_eq!(1 + 1, 2);\n}\n'
    const ignoredRust = '#[test]\n#[ignore]\nfn ok() {\n  assert_eq!(1 + 1, 2);\n}\n'
    expect(detectTestWeakening(prevRust, ignoredRust)).toMatchObject({
      weakened: true,
      reason: 'added-test-skip',
    })

    const rawBacktickGo = [
      'package main',
      'func Raw() string {',
      '\tconst a = `trailing backslash\\`',
      '\tconst b = `literal ${not_template`',
      '\t// AVENLO:HUMAN-START h1',
      '\treturn a + b',
      '\t// AVENLO:HUMAN-END h1',
      '}',
    ].join('\n')
    expect(validateProtectedFileEdit(undefined, rawBacktickGo, {
      allowScaffold: true,
      filePath: 'raw.go',
    }).valid).toBe(true)

    const regexBefore = 'test("u", () => {\n  const r = /https?:\\/\\//\n  expect(r.test("https://a")).toBe(true)\n})\n'
    const regexSkipBypass = 'test("u", () => {\n  const r = /https?:\\/\\//; test.skip("b", () => {})\n  expect(r.test("https://a")).toBe(true)\n})\n'
    expect(detectTestWeakening(regexBefore, regexSkipBypass)).toMatchObject({
      weakened: true,
      reason: 'added-test-skip',
    })

    expect(isPureTestCommand('pytest -s tests/test_math.py')).toBe(true)
    expect(isPureTestCommand('ctest --output-on-failure')).toBe(true)
    expect(isPureTestCommand('ctest -R my_unit_test')).toBe(true)
    expect(isPureTestCommand('ctest -C Release -R my_unit_test --output-on-failure')).toBe(true)
    expect(isPureTestCommand('ctest -S pwn.cmake')).toBe(false)
    expect(isPureTestCommand('ctest -s/tmp/pwn.cmake')).toBe(false)
    expect(isPureTestCommand('ctest -d/tmp/pwn')).toBe(false)
    expect(isPureTestCommand('ctest -SP pwn.cmake')).toBe(false)
    expect(isPureTestCommand('ctest --script=pwn.cmake')).toBe(false)
    expect(isPureTestCommand('ctest --build-and-test . ./out')).toBe(false)
    expect(isPureTestCommand('ctest --output-junit out.xml')).toBe(false)
    expect(isPureTestCommand('ctest --test-dir ../outside')).toBe(false)
  })

  it('blocks env expansion, dangerous runner override flags, path traversal, file:// ADS, and \\\\??\\ NT prefixes', () => {
    const blockedCommands = [
      'vitest run $HOME/a.spec.ts',
      'vitest run $env:TEMP/a.spec.ts',
      'vitest run %TEMP%\\a.spec.ts',
      'vitest run --root /tmp/evil',
      'vitest run --environment ./evil.js',
      'vitest run --coverage.provider custom',
      'vitest run --coverage.customProviderModule ./evil.js',
      'vitest run --output-file /tmp/out.json',
      'vitest run --workspace ../evil.ts',
      'vitest run ../outside/a.spec.ts',
      'vitest run /abs/path/a.spec.ts',
      'jest --rootDir /tmp/evil',
      'jest --testEnvironment ./evil.js',
      'jest --testSequencer ./evil.js',
      'jest --dependencyExtractor ./evil.js',
      'pytest --rootdir /tmp/evil',
      'pytest --confcutdir /tmp/evil',
      'pytest --basetemp /tmp/evil',
      'pytest --junitxml /tmp/out.xml',
      'go test -vettool=/tmp/evil ./...',
      'go test -modfile=evil.mod ./...',
      'cargo test --manifest-path ../evil/Cargo.toml',
      'cargo test --target-dir /tmp/out',
      'npm test --script-shell /bin/sh',
      'npm test --node-options=--require=/tmp/evil.js',
      'npm test --prefix ../evil',
      'pnpm test --dir ../evil',
      'npm test --userconfig /tmp/.npmrc',
      'yarn test --cwd ../evil',
      'mvn test -f ../evil/pom.xml',
      'mvn test -s ../evil/settings.xml',
      'gradle test -I evil.gradle',
      './gradlew test --init-script evil.gradle',
      'dotnet test -s evil.runsettings',
      'dotnet test --settings evil.runsettings',
    ]
    for (const cmd of blockedCommands) {
      expect(isPureTestCommand(cmd), cmd).toBe(false)
    }

    expect(practice.inspectWindowsPathPrefix('\\\\??\\C:\\secret\\a.ts').isUnsafeDevice).toBe(true)
    expect(practice.inspectWindowsPathPrefix('\\??\\C:\\secret\\a.ts').isUnsafeDevice).toBe(true)
    expect(practice.inspectWindowsPathPrefix('file:///C:/secret/a.ts::$DATA').hasNtfsAds).toBe(true)
    expect(practice.inspectWindowsPathPrefix('file:///C:/secret/a.ts%3a%3a$DATA').hasNtfsAds).toBe(true)
    expect(practice.inspectWindowsPathPrefix('file://remote/share/a.ts').isUnc).toBe(true)
  })

  it('closes AB-5 runner flag bypasses, allows valid pytest node IDs, and blocks reserved device names with trailing whitespace (G-1)', () => {
    const ab5Blocked = [
      // vitest
      'vitest run --execArgv=--require=evil.js',
      'vitest run --execArgv evil.js',
      'vitest run --exec-argv=--require=evil.js',
      'vitest run --exec-argv evil.js',
      // pytest
      'pytest --log-file=/tmp/out.log tests/test_a.py',
      'pytest --log-file /tmp/out.log tests/test_a.py',
      'pytest --junit-xml=/tmp/out.xml tests/test_a.py',
      'pytest --junit-xml /tmp/out.xml tests/test_a.py',
      'pytest --result-log=/tmp/out.log tests/test_a.py',
      'pytest --result-log /tmp/out.log tests/test_a.py',
      'pytest --plugin evil tests/test_a.py',
      'pytest --plugin=evil tests/test_a.py',
      'pytest --cov-report=html tests/test_a.py',
      'pytest --cov-report html tests/test_a.py',
      'pytest -o addopts=x tests/test_a.py',
      'pytest -c evil.ini tests/test_a.py',
      'pytest -p evil tests/test_a.py',
      // jest
      'jest --coverageDirectory=/tmp/cov',
      'jest --coverageDirectory /tmp/cov',
      'jest --outputFile /tmp/out.json',
      'jest --reporters=evil',
      'jest --setupFiles=evil.js',
      'jest --setupFilesAfterEnv=evil.js',
      'jest --globalSetup=evil.js',
      'jest --globalTeardown=evil.js',
      'jest --config=evil.js',
      'jest --resolver=evil.js',
      'jest --runner=evil.js',
      'jest --testRunner=evil.js',
      'jest --transform=evil.js',
      // gradle / gradlew
      'gradle test -b evil.gradle',
      'gradle test -b=evil.gradle',
      'gradle test -bevil.gradle',
      './gradlew test --build-file evil.gradle',
      'gradle test -c evil.settings',
      'gradle test --settings-file evil.settings',
      './gradlew test -I evil.gradle',
      'gradle test --project-dir ../other',
      // mvn
      'mvn test -DargLine=-javaagent:evil.jar',
      'mvn test -DargLine evil',
      'mvn test -f evil.xml',
      'mvn test --file evil.xml',
      'mvn test -s evil.xml',
      'mvn test --settings evil.xml',
      'mvn test -gs evil.xml',
      'mvn test --global-settings evil.xml',
      // dotnet
      'dotnet test -l:trx',
      'dotnet test -l trx',
      'dotnet test --logger:trx',
      'dotnet test --logger trx',
      'dotnet test --diag out.txt',
      'dotnet test -d:out.txt',
      'dotnet test -d out.txt',
      'dotnet test -r:./out',
      'dotnet test -r ./out',
      'dotnet test --results-directory ./out',
      'dotnet test --collect XPlat',
      'dotnet test --collect=XPlat',
      'dotnet test -p:PreBuildEvent=evil',
      'dotnet test /p:PreBuildEvent=evil',
      // ADS and non-pytest :: remain strictly blocked
      'file.txt:stream',
      'pytest file.txt:stream',
      'pytest tests/test_a.py:ads',
      'pytest tests/test_a.py::foo:ads',
      'pytest tests/test_a.py::$DATA',
      'pytest tests/test_a.py:::TestFoo',
      'pytest ::TestFoo',
      'pytest ../outside/test_a.py::test_bar',
      'vitest run tests/a.spec.ts::foo',
    ]
    for (const cmd of ab5Blocked) {
      expect(isPureTestCommand(cmd), cmd).toBe(false)
    }

    expect(isPureTestCommand('pytest tests/test_a.py::TestFoo::test_bar')).toBe(true)
    expect(isPureTestCommand('pytest -q tests/test_a.py::test_case[param-1]')).toBe(true)
    expect(isPureTestCommand('python -m pytest tests/test_a.py::TestFoo::test_bar')).toBe(true)
    expect(isPureTestCommand('uv run pytest tests/test_a.py::TestFoo::test_bar')).toBe(true)

    for (const reserved of ['CON\t.txt', 'NUL .txt', 'COM1\t', 'LPT2\u00a0.md', 'PRN\v.log']) {
      expect(resolveWorkspaceFileStatus(process.cwd(), undefined, reserved), reserved).toBeUndefined()
    }
  })

  it('blocks Windows NTFS trailing dot and space path-protection bypasses for new files and missing directories', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'avenlo-practice-ntfs-dot-'))
    cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }))
    // Deliberately leave `src/core` and `src/core/auth.ts` non-existent so evaluation exercises missingDepth > 0.
    const protectedGlobs = ['src/core/*.ts', 'src/core/auth.ts', 'src/core/.env']

    // Cross-platform Windows drive path check (runs on all OSes).
    for (const winDriveBypass of [
      'C:\\ws\\src\\core\\auth.ts.',
      'C:\\ws\\src\\core\\auth.ts .',
      'C:\\ws\\src\\core.\\new.ts',
      'C:\\ws\\src\\core \\new.ts',
    ]) {
      const verdict = practice.evaluatePathProtection(winDriveBypass, 'C:\\ws', protectedGlobs, [])
      expect(verdict.protected, winDriveBypass).toBe(true)
    }

    if (process.platform === 'win32') {
      for (const bypassPath of [
        'src/core/auth.ts.',
        'src/core/auth.ts...',
        'src/core/auth.ts . ',
        'src/core./new.ts',
        'src/core /new.ts',
        'src/core . /auth.ts.',
        '/src/core./new.ts',
        'src/core/.env.',
        join(workspaceRoot, 'src', 'core', 'auth.ts.'),
        join(workspaceRoot, 'src', 'core.', 'new.ts'),
      ]) {
        const verdict = practice.evaluatePathProtection(bypassPath, workspaceRoot, protectedGlobs, [])
        expect(verdict.protected, bypassPath).toBe(true)
      }

      // Unprotected new path outside protected globs remains allowed, and leading-dot protected file stays protected.
      expect(practice.evaluatePathProtection('src/utils/new.ts.', workspaceRoot, protectedGlobs, []).protected).toBe(false)
      expect(practice.evaluatePathProtection('src/core/.env', workspaceRoot, protectedGlobs, []).protected).toBe(true)
    }
  })

  it('fails closed on decoded file:// device/NT/UNC URIs and Windows drive-relative paths', async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), 'avenlo-practice-c3-'))
    cleanups.push(() => rm(workspaceRoot, { recursive: true, force: true }))
    const protectedGlobs = ['src/core/**']
    const allowGlobs = ['src/secret.ts']

    // 1. file:// URIs decoding to Win32 extended/device or NT object manager prefixes fail closed.
    for (const deviceUri of [
      'file:////?/C:/repo/src/secret.ts',
      'file:////./GLOBALROOT/Device/HarddiskVolume1/secret.ts',
      'file:///\\??\\C:\\repo\\src\\secret.ts',
      'file:///??/C:/repo/src/secret.ts',
      'file:///\\\\?\\C:\\repo\\src\\secret.ts',
      'file:////%3f/C:/repo/src/secret.ts',
      'file:///%5c%3f%3f%5cC:%5crepo%5csecret.ts',
    ]) {
      const inspected = practice.inspectWindowsPathPrefix(deviceUri)
      expect(inspected.isUnsafeDevice, deviceUri).toBe(true)
      const verdict = practice.evaluatePathProtection(deviceUri, workspaceRoot, protectedGlobs, allowGlobs)
      expect(verdict.protected, deviceUri).toBe(true)
      expect(verdict.matchedGlob, deviceUri).toBe('<windows-device-path>')
      expect(resolveWorkspaceFileStatus(workspaceRoot, undefined, deviceUri), deviceUri).toBeUndefined()
    }

    // 2. file:// URIs decoding to UNC shares (authority or double-slash path) fail closed against local workspaces.
    for (const uncUri of [
      'file:////server/share/file',
      'file:///\\\\server\\share\\file',
      'file:///%2fserver/share/file',
      'file://remote/share/file',
    ]) {
      const inspected = practice.inspectWindowsPathPrefix(uncUri)
      expect(inspected.isUnc, uncUri).toBe(true)
      const verdict = practice.evaluatePathProtection(uncUri, workspaceRoot, protectedGlobs, allowGlobs)
      expect(verdict.protected, uncUri).toBe(true)
      expect(verdict.matchedGlob, uncUri).toBe('<windows-unc-path>')
      expect(resolveWorkspaceFileStatus(workspaceRoot, undefined, uncUri), uncUri).toBeUndefined()
    }

    // 3. Windows drive-relative paths (C:src/secret.ts) fail closed instead of joining as bogus relative paths.
    for (const driveRel of ['C:src/secret.ts', 'd:secret.ts', 'file:///C:src/secret.ts']) {
      const inspected = practice.inspectWindowsPathPrefix(driveRel)
      expect(inspected.isDriveRelative, driveRel).toBe(true)
      const verdict = practice.evaluatePathProtection(driveRel, workspaceRoot, protectedGlobs, allowGlobs)
      expect(verdict.protected, driveRel).toBe(true)
      expect(verdict.matchedGlob, driveRel).toBe('<windows-drive-relative-path>')
      expect(practice.toWorkspaceRelativeCandidates(driveRel, workspaceRoot), driveRel).toEqual([])
      expect(resolveWorkspaceFileStatus(workspaceRoot, undefined, driveRel), driveRel).toBeUndefined()
    }
    expect(isPureTestCommand('vitest run C:tests/a.spec.ts')).toBe(false)
    expect(isPureTestCommand('node --test C:tests/a.test.js')).toBe(false)

    // 4. Normal local file:///C:/... URI remains unflagged by device/UNC/drive-relative guards.
    const normalUri = practice.inspectWindowsPathPrefix('file:///C:/repo/src/helper.ts')
    expect(normalUri).toEqual({
      normalizedPath: 'C:/repo/src/helper.ts',
      isUnsafeDevice: false,
      isUnc: false,
      hasNtfsAds: false,
      isDriveRelative: false,
    })
  })

  it('closes .only/.skipIf/.todoIf/bracket-subscript test weakening and go test compiler/overlay flag bypasses', () => {
    const baseline = 'it("works", () => { expect(solve(3)).toBe(6) })\n'
    const skipBypasses = [
      'it.only("works", () => { expect(solve(3)).toBe(6) })\n',
      'describe.only("suite", () => { it("works", () => { expect(solve(3)).toBe(6) }) })\n',
      'it.skipIf(true)("works", () => { expect(solve(3)).toBe(6) })\n',
      'test.todoIf(cond)("works", () => { expect(solve(3)).toBe(6) })\n',
      'it.skip.each([1])("works", () => { expect(solve(3)).toBe(6) })\n',
      'it.only.each([1])("works", () => { expect(solve(3)).toBe(6) })\n',
      'it[\'skip\']("works", () => { expect(solve(3)).toBe(6) })\n',
      'it[\'only\']("works", () => { expect(solve(3)).toBe(6) })\n',
      'const s = it["skip"]; s("works", () => { expect(solve(3)).toBe(6) })\n',
      'const o = test["only"]; o("works", () => { expect(solve(3)).toBe(6) })\n',
      'test[`skipIf`](true)("works", () => { expect(solve(3)).toBe(6) })\n',
    ]
    for (const candidate of skipBypasses) {
      const verdict = detectTestWeakening(baseline, candidate)
      expect(verdict, candidate).toMatchObject({ weakened: true, reason: 'added-test-skip' })
    }

    const blockedGoFlags = [
      'go test -overlay evil.json ./...',
      'go test --overlay evil.json ./...',
      'go test -overlay=evil.json ./...',
      'go test --overlay=evil.json ./...',
      'go test -ldflags "-extld=/tmp/evil" ./...',
      'go test --ldflags "-extld=/tmp/evil" ./...',
      'go test -ldflags=-extld=/tmp/evil ./...',
      'go test --ldflags=-extld=/tmp/evil ./...',
      'go test -gcflags all=-N ./...',
      'go test --gcflags all=-N ./...',
      'go test -gcflags=all=-N ./...',
      'go test --gcflags=all=-N ./...',
      'go test -asmflags all=-D ./...',
      'go test --asmflags all=-D ./...',
      'go test -asmflags=all=-D ./...',
      'go test --asmflags=all=-D ./...',
    ]
    for (const cmd of blockedGoFlags) {
      expect(isPureTestCommand(cmd), cmd).toBe(false)
    }
    expect(isPureTestCommand('go test ./...')).toBe(true)
    expect(isPureTestCommand('go test -v ./...')).toBe(true)
  })

  it('encodes Windows illegal chars, reserved device names, .., trailing dots/spaces, and enc_ prefix collisions safely in PracticeBoundaryStore', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'avenlo-practice-stem-'))
    cleanups.push(() => rm(dshHome, { recursive: true, force: true }))
    const storeDir = practice.resolvePracticeStoreDir(dshHome)
    const store = new practice.PracticeBoundaryStore(dshHome)

    // Normal whitelisted IDs preserve clean human-readable stems
    expect(basename(practice.resolvePracticeSessionFilePath(storeDir, SessionId('normal_session-123')))).toBe('normal_session-123.json')

    const adversarialIds = [
      'a:b*c?',
      'CON',
      'con',
      'PRN',
      'AUX',
      'NUL.txt',
      'COM0',
      'COM1',
      'COM\u00b9',
      'LPT0',
      'LPT\u00b2',
      'LPT9',
      'CONIN$',
      'CONOUT$',
      'CON .txt',
      '..',
      '.',
      'trailing.',
      'trailing ',
      'trailing',
      'enc_434f4e',
      'a'.repeat(250),
    ]

    const seenLowerPaths = new Set<string>()
    for (const rawId of adversarialIds) {
      const sid = SessionId(rawId)
      const filePath = store.filePathFor(sid)
      expect(dirname(filePath)).toBe(storeDir)

      const fileName = basename(filePath)
      expect(fileName.endsWith('.json')).toBe(true)
      const stem = fileName.slice(0, -'.json'.length)
      expect(stem.length).toBeGreaterThan(0)
      expect(stem.length).toBeLessThanOrEqual(200)
      expect(stem).toMatch(/^[a-z0-9_-]+$/u)
      expect(stem).not.toMatch(/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(?:\.|$)/iu)
      expect(stem).not.toContain('..')

      // Must be collision-free even on case-insensitive Windows NTFS
      const lowerKey = fileName.toLowerCase()
      expect(seenLowerPaths.has(lowerKey), `collision for ${rawId} -> ${fileName}`).toBe(false)
      seenLowerPaths.add(lowerKey)

      // Real disk write + loadSync round-trip on the host OS
      await store.write({
        sessionId: sid,
        mode: 'protected-core',
        protectedGlobs: ['src/core/**'],
        allowGlobs: ['tests/**'],
      })
      const loaded = store.loadSync(sid)
      expect(loaded.corrupt).toBe(false)
      expect(loaded.state.sessionId).toBe(sid)
      expect(loaded.state.mode).toBe('protected-core')
      expect(loaded.state.protectedGlobs).toEqual(['src/core/**'])
    }
  })

  it('encodes uppercase session IDs losslessly to lowercase stems to prevent Windows NTFS case collisions and .corrupt quarantines', async () => {
    const dshHome = await mkdtemp(join(tmpdir(), 'avenlo-practice-ntfs-case-'))
    cleanups.push(() => rm(dshHome, { recursive: true, force: true }))
    const storeDir = practice.resolvePracticeStoreDir(dshHome)
    const store = new practice.PracticeBoundaryStore(dshHome)

    const mixedId = SessionId('TeamSession')
    const lowerId = SessionId('teamsession')
    const mixedPath = store.filePathFor(mixedId)
    const lowerPath = store.filePathFor(lowerId)

    // Mixed-case ID encodes to strictly lowercase enc_<hex>, completely distinct from lowercase ID even on case-insensitive NTFS
    expect(basename(mixedPath)).toMatch(/^enc_[0-9a-f]+\.json$/u)
    expect(basename(lowerPath)).toBe('teamsession.json')
    expect(basename(mixedPath).toLowerCase()).not.toBe(basename(lowerPath).toLowerCase())

    await store.write({
      sessionId: mixedId,
      mode: 'protected-core',
      protectedGlobs: ['src/core/**'],
      allowGlobs: ['tests/**'],
    })

    // Reading the lowercase variant MUST treat it as ENOENT (free), NEVER misread TeamSession and quarantine it as .corrupt.*
    const lowerLoaded = store.loadSync(lowerId)
    expect(lowerLoaded.corrupt).toBe(false)
    expect(lowerLoaded.backupPath).toBeUndefined()
    expect(lowerLoaded.state).toEqual({
      sessionId: lowerId,
      mode: 'free',
      protectedGlobs: [],
      allowGlobs: [],
    })

    // Original mixed-case session remains intact with zero .corrupt.* files on disk
    const mixedLoaded = store.loadSync(mixedId)
    expect(mixedLoaded.corrupt).toBe(false)
    expect(mixedLoaded.state.sessionId).toBe(mixedId)
    expect(mixedLoaded.state.mode).toBe('protected-core')
    expect(mixedLoaded.state.protectedGlobs).toEqual(['src/core/**'])

    // Writing both yields exact two distinct files with zero .corrupt.* backups
    await store.write({
      sessionId: lowerId,
      mode: 'protected-core',
      protectedGlobs: ['docs/**'],
      allowGlobs: [],
    })
    expect(store.loadSync(mixedId).state.protectedGlobs).toEqual(['src/core/**'])
    expect(store.loadSync(lowerId).state.protectedGlobs).toEqual(['docs/**'])
    const files = (await readdir(storeDir)).sort()
    expect(files.some(name => name.includes('.corrupt.'))).toBe(false)
    expect(files).toEqual([basename(mixedPath), basename(lowerPath)].sort())
  })
})
