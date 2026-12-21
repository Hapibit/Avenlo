import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  findBundlePrivacyLockViolationsFromYaml,
  findCompanionBoundaryViolations,
  findEmptyCatchViolations,
  findFileSizeRatchetViolations,
  findIncompleteWindowsDeviceRegexViolations,
  findLocalLeakViolations,
  findObservationFrameAtomicityViolations,
  findPluginStateViolations,
  findPotetoBoundaryViolations,
  findProtectedContextViolations,
  findReflectAndToolArgViolations,
  findRemoteAuthViolations,
  findSkydiveFastActionParityViolationsFromSources,
  findSkydiveReflexSafetyViolations,
  findToolContractViolations,
  findUnjustifiedOxlintDisableViolations,
  findUnknownCastViolations,
  findUnsafeTypeEscapeViolations,
  findWorkaroundCommentViolations,
  loadFileSizeRatchet,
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
        'void run().catch((err) => { if (err instanceof Error && err.message === "ENOENT") return undefined; throw err })',
        'const captured = run().catch(err => err)',
        'const ok = run().catch(() => false)',
        'try { work() } catch (err) { void body.cancel().catch(console.debug); console.warn(err) }',
      ].join('\n'),
    )
    expect(clean).toEqual([])

    const silentBypass = findEmptyCatchViolations(
      'packages/avenlo/voice/src/bypass.ts',
      [
        'void run().catch(() => undefined)',
        'void run().catch(() => null)',
        'try { work() } catch { void 0 }',
        'try { x() } catch (err) { void err }',
        'void run().catch(e => void e)',
        'void run().catch((e) => { void e })',
        'try { work() } catch { ;; }',
        'try { work() } catch (e) { e }',
        'try { work() } catch (e) { void [e] }',
        'try { work() } catch { void "" }',
        'function f() { try { return work() } catch (e) { void e; return [] } }',
        'const g = () => run().catch((e) => { void e; return [] })',
      ].join('\n'),
    )
    expect(silentBypass.map(v => v.rule)).toEqual([
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
      'no-empty-catch-in-avenlo',
    ])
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

    const badReflectApply = findPotetoBoundaryViolations(
      'packages/avenlo/companion/src/x.ts',
      'const out = Reflect.apply(fn, svc, [])',
    )
    expect(badReflectApply.map(v => v.rule)).toEqual(['no-cross-service-reflect-apply'])
    expect(badReflectApply[0]?.what).toContain('service-contracts.ts')

    const allowlistedToJson = findPotetoBoundaryViolations(
      'packages/avenlo/explain/src/tool-deferral-search.ts',
      'const out = Reflect.apply(toJson, value, [])',
    )
    expect(allowlistedToJson).toEqual([])

    const allowlistedSapiHandle = findPotetoBoundaryViolations(
      'packages/avenlo/voice/src/local-sapi-tts.ts',
      'Reflect.apply(method, handle, [])',
    )
    expect(allowlistedSapiHandle).toEqual([])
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

  it('enforces skydive_fast_action parity across protocol enum, voice union, and observation union', () => {
    const protocol = `function skydiveFastActionToolDefinition() {
      return { parameters: { properties: { action: { type: 'string', enum: ['click', 'press_key'] } } } }
    }`
    const voiceOk = 'export type SkydiveOmniFastAction = { readonly action: \'click\' } | { readonly action: \'press_key\' }'
    const obsOk = 'export type SkydiveOmniFastActionRequest = { readonly action: \'click\' } | { readonly action: \'press_key\' }'
    expect(findSkydiveFastActionParityViolationsFromSources({ protocol, voiceTypes: voiceOk, observationTypes: obsOk })).toEqual([])

    const obsDrift = 'export type SkydiveOmniFastActionRequest = { readonly action: \'click\' }'
    const drift = findSkydiveFastActionParityViolationsFromSources({ protocol, voiceTypes: voiceOk, observationTypes: obsDrift })
    expect(drift.map(v => v.rule)).toEqual(['skydive-fast-action-parity'])
    expect(drift[0]?.what).toContain('observation=[click]')

    // P1-5: Parameter drift, WebRTC parser drift, and prompt drift are all caught explicitly.
    const protocolWithParam = `function skydiveFastActionToolDefinition() {
      return { parameters: { properties: { action: { type: 'string', enum: ['click', 'press_key'] }, target_name: { type: 'string' } } } }
    }`
    const paramDrift = findSkydiveFastActionParityViolationsFromSources({
      protocol: protocolWithParam,
      voiceTypes: voiceOk,
      observationTypes: obsOk,
    })
    expect(paramDrift.some(v => v.what.includes('parameter drift'))).toBe(true)

    const voiceWithParam = 'export type SkydiveOmniFastAction = { readonly action: \'click\'; readonly targetName?: string } | { readonly action: \'press_key\' }'
    const obsWithParam = 'export type SkydiveOmniFastActionRequest = { readonly action: \'click\'; readonly targetName?: string } | { readonly action: \'press_key\' }'
    const parserAndPromptDrift = findSkydiveFastActionParityViolationsFromSources({
      protocol: protocolWithParam,
      voiceTypes: voiceWithParam,
      observationTypes: obsWithParam,
      webrtc: 'class X { #parseSkydiveFastAction(r) { if (action === "click") return { action } } }',
      prompts: 'export const SKYDIVE_FAST_ACTION_INSTRUCTIONS = "Use click only."',
    })
    expect(parserAndPromptDrift.some(v => v.what.includes('parser drift'))).toBe(true)
    expect(parserAndPromptDrift.some(v => v.what.includes('parser missing protocol fields'))).toBe(true)
    expect(parserAndPromptDrift.some(v => v.what.includes('prompt drift'))).toBe(true)
  })

  it('enforces atomic frame commits inside observation source', () => {
    const bad = findObservationFrameAtomicityViolations(
      'packages/avenlo/observation/src/skydive-initial-frame.ts',
      'captureStore.setTargetGeometry(sid, "screen", geo)\ncaptureStore["setLastScreenshot"](sid, entry)',
    )
    expect(bad.map(v => v.rule)).toEqual(['observation-atomic-frame-commit', 'observation-atomic-frame-commit'])
    expect(bad[0]?.what).toContain('frame-snapshot.ts')
    expect(findObservationFrameAtomicityViolations(
      'packages/avenlo/observation/src/frame-snapshot.ts',
      'captureStore.setTargetGeometry(sid, "screen", geo)\ncaptureStore.setLastScreenshot(sid, entry)',
    )).toEqual([])
  })

  it('blocks exemption contagion and read-only principal.kind fake guards on @Remote methods', () => {
    const res = findRemoteAuthViolations(
      'packages/avenlo/pet/src/remote.ts',
      `class ExploitRemote {
        /* ${REMOTE_AUTH_EXEMPT_MARKER} public health probe */
        @Remote ping() { return 1 }
        @Remote wipeAll() { this.ping(); return this.db.drop() }
        @Remote leak() { void this.ctx.invocation?.peer.principal.kind; return this.secret }
      }`,
    )
    expect(res.violations.map(v => v.rule)).toEqual(['remote-owner-auth', 'remote-owner-auth'])
    expect(res.violations[0]?.what).toContain('wipeAll')
    expect(res.violations[1]?.what).toContain('leak')
  })

  it('blocks angle-bracket casts, explicit any, unlinked @ts-expect-error, service aliases, and sibling-branch planMode bypasses', () => {
    const escapes = findUnsafeTypeEscapeViolations(
      'packages/avenlo/memory/src/x.ts',
      [
        '// @ts-expect-error bypass',
        '// @ts-expect-error tracked in #42',
        'const a = <any>raw',
        'const b: any = 1',
      ].join('\n'),
    )
    expect(escapes.map(v => v.rule)).toEqual([
      'no-as-any-in-avenlo',
      'no-explicit-any-in-avenlo',
      'no-ts-expect-error-in-avenlo',
    ])

    const angleUnknown = findUnknownCastViolations(
      'packages/avenlo/memory/src/x.ts',
      'const b = <string><unknown>raw',
    )
    expect(angleUnknown.map(v => v.rule)).toEqual(['no-unknown-casts-in-avenlo'])

    const aliasPrompt = findPluginStateViolations(
      'packages/avenlo/voice/src/a.ts',
      [
        'const sc = ctx.get("sessionController"); sc.prompt("spoof")',
        'const { sessionController: sc2 } = ctx; sc2.prompt("spoof2")',
        'ctx.get("sessionController")?.prompt("spoof3")',
      ].join('\n'),
    )
    expect(aliasPrompt.map(v => v.rule)).toEqual([
      'no-direct-session-prompt',
      'no-direct-session-prompt',
      'no-direct-session-prompt',
    ])

    const aliasPromptCtx = findProtectedContextViolations(
      'packages/avenlo/observation/src/a.ts',
      'const sp = ctx.get("systemPrompt"); sp.context({ name: "x", text: () => "hi" })',
    )
    expect(aliasPromptCtx.map(v => v.rule)).toEqual([
      'protected-context-required',
      'protected-context-interpolate',
    ])

    const siblingPlan = findPotetoBoundaryViolations(
      'packages/avenlo/companion/src/a.ts',
      'function f(ctx, a, flag) { if (flag) return ctx.get("planMode"); return ctx.agentPresets.serviceFor(a, "planMode") }',
    )
    expect(siblingPlan.map(v => v.rule)).toEqual(['no-raw-ctx-plan-mode'])

    const sequentialPlan = findPotetoBoundaryViolations(
      'packages/avenlo/companion/src/ok.ts',
      'function ok(ctx, a) { const p = ctx.get("agentPresets"); if (p) { const s = p.serviceFor(a, "planMode"); if (s) return s } return ctx.get("planMode") }',
    )
    expect(sequentialPlan).toEqual([])
  })

  it('enforces trailing-newline normalization, dual byte/statement ceilings, fail-closed ratchet load, DeepSeek disabled locks, and reflex key safety', () => {
    const ratchet = { maxNewFileLines: 3, maxNewFileBytes: 40, maxNewFileStatements: 4, legacyCeilings: {} }
    expect(findFileSizeRatchetViolations('packages/avenlo/memory/src/ok.ts', 'const a = 1\nconst b = 2\nconst c = 3\n', ratchet)).toEqual([])
    const packed = findFileSizeRatchetViolations('packages/avenlo/memory/src/packed.ts', 'a();b();c();d();e();', ratchet)
    expect(packed.map(v => v.rule)).toEqual(['file-size-ratchet'])
    expect(packed[0]?.what).toContain('AST statements')

    const emptyTmp = mkdtempSync(join(tmpdir(), 'avenlo-ratchet-missing-'))
    try {
      expect(() => loadFileSizeRatchet(emptyTmp)).toThrow('fail-closed')
    } finally {
      rmSync(emptyTmp, { recursive: true, force: true })
    }

    const privacyBad = findBundlePrivacyLockViolationsFromYaml(
      '- insert:\n  - id: session-log-deepseek\n    disabled: false\n  - id: deepseek-account\n    disabled: true\n  - id: session-telemetry-otel\n    disabled: true\n  - id: llm-deepseek-account\n    disabled: true\n',
      '- insert:\n  - id: desktop-product-telemetry\n    disabled: true\n  - id: product-analytics\n    disabled: false\n  - id: ui-settings-account\n    disabled: true\n  - id: account-controller\n    disabled: true\n  - id: ui-deepseek-model-label-1017\n    disabled: true\n  - id: ui-settings-session-log\n    disabled: true\n',
    )
    expect(privacyBad.map(v => v.rule)).toEqual(['bundle-deepseek-disabled', 'bundle-deepseek-disabled'])

    const badReflex = findSkydiveReflexSafetyViolations(
      'packages/avenlo/voice/src/skydive-reflex.ts',
      'const KEY_REFLEX_RULES = [[/enter/iu, "Enter", "回车"], [/del/iu, "Delete", "删除"], [/undo/iu, "Ctrl+Z", "撤回"]]',
    )
    expect(badReflex.map(v => v.rule)).toEqual([
      'skydive-reflex-no-destructive-keys',
      'skydive-reflex-no-destructive-keys',
      'skydive-reflex-no-destructive-keys',
    ])

    const badWinDevice = findIncompleteWindowsDeviceRegexViolations(
      'packages/avenlo/memory/src/memory-cards.ts',
      [
        'const BAD1 = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu',
        'const BAD2 = new RegExp("^(?:con|prn|aux|nul|lpt[1-9]|com\\\\d)$", "i")',
        'const BAD3 = /^(?:con|prn|aux|nul|conin\\$|conout\\$|com[0-9][¹²³]?|lpt[0-9][¹²³]?) *(?:\\.|$)/iu',
      ].join('\n'),
    )
    expect(badWinDevice.map(v => v.rule)).toEqual([
      'no-incomplete-windows-reserved-device-regex',
      'no-incomplete-windows-reserved-device-regex',
      'no-incomplete-windows-reserved-device-regex',
    ])
    expect(badWinDevice[0]?.what).toContain('CONIN$/CONOUT$')
    expect(badWinDevice[0]?.what).toContain('COM0/LPT0')
    expect(badWinDevice[0]?.what).toContain('¹²³')
    expect(badWinDevice[2]?.what).toContain('¹²³')
    expect(badWinDevice[2]?.what).toContain('trailing whitespace/extension')

    const goodWinDevice = findIncompleteWindowsDeviceRegexViolations(
      'packages/avenlo/memory/src/memory-cards.ts',
      'const GOOD = /^(?:con|prn|aux|nul|conin\\$|conout\\$|com[0-9¹²³]|lpt[0-9¹²³])\\s*(?:\\.|$)/iu',
    )
    expect(goodWinDevice).toEqual([])
  })

  it('passes cleanly on the current repository (code invariants + outer doc links)', () => {
    const result = scanRepository()
    expect(result.checkedFiles).toBeGreaterThan(20)
    expect(result.remoteClasses).toBeGreaterThanOrEqual(7)
    expect(result.violations).toEqual([])
  }, 30_000)
})
