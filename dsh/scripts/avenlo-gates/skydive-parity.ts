/**
 * Skydive & Observation safety invariants:
 * 1. `observation-atomic-frame-commit`: single owner for geometry + screenshot cache writes.
 * 2. `skydive-fast-action-parity`: 5-file alignment across protocol, voice, observation, parser, prompts.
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

function extractStringLiterals(node: ts.TypeNode | ts.Expression | undefined, into: Set<string>): void {
  if (node === undefined) return
  if (ts.isStringLiteralLike(node)) { into.add(node.text); return }
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteralLike(node.literal)) { into.add(node.literal.text); return }
  if (ts.isUnionTypeNode(node)) {
    for (const member of node.types) extractStringLiterals(member, into)
  } else if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) extractStringLiterals(el, into)
  }
}

function snakeToCamel(name: string): string {
  return name.replace(/_([a-z])/gu, (_m, ch: string) => ch.toUpperCase())
}

function collectActionUnionShape(source: string, typeName: string): { readonly tags: string[]; readonly keys: string[] } {
  const sf = ts.createSourceFile('check.ts', source, ts.ScriptTarget.Latest, true)
  const tags = new Set<string>()
  const keys = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === typeName) {
      const members = ts.isUnionTypeNode(node.type)
        ? node.type.types
        : ts.isTypeLiteralNode(node.type) ? [node.type] : []
      for (const member of members) {
        if (!ts.isTypeLiteralNode(member)) continue
        for (const prop of member.members) {
          if (ts.isPropertySignature(prop) && ts.isIdentifier(prop.name)) {
            keys.add(prop.name.text)
            if (prop.name.text === 'action') extractStringLiterals(prop.type, tags)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { tags: [...tags].sort(), keys: [...keys].sort() }
}

function collectProtocolFastActionShape(source: string): {
  readonly tags: string[]
  readonly rawKeys: string[]
  readonly camelKeys: string[]
} {
  const sf = ts.createSourceFile('protocol.ts', source, ts.ScriptTarget.Latest, true)
  const tags = new Set<string>()
  const rawKeys = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'skydiveFastActionToolDefinition') {
      const walk = (inner: ts.Node): void => {
        if (ts.isPropertyAssignment(inner) && ts.isIdentifier(inner.name) && inner.name.text === 'properties'
          && ts.isObjectLiteralExpression(inner.initializer)) {
          for (const prop of inner.initializer.properties) {
            if (!ts.isPropertyAssignment(prop)) continue
            const propName = ts.isIdentifier(prop.name) ? prop.name.text : (ts.isStringLiteral(prop.name) ? prop.name.text : undefined)
            if (propName !== undefined) rawKeys.add(propName)
            if (propName === 'action' && ts.isObjectLiteralExpression(prop.initializer)) {
              for (const sub of prop.initializer.properties) {
                if (ts.isPropertyAssignment(sub) && ts.isIdentifier(sub.name) && sub.name.text === 'enum') {
                  extractStringLiterals(sub.initializer, tags)
                }
              }
            }
          }
        }
        ts.forEachChild(inner, walk)
      }
      walk(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  const rawSorted = [...rawKeys].sort()
  return { tags: [...tags].sort(), rawKeys: rawSorted, camelKeys: rawSorted.map(snakeToCamel).sort() }
}

function collectWebRtcParsedFastActions(source: string): { readonly tags: string[]; readonly readFields: Set<string> } {
  const sf = ts.createSourceFile('webrtc.ts', source, ts.ScriptTarget.Latest, true)
  const tags = new Set<string>()
  const readFields = new Set<string>()
  const visit = (node: ts.Node): void => {
    const isLegacyMethod = ts.isMethodDeclaration(node)
      && ts.isPrivateIdentifier(node.name)
      && node.name.text === '#parseSkydiveFastAction'
    const isExtractedFn = ts.isFunctionDeclaration(node)
      && node.name !== undefined
      && node.name.text === 'parseSkydiveFastActionArgs'
    if ((isLegacyMethod || isExtractedFn) && node.body) {
      const walk = (inner: ts.Node): void => {
        if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
          if (ts.isIdentifier(inner.left) && inner.left.text === 'action' && ts.isStringLiteral(inner.right)) {
            tags.add(inner.right.text)
          } else if (ts.isIdentifier(inner.right) && inner.right.text === 'action' && ts.isStringLiteral(inner.left)) {
            tags.add(inner.left.text)
          }
        }
        if (ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.expression) && inner.expression.text === 'record') {
          readFields.add(inner.name.text)
        }
        if (ts.isCallExpression(inner) && ts.isIdentifier(inner.expression)) {
          const fn = inner.expression.text
          const arg0 = inner.arguments[0]
          const arg1 = inner.arguments[1]
          if ((fn === 'norm' || fn === 'num') && arg0 !== undefined && ts.isStringLiteral(arg0)) {
            readFields.add(arg0.text)
          } else if (fn === 'stringField' && arg1 !== undefined && ts.isStringLiteral(arg1)) {
            readFields.add(arg1.text)
          }
        }
        ts.forEachChild(inner, walk)
      }
      walk(node.body)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { tags: [...tags].sort(), readFields }
}

function extractSkydiveFastActionPromptText(source: string): string {
  const sf = ts.createSourceFile('prompts.ts', source, ts.ScriptTarget.Latest, true)
  let text = ''
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'SKYDIVE_FAST_ACTION_INSTRUCTIONS' && node.initializer) {
      text = ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer)
        ? node.initializer.text
        : node.initializer.getText(sf)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return text
}

/** Verify `skydive_fast_action` enum, parameter schema, parser, and prompt stay in sync. */
export function findSkydiveFastActionParityViolationsFromSources(sources: {
  readonly protocol: string
  readonly voiceTypes: string
  readonly observationTypes: string
  readonly webrtc?: string
  readonly prompts?: string
}): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const proto = collectProtocolFastActionShape(sources.protocol)
  const voice = collectActionUnionShape(sources.voiceTypes, 'SkydiveOmniFastAction')
  const obs = collectActionUnionShape(sources.observationTypes, 'SkydiveOmniFastActionRequest')
  const expectedTags = proto.tags.join(',')
  if (proto.tags.length === 0 || expectedTags !== voice.tags.join(',') || expectedTags !== obs.tags.join(',')) {
    violations.push({
      file: 'packages/avenlo/voice/src/aliyun/protocol.ts',
      line: 1,
      rule: 'skydive-fast-action-parity',
      what: `skydive_fast_action drift: protocol=[${expectedTags}] vs voice=[${voice.tags.join(',')}] vs observation=[${obs.tags.join(',')}]; keep all 3 action unions in sync`,
    })
  }
  const expectedKeys = proto.camelKeys.join(',')
  if (proto.camelKeys.length === 0 || expectedKeys !== voice.keys.join(',') || expectedKeys !== obs.keys.join(',')) {
    violations.push({
      file: 'packages/avenlo/voice/src/aliyun/protocol.ts',
      line: 1,
      rule: 'skydive-fast-action-parity',
      what: `skydive_fast_action parameter drift: protocol=[${expectedKeys}] vs voice=[${voice.keys.join(',')}] vs observation=[${obs.keys.join(',')}]; keep parameter schemas in sync`,
    })
  }
  if (sources.webrtc !== undefined) {
    const parsed = collectWebRtcParsedFastActions(sources.webrtc)
    if (proto.tags.length === 0 || parsed.tags.join(',') !== expectedTags) {
      violations.push({
        file: 'packages/avenlo/voice/src/aliyun/client-wire-helpers.ts',
        line: 1,
        rule: 'skydive-fast-action-parity',
        what: `skydive_fast_action parser drift: protocol=[${expectedTags}] vs parseSkydiveFastActionArgs=[${parsed.tags.join(',')}]`,
      })
    }
    const missingFields = proto.rawKeys.filter(key => !parsed.readFields.has(key))
    if (missingFields.length > 0) {
      violations.push({
        file: 'packages/avenlo/voice/src/aliyun/client-wire-helpers.ts',
        line: 1,
        rule: 'skydive-fast-action-parity',
        what: `skydive_fast_action parser missing protocol fields: [${missingFields.join(',')}]`,
      })
    }
  }
  if (sources.prompts !== undefined) {
    const promptText = extractSkydiveFastActionPromptText(sources.prompts)
    const missingPromptActions = proto.tags.filter(tag => !new RegExp(`\\b${tag}\\b`, 'u').test(promptText))
    if (promptText.length === 0 || missingPromptActions.length > 0) {
      violations.push({
        file: 'packages/avenlo/voice/src/prompts.ts',
        line: 1,
        rule: 'skydive-fast-action-parity',
        what: `skydive_fast_action prompt drift: SKYDIVE_FAST_ACTION_INSTRUCTIONS missing actions [${missingPromptActions.join(',')}]`,
      })
    }
  }
  return violations
}

/** Run `skydive_fast_action` parity verification against a workspace root. */
export function findSkydiveFastActionParityViolations(
  dshRoot: string,
  preloadedSources?: ReadonlyMap<string, string>,
): AvenloInvariantViolation[] {
  const requiredFiles = [
    { key: 'protocol', rel: 'packages/avenlo/voice/src/aliyun/protocol.ts' },
    { key: 'voiceTypes', rel: 'packages/avenlo/voice/src/skydive-reflex.ts' },
    { key: 'observationTypes', rel: 'packages/avenlo/observation/src/types-skydive-direct.ts' },
    { key: 'webrtc', rel: 'packages/avenlo/voice/src/aliyun/client-wire-helpers.ts' },
    { key: 'prompts', rel: 'packages/avenlo/voice/src/prompts.ts' },
  ] as const
  const readSource = (rel: string): string | undefined => {
    const cached = preloadedSources?.get(rel)
    if (cached !== undefined) return cached
    const abs = resolve(dshRoot, rel)
    return existsSync(abs) ? readFileSync(abs, 'utf8') : undefined
  }
  const protocol = readSource(requiredFiles[0].rel)
  const voiceTypes = readSource(requiredFiles[1].rel)
  const observationTypes = readSource(requiredFiles[2].rel)
  const webrtc = readSource(requiredFiles[3].rel)
  const prompts = readSource(requiredFiles[4].rel)
  if (
    protocol === undefined
    || voiceTypes === undefined
    || observationTypes === undefined
    || webrtc === undefined
    || prompts === undefined
  ) {
    const missing = requiredFiles.filter(item => readSource(item.rel) === undefined)
    return missing.map(item => ({
      file: item.rel,
      line: 1,
      rule: 'skydive-fast-action-parity',
      what: `Required skydive_fast_action parity source file is missing or renamed: ${item.rel}`,
    }))
  }
  return findSkydiveFastActionParityViolationsFromSources({
    protocol,
    voiceTypes,
    observationTypes,
    webrtc,
    prompts,
  })
}
