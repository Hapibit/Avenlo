/**
 * Encode Lessons in Structure: prove every CI portability red-light lock in
 * `scripts/avenlo-gates/portability-lock.ts` FAILS on synthetic bad code and PASSES on clean code.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  findCoreAvenloCouplingViolations,
  findDeepSrcImportViolations,
  findPortabilityLockViolations,
  findTsdownClientAvenloViolations,
  findUiPrimitivesAvenloCouplingViolations,
  PINNED_TSDOWN_CLIENT_AVENLO_INLINE_SAFE,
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
    "export const KNOWN = new Set(['turn/start', 'avenlo/tool-deferral'])\n",
  )
  writeFixtureFile(
    root,
    'packages/core/system-prompt/src/teaching-policy.ts',
    'export const POLICY = "call `avenlo_practice_boundary` when agreed"\n',
  )
  writeFixtureFile(
    root,
    'packages/core/plugin-state/src/index.ts',
    'export const legacyAvenloBridge = "plugin-state legacy allowlist"\n',
  )
  writeFixtureFile(
    root,
    'packages/core/agent/src/index.ts',
    'export const agentVersion = 1\n',
  )
  writeFixtureFile(
    root,
    'packages/client/ui-primitives/src/BrandWordmark.tsx',
    '/** Display options for Avenlo wordmark. */\n/** Render Avenlo wordmark. */\nexport const BrandWordmark = () => <svg />\n',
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
    'apps/desktop/src/preload-skydive.ts',
    "import { mountVoiceCloud } from '@deepseek-ai/dsh-client-ui-primitives/src/voice-cloud.ts'\nexport { mountVoiceCloud }\n",
  )
  writeFixtureFile(
    root,
    'packages/avenlo/memory/src/index.ts',
    "import { Context } from '@deepseek-ai/cordis'\nexport { Context }\n",
  )
  return root
}

describe('CI portability red-light locks', () => {
  it('Rule 1: blocks new Avenlo coupling in packages/core/* while honoring pinned shrinking allowlist', () => {
    // Clean core file passes
    expect(findCoreAvenloCouplingViolations(
      'packages/core/agent/src/loop.ts',
      'export function runTurn() { return true }\n',
    )).toEqual([])

    // Legacy plugin-state package stays allowlisted
    expect(findCoreAvenloCouplingViolations(
      'packages/core/plugin-state/src/index.ts',
      'export const name = "avenlo-legacy"\n',
    )).toEqual([])

    // Pinned files pass at or below their exact hit ceiling
    expect(findCoreAvenloCouplingViolations(
      'packages/core/session/src/known-event-types.ts',
      "export const KNOWN = new Set(['avenlo/tool-deferral'])\n",
    )).toEqual([])
    expect(findCoreAvenloCouplingViolations(
      'packages/core/session/src/known-event-types.ts',
      "export const KNOWN = new Set(['turn/start'])\n",
    )).toEqual([])

    // Exceeding ceiling in a pinned file FAILS immediately
    const grownPinned = findCoreAvenloCouplingViolations(
      'packages/core/session/src/known-event-types.ts',
      "export const KNOWN = new Set([\n  'avenlo/tool-deferral',\n  'avenlo/new-event',\n])\n",
    )
    expect(grownPinned).toHaveLength(1)
    expect(grownPinned[0]?.rule).toBe('portability-core-no-avenlo')
    expect(grownPinned[0]?.line).toBe(3)
    expect(grownPinned[0]?.what).toContain('Cordis extension')

    // Any new Avenlo import/identifier/string in an unpinned core file FAILS immediately
    const unpinned = findCoreAvenloCouplingViolations(
      'packages/core/agent/src/index.ts',
      "import type { Pet } from '@deepseek-ai/dsh-avenlo-pet'\nexport type X = Pet\n",
    )
    expect(unpinned).toHaveLength(1)
    expect(unpinned[0]?.rule).toBe('portability-core-no-avenlo')
    expect(unpinned[0]?.line).toBe(1)
  })

  it('Rule 2: blocks any Avenlo code coupling or new comments in packages/client/ui-primitives/*', () => {
    // Clean primitive passes
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/Button.tsx',
      'export const Button = () => <button />\n',
    )).toEqual([])

    // Pinned JSDoc brand comments pass at <= 2 hits with 0 code hits
    expect(findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/BrandWordmark.tsx',
      '/** Avenlo wordmark. */\n/** Render Avenlo brand. */\nexport const BrandWordmark = () => <svg />\n',
    )).toEqual([])

    // Smuggling code coupling into BrandWordmark FAILS even with <= 2 total hits
    const smuggledCode = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/BrandWordmark.tsx',
      'export const avenloMode = true\n',
    )
    expect(smuggledCode).toHaveLength(1)
    expect(smuggledCode[0]?.rule).toBe('portability-ui-primitives-no-avenlo')

    // Any new coupling in another ui-primitives file FAILS immediately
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

    // Shrinking (removing entries) passes when remaining entries stay strictly anchored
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
    // Bypass 1 (Rule 3): trailing wildcard after pinned subpath (todo-constraints.*)
    const suffixWildcard = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints.*$|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$)/'
    expect(findTsdownClientAvenloViolations(suffixWildcard).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])

    // Bypass 2 (Rule 3): underscore suffix after pinned subpath (todo-constraints_leak$)
    const underscoreLeak = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints_leak$|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$)/'
    expect(findTsdownClientAvenloViolations(underscoreLeak).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])

    // Bypass 3 (Rule 3): unanchored pinned subpath (missing trailing "$" before "|" or ")")
    const unanchoredMid = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$)/'
    expect(findTsdownClientAvenloViolations(unanchoredMid).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])
    const unanchoredEnd = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints)/'
    expect(findTsdownClientAvenloViolations(unanchoredEnd).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])

    // Bypass 4 (Rule 3): group alternation after pinned subpath ((?:$|/secret))
    const altGroupBypass = 'export const INLINE_SAFE = /^(?:@deepseek-ai\\/dsh-avenlo-pet\\/todo-constraints(?:$|\\/secret)|@deepseek-ai\\/dsh-avenlo-memory\\/confirmation-policy$)/'
    expect(findTsdownClientAvenloViolations(altGroupBypass).map(v => v.rule)).toEqual([
      'portability-tsdown-inline-safe-freeze',
    ])

    // Bypass 5 (Rule 1): Unicode/braced-Unicode escapes in core identifiers & imports
    const coreUnicodeIdent = findCoreAvenloCouplingViolations(
      'packages/core/agent/src/index.ts',
      'export const \\u0061venloFlag = true\n',
    )
    expect(coreUnicodeIdent).toHaveLength(1)
    expect(coreUnicodeIdent[0]?.rule).toBe('portability-core-no-avenlo')
    const coreBracedUnicodeImport = findCoreAvenloCouplingViolations(
      'packages/core/agent/src/index.ts',
      "import '@deepseek-ai/dsh-\\u{61}venlo-pet'\n",
    )
    expect(coreBracedUnicodeImport).toHaveLength(1)
    expect(coreBracedUnicodeImport[0]?.rule).toBe('portability-core-no-avenlo')

    // Bypass 6 (Rule 1): hex escape (\x61venlo) in core string literals (both unpinned and pinned ceiling)
    const coreHexString = findCoreAvenloCouplingViolations(
      'packages/core/session/src/known-event-types.ts',
      "export const KNOWN = new Set([\n  'avenlo/tool-deferral',\n  '\\x61venlo/sneaky',\n])\n",
    )
    expect(coreHexString).toHaveLength(1)
    expect(coreHexString[0]?.rule).toBe('portability-core-no-avenlo')
    expect(coreHexString[0]?.line).toBe(3)

    // Bypass 7 (Rule 2): Unicode/hex escapes in ui-primitives identifiers, strings, and imports (incl. BrandWordmark)
    const uiUnicodeIdent = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/BrandWordmark.tsx',
      'export const \\u0061venloMode = true\n',
    )
    expect(uiUnicodeIdent).toHaveLength(1)
    expect(uiUnicodeIdent[0]?.rule).toBe('portability-ui-primitives-no-avenlo')

    const uiHexImport = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/Button.tsx',
      "import { x } from '@deepseek-ai/dsh-\\x61venlo-pet'\nexport { x }\n",
    )
    expect(uiHexImport).toHaveLength(1)
    expect(uiHexImport[0]?.rule).toBe('portability-ui-primitives-no-avenlo')

    const uiBracedString = findUiPrimitivesAvenloCouplingViolations(
      'packages/client/ui-primitives/src/Button.tsx',
      'export const TAG = "\\u{61}venlo-btn"\n',
    )
    expect(uiBracedString).toHaveLength(1)
    expect(uiBracedString[0]?.rule).toBe('portability-ui-primitives-no-avenlo')

    // Bypass 8 (Rule 4): POSIX "." and ".." segments inside @deepseek-ai/<pkg>/... deep imports
    const posixDotImports = findDeepSrcImportViolations(
      'packages/avenlo/memory/src/bypass.ts',
      [
        "import { serialize } from '@deepseek-ai/dsh-llm/./src/serialize.ts'",
        "import { a } from '@deepseek-ai/dsh-llm/foo/../src/serialize.ts'",
        "const b = import('@deepseek-ai/dsh-llm//src/serialize.ts')",
      ].join('\n'),
    )
    expect(posixDotImports).toHaveLength(3)
    expect(posixDotImports.every(v => v.rule === 'portability-no-deep-src-import')).toBe(true)
    expect(posixDotImports.map(v => v.line)).toEqual([1, 2, 3])
  })

  it('Rule 4: blocks new cross-package /src/ deep imports via AST while ignoring JSDoc @module comments', () => {
    // JSDoc @module comment is NOT an import and passes cleanly
    expect(findDeepSrcImportViolations(
      'packages/api/gateway/src/access.ts',
      '/** @module @deepseek-ai/dsh-api-gateway/src/access */\nimport { foo } from "@deepseek-ai/dsh-brand"\nexport { foo }\n',
    )).toEqual([])

    // Pinned desktop file passes at its exact ceiling (1)
    expect(findDeepSrcImportViolations(
      'apps/desktop/src/preload-skydive.ts',
      "import { mountVoiceCloud } from '@deepseek-ai/dsh-client-ui-primitives/src/voice-cloud.ts'\n",
    )).toEqual([])

    // Adding a 2nd deep import to a ceiling-1 desktop file FAILS immediately
    const grownDesktop = findDeepSrcImportViolations(
      'apps/desktop/src/preload-skydive.ts',
      [
        "import { mountVoiceCloud } from '@deepseek-ai/dsh-client-ui-primitives/src/voice-cloud.ts'",
        "import { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/Toast.tsx'",
      ].join('\n'),
    )
    expect(grownDesktop).toHaveLength(1)
    expect(grownDesktop[0]?.rule).toBe('portability-no-deep-src-import')
    expect(grownDesktop[0]?.line).toBe(2)

    // Static import, re-export, dynamic import, require, and import() type in an unpinned file all FAIL
    const allForms = findDeepSrcImportViolations(
      'packages/avenlo/memory/src/bad.ts',
      [
        "import { a } from '@deepseek-ai/dsh-llm/src/message.ts'",
        "export { b } from '@deepseek-ai/dsh-session/src/types.ts'",
        "const c = import('@deepseek-ai/dsh-tools/src/index.ts')",
        "const d = require('@deepseek-ai/dsh-brand/src/index.ts')",
        "type E = import('@deepseek-ai/dsh-core/src/foo.ts').Bar",
      ].join('\n'),
    )
    expect(allForms).toHaveLength(5)
    expect(allForms.every(v => v.rule === 'portability-no-deep-src-import')).toBe(true)
    expect(allForms.map(v => v.line)).toEqual([1, 2, 3, 4, 5])
  })

  it('end-to-end findPortabilityLockViolations passes on clean synthetic repo, fails on each of the 4 injected breaches, and fails closed when files are missing', () => {
    const cleanRoot = createCleanSyntheticWorkspace()
    expect(findPortabilityLockViolations(cleanRoot)).toEqual([])

    // Inject all 4 breaches simultaneously into the synthetic workspace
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
      "import { x } from '@deepseek-ai/dsh-llm/src/internal.ts'\nexport { x }\n",
    )

    const breaches = findPortabilityLockViolations(cleanRoot)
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
})
