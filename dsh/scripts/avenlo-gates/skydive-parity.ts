/**
 * Skydive & Observation safety invariants:
 * 1. `observation-atomic-frame-commit`: single owner for geometry + screenshot cache writes.
 * 2. `skydive-fast-action-removed`: ensures `skydive_fast_action` stays absent from voice protocol & prompts.
 * 3. `skydive-reflex-no-destructive-keys`: permanently forbids Enter/Space/Delete/Backspace/Ctrl+Z in zero-LLM `KEY_REFLEX_RULES`.
 *
 * @module scripts/avenlo-gates/skydive-parity
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { lineOf, normalizePosix, unwrapParens, type AvenloInvariantViolation } from './types.ts'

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
  if (norm !== 'packages/avenlo/voice/src/skydive-reflex.ts') return []
  const violations: AvenloInvariantViolation[] = []
  const state = { sawKeyReflexRules: false }

  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'KEY_REFLEX_RULES'
      && node.initializer !== undefined
      && ts.isArrayLiteralExpression(node.initializer)
    ) {
      state.sawKeyReflexRules = true
      for (const entry of node.initializer.elements) {
        if (!ts.isArrayLiteralExpression(entry)) continue
        const keyExpr = entry.elements[1]
        if (keyExpr !== undefined && ts.isStringLiteralLike(keyExpr)) {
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

const REMOVED_FAST_ACTION_FILES = [
  { key: 'protocol', rel: 'packages/avenlo/voice/src/aliyun/protocol.ts' },
  { key: 'prompts', rel: 'packages/avenlo/voice/src/prompts.ts' },
] as const

/** Verify `skydive_fast_action` remains removed from voice protocol and prompt sources. */
export function findSkydiveFastActionParityViolationsFromSources(sources: {
  readonly protocol: string
  readonly prompts?: string
}): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  for (const item of REMOVED_FAST_ACTION_FILES) {
    const source = item.key === 'protocol' ? sources.protocol : sources.prompts
    if (source === undefined) continue
    const idx = source.indexOf('skydive_fast_action')
    if (idx !== -1) {
      const line = source.slice(0, idx).split('\n').length
      violations.push({
        file: item.rel,
        line,
        rule: 'skydive-fast-action-removed',
        what: `skydive_fast_action was removed in Skydive v2 Phase 2 and must stay absent from ${item.rel}`,
      })
    }
  }
  return violations
}

/** Run `skydive-fast-action-removed` verification against a workspace root. */
export function findSkydiveFastActionParityViolations(
  dshRoot: string,
  preloadedSources?: ReadonlyMap<string, string>,
): AvenloInvariantViolation[] {
  const readSource = (rel: string): string | undefined => {
    const cached = preloadedSources?.get(rel)
    if (cached !== undefined) return cached
    const abs = resolve(dshRoot, rel)
    return existsSync(abs) ? readFileSync(abs, 'utf8') : undefined
  }
  const protocol = readSource(REMOVED_FAST_ACTION_FILES[0].rel)
  const prompts = readSource(REMOVED_FAST_ACTION_FILES[1].rel)
  return findSkydiveFastActionParityViolationsFromSources({
    protocol: protocol ?? '',
    prompts: prompts ?? '',
  })
}
