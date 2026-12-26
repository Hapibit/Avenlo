/**
 * Dominance-aware `no-raw-ctx-plan-mode` AST analyzer (Poteto Layer-2 guard).
 *
 * Ensures every raw `planMode` lookup (`ctx.get('planMode')`, `ctx.planMode`,
 * `ctx.get.call`/`apply`, `Reflect.get(ctx, 'planMode')`, destructured/aliased `get`)
 * is strictly dominated by a verified `agentPresets.serviceFor(agent, 'planMode')` lookup
 * with zero inner-block shadowing and exact `agentPresets` receiver provenance.
 *
 * @module scripts/avenlo-gates/plan-mode-dominance
 */

import ts from 'typescript'
import { collectStringConstants, lineOf, unwrapParens, type AvenloInvariantViolation } from './types.ts'

type ConstMap = ReadonlyMap<string, string>
type NameSet = ReadonlySet<string>

interface PlanScope {
  readonly ctxAliases: Set<string>
  readonly ctxGetAliases: Set<string>
  readonly presetBindings: Set<string>
  readonly shadowedPresetNames: Set<string>
}

function clonePlanScope(scope: PlanScope): PlanScope {
  return {
    ctxAliases: new Set(scope.ctxAliases),
    ctxGetAliases: new Set(scope.ctxGetAliases),
    presetBindings: new Set(scope.presetBindings),
    shadowedPresetNames: new Set(scope.shadowedPresetNames),
  }
}

/** Unwrap parentheses, `as`, `!`, and `satisfies` type wrappers around an expression. */
export function unwrapTypeWrappers(expr: ts.Expression): ts.Expression {
  let inner = expr
  while (
    ts.isParenthesizedExpression(inner)
    || ts.isAsExpression(inner)
    || ts.isNonNullExpression(inner)
    || ts.isSatisfiesExpression(inner)
  ) {
    inner = inner.expression
  }
  return inner
}

/** Resolve a statically knowable string literal, constant identifier, `+` concat, or `[...].join(...)`. */
export function resolveStaticStringExpr(expr: ts.Expression, constants: ConstMap): string | undefined {
  const inner = unwrapTypeWrappers(expr)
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
    const sep = inner.arguments[0] === undefined
      ? ','
      : resolveStaticStringExpr(inner.arguments[0], constants)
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

function resolveStaticMemberName(
  expr: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  constants: ConstMap,
): string | undefined {
  return ts.isPropertyAccessExpression(expr)
    ? expr.name.text
    : resolveStaticStringExpr(expr.argumentExpression, constants)
}

function getBindingElementPropName(el: ts.BindingElement, constants: ConstMap): string | undefined {
  if (el.propertyName === undefined) return ts.isIdentifier(el.name) ? el.name.text : undefined
  if (ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)) return el.propertyName.text
  if (ts.isComputedPropertyName(el.propertyName)) {
    return resolveStaticStringExpr(el.propertyName.expression, constants)
  }
  return undefined
}

function collectPatternNames(name: ts.BindingName, into: Set<string>): void {
  if (ts.isIdentifier(name)) {
    into.add(name.text)
    return
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectPatternNames(el.name, into)
    }
  }
}

function bindingPatternHasName(name: ts.BindingName, target: string): boolean {
  if (ts.isIdentifier(name)) return name.text === target
  return (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name))
    && name.elements.some(el => ts.isBindingElement(el) && bindingPatternHasName(el.name, target))
}

function isConstDeclaration(decl: ts.VariableDeclaration): boolean {
  return ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const) !== 0
}

function isCtxLikeExpr(expr: ts.Expression, ctxAliases: NameSet): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (ts.isIdentifier(inner)) {
    return /^(?:ctx|context)$/i.test(inner.text)
      || /(?:Ctx|Lookup)$/.test(inner.text)
      || ctxAliases.has(inner.text)
  }
  return ts.isPropertyAccessExpression(inner)
    && (inner.name.text === 'ctx' || /(?:Ctx|Lookup)$/.test(inner.name.text))
}

function isCtxLikeOrFallbackExpr(expr: ts.Expression, ctxAliases: NameSet): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (isCtxLikeExpr(inner, ctxAliases)) return true
  if (
    ts.isBinaryExpression(inner)
    && (inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      || inner.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return isCtxLikeOrFallbackExpr(inner.left, ctxAliases)
      || isCtxLikeOrFallbackExpr(inner.right, ctxAliases)
  }
  if (ts.isConditionalExpression(inner)) {
    return isCtxLikeOrFallbackExpr(inner.whenTrue, ctxAliases)
      || isCtxLikeOrFallbackExpr(inner.whenFalse, ctxAliases)
  }
  return false
}

function isGetKeyCall(expr: ts.Expression, expectedKey: string, constants: ConstMap): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (!ts.isCallExpression(inner) || inner.arguments.length < 1 || inner.arguments[0] === undefined) return false
  const callee = unwrapTypeWrappers(inner.expression)
  return (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
    && resolveStaticMemberName(callee, constants) === 'get'
    && resolveStaticStringExpr(inner.arguments[0], constants) === expectedKey
}

function isCtxGetRef(expr: ts.Expression, ctxAliases: NameSet, ctxGetAliases: NameSet, constants: ConstMap): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (ts.isIdentifier(inner)) return ctxGetAliases.has(inner.text)
  if (ts.isCallExpression(inner)) {
    const callee = unwrapTypeWrappers(inner.expression)
    if (
      (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
      && resolveStaticMemberName(callee, constants) === 'bind'
    ) {
      return isCtxGetRef(callee.expression, ctxAliases, ctxGetAliases, constants)
    }
  }
  return (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner))
    && resolveStaticMemberName(inner, constants) === 'get'
    && isCtxLikeOrFallbackExpr(inner.expression, ctxAliases)
}

function isGetFunctionRef(expr: ts.Expression, scope: PlanScope, constants: ConstMap): boolean {
  if (isCtxGetRef(expr, scope.ctxAliases, scope.ctxGetAliases, constants)) return true
  const inner = unwrapTypeWrappers(expr)
  return (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner))
    && resolveStaticMemberName(inner, constants) === 'get'
}

function isAgentPresetsReceiver(expr: ts.Expression, scope: PlanScope, constants: ConstMap): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (ts.isIdentifier(inner)) {
    if (scope.presetBindings.has(inner.text)) return true
    return inner.text === 'agentPresets' && !scope.shadowedPresetNames.has('agentPresets')
  }
  if (ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner)) {
    return resolveStaticMemberName(inner, constants) === 'agentPresets'
  }
  return isGetKeyCall(inner, 'agentPresets', constants)
}

function isDirectServiceForPlanModeCall(expr: ts.Expression, constants: ConstMap, scope: PlanScope): boolean {
  let inner = unwrapTypeWrappers(expr)
  while (ts.isAwaitExpression(inner)) inner = unwrapTypeWrappers(inner.expression)
  if (!ts.isCallExpression(inner) || inner.arguments.length < 2 || inner.arguments[1] === undefined) return false
  const callee = unwrapTypeWrappers(inner.expression)
  return (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
    && resolveStaticMemberName(callee, constants) === 'serviceFor'
    && isAgentPresetsReceiver(callee.expression, scope, constants)
    && resolveStaticStringExpr(inner.arguments[1], constants) === 'planMode'
}

function isBindingTestedForUndefined(
  expr: ts.Expression,
  bindings: ReadonlySet<string>,
  mode: 'positive' | 'negative',
): string | undefined {
  const inner = unwrapParens(expr)
  const unwrapBoolIdent = (e: ts.Expression): ts.Identifier | undefined => {
    const u = unwrapParens(e)
    if (ts.isIdentifier(u)) return u
    if (
      ts.isCallExpression(u)
      && ts.isIdentifier(u.expression)
      && u.expression.text === 'Boolean'
      && u.arguments.length === 1
      && u.arguments[0] !== undefined
    ) {
      const a = unwrapParens(u.arguments[0])
      if (ts.isIdentifier(a)) return a
    }
    return undefined
  }
  if (mode === 'positive') {
    const id = unwrapBoolIdent(inner)
    if (id !== undefined && bindings.has(id.text)) return id.text
  } else if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) {
    const id = unwrapBoolIdent(inner.operand)
    if (id !== undefined && bindings.has(id.text)) return id.text
  }
  if (!ts.isBinaryExpression(inner)) return undefined
  const op = inner.operatorToken.kind
  const isStrict = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsEqualsToken
  const matchesOp = mode === 'positive'
    ? (op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken)
    : (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken)
  if (!matchesOp) return undefined
  const isNullish = (other: ts.Expression): boolean => {
    const u = unwrapParens(other)
    return (ts.isIdentifier(u) && u.text === 'undefined') || (!isStrict && u.kind === ts.SyntaxKind.NullKeyword)
  }
  const left = unwrapParens(inner.left)
  const right = unwrapParens(inner.right)
  if (ts.isIdentifier(left) && bindings.has(left.text) && isNullish(right)) return left.text
  if (ts.isIdentifier(right) && bindings.has(right.text) && isNullish(left)) return right.text
  return undefined
}

function blockReturnOutcome(block: ts.Block, binding: string): 'returns-binding' | 'stops' | 'continues' {
  for (const s of block.statements) {
    if (ts.isEmptyStatement(s)) continue
    if (ts.isVariableStatement(s)) {
      if (s.declarationList.declarations.some(d => bindingPatternHasName(d.name, binding))) return 'stops'
      continue
    }
    if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name?.text !== binding) continue
    if (ts.isReturnStatement(s)) {
      if (s.expression === undefined) return 'stops'
      const inner = unwrapParens(s.expression)
      return ts.isIdentifier(inner) && inner.text === binding ? 'returns-binding' : 'stops'
    }
    if (ts.isBlock(s)) {
      const nested = blockReturnOutcome(s, binding)
      if (nested !== 'continues') return nested
      continue
    }
    return 'stops'
  }
  return 'continues'
}

function statementReturnsBinding(stmt: ts.Statement, binding: string): boolean {
  if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
    const inner = unwrapParens(stmt.expression)
    return ts.isIdentifier(inner) && inner.text === binding
  }
  return ts.isBlock(stmt) && blockReturnOutcome(stmt, binding) === 'returns-binding'
}

function collectUnconditionalServiceForBindings(
  stmts: ts.NodeArray<ts.Statement>,
  beforeIdx: number,
  constants: ConstMap,
  scope: PlanScope,
): Set<string> {
  const bindings = new Set<string>()
  for (let i = 0; i < beforeIdx; i += 1) {
    const stmt = stmts[i]
    if (stmt === undefined || !ts.isVariableStatement(stmt) || (stmt.declarationList.flags & ts.NodeFlags.Const) === 0) {
      continue
    }
    for (const d of stmt.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer !== undefined && isDirectServiceForPlanModeCall(d.initializer, constants, scope)) {
        bindings.add(d.name.text)
      }
    }
  }
  return bindings
}

function collectShadowedNamesBetween(fromNode: ts.Node, ancestorContainer: ts.Node): Set<string> {
  const shadowed = new Set<string>()
  for (let cur: ts.Node = fromNode.parent; cur !== ancestorContainer; cur = cur.parent) {
    if (ts.isBlock(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      for (const s of cur.statements) {
        if (ts.isVariableStatement(s)) {
          for (const decl of s.declarationList.declarations) collectPatternNames(decl.name, shadowed)
        } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name !== undefined) {
          shadowed.add(s.name.text)
        }
      }
    } else if (ts.isCatchClause(cur) && cur.variableDeclaration !== undefined) {
      collectPatternNames(cur.variableDeclaration.name, shadowed)
    } else if (
      (ts.isForStatement(cur) || ts.isForInStatement(cur) || ts.isForOfStatement(cur))
      && cur.initializer !== undefined
      && ts.isVariableDeclarationList(cur.initializer)
    ) {
      for (const decl of cur.initializer.declarations) collectPatternNames(decl.name, shadowed)
    }
  }
  return shadowed
}

function isPlanModeAccessDominatedByServiceFor(anchor: ts.Node, constants: ConstMap, scope: PlanScope): boolean {
  let child: ts.Node = anchor
  for (let parent: ts.Node = anchor.parent; ; child = parent, parent = parent.parent) {
    if (
      ts.isBinaryExpression(parent)
      && parent.right === child
      && (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
        || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
      && isDirectServiceForPlanModeCall(parent.left, constants, scope)
    ) {
      return true
    }
    if (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent)) {
      const idx = parent.statements.findIndex(s => s === child)
      if (idx > 0) {
        const bindings = collectUnconditionalServiceForBindings(parent.statements, idx, constants, scope)
        if (bindings.size > 0) {
          for (let i = 0; i < idx; i += 1) {
            const s = parent.statements[i]
            if (s === undefined || !ts.isIfStatement(s)) continue
            const tested = isBindingTestedForUndefined(s.expression, bindings, 'positive')
            if (tested !== undefined && statementReturnsBinding(s.thenStatement, tested)) return true
          }
          let inner: ts.Node = anchor
          for (let ep: ts.Node = anchor.parent; ep !== parent; inner = ep, ep = ep.parent) {
            const shadowed = collectShadowedNamesBetween(ep, parent)
            const active = shadowed.size === 0 ? bindings : new Set([...bindings].filter(b => !shadowed.has(b)))
            if (active.size === 0) continue
            if (
              ts.isBinaryExpression(ep)
              && ep.right === inner
              && (ep.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
                || ep.operatorToken.kind === ts.SyntaxKind.BarBarToken)
            ) {
              const left = unwrapParens(ep.left)
              if (ts.isIdentifier(left) && active.has(left.text)) return true
            }
            if (ts.isConditionalExpression(ep)) {
              if (ep.whenFalse === inner && isBindingTestedForUndefined(ep.condition, active, 'positive') !== undefined) {
                return true
              }
              if (ep.whenTrue === inner && isBindingTestedForUndefined(ep.condition, active, 'negative') !== undefined) {
                return true
              }
            }
          }
        }
      }
    }
    if (ts.isFunctionLike(parent) || ts.isSourceFile(parent)) break
  }
  return false
}

function collectScopeTaintAliases(
  stmts: ts.NodeArray<ts.Statement>,
  scope: PlanScope,
  constants: ConstMap,
): void {
  const decls: ts.VariableDeclaration[] = []
  for (const stmt of stmts) {
    if (!ts.isVariableStatement(stmt)) continue
    for (const decl of stmt.declarationList.declarations) {
      const boundNames = new Set<string>()
      collectPatternNames(decl.name, boundNames)
      for (const name of boundNames) {
        scope.ctxAliases.delete(name)
        scope.ctxGetAliases.delete(name)
      }
      decls.push(decl)
    }
  }
  let changed = true
  while (changed) {
    changed = false
    for (const decl of decls) {
      if (decl.initializer === undefined) continue
      if (ts.isIdentifier(decl.name)) {
        const name = decl.name.text
        if (!scope.ctxAliases.has(name) && isCtxLikeOrFallbackExpr(decl.initializer, scope.ctxAliases)) {
          scope.ctxAliases.add(name)
          changed = true
        }
        if (!scope.ctxGetAliases.has(name) && isCtxGetRef(decl.initializer, scope.ctxAliases, scope.ctxGetAliases, constants)) {
          scope.ctxGetAliases.add(name)
          changed = true
        }
      } else if (ts.isObjectBindingPattern(decl.name) && isCtxLikeOrFallbackExpr(decl.initializer, scope.ctxAliases)) {
        for (const el of decl.name.elements) {
          const propName = getBindingElementPropName(el, constants)
          if (propName === 'get' && ts.isIdentifier(el.name) && !scope.ctxGetAliases.has(el.name.text)) {
            scope.ctxGetAliases.add(el.name.text)
            changed = true
          }
        }
      }
    }
  }
}

const isPlanModeArg = (arg: ts.Expression | undefined, constants: ConstMap): boolean =>
  arg !== undefined && resolveStaticStringExpr(arg, constants) === 'planMode'

function isPlanModeArrayArg(arg: ts.Expression | undefined, constants: ConstMap): boolean {
  if (arg === undefined) return false
  const arr = unwrapTypeWrappers(arg)
  const firstEl = ts.isArrayLiteralExpression(arr) ? arr.elements[0] : undefined
  return firstEl !== undefined && !ts.isSpreadElement(firstEl) && isPlanModeArg(firstEl, constants)
}

function isRawPlanModeCall(node: ts.CallExpression, scope: PlanScope, constants: ConstMap): boolean {
  const callee = unwrapTypeWrappers(node.expression)
  if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
    const memberName = resolveStaticMemberName(callee, constants)
    const receiver = unwrapTypeWrappers(callee.expression)
    const isReflect = ts.isIdentifier(receiver) && receiver.text === 'Reflect'
    if (isReflect && memberName === 'get') {
      const targetArg = node.arguments[0]
      return targetArg !== undefined
        && isCtxLikeOrFallbackExpr(targetArg, scope.ctxAliases)
        && isPlanModeArg(node.arguments[1], constants)
    }
    if (isReflect && memberName === 'apply') {
      const fnArg = node.arguments[0]
      return fnArg !== undefined
        && isGetFunctionRef(fnArg, scope, constants)
        && isPlanModeArrayArg(node.arguments[2], constants)
    }
    if (memberName === 'call' && isGetFunctionRef(callee.expression, scope, constants)) {
      return isPlanModeArg(node.arguments[1], constants)
    }
    if (memberName === 'apply' && isGetFunctionRef(callee.expression, scope, constants)) {
      return isPlanModeArrayArg(node.arguments[1], constants)
    }
    if (memberName === 'get') return isPlanModeArg(node.arguments[0], constants)
  }
  return ts.isIdentifier(callee)
    && scope.ctxGetAliases.has(callee.text)
    && isPlanModeArg(node.arguments[0], constants)
}

/**
 * Scan one Avenlo or session-controller AST for raw `planMode` reads that are not
 * dominated by a verified `agentPresets.serviceFor(agent, 'planMode')` lookup.
 */
export function findPlanModeViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const constants = new Map<string, string>()
  collectStringConstants(sf, constants)

  const reportRawPlan = (node: ts.Node, scope: PlanScope): void => {
    if (!isPlanModeAccessDominatedByServiceFor(node, constants, scope)) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-raw-ctx-plan-mode',
        what: 'Do not read preset-isolated planMode via raw ctx.get(\'planMode\') without a dominating agentPresets.serviceFor(agent, \'planMode\') lookup first',
      })
    }
  }

  const scanPlan = (node: ts.Node, scope: PlanScope): void => {
    if (ts.isFunctionLike(node)) {
      const next = clonePlanScope(scope)
      const paramNames = new Set<string>()
      for (const param of node.parameters) collectPatternNames(param.name, paramNames)
      for (const name of paramNames) {
        next.ctxAliases.delete(name)
        next.ctxGetAliases.delete(name)
        next.presetBindings.delete(name)
        if (name === 'agentPresets') next.shadowedPresetNames.delete('agentPresets')
      }
      ts.forEachChild(node, (child) => { scanPlan(child, next) })
      return
    }
    if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
      const next = clonePlanScope(scope)
      collectScopeTaintAliases(node.statements, next, constants)
      for (const stmt of node.statements) scanPlan(stmt, next)
      return
    }
    if (ts.isVariableDeclaration(node)) {
      const boundNames = new Set<string>()
      collectPatternNames(node.name, boundNames)
      for (const name of boundNames) {
        scope.presetBindings.delete(name)
        if (name === 'agentPresets') scope.shadowedPresetNames.add('agentPresets')
      }
      if (node.initializer !== undefined) {
        if (ts.isIdentifier(node.name)) {
          const name = node.name.text
          if (isCtxLikeOrFallbackExpr(node.initializer, scope.ctxAliases)) scope.ctxAliases.add(name)
          if (isCtxGetRef(node.initializer, scope.ctxAliases, scope.ctxGetAliases, constants)) {
            scope.ctxGetAliases.add(name)
          }
          if (isConstDeclaration(node) && isAgentPresetsReceiver(node.initializer, scope, constants)) {
            scope.presetBindings.add(name)
            if (name === 'agentPresets') scope.shadowedPresetNames.delete('agentPresets')
          }
        } else if (ts.isObjectBindingPattern(node.name) && isCtxLikeOrFallbackExpr(node.initializer, scope.ctxAliases)) {
          for (const el of node.name.elements) {
            const propName = getBindingElementPropName(el, constants)
            if (propName === 'planMode') reportRawPlan(el, scope)
            else if (propName === 'get' && ts.isIdentifier(el.name)) scope.ctxGetAliases.add(el.name.text)
            else if (propName === 'agentPresets' && isConstDeclaration(node) && ts.isIdentifier(el.name)) {
              scope.presetBindings.add(el.name.text)
              if (el.name.text === 'agentPresets') scope.shadowedPresetNames.delete('agentPresets')
            }
          }
        }
      }
    } else if (ts.isCallExpression(node)) {
      if (isRawPlanModeCall(node, scope, constants)) reportRawPlan(node, scope)
    } else if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && resolveStaticMemberName(node, constants) === 'planMode'
      && isCtxLikeOrFallbackExpr(node.expression, scope.ctxAliases)
    ) {
      reportRawPlan(node, scope)
    }
    ts.forEachChild(node, (child) => { scanPlan(child, scope) })
  }

  scanPlan(sf, {
    ctxAliases: new Set(),
    ctxGetAliases: new Set(),
    presetBindings: new Set(),
    shadowedPresetNames: new Set(),
  })
  return violations
}
