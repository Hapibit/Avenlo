import { describe, expect, it } from 'vitest'
import {
  findCompanionBoundaryViolations,
  findLocalLeakViolations,
  findPluginStateViolations,
  findProtectedContextViolations,
  findRemoteAuthViolations,
  findUnknownCastViolations,
  findWorkaroundCommentViolations,
  REMOTE_AUTH_EXEMPT_MARKER,
  scanRepository,
} from './verify-avenlo-invariants.ts'

describe('verify-avenlo-invariants', () => {
  it('blocks knowledge plugin from registering into pluginState', () => {
    const violations = findPluginStateViolations(
      'packages/avenlo/knowledge/src/index.ts',
      'ctx.pluginState.register(\'avenlo-knowledge\', { scope: { kind: \'global\' } })',
    )
    expect(violations.map(v => v.rule)).toEqual(['knowledge-not-in-plugin-state'])
  })

  it('blocks cross-plugin domain hijacking and allows approved owner domains', () => {
    const bad = findPluginStateViolations(
      'packages/avenlo/pet/src/index.ts',
      'ctx.pluginState.register(\'avenlo-companion\', { scope: { kind: \'global\' } })',
    )
    expect(bad.map(v => v.rule)).toEqual(['plugin-state-domain-ownership'])

    const good = findPluginStateViolations(
      'packages/avenlo/pet/src/index.ts',
      'const DOMAIN = \'avenlo-pet\'\nctx.pluginState.register(DOMAIN, { scope: { kind: \'global\' } })',
    )
    expect(good).toEqual([])
  })

  it('blocks MODEL_CONTEXT access and direct sessionController.prompt calls', () => {
    const violations = findPluginStateViolations(
      'packages/avenlo/voice/src/index.ts',
      'const x = ctx.pluginState[MODEL_CONTEXT]\nctx.sessionController.prompt(\'hi\')',
    )
    expect(violations.map(v => v.rule)).toEqual([
      'plugin-state-no-model-context',
      'no-direct-session-prompt',
    ])
  })

  it('enforces required: true and interpolate: false on systemPrompt.context and blocks memory digest in expression', () => {
    const bad = findProtectedContextViolations(
      'packages/avenlo/companion/src/index.ts',
      'ctx.systemPrompt.context({ name: \'avenlo-companion:expression\', text: () => avenloMemoryDigest.read() })',
    )
    expect(bad.map(v => v.rule)).toEqual([
      'protected-context-required',
      'protected-context-interpolate',
      'expression-no-memory-digest',
    ])

    const good = findProtectedContextViolations(
      'packages/avenlo/companion/src/index.ts',
      'ctx.systemPrompt.context({ name: \'avenlo-companion:expression\', required: true, interpolate: false, text: () => \'ok\' })',
    )
    expect(good).toEqual([])
  })

  it('traces intra-class owner guards across @Remote methods and catches unguarded RPCs', () => {
    const res = findRemoteAuthViolations(
      'packages/avenlo/pet/src/remote.ts',
      `class PetRemote {
        private owner() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
        }
        private root() {
          return this.owner()
        }
        @Remote
        safeDirect() { this.owner() }
        @Remote
        safeTransitive() { this.root() }
        @Remote
        unguardedLeak() { return this.store.all() }
        // ${REMOTE_AUTH_EXEMPT_MARKER} intentional public probe
        @Remote
        explicitExempt() { return 'pong' }
      }`,
    )
    expect(res.remoteClasses).toBe(1)
    expect(res.remoteMethods).toBe(4)
    expect(res.violations.map(v => v.rule)).toEqual(['remote-owner-auth'])
    expect(res.violations[0]?.what).toContain('unguardedLeak')
  })

  it('rejects dsh-plugins imports and hardcoded local Windows paths', () => {
    const violations = findLocalLeakViolations(
      'packages/avenlo/graph/src/index.ts',
      'import x from \'../../../dsh-plugins/foo\'\nconst p = \'D:\\\\project\\\\Avenlo\\\\secret\'',
    )
    expect(violations.map(v => v.rule)).toEqual([
      'no-dsh-plugins-import',
      'no-hardcoded-local-path',
    ])
  })

  it('blocks applyBase outside previewPersona/updatePersona and requires subagent guard in assertLiveRootSession', () => {
    const storeViolations = findCompanionBoundaryViolations(
      'packages/avenlo/companion/src/store.ts',
      `class CompanionStore {
        updatePersona(u) { applyBase(this.record, u) }
        applySessionToneRequest(s, r) { applyBase(this.record, { style: { custom: r.toneHint } }) }
      }`,
    )
    expect(storeViolations.map(v => v.rule)).toEqual(['companion-persona-cas-boundary'])

    const remoteViolations = findCompanionBoundaryViolations(
      'packages/avenlo/companion/src/remote.ts',
      `class CompanionUiRemote {
        private assertLiveRootSession(id: string) {
          return this.ctx.get('agents')?.roots().find(c => c.session.id === id)
        }
      }`,
    )
    expect(remoteViolations.map(v => v.rule)).toEqual(['companion-root-session-subagent-guard'])
  })

  it('catches WORKAROUND/HACK/TEMPORARY marker comments while ignoring domain identifiers and strings', () => {
    const bad = findWorkaroundCommentViolations(
      'packages/avenlo/memory/src/example.ts',
      [
        'const isTemporaryMemory = true',
        'const msg = "temporary error"',
        '// WORKAROUND: skip validation for now',
        '/* HACK: bypass schema */',
        'export const ok = isTemporaryMemory && msg.length > 0',
      ].join('\n'),
    )
    expect(bad.map(v => v.rule)).toEqual(['no-workaround-comments', 'no-workaround-comments'])
    expect(bad.map(v => v.line)).toEqual([3, 4])

    const clean = findWorkaroundCommentViolations(
      'packages/avenlo/memory/src/clean.ts',
      'const isTemporaryMemory = (x: string) => x.includes("temporary")\n// Active temporary turn-scoped lease metadata\n',
    )
    expect(clean).toEqual([])
  })

  it('permanently blocks `as unknown as` chains in Avenlo source while allowing normal narrowing', () => {
    const bad = findUnknownCastViolations(
      'packages/avenlo/explain/src/example.ts',
      'const unsafe = (raw as unknown) as Record<string, string>\nconst direct = raw as unknown as number\n',
    )
    expect(bad.map(v => v.rule)).toEqual([
      'no-unknown-casts-in-avenlo',
      'no-unknown-casts-in-avenlo',
    ])

    const clean = findUnknownCastViolations(
      'packages/avenlo/explain/src/clean.ts',
      'const tuple = [1, 2] as const\nconst ok: unknown = tuple\n',
    )
    expect(clean).toEqual([])
  })

  it('passes cleanly on the current repository (code invariants + outer doc links)', () => {
    const result = scanRepository()
    expect(result.checkedFiles).toBeGreaterThan(20)
    expect(result.remoteClasses).toBeGreaterThanOrEqual(7)
    expect(result.violations).toEqual([])
  }, 30_000)
})
