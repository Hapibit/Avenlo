/**
 * Repository-level wiring, upstream lock baseline, DeepSeek privacy/telemetry disabled locks,
 * Freefall license integrity, and outer Markdown link checks.
 *
 * Uses the real Cordis YAML parser (`scripts/cordis-yaml.ts`) rather than fragile string search,
 * and enforces fail-closed pinned baselines so deleted lock files never silently waive checks.
 *
 * @module scripts/avenlo-gates/repo-wiring
 */

import { createHash } from 'node:crypto'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, posix, relative, resolve } from 'node:path'
import ts from 'typescript'
import { loadCordisYaml } from '../cordis-yaml.ts'
import { normalizePosix, type AvenloInvariantViolation } from './types.ts'

/** Pinned fail-closed upstream DSH lock baseline (never waived when external lock JSON is absent). */
export const PINNED_DSH_UPSTREAM_LOCK = {
  packageManager: 'pnpm@11.28.5',
  nodeEngines: '^22.19.0 || >=24.0.0',
  licenseSha256: 'EBB4F09972AEE8608BE255DEBAF78451A68E95C290F55C240DEC2ECFA16EA6BE',
} as const

/** Pinned SHA-256 of `packages/avenlo/observation/FREEFALL-LICENSE.txt`. */
export const PINNED_FREEFALL_LICENSE_SHA256 = 'DE6BCE0FE107EA584A82518943C4D7C6F73F752803D55D1FCB18637D11862924'

/** Required DeepSeek login/telemetry rows locked `disabled: true` in `packages/bundle/base/cordis.patch.yml`. */
export const REQUIRED_DISABLED_BASE_ROWS = [
  'session-log-deepseek',
  'deepseek-account',
  'session-telemetry-otel',
  'llm-deepseek-account',
] as const

/** Required DeepSeek login/telemetry/internal rows locked `disabled: true` in `packages/bundle/web-app/cordis.patch.yml`. */
export const REQUIRED_DISABLED_WEB_APP_ROWS = [
  'desktop-product-telemetry',
  'product-analytics',
  'ui-settings-account',
  'account-controller',
  'ui-deepseek-model-label-1017',
  'ui-settings-session-log',
] as const

const REQUIRED_WEB_APP_HOST_PACKAGES = [
  '@deepseek-ai/dsh-avenlo-memory',
  '@deepseek-ai/dsh-avenlo-graph',
  '@deepseek-ai/dsh-avenlo-companion',
  '@deepseek-ai/dsh-avenlo-voice',
  '@deepseek-ai/dsh-avenlo-pet',
  '@deepseek-ai/dsh-avenlo-observation',
  '@deepseek-ai/dsh-avenlo-explain',
  '@deepseek-ai/dsh-avenlo-practice',
  '@deepseek-ai/dsh-avenlo-qq',
] as const

const REQUIRED_WEB_APP_UI_PACKAGES = [
  '@deepseek-ai/dsh-client-ui-avenlo-memory',
  '@deepseek-ai/dsh-client-ui-avenlo-pet',
  '@deepseek-ai/dsh-client-ui-avenlo-graph',
  '@deepseek-ai/dsh-client-ui-avenlo-observation',
  '@deepseek-ai/dsh-client-ui-avenlo-explain',
  '@deepseek-ai/dsh-client-ui-avenlo-support',
] as const

const REQUIRED_KNOWLEDGE_EXPORTS = [
  './cordis.patch.yml',
  './cordis.raglite.patch.yml',
  './raglite',
  './ragflow',
] as const

interface PatchRowSummary {
  readonly id?: string
  readonly name?: string
  readonly disabled?: unknown
}

function collectPatchRows(parsed: unknown, into: PatchRowSummary[] = []): PatchRowSummary[] {
  if (Array.isArray(parsed)) {
    for (const item of parsed) collectPatchRows(item, into)
    return into
  }
  if (typeof parsed !== 'object' || parsed === null) return into
  const rec = parsed as Record<string, unknown>
  if (Array.isArray(rec.insert)) {
    collectPatchRows(rec.insert, into)
  }
  if (typeof rec.id === 'string' || typeof rec.name === 'string') {
    into.push({
      ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
      ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
      ...('disabled' in rec ? { disabled: rec.disabled } : {}),
    })
  }
  return into
}

/**
 * Verify DeepSeek login and outbound telemetry rows remain `disabled: true` in both `base` and
 * `web-app` bundle patches (using real Cordis YAML parsing).
 */
export function findBundlePrivacyLockViolationsFromYaml(
  baseYaml: string,
  webAppYaml: string,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const baseRel = 'packages/bundle/base/cordis.patch.yml'
  const webRel = 'packages/bundle/web-app/cordis.patch.yml'

  const baseRows = collectPatchRows(loadCordisYaml(baseYaml))
  const baseById = new Map<string, PatchRowSummary>()
  for (const row of baseRows) {
    if (row.id !== undefined) baseById.set(row.id, row)
  }

  for (const id of REQUIRED_DISABLED_BASE_ROWS) {
    const row = baseById.get(id)
    if (row === undefined || row.disabled !== true) {
      violations.push({
        file: baseRel,
        line: 1,
        rule: 'bundle-deepseek-disabled',
        what: `base bundle row "${id}" must remain declared with disabled: true (API-key-only / no outbound telemetry)`,
      })
    }
  }

  const webRows = collectPatchRows(loadCordisYaml(webAppYaml))
  const webById = new Map<string, PatchRowSummary>()
  for (const row of webRows) {
    if (row.id !== undefined) webById.set(row.id, row)
  }

  for (const id of REQUIRED_DISABLED_WEB_APP_ROWS) {
    const row = webById.get(id)
    if (row === undefined || row.disabled !== true) {
      violations.push({
        file: webRel,
        line: 1,
        rule: 'bundle-deepseek-disabled',
        what: `web-app bundle row "${id}" must remain declared with disabled: true (no DeepSeek login/telemetry/internal badges)`,
      })
    }
  }

  // Ensure web-app never re-enables any disabled base row.
  for (const id of REQUIRED_DISABLED_BASE_ROWS) {
    const override = webById.get(id)
    if (override !== undefined && override.disabled !== true) {
      violations.push({
        file: webRel,
        line: 1,
        rule: 'bundle-deepseek-disabled',
        what: `web-app bundle must not override base row "${id}" away from disabled: true`,
      })
    }
  }

  return violations
}

/**
 * Verify core kernel & fail-closed upstream lock invariants (`SESSION_FORMAT_VERSION = 4`, untouched
 * `packages/llm/llm/src/message.ts`, pinned `packageManager`/`engines.node`/`LICENSE` SHA-256,
 * plus `FREEFALL-LICENSE.txt` presence & SHA-256).
 */
export function findCoreBaselineViolations(dshRoot: string): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const sessionTypesPath = resolve(dshRoot, 'packages/core/session/src/types.ts')
  const sessionSrc = readFileSync(sessionTypesPath, 'utf8')
  const sessionSf = ts.createSourceFile('packages/core/session/src/types.ts', sessionSrc, ts.ScriptTarget.Latest, true)
  const hasSessionFormatFour = (node: ts.Node): boolean => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'SESSION_FORMAT_VERSION'
      && node.initializer !== undefined
      && ts.isNumericLiteral(node.initializer)
      && node.initializer.text === '4'
    ) {
      return true
    }
    return ts.forEachChild(node, hasSessionFormatFour) === true
  }
  if (!hasSessionFormatFour(sessionSf)) {
    violations.push({
      file: 'packages/core/session/src/types.ts',
      line: 1,
      rule: 'session-format-version-4',
      what: 'SESSION_FORMAT_VERSION must remain locked at 4',
    })
  }

  const messagePath = resolve(dshRoot, 'packages/llm/llm/src/message.ts')
  const messageSrc = readFileSync(messagePath, 'utf8')
  if (messageSrc.includes('avenlo-')) {
    violations.push({
      file: 'packages/llm/llm/src/message.ts',
      line: 1,
      rule: 'core-message-kinds-untouched',
      what: 'packages/llm/llm/src/message.ts must not contain avenlo-* custom source kinds',
    })
  }

  // Always enforce the pinned upstream lock fail-closed; if docs/upstream/dsh-source.json exists, also verify against it.
  const outerRoot = resolve(dshRoot, '..')
  const lockPath = resolve(outerRoot, 'docs/upstream/dsh-source.json')
  const externalLock = existsSync(lockPath)
    ? JSON.parse(readFileSync(lockPath, 'utf8')) as {
      readonly packageManager?: string
      readonly nodeEngines?: string
      readonly licenseSha256?: string
    }
    : undefined

  const expectedPkgMgr = externalLock?.packageManager ?? PINNED_DSH_UPSTREAM_LOCK.packageManager
  const expectedEngines = externalLock?.nodeEngines ?? PINNED_DSH_UPSTREAM_LOCK.nodeEngines
  const expectedLicenseSha = externalLock?.licenseSha256 ?? PINNED_DSH_UPSTREAM_LOCK.licenseSha256

  const pkg = JSON.parse(readFileSync(resolve(dshRoot, 'package.json'), 'utf8')) as {
    readonly packageManager?: string
    readonly engines?: { readonly node?: string }
  }
  if (pkg.packageManager !== expectedPkgMgr) {
    violations.push({
      file: 'package.json',
      line: 1,
      rule: 'upstream-lock-package-manager',
      what: `packageManager "${pkg.packageManager ?? ''}" does not match pinned upstream lock "${expectedPkgMgr}"`,
    })
  }
  if (pkg.engines?.node !== expectedEngines) {
    violations.push({
      file: 'package.json',
      line: 1,
      rule: 'upstream-lock-node-engines',
      what: `engines.node "${pkg.engines?.node ?? ''}" does not match pinned upstream lock "${expectedEngines}"`,
    })
  }
  const licensePath = resolve(dshRoot, 'LICENSE')
  if (!existsSync(licensePath)) {
    violations.push({
      file: 'LICENSE',
      line: 1,
      rule: 'upstream-lock-license-sha256',
      what: 'dsh/LICENSE is missing (fail-closed upstream lock violation)',
    })
  } else {
    const actual = createHash('sha256').update(readFileSync(licensePath)).digest('hex').toUpperCase()
    if (actual !== expectedLicenseSha.toUpperCase()) {
      violations.push({
        file: 'LICENSE',
        line: 1,
        rule: 'upstream-lock-license-sha256',
        what: `dsh/LICENSE SHA-256 ${actual} does not match pinned upstream lock ${expectedLicenseSha}`,
      })
    }
  }

  // Enforce physical presence & integrity of Freefall license in observation package.
  const freefallRel = 'packages/avenlo/observation/FREEFALL-LICENSE.txt'
  const freefallAbs = resolve(dshRoot, freefallRel)
  if (!existsSync(freefallAbs)) {
    violations.push({
      file: freefallRel,
      line: 1,
      rule: 'freefall-license-present',
      what: 'packages/avenlo/observation/FREEFALL-LICENSE.txt must remain present in the observation package',
    })
  } else {
    const buf = readFileSync(freefallAbs)
    const sha = createHash('sha256').update(buf).digest('hex').toUpperCase()
    if (buf.length === 0 || sha !== PINNED_FREEFALL_LICENSE_SHA256) {
      violations.push({
        file: freefallRel,
        line: 1,
        rule: 'freefall-license-present',
        what: `packages/avenlo/observation/FREEFALL-LICENSE.txt is empty or modified (SHA-256 ${sha}, expected ${PINNED_FREEFALL_LICENSE_SHA256})`,
      })
    }
  }

  return violations
}

/** Verify web-app bundle wiring, DeepSeek disabled locks, and standalone knowledge plugin isolation. */
export function findBundleWiringViolations(dshRoot: string): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const basePatchRel = 'packages/bundle/base/cordis.patch.yml'
  const webAppPatchRel = 'packages/bundle/web-app/cordis.patch.yml'
  const basePatch = readFileSync(resolve(dshRoot, basePatchRel), 'utf8')
  const webAppPatch = readFileSync(resolve(dshRoot, webAppPatchRel), 'utf8')

  violations.push(...findBundlePrivacyLockViolationsFromYaml(basePatch, webAppPatch))

  const webAppRows = collectPatchRows(loadCordisYaml(webAppPatch))
  const mountedNames = new Set(
    webAppRows.filter(row => row.disabled !== true && row.name !== undefined).map(row => row.name as string),
  )
  const anyMentionedNames = new Set(
    webAppRows.filter(row => row.name !== undefined).map(row => row.name as string),
  )

  for (const pkg of [...REQUIRED_WEB_APP_HOST_PACKAGES, ...REQUIRED_WEB_APP_UI_PACKAGES]) {
    if (!mountedNames.has(pkg)) {
      violations.push({
        file: webAppPatchRel,
        line: 1,
        rule: 'web-app-bundle-wiring',
        what: `missing required active Avenlo bundle entry "${pkg}"`,
      })
    }
  }
  if (!mountedNames.has('@deepseek-ai/dsh-avenlo-explain/tool-deferral')) {
    violations.push({
      file: webAppPatchRel,
      line: 1,
      rule: 'tool-deferral-bundle-wiring',
      what: 'web-app cordis.patch.yml must mount "@deepseek-ai/dsh-avenlo-explain/tool-deferral" to preserve Turn-1 schema deferral',
    })
  }

  const explainPkgRel = 'packages/avenlo/explain/package.json'
  const explainPkg = JSON.parse(readFileSync(resolve(dshRoot, explainPkgRel), 'utf8')) as {
    readonly exports?: Readonly<Record<string, unknown>>
  }
  if (explainPkg.exports === undefined || !('./tool-deferral' in explainPkg.exports)) {
    violations.push({
      file: explainPkgRel,
      line: 1,
      rule: 'tool-deferral-bundle-wiring',
      what: 'packages/avenlo/explain/package.json must export "./tool-deferral"',
    })
  }

  const tsconfigBaseRel = 'tsconfig.base.json'
  const tsconfigBase = readFileSync(resolve(dshRoot, tsconfigBaseRel), 'utf8')
  if (!tsconfigBase.includes('"@deepseek-ai/dsh-avenlo-explain/tool-deferral"')) {
    violations.push({
      file: tsconfigBaseRel,
      line: 1,
      rule: 'tool-deferral-bundle-wiring',
      what: 'tsconfig.base.json must map "@deepseek-ai/dsh-avenlo-explain/tool-deferral"',
    })
  }

  if (anyMentionedNames.has('@deepseek-ai/dsh-avenlo-knowledge') || anyMentionedNames.has('@deepseek-ai/dsh-client-ui-avenlo-knowledge')) {
    violations.push({
      file: webAppPatchRel,
      line: 1,
      rule: 'knowledge-standalone-wiring',
      what: 'knowledge plugins must stay isolated in packages/avenlo/knowledge/cordis.patch.yml, not web-app/cordis.patch.yml',
    })
  }

  const kbPatchRel = 'packages/avenlo/knowledge/cordis.patch.yml'
  const kbRows = collectPatchRows(loadCordisYaml(readFileSync(resolve(dshRoot, kbPatchRel), 'utf8')))
  const kbNames = new Set(kbRows.filter(row => row.disabled !== true && row.name !== undefined).map(row => row.name as string))
  for (const required of ['@deepseek-ai/dsh-avenlo-knowledge/raglite', '@deepseek-ai/dsh-client-ui-avenlo-knowledge']) {
    if (!kbNames.has(required)) {
      violations.push({
        file: kbPatchRel,
        line: 1,
        rule: 'knowledge-patch-wiring',
        what: `packages/avenlo/knowledge/cordis.patch.yml must mount "${required}"`,
      })
    }
  }

  const kbPkgRel = 'packages/avenlo/knowledge/package.json'
  const kbPkg = JSON.parse(readFileSync(resolve(dshRoot, kbPkgRel), 'utf8')) as {
    readonly exports?: Readonly<Record<string, unknown>>
  }
  for (const exp of REQUIRED_KNOWLEDGE_EXPORTS) {
    if (kbPkg.exports === undefined || !(exp in kbPkg.exports)) {
      violations.push({
        file: kbPkgRel,
        line: 1,
        rule: 'knowledge-package-exports',
        what: `packages/avenlo/knowledge/package.json must export "${exp}"`,
      })
    }
  }

  return violations
}

/**
 * Verify all relative Markdown links in outer Avenlo docs resolve to existing paths and do not
 * point into gitignored build artifacts (`.artifacts/`, `.artifacts-local/`).
 */
export function findOuterMarkdownLinkViolations(outerRoot: string): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const mdFiles = [
    ...globSync('*.md', { cwd: outerRoot }),
    ...globSync('docs/**/*.md', { cwd: outerRoot }),
  ].map(normalizePosix)

  const linkRegex = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g
  for (const relFile of mdFiles) {
    const absFile = resolve(outerRoot, relFile)
    const content = readFileSync(absFile, 'utf8')
    const lines = content.split(/\r?\n/)
    let inFence = false
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ''
      if (/^\s*```/.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      for (const match of line.matchAll(linkRegex)) {
        const rawTarget = (match[1] ?? '').trim().split(/\s+/)[0] ?? ''
        if (
          rawTarget.length === 0
          || rawTarget.startsWith('#')
          || /^[a-z][a-z0-9+.-]*:/i.test(rawTarget)
        ) {
          continue
        }
        const pathOnly = rawTarget.split('#')[0] ?? ''
        if (pathOnly.length === 0) continue
        const resolved = resolve(dirname(absFile), pathOnly)
        const relFromOuter = normalizePosix(relative(outerRoot, resolved))
        if (relFromOuter.startsWith('.artifacts/') || relFromOuter === '.artifacts' || relFromOuter.startsWith('.artifacts-local/')) {
          violations.push({
            file: `../${relFile}`,
            line: i + 1,
            rule: 'outer-doc-no-artifact-links',
            what: `markdown link targets gitignored artifact path "${rawTarget}"`,
          })
          continue
        }
        if (!existsSync(resolved)) {
          violations.push({
            file: `../${relFile}`,
            line: i + 1,
            rule: 'outer-doc-broken-link',
            what: `broken relative markdown link "${rawTarget}" (resolved "${posix.normalize(relFromOuter)}")`,
          })
        }
      }
    }
  }

  return violations
}
