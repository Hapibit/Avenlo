/**
 * Encode Lessons in Structure: prove every CI portability red-light lock in
 * `scripts/avenlo-gates/portability-lock.ts` FAILS on synthetic bad code and PASSES on clean code,
 * including `base-mod-ledger.ts` linkage across Wave 0 (clean baseline) and Wave 1+ (ledger-verified).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BASE_MOD_LEDGER_REL_PATH } from '../avenlo-gates/base-mod-ledger.ts'
import {
  findCoreAvenloCouplingViolations,
  findDeepSrcImportViolations,
  findPortabilityLockViolations,
  findTsdownClientAvenloViolations,
  findUiPrimitivesAvenloCouplingViolations,
  PINNED_CORE_AVENLO_HIT_CEILINGS,
  PINNED_CORE_AVENLO_LEGACY_PACKAGES,
  PINNED_TSDOWN_CLIENT_AVENLO_INLINE_SAFE,
  PINNED_UI_PRIMITIVES_AVENLO_COMMENT_CEILINGS,
} from '../avenlo-gates/portability-lock.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function writeFixtureFile(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
}

function createCleanSyntheticWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'avenlo-portability-lock-'))
  tempDirs.push(root)
  writeFixtureFile(
    root,
    'packages/core/session/src/known-event-types.ts',
    'export const KNOWN = new Set([\'turn/start\', \'request/effort-override\'])\n',
  )
  writeFixtureFile(
    root,
    'packages/core/agent/src/index.ts',
    'export const agentVersion = 1\n',
  )
  writeFixtureFile(
    root,
    'packages/client/ui-primitives/src/BrandWordmark.tsx',
    '/** Display options for wordmark. */\nexport const BrandWordmark = () => <svg />\n',
  )
  writeFixtureFile(
    root,
    'packages/client/ui-primitives/src/Button.tsx',
    'export const Button = () => <button type="button">OK</button>\n',
  )
  writeFixtureFile(
    root,
    'packages/client/tsdown.client.ts',
    'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints$|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$|@deepseek-ai\\/dsh-avenlo-graph\\/compound-layout$|@deepseek-ai\\/dsh-avenlo-graph\\/memory-projection$)/\n',
  )
  writeFixtureFile(
    root,
    'apps/desktop/src/client/pet-action-choreography.ts',
    'import { mountVoiceCloud } from \'@deepseek-ai/dsh-client-ui-primitives/src/voice-cloud.ts\'\nexport { mountVoiceCloud }\n',
  )
  writeFixtureFile(
    root,
    'packages/avenlo/plugin-state/src/index.ts',
    'import { Context } from \'@deepseek-ai/cordis\'\nexport { Context }\n',
  )
  return root
}

describe('CI portability red-light locks', () => {
  it('Rule 1: enforces zero legacy core debt and links with base-mod-ledger in Wave 1+', () => {
    expect(PINNED_CORE_AVENLO_LEGACY_PACKAGES.size).toBe(0)
    expect(PINNED_CORE_AVENLO_HIT_CEILINGS).toEqual({})

    // Clean core file passes
    expect(findCoreAvenloCouplingViolations(
      'packages/core/agent/src/loop.ts',
      'export function runTurn() { return true }\n',
    )).toEqual([])

    // plugin-state is NO LONGER allowlisted under packages/core/* (moved to packages/avenlo/plugin-state)
    const legacyMoved = findCoreAvenloCouplingViolations(
      'packages/core/plugin-state/src/index.ts',
      'export const name = "avenlo-legacy"\n',
    )
    expect(legacyMoved).toHaveLength(1)
    expect(legacyMoved[0]?.rule).toBe('portability-core-no-avenlo')

    // Any unregistered Avenlo hit in core FAILS immediately
    const unpinned = findCoreAvenloCouplingViolations(
      'packages/core/agent/src/index.ts',
      'import type { Pet } from \'@deepseek-ai/dsh-avenlo-pet\'\nexport type X = Pet\n',
    )
    expect(unpinned).toHaveLength(1)
    expect(unpinned[0]?.rule).toBe('portability-core-no-avenlo')
    expect(unpinned[0]?.line).toBe(1)

    // Ledger-registered core file passes in Wave 1+, but STILL fails in Wave 0 (clean baseline)
    const ledgerSet = new Set(['packages/core/agent-loop/src/agent.ts'])
    expect(findCoreAvenloCouplingViolations(
      'packages/core/agent-loop/src/agent.ts',
      '// Registered Avenlo effort channel\nexport const ok = true\n',
      { wave: 1, ledgerRegisteredPaths: ledgerSet },
    )).toEqual([])

    const wave0Blocked = findCoreAvenloCouplingViolations(
      'packages/core/agent-loop/src/agent.ts',
      '// Registered Avenlo effort channel\nexport const ok = true\n',
      { wave: 0, ledgerRegisteredPaths: ledgerSet },
    )
    expect(wave0Blocked).toHaveLength(1)
    expect(wave0Blocked[0]?.rule).toBe('portability-core-no-avenlo')
  })

  it('Rule 2: enforces 0-diff packages/client/ui-primitives/* with zero Avenlo code or comment hits anywhere', () => {
    expect(PINNED_UI_PRIMITIVES_AVENLO_COMMENT_CEILINGS).toEqual({})

    // Clean primitive passes
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/Button.tsx',
      'export const Button = () => <button />\n',
    )).toEqual([])

    // Even a comment-only Avenlo mention in BrandWordmark or FishLogo now FAILS (0-diff ui-primitives)
    const brandComment = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/BrandWordmark.tsx',
      '/** Render Avenlo wordmark. */\nexport const BrandWordmark = () => <svg />\n',
    )
    expect(brandComment).toHaveLength(1)
    expect(brandComment[0]?.rule).toBe('portability-ui-primitives-no-avenlo')

    // Code coupling in BrandWordmark FAILS immediately
    const smuggledCode = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/BrandWordmark.tsx',
      'export const avenloMode = true\n',
    )
    expect(smuggledCode).toHaveLength(1)
    expect(smuggledCode[0]?.rule).toBe('portability-ui-primitives-no-avenlo')

    // Any coupling in another ui-primitives file FAILS immediately
    const badPrimitive = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/Dialog.tsx',
      'export const CLASS = "avenlo-dialog"\n',
    )
    expect(badPrimitive).toHaveLength(1)
    expect(badPrimitive[0]?.rule).toBe('portability-ui-primitives-no-avenlo')
    expect(badPrimitive[0]?.line).toBe(1)
  })

  it('Rule 3: freezes packages/client/tsdown.client.ts INLINE_SAFE at the exact 4 pinned Avenlo entries', () => {
    expect(PINNED_TSDOWN_CLIENT_AVENLO_INLINE_SAFE.size).toBe(4)

    const validFour = [
      'export const INLINE_SAFE = /^(?:',
      '@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints$|',
      '@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$|',
      '@deepseek-ai\\/dsh-avenlo-graph\\/compound-layout$|',
      '@deepseek-ai\\/dsh-avenlo-graph\\/memory-projection$',
      ')/',
    ].join('')
    expect(findTsdownClientAvenloViolations(validFour)).toEqual([])

    // Shrinking (including 0 entries in Wave 0) passes cleanly
    expect(findTsdownClientAvenloViolations('export const INLINE_SAFE = /^@deepseek-ai\\/dsh-session$/')).toEqual([])
    const shrunkTwo = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints$|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$)/'
    expect(findTsdownClientAvenloViolations(shrunkTwo)).toEqual([])

    // Adding a 5th dsh-avenlo-* entry FAILS immediately
    const fifthEntry = `${validFour}\n// @deepseek-ai/dsh-avenlo-qq/shared\n`
    const fifthViolations = findTsdownClientAvenloViolations(fifthEntry)
    expect(fifthViolations.map(v => v.rule)).toEqual(['portability-tsdown-inline-safe-freeze'])
    expect(fifthViolations[0]?.what).toContain('dsh-avenlo-qq/shared')

    // Duplicate entry FAILS immediately
    const duplicate = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints$|@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints$)/'
    expect(findTsdownClientAvenloViolations(duplicate).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])

    // Wildcard bypass attempt FAILS immediately
    const wildcard = 'export const INLINE_SAFE = /^@deepseek-ai\\/dsh-avenlo-.*$/\n'
    expect(findTsdownClientAvenloViolations(wildcard).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])
  })

  it('Adversarial bypass regressions: blocks all 8 Rules 1/2/3/4 bypasses (suffix/anchor tricks, Unicode/hex escapes, POSIX dot segments)', () => {
    const suffixWildcard = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints.*$|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$)/'
    expect(findTsdownClientAvenloViolations(suffixWildcard).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])

    const underscoreLeak = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints_leak$|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$)/'
    expect(findTsdownClientAvenloViolations(underscoreLeak).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])

    const unanchoredMid = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$)/'
    expect(findTsdownClientAvenloViolations(unanchoredMid).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])
    const unanchoredEnd = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints)/'
    expect(findTsdownClientAvenloViolations(unanchoredEnd).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])

    const altGroupBypass = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints(?:$|\\/secret)|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$)/'
    expect(findTsdownClientAvenloViolations(altGroupBypass).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])

    const coreUnicodeIdent = findCoreAvenloCouplingViolations(
      'packages/core/agent/src/index.ts',
      'export const \\u0061venloFlag = true\n',
    )
    expect(coreUnicodeIdent).toHaveLength(1)
    expect(coreUnicodeIdent[0]?.rule).toBe('portability-core-no-avenlo')
    const coreBracedUnicodeImport = findCoreAvenloCouplingViolations(
      'packages/core/agent/src/index.ts',
      'import \'@deepseek-ai/dsh-\\u{61}venlo-pet\'\n',
    )
    expect(coreBracedUnicodeImport).toHaveLength(1)
    expect(coreBracedUnicodeImport[0]?.rule).toBe('portability-core-no-avenlo')

    const coreHexString = findCoreAvenloCouplingViolations(
      'packages/core/session/src/known-event-types.ts',
      'export const KNOWN = new Set([\n  \'turn/start\',\n  \'\\x61venlo/sneaky\',\n])\n',
    )
    expect(coreHexString).toHaveLength(1)
    expect(coreHexString[0]?.rule).toBe('portability-core-no-avenlo')
    expect(coreHexString[0]?.line).toBe(3)

    const uiUnicodeIdent = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/BrandWordmark.tsx',
      'export const \\u0061venloMode = true\n',
    )
    expect(uiUnicodeIdent).toHaveLength(1)
    expect(uiUnicodeIdent[0]?.rule).toBe('portability-ui-primitives-no-avenlo')

    const uiHexImport = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/Button.tsx',
      'import { x } from \'@deepseek-ai/dsh-\\x61venlo-pet\'\nexport { x }\n',
    )
    expect(uiHexImport).toHaveLength(1)
    expect(uiHexImport[0]?.rule).toBe('portability-ui-primitives-no-avenlo')

    const uiBracedString = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/Button.tsx',
      'export const TAG = "\\u{61}venlo-btn"\n',
    )
    expect(uiBracedString).toHaveLength(1)
    expect(uiBracedString[0]?.rule).toBe('portability-ui-primitives-no-avenlo')

    const posixDotImports = findDeepSrcImportViolations(
      'packages/avenlo/memory/src/bypass.ts',
      [
        'import { serialize } from \'@deepseek-ai/dsh-llm/./src/serialize.ts\'',
        'import { a } from \'@deepseek-ai/dsh-llm/foo/../src/serialize.ts\'',
        'const b = import(\'@deepseek-ai/dsh-llm//src/serialize.ts\')',
      ].join('\n'),
    )
    expect(posixDotImports).toHaveLength(3)
    expect(posixDotImports.every(v => v.rule === 'portability-no-deep-src-import')).toBe(true)
    expect(posixDotImports.map(v => v.line)).toEqual([1, 2, 3])
  })

  it('Rule 4: blocks new cross-package /src/ deep imports via AST while ignoring JSDoc @module comments', () => {
    expect(findDeepSrcImportViolations(
      'packages/api/gateway/src/access.ts',
      '/** @module @deepseek-ai/dsh-api-gateway/src/access */\nimport { foo } from "@deepseek-ai/dsh-brand"\nexport { foo }\n',
    )).toEqual([])

    expect(findDeepSrcImportViolations(
      'apps/desktop/src/client/pet-action-choreography.ts',
      'import { mountVoiceCloud } from \'@deepseek-ai/dsh-client-ui-primitives/src/voice-cloud.ts\'\n',
    )).toEqual([])

    const grownDesktop = findDeepSrcImportViolations(
      'apps/desktop/src/client/pet-action-choreography.ts',
      [
        'import { mountVoiceCloud } from \'@deepseek-ai/dsh-client-ui-primitives/src/voice-cloud.ts\'',
        'import { Toast } from \'@deepseek-ai/dsh-client-ui-primitives/src/Toast.tsx\'',
      ].join('\n'),
    )
    expect(grownDesktop).toHaveLength(1)
    expect(grownDesktop[0]?.rule).toBe('portability-no-deep-src-import')
    expect(grownDesktop[0]?.line).toBe(2)

    const allForms = findDeepSrcImportViolations(
      'packages/avenlo/memory/src/bad.ts',
      [
        'import { a } from \'@deepseek-ai/dsh-llm/src/message.ts\'',
        'export { b } from \'@deepseek-ai/dsh-session/src/types.ts\'',
        'const c = import(\'@deepseek-ai/dsh-tools/src/index.ts\')',
        'const d = require(\'@deepseek-ai/dsh-brand/src/index.ts\')',
        'type E = import(\'@deepseek-ai/dsh-core/src/foo.ts\').Bar',
      ].join('\n'),
    )
    expect(allForms).toHaveLength(5)
    expect(allForms.every(v => v.rule === 'portability-no-deep-src-import')).toBe(true)
    expect(allForms.map(v => v.line)).toEqual([1, 2, 3, 4, 5])
  })

  it('end-to-end findPortabilityLockViolations passes on clean synthetic repo, honors valid Wave 1+ ledger entries, fails on breaches, and fails closed when files are missing', () => {
    const cleanRoot = createCleanSyntheticWorkspace()
    expect(findPortabilityLockViolations(cleanRoot, { wave: 0 })).toEqual([])
    expect(findPortabilityLockViolations(cleanRoot, { wave: 3 })).toEqual([])

    // Register packages/core/agent-loop/src/agent.ts in the ledger: passes Wave 1+, fails Wave 0!
    writeFixtureFile(
      cleanRoot,
      'packages/core/agent-loop/src/agent.ts',
      '// Avenlo step effort channel\nexport const stepEffort = true\n',
    )
    writeFixtureFile(
      cleanRoot,
      BASE_MOD_LEDGER_REL_PATH,
      [
        '# Ledger',
        '',
        '| File Path | Wave | Motivation | Conservation Invariant | Regression Test |',
        '| :--- | :--- | :--- | :--- | :--- |',
        '| `packages/core/agent-loop/src/agent.ts` | Wave 1 | Step-level effort | No header churn | `agent.spec.ts` |',
      ].join('\n'),
    )
    expect(findPortabilityLockViolations(cleanRoot, { wave: 1 })).toEqual([])
    expect(findPortabilityLockViolations(cleanRoot, { wave: 0 }).map(v => v.rule)).toEqual([
      'portability-core-no-avenlo',
    ])

    // Inject all 4 unregistered breaches simultaneously into the synthetic workspace
    writeFixtureFile(
      cleanRoot,
      'packages/core/agent/src/leak.ts',
      'export const leak = "avenlo-secret"\n',
    )
    writeFixtureFile(
      cleanRoot,
      'packages/client/ui-primitives/src/Leak.tsx',
      'export const avenloLeak = () => <div />\n',
    )
    writeFixtureFile(
      cleanRoot,
      'packages/client/tsdown.client.ts',
      'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints$|@deepseek-ai\\/dsh-avenlo-voice\\/new-leak$)/\n',
    )
    writeFixtureFile(
      cleanRoot,
      'packages/avenlo/memory/src/deep.ts',
      'import { x } from \'@deepseek-ai/dsh-llm/src/internal.ts\'\nexport { x }\n',
    )

    const breaches = findPortabilityLockViolations(cleanRoot, { wave: 1 })
    expect(breaches.map(v => v.rule).sort()).toEqual([
      'portability-core-no-avenlo',
      'portability-no-deep-src-import',
      'portability-tsdown-inline-safe-freeze',
      'portability-ui-primitives-no-avenlo',
    ])

    // Fail-closed on empty workspace (missing core/ui-primitives/tsdown)
    const emptyRoot = mkdtempSync(join(tmpdir(), 'avenlo-portability-empty-'))
    tempDirs.push(emptyRoot)
    const missingViolations = findPortabilityLockViolations(emptyRoot)
    expect(missingViolations.map(v => v.rule).sort()).toEqual([
      'portability-core-no-avenlo',
      'portability-no-deep-src-import',
      'portability-tsdown-inline-safe-freeze',
      'portability-ui-primitives-no-avenlo',
    ])
  })

  it('catches .module.css (including CSS hex escapes) and .js/.mjs Avenlo leaks in ui-primitives and core', () => {
    const root = createCleanSyntheticWorkspace()
    writeFixtureFile(
      root,
      'packages/client/ui-primitives/src/client/Leak.module.css',
      '.card { /* \\61 venlo-accent */ color: red; }\n',
    )
    writeFixtureFile(
      root,
      'packages/client/ui-primitives/src/helper.js',
      'export const theme = "avenlo-light"\n',
    )
    writeFixtureFile(
      root,
      'packages/core/agent/src/helper.mjs',
      'export const origin = "avenlo"\n',
    )

    const breaches = findPortabilityLockViolations(root, { wave: 0 })
    expect(breaches.map(v => `${v.rule}:${v.file}`).sort()).toEqual([
      'portability-core-no-avenlo:packages/core/agent/src/helper.mjs',
      'portability-ui-primitives-no-avenlo:packages/client/ui-primitives/src/client/Leak.module.css',
      'portability-ui-primitives-no-avenlo:packages/client/ui-primitives/src/helper.js',
    ])
  })

  it('catches CSS line continuations (PORT-5), JSX numeric HTML entities (PORT-9), and .cjs/.cts files', () => {
    // PORT-5: CSS string line continuations (LF and CRLF) splitting "avenlo"
    const cssLf = '.card::after { content: "av\\\nenlo"; }\n'
    expect(findUiPrimitivesAvenloCouplingViolations('packages/client/ui-primitives/src/a.css', cssLf).map(v => ({ line: v.line, rule: v.rule })))
      .toEqual([{ line: 1, rule: 'portability-ui-primitives-no-avenlo' }])
    const cssCrlf = '.card::after { content: "av\\\r\nen\\\r\nlo"; }\n'
    expect(findCoreAvenloCouplingViolations('packages/core/agent/src/a.css', cssCrlf).map(v => ({ line: v.line, rule: v.rule })))
      .toEqual([{ line: 1, rule: 'portability-core-no-avenlo' }])

    // PORT-9: JSX numeric HTML entities (decimal and hex)
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/Entity.tsx',
      'export const E = () => <div>&#97;venlo</div>\n',
    ).map(v => v.rule)).toEqual(['portability-ui-primitives-no-avenlo'])
    expect(findCoreAvenloCouplingViolations(
      'packages/core/agent/src/Entity.tsx',
      'export const E = () => <div>&#x61;venlo</div>\n',
    ).map(v => v.rule)).toEqual(['portability-core-no-avenlo'])

    // .cjs / .cts files are included in collectSourceFiles globs
    const root = createCleanSyntheticWorkspace()
    writeFixtureFile(root, 'packages/core/agent/src/legacy.cjs', 'module.exports = "avenlo"\n')
    writeFixtureFile(root, 'packages/client/ui-primitives/src/legacy.cts', 'export const k = "avenlo"\n')
    const breaches = findPortabilityLockViolations(root, { wave: 0 })
    expect(breaches.map(v => `${v.rule}:${v.file}`).sort()).toEqual([
      'portability-core-no-avenlo:packages/core/agent/src/legacy.cjs',
      'portability-ui-primitives-no-avenlo:packages/client/ui-primitives/src/legacy.cts',
    ])
  })

  it('catches single-pass CSS escapes (PORT-4/5/6/8), JSX attribute entities (PORT-12/13/29), split JSX text (PORT-15), and Rule 4 .cjs/.mjs deep imports', () => {
    // PORT-4: hex escapes immediately before LF / CRLF line continuations must not greedily absorb continuation digits.
    const port4Lf = [
      '.ok { color: green; }',
      '.a::after { content: "\\61\\76\\\nenlo"; }',
      '.b::after { content: "a\\venlo"; }',
      '.c::after { content: "\\61\\v\\65\\n\\l\\o"; }',
    ].join('\n')
    expect(findUiPrimitivesAvenloCouplingViolations('packages/client/ui-primitives/src/p4.css', port4Lf).map(v => ({ line: v.line, rule: v.rule })))
      .toEqual([{ line: 2, rule: 'portability-ui-primitives-no-avenlo' }])
    expect(findCoreAvenloCouplingViolations('packages/core/agent/src/p4.css', port4Lf).map(v => ({ line: v.line, rule: v.rule })))
      .toEqual([{ line: 2, rule: 'portability-core-no-avenlo' }])

    const port4Crlf = '.ok { color: red; }\r\n.a::after { content: "\\61\\76\\\r\nenlo"; }\r\n'
    expect(findUiPrimitivesAvenloCouplingViolations('packages/client/ui-primitives/src/p4c.css', port4Crlf).map(v => ({ line: v.line, rule: v.rule })))
      .toEqual([{ line: 2, rule: 'portability-ui-primitives-no-avenlo' }])

    // PORT-5/6/8: non-hex CSS escapes (including \v, \n, \l, \o) decoded in single left-to-right pass.
    const port568 = '.a::after { content: "a\\venlo"; }\n.b::after { content: "\\61\\v\\65\\n\\l\\o"; }\n'
    expect(findCoreAvenloCouplingViolations('packages/core/agent/src/p568.css', port568).map(v => v.rule))
      .toEqual(['portability-core-no-avenlo'])
    expect(findUiPrimitivesAvenloCouplingViolations('packages/client/ui-primitives/src/p568.css', port568).map(v => v.rule))
      .toEqual(['portability-ui-primitives-no-avenlo'])

    // Verify accurate 1-based line numbers after CSS continuations.
    const portLineShift = '.a::after { content: "av\\\nenlo"; }\n.ok { color: blue; }\n.b::after { content: "\\61\\v\\65\\n\\l\\o"; }\n'
    const lineShiftCore = findCoreAvenloCouplingViolations('packages/core/agent/src/shift.css', portLineShift)
    expect(lineShiftCore.map(v => v.line)).toEqual([1])
    const lineShiftAfterClean = '.a::after { content: "fo\\\no"; }\n.ok { color: blue; }\n.b::after { content: "\\61\\v\\65\\n\\l\\o"; }\n'
    expect(findCoreAvenloCouplingViolations('packages/core/agent/src/shift2.css', lineShiftAfterClean).map(v => v.line))
      .toEqual([4])

    // PORT-12/13/29: JSX attribute decimal & hex numeric HTML entities in .tsx and .jsx.
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/AttrDec.tsx',
      'export const E = () => <div title="&#97;venlo" />\n',
    ).map(v => v.rule)).toEqual(['portability-ui-primitives-no-avenlo'])
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/AttrHex.jsx',
      'export const E = () => <div title=\'&#x61;venlo\' />\n',
    ).map(v => v.rule)).toEqual(['portability-ui-primitives-no-avenlo'])
    expect(findCoreAvenloCouplingViolations(
      'packages/core/agent/src/AttrUpperHex.tsx',
      'export const E = () => <div data-brand="&#X41;venlo" />\n',
    ).map(v => v.rule)).toEqual(['portability-core-no-avenlo'])

    // PORT-15: split adjacent JsxText across comment-only empty JsxExpression (both entity and plain).
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/SplitEntity.tsx',
      'export const E = () => <div>&#97;{/*x*/}venlo</div>\n',
    ).map(v => v.rule)).toEqual(['portability-ui-primitives-no-avenlo'])
    expect(findCoreAvenloCouplingViolations(
      'packages/core/agent/src/SplitFrag.tsx',
      'export const E = () => <>av{/*a*/}en{/*b*/}lo</>\n',
    ).map(v => v.rule)).toEqual(['portability-core-no-avenlo'])
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/SplitExprClean.tsx',
      'export const E = ({ x }: { x: string }) => <div>av{x}enlo</div>\n',
    )).toEqual([])

    // Rule 4: .cjs and .mjs deep-src imports caught in findPortabilityLockViolations.
    const deepRoot = createCleanSyntheticWorkspace()
    writeFixtureFile(deepRoot, 'packages/avenlo/memory/src/bad.cjs', 'const x = require(\'@deepseek-ai/dsh-llm/src/index.ts\')\nmodule.exports = x\n')
    writeFixtureFile(deepRoot, 'packages/avenlo/memory/src/bad.mjs', 'import { y } from \'@deepseek-ai/dsh-session/src/types.ts\'\nexport { y }\n')
    const deepBreaches = findPortabilityLockViolations(deepRoot, { wave: 0 })
    expect(deepBreaches.map(v => `${v.rule}:${v.file}`).sort()).toEqual([
      'portability-no-deep-src-import:packages/avenlo/memory/src/bad.cjs',
      'portability-no-deep-src-import:packages/avenlo/memory/src/bad.mjs',
    ])
  })

  it('catches bare CR/FF CSS continuations, multiline JSX comment splits, and Rule 4 parenthesized/resolve/percent-encoded specifiers', () => {
    // Bare \r and \f CSS string line continuations splitting "avenlo"
    const cssCr = '.card::after { content: "av\\\renlo"; }\n'
    expect(findUiPrimitivesAvenloCouplingViolations('packages/client/ui-primitives/src/cr.css', cssCr).map(v => v.rule))
      .toEqual(['portability-ui-primitives-no-avenlo'])
    const cssFf = '.card::after { content: "av\\\fenlo"; }\n'
    expect(findCoreAvenloCouplingViolations('packages/core/agent/src/ff.css', cssFf).map(v => v.rule))
      .toEqual(['portability-core-no-avenlo'])

    // Multiline JSX comment split where React collapses boundary newlines around {/*x*/}
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/SplitMultiline.tsx',
      'export const E = () => <div>&#97;\n{/*x*/}\nvenlo</div>\n',
    ).map(v => v.rule)).toEqual(['portability-ui-primitives-no-avenlo'])
    expect(findCoreAvenloCouplingViolations(
      'packages/core/agent/src/SplitMultilineIndent.tsx',
      'export const E = () => <>\n  av\n  {/*x*/}\n  enlo\n</>\n',
    ).map(v => v.rule)).toEqual(['portability-core-no-avenlo'])
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/SplitMultilineClean.tsx',
      'export const E = () => <div>have\n{/*x*/}\nno</div>\n',
    )).toEqual([])

    // Rule 4: parenthesized callees, require.resolve, import.meta.resolve, and percent-encoded /%73rc/
    const obfuscatedDeepImports = findDeepSrcImportViolations(
      'packages/avenlo/memory/src/obfuscated.ts',
      [
        'const a = (require)(\'@deepseek-ai/dsh-llm/src/message.ts\')',
        'const b = require.resolve(\'@deepseek-ai/dsh-session/src/types.ts\')',
        'const c = import.meta.resolve(\'@deepseek-ai/dsh-tools/src/index.ts\')',
        'const d = (require.resolve)(\'@deepseek-ai/dsh-brand/src/index.ts\')',
        'const e = import(\'@deepseek-ai/dsh-llm/%73rc/message.ts\')',
        'import { f } from \'@deepseek-ai/dsh-llm/foo/..%2f%73rc/message.ts\'',
      ].join('\n'),
    )
    expect(obfuscatedDeepImports).toHaveLength(6)
    expect(obfuscatedDeepImports.every(v => v.rule === 'portability-no-deep-src-import')).toBe(true)
    expect(obfuscatedDeepImports.map(v => v.line)).toEqual([1, 2, 3, 4, 5, 6])
  })
})
