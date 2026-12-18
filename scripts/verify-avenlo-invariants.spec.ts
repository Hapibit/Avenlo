import { describe, expect, it } from 'vitest'
import {
  findCompanionBoundaryViolations,
  findEmptyCatchViolations,
  findFileSizeRatchetViolations,
  findLocalLeakViolations,
  findPluginStateViolations,
  findPotetoBoundaryViolations,
  findProtectedContextViolations,
  findReflectAndToolArgViolations,
  findRemoteAuthViolations,
  findToolContractViolations,
  findUnjustifiedOxlintDisableViolations,
  findUnknownCastViolations,
  findUnsafeTypeEscapeViolations,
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

  it('permanently blocks empty catch blocks and empty .catch(() => {}) handlers', () => {
    const bad = findEmptyCatchViolations(
      'packages/avenlo/voice/src/example.ts',
      [
        'try { work() } catch {}',
        'try { work() } catch { /* silent */ }',
        'void run().catch(() => {})',
        'void run().catch(function() { /* ignored */ })',
      ].join('\n'),
    )
    expect(bad.map(v => v.rule)).toEqual([
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
    ])

    const clean = findEmptyCatchViolations(
      'packages/avenlo/voice/src/clean.ts',
      [
        'try { work() } catch (err) { console.debug(err) }',
        'void run().catch(() => undefined)',
      ].join('\n'),
    )
    expect(clean).toEqual([])
  })

  it('blocks `as any` casts and `@ts-ignore`/`@ts-nocheck` directives while ignoring string literals', () => {
    const bad = findUnsafeTypeEscapeViolations(
      'packages/avenlo/memory/src/example.ts',
      [
        'const x = raw as any',
        '// @ts-ignore suppress error',
        '/* @ts-nocheck */',
      ].join('\n'),
    )
    expect(bad.map(v => v.rule)).toEqual([
      'no-as-any-in-avenlo',
      'no-ts-ignore-in-avenlo',
      'no-ts-ignore-in-avenlo',
    ])

    const clean = findUnsafeTypeEscapeViolations(
      'packages/avenlo/memory/src/clean.ts',
      'const doc = "@ts-ignore is banned; do not write as any"\n',
    )
    expect(clean).toEqual([])
  })

  it('enforces the file-size ratchet on new and legacy oversized files', () => {
    const ratchet = { maxNewFileLines: 3, legacyCeilings: { 'packages/avenlo/memory/src/big.ts': 5 } }
    expect(findFileSizeRatchetViolations('packages/avenlo/memory/src/new.ts', 'a\nb\nc\nd', ratchet).map(v => v.rule))
      .toEqual(['file-size-ratchet'])
    expect(findFileSizeRatchetViolations('packages/avenlo/memory/src/big.ts', '1\n2\n3\n4\n5', ratchet))
      .toEqual([])
    expect(findFileSizeRatchetViolations('packages/avenlo/memory/src/big.ts', '1\n2\n3\n4\n5\n6', ratchet).map(v => v.rule))
      .toEqual(['file-size-ratchet'])
  })

  it('blocks unbound Reflect.get(...)(...) calls and raw Reflect.get(args, ...) inside defineTool.execute()', () => {
    const bad = findReflectAndToolArgViolations(
      'packages/avenlo/explain/src/bad.ts',
      [
        'const ok = (Reflect.get(turns, "has") as (id: unknown) => boolean)(sessionId)',
        'defineTool({ name: "x", execute(rawArgs) { return Reflect.get(rawArgs, "alias") } })',
      ].join('\n'),
    )
    expect(bad.map(v => v.rule)).toEqual([
      'no-unbound-reflect-get-call',
      'no-raw-reflect-get-tool-args',
    ])

    const clean = findReflectAndToolArgViolations(
      'packages/avenlo/explain/src/clean.ts',
      [
        'const hasFn = Reflect.get(turns, "has")',
        'const ok = typeof hasFn === "function" && Reflect.apply(hasFn, turns, [sessionId]) === true',
      ].join('\n'),
    )
    expect(clean).toEqual([])
  })

  it('enforces non-empty tool descriptions, non-empty parameter enums, and unique avenlo_* tool names', () => {
    const bad = findToolContractViolations([
      {
        file: 'packages/avenlo/memory/src/a.ts',
        source: [
          'const SHARED_NAME = "avenlo_shared_const"',
          'defineTool({ name: "avenlo_demo_tool", description: "short", parameters: { mode: { type: "string", enum: [] as const } }, execute() {} })',
          'defineTool({ name: "avenlo_missing_desc", parameters: {}, execute() {} })',
          'defineTool({ name: SHARED_NAME, description: cond ? "tiny" : "Valid long description.", parameters: {}, execute() {} })',
        ].join('\n'),
      },
      {
        file: 'packages/avenlo/graph/src/b.ts',
        source: [
          'defineTool({ name: "avenlo_demo_tool", description: "Valid duplicate tool description.", parameters: {}, execute() {} })',
          'defineTool({ name: SHARED_NAME, description: "Duplicate via shared constant.", parameters: {}, execute() {} })',
        ].join('\n'),
      },
    ])
    expect(bad.map(v => v.rule)).toEqual([
      'no-empty-tool-description',
      'no-empty-tool-param-enum',
      'no-empty-tool-description',
      'no-empty-tool-description',
      'no-duplicate-avenlo-tool-names',
      'no-duplicate-avenlo-tool-names',
    ])

    const clean = findToolContractViolations([
      {
        file: 'packages/avenlo/memory/src/good.ts',
        source: 'const TOOL = "avenlo_good_tool"\ndefineTool({ name: TOOL, description: "Search durable facts cleanly.", parameters: { mode: { type: "string", enum: ["a", "b"] } }, execute() {} })',
      },
    ])
    expect(clean).toEqual([])
  })

  it('enforces Poteto Layer-2 guiding invariants (planMode serviceFor, no timed WebRTC unmute, exhaustive MemoryRecord keys)', () => {
    const rawPlan = findPotetoBoundaryViolations(
      'packages/api/session-controller/src/control.ts',
      'const pm = ctx.get(\'planMode\')',
    )
    expect(rawPlan.map(v => v.rule)).toEqual(['no-raw-ctx-plan-mode'])
    expect(rawPlan[0]?.what).toContain('serviceFor')

    const presetAwarePlan = findPotetoBoundaryViolations(
      'packages/api/session-controller/src/control.ts',
      'const pm = agentPresets?.serviceFor(agent, \'planMode\') ?? ctx.get(\'planMode\')',
    )
    expect(presetAwarePlan).toEqual([])

    const timedUnmute = findPotetoBoundaryViolations(
      'packages/avenlo/voice/src/client/aliyun-webrtc.ts',
      'setTimeout(() => { audioElement.muted = false }, 650)',
    )
    expect(timedUnmute.map(v => v.rule)).toEqual(['no-timed-webrtc-unmute'])
    expect(timedUnmute[0]?.what).toContain('output_audio_buffer.started')

    const nonExhaustiveKeys = findPotetoBoundaryViolations(
      'packages/avenlo/memory/src/store-usage.ts',
      'const CONTENT_SCALAR_KEYS = [\'id\', \'text\'] as const',
    )
    expect(nonExhaustiveKeys.map(v => v.rule)).toEqual(['memory-content-keys-exhaustive'])

    const exhaustiveKeys = findPotetoBoundaryViolations(
      'packages/avenlo/memory/src/store-usage.ts',
      'const CONTENT_KEY_MODES = { id: \'scalar\' } as const satisfies Record<Exclude<keyof MemoryRecord, \'useCount\'>, \'scalar\'>',
    )
    expect(exhaustiveKeys).toEqual([])
  })

  it('prevents remote-auth exemptions from bleeding across methods, scopes planMode per function, and requires reasons on oxlint-disable (including after template literals)', () => {
    const bleedingRemote = findRemoteAuthViolations(
      'packages/avenlo/demo/src/remote.ts',
      `class Demo {
        // ${REMOTE_AUTH_EXEMPT_MARKER} public health ping
        ping() { return 'ok' }
        @Remote('secret')
        secretWrite(x: string) { return x }
      }`,
    )
    expect(bleedingRemote.violations.map(v => v.rule)).toEqual(['remote-owner-auth'])
    expect(bleedingRemote.violations[0]?.what).toContain('secretWrite')

    const splitPlanMode = findPotetoBoundaryViolations(
      'packages/api/session-controller/src/bad.ts',
      `function good(ctx: any, agent: any) { return ctx.agentPresets.serviceFor(agent, 'planMode') }
      function bad(ctx: any) { return ctx.get('planMode') }`,
    )
    expect(splitPlanMode.map(v => v.rule)).toEqual(['no-raw-ctx-plan-mode'])
    expect(splitPlanMode[0]?.line).toBe(2)

    const oxlintChecks = findUnjustifiedOxlintDisableViolations(
      'packages/avenlo/demo/src/a.ts',
      [
        'const tpl = `hello ${String(1)} world`',
        '// oxlint-disable-next-line typescript/no-explicit-any',
        'const x = 1',
        '/* oxlint-disable typescript/no-deprecated -- Legacy fallback when AudioWorklet is unavailable. */',
        '/* oxlint-disable typescript/no-deprecated --   */',
        '// oxlint-disable-line no-console',
      ].join('\n'),
    )
    expect(oxlintChecks.map(v => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 2, rule: 'no-unjustified-oxlint-disable' },
      { line: 5, rule: 'no-unjustified-oxlint-disable' },
      { line: 6, rule: 'no-unjustified-oxlint-disable' },
    ])

    const jsxLiteral = findUnjustifiedOxlintDisableViolations(
      'packages/client/ui-avenlo-demo/src/view.tsx',
      'export const view = () => <div>\n// oxlint-disable-next-line no-console\n</div>\n',
    )
    expect(jsxLiteral).toEqual([])
  })

  it('inspects comments before and after template expressions and recognizes @Remote exempt comments before modifiers', () => {
    const leadingTpl = findWorkaroundCommentViolations(
      'packages/avenlo/demo/src/tpl-leading.ts',
      '/* WORKAROUND */ `${1}`',
    )
    expect(leadingTpl.map(v => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 1, rule: 'no-workaround-comments' },
    ])

    const trailingTpl = findUnsafeTypeEscapeViolations(
      'packages/avenlo/demo/src/tpl-trailing.ts',
      'const x = `${1}` // @ts-ignore',
    )
    expect(trailingTpl.map(v => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 1, rule: 'no-ts-ignore-in-avenlo' },
    ])

    const modifierExempt = findRemoteAuthViolations(
      'packages/avenlo/demo/src/remote-modifier.ts',
      `class Demo {
        @Remote()
        // ${REMOTE_AUTH_EXEMPT_MARKER} public
        async foo() { return 'ok' }
        @Remote()
        async bar() { return 'secret' }
      }`,
    )
    expect(modifierExempt.violations.map(v => v.rule)).toEqual(['remote-owner-auth'])
    expect(modifierExempt.violations[0]?.what).toContain('bar')
  })

  it('passes cleanly on the current repository (code invariants + outer doc links)', () => {
    const result = scanRepository()
    expect(result.checkedFiles).toBeGreaterThan(20)
    expect(result.remoteClasses).toBeGreaterThanOrEqual(7)
    expect(result.violations).toEqual([])
  }, 30_000)
})
