/**
 * Architectural & Poteto Layer-2 boundary AST rules:
 * - Alias-aware `sessionController.prompt()`, `pluginState.register()`, and `systemPrompt.context()`
 * - Dominance-aware `no-raw-ctx-plan-mode` (rejecting sibling/early raw `ctx.get('planMode')`)
 * - `no-timed-webrtc-unmute`, `memory-content-keys-exhaustive`, `no-cross-service-reflect-apply`
 * - Companion persona CAS & subagent boundaries
 * - Unbound `Reflect.get(...)(...)`, raw `Reflect.get(args, ...)`, and `defineTool` contracts
 *
 * @module scripts/avenlo-gates/boundaries
 */

import ts from 'typescript'
import { avenloHostPackageName } from './corpus.ts'
import {
  collectStringConstants,
  containsIdentifier,
  getObjectProperty,
  lineOf,
  normalizePosix,
  unwrapParens,
  type AvenloInvariantViolation,
} from './types.ts'

/** Approved `ctx.pluginState.register(domain)` owners by Avenlo package directory name. */
export const ALLOWED_PLUGIN_STATE_DOMAINS: Readonly<Record<string, readonly string[]>> = {
  companion: ['avenlo-companion', 'avenlo-companion-posture'],
  graph: ['avenlo-graph-selection'],
  observation: ['avenlo-observation'],
  pet: ['avenlo-pet'],
  practice: ['avenlo-practice'],
  voice: ['avenlo-voice'],
}

type TrackedServiceKey = 'sessionController' | 'pluginState' | 'systemPrompt'

function extractDirectServiceAccess(expr: ts.Expression): TrackedServiceKey | undefined {
  const inner = unwrapParens(expr)
  if (ts.isNonNullExpression(inner) || ts.isAsExpression(inner)) {
    return extractDirectServiceAccess(inner.expression)
  }
  if (ts.isPropertyAccessExpression(inner)) {
    const prop = inner.name.text
    if (prop === 'sessionController' || prop === 'pluginState' || prop === 'systemPrompt') return prop
  }
  if (
    ts.isCallExpression(inner)
    && ts.isPropertyAccessExpression(inner.expression)
    && inner.expression.name.text === 'get'
    && inner.arguments.length === 1
  ) {
    const arg = inner.arguments[0]
    if (arg !== undefined && ts.isStringLiteralLike(arg)) {
      const key = arg.text
      if (key === 'sessionController' || key === 'pluginState' || key === 'systemPrompt') return key
    }
  }
  return undefined
}

function collectServiceAliases(sf: ts.SourceFile): Map<string, TrackedServiceKey> {
  const aliases = new Map<string, TrackedServiceKey>()
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      if (ts.isIdentifier(node.name)) {
        const direct = extractDirectServiceAccess(node.initializer)
        if (direct !== undefined) aliases.set(node.name.text, direct)
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          const propName = el.propertyName !== undefined
            ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName) ? el.propertyName.text : undefined)
            : (ts.isIdentifier(el.name) ? el.name.text : undefined)
          if (
            (propName === 'sessionController' || propName === 'pluginState' || propName === 'systemPrompt')
            && ts.isIdentifier(el.name)
          ) {
            aliases.set(el.name.text, propName)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return aliases
}

function resolveTrackedService(
  target: ts.Expression,
  aliases: ReadonlyMap<string, TrackedServiceKey>,
): TrackedServiceKey | undefined {
  const direct = extractDirectServiceAccess(target)
  if (direct !== undefined) return direct
  const inner = unwrapParens(target)
  if (ts.isIdentifier(inner)) {
    if (inner.text === 'sessionController' || inner.text === 'pluginState' || inner.text === 'systemPrompt') {
      return inner.text
    }
    return aliases.get(inner.text)
  }
  return undefined
}

/**
 * Check plugin-state domain isolation, forbidden `MODEL_CONTEXT` access, and forbidden
 * `sessionController.prompt()` spoofing (including `ctx.get(...)` and destructured aliases).
 */
export function findPluginStateViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  packageConstants: ReadonlyMap<string, string> = new Map(),
): AvenloInvariantViolation[] {
  const localConstants = new Map<string, string>(packageConstants)
  collectStringConstants(sf, localConstants)
  const aliases = collectServiceAliases(sf)
  const pkgName = avenloHostPackageName(norm)
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === 'MODEL_CONTEXT') {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'plugin-state-no-model-context',
        what: 'Avenlo plugins must not access internal kernel symbol MODEL_CONTEXT',
      })
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const prop = node.expression.name.text
      const service = resolveTrackedService(node.expression.expression, aliases)

      if (prop === 'prompt' && service === 'sessionController') {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-direct-session-prompt',
          what: 'Avenlo plugins must not call sessionController.prompt() directly (including via ctx.get or aliases) for non-human inputs',
        })
      }

      if (prop === 'register' && service === 'pluginState') {
        if (pkgName === 'knowledge') {
          violations.push({
            file: norm,
            line: lineOf(sf, node),
            rule: 'knowledge-not-in-plugin-state',
            what: 'packages/avenlo/knowledge must remain an independent plugin and never register into pluginState',
          })
        } else if (pkgName !== undefined) {
          const allowed = ALLOWED_PLUGIN_STATE_DOMAINS[pkgName] ?? []
          const firstArg = node.arguments[0]
          let domain: string | undefined
          if (firstArg !== undefined) {
            if (ts.isStringLiteralLike(firstArg)) domain = firstArg.text
            else if (ts.isIdentifier(firstArg)) domain = localConstants.get(firstArg.text)
          }
          if (domain === undefined || !allowed.includes(domain)) {
            violations.push({
              file: norm,
              line: lineOf(sf, node),
              rule: 'plugin-state-domain-ownership',
              what: `package "${pkgName}" registered unapproved pluginState domain "${domain ?? firstArg?.getText(sf) ?? '<missing>'}" (allowed: ${allowed.join(', ') || 'none'})`,
            })
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/** Check plugin-state domain isolation and `sessionController.prompt()` bans in one file. */
export function findPluginStateViolations(
  file: string,
  source: string,
  packageConstants: ReadonlyMap<string, string> = new Map(),
): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findPluginStateViolationsFromAst(norm, sf, packageConstants)
}

/**
 * Verify every `systemPrompt.context({ ... })` call (including `ctx.get('systemPrompt')` and aliases)
 * sets `required: true` and `interpolate: false`, and never leaks `avenloMemoryDigest` into expression.
 */
export function findProtectedContextViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const aliases = collectServiceAliases(sf)
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'context'
      && resolveTrackedService(node.expression.expression, aliases) === 'systemPrompt'
    ) {
      const arg = node.arguments[0]
      if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'protected-context-options',
          what: 'systemPrompt.context() must receive an object literal with required: true and interpolate: false',
        })
      } else {
        const requiredInit = getObjectProperty(arg, 'required')
        const interpolateInit = getObjectProperty(arg, 'interpolate')
        if (requiredInit?.kind !== ts.SyntaxKind.TrueKeyword) {
          violations.push({
            file: norm,
            line: lineOf(sf, node),
            rule: 'protected-context-required',
            what: 'systemPrompt.context() in Avenlo must set required: true so compaction/suppression cannot drop live state',
          })
        }
        if (interpolateInit?.kind !== ts.SyntaxKind.FalseKeyword) {
          violations.push({
            file: norm,
            line: lineOf(sf, node),
            rule: 'protected-context-interpolate',
            what: 'systemPrompt.context() in Avenlo must set interpolate: false to prevent template injection',
          })
        }
        const nameInit = getObjectProperty(arg, 'name')
        const textInit = getObjectProperty(arg, 'text')
        if (
          nameInit !== undefined
          && ts.isStringLiteralLike(nameInit)
          && nameInit.text === 'avenlo-companion:expression'
          && textInit !== undefined
          && containsIdentifier(textInit, 'avenloMemoryDigest')
        ) {
          violations.push({
            file: norm,
            line: lineOf(sf, textInit),
            rule: 'expression-no-memory-digest',
            what: 'avenlo-companion:expression must not inject avenloMemoryDigest into main session context',
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/** Check `systemPrompt.context(...)` invariants in one file. */
export function findProtectedContextViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findProtectedContextViolationsFromAst(norm, sf)
}

const ALLOWED_APPLY_BASE_METHODS = new Set(['previewPersona', 'updatePersona'])

/** Check companion base-persona CAS boundaries and `assertLiveRootSession` subagent guards. */
export function findCompanionBoundaryViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  if (norm === 'packages/avenlo/companion/src/store.ts') {
    const visitStore = (node: ts.Node, currentMethod?: string): void => {
      const nextMethod = ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)
        ? node.name.text
        : currentMethod
      if (
        ts.isCallExpression(node)
        && ts.isIdentifier(node.expression)
        && node.expression.text === 'applyBase'
        && (nextMethod === undefined || !ALLOWED_APPLY_BASE_METHODS.has(nextMethod))
      ) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'companion-persona-cas-boundary',
          what: `applyBase() called inside "${nextMethod ?? '<top-level>'}" bypasses previewPersona/updatePersona CAS confirmation`,
        })
      }
      ts.forEachChild(node, (child) => { visitStore(child, nextMethod) })
    }
    visitStore(sf)
  }

  if (norm === 'packages/avenlo/companion/src/remote.ts') {
    const visitRemote = (node: ts.Node): void => {
      if (
        ts.isMethodDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === 'assertLiveRootSession'
        && node.body !== undefined
      ) {
        const bodyText = node.body.getText(sf)
        if (!bodyText.includes('\'subagent\'') && !bodyText.includes('"subagent"')) {
          violations.push({
            file: norm,
            line: lineOf(sf, node),
            rule: 'companion-root-session-subagent-guard',
            what: 'assertLiveRootSession must reject agents with session.header.origin === \'subagent\'',
          })
        }
      }
      ts.forEachChild(node, visitRemote)
    }
    visitRemote(sf)
  }

  return violations
}

/** Check companion boundary invariants in one file. */
export function findCompanionBoundaryViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findCompanionBoundaryViolationsFromAst(norm, sf)
}

function isReflectGetCall(expr: ts.Expression): expr is ts.CallExpression {
  let inner: ts.Expression = expr
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isNonNullExpression(inner)) {
    inner = inner.expression
  }
  return ts.isCallExpression(inner)
    && ts.isPropertyAccessExpression(inner.expression)
    && ts.isIdentifier(inner.expression.expression)
    && inner.expression.expression.text === 'Reflect'
    && inner.expression.name.text === 'get'
}

/** Detect unbound `Reflect.get(obj, fn)(...)` and raw `Reflect.get(args, ...)` in `defineTool.execute()`. */
export function findReflectAndToolArgViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const toolArgParamStack: string[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isReflectGetCall(node.expression)) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-unbound-reflect-get-call',
        what: 'do not invoke Reflect.get(obj, method)(...) directly without binding `this`; use Reflect.apply(fn, obj, [...])',
      })
    }

    if (
      toolArgParamStack.length > 0
      && ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && node.expression.expression.text === 'Reflect'
      && node.expression.name.text === 'get'
    ) {
      const targetArg = node.arguments[0]
      if (targetArg !== undefined && ts.isIdentifier(targetArg) && toolArgParamStack.includes(targetArg.text)) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-raw-reflect-get-tool-args',
          what: `avoid ad-hoc Reflect.get(${targetArg.text}, ...) inside defineTool.execute(); use a strict alias normalizer that rejects wrong types and conflicting dual keys`,
        })
      }
    }

    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'defineTool'
      && node.arguments[0] !== undefined
      && ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      for (const prop of node.arguments[0].properties) {
        const isExecMethod = ts.isMethodDeclaration(prop)
          && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
          && prop.name.text === 'execute'
        const isExecProp = ts.isPropertyAssignment(prop)
          && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))
          && prop.name.text === 'execute'
          && (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))
        if (isExecMethod) {
          const firstParam = prop.parameters[0]
          if (firstParam !== undefined && ts.isIdentifier(firstParam.name)) {
            toolArgParamStack.push(firstParam.name.text)
            ts.forEachChild(prop, visit)
            toolArgParamStack.pop()
            continue
          }
        } else if (isExecProp) {
          const fn = prop.initializer
          const firstParam = fn.parameters[0]
          if (firstParam !== undefined && ts.isIdentifier(firstParam.name)) {
            toolArgParamStack.push(firstParam.name.text)
            ts.forEachChild(prop, visit)
            toolArgParamStack.pop()
            continue
          }
        }
        visit(prop)
      }
      return
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/** Check `Reflect.get` and tool-arg contract hygiene in one file. */
export function findReflectAndToolArgViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findReflectAndToolArgViolationsFromAst(norm, sf)
}

function resolveStaticStringExpr(expr: ts.Expression, constants: ReadonlyMap<string, string>): string | undefined {
  let inner: ts.Expression = expr
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)) {
    inner = inner.expression
  }
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) return inner.text
  if (ts.isIdentifier(inner)) return constants.get(inner.text)
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveStaticStringExpr(inner.left, constants)
    const right = resolveStaticStringExpr(inner.right, constants)
    return left !== undefined && right !== undefined ? left + right : undefined
  }
  if (
    ts.isCallExpression(inner)
    && ts.isPropertyAccessExpression(inner.expression)
    && inner.expression.name.text === 'join'
    && ts.isArrayLiteralExpression(inner.expression.expression)
  ) {
    const sepArg = inner.arguments[0]
    const sep = sepArg === undefined ? ',' : resolveStaticStringExpr(sepArg, constants)
    if (sep === undefined) return undefined
    const parts: string[] = []
    for (const el of inner.expression.expression.elements) {
      if (ts.isSpreadElement(el)) return undefined
      const resolved = resolveStaticStringExpr(el, constants)
      if (resolved === undefined) return undefined
      parts.push(resolved)
    }
    return parts.join(sep)
  }
  return undefined
}

function collectStaticToolNames(expr: ts.Expression, constants: ReadonlyMap<string, string>): string[] {
  let inner: ts.Expression = expr
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)) {
    inner = inner.expression
  }
  const single = resolveStaticStringExpr(inner, constants)
  if (single !== undefined) return [single]
  if (ts.isConditionalExpression(inner)) {
    return [
      ...collectStaticToolNames(inner.whenTrue, constants),
      ...collectStaticToolNames(inner.whenFalse, constants),
    ]
  }
  return []
}

/** Validate `defineTool({...})` descriptions, non-empty enums, and unique `avenlo_*` names. */
export function findToolContractViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  constants: ReadonlyMap<string, string>,
  seenToolNames?: Map<string, { readonly file: string; readonly line: number }>,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'defineTool'
      && node.arguments[0] !== undefined
      && ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      const obj = node.arguments[0]
      let nameProp: ts.PropertyAssignment | undefined
      let descProp: ts.PropertyAssignment | undefined
      let paramsProp: ts.PropertyAssignment | undefined
      for (const prop of obj.properties) {
        if (!ts.isPropertyAssignment(prop)) continue
        const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : undefined
        if (key === 'name') nameProp = prop
        else if (key === 'description') descProp = prop
        else if (key === 'parameters') paramsProp = prop
      }

      if (descProp === undefined) {
        violations.push({
          file: norm,
          line: lineOf(sf, obj),
          rule: 'no-empty-tool-description',
          what: 'defineTool({...}) must declare a non-empty description so the model understands when and how to call the tool',
        })
      } else {
        for (const staticDesc of collectStaticToolNames(descProp.initializer, constants)) {
          if (staticDesc.trim().length < 10) {
            violations.push({
              file: norm,
              line: lineOf(sf, descProp),
              rule: 'no-empty-tool-description',
              what: `defineTool description is too short (${String(staticDesc.trim().length)} chars); provide a clear, actionable contract`,
            })
            break
          }
        }
      }

      if (seenToolNames !== undefined && nameProp !== undefined) {
        const names = collectStaticToolNames(nameProp.initializer, constants)
        const line = lineOf(sf, nameProp)
        for (const toolName of names) {
          if (!toolName.startsWith('avenlo_')) continue
          const prev = seenToolNames.get(toolName)
          if (prev !== undefined) {
            violations.push({
              file: norm,
              line,
              rule: 'no-duplicate-avenlo-tool-names',
              what: `duplicate avenlo tool name "${toolName}" (first declared at ${prev.file}:${String(prev.line)})`,
            })
          } else {
            seenToolNames.set(toolName, { file: norm, line })
          }
        }
      }

      if (paramsProp !== undefined) {
        const scanParams = (pNode: ts.Node): void => {
          if (
            ts.isPropertyAssignment(pNode)
            && (ts.isIdentifier(pNode.name) || ts.isStringLiteralLike(pNode.name))
            && pNode.name.text === 'enum'
          ) {
            let enumInit: ts.Expression = pNode.initializer
            while (ts.isParenthesizedExpression(enumInit) || ts.isAsExpression(enumInit) || ts.isSatisfiesExpression(enumInit)) {
              enumInit = enumInit.expression
            }
            if (ts.isArrayLiteralExpression(enumInit) && enumInit.elements.length === 0) {
              violations.push({
                file: norm,
                line: lineOf(sf, pNode),
                rule: 'no-empty-tool-param-enum',
                what: 'tool parameter enum must not be empty (an empty enum makes the tool uncallable)',
              })
            }
          }
          ts.forEachChild(pNode, scanParams)
        }
        scanParams(paramsProp.initializer)
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/** Validate `defineTool({...})` contracts across multiple files. */
export function findToolContractViolations(
  entries: ReadonlyArray<{ readonly file: string; readonly source: string }>,
): AvenloInvariantViolation[] {
  const seenToolNames = new Map<string, { readonly file: string; readonly line: number }>()
  const constants = new Map<string, string>()
  const parsed = entries.map((entry) => {
    const norm = normalizePosix(entry.file)
    const sf = ts.createSourceFile(norm, entry.source, ts.ScriptTarget.Latest, true)
    collectStringConstants(sf, constants)
    return { norm, sf }
  })
  const violations: AvenloInvariantViolation[] = []
  for (const { norm, sf } of parsed) {
    violations.push(...findToolContractViolationsFromAst(norm, sf, constants, seenToolNames))
  }
  return violations
}

function containsServiceForPlanMode(node: ts.Node): boolean {
  let found = false
  const visit = (child: ts.Node): void => {
    if (found) return
    if (
      ts.isCallExpression(child)
      && ts.isPropertyAccessExpression(child.expression)
      && child.expression.name.text === 'serviceFor'
      && child.arguments.some(arg => ts.isStringLiteralLike(arg) && arg.text === 'planMode')
    ) {
      found = true
      return
    }
    if (ts.isFunctionLike(child) && child !== node) return
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function isPlanModeGetDominatedByServiceFor(call: ts.CallExpression): boolean {
  let child: ts.Node = call
  for (let parent: ts.Node = call.parent; ; child = parent, parent = parent.parent) {
    // Pattern 1: right-hand fallback of `presets?.serviceFor(agent, 'planMode') ?? ctx.get('planMode')`
    if (
      ts.isBinaryExpression(parent)
      && (
        parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken
      )
      && parent.right === child
      && containsServiceForPlanMode(parent.left)
    ) {
      return true
    }
    // Pattern 2: follows an earlier sequential statement in the same block that resolves via `serviceFor(..., 'planMode')`
    if (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent)) {
      const statements = parent.statements
      const idx = statements.indexOf(child as ts.Statement)
      if (idx > 0) {
        for (let i = 0; i < idx; i += 1) {
          const earlier = statements[i]
          if (earlier !== undefined && containsServiceForPlanMode(earlier)) return true
        }
      }
    }
    if (ts.isFunctionLike(parent) || ts.isSourceFile(parent)) break
  }
  return false
}

const AVENLO_SRC_FILE_RE = /^packages\/avenlo\/[^/]+\/src\/.+\.tsx?$/u
const TEST_FILE_RE = /(?:\.spec|\.test)\.tsx?$/u

/** Explicit allowlist for legitimate non-service dynamic JS `Reflect.apply` dispatch. */
const REFLECT_APPLY_ALLOWLIST = new Set<string>([
  'packages/avenlo/explain/src/tool-deferral-search.ts', // toJSON on untrusted objects
  'packages/avenlo/voice/src/local-sapi-tts.ts', // Node handle ref/unref
])

function isReflectApplyCall(node: ts.CallExpression): boolean {
  const callee = unwrapParens(node.expression)
  if (
    ts.isPropertyAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === 'Reflect'
    && callee.name.text === 'apply'
  ) {
    return true
  }
  return ts.isElementAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === 'Reflect'
    && ts.isStringLiteralLike(callee.argumentExpression)
    && callee.argumentExpression.text === 'apply'
}

/**
 * Enforce Poteto Layer-2 guiding invariants encoded from real historical regressions:
 * 1. `no-raw-ctx-plan-mode`: every `*.get('planMode')` must be dominated by `serviceFor(..., 'planMode')`.
 * 2. `no-timed-webrtc-unmute`: WebRTC `<audio>` must never unmute inside a fixed `setTimeout`.
 * 3. `memory-content-keys-exhaustive`: `store-usage.ts` must cover `keyof MemoryRecord` via `satisfies`.
 * 4. `no-cross-service-reflect-apply`: ban `Reflect.apply(...)` in `packages/avenlo/<pkg>/src/` outside the explicit allowlist.
 */
export function findPotetoBoundaryViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  // 1. Dominance-checked preset-isolated planMode guard (P1-H3)
  if (norm.startsWith('packages/avenlo/') || norm.startsWith('packages/api/session-controller/src/')) {
    const scanPlan = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'get'
        && node.arguments.length === 1
      ) {
        const firstArg = node.arguments[0]
        if (firstArg !== undefined && ts.isStringLiteralLike(firstArg) && firstArg.text === 'planMode') {
          if (!isPlanModeGetDominatedByServiceFor(node)) {
            violations.push({
              file: norm,
              line: lineOf(sf, node),
              rule: 'no-raw-ctx-plan-mode',
              what: 'Do not read preset-isolated planMode via raw ctx.get(\'planMode\') without a dominating agentPresets.serviceFor(agent, \'planMode\') lookup first (see packages/api/session-controller/src/control.ts readPlanModeSeam)',
            })
          }
        }
      }
      ts.forEachChild(node, scanPlan)
    }
    scanPlan(sf)
  }

  // 2. WebRTC fixed-timeout unmute guard (P1-V5)
  if (norm.startsWith('packages/avenlo/voice/src/')) {
    const scanTimers = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = ts.isIdentifier(node.expression)
          ? node.expression.text
          : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : undefined
        if (callee === 'setTimeout' && node.arguments[0] !== undefined) {
          const checkBody = (inner: ts.Node): void => {
            if (
              ts.isBinaryExpression(inner)
              && inner.operatorToken.kind === ts.SyntaxKind.EqualsToken
              && ts.isPropertyAccessExpression(inner.left)
              && inner.left.name.text === 'muted'
              && inner.right.kind === ts.SyntaxKind.FalseKeyword
            ) {
              violations.push({
                file: norm,
                line: lineOf(sf, inner),
                rule: 'no-timed-webrtc-unmute',
                what: 'Do not unmute WebRTC audio inside a fixed setTimeout; gate unmute on fresh response.create/created/output_audio_buffer.started while !muted (see packages/avenlo/voice/src/client/aliyun-webrtc.ts)',
              })
            }
            ts.forEachChild(inner, checkBody)
          }
          checkBody(node.arguments[0])
        }
      }
      ts.forEachChild(node, scanTimers)
    }
    scanTimers(sf)
  }

  // 3. Exhaustive MemoryRecord content-key coverage guard (P1-M2)
  if (norm === 'packages/avenlo/memory/src/store-usage.ts') {
    const keyState = { hasExhaustiveCheck: false }
    const scanExhaustive = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && node.name.text === 'CONTENT_KEY_MODES'
        && node.initializer !== undefined
        && ts.isSatisfiesExpression(node.initializer)
        && node.initializer.type.getText(sf).includes('keyof MemoryRecord')
      ) {
        keyState.hasExhaustiveCheck = true
      }
      ts.forEachChild(node, scanExhaustive)
    }
    scanExhaustive(sf)
    if (!keyState.hasExhaustiveCheck) {
      violations.push({
        file: norm,
        line: 1,
        rule: 'memory-content-keys-exhaustive',
        what: 'packages/avenlo/memory/src/store-usage.ts must define CONTENT_KEY_MODES with a `satisfies` constraint over `keyof MemoryRecord` so new MemoryRecord fields never silently bypass revision diffs',
      })
    }
  }

  // 4. Cross-service Reflect.apply ban (Phase A lesson)
  if (
    AVENLO_SRC_FILE_RE.test(norm)
    && !TEST_FILE_RE.test(norm)
    && !norm.includes('/__tests__/')
    && !REFLECT_APPLY_ALLOWLIST.has(norm)
  ) {
    const scanReflectApply = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isReflectApplyCall(node)) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-cross-service-reflect-apply',
          what: 'Do not use Reflect.apply(...) in Avenlo source; use typed structural service guards (service-contracts.ts / `value is ServicePort` + `ctx.get(...)`) instead',
        })
      }
      ts.forEachChild(node, scanReflectApply)
    }
    scanReflectApply(sf)
  }

  return violations
}

/** Check Poteto Layer-2 guiding invariants for one source file. */
export function findPotetoBoundaryViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findPotetoBoundaryViolationsFromAst(norm, sf)
}
