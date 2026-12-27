/**
 * Encode Lessons in Structure: prove every one of the 8 permanent historical regression gates in
 * `scripts/avenlo-gates/historical-regressions.ts` FAILS on real historical bad code (emitting
 * its exact rule ID) and PASSES on clean production code.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALLOWED_CLIENT_CHUNK_RE,
  findAvenloTestUnknownCastViolations,
  findAvenloTestUnknownCastViolationsForSource,
  findNonClientChunkFileViolations,
  findNonNullAssertionViolations,
  findRemoteHttpInPreviewUrlPrefixViolations,
  findRuntimeToolDeferralViolations,
  findStaticTInToolViewInjectViolations,
  findToolCallImagesSlotCollisionViolations,
  findWebServerReAdmitViolations,
  FORBIDDEN_PREVIEW_URL_PROBES,
  TOOL_DEFERRAL_HELPER_FILES,
} from '../avenlo-gates/historical-regressions.ts'
import { findEmptyCatchViolations } from '../avenlo-gates/type-and-catch.ts'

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

describe('historical Wave 0-3 & Opt R1-R8 structural regression gates', () => {
  it('Rule 1 (no-webserver-re-admit): blocks *.admit() and 2-arg voiceRequestRejection inside webServer handlers while keeping voice/src/http.ts clean', () => {
    // Historical Opt R6 live Voice HTTP 400 bug: re-calling admit() or omitting admitted peer inside webServer handlers.
    const badRegister = findWebServerReAdmitViolations(
      'packages/avenlo/voice/src/routes.ts',
      [
        'webCtx.webServer.register({',
        '  kind: "exact",',
        '  path: "/api/voice/live",',
        '  handler: async (req, res) => {',
        '    const admission = webCtx.get("connection")?.admit(req)',
        '    const rejection = voiceRequestRejection(webCtx, req)',
        '    return { admission, rejection }',
        '  },',
        '})',
      ].join('\n'),
    )
    expect(badRegister.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-webserver-re-admit', line: 5 },
      { rule: 'no-webserver-re-admit', line: 6 },
    ])

    // Also catches registerUpgrade, aliased webServer, and indirect local handler functions.
    const badUpgrade = findWebServerReAdmitViolations(
      'packages/avenlo/voice/src/asr-stream-route.ts',
      [
        'const ws = webCtx.get("webServer")',
        'function onUpgrade(req: unknown, socket: unknown, head: unknown) {',
        '  const rejection = voiceRequestRejection(webCtx, req)',
        '  return rejection',
        '}',
        'ws.registerUpgrade({ path: "/api/voice/asr", handler: onUpgrade })',
      ].join('\n'),
    )
    expect(badUpgrade.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-webserver-re-admit', line: 3 },
    ])

    // Adversarial R9 bypasses: transitive local function declarations, local arrow/function-expression chains,
    // mutual recursion cycles, and local variable route-descriptor objects.
    const badTransitiveAndDescriptor = findWebServerReAdmitViolations(
      'packages/avenlo/voice/src/routes.ts',
      [
        'function guardVoiceRoute(webCtx: unknown, req: unknown) {',
        '  return voiceRequestRejection(webCtx, req)',
        '}',
        'const innerAdmit = function (webCtx: { get: (k: string) => { admit: (r: unknown) => unknown } }, req: unknown) {',
        '  return webCtx.get("connection").admit(req)',
        '}',
        'const checkArrow = (webCtx: { get: (k: string) => { admit: (r: unknown) => unknown } }, req: unknown) => innerAdmit(webCtx, req)',
        'function ping(webCtx: unknown, req: unknown): unknown { return pong(webCtx, req) }',
        'function pong(webCtx: unknown, req: unknown): unknown { return ping(webCtx, req) }',
        'const routeSpec = {',
        '  kind: "exact",',
        '  path: "/api/voice/live",',
        '  handler: (req: unknown, res: unknown, peer: unknown) => {',
        '    ping(webCtx, req)',
        '    checkArrow(webCtx, req)',
        '    return guardVoiceRoute(webCtx, req)',
        '  },',
        '}',
        'webCtx.webServer.register(routeSpec)',
      ].join('\n'),
    )
    expect(badTransitiveAndDescriptor.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-webserver-re-admit', line: 5 },
      { rule: 'no-webserver-re-admit', line: 2 },
    ])

    // Destructured and extracted register/registerUpgrade bindings from webServer (including nested patterns).
    const badDestructured = findWebServerReAdmitViolations(
      'packages/avenlo/voice/src/routes.ts',
      [
        'const { register } = webServer',
        'register({',
        '  kind: "exact",',
        '  path: "/api/voice/destructured",',
        '  handler: (req: unknown) => voiceRequestRejection(webCtx, req),',
        '})',
        'const ws = webCtx.get("webServer")',
        'const { register: reg, registerUpgrade: regUp } = ws',
        'reg({',
        '  path: "/api/voice/renamed",',
        '  handler: (req: unknown) => webCtx.get("connection").admit(req),',
        '})',
        'regUp({',
        '  path: "/api/voice/upgrade",',
        '  handler: (req: unknown) => voiceRequestRejection(webCtx, req),',
        '})',
        'const boundRegister = webCtx.webServer.register.bind(webCtx.webServer)',
        'boundRegister({',
        '  path: "/api/voice/bound",',
        '  handler: (req: unknown) => webCtx.get("connection").admit(req),',
        '})',
        'const { webServer: { register: nestedReg, registerUpgrade: nestedUp } } = webCtx',
        'nestedReg({',
        '  path: "/api/voice/nested-destructured",',
        '  handler: (req: unknown) => voiceRequestRejection(webCtx, req),',
        '})',
        'nestedUp({',
        '  path: "/api/voice/nested-upgrade",',
        '  handler: (req: unknown) => webCtx.get("connection").admit(req),',
        '})',
        'const { services: { webServer: { register: deepReg } } } = app',
        'deepReg({',
        '  path: "/api/voice/deep-nested",',
        '  handler: (req: unknown) => voiceRequestRejection(webCtx, req),',
        '})',
      ].join('\n'),
    )
    expect(badDestructured.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-webserver-re-admit', line: 5 },
      { rule: 'no-webserver-re-admit', line: 11 },
      { rule: 'no-webserver-re-admit', line: 15 },
      { rule: 'no-webserver-re-admit', line: 20 },
      { rule: 'no-webserver-re-admit', line: 25 },
      { rule: 'no-webserver-re-admit', line: 29 },
      { rule: 'no-webserver-re-admit', line: 34 },
    ])

    const cleanDestructured = findWebServerReAdmitViolations(
      'packages/avenlo/voice/src/routes.ts',
      [
        'const { register: reg, registerUpgrade: regUp } = webCtx.webServer',
        'const { webServer: { register: nestedReg } } = webCtx',
        'const { other: { register: unrelatedReg } } = webCtx',
        'reg({ path: "/api/voice/live", handler: (req, res, peer) => voiceRequestRejection(webCtx, req, peer) })',
        'regUp({ path: "/api/voice/audio", handler: (req, sock, head, peer) => voiceRequestRejection(webCtx, req, peer) })',
        'nestedReg({ path: "/api/voice/nested-ok", handler: (req, res, peer) => voiceRequestRejection(webCtx, req, peer) })',
        'unrelatedReg({ path: "/other", handler: (req: unknown) => voiceRequestRejection(webCtx, req) })',
      ].join('\n'),
    )
    expect(cleanDestructured).toEqual([])

    // Clean: standalone helper packages/avenlo/voice/src/http.ts:80 + handlers passing 3rd peer arg (including via local guard).
    const cleanHttpHelper = findWebServerReAdmitViolations(
      'packages/avenlo/voice/src/http.ts',
      [
        'export function voiceRequestRejection(ctx: any, req: any, peer?: any) {',
        '  if (peer !== undefined) return peer.principal.kind === "owner" ? undefined : 403',
        '  const admission = ctx.get("connection")?.admit(req)',
        '  return admission === undefined ? 401 : undefined',
        '}',
      ].join('\n'),
    )
    expect(cleanHttpHelper).toEqual([])

    const cleanHandler = findWebServerReAdmitViolations(
      'packages/avenlo/voice/src/routes.ts',
      [
        'function guardVoiceRoute(webCtx: unknown, req: unknown, peer: unknown) {',
        '  return voiceRequestRejection(webCtx, req, peer)',
        '}',
        'const routeSpec = {',
        '  kind: "exact",',
        '  path: "/api/voice/live",',
        '  handler: async (req: unknown, res: unknown, peer: unknown) => guardVoiceRoute(webCtx, req, peer),',
        '}',
        'webCtx.webServer.register(routeSpec)',
        'webCtx.webServer.registerUpgrade({',
        '  path: "/api/voice/audio",',
        '  handler: (req, socket, head, peer) => voiceRequestRejection(webCtx, req, peer),',
        '})',
      ].join('\n'),
    )
    expect(cleanHandler).toEqual([])
  })

  it('Rule 2 (no-static-t-in-toolview-inject): blocks static t injection on tool.call.toolview descriptors while allowing reactive locale: NS', () => {
    // Historical Opt R6 non-reactive locale bug across direct slots.register, Reflect.apply, shorthand { t }, and array ['t'].
    const badCases = findStaticTInToolViewInjectViolations(
      'packages/client/ui-avenlo-memory/src/client/mount.ts',
      [
        'const t = ctx.locale.bind(NS)',
        'ctx.slots.register({ name: "tool.call.toolview", key: "k1", inject: () => ({ t, openPanel }) }, Card)',
        'Reflect.apply(slotRegister, ctx.slots, [{ name: "tool.call.toolview", key: "k2", inject: () => ({ t: ctx.locale.bind(NS) }) }, Card])',
        'const desc = { name: "tool.call.toolview", key: "k3", inject: ["t", "sessionId"] }',
        'const objInject = { name: "tool.call.toolview", key: "k4", inject: { t } }',
      ].join('\n'),
    )
    expect(badCases.map(v => v.rule)).toEqual([
      'no-static-t-in-toolview-inject',
      'no-static-t-in-toolview-inject',
      'no-static-t-in-toolview-inject',
      'no-static-t-in-toolview-inject',
    ])
    expect(badCases.map(v => v.line)).toEqual([2, 3, 4, 5])

    // Also catches block-body return and helper function reference.
    const badIndirect = findStaticTInToolViewInjectViolations(
      'packages/client/ui-avenlo-graph/src/client/index.ts',
      [
        'const provide = () => {',
        '  return { t: translate, openGraph }',
        '}',
        'const reg = { name: "tool.call.toolview", key: "avenlo_graph_read", inject: provide }',
      ].join('\n'),
    )
    expect(badIndirect.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-static-t-in-toolview-inject', line: 2 },
    ])

    // Adversarial R9 bypass: spreading a local object literal defining `t` into `inject` return/object.
    const badSpread = findStaticTInToolViewInjectViolations(
      'packages/client/ui-avenlo-memory/src/client/mount.ts',
      [
        'const base = { t: ctx.locale.bind(NS), openPanel }',
        'const chained = { ...base }',
        'ctx.slots.register({ name: "tool.call.toolview", key: "s1", inject: () => ({ ...base }) }, Card)',
        'ctx.slots.register({ name: "tool.call.toolview", key: "s2", inject: { ...chained } }, Card)',
        'ctx.slots.register({ name: "tool.call.toolview", key: "s3", inject: () => { const localBase = { t }; return { ...localBase } } }, Card)',
      ].join('\n'),
    )
    expect(badSpread.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-static-t-in-toolview-inject', line: 1 },
      { rule: 'no-static-t-in-toolview-inject', line: 1 },
      { rule: 'no-static-t-in-toolview-inject', line: 5 },
    ])

    // Also enforced on packages/avenlo/*/src/client/** surfaces (e.g. voice client).
    const badVoiceClientToolview = findStaticTInToolViewInjectViolations(
      'packages/avenlo/voice/src/client/index.tsx',
      'ctx.slots.register({ name: "tool.call.toolview", key: "avenlo_voice_hangup", inject: () => ({ t }) }, VoiceCard)\n',
    )
    expect(badVoiceClientToolview.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-static-t-in-toolview-inject', line: 1 },
    ])
    expect(findStaticTInToolViewInjectViolations(
      'packages/avenlo/voice/src/client/index.tsx',
      'ctx.slots.register({ name: "tool.call.toolview", key: "avenlo_voice_hangup", locale: NS, inject: () => ({ openVoice }) }, VoiceCard)\n',
    )).toEqual([])

    // Clean: tool.call.toolview with reactive locale: NS, non-t spread base, and non-toolview slot injecting t.
    const clean = findStaticTInToolViewInjectViolations(
      'packages/client/ui-avenlo-memory/src/client/mount.ts',
      [
        'const cleanBase = { undoMemoryWrite, openMemoryPanel }',
        'ctx.slots.register({',
        '  name: "tool.call.toolview",',
        '  key: "avenlo_memory_search",',
        '  locale: NS,',
        '  inject: (sessionId: string) => ({ ...cleanBase, sessionId }),',
        '}, MemoryToolChip)',
        'ctx.slots.register({',
        '  name: "conversation.session.header.utilities",',
        '  id: "avenlo-graph-entry",',
        '  locale: NS,',
        '  inject: () => ({ openGraph, t: (key: string) => translate(key) }),',
        '}, GraphButton)',
      ].join('\n'),
    )
    expect(clean).toEqual([])
  })

  it('Rule 3 (no-remote-http-in-preview-url-prefix): behaviorally probes preview/visual URL regexes against all 6 unsafe probes', () => {
    expect(FORBIDDEN_PREVIEW_URL_PROBES).toEqual([
      'https://evil.example/a.png',
      'http://evil.example/a.png',
      '//evil.example/a.png',
      '/\\evil.example/a.png',
      'javascript:alert(1)',
      'data:image/svg+xml;base64,PHN2Zz4=',
    ])

    // Historical Opt R6 J5 security bug + R9 adversarial backslash protocol-relative bypass (`/\\evil.example/a.png`).
    const badRegexes = findRemoteHttpInPreviewUrlPrefixViolations(
      'packages/client/ui-avenlo-kit/src/client/tool-cards/tool-card-helpers.ts',
      [
        'const SAFE_PREVIEW_URL_PREFIX = /^(?:https?:|blob:|\\/|data:image\\/)/iu',
        'const VISUAL_URL_RE = /^(?:\\/|blob:)/iu',
        'const cfg = { previewPrefixRe: new RegExp("^(?:javascript:|data:image/svg\\\\+xml)", "i") }',
        'const SAFE_PREVIEW_BACKSLASH_BYPASS_PREFIX = /^(?:blob:|\\/(?!\\/)|data:image\\/(?:png|jpeg|webp|gif|avif);base64,)/iu',
      ].join('\n'),
    )
    expect(badRegexes.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-remote-http-in-preview-url-prefix', line: 1 },
      { rule: 'no-remote-http-in-preview-url-prefix', line: 2 },
      { rule: 'no-remote-http-in-preview-url-prefix', line: 3 },
      { rule: 'no-remote-http-in-preview-url-prefix', line: 4 },
    ])
    expect(badRegexes[0]?.what).toContain('https://evil.example/a.png')
    expect(badRegexes[1]?.what).toContain('//evil.example/a.png')
    expect(badRegexes[2]?.what).toContain('javascript:alert(1)')
    expect(badRegexes[2]?.what).toContain('data:image/svg+xml;base64,PHN2Zz4=')
    expect(badRegexes[3]?.what).toContain('/\\evil.example/a.png')

    // Clean: actual hardened regexes from tool-card-helpers.ts and QqStickersPanel.tsx.
    const cleanRegexes = findRemoteHttpInPreviewUrlPrefixViolations(
      'packages/client/ui-avenlo-kit/src/client/tool-cards/tool-card-helpers.ts',
      [
        'const SAFE_PREVIEW_URL_PREFIX = /^(?:blob:|\\/(?![/\\\\])|data:image\\/(?:png|jpeg|webp|gif|avif);base64,)/iu',
        'const SAFE_PREVIEW_PREFIX_RE = /^data:image\\/(?:png|jpeg|jpg|gif|webp);base64,/iu',
        'const OTHER_HTTP_RE = /^https?:\\/\\//i',
      ].join('\n'),
    )
    expect(cleanRegexes).toEqual([])
  })

  it('Rule 4 (no-tool-call-images-slot-collision): blocks tool.call.images across slots.inject/register, Reflect.apply, and descriptors in ui-avenlo-*', () => {
    const badUiAvenlo = findToolCallImagesSlotCollisionViolations(
      'packages/client/ui-avenlo-observation/src/client/mount.ts',
      [
        'const IMG_SLOT = "tool.call.images"',
        'ctx.slots.inject("tool.call.images", () => {})',
        'ctx.slots.register(IMG_SLOT, Card)',
        'Reflect.apply(slotInject, ctx.slots, [IMG_SLOT, () => {}])',
        'const d1 = { name: "tool.call.images", key: "obs" }',
        'const d2 = { name: "tool.call.toolview", children: [IMG_SLOT] }',
      ].join('\n'),
    )
    expect(badUiAvenlo.map(v => v.rule)).toEqual([
      'no-tool-call-images-slot-collision',
      'no-tool-call-images-slot-collision',
      'no-tool-call-images-slot-collision',
      'no-tool-call-images-slot-collision',
      'no-tool-call-images-slot-collision',
    ])
    expect(badUiAvenlo.map(v => v.line)).toEqual([2, 3, 4, 5, 6])

    // Adversarial R9 bypasses: local `slots` alias, destructured `register`/`inject`, and `.call`/`.apply`.
    const badAliasedAndApply = findToolCallImagesSlotCollisionViolations(
      'packages/client/ui-avenlo-observation/src/client/mount.ts',
      [
        'const s = ctx.slots',
        's.inject("tool.call.images", () => {})',
        'const { register, inject: inj } = ctx.slots',
        'register("tool.call.images", Card)',
        'inj("tool.call.images", () => {})',
        'ctx.slots.inject.call(ctx.slots, "tool.call.images", () => {})',
        'const applyArgs = ["tool.call.images", Card]',
        's.register.apply(s, applyArgs)',
      ].join('\n'),
    )
    expect(badAliasedAndApply.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-tool-call-images-slot-collision', line: 2 },
      { rule: 'no-tool-call-images-slot-collision', line: 4 },
      { rule: 'no-tool-call-images-slot-collision', line: 5 },
      { rule: 'no-tool-call-images-slot-collision', line: 6 },
      { rule: 'no-tool-call-images-slot-collision', line: 7 },
    ])

    // Also enforced on packages/avenlo/*/src/client/** surfaces (e.g. voice client).
    const badVoiceClientImages = findToolCallImagesSlotCollisionViolations(
      'packages/avenlo/voice/src/client/index.tsx',
      [
        'const { register } = ctx.slots',
        'register("tool.call.images", VoiceImageCard)',
        'ctx.slots.inject("tool.call.images", () => {})',
      ].join('\n'),
    )
    expect(badVoiceClientImages.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-tool-call-images-slot-collision', line: 2 },
      { rule: 'no-tool-call-images-slot-collision', line: 3 },
    ])
    expect(findToolCallImagesSlotCollisionViolations(
      'packages/avenlo/voice/src/client/index.tsx',
      'ctx.slots.inject("conversation.input.right", () => ctx.slots.register({ name: "conversation.input.right" }, LiveChip))\n',
    )).toEqual([])

    // Clean: ui-avenlo-* registering tool.call.toolview (even via aliases/.call), and official ui-attachment owning tool.call.images.
    expect(findToolCallImagesSlotCollisionViolations(
      'packages/client/ui-avenlo-observation/src/client/mount.ts',
      [
        'const s = ctx.slots',
        'const { register } = s',
        's.inject.call(s, "tool.call.toolview", () => register({ name: "tool.call.toolview", key: "avenlo_observe_screen", locale: NS }, View))',
      ].join('\n'),
    )).toEqual([])
    expect(findToolCallImagesSlotCollisionViolations(
      'packages/client/ui-attachment/src/client/index.ts',
      'ctx.slots.inject("tool.call.images", () => ctx.slots.register({ name: "tool.call.images" }, MessageImages))',
    )).toEqual([])
  })

  it('Rule 5 (no-runtime-tool-deferral-in-avenlo): blocks runtime deferral hooks/imports and avenlo_tools_search defineTool while keeping offline helpers and blocklist clean', () => {
    expect(TOOL_DEFERRAL_HELPER_FILES.has('packages/avenlo/explain/src/tool-deferral-catalog.ts')).toBe(true)
    expect(TOOL_DEFERRAL_HELPER_FILES.has('packages/avenlo/explain/src/tool-deferral-search.ts')).toBe(true)
    expect(TOOL_DEFERRAL_HELPER_FILES.has('packages/avenlo/explain/src/tool-deferral-recovery.ts')).toBe(true)

    const badDeferral = findRuntimeToolDeferralViolations(
      'packages/avenlo/explain/src/index.ts',
      [
        'import { installToolDeferral } from "./tool-deferral.ts"',
        'installToolDeferral(ctx)',
        'defineTool({ name: "avenlo_tools_search", description: "Search deferred tools", execute() {} })',
        'defineTool({ name: AVENLO_TOOLS_SEARCH_NAME, description: "Search deferred tools", execute() {} })',
      ].join('\n'),
    )
    expect(badDeferral.length).toBeGreaterThanOrEqual(4)
    expect(badDeferral.every(v => v.rule === 'no-runtime-tool-deferral-in-avenlo')).toBe(true)
    expect(badDeferral.some(v => v.line === 1)).toBe(true)
    expect(badDeferral.some(v => v.line === 2)).toBe(true)
    expect(badDeferral.some(v => v.line === 3)).toBe(true)
    expect(badDeferral.some(v => v.line === 4)).toBe(true)

    // Adversarial R9 bypasses: namespace `tools.defineTool`, aliased `import { defineTool as dt }`,
    // local descriptor variable, AND `defineTool({ name: 'avenlo_tools_search' })` inside exempt helper file.
    const badBypassForms = findRuntimeToolDeferralViolations(
      'packages/avenlo/explain/src/index.ts',
      [
        'import { defineTool as dt } from "@deepseek-ai/dsh-tools"',
        'const spec = { name: "avenlo_tools_search", description: "Search deferred tools", execute() {} }',
        'defineTool(spec)',
        'tools.defineTool({ name: "avenlo_tools_search", description: "Search deferred tools", execute() {} })',
        'dt({ name: AVENLO_TOOLS_SEARCH_NAME, description: "Search deferred tools", execute() {} })',
      ].join('\n'),
    )
    expect(badBypassForms.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-runtime-tool-deferral-in-avenlo', line: 2 },
      { rule: 'no-runtime-tool-deferral-in-avenlo', line: 4 },
      { rule: 'no-runtime-tool-deferral-in-avenlo', line: 5 },
    ])

    const badDefineToolInHelper = findRuntimeToolDeferralViolations(
      'packages/avenlo/explain/src/tool-deferral-recovery.ts',
      [
        'export function registerDeferredTools() { return "exempt identifier" }',
        'defineTool({ name: "avenlo_tools_search", description: "Must still be blocked in helper", execute() {} })',
      ].join('\n'),
    )
    expect(badDefineToolInHelper.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-runtime-tool-deferral-in-avenlo', line: 2 },
    ])

    // Clean: readonly-ptc blocklist + tool-call-diagnostics referencing offline helper modules + aliased non-search defineTool.
    expect(findRuntimeToolDeferralViolations(
      'packages/avenlo/explain/src/readonly-ptc.ts',
      [
        'import { defineTool as dt } from "@deepseek-ai/dsh-tools"',
        'const BLOCKED_TOOLS = new Set(["avenlo_tools_search", "avenlo_readonly_ptc"])',
        'const safeSpec = { name: "avenlo_readonly_ptc", description: "Safe" }',
        'dt(safeSpec)',
        'tools.defineTool({ name: "avenlo_memory_search" })',
      ].join('\n'),
    )).toEqual([])
    expect(findRuntimeToolDeferralViolations(
      'packages/avenlo/explain/src/tool-call-diagnostics.ts',
      [
        'import { AVENLO_TOOLS_SEARCH_NAME } from "./tool-deferral-catalog.ts"',
        'import { findNearMissDeferredToolsInCatalog } from "./tool-deferral-search.ts"',
        'export const hint = AVENLO_TOOLS_SEARCH_NAME && findNearMissDeferredToolsInCatalog',
      ].join('\n'),
    )).toEqual([])
    expect(findRuntimeToolDeferralViolations(
      'packages/avenlo/explain/src/tool-deferral-recovery.ts',
      'export function registerDeferredTools() { return "exempt helper" }\n',
    )).toEqual([])
  })

  it('Rule 6 (no-non-null-assertion-in-avenlo): enforces zero-tolerance AST ban on postfix ! non-null assertions', () => {
    const bad = findNonNullAssertionViolations(
      'packages/avenlo/memory/src/store.ts',
      [
        'export function firstTitle(items: readonly { title?: string }[]): string {',
        '  return items[0]!.title!',
        '}',
      ].join('\n'),
    )
    expect(bad.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-non-null-assertion-in-avenlo', line: 2 },
      { rule: 'no-non-null-assertion-in-avenlo', line: 2 },
    ])

    // Clean: logical negation `!ok`, inequality `!==`, and explicit undefined narrowing.
    const clean = findNonNullAssertionViolations(
      'packages/avenlo/memory/src/store.ts',
      [
        'export function firstTitle(items: readonly { title?: string }[]): string {',
        '  const first = items[0]',
        '  if (!first || first.title === undefined || first.title !== "ok") return ""',
        '  return first.title',
        '}',
      ].join('\n'),
    )
    expect(clean).toEqual([])
  })

  it('Rule 7 (no-unknown-casts-in-avenlo-tests): enforces zero-tolerance AST ban on as unknown as / <T><unknown> across Avenlo test trees', () => {
    const badDirect = findAvenloTestUnknownCastViolationsForSource(
      'packages/avenlo/voice/tests/sample.spec.ts',
      [
        'const ctx = ({} as unknown) as Context',
        'const peer = <Peer><unknown>raw',
      ].join('\n'),
    )
    expect(badDirect.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-unknown-casts-in-avenlo-tests', line: 1 },
      { rule: 'no-unknown-casts-in-avenlo-tests', line: 2 },
    ])

    const cleanDirect = findAvenloTestUnknownCastViolationsForSource(
      'packages/avenlo/voice/tests/sample.spec.ts',
      'const value: unknown = { ok: true }\nconst ok = typeof value === "object"\n',
    )
    expect(cleanDirect).toEqual([])

    // Workspace-level scan over synthetic Avenlo host + UI test trees.
    const tmpRoot = makeTempDir('avenlo-test-unknown-casts-')
    writeFixture(
      tmpRoot,
      'packages/avenlo/pet/tests/bad.spec.ts',
      'const fake = {} as unknown as Record<string, string>\nexport { fake }\n',
    )
    writeFixture(
      tmpRoot,
      'packages/client/ui-avenlo-graph/tests/bad.client.spec.tsx',
      'const props = ({} as unknown) as { id: string }\nexport { props }\n',
    )
    writeFixture(
      tmpRoot,
      'packages/avenlo/pet/tests/good.spec.ts',
      'const payload: Record<string, string> = { a: "b" }\nexport { payload }\n',
    )
    const workspaceViolations = findAvenloTestUnknownCastViolations(tmpRoot)
    expect(workspaceViolations.map(v => ({ file: v.file, rule: v.rule, line: v.line }))).toEqual([
      { file: 'packages/avenlo/pet/tests/bad.spec.ts', rule: 'no-unknown-casts-in-avenlo-tests', line: 1 },
      { file: 'packages/client/ui-avenlo-graph/tests/bad.client.spec.tsx', rule: 'no-unknown-casts-in-avenlo-tests', line: 1 },
    ])
  })

  it('Rule 8 (no-non-client-chunk-files): rejects Rolldown client2.*.js chunk collisions while allowing index.js and client*.js', () => {
    expect(ALLOWED_CLIENT_CHUNK_RE.test('client.js')).toBe(true)
    expect(ALLOWED_CLIENT_CHUNK_RE.test('client.GraphPanel.js')).toBe(true)
    expect(ALLOWED_CLIENT_CHUNK_RE.test('client.chunk-2E4U76K2.js')).toBe(true)
    expect(ALLOWED_CLIENT_CHUNK_RE.test('client2.locales.js')).toBe(false)

    // Missing lib/ directories pass cleanly (pre-build workspace).
    const emptyRoot = makeTempDir('avenlo-chunks-empty-')
    expect(findNonClientChunkFileViolations(emptyRoot)).toEqual([])

    // Clean lib/ layout passes; Opt R8 J3 P0 Rolldown client2.locales.js and stray chunks FAIL.
    const tmpRoot = makeTempDir('avenlo-chunks-check-')
    writeFixture(tmpRoot, 'packages/client/ui-avenlo-memory/lib/index.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/client/ui-avenlo-memory/lib/client.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/client/ui-avenlo-memory/lib/client.locales.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/client/ui-avenlo-memory/lib/client2.locales.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/client/ui-avenlo-graph/lib/chunk-ABCD1234.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/client/ui-avenlo-graph/lib/nested/helper.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/avenlo/voice/lib/index.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/avenlo/voice/lib/client.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/avenlo/voice/lib/types/controller.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/avenlo/voice/lib/client2.locales.js', 'export {}\n')
    writeFixture(tmpRoot, 'packages/avenlo/voice/lib/chunk-VOICE999.js', 'export {}\n')

    const violations = findNonClientChunkFileViolations(tmpRoot)
    expect(violations.map(v => ({ file: v.file, rule: v.rule, line: v.line }))).toEqual([
      { file: 'packages/avenlo/voice/lib/chunk-VOICE999.js', rule: 'no-non-client-chunk-files', line: 1 },
      { file: 'packages/avenlo/voice/lib/client2.locales.js', rule: 'no-non-client-chunk-files', line: 1 },
      { file: 'packages/client/ui-avenlo-graph/lib/chunk-ABCD1234.js', rule: 'no-non-client-chunk-files', line: 1 },
      { file: 'packages/client/ui-avenlo-memory/lib/client2.locales.js', rule: 'no-non-client-chunk-files', line: 1 },
    ])
  })

  it('Silent-catch gate (no-empty-catch-in-avenlo): rejects silent .catch(() => false | true | "" | 0 | []) while allowing explicit logging', () => {
    const badTrivialCatches = findEmptyCatchViolations(
      'packages/avenlo/observation/src/tools.ts',
      [
        'const a = probe().catch(() => false)',
        'const b = probe().catch(() => true)',
        'const c = probe().catch(() => "")',
        'const d = probe().catch(() => ``)',
        'const e = probe().catch(() => 0)',
        'const f = probe().catch(() => [])',
        'const g = probe().catch(() => { return false })',
      ].join('\n'),
    )
    expect(badTrivialCatches.map(v => ({ rule: v.rule, line: v.line }))).toEqual([
      { rule: 'no-empty-catch-in-avenlo', line: 1 },
      { rule: 'no-empty-catch-in-avenlo', line: 2 },
      { rule: 'no-empty-catch-in-avenlo', line: 3 },
      { rule: 'no-empty-catch-in-avenlo', line: 4 },
      { rule: 'no-empty-catch-in-avenlo', line: 5 },
      { rule: 'no-empty-catch-in-avenlo', line: 6 },
      { rule: 'no-empty-catch-in-avenlo', line: 7 },
    ])

    const cleanLoggedCatches = findEmptyCatchViolations(
      'packages/avenlo/observation/src/tools.ts',
      [
        'const a = probe().catch((error: unknown) => { console.warn("probe failed", error); return false })',
        'const b = probe().catch((error: unknown) => { if (!signal.aborted) ctx.logger.warn(error); return "" })',
      ].join('\n'),
    )
    expect(cleanLoggedCatches).toEqual([])
  })
})
