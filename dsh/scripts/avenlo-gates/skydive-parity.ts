/**
 * Skydive & Observation safety invariants:
 * 1. `observation-atomic-frame-commit`: single owner for geometry + screenshot cache writes.
 * 2. `skydive-fast-action-removed`: ensures `skydive_fast_action` stays absent from voice protocol & prompts.
 * 3. `skydive-reflex-no-destructive-keys`: permanently forbids Enter/Space/Delete/Backspace/Ctrl+Z in zero-LLM `KEY_REFLEX_RULES`.
 * 4. `skydive-dangerous-browser-uri-guard`: enforces that all 4 Skydive input/open-target
 *    entrypoints import and call `isDangerousBrowserUriInput`.
 *
 * @module scripts/avenlo-gates/skydive-parity
 */

import { existsSync, globSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { lineOf, normalizePosix, unwrapParens, type AvenloInvariantViolation } from './types.ts'

/** Canonical repo-relative path of the zero-LLM Skydive reflex safety classifier. */
export const SKYDIVE_REFLEX_REL_PATH = 'packages/avenlo/voice/src/skydive-reflex.ts'

const OBSERVATION_SRC_DIR_REL = 'packages/avenlo/observation/src'
const VOICE_SRC_DIR_REL = 'packages/avenlo/voice/src'

function unwrapTypeAssertions(expr: ts.Expression): ts.Expression {
  let cur = unwrapParens(expr)
  for (;;) {
    if (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) {
      cur = unwrapParens(cur.expression)
      continue
    }
    return cur
  }
}

const FRAME_ATOMIC_ALLOWED_FILES = new Set([
  'packages/avenlo/observation/src/capture-store.ts',
  'packages/avenlo/observation/src/frame-snapshot.ts',
])

const FRAME_RAW_MUTATION_METHODS = new Set([
  'setTargetGeometry',
  'deleteTargetGeometry',
  'setLastScreenshot',
])

/** Reject split geometry/screenshot cache mutations outside `capture-store.ts` and `frame-snapshot.ts`. */
export function findObservationFrameAtomicityViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  if (!norm.startsWith('packages/avenlo/observation/src/') || FRAME_ATOMIC_ALLOWED_FILES.has(norm)) return []
  const violations: AvenloInvariantViolation[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression)
      let name: string | undefined
      if (ts.isPropertyAccessExpression(callee)) name = callee.name.text
      else if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
        name = callee.argumentExpression.text
      }
      if (name !== undefined && FRAME_RAW_MUTATION_METHODS.has(name)) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'observation-atomic-frame-commit',
          what: `direct ${name}() call bypasses single frame owner; use commitAtomicFrame() / commitZoomPreviewFrame() / attachFrameOcr() / patchFrameSha256() from frame-snapshot.ts instead`,
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

/** Reject split geometry/screenshot cache mutations in one source file. */
export function findObservationFrameAtomicityViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findObservationFrameAtomicityViolationsFromAst(norm, sf)
}

const FORBIDDEN_REFLEX_KEYS = new Set([
  'enter',
  'return',
  'space',
  ' ',
  'delete',
  'del',
  'backspace',
  'ctrl+z',
  'control+z',
  'ctrl+y',
  'cmd+z',
  'meta+z',
])

/**
 * Permanently forbid destructive or form-submitting keys (`Enter`, `Space`, `Delete`, `Backspace`,
 * `Ctrl+Z`) from zero-LLM `KEY_REFLEX_RULES` in `packages/avenlo/voice/src/skydive-reflex.ts`.
 */
export function findSkydiveReflexSafetyViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  if (norm !== SKYDIVE_REFLEX_REL_PATH) return []
  const violations: AvenloInvariantViolation[] = []
  const state = { sawKeyReflexRules: false }

  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'KEY_REFLEX_RULES'
      && node.initializer !== undefined
    ) {
      const init = unwrapTypeAssertions(node.initializer)
      if (ts.isArrayLiteralExpression(init)) {
        state.sawKeyReflexRules = true
        for (const entry of init.elements) {
          const unwrappedEntry = unwrapTypeAssertions(entry)
          if (!ts.isArrayLiteralExpression(unwrappedEntry)) {
            violations.push({
              file: norm,
              line: lineOf(sf, entry),
              rule: 'skydive-reflex-no-destructive-keys',
              what: 'KEY_REFLEX_RULES entries must be static tuple literals (no spreads or computed expressions) so destructive-key safety remains auditable',
            })
            continue
          }
          const rawKeyExpr = unwrappedEntry.elements[1]
          const keyExpr = rawKeyExpr === undefined ? undefined : unwrapTypeAssertions(rawKeyExpr)
          if (keyExpr === undefined || !ts.isStringLiteralLike(keyExpr)) {
            violations.push({
              file: norm,
              line: lineOf(sf, rawKeyExpr ?? unwrappedEntry),
              rule: 'skydive-reflex-no-destructive-keys',
              what: 'KEY_REFLEX_RULES key entry must be a static string literal (non-literal/computed keys cannot be statically verified as non-destructive)',
            })
            continue
          }
          const normalizedKey = keyExpr.text.trim().toLowerCase()
          const rawLower = keyExpr.text.toLowerCase()
          if (FORBIDDEN_REFLEX_KEYS.has(normalizedKey) || FORBIDDEN_REFLEX_KEYS.has(rawLower)) {
            violations.push({
              file: norm,
              line: lineOf(sf, keyExpr),
              rule: 'skydive-reflex-no-destructive-keys',
              what: `KEY_REFLEX_RULES must not map destructive/submitting key "${keyExpr.text}" to a zero-LLM voice reflex`,
            })
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  if (!state.sawKeyReflexRules) {
    violations.push({
      file: norm,
      line: 1,
      rule: 'skydive-reflex-no-destructive-keys',
      what: 'packages/avenlo/voice/src/skydive-reflex.ts must declare KEY_REFLEX_RULES array so destructive-key safety remains auditable',
    })
  }
  return violations
}

/** Check `KEY_REFLEX_RULES` destructive-key safety for one source file. */
export function findSkydiveReflexSafetyViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findSkydiveReflexSafetyViolationsFromAst(norm, sf)
}

/**
 * Verify `packages/avenlo/voice/src/skydive-reflex.ts` exists and satisfies destructive-key
 * safety checks (fail-closed for Wave 3 so renaming or deleting the file cannot evade the gate).
 */
export function findSkydiveReflexSafetyViolationsForRoot(
  dshRoot: string,
  preloadedAsts?: ReadonlyMap<string, ts.SourceFile>,
): AvenloInvariantViolation[] {
  const cached = preloadedAsts?.get(SKYDIVE_REFLEX_REL_PATH)
  if (cached !== undefined) {
    return findSkydiveReflexSafetyViolationsFromAst(SKYDIVE_REFLEX_REL_PATH, cached)
  }
  const abs = resolve(dshRoot, SKYDIVE_REFLEX_REL_PATH)
  if (!existsSync(abs)) {
    return [{
      file: SKYDIVE_REFLEX_REL_PATH,
      line: 1,
      rule: 'skydive-reflex-no-destructive-keys',
      what: `missing required Skydive reflex safety file "${SKYDIVE_REFLEX_REL_PATH}" (fail-closed)`,
    }]
  }
  const src = readFileSync(abs, 'utf8')
  const sf = ts.createSourceFile(SKYDIVE_REFLEX_REL_PATH, src, ts.ScriptTarget.Latest, true)
  return findSkydiveReflexSafetyViolationsFromAst(SKYDIVE_REFLEX_REL_PATH, sf)
}

const REMOVED_FAST_ACTION_FILES = [
  { key: 'protocol', rel: 'packages/avenlo/voice/src/aliyun/protocol.ts' },
  { key: 'prompts', rel: 'packages/avenlo/voice/src/prompts.ts' },
] as const

const REMOVED_FAST_ACTION_REL_SET: ReadonlySet<string> = new Set(
  REMOVED_FAST_ACTION_FILES.map(item => item.rel),
)

function checkFastActionAbsenceInSource(rel: string, source: string): AvenloInvariantViolation | undefined {
  const idx = source.indexOf('skydive_fast_action')
  if (idx === -1) return undefined
  const line = source.slice(0, idx).split('\n').length
  return {
    file: rel,
    line,
    rule: 'skydive-fast-action-removed',
    what: `skydive_fast_action was removed in Skydive v2 Phase 2 and must stay absent from ${rel}`,
  }
}

/** Verify `skydive_fast_action` remains removed from voice protocol and prompt sources. */
export function findSkydiveFastActionParityViolationsFromSources(sources: {
  readonly protocol: string
  readonly prompts?: string
}): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  for (const item of REMOVED_FAST_ACTION_FILES) {
    const source = item.key === 'protocol' ? sources.protocol : sources.prompts
    if (source === undefined) continue
    const violation = checkFastActionAbsenceInSource(item.rel, source)
    if (violation !== undefined) violations.push(violation)
  }
  return violations
}

/**
 * Run `skydive-fast-action-removed` verification against a workspace root (fail-closed):
 * - Fails closed if `protocol.ts`, `prompts.ts`, or `packages/avenlo/observation/src` is missing.
 * - Scans ALL TypeScript files under `packages/avenlo/observation/src` and `packages/avenlo/voice/src`
 *   so moving `skydive_fast_action` schemas/prompts into another module cannot evade the gate.
 */
export function findSkydiveFastActionParityViolations(
  dshRoot: string,
  preloadedSources?: ReadonlyMap<string, string>,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const readSource = (rel: string): string | undefined => {
    const cached = preloadedSources?.get(rel)
    if (cached !== undefined) return cached
    const abs = resolve(dshRoot, rel)
    return existsSync(abs) ? readFileSync(abs, 'utf8') : undefined
  }

  for (const item of REMOVED_FAST_ACTION_FILES) {
    const src = readSource(item.rel)
    if (src === undefined) {
      violations.push({
        file: item.rel,
        line: 1,
        rule: 'skydive-fast-action-removed',
        what: `missing required Skydive fast-action parity file "${item.rel}" (fail-closed)`,
      })
      continue
    }
    const found = checkFastActionAbsenceInSource(item.rel, src)
    if (found !== undefined) violations.push(found)
  }

  const candidatePaths = new Set<string>()
  const obsDirAbs = resolve(dshRoot, OBSERVATION_SRC_DIR_REL)
  const hasPreloadedObs = preloadedSources !== undefined
    && [...preloadedSources.keys()].some(k => normalizePosix(k).startsWith(`${OBSERVATION_SRC_DIR_REL}/`))
  if (existsSync(obsDirAbs)) {
    for (const rel of globSync('packages/avenlo/observation/src/**/*.{ts,tsx}', { cwd: dshRoot })) {
      const norm = normalizePosix(rel)
      if (!norm.endsWith('.d.ts')) candidatePaths.add(norm)
    }
  } else if (!hasPreloadedObs) {
    violations.push({
      file: OBSERVATION_SRC_DIR_REL,
      line: 1,
      rule: 'skydive-fast-action-removed',
      what: `missing required observation source directory "${OBSERVATION_SRC_DIR_REL}" (fail-closed)`,
    })
  }

  const voiceDirAbs = resolve(dshRoot, VOICE_SRC_DIR_REL)
  if (existsSync(voiceDirAbs)) {
    for (const rel of globSync('packages/avenlo/voice/src/**/*.{ts,tsx}', { cwd: dshRoot })) {
      const norm = normalizePosix(rel)
      if (!norm.endsWith('.d.ts')) candidatePaths.add(norm)
    }
  }

  if (preloadedSources !== undefined) {
    for (const rawKey of preloadedSources.keys()) {
      const norm = normalizePosix(rawKey)
      if (
        !norm.endsWith('.d.ts')
        && (norm.startsWith(`${OBSERVATION_SRC_DIR_REL}/`) || norm.startsWith(`${VOICE_SRC_DIR_REL}/`))
      ) {
        candidatePaths.add(norm)
      }
    }
  }

  for (const rel of [...candidatePaths].sort()) {
    if (REMOVED_FAST_ACTION_REL_SET.has(rel)) continue
    const src = readSource(rel)
    if (src === undefined) continue
    const found = checkFastActionAbsenceInSource(rel, src)
    if (found !== undefined) violations.push(found)
  }

  return violations
}

/** Observation source files required to import and call `isDangerousBrowserUriInput`. */
export const REQUIRED_SKYDIVE_BROWSER_URI_GUARD_FILES = [
  'packages/avenlo/observation/src/cua-worker-entry.ts',
  'packages/avenlo/observation/src/skydive-fast-input.ts',
  'packages/avenlo/observation/src/tools-control.ts',
  'packages/avenlo/observation/src/skydive-open-target.ts',
] as const

const REQUIRED_SKYDIVE_BROWSER_URI_GUARD_SET: ReadonlySet<string> = new Set(
  REQUIRED_SKYDIVE_BROWSER_URI_GUARD_FILES,
)

const DANGEROUS_BROWSER_URI_GUARD_NAME = 'isDangerousBrowserUriInput'

function hasDangerousBrowserUriCall(
  node: ts.Node,
  directBindings: ReadonlySet<string>,
  namespaceBindings: ReadonlySet<string>,
): boolean {
  if (ts.isCallExpression(node)) {
    const callee = unwrapParens(node.expression)
    if (ts.isIdentifier(callee) && directBindings.has(callee.text)) return true
    if (
      ts.isPropertyAccessExpression(callee)
      && callee.name.text === DANGEROUS_BROWSER_URI_GUARD_NAME
      && ts.isIdentifier(callee.expression)
      && namespaceBindings.has(callee.expression.text)
    ) {
      return true
    }
    if (
      ts.isElementAccessExpression(callee)
      && ts.isStringLiteralLike(callee.argumentExpression)
      && callee.argumentExpression.text === DANGEROUS_BROWSER_URI_GUARD_NAME
      && ts.isIdentifier(callee.expression)
      && namespaceBindings.has(callee.expression.text)
    ) {
      return true
    }
  }
  return Boolean(ts.forEachChild(node, child =>
    hasDangerousBrowserUriCall(child, directBindings, namespaceBindings) ? true : undefined))
}

/**
 * Statically verify that a required Skydive input/control/open-target file both imports
 * (runtime, non-type-only) and invokes `isDangerousBrowserUriInput(...)`.
 */
export function findSkydiveDangerousBrowserUriViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  if (!REQUIRED_SKYDIVE_BROWSER_URI_GUARD_SET.has(norm)) return []

  const directBindings = new Set<string>()
  const namespaceBindings = new Set<string>()

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue
    const clause = stmt.importClause
    if (clause === undefined || clause.phaseModifier === ts.SyntaxKind.TypeKeyword) continue
    const bindings = clause.namedBindings
    if (bindings === undefined) continue
    if (ts.isNamespaceImport(bindings)) {
      namespaceBindings.add(bindings.name.text)
    } else if (ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        if (spec.isTypeOnly) continue
        const importedName = spec.propertyName?.text ?? spec.name.text
        if (importedName === DANGEROUS_BROWSER_URI_GUARD_NAME) {
          directBindings.add(spec.name.text)
        }
      }
    }
  }

  const hasGuardCall = hasDangerousBrowserUriCall(sf, directBindings, namespaceBindings)

  if (directBindings.size === 0 && !hasGuardCall) {
    return [{
      file: norm,
      line: 1,
      rule: 'skydive-dangerous-browser-uri-guard',
      what: `${norm} must import and call ${DANGEROUS_BROWSER_URI_GUARD_NAME}() to enforce dangerous browser URI blocking`,
    }]
  }
  if (!hasGuardCall) {
    return [{
      file: norm,
      line: 1,
      rule: 'skydive-dangerous-browser-uri-guard',
      what: `${norm} imports ${DANGEROUS_BROWSER_URI_GUARD_NAME} but never invokes it; call ${DANGEROUS_BROWSER_URI_GUARD_NAME}() on browser input/open-target paths`,
    }]
  }
  return []
}

/** Check `skydive-dangerous-browser-uri-guard` for one source file string. */
export function findSkydiveDangerousBrowserUriViolationsForSource(
  file: string,
  source: string,
): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findSkydiveDangerousBrowserUriViolationsFromAst(norm, sf)
}

/**
 * Verify all 4 Skydive input/control/open-target entrypoints exist, import, and call
 * `isDangerousBrowserUriInput` (fail-closed for Wave 3).
 */
export function findSkydiveDangerousBrowserUriViolations(
  dshRoot: string,
  preloadedAsts?: ReadonlyMap<string, ts.SourceFile>,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  for (const rel of REQUIRED_SKYDIVE_BROWSER_URI_GUARD_FILES) {
    const cached = preloadedAsts?.get(rel)
    if (cached !== undefined) {
      violations.push(...findSkydiveDangerousBrowserUriViolationsFromAst(rel, cached))
      continue
    }
    const abs = resolve(dshRoot, rel)
    if (!existsSync(abs)) {
      violations.push({
        file: rel,
        line: 1,
        rule: 'skydive-dangerous-browser-uri-guard',
        what: `missing required Skydive dangerous-browser-URI guard file "${rel}" (fail-closed)`,
      })
      continue
    }
    const src = readFileSync(abs, 'utf8')
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true)
    violations.push(...findSkydiveDangerousBrowserUriViolationsFromAst(rel, sf))
  }
  return violations
}
