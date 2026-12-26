/**
 * Repository-level wiring, upstream lock baseline, no-nested-dsh-git check, 3-end DeepSeek
 * privacy/telemetry disabled locks, static tool-freeze check, Freefall license integrity,
 * and outer Markdown link checks.
 *
 * Uses the real Cordis YAML parser (`scripts/cordis-yaml.ts`) and merges `web-app` bundle
 * patches in exact `dsh.bundle.patch` order (last-write-wins by `id`).
 *
 * @module scripts/avenlo-gates/repo-wiring
 */

import { createHash } from 'node:crypto'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, posix, relative, resolve } from 'node:path'
import ts from 'typescript'
import { loadCordisYaml } from '../cordis-yaml.ts'
import {
  normalizePosix,
  type AvenloInvariantViolation,
  type AvenloUpgradeWave,
} from './types.ts'

/** Pinned fail-closed upstream DSH lock baseline (never waived when external lock JSON is absent). */
export const PINNED_DSH_UPSTREAM_LOCK = {
  packageManager: 'pnpm@11.28.5',
  nodeEngines: '^24.22.3 || >=26.13.1',
  licenseSha256: 'EBB4F09972AEE8608BE255DEBAF78451A68E95C290F55C240DEC2ECFA16EA6BE',
} as const

/** Pinned SHA-256 of `packages/avenlo/observation/FREEFALL-LICENSE.txt`. */
export const PINNED_FREEFALL_LICENSE_SHA256 = 'DE6BCE0FE107EA584A82518943C4D7C6F73F752803D55D1FCB18637D11862924'

/** Required DeepSeek login/telemetry/web rows locked `disabled: true` in `packages/bundle/base/cordis.patch.yml`. */
export const REQUIRED_DISABLED_BASE_ROWS = [
  'session-log-deepseek',
  'deepseek-account',
  'session-telemetry-otel',
  'llm-deepseek-account',
  'plugin-package-inventory-deepseek',
  'cli-account',
  'deepseek-llm-api-extensions',
  'web-search-deepseek',
  'web-deepseek-api',
  'command-feedback',
] as const

/** Required rows locked `disabled: true` in merged `packages/bundle/web-app` patches (ending in `avenlo.patch.yml`). */
export const REQUIRED_DISABLED_WEB_APP_ROWS = [
  'desktop-product-telemetry',
  'product-analytics',
  'ui-settings-account',
  'ui-account-notifications',
  'ui-settings-session-log',
  'deepseek-chat-import',
  'mcp-account',
  'ui-connector-account',
  'ui-cua',
  'cua-runtime',
  'ui-brand-official',
  'message-feedback',
  'ui-message-feedback',
  'plugin-recommendations',
  'client-ui-plugin-recommendations',
  'creation-recommendations',
  'client-ui-creation-recommendations',
  'action-cards',
  'client-ui-action-cards',
] as const

/** Required DeepSeek rows locked `disabled: true` in `packages/bundle/sdk-minimal/cordis.patch.yml`. */
export const REQUIRED_DISABLED_SDK_MINIMAL_ROWS = [
  'deepseek-llm-api-extensions',
  'session-log-deepseek',
  'plugin-package-inventory-deepseek',
] as const

/** Required rows locked `disabled: true` in `apps/desktop-host/cordis.patch.yml`. */
export const REQUIRED_DISABLED_DESKTOP_HOST_ROWS = [
  'remote-config',
] as const

/**
 * Blocked DeepSeek account, telemetry, CUA, official-brand, recommendation, feedback, and
 * remote-config package names that must never remain active under any renamed `id` or nested group.
 */
export const REQUIRED_DISABLED_PACKAGE_NAMES = [
  '@deepseek-ai/dsh-session-log-deepseek',
  '@deepseek-ai/dsh-deepseek-account',
  '@deepseek-ai/dsh-session-telemetry-otel',
  '@deepseek-ai/dsh-llm-deepseek-account',
  '@deepseek-ai/dsh-plugin-package-inventory-deepseek',
  '@deepseek-ai/dsh-cli-account',
  '@deepseek-ai/dsh-deepseek-llm-api-extensions',
  '@deepseek-ai/dsh-web-search-deepseek',
  '@deepseek-ai/dsh-web-deepseek-api',
  '@deepseek-ai/dsh-command-feedback',
  '@deepseek-ai/dsh-host-product-telemetry-otel',
  '@deepseek-ai/dsh-client-product-analytics',
  '@deepseek-ai/dsh-client-ui-settings-account',
  '@deepseek-ai/dsh-client-ui-account-notifications',
  '@deepseek-ai/dsh-client-ui-settings-session-log',
  '@deepseek-ai/dsh-deepseek-chat-import',
  '@deepseek-ai/dsh-mcp-account',
  '@deepseek-ai/dsh-client-ui-connector-account',
  '@deepseek-ai/dsh-cua',
  '@deepseek-ai/dsh-cua/runtime-group',
  '@deepseek-ai/dsh-cua-windows',
  '@deepseek-ai/dsh-cua-macos',
  '@deepseek-ai/dsh-computer-use',
  '@deepseek-ai/dsh-frame-forwarding',
  '@deepseek-ai/dsh-app-cast',
  '@deepseek-ai/dsh-cua-animations',
  '@deepseek-ai/dsh-client-ui-brand-official',
  '@deepseek-ai/dsh-message-feedback',
  '@deepseek-ai/dsh-client-ui-message-feedback',
  '@deepseek-ai/dsh-plugin-recommendations',
  '@deepseek-ai/dsh-client-ui-plugin-recommendations',
  '@deepseek-ai/dsh-creation-recommendations',
  '@deepseek-ai/dsh-client-ui-creation-recommendations',
  '@deepseek-ai/dsh-action-cards',
  '@deepseek-ai/dsh-client-ui-action-cards',
  '@deepseek-ai/dsh-remote-config',
] as const

const BLOCKED_BASE_ID_SET: ReadonlySet<string> = new Set(REQUIRED_DISABLED_BASE_ROWS)
const BLOCKED_WEB_APP_ID_SET: ReadonlySet<string> = new Set([
  ...REQUIRED_DISABLED_BASE_ROWS,
  ...REQUIRED_DISABLED_WEB_APP_ROWS,
])
const BLOCKED_SDK_MINIMAL_ID_SET: ReadonlySet<string> = new Set(REQUIRED_DISABLED_SDK_MINIMAL_ROWS)
const BLOCKED_DESKTOP_HOST_ID_SET: ReadonlySet<string> = new Set(REQUIRED_DISABLED_DESKTOP_HOST_ROWS)

/** Wave 0 / Wave 1 required active host packages mounted in `web-app` overlays. */
export const REQUIRED_WAVE0_HOST_PACKAGES = [
  '@deepseek-ai/dsh-plugin-state',
] as const

/** Wave 0 / Wave 1 required active UI packages mounted in `web-app` overlays. */
export const REQUIRED_WAVE0_UI_PACKAGES = [
  '@deepseek-ai/dsh-client-ui-avenlo-kit',
  '@deepseek-ai/dsh-client-ui-avenlo-brand',
  '@deepseek-ai/dsh-client-ui-avenlo-support',
] as const

/** Wave 2 required active host packages mounted in `web-app` overlays (knowledge stays standalone). */
export const REQUIRED_WAVE2_HOST_PACKAGES = [
  ...REQUIRED_WAVE0_HOST_PACKAGES,
  '@deepseek-ai/dsh-avenlo-memory',
  '@deepseek-ai/dsh-avenlo-graph',
  '@deepseek-ai/dsh-avenlo-companion',
  '@deepseek-ai/dsh-avenlo-explain',
] as const

/** Wave 2 required active UI packages mounted in `web-app` overlays (ui-avenlo-knowledge stays standalone). */
export const REQUIRED_WAVE2_UI_PACKAGES = [
  ...REQUIRED_WAVE0_UI_PACKAGES,
  '@deepseek-ai/dsh-client-ui-avenlo-memory',
  '@deepseek-ai/dsh-client-ui-avenlo-graph',
  '@deepseek-ai/dsh-client-ui-avenlo-explain',
] as const

/** Full Wave 3 active host packages mounted in `web-app` overlays (knowledge stays standalone). */
export const REQUIRED_WEB_APP_HOST_PACKAGES = [
  ...REQUIRED_WAVE2_HOST_PACKAGES,
  '@deepseek-ai/dsh-avenlo-voice',
  '@deepseek-ai/dsh-avenlo-pet',
  '@deepseek-ai/dsh-avenlo-observation',
  '@deepseek-ai/dsh-avenlo-qq',
] as const

/** Full Wave 3 active UI packages mounted in `web-app` overlays (ui-avenlo-knowledge stays standalone). */
export const REQUIRED_WEB_APP_UI_PACKAGES = [
  ...REQUIRED_WAVE2_UI_PACKAGES,
  '@deepseek-ai/dsh-client-ui-avenlo-pet',
  '@deepseek-ai/dsh-client-ui-avenlo-observation',
] as const

const REQUIRED_KNOWLEDGE_EXPORTS = [
  './cordis.patch.yml',
  './cordis.raglite.patch.yml',
  './raglite',
  './ragflow',
] as const

// Constructed without embedding the retired dynamic-loader slug verbatim in source text.
const RETIRED_DYNAMIC_TOOL_SLUG = ['tool', 'deferral'].join('-')
const RETIRED_DYNAMIC_TOOL_ROW_ID = `avenlo-${RETIRED_DYNAMIC_TOOL_SLUG}`
const RETIRED_DYNAMIC_TOOL_EXPORT = `./${RETIRED_DYNAMIC_TOOL_SLUG}`
const RETIRED_DYNAMIC_TOOL_SPECIFIER = `@deepseek-ai/dsh-avenlo-explain/${RETIRED_DYNAMIC_TOOL_SLUG}`

interface PatchRowSummary {
  readonly id?: string
  readonly name?: string
  readonly disabled?: unknown
  readonly hasDisabled: boolean
  readonly config?: unknown
  readonly hasConfig: boolean
  readonly isGroup: boolean
  readonly hasGroup: boolean
}

function pickDisabledFields(row: PatchRowSummary, prev: PatchRowSummary): { readonly disabled?: unknown; readonly hasDisabled: boolean } {
  if (row.hasDisabled) return { disabled: row.disabled, hasDisabled: true }
  if (prev.hasDisabled) return { disabled: prev.disabled, hasDisabled: true }
  return { hasDisabled: false }
}

function pickConfigFields(row: PatchRowSummary, prev: PatchRowSummary): { readonly config?: unknown; readonly hasConfig: boolean } {
  if (row.hasConfig) return { config: row.config, hasConfig: true }
  if (prev.hasConfig) return { config: prev.config, hasConfig: true }
  return { hasConfig: false }
}

function isGroupPluginName(name: string | undefined): boolean {
  return name === 'cordis:group'
    || name === '@deepseek-ai/cordis-plugin-group'
    || name === '@deepseek-ai/dsh-cua/runtime-group'
}

function rowFromRecord(rec: Record<string, unknown>): PatchRowSummary | undefined {
  if (typeof rec.id !== 'string' && typeof rec.name !== 'string') return undefined
  const name = typeof rec.name === 'string' ? rec.name : undefined
  const isGroupName = isGroupPluginName(name)
  return {
    ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...('disabled' in rec ? { disabled: rec.disabled } : {}),
    hasDisabled: 'disabled' in rec,
    ...('config' in rec ? { config: rec.config } : {}),
    hasConfig: 'config' in rec,
    isGroup: rec.group === true || isGroupName,
    hasGroup: 'group' in rec || isGroupName,
  }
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
  const summary = rowFromRecord(rec)
  if (summary !== undefined) {
    into.push(summary)
  }
  return into
}

function expandNestedRows(roots: readonly PatchRowSummary[], activeOnly: boolean): PatchRowSummary[] {
  const out: PatchRowSummary[] = []
  const visitRow = (row: PatchRowSummary): void => {
    if (activeOnly && row.disabled === true && !row.isGroup) return
    if (!(activeOnly && row.disabled === true)) out.push(row)
    if (row.isGroup && Array.isArray(row.config)) {
      visitArray(row.config)
    }
    if (typeof row.config === 'object' && row.config !== null && !Array.isArray(row.config)) {
      const plugins = (row.config as Record<string, unknown>).plugins
      if (Array.isArray(plugins)) visitArray(plugins)
    }
  }
  const visitArray = (items: readonly unknown[]): void => {
    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue
      const rec = item as Record<string, unknown>
      const child = rowFromRecord(rec)
      if (child !== undefined) {
        visitRow(child)
        continue
      }
      if (Array.isArray(rec.insert)) visitArray(rec.insert)
      if (Array.isArray(rec.config)) visitArray(rec.config)
    }
  }
  for (const root of roots) visitRow(root)
  return out
}

interface MergedPatchState {
  readonly byId: ReadonlyMap<string, PatchRowSummary>
  readonly anonymousRows: readonly PatchRowSummary[]
  readonly allActiveRows: readonly PatchRowSummary[]
  readonly allMentionedRows: readonly PatchRowSummary[]
}

/**
 * Merge one or more Cordis patch YAML texts in declared overlay order with last-write-wins by `id`.
 * When a later overlay overrides only `disabled` or `config` on an existing `id`, `name` and
 * `group` metadata are preserved.
 */
function mergePatchYamls(yamls: readonly string[]): MergedPatchState {
  const byId = new Map<string, PatchRowSummary>()
  const anonymousRows: PatchRowSummary[] = []

  for (const yamlText of yamls) {
    const rows = collectPatchRows(loadCordisYaml(yamlText))
    for (const row of rows) {
      if (row.id === undefined) {
        anonymousRows.push(row)
        continue
      }
      const prev = byId.get(row.id)
      if (prev === undefined) {
        byId.set(row.id, row)
      } else {
        const mergedName = row.name ?? prev.name
        const isMergedGroupName = isGroupPluginName(mergedName)
        byId.set(row.id, {
          id: row.id,
          ...(mergedName !== undefined ? { name: mergedName } : {}),
          ...pickDisabledFields(row, prev),
          ...pickConfigFields(row, prev),
          isGroup: isMergedGroupName || (row.hasGroup ? row.isGroup : prev.isGroup),
          hasGroup: row.hasGroup || prev.hasGroup || isMergedGroupName,
        })
      }
    }
  }

  const mergedRoots = [...byId.values(), ...anonymousRows]
  const allMentionedRows = expandNestedRows(mergedRoots, false)
  const allActiveRows = expandNestedRows(mergedRoots, true)
  return { byId, anonymousRows, allActiveRows, allMentionedRows }
}

function checkAuxRows(fileRel: string, state: MergedPatchState, requireTopLevel: boolean, violations: AvenloInvariantViolation[]): void {
  const top = state.byId.get('auxiliary-model')
  if (requireTopLevel && !hasEmptyCandidatesConfig(top)) {
    violations.push({ file: fileRel, line: 1, rule: 'bundle-auxiliary-model-empty-candidates', what: `${fileRel} row "auxiliary-model" must configure config.candidates: [] to prevent hidden default route calls` })
  }
  for (const row of state.allActiveRows) {
    if ((row.id === 'auxiliary-model' || row.name === '@deepseek-ai/dsh-auxiliary-model') && !(requireTopLevel && row === top) && !hasEmptyCandidatesConfig(row)) {
      violations.push({ file: fileRel, line: 1, rule: 'bundle-auxiliary-model-empty-candidates', what: `${fileRel} active row "${row.id ?? '<anonymous>'}" must configure config.candidates: [] to prevent hidden default route calls` })
    }
  }
}
function hasEmptyCandidatesConfig(row: PatchRowSummary | undefined): boolean {
  if (row === undefined || typeof row.config !== 'object' || row.config === null) return false
  const candidates = (row.config as Record<string, unknown>).candidates
  return Array.isArray(candidates) && candidates.length === 0
}

function isBlockedPackageName(name: string | undefined): boolean {
  return name !== undefined
    && REQUIRED_DISABLED_PACKAGE_NAMES.some(blocked => name === blocked || name.startsWith(`${blocked}/`))
}

function checkBundleDisabledLocks(
  fileRel: string,
  state: MergedPatchState,
  requiredDisabledIds: readonly string[],
  blockedIds: ReadonlySet<string>,
  detail: string,
  violations: AvenloInvariantViolation[],
): void {
  const reportedTopLevel = new Set<string>()
  for (const id of requiredDisabledIds) {
    const row = state.byId.get(id)
    if (row === undefined || row.disabled !== true) {
      reportedTopLevel.add(id)
      violations.push({ file: fileRel, line: 1, rule: 'bundle-deepseek-disabled', what: `bundle row "${id}" must remain declared with disabled: true (${detail})` })
    } else if (row.isGroup && (!Array.isArray(row.config) || row.config.length > 0)) {
      reportedTopLevel.add(id)
      violations.push({ file: fileRel, line: 1, rule: 'bundle-deepseek-disabled', what: `group row "${id}" must clear config: [] (Cordis ignores disabled: true when group: true)` })
    }
  }
  for (const row of state.allActiveRows) {
    const isTopLevelReported = row.id !== undefined && reportedTopLevel.has(row.id) && row === state.byId.get(row.id)
    if (isTopLevelReported) continue
    if (row.id !== undefined && blockedIds.has(row.id)) {
      violations.push({ file: fileRel, line: 1, rule: 'bundle-deepseek-disabled', what: `active row "${row.id}" (including inside group/preset overlays) must remain disabled: true` })
      continue
    }
    if (isBlockedPackageName(row.name)) {
      violations.push({ file: fileRel, line: 1, rule: 'bundle-deepseek-disabled', what: `active row "${row.id ?? '<anonymous>'}" mounts blocked package "${row.name ?? ''}" (renaming id or nesting inside group: true cannot bypass privacy locks)` })
    }
  }
}

/**
 * Verify privacy locks, `deepseek-auth` availability, merged `auxiliary-model` `candidates: []`,
 * blocked package names (even under renamed IDs or nested `group: true` / preset `plugins`), and
 * static tool-freeze across `base`, merged `web-app` patches, optional `sdk-minimal`, and optional
 * `apps/desktop-host` YAML using the real Cordis YAML parser.
 */
export function findBundlePrivacyLockViolationsFromYaml(
  baseYaml: string,
  webAppYaml: string | readonly string[],
  sdkMinimalYaml?: string,
  desktopHostYaml?: string,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const baseRel = 'packages/bundle/base/cordis.patch.yml'
  const webRel = 'packages/bundle/web-app/avenlo.patch.yml'
  const sdkRel = 'packages/bundle/sdk-minimal/cordis.patch.yml'
  const desktopHostRel = 'apps/desktop-host/cordis.patch.yml'

  const baseState = mergePatchYamls([baseYaml])
  checkBundleDisabledLocks(baseRel, baseState, REQUIRED_DISABLED_BASE_ROWS, BLOCKED_BASE_ID_SET, 'API-key-only / no outbound telemetry', violations)

  const baseAuth = baseState.byId.get('deepseek-auth')
  if (baseAuth === undefined || baseAuth.disabled === true) {
    violations.push({
      file: baseRel,
      line: 1,
      rule: 'bundle-deepseek-auth-enabled',
      what: 'base bundle row "deepseek-auth" must remain declared and NOT disabled so DEEPSEEK_API_KEY works without account sign-in',
    })
  }

  const webState = mergePatchYamls(typeof webAppYaml === 'string' ? [webAppYaml] : webAppYaml)
  checkAuxRows(baseRel, baseState, true, violations)
  checkAuxRows(webRel, webState, false, violations)

  checkBundleDisabledLocks(webRel, webState, REQUIRED_DISABLED_WEB_APP_ROWS, BLOCKED_WEB_APP_ID_SET, 'no DeepSeek login/telemetry/CUA/official-brand/feedback/recommendations', violations)

  const webAuth = webState.byId.get('deepseek-auth')
  if (webAuth !== undefined && webAuth.disabled === true) {
    violations.push({
      file: webRel,
      line: 1,
      rule: 'bundle-deepseek-auth-enabled',
      what: 'web-app bundle must not disable base row "deepseek-auth"',
    })
  }

  for (const row of webState.allActiveRows) {
    if (row.id === RETIRED_DYNAMIC_TOOL_ROW_ID || row.name === RETIRED_DYNAMIC_TOOL_SPECIFIER) {
      violations.push({
        file: webRel,
        line: 1,
        rule: 'static-tool-freeze',
        what: `web-app bundle must never mount "${row.id ?? row.name ?? RETIRED_DYNAMIC_TOOL_ROW_ID}"; tool tables are statically frozen per preset at agent creation for KV-Cache stability`,
      })
    }
  }

  if (sdkMinimalYaml !== undefined) {
    const sdkState = mergePatchYamls([sdkMinimalYaml])
    checkAuxRows(sdkRel, sdkState, false, violations)
    checkBundleDisabledLocks(sdkRel, sdkState, REQUIRED_DISABLED_SDK_MINIMAL_ROWS, BLOCKED_SDK_MINIMAL_ID_SET, 'sdk-minimal privacy lock', violations)
    const sdkAuth = sdkState.byId.get('deepseek-auth')
    if (sdkAuth === undefined || sdkAuth.disabled === true) {
      violations.push({
        file: sdkRel,
        line: 1,
        rule: 'bundle-deepseek-auth-enabled',
        what: 'sdk-minimal bundle row "deepseek-auth" must remain declared and NOT disabled',
      })
    }
  }

  if (desktopHostYaml !== undefined) {
    const desktopHostState = mergePatchYamls([desktopHostYaml])
    checkAuxRows(desktopHostRel, desktopHostState, false, violations)
    checkBundleDisabledLocks(desktopHostRel, desktopHostState, REQUIRED_DISABLED_DESKTOP_HOST_ROWS, BLOCKED_DESKTOP_HOST_ID_SET, 'no remote-config polling', violations)
  }

  return violations
}

/** Fail closed if a nested `dsh/.git` directory or file exists. */
export function findNestedDshGitViolations(dshRoot: string): AvenloInvariantViolation[] {
  if (!existsSync(resolve(dshRoot, '.git'))) return []
  return [{
    file: '.git',
    line: 1,
    rule: 'no-nested-dsh-git',
    what: 'nested dsh/.git must not exist; dsh/ must be tracked directly inside the outer Avenlo repository',
  }]
}

/**
 * Verify core kernel & fail-closed upstream lock invariants:
 * - `!existsSync('dsh/.git')` (`no-nested-dsh-git`)
 * - `SESSION_FORMAT_VERSION = 4`
 * - untouched `packages/llm/llm/src/message.ts`
 * - pinned `packageManager` / `engines.node` / `LICENSE` SHA-256
 * - `FREEFALL-LICENSE.txt` presence & SHA-256 (Wave 3)
 */
export function findCoreBaselineViolations(
  dshRoot: string,
  options: { readonly wave?: AvenloUpgradeWave } = {},
): AvenloInvariantViolation[] {
  const wave: AvenloUpgradeWave = options.wave ?? 3
  const violations: AvenloInvariantViolation[] = []

  violations.push(...findNestedDshGitViolations(dshRoot))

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

  const expectedPkgMgr = PINNED_DSH_UPSTREAM_LOCK.packageManager
  const expectedEngines = PINNED_DSH_UPSTREAM_LOCK.nodeEngines
  const expectedLicenseSha = PINNED_DSH_UPSTREAM_LOCK.licenseSha256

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

  if (wave >= 3) {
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
  }

  return violations
}

function readWebAppPatchList(dshRoot: string): {
  readonly patchRelPaths: readonly string[]
  readonly violations: AvenloInvariantViolation[]
} {
  const pkgRel = 'packages/bundle/web-app/package.json'
  const pkgAbs = resolve(dshRoot, pkgRel)
  const violations: AvenloInvariantViolation[] = []
  if (!existsSync(pkgAbs)) {
    return {
      patchRelPaths: [],
      violations: [{
        file: pkgRel,
        line: 1,
        rule: 'web-app-bundle-wiring',
        what: 'packages/bundle/web-app/package.json is missing',
      }],
    }
  }
  const pkg = JSON.parse(readFileSync(pkgAbs, 'utf8')) as {
    readonly dsh?: { readonly bundle?: { readonly patch?: string | readonly string[] } }
  }
  const rawPatch = pkg.dsh?.bundle?.patch
  let list: string[] = []
  if (typeof rawPatch === 'string') {
    list = [rawPatch]
  } else if (Array.isArray(rawPatch)) {
    list = rawPatch.filter((item): item is string => typeof item === 'string')
  }

  if (list.length === 0 || list[list.length - 1] !== './avenlo.patch.yml') {
    violations.push({
      file: pkgRel,
      line: 1,
      rule: 'web-app-avenlo-patch-order',
      what: 'packages/bundle/web-app/package.json dsh.bundle.patch must end with "./avenlo.patch.yml" (after cua.patch.yml and all presets/*.patch.yml)',
    })
  }

  const patchRelPaths: string[] = []
  for (const entry of list) {
    const clean = entry.replace(/^\.\//u, '')
    const rel = `packages/bundle/web-app/${clean}`
    if (!existsSync(resolve(dshRoot, rel))) {
      violations.push({
        file: rel,
        line: 1,
        rule: 'web-app-bundle-wiring',
        what: `declared web-app patch "${entry}" does not exist on disk`,
      })
    } else {
      patchRelPaths.push(rel)
    }
  }
  return { patchRelPaths, violations }
}

function requiredPackagesForWave(wave: AvenloUpgradeWave): readonly string[] {
  if (wave <= 1) return [...REQUIRED_WAVE0_HOST_PACKAGES, ...REQUIRED_WAVE0_UI_PACKAGES]
  if (wave === 2) return [...REQUIRED_WAVE2_HOST_PACKAGES, ...REQUIRED_WAVE2_UI_PACKAGES]
  return [...REQUIRED_WEB_APP_HOST_PACKAGES, ...REQUIRED_WEB_APP_UI_PACKAGES]
}

/**
 * Verify 3-end bundle privacy locks, static tool-freeze, wave-scoped web-app Avenlo wiring,
 * and standalone knowledge plugin isolation.
 */
export function findBundleWiringViolations(
  dshRoot: string,
  options: { readonly wave?: AvenloUpgradeWave } = {},
): AvenloInvariantViolation[] {
  const wave: AvenloUpgradeWave = options.wave ?? 3
  const violations: AvenloInvariantViolation[] = []

  const basePatchRel = 'packages/bundle/base/cordis.patch.yml'
  const sdkPatchRel = 'packages/bundle/sdk-minimal/cordis.patch.yml'
  const desktopHostPatchRel = 'apps/desktop-host/cordis.patch.yml'
  const basePatch = readFileSync(resolve(dshRoot, basePatchRel), 'utf8')
  const sdkPatch = existsSync(resolve(dshRoot, sdkPatchRel))
    ? readFileSync(resolve(dshRoot, sdkPatchRel), 'utf8')
    : undefined
  const desktopHostPatch = existsSync(resolve(dshRoot, desktopHostPatchRel))
    ? readFileSync(resolve(dshRoot, desktopHostPatchRel), 'utf8')
    : undefined

  if (sdkPatch === undefined) {
    violations.push({
      file: sdkPatchRel,
      line: 1,
      rule: 'bundle-deepseek-disabled',
      what: 'packages/bundle/sdk-minimal/cordis.patch.yml is missing (fail-closed 3-end privacy lock)',
    })
  }
  if (desktopHostPatch === undefined) {
    violations.push({
      file: desktopHostPatchRel,
      line: 1,
      rule: 'bundle-deepseek-disabled',
      what: 'apps/desktop-host/cordis.patch.yml is missing (fail-closed remote-config privacy lock)',
    })
  }

  const { patchRelPaths, violations: patchListViolations } = readWebAppPatchList(dshRoot)
  violations.push(...patchListViolations)

  const webAppYamls = patchRelPaths.map(rel => readFileSync(resolve(dshRoot, rel), 'utf8'))
  violations.push(...findBundlePrivacyLockViolationsFromYaml(basePatch, webAppYamls, sdkPatch, desktopHostPatch))

  const webState = mergePatchYamls(webAppYamls)
  const mountedNames = new Set(
    webState.allActiveRows.filter(row => row.name !== undefined).map(row => row.name as string),
  )
  const anyMentionedNames = new Set(
    webState.allMentionedRows.filter(row => row.name !== undefined).map(row => row.name as string),
  )

  const webOverlayRel = 'packages/bundle/web-app/avenlo.patch.yml'
  for (const pkg of requiredPackagesForWave(wave)) {
    if (!mountedNames.has(pkg)) {
      violations.push({
        file: webOverlayRel,
        line: 1,
        rule: 'web-app-bundle-wiring',
        what: `missing required active Wave ${String(wave)} Avenlo bundle entry "${pkg}"`,
      })
    }
  }

  // Static tool-freeze: retired dynamic deferred-tool subpath must never be exported or mapped.
  const explainPkgRel = 'packages/avenlo/explain/package.json'
  const explainPkgAbs = resolve(dshRoot, explainPkgRel)
  if (existsSync(explainPkgAbs)) {
    const explainPkg = JSON.parse(readFileSync(explainPkgAbs, 'utf8')) as {
      readonly exports?: Readonly<Record<string, unknown>>
    }
    if (explainPkg.exports !== undefined && RETIRED_DYNAMIC_TOOL_EXPORT in explainPkg.exports) {
      violations.push({
        file: explainPkgRel,
        line: 1,
        rule: 'static-tool-freeze',
        what: `packages/avenlo/explain/package.json must NOT export "${RETIRED_DYNAMIC_TOOL_EXPORT}" (dynamic tool deferral is permanently removed)`,
      })
    }
  }

  const tsconfigBaseRel = 'tsconfig.base.json'
  const tsconfigBaseAbs = resolve(dshRoot, tsconfigBaseRel)
  if (existsSync(tsconfigBaseAbs)) {
    const tsconfigBase = readFileSync(tsconfigBaseAbs, 'utf8')
    if (tsconfigBase.includes(RETIRED_DYNAMIC_TOOL_SPECIFIER)) {
      violations.push({
        file: tsconfigBaseRel,
        line: 1,
        rule: 'static-tool-freeze',
        what: `tsconfig.base.json must NOT map "${RETIRED_DYNAMIC_TOOL_SPECIFIER}" (dynamic tool deferral is permanently removed)`,
      })
    }
  }

  if (anyMentionedNames.has('@deepseek-ai/dsh-avenlo-knowledge') || anyMentionedNames.has('@deepseek-ai/dsh-client-ui-avenlo-knowledge')) {
    violations.push({
      file: webOverlayRel,
      line: 1,
      rule: 'knowledge-standalone-wiring',
      what: 'knowledge plugins must stay isolated in packages/avenlo/knowledge/cordis.patch.yml, not web-app patches',
    })
  }

  if (wave >= 2) {
    const kbPatchRel = 'packages/avenlo/knowledge/cordis.patch.yml'
    const kbPatchAbs = resolve(dshRoot, kbPatchRel)
    if (!existsSync(kbPatchAbs)) {
      violations.push({
        file: kbPatchRel,
        line: 1,
        rule: 'knowledge-patch-wiring',
        what: 'packages/avenlo/knowledge/cordis.patch.yml is missing',
      })
    } else {
      const kbState = mergePatchYamls([readFileSync(kbPatchAbs, 'utf8')])
      const kbNames = new Set(kbState.allActiveRows.filter(row => row.name !== undefined).map(row => row.name as string))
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
    }

    const kbPkgRel = 'packages/avenlo/knowledge/package.json'
    const kbPkgAbs = resolve(dshRoot, kbPkgRel)
    if (!existsSync(kbPkgAbs)) {
      violations.push({
        file: kbPkgRel,
        line: 1,
        rule: 'knowledge-package-exports',
        what: 'packages/avenlo/knowledge/package.json is missing',
      })
    } else {
      const kbPkg = JSON.parse(readFileSync(kbPkgAbs, 'utf8')) as {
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
