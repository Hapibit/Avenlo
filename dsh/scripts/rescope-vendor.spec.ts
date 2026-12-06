/** Recorded npm evidence stays intact while authored files and exact edits remain checked. */

import { describe, expect, it } from 'vitest'
import { exactEditState, isRescopeExcluded, rewriteVendorNames } from './rescope-vendor.ts'

const ANCHOR = '\n## Sync procedure'
const INSERTED = `\n15. **rescope**: one log entry.\n${ANCHOR}`
const upstreamCordis = 'cordis'

describe('rescope file selection', () => {
  it('preserves the recorded npm resolution', () => {
    expect(isRescopeExcluded('scripts/dependency-catalog/package-lock.json')).toBe(true)
  })

  it.each([
    'scripts/dependency-catalog/package.json',
    'scripts/dependency-catalog/source.ts',
    'scripts/other/package-lock.json',
    'packages/example/src/index.ts',
    'packages/example/package.json',
  ])('keeps %s subject to upstream package-name checks', (file) => {
    expect(isRescopeExcluded(file)).toBe(false)
  })
})

describe('Cordis product identifiers', () => {
  it('preserves an exact preset test case and still rewrites an upstream import on the same line', () => {
    const file = 'packages/experimental/agent-team-profile/tests/profile.spec.ts'
    const preset = `it.each(['standard', 'ptc', '${upstreamCordis}'] as const)('tests %s', check)`
    const upstream = `${preset}; const module = import('${upstreamCordis}')`
    const scoped = `${preset}; const module = import('@deepseek-ai/cordis')`
    expect(rewriteVendorNames(preset, file)).toEqual({ text: preset, lines: 0 })
    expect(rewriteVendorNames(upstream, file)).toEqual({ text: scoped, lines: 1 })
    expect(rewriteVendorNames(scoped, file)).toEqual({ text: scoped, lines: 0 })
    expect(rewriteVendorNames(scoped, file, true)).toEqual({ text: upstream, lines: 1 })
    expect(rewriteVendorNames(preset, 'packages/other/tests/independent.spec.ts').lines).toBe(1)
  })

  it.each([
    ['docs/subsystems/schedule.md', `Use the \`standard\`, \`${upstreamCordis}\`, and \`ptc\` presets.`],
    ['docs/subsystems/schedule.zh.md', `使用 \`standard\`、\`${upstreamCordis}\` 与 \`ptc\` preset。`],
    ['docs/user/guide/schedule.zh.md', `使用 \`standard\`、\`${upstreamCordis}\` 和 \`ptc\` preset。`],
    ['docs/upgrade-guide/v0.2.1-alpha.1/subagent-preset-composition/guide.md',
      `Use \`standard\`, \`ptc\`, and \`${upstreamCordis}\` delegation tools.`],
  ])('preserves the preset roster in %s while still rewriting a package reference', (file, roster) => {
    const prefix = `${roster} Install `
    expect(rewriteVendorNames(`${prefix}\`${upstreamCordis}\`.`, file)).toEqual({ text: `${prefix}\`@deepseek-ai/cordis\`.`, lines: 1 })
  })

  it('preserves a Web preset comment and still rewrites a bare YAML plugin name', () => {
    const file = 'packages/bundle/web-app/cordis.patch.yml'
    const comment = `    # reminder tools belong to the \`standard\`, \`${upstreamCordis}\`, and \`ptc\` presets,`
    expect(rewriteVendorNames(`${comment}\n- name: ${upstreamCordis}`, file)).toEqual({
      text: `${comment}\n- name: @deepseek-ai/cordis`, lines: 1,
    })
  })

  it.each([`${upstreamCordis}/inspect-query`, `${upstreamCordis}/inspect-query-resolved`])('preserves the %s event only at its listener site', (event) => {
    const file = 'packages/extensions/cordis-host-runner/tests/inspect-registry.spec.ts'
    const listener = `ctx.on('${event}', receive)`
    const upstream = `${listener}; const module = import('${event}')`
    const scoped = `${listener}; const module = import('@deepseek-ai/${event}')`
    expect(rewriteVendorNames(listener, file)).toEqual({ text: listener, lines: 0 })
    expect(rewriteVendorNames(upstream, file)).toEqual({ text: scoped, lines: 1 })
    expect(rewriteVendorNames(scoped, file, true)).toEqual({ text: upstream, lines: 1 })
    expect(rewriteVendorNames(listener, 'packages/other/tests/independent.spec.ts').lines).toBe(1)
  })

  it('retains the real package and its version as a checked dependency entry', () => {
    const file = 'packages/bundle/web-app/package.json'
    const version = '4.0.0-rc.7'
    const upstream = JSON.stringify({ dependencies: { [upstreamCordis]: version } })
    const scoped = JSON.stringify({ dependencies: { '@deepseek-ai/cordis': version } })
    expect(rewriteVendorNames(upstream, file)).toEqual({ text: scoped, lines: 1 })
    expect(rewriteVendorNames(scoped, file, true)).toEqual({ text: upstream, lines: 1 })
  })
})

describe('exactEditState', () => {
  it('classifies an insertion by its target form, so a duplicate is invalid', () => {
    expect(exactEditState(`log\n${ANCHOR}\n`, ANCHOR, INSERTED, 1)).toBe('pending')
    expect(exactEditState(`log${INSERTED}\n`, ANCHOR, INSERTED, 1)).toBe('applied')
    // The anchor survives an insertion, so counting the source form would have
    // called this pending and inserted the entry a second time.
    expect(exactEditState(`log${INSERTED}${INSERTED}\n`, ANCHOR, INSERTED, 1)).toBe('invalid')
    expect(exactEditState('log\n', ANCHOR, INSERTED, 1)).toBe('invalid')
  })

  it('classifies a deletion by its source form, and requires its remainder to survive', () => {
    const remainder = 'exclude:\n'
    const withEntries = 'exclude:\n  - cordis@4\n'
    expect(exactEditState(withEntries, withEntries, remainder, 1)).toBe('pending')
    expect(exactEditState(remainder, withEntries, remainder, 1)).toBe('applied')
    // Upstream dropped the whole field: the source form is gone, but so is the
    // remainder, so this is a moved site rather than a completed deletion.
    expect(exactEditState('unrelated:\n', withEntries, remainder, 1)).toBe('invalid')
  })

  it('requires a replacement to leave no source form and the exact target count', () => {
    expect(exactEditState('a = 1\n', 'a = 1', 'b = 2', 1)).toBe('pending')
    expect(exactEditState('b = 2\n', 'a = 1', 'b = 2', 1)).toBe('applied')
    expect(exactEditState('b = 2\nb = 2\n', 'a = 1', 'b = 2', 1)).toBe('invalid')
    // A moved or partially applied site: neither state is complete.
    expect(exactEditState('a = 1\nb = 2\n', 'a = 1', 'b = 2', 1)).toBe('invalid')
    expect(exactEditState('x\n', 'a = 1', 'b = 2', 1)).toBe('invalid')
  })
})
