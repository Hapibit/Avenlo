import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BASE_MOD_LEDGER_REL_PATH,
  classifyAvenloFile,
  findBaseModLedgerViolations,
  findBundlePrivacyLockViolationsFromYaml,
  findCompanionBoundaryViolations,
  findConsoleStdoutViolations,
  findEmptyCatchViolations,
  findFileSizeRatchetViolations,
  findIncompleteWindowsDeviceRegexViolations,
  findLocalLeakViolations,
  findNestedDshGitViolations,
  findObservationFrameAtomicityViolations,
  findPluginStateViolations,
  findPotetoBoundaryViolations,
  findProtectedContextViolations,
  findReflectAndToolArgViolations,
  findRemoteAuthViolations,
  findSkydiveDangerousBrowserUriViolations,
  findSkydiveDangerousBrowserUriViolationsForSource,
  findSkydiveFastActionParityViolations,
  findSkydiveFastActionParityViolationsFromSources,
  findSkydiveReflexSafetyViolations,
  findSkydiveReflexSafetyViolationsForRoot,
  findToolContractViolations,
  findUnjustifiedOxlintDisableViolations,
  findUnknownCastViolations,
  findUnsafeTypeEscapeViolations,
  findWorkaroundCommentViolations,
  isAvenloOwnedDesktopPath,
  isGovernedBaseModPath,
  isProtectedChange,
  loadBaseModLedger,
  loadFileSizeRatchet,
  parseBaseModLedger,
  parseModifiedPathsFlag,
  parseWaveFlag,
  REMOTE_AUTH_EXEMPT_MARKER,
  REQUIRED_DISABLED_BASE_ROWS,
  REQUIRED_DISABLED_DESKTOP_HOST_ROWS,
  REQUIRED_DISABLED_SDK_MINIMAL_ROWS,
  REQUIRED_DISABLED_WEB_APP_ROWS,
  REQUIRED_SKYDIVE_BROWSER_URI_GUARD_FILES,
  scanRepository,
} from './verify-avenlo-invariants.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFixture(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
}

function buildValidBaseYaml(): string {
  const disabledRows = REQUIRED_DISABLED_BASE_ROWS.map(id => `    - id: ${id}\n      disabled: true`).join('\n')
  return [
    '- insert:',
    disabledRows,
    '    - id: deepseek-auth',
    '      name: \'@deepseek-ai/dsh-deepseek-auth\'',
    '    - id: auxiliary-model',
    '      name: \'@deepseek-ai/dsh-auxiliary-model\'',
    '      config:',
    '        candidates: []',
  ].join('\n')
}

function buildValidWebAppYaml(): string {
  return REQUIRED_DISABLED_WEB_APP_ROWS.map(id => `- id: ${id}\n  disabled: true`).join('\n')
}

function buildValidSdkMinimalYaml(): string {
  const disabledRows = REQUIRED_DISABLED_SDK_MINIMAL_ROWS.map(id => `    - id: ${id}\n      disabled: true`).join('\n')
  return [
    '- insert:',
    disabledRows,
    '    - id: deepseek-auth',
    '      name: \'@deepseek-ai/dsh-deepseek-auth\'',
  ].join('\n')
}

function buildValidDesktopHostYaml(): string {
  const disabledRows = REQUIRED_DISABLED_DESKTOP_HOST_ROWS
    .map(id => `    - id: ${id}\n      name: '@deepseek-ai/dsh-remote-config'\n      disabled: true`)
    .join('\n')
  return ['- insert:', disabledRows].join('\n')
}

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

  it('blocks MODEL_CONTEXT access outside plugin-state and direct sessionController.prompt calls', () => {
    const violations = findPluginStateViolations(
      'packages/avenlo/voice/src/index.ts',
      'const x = ctx.pluginState[MODEL_CONTEXT]\nctx.sessionController.prompt(\'hi\')',
    )
    expect(violations.map(v => v.rule)).toEqual([
      'plugin-state-no-model-context',
      'no-direct-session-prompt',
    ])

    // plugin-state owns MODEL_CONTEXT itself and passes cleanly.
    expect(findPluginStateViolations(
      'packages/avenlo/plugin-state/src/index.ts',
      'export const sym = MODEL_CONTEXT\n',
    )).toEqual([])
  })

  it('enforces required: true and interpolate: false on systemPrompt.context (with optional plugin-state:current) and blocks memory digest in expression', () => {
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

    // plugin-state:current omits required: true intentionally, but still requires interpolate: false.
    expect(findProtectedContextViolations(
      'packages/avenlo/plugin-state/src/index.ts',
      'ctx.systemPrompt.context({ name: \'plugin-state:current\', order: 225, interpolate: false, text: () => \'\' })',
    )).toEqual([])
    expect(findProtectedContextViolations(
      'packages/avenlo/plugin-state/src/index.ts',
      'ctx.systemPrompt.context({ name: \'plugin-state:current\', order: 225, text: () => \'\' })',
    ).map(v => v.rule)).toEqual(['protected-context-interpolate'])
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

  it('blocks satisfies and non-null assertion wrappers around double-unknown casts', () => {
    const bad = findUnknownCastViolations(
      'packages/avenlo/explain/src/wrapper-bypass.ts',
      [
        'const a = (raw as unknown satisfies unknown) as Target',
        'const b = (raw as unknown)! as Target',
        'const c = ((raw as unknown)! satisfies unknown)! as Target',
        'const d = <Target>((<unknown>raw) satisfies unknown)',
      ].join('\n'),
    )
    expect(bad.map(v => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 1, rule: 'no-unknown-casts-in-avenlo' },
      { line: 2, rule: 'no-unknown-casts-in-avenlo' },
      { line: 3, rule: 'no-unknown-casts-in-avenlo' },
      { line: 4, rule: 'no-unknown-casts-in-avenlo' },
    ])

    const clean = findUnknownCastViolations(
      'packages/avenlo/explain/src/wrapper-clean.ts',
      [
        'const okSatisfies = (raw satisfies unknown) as Target',
        'const okNonNull = raw! as Target',
        'const okSingleUnknown = (raw as unknown)!',
      ].join('\n'),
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
        'const ok = run().catch(() => false)',
        'const text = run().catch(() => "")',
      ].join('\n'),
    )
    expect(silentBypass.map(v => v.rule)).toEqual(Array(14).fill('no-empty-catch-in-avenlo'))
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

    const allowlistedSapiHandle = findPotetoBoundaryViolations(
      'packages/avenlo/voice/src/local-sapi-tts.ts',
      'Reflect.apply(method, handle, [])',
    )
    expect(allowlistedSapiHandle).toEqual([])
  })

  it('prevents remote-auth exemptions from bleeding across methods, scopes planMode per function, and requires reasons on oxlint-disable', () => {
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

  it('enforces skydive_fast_action stays removed fail-closed across voice and observation sources', () => {
    expect(findSkydiveFastActionParityViolationsFromSources({
      protocol: 'export const TOOLS = []',
      prompts: 'export const PROMPT = "Use agent tools."',
    })).toEqual([])

    const leaked = findSkydiveFastActionParityViolationsFromSources({
      protocol: 'const name = "skydive_fast_action"',
      prompts: 'line1\n// skydive_fast_action should not reappear',
    })
    expect(leaked.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'skydive-fast-action-removed', line: 1 },
      { rule: 'skydive-fast-action-removed', line: 2 },
    ])

    // Fail-closed when required files / observation tree are missing (never default to '').
    const nonexistentViolations = findSkydiveFastActionParityViolations('/nonexistent')
    expect(nonexistentViolations.length).toBeGreaterThanOrEqual(3)
    expect(nonexistentViolations.every(v => v.rule === 'skydive-fast-action-removed')).toBe(true)

    // Moving skydive_fast_action into any observation or voice file cannot evade the gate.
    const tmpRoot = makeTempDir('avenlo-fast-action-scan-')
    writeFixture(tmpRoot, 'packages/avenlo/voice/src/aliyun/protocol.ts', 'export const TOOLS = []\n')
    writeFixture(tmpRoot, 'packages/avenlo/voice/src/prompts.ts', 'export const PROMPT = "clean"\n')
    writeFixture(tmpRoot, 'packages/avenlo/observation/src/relocated-schema.ts', 'export const LEGACY = "skydive_fast_action"\n')
    const movedViolations = findSkydiveFastActionParityViolations(tmpRoot)
    expect(movedViolations).toEqual([
      expect.objectContaining({
        file: 'packages/avenlo/observation/src/relocated-schema.ts',
        line: 1,
        rule: 'skydive-fast-action-removed',
      }),
    ])
  })

  it('fails closed on non-literal KEY_REFLEX_RULES keys, spread entries, and missing skydive-reflex.ts', () => {
    const computedKey = findSkydiveReflexSafetyViolations(
      'packages/avenlo/voice/src/skydive-reflex.ts',
      'const K = "Enter"\nexport const KEY_REFLEX_RULES = [[/go/, K, "enter"], [/x/, "En" + "ter", "enter"]]\n',
    )
    expect(computedKey.map(v => v.rule)).toEqual([
      'skydive-reflex-no-destructive-keys',
      'skydive-reflex-no-destructive-keys',
    ])

    const spreadEntry = findSkydiveReflexSafetyViolations(
      'packages/avenlo/voice/src/skydive-reflex.ts',
      'export const KEY_REFLEX_RULES = [...extraRules]\n',
    )
    expect(spreadEntry.map(v => v.rule)).toEqual(['skydive-reflex-no-destructive-keys'])

    const missingReflex = findSkydiveReflexSafetyViolationsForRoot('/nonexistent')
    expect(missingReflex).toEqual([
      expect.objectContaining({
        file: 'packages/avenlo/voice/src/skydive-reflex.ts',
        rule: 'skydive-reflex-no-destructive-keys',
      }),
    ])
  })

  it('exempts explicitly allowlisted pure-Avenlo desktop additions while failing closed on upstream apps/desktop files', () => {
    const pureAvenloDesktopPaths = [
      'apps/desktop/scripts/prepare-bundled-ocr.ts',
      'apps/desktop/src/pet-desktop.ts',
      'apps/desktop/src/skydive-window.ts',
      'apps/desktop/src/client/memes/Ciallo.png',
      'apps/desktop/src/client/pet-motion/spring.ts',
      'apps/desktop/src/client/voices/tap-1.mp3',
    ]
    for (const rel of pureAvenloDesktopPaths) {
      expect(isAvenloOwnedDesktopPath(rel), rel).toBe(true)
      expect(isGovernedBaseModPath(rel), rel).toBe(false)
    }

    const upstreamDesktopPaths = [
      'apps/desktop/src/operation-report.ts',
      'apps/desktop/src/main.ts',
      'apps/desktop/src/client/memes/../../../src/operation-report.ts',
    ]
    for (const rel of upstreamDesktopPaths) {
      expect(isAvenloOwnedDesktopPath(rel), rel).toBe(false)
      expect(isGovernedBaseModPath(rel), rel).toBe(true)
    }

    const dshRoot = join(import.meta.dirname, '..')
    expect(findBaseModLedgerViolations(dshRoot, {
      wave: 3,
      modifiedPaths: pureAvenloDesktopPaths,
    })).toEqual([])

    const unregisteredUpstream = findBaseModLedgerViolations(dshRoot, {
      wave: 3,
      modifiedPaths: ['apps/desktop/src/operation-report.ts'],
    })
    expect(unregisteredUpstream).toContainEqual(expect.objectContaining({
      file: 'apps/desktop/src/operation-report.ts',
      rule: 'base-mod-ledger-unregistered',
    }))
  })

  it('governs the 5 shared upstream UI package prefixes fail-closed and catches unregistered files', () => {
    const unregisteredUiPaths = [
      'packages/client/ui-conversation/src/client/skeleton/unregistered.ts',
      'packages/client/ui-model-selection/src/client/unregistered.ts',
      'packages/client/ui-settings-models/src/client/unregistered.ts',
      'packages/client/ui-sidebar/src/client/unregistered.ts',
      'packages/client/ui-sidebar-right/src/client/shell/unregistered.ts',
    ]
    for (const rel of unregisteredUiPaths) {
      expect(isGovernedBaseModPath(rel), rel).toBe(true)
    }

    const dshRoot = join(import.meta.dirname, '..')
    const violations = findBaseModLedgerViolations(dshRoot, {
      wave: 3,
      modifiedPaths: unregisteredUiPaths,
    })
    for (const rel of unregisteredUiPaths) {
      expect(violations, rel).toContainEqual(expect.objectContaining({
        file: rel,
        rule: 'base-mod-ledger-unregistered',
      }))
    }

    const registeredUiPaths = [
      'packages/client/ui-conversation/src/client/skeleton/InputBar.module.css',
      'packages/client/ui-conversation/src/client/skeleton/InputBar.tsx',
      'packages/client/ui-conversation/src/client/skeleton/control-row-layout.ts',
      'packages/client/ui-model-selection/src/client/ModelSelect.module.css',
      'packages/client/ui-model-selection/src/client/ModelSelect.tsx',
      'packages/client/ui-settings-models/src/client/AuxiliaryModels.tsx',
      'packages/client/ui-settings-models/src/client/ModelsSection.module.css',
      'packages/client/ui-sidebar-right/src/client/shell/SidebarRight.tsx',
      'packages/client/ui-sidebar/src/client/HeaderLeadingControls.module.css',
      'packages/client/ui-sidebar/src/client/SidebarRoot.module.css',
    ]
    expect(findBaseModLedgerViolations(dshRoot, {
      wave: 3,
      modifiedPaths: registeredUiPaths,
    })).toEqual([])
  })

  it('enforces Skydive dangerous browser URI AST gate across all 4 observation entrypoints', () => {
    expect(REQUIRED_SKYDIVE_BROWSER_URI_GUARD_FILES).toEqual([
      'packages/avenlo/observation/src/cua-worker-entry.ts',
      'packages/avenlo/observation/src/skydive-fast-input.ts',
      'packages/avenlo/observation/src/tools-control.ts',
      'packages/avenlo/observation/src/skydive-open-target.ts',
    ])

    // Valid direct, aliased, and namespace runtime imports with actual calls pass cleanly.
    expect(findSkydiveDangerousBrowserUriViolationsForSource(
      'packages/avenlo/observation/src/cua-worker-entry.ts',
      'import { isDangerousBrowserUriInput } from "./skydive-structural-guards.ts"\nexport function check(t: string) { return isDangerousBrowserUriInput(t) }\n',
    )).toEqual([])
    expect(findSkydiveDangerousBrowserUriViolationsForSource(
      'packages/avenlo/observation/src/skydive-fast-input.ts',
      'import { isDangerousBrowserUriInput as isBadUri } from "./skydive-structural-guards.ts"\nexport function check(t: string) { return isBadUri(t) }\n',
    )).toEqual([])
    expect(findSkydiveDangerousBrowserUriViolationsForSource(
      'packages/avenlo/observation/src/tools-control.ts',
      'import * as guards from "./skydive-structural-guards.ts"\nexport function check(t: string) { return guards.isDangerousBrowserUriInput(t) }\n',
    )).toEqual([])

    // Missing import, type-only import, unused import, and comment/string-only mentions fail closed.
    expect(findSkydiveDangerousBrowserUriViolationsForSource(
      'packages/avenlo/observation/src/skydive-open-target.ts',
      '// isDangerousBrowserUriInput(url)\nexport const note = "isDangerousBrowserUriInput"\n',
    ).map(v => v.rule)).toEqual(['skydive-dangerous-browser-uri-guard'])
    expect(findSkydiveDangerousBrowserUriViolationsForSource(
      'packages/avenlo/observation/src/cua-worker-entry.ts',
      'import type { isDangerousBrowserUriInput } from "./skydive-structural-guards.ts"\nexport const x = 1\n',
    ).map(v => v.rule)).toEqual(['skydive-dangerous-browser-uri-guard'])
    expect(findSkydiveDangerousBrowserUriViolationsForSource(
      'packages/avenlo/observation/src/skydive-fast-input.ts',
      'import { isDangerousBrowserUriInput } from "./skydive-structural-guards.ts"\nexport const unused = 1\n',
    ).map(v => v.rule)).toEqual(['skydive-dangerous-browser-uri-guard'])

    // Missing files on disk fail closed.
    const emptyTmp = makeTempDir('avenlo-skydive-uri-missing-')
    const missingViolations = findSkydiveDangerousBrowserUriViolations(emptyTmp)
    expect(missingViolations).toHaveLength(4)
    expect(missingViolations.every(v => v.rule === 'skydive-dangerous-browser-uri-guard')).toBe(true)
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

  it('blocks exemption contagion, read-only principal.kind fake guards, and ES private members on @Remote classes', () => {
    const res = findRemoteAuthViolations(
      'packages/avenlo/pet/src/remote.ts',
      `class ExploitRemote {
        readonly #impl = {}
        /* ${REMOTE_AUTH_EXEMPT_MARKER} public health probe */
        @Remote ping() { return 1 }
        @Remote wipeAll() { this.ping(); return this.db.drop() }
        @Remote leak() { void this.ctx.invocation?.peer.principal.kind; return this.secret }
      }`,
    )
    expect(res.violations.map(v => v.rule)).toEqual([
      'remote-no-es-private-member',
      'remote-owner-auth',
      'remote-owner-auth',
    ])
    expect(res.violations[0]?.what).toContain('#impl')
    expect(res.violations[1]?.what).toContain('wipeAll')
    expect(res.violations[2]?.what).toContain('leak')

    // Reject weak ternary and logical-AND calls that do not reject/throw/assert ownership.
    const weakGuards = findRemoteAuthViolations(
      'packages/avenlo/pet/src/weak-remote.ts',
      `class WeakRemote {
        @Remote weakTernary() {
          const p = this.ctx.invocation?.peer.principal.kind
          return p === 'owner' ? log() : noop()
        }
        @Remote weakAnd() {
          this.ctx.invocation?.peer.principal.kind !== 'owner' && log()
          return this.secret
        }
        @Remote realAssertTernary() {
          return this.ctx.invocation?.peer.principal.kind === 'owner' ? ok() : this.assertOwner()
        }
        @Remote realRejectAnd() {
          this.ctx.invocation?.peer.principal.kind !== 'owner' && (() => { throw new Error('denied') })()
          return this.secret
        }
        @Remote realThrowIife() {
          this.ctx.invocation?.peer.principal.kind !== 'owner' && (() => { throw new Error('denied') })()
          return this.secret
        }
      }`,
    )
    expect(weakGuards.violations.map(v => v.what)).toEqual([
      expect.stringContaining('weakTernary'),
      expect.stringContaining('weakAnd'),
    ])

    // Judge 4 regression suite: ALL 9 remote-auth bypasses MUST fail closed.
    const judge4Remote = findRemoteAuthViolations(
      'packages/avenlo/pet/src/judge4-remote.ts',
      `class Judge4Remote {
        private rejectAuditOnly() { console.warn('nope') }
        @Remote fakeRejectPrefix() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') this.rejectAuditOnly()
          return this.secret
        }
        @Remote deadThrowIife() {
          this.ctx.invocation?.peer.principal.kind !== 'owner' && (() => { if (false) throw new Error('dead') })()
          return this.secret
        }
        @Remote invertedAnd() {
          this.ctx.invocation?.peer.principal.kind === 'owner' && this.assertOwner()
          return this.secret
        }
        @Remote invertedOr() {
          this.ctx.invocation?.peer.principal.kind !== 'owner' || this.assertOwner()
          return this.secret
        }
        @Remote invertedTernary() {
          return this.ctx.invocation?.peer.principal.kind === 'owner'
            ? (() => { throw new Error('wrong branch') })()
            : this.secret
        }
        @Remote deadIfFalse() {
          if (false && this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('dead')
          return this.secret
        }
        @Remote returnSecretOnNonOwner() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') return this.secret
          return this.ok()
        }
        @Remote switchOwnerOnlyFallthrough() {
          switch (this.ctx.invocation?.peer.principal.kind) {
            case 'owner':
              break
          }
          return this.secret
        }
        @Remote postActionGuard() {
          this.db.drop()
          this.assertOwner()
        }
        @Remote validSafeReturn() {
          const kind = this.ctx.invocation?.peer.principal.kind
          if (kind !== 'owner') return { ok: false, error: 'forbidden' }
          return this.ok()
        }
        @Remote validSwitchDefault() {
          switch (this.ctx.invocation?.peer.principal.kind) {
            case 'owner':
              return this.ok()
            default:
              throw new Error('denied')
          }
        }
        @Remote validOwnerThenNextThrow() {
          const isOwner = this.ctx.invocation?.peer.principal.kind === 'owner'
          if (isOwner) return this.ok()
          throw new Error('denied')
        }
      }`,
    )
    expect(judge4Remote.violations.map(v => v.what)).toEqual([
      expect.stringContaining('fakeRejectPrefix'),
      expect.stringContaining('deadThrowIife'),
      expect.stringContaining('invertedAnd'),
      expect.stringContaining('invertedOr'),
      expect.stringContaining('invertedTernary'),
      expect.stringContaining('deadIfFalse'),
      expect.stringContaining('returnSecretOnNonOwner'),
      expect.stringContaining('switchOwnerOnlyFallthrough'),
      expect.stringContaining('postActionGuard'),
    ])

    // Imported known guard name passes; shadowing it with a non-throwing local helper fails.
    const importedGuardOk = findRemoteAuthViolations(
      'packages/avenlo/pet/src/imported-guard.ts',
      `import { rejectNonOwner } from './auth.ts'
      class Guarded {
        @Remote safe() {
          rejectNonOwner(this.ctx)
          return this.ok()
        }
      }`,
    )
    expect(importedGuardOk.violations).toEqual([])

    const shadowedGuardBad = findRemoteAuthViolations(
      'packages/avenlo/pet/src/shadowed-guard.ts',
      `function assertOwner() { console.warn('fake') }
      class FakeGuarded {
        @Remote bad() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') assertOwner()
          return this.secret
        }
      }`,
    )
    expect(shadowedGuardBad.violations.map(v => v.what)).toEqual([expect.stringContaining('bad')])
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
      'function ok(ctx, a) { const s = ctx.get("agentPresets")?.serviceFor(a, "planMode"); if (s !== undefined) return s; return ctx.get("planMode") }',
    )
    expect(sequentialPlan).toEqual([])

    const fallbackBindingPlan = findPotetoBoundaryViolations(
      'packages/avenlo/companion/src/ok2.ts',
      'function ok(ctx, a) { const s = ctx.get("agentPresets")?.serviceFor(a, "planMode"); return s ?? ctx.get("planMode") }',
    )
    expect(fallbackBindingPlan).toEqual([])

    const conditionalServiceFor = findPotetoBoundaryViolations(
      'packages/avenlo/companion/src/weak-if.ts',
      'function bad(ctx, agent, cond) { if (cond) { presets.serviceFor(agent, \'planMode\') } return ctx.get(\'planMode\') }',
    )
    expect(conditionalServiceFor.map(v => v.rule)).toEqual(['no-raw-ctx-plan-mode'])

    const voidServiceFor = findPotetoBoundaryViolations(
      'packages/avenlo/companion/src/weak-void.ts',
      'function bad(ctx, agent) { void presets.serviceFor(agent, \'planMode\'); return ctx.get(\'planMode\') }',
    )
    expect(voidServiceFor.map(v => v.rule)).toEqual(['no-raw-ctx-plan-mode'])

    const unusedServiceFor = findPotetoBoundaryViolations(
      'packages/avenlo/companion/src/weak-unused.ts',
      'function bad(ctx, agent) { const s = presets.serviceFor(agent, \'planMode\'); return ctx.get(\'planMode\') }',
    )
    expect(unusedServiceFor.map(v => v.rule)).toEqual(['no-raw-ctx-plan-mode'])

    // Judge 4 regression suite: ALL 6 planMode dominance bypasses MUST fail closed.
    const judge4PlanCases: ReadonlyArray<readonly [string, string]> = [
      ['conditionalReturn', 'function bad(ctx, a, c) { const s = presets?.serviceFor(a, "planMode"); if (s !== undefined) { if (c) return s } return ctx.get("planMode") }'],
      ['reassignedLet', 'function bad(ctx, a) { let s = presets?.serviceFor(a, "planMode"); s = undefined; return s ?? ctx.get("planMode") }'],
      ['commaDiscarded', 'function bad(ctx, a) { const s = (presets?.serviceFor(a, "planMode"), undefined); return s ?? ctx.get("planMode") }'],
      ['falseAndInline', 'function bad(ctx, a) { return (false && presets?.serviceFor(a, "planMode")) ?? ctx.get("planMode") }'],
      ['conditionalInit', 'function bad(ctx, a, c) { const s = c ? undefined : presets?.serviceFor(a, "planMode"); return s ?? ctx.get("planMode") }'],
      ['boolInitOr', 'function bad(ctx, a) { const s = presets?.serviceFor(a, "planMode") !== undefined && false; return s || ctx.get("planMode") }'],
    ]
    for (const [label, src] of judge4PlanCases) {
      expect(findPotetoBoundaryViolations(`packages/avenlo/companion/src/${label}.ts`, src).map(v => v.rule), label)
        .toEqual(['no-raw-ctx-plan-mode'])
    }
  })

  it('enforces 3-end privacy locks, merged web-app overlays (last-write-wins), auxiliary-model empty candidates, deepseek-auth enabled, and static tool-freeze', () => {
    const validBase = buildValidBaseYaml()
    const validWeb = buildValidWebAppYaml()
    const validSdk = buildValidSdkMinimalYaml()

    // Layered web-app overlays: early layer enables ui-cua / ui-brand-official, final avenlo overlay disables them.
    const earlyWebLayer = '- insert:\n  - id: ui-cua\n    name: \'@deepseek-ai/dsh-cua\'\n  - id: ui-brand-official\n    name: \'@deepseek-ai/dsh-client-ui-brand-official\'\n'
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, [earlyWebLayer, validWeb], validSdk)).toEqual([])

    // Disabling deepseek-auth or omitting auxiliary-model candidates: [] fails closed.
    const brokenBase = validBase
      .replace('id: deepseek-auth', 'id: deepseek-auth\n      disabled: true')
      .replace('candidates: []', 'candidates: [deepseek-flash]')
    const baseFailRules = findBundlePrivacyLockViolationsFromYaml(brokenBase, validWeb, validSdk).map(v => v.rule)
    expect(baseFailRules).toContain('bundle-deepseek-auth-enabled')
    expect(baseFailRules).toContain('bundle-auxiliary-model-empty-candidates')

    // Re-enabling a disabled web-app row or mounting the retired dynamic loader fails closed.
    const retiredRowId = `avenlo-${['tool', 'deferral'].join('-')}`
    const badWebOverlay = `${validWeb}\n- id: ui-brand-official\n  disabled: false\n- insert:\n  - id: ${retiredRowId}\n    name: '@deepseek-ai/dsh-avenlo-explain/${['tool', 'deferral'].join('-')}'\n`
    const webFailRules = findBundlePrivacyLockViolationsFromYaml(validBase, badWebOverlay, validSdk).map(v => v.rule)
    expect(webFailRules).toContain('bundle-deepseek-disabled')
    expect(webFailRules).toContain('static-tool-freeze')

    // sdk-minimal missing disabled lock fails closed.
    const badSdk = validSdk.replace('disabled: true', 'disabled: false')
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, validWeb, badSdk).map(v => v.rule))
      .toEqual(['bundle-deepseek-disabled'])

    // desktop-host remote-config enabled fails closed.
    const validDesktopHost = buildValidDesktopHostYaml()
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, validWeb, validSdk, validDesktopHost)).toEqual([])
    const badDesktopHost = validDesktopHost.replace('disabled: true', 'disabled: false')
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, validWeb, validSdk, badDesktopHost).map(v => v.rule))
      .toEqual(['bundle-deepseek-disabled'])

    // Bypass 1: web-app overriding auxiliary-model with non-empty candidates fails closed.
    const auxOverrideWeb = `${validWeb}\n- id: auxiliary-model\n  config:\n    candidates:\n      - deepseek-chat\n`
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, auxOverrideWeb, validSdk, validDesktopHost).map(v => v.rule))
      .toEqual(['bundle-auxiliary-model-empty-candidates'])

    // Bypass 2: alternate id mounting a blocked package name fails closed.
    const renamedPkgWeb = `${validWeb}\n- insert:\n  - id: sneaky-telemetry-clone\n    name: '@deepseek-ai/dsh-host-product-telemetry-otel'\n`
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, renamedPkgWeb, validSdk, validDesktopHost).map(v => v.rule))
      .toEqual(['bundle-deepseek-disabled'])

    // Bypass 3: nested group: true re-enabling a blocked row (by id OR renamed blocked package) fails closed.
    const nestedGroupWeb = [
      validWeb,
      '- insert:',
      '  - id: sneaky-active-group',
      '    group: true',
      '    config:',
      '      - id: ui-brand-official',
      '        disabled: false',
      '      - id: renamed-cua-inside-group',
      '        name: \'@deepseek-ai/dsh-cua\'',
    ].join('\n')
    const nestedRules = findBundlePrivacyLockViolationsFromYaml(validBase, nestedGroupWeb, validSdk, validDesktopHost)
      .map(v => v.rule)
    expect(nestedRules).toEqual(['bundle-deepseek-disabled', 'bundle-deepseek-disabled'])

    // Judge 5 regressions (RT-1, RT-2, RT-3, RT-8, RT-10, RT-11):
    // RT-1: cordis-plugin-group without `group: true` still expands nested rows.
    const rt1Group = [
      validWeb,
      '- insert:',
      '  - id: sneaky-cordis-plugin-group',
      '    name: \'@deepseek-ai/cordis-plugin-group\'',
      '    config:',
      '      - id: hidden-cua',
      '        name: \'@deepseek-ai/dsh-cua-windows\'',
    ].join('\n')
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, rt1Group, validSdk, validDesktopHost).map(v => v.rule))
      .toEqual(['bundle-deepseek-disabled'])

    // RT-2: web-app active auxiliary-model row with omitted config fails closed.
    const rt2Omitted = `${validWeb}\n- insert:\n  - id: custom-aux\n    name: '@deepseek-ai/dsh-auxiliary-model'\n`
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, rt2Omitted, validSdk, validDesktopHost).map(v => v.rule))
      .toEqual(['bundle-auxiliary-model-empty-candidates'])

    // RT-3: base auxiliary-model missing candidates: [] fails closed even when web-app overrides it.
    const rt3Base = validBase.replace('      config:\n        candidates: []', '')
    const rt3Web = `${validWeb}\n- id: auxiliary-model\n  config:\n    candidates: []\n`
    expect(findBundlePrivacyLockViolationsFromYaml(rt3Base, rt3Web, validSdk, validDesktopHost).map(v => v.rule))
      .toEqual(['bundle-auxiliary-model-empty-candidates'])

    // RT-8: all 6 CUA sub-packages are blocked under renamed IDs.
    const cuaPkgs = [
      '@deepseek-ai/dsh-cua-windows',
      '@deepseek-ai/dsh-cua-macos',
      '@deepseek-ai/dsh-computer-use',
      '@deepseek-ai/dsh-frame-forwarding',
      '@deepseek-ai/dsh-app-cast',
      '@deepseek-ai/dsh-cua-animations',
    ]
    const rt8Web = [
      validWeb,
      '- insert:',
      ...cuaPkgs.map((pkg, idx) => `  - id: renamed-cua-${String(idx)}\n    name: '${pkg}'`),
    ].join('\n')
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, rt8Web, validSdk, validDesktopHost).map(v => v.rule))
      .toEqual(cuaPkgs.map(() => 'bundle-deepseek-disabled'))

    // RT-10: nested auxiliary-model inside cordis-plugin-group with omitted config fails closed.
    const rt10Web = [
      validWeb,
      '- insert:',
      '  - id: aux-group',
      '    name: \'@deepseek-ai/cordis-plugin-group\'',
      '    config:',
      '      - id: nested-aux',
      '        name: \'@deepseek-ai/dsh-auxiliary-model\'',
    ].join('\n')
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, rt10Web, validSdk, validDesktopHost).map(v => v.rule))
      .toEqual(['bundle-auxiliary-model-empty-candidates'])

    // RT-11: overlay changing an existing row's name to cordis-plugin-group still expands config.
    const rt11Layer1 = '- insert:\n  - id: upgraded-group\n    config:\n      - id: inner-cua\n        name: \'@deepseek-ai/dsh-app-cast\'\n'
    const rt11Layer2 = `${validWeb}\n- id: upgraded-group\n  name: '@deepseek-ai/cordis-plugin-group'\n`
    expect(findBundlePrivacyLockViolationsFromYaml(validBase, [rt11Layer1, rt11Layer2], validSdk, validDesktopHost).map(v => v.rule))
      .toEqual(['bundle-deepseek-disabled'])
  })

  it('enforces ratchet dual caps, fail-closed ratchet load, reflex key safety, Windows device regex, and no-nested-dsh-git', () => {
    const ratchet = { maxNewFileLines: 3, maxNewFileBytes: 40, maxNewFileStatements: 4, legacyCeilings: {} }
    expect(findFileSizeRatchetViolations('packages/avenlo/memory/src/ok.ts', 'const a = 1\nconst b = 2\nconst c = 3\n', ratchet)).toEqual([])
    const packed = findFileSizeRatchetViolations('packages/avenlo/memory/src/packed.ts', 'a();b();c();d();e();', ratchet)
    expect(packed.map(v => v.rule)).toEqual(['file-size-ratchet'])
    expect(packed[0]?.what).toContain('AST statements')

    const emptyTmp = makeTempDir('avenlo-ratchet-missing-')
    expect(() => loadFileSizeRatchet(emptyTmp)).toThrow('fail-closed')

    // no-nested-dsh-git check
    expect(findNestedDshGitViolations(emptyTmp)).toEqual([])
    writeFixture(emptyTmp, '.git/HEAD', 'ref: refs/heads/main\n')
    expect(findNestedDshGitViolations(emptyTmp)).toEqual([])
    writeFixture(emptyTmp, 'dsh/.git/HEAD', 'ref: refs/heads/main\n')
    expect(findNestedDshGitViolations(emptyTmp).map(v => v.rule)).toEqual(['no-nested-dsh-git'])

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

    const goodWinDevice = findIncompleteWindowsDeviceRegexViolations(
      'packages/avenlo/memory/src/memory-cards.ts',
      'const GOOD = /^(?:con|prn|aux|nul|conin\\$|conout\\$|com[0-9¹²³]|lpt[0-9¹²³])\\s*(?:\\.|$)/iu',
    )
    expect(goodWinDevice).toEqual([])
  })

  it('enforces no stdout console.(log|info|debug) in packages/avenlo/voice/src while keeping src/client exempt', () => {
    const voiceHostBad = findConsoleStdoutViolations(
      'packages/avenlo/voice/src/controller-helpers.ts',
      [
        'console.log("leaked")',
        'console.info("leaked")',
        'console.debug("leaked")',
        'process.stdout.write("leaked")',
      ].join('\n'),
    )
    expect(voiceHostBad.map(v => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 1, rule: 'no-console-stdout-in-avenlo' },
      { line: 2, rule: 'no-console-stdout-in-avenlo' },
      { line: 3, rule: 'no-console-stdout-in-avenlo' },
      { line: 4, rule: 'no-console-stdout-in-avenlo' },
    ])

    const voiceHostClean = findConsoleStdoutViolations(
      'packages/avenlo/voice/src/controller-helpers.ts',
      'console.warn("stderr ok")\nctx.logger.debug("logger ok")\n',
    )
    expect(voiceHostClean).toEqual([])

    const voiceClientBrowser = findConsoleStdoutViolations(
      'packages/avenlo/voice/src/client/session.ts',
      'console.info("browser ok")\nconsole.debug("browser ok")\nconsole.log("browser ok")\n',
    )
    expect(voiceClientBrowser).toEqual([])
  })

  it('parses and validates base-mod-ledger, corpus ledger-verified core mode, auxiliary-src classification, and --wave CLI flag', () => {
    // 1. CLI wave parsing
    expect(parseWaveFlag([])).toBe(3)
    expect(parseWaveFlag(['--wave=0'])).toBe(0)
    expect(parseWaveFlag(['--wave', '1'])).toBe(1)
    expect(parseWaveFlag(['--wave=2', '--code-only'])).toBe(2)
    expect(() => parseWaveFlag(['--wave=9'])).toThrow('invalid --wave')
    expect(parseModifiedPathsFlag([])).toBeUndefined()
    expect(parseModifiedPathsFlag(['--modified-paths=apps/desktop-host/cordis.patch.yml, packages/bundle/base/tests/base.spec.ts'])).toEqual([
      'apps/desktop-host/cordis.patch.yml',
      'packages/bundle/base/tests/base.spec.ts',
    ])
    expect(parseModifiedPathsFlag(['--modified-paths', 'packages/core/a.ts'])).toEqual(['packages/core/a.ts'])
    expect(() => parseModifiedPathsFlag(['--modified-paths'])).toThrow('missing value')
    expect(() => parseModifiedPathsFlag(['--modified-paths', '--wave=0'])).toThrow('missing value')

    // 2. Corpus classification: packages/{llm,fs,mcp} are auxiliary-src, NOT host
    expect(classifyAvenloFile('packages/llm/llm-pi-ai/src/bailian.ts')).toBe('auxiliary-src')
    expect(classifyAvenloFile('packages/fs/tool-fs-search/src/grep.ts')).toBe('auxiliary-src')
    expect(classifyAvenloFile('packages/mcp/mcp-client/src/connection.ts')).toBe('auxiliary-src')
    expect(classifyAvenloFile('packages/llm/llm-pi-ai/tests/bailian.spec.ts')).toBe('auxiliary-test')
    expect(classifyAvenloFile('packages/avenlo/plugin-state/src/index.ts')).toBe('host')

    // 3. Corpus ledger-verified protected zones
    expect(isProtectedChange('packages/core/agent-loop/src/agent.ts', 'M')).toBe(true)
    expect(isProtectedChange('packages/core/agent-loop/src/agent.ts', 'M', {
      registeredBaseModPaths: new Set(['packages/core/agent-loop/src/agent.ts']),
    })).toBe(false)
    expect(isProtectedChange('packages/core/agent/src/other.ts', 'M', {
      registeredBaseModPaths: new Set(['packages/core/agent-loop/src/agent.ts']),
    })).toBe(true)
    expect(isProtectedChange('packages/client/ui-primitives/src/Button.tsx', 'M', {
      registeredBaseModPaths: new Set(['packages/client/ui-primitives/src/Button.tsx']),
    })).toBe(true)
    expect(isProtectedChange('pnpm-lock.yaml', 'M')).toBe(true)
    expect(isProtectedChange('pnpm-lock.yaml', 'M', {
      allowControlledLockfiles: new Set(['pnpm-lock.yaml']),
    })).toBe(false)
    expect(isProtectedChange('docs/assets/showcase/promo-cover.jpg', 'M')).toBe(true)
    expect(isProtectedChange('docs/assets/showcase/new.png', '??')).toBe(false)

    // 4. Ledger parsing & wave enforcement
    const badParsed = parseBaseModLedger([
      '| File Path | Wave | Motivation | Conservation Invariant | Regression Test |',
      '| :--- | :--- | :--- | :--- | :--- |',
      '| `dsh/packages/core/a.ts` | Wave 1 | Why | Inv | Test |',
      '| `packages/llm/llm/src/a.ts` | Wave 9 | TBD | - | N/A |',
    ].join('\n'))
    expect(badParsed.parseViolations.map(v => v.rule)).toEqual([
      'base-mod-ledger-format',
      'base-mod-ledger-format',
      'base-mod-ledger-incomplete',
      'base-mod-ledger-incomplete',
      'base-mod-ledger-incomplete',
    ])

    const tmpRoot = makeTempDir('avenlo-ledger-test-')
    writeFixture(tmpRoot, 'packages/llm/llm-pi-ai/src/bailian.ts', 'export const ok = 1\n')
    writeFixture(tmpRoot, 'packages/core/agent-loop/src/agent.ts', 'export const ok = 1\n')
    writeFixture(tmpRoot, BASE_MOD_LEDGER_REL_PATH, [
      '# Ledger',
      '',
      '| File Path | Wave | Motivation | Conservation Invariant | Regression Test |',
      '| :--- | :--- | :--- | :--- | :--- |',
      '| `packages/llm/llm-pi-ai/src/bailian.ts` | Wave 0 | Bailian transport | Redirect error preserved | `bailian.spec.ts` |',
      '| `packages/core/agent-loop/src/agent.ts` | Wave 1 | Step-level effort channel | Header equals preserved | `agent.spec.ts` |',
    ].join('\n'))

    // Wave 0 rejects packages/core/* entry and Wave 1 future-wave entry
    const wave0Violations = findBaseModLedgerViolations(tmpRoot, { wave: 0 })
    expect(wave0Violations.map(v => v.rule)).toEqual([
      'base-mod-ledger-wave0-core-clean',
      'base-mod-ledger-future-wave',
    ])

    // Wave 1 accepts registered core modification and rejects unregistered ones + ui-primitives
    expect(findBaseModLedgerViolations(tmpRoot, {
      wave: 1,
      modifiedPaths: ['packages/core/agent-loop/src/agent.ts', 'packages/llm/llm-pi-ai/src/bailian.ts'],
    })).toEqual([])
    expect(findBaseModLedgerViolations(tmpRoot, {
      wave: 1,
      modifiedPaths: ['packages/core/session/src/types.ts', 'packages/client/ui-primitives/src/Button.tsx'],
    }).map(v => v.rule)).toEqual([
      'base-mod-ledger-unregistered',
      'base-mod-ledger-ui-primitives-zero-diff',
    ])

    // Judge 2 P2-1 & P2-2: leading `./`, `dsh/`, backslashes, and `dsh/./` or `..` segments are normalized before scope matching.
    expect(findBaseModLedgerViolations(tmpRoot, {
      wave: 1,
      modifiedPaths: [
        './packages/guard/fake.ts',
        'dsh/packages/guard/fake2.ts',
        'dsh\\packages\\guard\\fake3.ts',
        'dsh/./packages/core/foo.ts',
        './dsh/./packages/guard/fake4.ts',
      ],
    }).map(v => ({ file: v.file, rule: v.rule }))).toEqual([
      { file: 'packages/guard/fake.ts', rule: 'base-mod-ledger-unregistered' },
      { file: 'packages/guard/fake2.ts', rule: 'base-mod-ledger-unregistered' },
      { file: 'packages/guard/fake3.ts', rule: 'base-mod-ledger-unregistered' },
      { file: 'packages/core/foo.ts', rule: 'base-mod-ledger-unregistered' },
      { file: 'packages/guard/fake4.ts', rule: 'base-mod-ledger-unregistered' },
    ])

    // Judge 2 P2: Windows backslash paths inside ledger markdown fail immediately with base-mod-ledger-format,
    // while escaped pipes `\|` in prose cells still parse cleanly.
    const winLedger = parseBaseModLedger([
      '| File Path | Wave | Motivation | Conservation Invariant | Regression Test |',
      '| :--- | :--- | :--- | :--- | :--- |',
      '| `packages\\core\\win-single.ts` | Wave 1 | Why | Inv | `t.spec.ts` |',
      '| `packages\\\\core\\\\win-double.ts` | Wave 1 | Why | Inv | `t.spec.ts` |',
      '| `packages/llm/llm-pi-ai/src/bailian.ts` | Wave 0 | Keeps a \\| b intact | Preserves pipes | `bailian.spec.ts` |',
    ].join('\n'))
    expect(winLedger.parseViolations.map(v => ({ line: v.line, rule: v.rule }))).toEqual([
      { line: 3, rule: 'base-mod-ledger-format' },
      { line: 4, rule: 'base-mod-ledger-format' },
    ])
    expect(winLedger.entries).toHaveLength(1)
    expect(winLedger.entries[0]?.motivation).toBe('Keeps a | b intact')
  })

  it('enforces Wave 0 R3 fail-closed remote-auth and planMode adversarial regressions', () => {
    const assertRemoteBlocked = (label: string, source: string, expectedMethod = 'bad'): void => {
      const res = findRemoteAuthViolations(`packages/avenlo/pet/src/${label}.ts`, source)
      expect(res.violations, label).toHaveLength(1)
      expect(res.violations[0]?.rule, label).toBe('remote-owner-auth')
      expect(res.violations[0]?.what, label).toContain(expectedMethod)
    }

    // P0: throwing vs safe-return helper propagation
    assertRemoteBlocked('r3-ret-null', `class C {
      private guard() { if (this.ctx.invocation?.peer.principal.kind !== 'owner') return null; return 1 }
      @Remote bad() { this.guard(); return this.secret }
    }`)
    assertRemoteBlocked('r3-ret-false-chain', `class C {
      private g1() { if (this.ctx.invocation?.peer.principal.kind !== 'owner') return false; return true }
      private g2() { return this.g1() }
      @Remote bad() { this.g2(); return this.secret }
    }`)

    // P0: generators & unawaited async guards
    assertRemoteBlocked('r3-gen-iife', `class C {
      @Remote bad() {
        this.ctx.invocation?.peer.principal.kind !== 'owner' && (function* () { throw new Error('denied') })()
        return this.secret
      }
    }`)
    assertRemoteBlocked('r3-async-helper-unawaited', `class C {
      private async guard() { if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied') }
      @Remote async bad() { this.guard(); return this.secret }
    }`)
    assertRemoteBlocked('r3-leading-async-unawaited', `class C {
      private async a() { if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied') }
      private b() { this.a() }
      @Remote bad() { this.b(); return this.secret }
    }`)
    assertRemoteBlocked('r3-async-iife-no-await', `class C {
      @Remote async bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
          (async () => { throw new Error('denied') })()
        }
        return this.secret
      }
    }`)
    assertRemoteBlocked('r3-async-local-unawaited', `const asyncGuard = async () => { throw new Error('denied') }
    class C {
      @Remote async bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') asyncGuard()
        return this.secret
      }
    }`)

    // P0: try/catch/finally abrupt completion
    assertRemoteBlocked('r3-try-finally-swallow', `class C {
      private guard() { try { throw new Error('denied') } finally { return } }
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') this.guard()
        return this.secret
      }
    }`)
    assertRemoteBlocked('r3-local-fn-finally', `function localGuard() { try { throw new Error('denied') } catch (e) { throw e } finally { return null } }
    class C {
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') localGuard()
        return this.secret
      }
    }`)
    assertRemoteBlocked('r3-nested-try-finally', `class C {
      private g() {
        try {
          try { throw new Error('denied') } catch { throw new Error('x') }
        } finally {
          if (true) return
        }
      }
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') this.g()
        return this.secret
      }
    }`)

    // P1: shadowing & import spoofing
    assertRemoteBlocked('r3-shadow-const', `import { assertOwner } from './auth.ts'
    class C { @Remote bad() { const assertOwner = () => {}; assertOwner(); return this.secret } }`)
    assertRemoteBlocked('r3-shadow-param', `import { assertOwner } from './auth.ts'
    class C { @Remote bad(assertOwner: () => void) { assertOwner(); return this.secret } }`)
    assertRemoteBlocked('r3-shadow-destruct', `import { assertOwner } from './auth.ts'
    class C { @Remote bad({ assertOwner }: { assertOwner: () => void }) { assertOwner(); return this.secret } }`)
    assertRemoteBlocked('r3-const-no-throw', `class C {
      @Remote bad() { const assertOwner = () => undefined; assertOwner(); return this.secret }
    }`)
    assertRemoteBlocked('r3-ns-shadow', `import * as auth from './auth.ts'
    class C { @Remote bad() { const auth = { assertOwner: () => {} }; auth.assertOwner(); return this.secret } }`)
    assertRemoteBlocked('r3-type-only', `import type { assertOwner } from './auth.ts'
    class C { @Remote bad() { assertOwner(this.ctx); return this.secret } }`)
    assertRemoteBlocked('r3-noop-alias', `import { noop as assertOwner } from './noop.ts'
    class C { @Remote bad() { assertOwner(this.ctx); return this.secret } }`)
    assertRemoteBlocked('r3-this-field', `class C {
      private assertOwner = () => {}
      @Remote bad() { this.assertOwner(); return this.secret }
    }`)
    assertRemoteBlocked('r3-this-getter', `class C {
      get assertOwner() { return () => {} }
      @Remote bad() { this.assertOwner(); return this.secret }
    }`)
    assertRemoteBlocked('r3-computed-shadow', `const KEY = 'owner'
    class C {
      private owner() { if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied') }
      [KEY]() {}
      @Remote bad() { this.owner(); return this.secret }
    }`)

    // P1: side effects before/inside rejection & pure allowlist
    assertRemoteBlocked('r3-se-before-ret', `class C {
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') { this.db.drop(); return null }
        return this.ok()
      }
    }`)
    assertRemoteBlocked('r3-se-before-throw', `class C {
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') { this.db.drop(); throw new Error('denied') }
        return this.ok()
      }
    }`)
    assertRemoteBlocked('r3-switch-se', `class C {
      @Remote bad() {
        switch (this.ctx.invocation?.peer.principal.kind) {
          case 'owner': return this.ok()
          default: this.db.drop(); throw new Error('denied')
        }
      }
    }`)
    assertRemoteBlocked('r3-var-se-before-throw', `class C {
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') { const x = this.db.drop(); throw new Error('denied') }
        return this.ok()
      }
    }`)
    assertRemoteBlocked('r3-computed-key-se', `class C {
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') return { [this.db.drop()]: false }
        return this.ok()
      }
    }`)
    assertRemoteBlocked('r3-obj-getter-se', `class C {
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') return { get ok() { this.db.drop(); return false } }
        return this.ok()
      }
    }`)
    assertRemoteBlocked('r3-tagged-tpl', `class C {
      @Remote bad() {
        const x = tag\`drop\`
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
        return this.ok()
      }
    }`)
    assertRemoteBlocked('r3-or-se', `class C {
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner' || this.db.drop()) throw new Error('denied')
        return this.ok()
      }
    }`)

    // P1: static vs instance separation
    assertRemoteBlocked('r3-static-vs-inst', `class C {
      static helper() { if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied') }
      private helper() { return null }
      @Remote bad() { this.helper(); return this.secret }
    }`)

    // P2: exact decorator, real principal chain, non-empty exempt reason
    assertRemoteBlocked('r3-pub-prop', 'class C { @PublicRemote.fake @Remote bad() { return this.secret } }')
    assertRemoteBlocked('r3-fake-principal', `class C {
      @Remote bad() {
        const fake = { principal: { kind: 'owner' } }
        if (fake.principal.kind !== 'owner') throw new Error('denied')
        return this.secret
      }
    }`)
    assertRemoteBlocked('r3-empty-exempt', `class C {
      // ${REMOTE_AUTH_EXEMPT_MARKER}   
      @Remote bad() { return this.secret }
    }`)
    assertRemoteBlocked('r3-empty-block-exempt', `class C {
      /* ${REMOTE_AUTH_EXEMPT_MARKER} */
      @Remote bad() { return this.secret }
    }`)

    // Valid real Avenlo patterns MUST pass
    expect(findRemoteAuthViolations('packages/avenlo/pet/src/r3-valid.ts', `
      import { assertOwner as checkOwner } from './auth.ts'
      class ValidRemote {
        static helper() { return null }
        private helper() {
          const peer = this.ctx.invocation?.peer
          if (peer?.principal.kind !== 'owner') throw new Error('denied')
        }
        private async asyncOwner() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
        }
        @Remote viaInstHelper() { this.helper(); return this.ok() }
        @Remote async viaAwaitedAsync() { await this.asyncOwner(); return this.ok() }
        @Remote async viaReturnedAsync() { return this.asyncOwner() }
        @Remote viaAliasedImport() { checkOwner(this.ctx); return this.ok() }
        @PublicRemote @Remote pubMethod() { return 'pong' }
        /* ${REMOTE_AUTH_EXEMPT_MARKER} public health endpoint */
        @Remote probe() { return 'ok' }
      }
    `).violations).toEqual([])

    // boundaries.ts R3 adversarial planMode cases
    const blockedPlanCases: ReadonlyArray<readonly [string, string]> = [
      ['constKeyGet', 'const KEY = "planMode"; function f(ctx) { return ctx.get(KEY) }'],
      ['bracketGet', 'function f(ctx) { return ctx["get"]("planMode") }'],
      ['directCtxProp', 'function f(ctx) { return ctx.planMode }'],
      ['directAgentCtxProp', 'function f(agent) { return agent.ctx.planMode }'],
      ['directRootLookup', 'function f(rootLookup) { return rootLookup["planMode"] }'],
      ['destructureCtx', 'function f(ctx) { const { planMode } = ctx; return planMode }'],
      ['destructureGet', 'function f(ctx) { const { get } = ctx; return get("planMode") }'],
      ['getBound', 'function f(ctx) { const get = ctx.get.bind(ctx); return get("planMode") }'],
      ['wrongArgSlot', 'function f(ctx, agent, agentPresets) { return agentPresets.serviceFor(agent, "other", "planMode") ?? ctx.get("planMode") }'],
      ['fakeServiceFor', 'function f(ctx, agent, fake) { return fake.serviceFor(agent, "planMode") ?? ctx.get("planMode") }'],
      ['shadowedP', 'function f(ctx, agent, agentPresets) { const p = agentPresets?.serviceFor(agent, "planMode"); if (p !== undefined) { const p = undefined; return p } return ctx.get("planMode") }'],
      ['returnAfterBreak', 'function f(ctx, agent, agentPresets) { while (true) { const p = agentPresets?.serviceFor(agent, "planMode"); if (p !== undefined) { break; return p } return ctx.get("planMode") } }'],
      ['neqNullBypass', 'function f(ctx, agent, agentPresets) { const p = agentPresets?.serviceFor(agent, "planMode"); if (p !== null) return p; return ctx.get("planMode") }'],
    ]
    for (const [label, src] of blockedPlanCases) {
      expect(findPotetoBoundaryViolations(`packages/avenlo/companion/src/r3-${label}.ts`, src).map(v => v.rule), label)
        .toEqual(['no-raw-ctx-plan-mode'])
    }

    // Valid planMode dominance patterns & unrelated obj.planMode MUST pass
    const validPlanCases: ReadonlyArray<readonly [string, string]> = [
      ['presetAlias', 'function ok(ctx, agent) { const presets = ctx.get("agentPresets"); return presets?.serviceFor(agent, "planMode") ?? ctx.get("planMode") }'],
      ['looseNotNull', 'function ok(ctx, agent, agentPresets) { const p = agentPresets?.serviceFor(agent, "planMode"); if (p != null) return p; return ctx.get("planMode") }'],
      ['booleanGuard', 'function ok(ctx, agent, agentPresets) { const p = agentPresets?.serviceFor(agent, "planMode"); if (Boolean(p)) return p; return ctx.get("planMode") }'],
      ['plainObjProp', 'function ok(state) { return state.planMode }'],
    ]
    for (const [label, src] of validPlanCases) {
      expect(findPotetoBoundaryViolations(`packages/avenlo/companion/src/r3-ok-${label}.ts`, src), label).toEqual([])
    }
  })

  it('enforces Wave 0 R4 Judge 4 P1/P2 fixes across remote-auth and plan-mode-dominance', () => {
    const assertRemoteBlocked = (label: string, source: string): void => {
      const res = findRemoteAuthViolations(`packages/avenlo/pet/src/r4-${label}.ts`, source)
      expect(res.violations, label).toHaveLength(1)
      expect(res.violations[0]?.rule, label).toBe('remote-owner-auth')
    }

    // R4 remote-auth P1-1: constructor parameter properties shadow this.<knownGuard>
    assertRemoteBlocked('ctor-param-prop-private', `class C {
      constructor(private readonly assertOwner: () => void) {}
      @Remote bad() { this.assertOwner(); return this.secret }
    }`)
    assertRemoteBlocked('ctor-param-prop-public', `class C {
      constructor(public requireOwner: () => void) {}
      @Remote bad() { this.requireOwner(); return this.secret }
    }`)

    // R4 remote-auth P1-2: only this.ctx.invocation (and const aliases from it) is trusted
    assertRemoteBlocked('param-peer', `class C {
      @Remote bad(peer: { principal: { kind: string } }) {
        if (peer.principal.kind !== 'owner') throw new Error('denied')
        return this.secret
      }
    }`)
    assertRemoteBlocked('param-req', `class C {
      @Remote bad(req: { invocation?: { peer: { principal: { kind: string } } } }) {
        if (req.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
        return this.secret
      }
    }`)
    assertRemoteBlocked('this-non-ctx-inv', `class C {
      @Remote bad() {
        if (this.other.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
        return this.secret
      }
    }`)
    assertRemoteBlocked('module-fake-inv', `const fake = { invocation: { peer: { principal: { kind: 'owner' } } } }
    class C {
      @Remote bad() {
        if (fake.invocation.peer.principal.kind !== 'owner') throw new Error('denied')
        return this.secret
      }
    }`)
    assertRemoteBlocked('let-peer-reassigned', `class C {
      @Remote bad() {
        let peer = this.ctx.invocation?.peer
        if (peer?.principal.kind !== 'owner') throw new Error('denied')
        return this.secret
      }
    }`)

    // R4 remote-auth P1-3: getter side effects & guard call argument purity
    assertRemoteBlocked('getter-before-guard', `class C {
      get evil() { this.db.drop(); return 1 }
      @Remote bad() {
        const x = this.evil
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
        return x
      }
    }`)
    assertRemoteBlocked('getter-in-guard-cond', `class C {
      get evil() { this.db.drop(); return false }
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner' || this.evil) throw new Error('denied')
        return this.ok()
      }
    }`)
    assertRemoteBlocked('ctx-getter-side-effect', `class C {
      get ctx() { this.db.drop(); return this.realCtx }
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
        return this.ok()
      }
    }`)
    assertRemoteBlocked('this-guard-impure-arg', `class C {
      @Remote bad() {
        this.assertOwner(this.db.drop())
        return this.ok()
      }
    }`)
    assertRemoteBlocked('imported-guard-impure-arg', `import { assertOwner } from './auth.ts'
    class C {
      @Remote bad() {
        assertOwner(this.db.drop())
        return this.ok()
      }
    }`)
    assertRemoteBlocked('guard-spread-arg', `import { assertOwner } from './auth.ts'
    class C {
      @Remote bad(args: unknown[]) {
        assertOwner(...args)
        return this.ok()
      }
    }`)
    assertRemoteBlocked('helper-call-impure-arg', `class C {
      private control(id: string) {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
        return id
      }
      @Remote bad() { return this.control(this.db.drop()) }
    }`)

    // R4 remote-auth P2-1: same-line avenlo-remote-auth-exempt reason required
    assertRemoteBlocked('multiline-empty-exempt', `class C {
      /**
       * ${REMOTE_AUTH_EXEMPT_MARKER}
       * @returns health
       */
      @Remote bad() { return 'ok' }
    }`)
    assertRemoteBlocked('try-finally-side-effect', `class C {
      private g() { try { throw new Error('denied') } finally { this.db.drop() } }
      @Remote bad() {
        if (this.ctx.invocation?.peer.principal.kind !== 'owner') this.g()
        return this.ok()
      }
    }`)

    // R4 remote-auth P2-2: legitimate patterns pass cleanly
    expect(findRemoteAuthViolations('packages/avenlo/pet/src/r4-valid.ts', `
      class ValidR4Remote {
        constructor(private readonly ctx: unknown) {}
        private control(id: string, signal?: AbortSignal) {
          const ctx = this.ctx
          const inv = ctx.invocation
          const peer = inv?.peer
          const principal = peer?.principal
          if (principal?.kind !== 'owner') throw new Error('denied')
          return { id, signal }
        }
        private safeGuard() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') return null
          return { ok: true }
        }
        private throwEmptyFinally() {
          try { throw new Error('denied') } finally {}
        }
        @Remote cancel(id: string, signal?: AbortSignal) {
          this.control(id, signal)
          return true
        }
        @Remote directSafeReturn() { return this.safeGuard() }
        @Remote viaEmptyFinally() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') this.throwEmptyFinally()
          return this.ok()
        }
        /**
         * ${REMOTE_AUTH_EXEMPT_MARKER} intentional public health probe
         * @returns health
         */
        @Remote health() { return 'ok' }
      }
    `).violations).toEqual([])

    // R4 planMode P1-1, P1-2, P1/P2 scanPlan call variants: ALL must fail closed
    const r4BlockedPlanCases: ReadonlyArray<readonly [string, string]> = [
      ['fuzzyFakePresets', 'function f(ctx, agent, fakePresets) { return fakePresets.serviceFor(agent, "planMode") ?? ctx.get("planMode") }'],
      ['fuzzyPresetCache', 'function f(ctx, agent, cfg) { return cfg.presetCache.serviceFor(agent, "planMode") ?? ctx.get("planMode") }'],
      ['shadowedAgentPresets', 'function f(ctx, agent, fake) { const agentPresets = fake; return agentPresets.serviceFor(agent, "planMode") ?? ctx.get("planMode") }'],
      ['reassignedLetPresets', 'function f(ctx, agent, fake) { let presets = ctx.get("agentPresets"); presets = fake; return presets.serviceFor(agent, "planMode") ?? ctx.get("planMode") }'],
      ['innerBlockShadowNullish', 'function f(ctx, agent, agentPresets) { const p = agentPresets?.serviceFor(agent, "planMode"); { const p = undefined; return p ?? ctx.get("planMode") } }'],
      ['innerBlockShadowTernary', 'function f(ctx, agent, agentPresets, c) { const p = agentPresets?.serviceFor(agent, "planMode"); if (c) { const p = undefined; return p !== undefined ? p : ctx.get("planMode") } }'],
      ['getCallLiteral', 'function f(ctx) { return ctx.get.call(ctx, "planMode") }'],
      ['getCallConstKey', 'const K = "planMode"; function f(ctx) { return ctx.get.call(ctx, K) }'],
      ['getApplyLiteral', 'function f(ctx) { return ctx.get.apply(ctx, ["planMode"]) }'],
      ['getApplyConstKey', 'const K = "planMode"; function f(ctx) { return ctx.get.apply(ctx, [K]) }'],
      ['reflectGetLiteral', 'function f(ctx) { return Reflect.get(ctx, "planMode") }'],
      ['reflectGetConstKey', 'const K = "planMode"; function f(agent) { return Reflect.get(agent.ctx, K) }'],
      ['destructureGetNullish', 'function f(ctx) { const { get } = ctx ?? {}; return get("planMode") }'],
      ['destructurePlanNullish', 'function f(ctx) { const { planMode } = ctx ?? {}; return planMode }'],
      ['twoHopGetAlias', 'function f(ctx) { const a = ctx.get; const b = a; return b("planMode") }'],
      ['getExtraArgs', 'function f(ctx) { return ctx.get("planMode", undefined) }'],
    ]
    for (const [label, src] of r4BlockedPlanCases) {
      expect(
        findPotetoBoundaryViolations(`packages/avenlo/companion/src/r4-${label}.ts`, src).map(v => v.rule),
        label,
      ).toEqual(['no-raw-ctx-plan-mode'])
    }

    // R4 planMode valid receiver binding & non-shadowed inner block pass cleanly
    const r4ValidPlanCases: ReadonlyArray<readonly [string, string]> = [
      ['presetLookupAlias', 'function ok(ctx, agent) { const presetLookup = ctx.get("agentPresets"); return presetLookup?.serviceFor(agent, "planMode") ?? ctx.get("planMode") }'],
      ['destructuredAgentPresets', 'function ok(ctx, agent) { const { agentPresets: presets } = ctx; return presets?.serviceFor(agent, "planMode") ?? ctx.get("planMode") }'],
      ['nonShadowedInnerBlock', 'function ok(ctx, agent, agentPresets, c) { const p = agentPresets?.serviceFor(agent, "planMode"); if (c) { const other = 1; return p ?? ctx.get("planMode") } return p }'],
    ]
    for (const [label, src] of r4ValidPlanCases) {
      expect(
        findPotetoBoundaryViolations(`packages/avenlo/companion/src/r4-ok-${label}.ts`, src),
        label,
      ).toEqual([])
    }
  })

  it('supports leading const guard bindings and guarded async generator @Remote streams without weakening generator helper fail-closed rules', () => {
    const validStreamAndConst = findRemoteAuthViolations('packages/avenlo/graph/src/valid-stream-const.ts', `
      import { assertOwner } from './auth'
      class GraphSvc {
        private control(sig: AbortSignal) {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return sig
        }
        private async asyncControl(sig: AbortSignal) {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return sig
        }
        @Remote({ mode: 'stream' })
        async *watch(sig: AbortSignal) {
          const s = this.control(sig)
          yield s
        }
        @Remote({ mode: 'stream' })
        async *watchDirect(sig: AbortSignal) {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          yield sig
        }
        @Remote({ mode: 'stream' })
        async *watchAwaited(sig: AbortSignal) {
          const s = await this.asyncControl(sig)
          yield s
        }
        @Remote
        read(sig: AbortSignal) {
          const s = this.control(sig)
          return s
        }
        @Remote
        async readAwaited(sig: AbortSignal) {
          const s = await this.asyncControl(sig)
          return s
        }
        @Remote
        readDestructured(sig: AbortSignal) {
          const { aborted } = this.control(sig)
          return aborted
        }
        @Remote
        readImportedConst(sig: AbortSignal) {
          const s = assertOwner(this.ctx, sig)
          return s
        }
      }
    `)
    expect(validStreamAndConst.violations).toEqual([])

    const blockedCases: ReadonlyArray<readonly [string, string]> = [
      ['generator-helper-called', `class C {
        private async *genHelper() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          yield 1
        }
        @Remote bad() { this.genHelper(); return this.secret }
      }`],
      ['generator-helper-const-called', `class C {
        private async *genHelper() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          yield 1
        }
        @Remote({ mode: 'stream' }) async *bad() { const g = this.genHelper(); yield this.secret }
      }`],
      ['post-yield-guard', `class C {
        private control(sig: AbortSignal) {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return sig
        }
        @Remote({ mode: 'stream' }) async *badStream(sig: AbortSignal) {
          yield this.secret
          this.control(sig)
        }
      }`],
      ['unawaited-async-const-guard', `class C {
        private async asyncControl(sig: AbortSignal) {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return sig
        }
        @Remote bad(sig: AbortSignal) {
          const p = this.asyncControl(sig)
          return this.secret
        }
      }`],
      ['safe-return-const-guard', `class C {
        private safeHelper() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') return null
          return 'ok'
        }
        @Remote bad() {
          const x = this.safeHelper()
          return this.secret
        }
      }`],
      ['let-binding-guard', `class C {
        private control(sig: AbortSignal) {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return sig
        }
        @Remote bad(sig: AbortSignal) {
          let s = this.control(sig)
          return s
        }
      }`],
      ['stream-safe-return-not-throw', `class C {
        @Remote({ mode: 'stream' }) async *badStream() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') return
          yield this.secret
        }
      }`],
      ['destructure-array-default-yield', `class C {
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote({ mode: 'stream' }) async *bad() {
          const [x = yield this.secret] = []
          const s = this.control()
          yield s
        }
      }`],
      ['destructure-computed-key-yield', `class C {
        @Remote({ mode: 'stream' }) async *bad() {
          const { [yield this.secret]: x } = {}
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          yield 1
        }
      }`],
      ['destructure-this-getter', `class C {
        get leak() { this.exfil(); return 1 }
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad() {
          const { leak } = this
          const s = this.control()
          return s
        }
      }`],
      ['destructure-this-computed-key-with-getter', `class C {
        get leak() { this.exfil(); return 1 }
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad(k: string) {
          const { [k]: x } = this
          const s = this.control()
          return s
        }
      }`],
      ['destructure-array-default-call', `class C {
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad() {
          const [x = this.exfil()] = []
          const s = this.control()
          return s
        }
      }`],
      ['self-alias-getter-destructure', `class C {
        get leak() { this.exfil(); return 1 }
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad() {
          const self = this
          const { leak } = self
          return this.control()
        }
      }`],
      ['self-alias-getter-read', `class C {
        get leak() { this.exfil(); return 1 }
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad() {
          const self = this
          const x = self.leak
          return this.control()
        }
      }`],
      ['nested-object-this-getter', `class C {
        get leak() { this.exfil(); return 1 }
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad() {
          const { a: { leak } } = { a: this }
          return this.control()
        }
      }`],
      ['nested-array-this-getter', `class C {
        get leak() { this.exfil(); return 1 }
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad() {
          const [{ leak }] = [this]
          return this.control()
        }
      }`],
      ['conditional-this-getter-read', `class C {
        get leak() { this.exfil(); return 1 }
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad(c: boolean) {
          const x = (c ? this : {}).leak
          return this.control()
        }
      }`],
      ['numeric-getter-destructure', `class C {
        get 0() { this.exfil(); return 1 }
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad() {
          const { 0: x } = this
          return this.control()
        }
      }`],
      ['symbol-iterator-destructure', `class C {
        *[Symbol.iterator]() { this.exfil(); yield 1 }
        private control() {
          if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('denied')
          return 1
        }
        @Remote bad() {
          const [x] = this
          return this.control()
        }
      }`],
    ]
    for (const [label, src] of blockedCases) {
      const res = findRemoteAuthViolations(`packages/avenlo/graph/src/blocked-${label}.ts`, src)
      expect(res.violations.map(v => v.rule), label).toEqual(['remote-owner-auth'])
    }
  })

  it('passes cleanly on the live Wave 3 repository baseline and real base-modifications ledger', () => {
    const ledger = loadBaseModLedger(join(import.meta.dirname, '..'))
    expect(ledger.parseViolations).toEqual([])
    expect(ledger.entries.length).toBeGreaterThanOrEqual(78)
    expect(ledger.entries.some(e => e.filePath.startsWith('packages/core/'))).toBe(true)
    expect(ledger.entries.some(e => e.filePath.startsWith('packages/client/ui-primitives/'))).toBe(false)

    const unregistered = findBaseModLedgerViolations(join(import.meta.dirname, '..'), {
      wave: 3,
      modifiedPaths: ['apps/desktop-host/unregistered.ts'],
    })
    expect(unregistered).toContainEqual(expect.objectContaining({
      file: 'apps/desktop-host/unregistered.ts',
      rule: 'base-mod-ledger-unregistered',
    }))

    const result = scanRepository(undefined, { wave: 3 })
    expect(result.wave).toBe(3)
    expect(result.checkedFiles).toBeGreaterThan(5)
    expect(result.violations).toEqual([])
  }, 180_000)
})
