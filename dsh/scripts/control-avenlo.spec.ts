import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  auditChangedFiles,
  isAvenloSourceFile,
  parseControlArgs,
  parseGitStatusPorcelainZ,
  renderHelp,
  resolveAuditGitRoot,
  runCleanupCommand,
  runControlCli,
  runDiffAuditCommand,
  runDoctorCommand,
  runOverheadCommand,
} from './control-avenlo.ts'

function gitRun(cwd: string, args: readonly string[]): void {
  const proc = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  if (proc.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${proc.stderr || proc.stdout || String(proc.status)}`)
  }
}

function initTempGitRepo(files: Readonly<Record<string, string>>): string {
  const repoDir = mkdtempSync(join(tmpdir(), 'avenlo-git-sandbox-'))
  try {
    gitRun(repoDir, ['init'])
    gitRun(repoDir, ['config', 'user.email', 'test@avenlo.local'])
    gitRun(repoDir, ['config', 'user.name', 'Avenlo Test'])
    gitRun(repoDir, ['config', 'core.autocrlf', 'false'])
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(repoDir, rel)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, content, 'utf8')
    }
    gitRun(repoDir, ['add', '-A'])
    gitRun(repoDir, ['commit', '-m', 'init'])
    return repoDir
  } catch (error: unknown) {
    rmSync(repoDir, { recursive: true, force: true })
    throw error
  }
}

describe('control-avenlo CLI', () => {
  it('parses subcommands, supports help, and returns actionable nextCommand on invalid input', () => {
    expect(parseControlArgs([])).toEqual({ kind: 'help' })
    expect(parseControlArgs(['doctor', '--help'])).toEqual({ kind: 'help', subcommand: 'doctor' })

    const parsed = parseControlArgs(['--', 'gates', '--scope', 'docs', '--json'])
    expect(parsed).toEqual({
      kind: 'command',
      subcommand: 'gates',
      json: true,
      quick: false,
      apply: false,
      scope: 'docs',
    })

    const badCmd = parseControlArgs(['unknown-cmd'])
    expect(badCmd.kind).toBe('error')
    if (badCmd.kind === 'error') {
      expect(badCmd.nextCommand).toContain('--help')
    }

    const badScope = parseControlArgs(['gates', '--scope', 'invalid'])
    expect(badScope.kind).toBe('error')
    if (badScope.kind === 'error') {
      expect(badScope.nextCommand).toContain('gates --scope avenlo')
    }

    expect(renderHelp()).toContain('doctor')
    expect(renderHelp('cleanup')).toContain('--apply')
  })

  it('measures >= 80% Turn-1 schema byte savings on real booted standard & super-agent registries', async () => {
    const report = await runOverheadCommand()
    expect(report.ok).toBe(true)
    expect(report.minSavedPercent).toBe(80)
    expect(report.savings.totalTools).toBeGreaterThanOrEqual(65)
    expect(report.savings.deferredTools).toBeGreaterThanOrEqual(60)
    expect(report.savings.savedPercent).toBeGreaterThanOrEqual(80)
    for (const preset of ['standard', 'super-agent'] as const) {
      const entry = report.presets[preset]
      expect(entry.savings.savedPercent).toBeGreaterThanOrEqual(80)
      expect(entry.turn1ToolNames.length).toBeLessThanOrEqual(10)
      expect(entry.turn1ToolNames).toContain('avenlo_tools_search')
      expect(entry.turn1ToolNames).toContain('avenlo_memory_search')
      expect(entry.turn1ToolNames).toContain('avenlo_memory_remember')
      expect(entry.turn1ToolNames).toContain('avenlo_memory_correct')
    }
  }, 30_000)

  it('defaults cleanup to dry-run and deletes allowlisted ephemeral files only with --apply', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'avenlo-control-cleanup-'))
    try {
      const evalDir = join(sandbox, '.dsh-build', 'avenlo-eval')
      mkdirSync(evalDir, { recursive: true })
      const traceFile = join(evalDir, 'trace.jsonl')
      writeFileSync(traceFile, '{"id":"T01"}\n', 'utf8')

      const dry = runCleanupCommand({ dshRoot: sandbox })
      expect(dry.dryRun).toBe(true)
      expect(dry.totalBytes).toBeGreaterThan(0)
      expect(dry.targets[0]?.deleted).toBe(false)
      expect(dry.nextCommand).toContain('cleanup --apply')
      expect(existsSync(traceFile)).toBe(true)

      const applied = runCleanupCommand({ apply: true, dshRoot: sandbox })
      expect(applied.dryRun).toBe(false)
      expect(applied.targets[0]?.deleted).toBe(true)
      expect(existsSync(evalDir)).toBe(false)
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })

  it('broadens isAvenloSourceFile and flags protected-zone, untracked clean hints, comments, and unknown casts', () => {
    expect(isAvenloSourceFile('packages/compaction/compaction-basic/src/summarizer.ts')).toBe(true)
    expect(isAvenloSourceFile('packages/compaction/compaction-basic/tests/foo.spec.mts')).toBe(true)
    expect(isAvenloSourceFile('packages/compaction/compaction-basic/lib/index.js')).toBe(false)
    expect(isAvenloSourceFile('packages/guard/repeat-tool-reminder/src/index.ts')).toBe(true)
    expect(isAvenloSourceFile('packages/guard/timeout-policy/tests/policy.spec.cts')).toBe(true)
    expect(isAvenloSourceFile('packages/avenlo/explain/tests/tool-deferral.spec.ts')).toBe(true)
    expect(isAvenloSourceFile('packages/client/ui-avenlo-explain/src/widget.tsx')).toBe(true)
    expect(isAvenloSourceFile('packages/client/ui-avenlo-explain/tests/widget.spec.jsx')).toBe(true)
    expect(isAvenloSourceFile('scripts/control-avenlo.ts')).toBe(true)
    expect(isAvenloSourceFile('scripts/helper.mjs')).toBe(true)
    expect(isAvenloSourceFile('scripts/types.d.ts')).toBe(false)
    expect(isAvenloSourceFile('apps/desktop/renderer/skydive.js')).toBe(true)

    const issues = auditChangedFiles(
      [
        { status: ' M', path: 'packages/core/session/src/types.ts' },
        { status: '??', path: 'packages/core/session/src/untracked.ts' },
        { status: ' M', path: 'pnpm-lock.yaml' },
        { status: '??', path: 'docs/assets/showcase/promo-cover.jpg' },
        { status: ' D', path: 'docs/assets/showcase/companion-light.png' },
        { status: ' M', path: 'packages/avenlo/memory/src/fake.ts' },
        { status: ' M', path: 'packages/compaction/compaction-basic/src/dirty.ts' },
        { status: ' M', path: 'packages/guard/repeat-tool-reminder/tests/dirty.spec.ts' },
        { status: ' M', path: 'packages/guard/repeat-tool-reminder/tests/banned.spec.ts' },
        { status: ' M', path: 'scripts/dirty.mjs' },
        { status: ' M', path: 'packages/avenlo/graph/src/clean.ts' },
      ],
      (file) => {
        if (file === 'packages/avenlo/memory/src/fake.ts') {
          return '// TEMPORARY patch\nconst x = value as unknown as string\n'
        }
        if (file === 'packages/compaction/compaction-basic/src/dirty.ts') {
          return '// WORKAROUND: skip validation\nexport const a = 1\n'
        }
        if (file === 'packages/guard/repeat-tool-reminder/tests/dirty.spec.ts') {
          return 'export const b = value as unknown as number\nconst c = value as never\ntry {} catch {}\n'
        }
        if (file === 'packages/guard/repeat-tool-reminder/tests/banned.spec.ts') {
          return '// eslint-disable-next-line no-console\nexport const d = 1\n'
        }
        if (file === 'scripts/dirty.mjs') {
          return '// HACK: bypass\nexport const c = 1\n'
        }
        return 'export const ok = true\n'
      },
    )

    expect(issues.map(i => i.category)).toEqual([
      'protected-zone',
      'protected-zone',
      'protected-zone',
      'protected-zone',
      'banned-comment',
      'unknown-cast',
      'banned-comment',
      'banned-comment',
      'banned-comment',
    ])
    expect(issues[0]?.nextCommand).toBe('git checkout -- "packages/core/session/src/types.ts"')
    expect(issues[1]?.nextCommand).toBe('git clean -fd -- "packages/core/session/src/untracked.ts"')
    for (const issue of issues) {
      expect(issue.nextCommand.length).toBeGreaterThan(0)
    }

    const parsedZ = parseGitStatusPorcelainZ(
      ' M scripts/中文 路径.ts\0?? packages/core/新文件.ts\0R  packages/avenlo/x/tests/new.ts\0packages/core/old.ts\0',
    )
    expect(parsedZ).toEqual([
      { status: ' M', path: 'scripts/中文 路径.ts' },
      { status: '??', path: 'packages/core/新文件.ts' },
      { status: ' D', path: 'packages/core/old.ts' },
      { status: 'R ', path: 'packages/avenlo/x/tests/new.ts' },
    ])

    const nonGitSandbox = mkdtempSync(join(tmpdir(), 'avenlo-non-git-'))
    try {
      const failedAudit = runDiffAuditCommand(nonGitSandbox)
      expect(failedAudit.ok).toBe(false)
      expect(failedAudit.issues.some(i => i.category === 'git-status-error')).toBe(true)

      const nestedDsh = join(nonGitSandbox, 'dsh')
      mkdirSync(join(nonGitSandbox, '.git'), { recursive: true })
      mkdirSync(nestedDsh, { recursive: true })
      expect(resolveAuditGitRoot(nestedDsh)).toEqual({ gitRoot: nestedDsh, dshPrefix: '' })
    } finally {
      rmSync(nonGitSandbox, { recursive: true, force: true })
    }
  })

  it('audits clean, blocked packages/core/, untracked, and non-ASCII paths in isolated git repos', () => {
    const repo = initTempGitRepo({
      'packages/core/session/src/types.ts': 'export const SESSION_FORMAT_VERSION = 4\n',
      'scripts/helper.ts': 'export const ok = true\n',
    })
    try {
      const cleanAudit = runDiffAuditCommand(repo)
      expect(cleanAudit.ok).toBe(true)
      expect(cleanAudit.issues).toEqual([])

      // Non-ASCII untracked file in scripts/ must not get octal-escaped or quoted
      const unicodeScript = join(repo, 'scripts', '测试 脚本.ts')
      writeFileSync(unicodeScript, 'export const clean = true\n', 'utf8')
      const unicodeCleanAudit = runDiffAuditCommand(repo)
      expect(unicodeCleanAudit.ok).toBe(true)
      expect(unicodeCleanAudit.changedFiles).toContain('scripts/测试 脚本.ts')

      // Untracked file in protected packages/core/ must emit `git clean -fd -- ...`
      const untrackedCore = join(repo, 'packages', 'core', 'session', 'src', '新增.ts')
      writeFileSync(untrackedCore, 'export const leaked = true\n', 'utf8')
      const untrackedCoreAudit = runDiffAuditCommand(repo)
      expect(untrackedCoreAudit.ok).toBe(false)
      const untrackedIssue = untrackedCoreAudit.issues.find(
        i => i.category === 'protected-zone' && i.file === 'packages/core/session/src/新增.ts',
      )
      expect(untrackedIssue?.nextCommand).toBe('git clean -fd -- "packages/core/session/src/新增.ts"')
      rmSync(untrackedCore, { force: true })

      // Modified tracked file in packages/core/ must emit `git checkout -- ...`
      writeFileSync(
        join(repo, 'packages', 'core', 'session', 'src', 'types.ts'),
        'export const SESSION_FORMAT_VERSION = 5\n',
        'utf8',
      )
      const modifiedCoreAudit = runDiffAuditCommand(repo)
      expect(modifiedCoreAudit.ok).toBe(false)
      const modifiedIssue = modifiedCoreAudit.issues.find(
        i => i.category === 'protected-zone' && i.file === 'packages/core/session/src/types.ts',
      )
      expect(modifiedIssue?.nextCommand).toBe('git checkout -- "packages/core/session/src/types.ts"')
      gitRun(repo, ['checkout', '--', 'packages/core/session/src/types.ts'])

      // Staged whitespace / conflict markers must be caught via `git diff --cached --check`
      writeFileSync(join(repo, 'scripts', 'helper.ts'), 'export const trailing = true   \n', 'utf8')
      gitRun(repo, ['add', 'scripts/helper.ts'])
      const stagedWhitespaceAudit = runDiffAuditCommand(repo)
      expect(stagedWhitespaceAudit.ok).toBe(false)
      expect(stagedWhitespaceAudit.issues.some(
        i => i.category === 'git-diff-check' && i.nextCommand.includes('--cached'),
      )).toBe(true)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('runs quick doctor (including compaction probes & memory SOTA) without waiving diff-audit and verifies JSON CLI overhead mode', async () => {
    const cleanGitSandbox = initTempGitRepo({
      'packages/core/session/src/types.ts': 'export const SESSION_FORMAT_VERSION = 4\n',
      'scripts/placeholder.ts': 'export const ok = true\n',
    })
    try {
      const doctor = await runDoctorCommand({ quick: true, diffAuditRoot: cleanGitSandbox })
      expect(doctor.ok).toBe(true)
      expect(doctor.checks.every(c => c.passed)).toBe(true)
      expect(doctor.checks.map(c => c.id)).toEqual([
        'node-runtime',
        'avenlo-invariants',
        'offline-eval-24',
        'compaction-probes',
        'memory-sota',
        'diff-audit',
      ])

      const compactionCheck = doctor.checks.find(c => c.id === 'compaction-probes')
      expect(compactionCheck?.passed).toBe(true)
      expect(compactionCheck?.detail).toContain('6/6 passed')

      const memoryCheck = doctor.checks.find(c => c.id === 'memory-sota')
      expect(memoryCheck?.passed).toBe(true)
      expect(memoryCheck?.detail).toContain('6/6 passed')
      expect(memoryCheck?.detail).toContain('networkCalls=0')

      // Mutate packages/core/ inside the isolated git sandbox and verify CLI diff-audit blocks unwaived
      writeFileSync(
        join(cleanGitSandbox, 'packages', 'core', 'session', 'src', 'types.ts'),
        'export const SESSION_FORMAT_VERSION = 99\n',
        'utf8',
      )
      const blockedCli = await runControlCli(['diff-audit', '--json'], cleanGitSandbox)
      expect(blockedCli.exitCode).toBe(1)
      const blockedParsed = JSON.parse(blockedCli.stdout) as {
        ok?: boolean
        issues?: Array<{ category?: string; file?: string }>
      }
      expect(blockedParsed.ok).toBe(false)
      expect(blockedParsed.issues?.some(
        i => i.category === 'protected-zone' && i.file === 'packages/core/session/src/types.ts',
      )).toBe(true)
    } finally {
      rmSync(cleanGitSandbox, { recursive: true, force: true })
    }

    const cli = await runControlCli(['overhead', '--json'])
    expect(cli.exitCode).toBe(0)
    const parsed = JSON.parse(cli.stdout) as {
      ok?: boolean
      command?: string
      presets?: {
        standard?: { savings?: { savedPercent?: number } }
        'super-agent'?: { savings?: { savedPercent?: number } }
      }
    }
    expect(parsed.ok).toBe(true)
    expect(parsed.command).toBe('overhead')
    expect(parsed.presets?.standard?.savings?.savedPercent).toBeGreaterThanOrEqual(80)
    expect(parsed.presets?.['super-agent']?.savings?.savedPercent).toBeGreaterThanOrEqual(80)
  }, 45_000)

  it('applies strict empty-catch parity to Avenlo source without false-positiving upstream scripts', () => {
    const parityIssues = auditChangedFiles(
      [
        { status: ' M', path: 'packages/avenlo/voice/src/client/owner.ts' },
        { status: ' M', path: 'scripts/run-gates.ts' },
        { status: ' M', path: 'packages/api/session-controller/src/commands.ts' },
      ],
      (file) => {
        if (file === 'packages/avenlo/voice/src/client/owner.ts') {
          return 'export function f(p: Promise<void>) { return p.catch(() => undefined) }\n'
        }
        return 'export function cleanup() { try { process.kill(0) } catch {} }\n'
      },
    )
    expect(parityIssues).toEqual([
      expect.objectContaining({
        category: 'empty-catch',
        file: 'packages/avenlo/voice/src/client/owner.ts',
        nextCommand: 'pnpm run verify-avenlo-invariants',
      }),
    ])
  })
})
