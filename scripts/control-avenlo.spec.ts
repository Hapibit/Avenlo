import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  auditChangedFiles,
  parseControlArgs,
  renderHelp,
  resolveAuditGitRoot,
  runCleanupCommand,
  runControlCli,
  runDiffAuditCommand,
  runDoctorCommand,
  runOverheadCommand,
} from './control-avenlo.ts'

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

  it('measures >= 65% Turn-1 schema byte savings on the 40-tool Avenlo catalog', () => {
    const report = runOverheadCommand()
    expect(report.ok).toBe(true)
    expect(report.savings.totalTools).toBe(40)
    expect(report.savings.eagerTools).toBe(7)
    expect(report.savings.deferredTools).toBe(33)
    expect(report.savings.savedPercent).toBeGreaterThanOrEqual(65)
  })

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

  it('flags protected-zone edits, workaround comments, and unknown casts in diff-audit', () => {
    const issues = auditChangedFiles(
      [
        { status: ' M', path: 'packages/core/session/src/types.ts' },
        { status: ' M', path: 'pnpm-lock.yaml' },
        { status: '??', path: 'docs/assets/showcase/promo-cover.jpg' },
        { status: ' D', path: 'docs/assets/showcase/companion-light.png' },
        { status: ' M', path: 'packages/avenlo/memory/src/fake.ts' },
        { status: ' M', path: 'packages/avenlo/graph/src/clean.ts' },
      ],
      (file) => {
        if (file === 'packages/avenlo/memory/src/fake.ts') {
          return '// TEMPORARY patch\nconst x = value as unknown as string\n'
        }
        return 'export const ok = true\n'
      },
    )

    expect(issues.map(i => i.category)).toEqual([
      'protected-zone',
      'protected-zone',
      'protected-zone',
      'banned-comment',
      'unknown-cast',
    ])
    for (const issue of issues) {
      expect(issue.nextCommand.length).toBeGreaterThan(0)
    }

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

  it('runs quick doctor and JSON CLI overhead mode cleanly against the live repository', async () => {
    const doctor = await runDoctorCommand({ quick: true })
    expect(doctor.ok).toBe(true)
    expect(doctor.passedCount).toBe(doctor.totalCount)

    const cli = await runControlCli(['overhead', '--json'])
    expect(cli.exitCode).toBe(0)
    const parsed = JSON.parse(cli.stdout) as { ok?: boolean; command?: string }
    expect(parsed.ok).toBe(true)
    expect(parsed.command).toBe('overhead')
  }, 30_000)
})
