/**
 * Pure expression, binding, import/module collection, and principal-chain AST helpers
 * for `@Remote` owner-authorization analysis.
 *
 * @module scripts/avenlo-gates/remote-auth-expr
 */

import ts from 'typescript'

/** Escape hatch comment for an intentionally public `@Remote` method. */
export const REMOTE_AUTH_EXEMPT_MARKER = 'avenlo-remote-auth-exempt:'

export const KNOWN_GUARD_NAMES = new Set<string>([
  'assertOwner',
  'assertOwnerPrincipal',
  'requireOwner',
  'ensureOwner',
  'rejectNonOwner',
])

export type PrincipalPolarity = 'owner' | 'non-owner' | 'none'
export type GuardMode = 'throw-only' | 'allow-safe-return'
export type CallContext = 'awaited' | 'direct-return' | 'discarded'

export interface ImportedGuards {
  readonly guardNames: ReadonlySet<string>
  readonly namespaceNames: ReadonlySet<string>
}

export interface GuardCtx {
  readonly importedGuards: ImportedGuards
  readonly moduleDeclaredNames: ReadonlySet<string>
  readonly localFns: ReadonlyMap<string, ts.FunctionLikeDeclaration>
  readonly classMethods: ReadonlyMap<string, ts.MethodDeclaration>
  readonly classGetters: ReadonlySet<string>
  readonly shadowedThisMembers: ReadonlySet<string>
  readonly hasDynamicComputedMemberName: boolean
  readonly shadowedNames: ReadonlySet<string>
  readonly enclosingFnIsAsync: boolean
  readonly ctxBindings: ReadonlySet<string>
  readonly invocationBindings: ReadonlySet<string>
  readonly peerObjBindings: ReadonlySet<string>
  readonly principalObjBindings: ReadonlySet<string>
  readonly principalBindings: ReadonlySet<string>
  readonly ownerBoolBindings: ReadonlySet<string>
  readonly nonOwnerBoolBindings: ReadonlySet<string>
}

const PURE_BINARY_OPS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken, ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.LessThanLessThanToken, ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken, ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken, ts.SyntaxKind.CaretToken, ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword,
])

export function isStaticMember(member: ts.ClassElement): boolean {
  const mods = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined
  return mods?.some(m => m.kind === ts.SyntaxKind.StaticKeyword) === true
}

export function isAsyncFn(fn: ts.FunctionLikeDeclaration): boolean {
  const mods = ts.canHaveModifiers(fn) ? ts.getModifiers(fn) : undefined
  return mods?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) === true
}

export function isGeneratorFn(fn: ts.FunctionLikeDeclaration): boolean {
  return fn.asteriskToken !== undefined
}

export function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
    || ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

export function hasDecoratorNamed(member: ts.MethodDeclaration, name: string): boolean {
  const decorators = ts.canHaveDecorators(member) ? ts.getDecorators(member) : undefined
  if (decorators === undefined) return false
  return decorators.some((dec) => {
    const expr = unwrapExpr(dec.expression)
    if (ts.isIdentifier(expr)) return expr.text === name
    if (ts.isCallExpression(expr)) {
      const callee = unwrapExpr(expr.expression)
      return ts.isIdentifier(callee) && callee.text === name
    }
    return false
  })
}

export function getStaticMemberName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text
  if (ts.isComputedPropertyName(name)) {
    const inner = unwrapExpr(name.expression)
    if (ts.isStringLiteralLike(inner) || ts.isNumericLiteral(inner)) return inner.text
  }
  return undefined
}

export function isSymbolPropertyAccess(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr)
  return ts.isPropertyAccessExpression(inner)
    && ts.isIdentifier(inner.expression)
    && inner.expression.text === 'Symbol'
}

export function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text)
    return
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out)
    }
  }
}

export function collectScopeBindings(fn: ts.FunctionLikeDeclaration, base: ReadonlySet<string>): Set<string> {
  const names = new Set<string>(base)
  for (const param of fn.parameters) collectBindingNames(param.name, names)
  if (fn.body === undefined || !ts.isBlock(fn.body)) return names
  const visit = (node: ts.Node): void => {
    if (node !== fn.body && (ts.isFunctionLike(node) || ts.isClassLike(node))) {
      if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name !== undefined) {
        names.add(node.name.text)
      }
      return
    }
    if (ts.isVariableDeclaration(node)) {
      collectBindingNames(node.name, names)
    } else if (ts.isCatchClause(node) && node.variableDeclaration !== undefined) {
      collectBindingNames(node.variableDeclaration.name, names)
    }
    ts.forEachChild(node, visit)
  }
  visit(fn.body)
  return names
}

export function evaluateStaticBool(expr: ts.Expression): boolean | undefined {
  const inner = unwrapExpr(expr)
  if (inner.kind === ts.SyntaxKind.TrueKeyword) return true
  if (inner.kind === ts.SyntaxKind.FalseKeyword || inner.kind === ts.SyntaxKind.NullKeyword) return false
  if (ts.isIdentifier(inner) && inner.text === 'undefined') return false
  if (ts.isNumericLiteral(inner)) return Number(inner.text) !== 0
  if (ts.isStringLiteralLike(inner)) return inner.text.length > 0
  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) {
    const b = evaluateStaticBool(inner.operand)
    return b === undefined ? undefined : !b
  }
  if (ts.isBinaryExpression(inner)) {
    const left = evaluateStaticBool(inner.left)
    const right = evaluateStaticBool(inner.right)
    if (inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      if (left === false || right === false) return false
      if (left === true && right === true) return true
    } else if (inner.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      if (left === true || right === true) return true
      if (left === false && right === false) return false
    }
  }
  return undefined
}

export function isSideEffectFreeLocalExpr(expr: ts.Expression, classGetters: ReadonlySet<string>): boolean {
  const inner = unwrapExpr(expr)
  if (inner.kind === ts.SyntaxKind.ThisKeyword) {
    return classGetters.size === 0
  }
  if (
    inner.kind === ts.SyntaxKind.TrueKeyword
    || inner.kind === ts.SyntaxKind.FalseKeyword
    || inner.kind === ts.SyntaxKind.NullKeyword
    || ts.isIdentifier(inner)
    || ts.isNumericLiteral(inner)
    || ts.isBigIntLiteral(inner)
    || ts.isStringLiteralLike(inner)
    || ts.isRegularExpressionLiteral(inner)
  ) {
    return true
  }
  if (ts.isPropertyAccessExpression(inner)) {
    const target = unwrapExpr(inner.expression)
    if (target.kind === ts.SyntaxKind.ThisKeyword) return !classGetters.has(inner.name.text)
    return isSideEffectFreeLocalExpr(inner.expression, classGetters)
  }
  if (ts.isElementAccessExpression(inner)) {
    const target = unwrapExpr(inner.expression)
    if (target.kind === ts.SyntaxKind.ThisKeyword) {
      if (classGetters.size === 0) return isSideEffectFreeLocalExpr(inner.argumentExpression, classGetters)
      const arg = unwrapExpr(inner.argumentExpression)
      return (ts.isStringLiteralLike(arg) || ts.isNumericLiteral(arg)) && !classGetters.has(arg.text)
    }
    return isSideEffectFreeLocalExpr(inner.expression, classGetters)
      && isSideEffectFreeLocalExpr(inner.argumentExpression, classGetters)
  }
  if (ts.isPrefixUnaryExpression(inner)) {
    const isPureOp = inner.operator === ts.SyntaxKind.PlusToken
      || inner.operator === ts.SyntaxKind.MinusToken
      || inner.operator === ts.SyntaxKind.TildeToken
      || inner.operator === ts.SyntaxKind.ExclamationToken
    return isPureOp && isSideEffectFreeLocalExpr(inner.operand, classGetters)
  }
  if (ts.isVoidExpression(inner) || ts.isTypeOfExpression(inner)) {
    return isSideEffectFreeLocalExpr(inner.expression, classGetters)
  }
  if (ts.isBinaryExpression(inner)) {
    return PURE_BINARY_OPS.has(inner.operatorToken.kind)
      && isSideEffectFreeLocalExpr(inner.left, classGetters)
      && isSideEffectFreeLocalExpr(inner.right, classGetters)
  }
  if (ts.isConditionalExpression(inner)) {
    return isSideEffectFreeLocalExpr(inner.condition, classGetters)
      && isSideEffectFreeLocalExpr(inner.whenTrue, classGetters)
      && isSideEffectFreeLocalExpr(inner.whenFalse, classGetters)
  }
  if (ts.isTemplateExpression(inner)) {
    return inner.templateSpans.every(s => isSideEffectFreeLocalExpr(s.expression, classGetters))
  }
  if (ts.isArrayLiteralExpression(inner)) {
    return inner.elements.every(el => !ts.isSpreadElement(el) && isSideEffectFreeLocalExpr(el, classGetters))
  }
  if (ts.isObjectLiteralExpression(inner)) {
    return inner.properties.every((prop) => {
      if (ts.isShorthandPropertyAssignment(prop)) return true
      if (!ts.isPropertyAssignment(prop)) return false
      if (ts.isComputedPropertyName(prop.name) && !isSideEffectFreeLocalExpr(prop.name.expression, classGetters)) {
        return false
      }
      return isSideEffectFreeLocalExpr(prop.initializer, classGetters)
    })
  }
  return false
}

export function areCallArgsPure(args: ts.NodeArray<ts.Expression>, classGetters: ReadonlySet<string>): boolean {
  return args.every(arg => !ts.isSpreadElement(arg) && isSideEffectFreeLocalExpr(arg, classGetters))
}

function mayEvaluateToThis(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr)
  if (inner.kind === ts.SyntaxKind.ThisKeyword) return true
  if (ts.isConditionalExpression(inner)) {
    return mayEvaluateToThis(inner.whenTrue) || mayEvaluateToThis(inner.whenFalse)
  }
  if (ts.isBinaryExpression(inner)) {
    const op = inner.operatorToken.kind
    if (
      op === ts.SyntaxKind.BarBarToken
      || op === ts.SyntaxKind.QuestionQuestionToken
      || op === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return mayEvaluateToThis(inner.left) || mayEvaluateToThis(inner.right)
    }
  }
  return false
}

export function isBindingNamePure(
  name: ts.BindingName,
  sourceExpr: ts.Expression | undefined,
  classGetters: ReadonlySet<string>,
): boolean {
  if (ts.isIdentifier(name)) return true
  if (ts.isArrayBindingPattern(name)) {
    if (sourceExpr !== undefined && mayEvaluateToThis(sourceExpr)) return false
    for (const el of name.elements) {
      if (ts.isOmittedExpression(el)) continue
      if (el.initializer !== undefined && !isSideEffectFreeLocalExpr(el.initializer, classGetters)) {
        return false
      }
      if (!isBindingNamePure(el.name, el.initializer, classGetters)) return false
    }
    return true
  }
  if (ts.isObjectBindingPattern(name)) {
    const destructuringThis = sourceExpr !== undefined && mayEvaluateToThis(sourceExpr)
    for (const el of name.elements) {
      if (el.dotDotDotToken !== undefined && destructuringThis && classGetters.size > 0) {
        return false
      }
      if (el.propertyName !== undefined) {
        if (ts.isComputedPropertyName(el.propertyName)) {
          if (!isSideEffectFreeLocalExpr(el.propertyName.expression, classGetters)) return false
          if (destructuringThis && classGetters.size > 0) {
            const keyExpr = unwrapExpr(el.propertyName.expression)
            if (!ts.isStringLiteralLike(keyExpr) || classGetters.has(keyExpr.text)) return false
          }
        } else if (
          ts.isIdentifier(el.propertyName)
          || ts.isStringLiteralLike(el.propertyName)
          || ts.isNumericLiteral(el.propertyName)
        ) {
          if (destructuringThis && classGetters.has(el.propertyName.text)) return false
        } else if (destructuringThis && classGetters.size > 0) {
          return false
        }
      } else if (ts.isIdentifier(el.name)) {
        if (destructuringThis && classGetters.has(el.name.text)) return false
      }
      if (el.initializer !== undefined && !isSideEffectFreeLocalExpr(el.initializer, classGetters)) {
        return false
      }
      if (!isBindingNamePure(el.name, el.initializer, classGetters)) return false
    }
    return true
  }
  return false
}

export function isVarDeclPure(decl: ts.VariableDeclaration, classGetters: ReadonlySet<string>): boolean {
  if (decl.initializer !== undefined) {
    const directThisObjectDestructure = ts.isObjectBindingPattern(decl.name)
      && unwrapExpr(decl.initializer).kind === ts.SyntaxKind.ThisKeyword
    if (!directThisObjectDestructure && !isSideEffectFreeLocalExpr(decl.initializer, classGetters)) {
      return false
    }
  }
  return isBindingNamePure(decl.name, decl.initializer, classGetters)
}

export function areVarDeclsPure(stmt: ts.VariableStatement, classGetters: ReadonlySet<string>): boolean {
  return stmt.declarationList.declarations.every(d => isVarDeclPure(d, classGetters))
}

export function isCtxRef(expr: ts.Expression, ctx: GuardCtx): boolean {
  if (ctx.classGetters.has('ctx')) return false
  const inner = unwrapExpr(expr)
  if (ts.isIdentifier(inner)) return ctx.ctxBindings.has(inner.text)
  return ts.isPropertyAccessExpression(inner)
    && inner.name.text === 'ctx'
    && unwrapExpr(inner.expression).kind === ts.SyntaxKind.ThisKeyword
}

export function isInvocationExpr(expr: ts.Expression, ctx: GuardCtx): boolean {
  if (ctx.classGetters.has('ctx')) return false
  const inner = unwrapExpr(expr)
  if (ts.isIdentifier(inner)) return ctx.invocationBindings.has(inner.text)
  return ts.isPropertyAccessExpression(inner)
    && inner.name.text === 'invocation'
    && isCtxRef(inner.expression, ctx)
}

export function isPeerObjectExpr(expr: ts.Expression, ctx: GuardCtx): boolean {
  const inner = unwrapExpr(expr)
  if (ts.isIdentifier(inner)) return ctx.peerObjBindings.has(inner.text)
  return ts.isPropertyAccessExpression(inner)
    && inner.name.text === 'peer'
    && isInvocationExpr(inner.expression, ctx)
}

export function isPrincipalObjectExpr(expr: ts.Expression, ctx: GuardCtx): boolean {
  const inner = unwrapExpr(expr)
  if (ts.isIdentifier(inner)) return ctx.principalObjBindings.has(inner.text)
  return ts.isPropertyAccessExpression(inner)
    && inner.name.text === 'principal'
    && isPeerObjectExpr(inner.expression, ctx)
}

export function isPrincipalKindRef(expr: ts.Expression, ctx: GuardCtx): boolean {
  const inner = unwrapExpr(expr)
  if (ts.isIdentifier(inner) && ctx.principalBindings.has(inner.text)) return true
  return ts.isPropertyAccessExpression(inner)
    && inner.name.text === 'kind'
    && isPrincipalObjectExpr(inner.expression, ctx)
}

export function isOwnerLiteral(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr)
  return ts.isStringLiteralLike(inner) && inner.text === 'owner'
}

export function getPrincipalPolarity(expr: ts.Expression, ctx: GuardCtx): PrincipalPolarity {
  const inner = unwrapExpr(expr)
  if (evaluateStaticBool(inner) !== undefined) return 'none'
  if (ts.isIdentifier(inner)) {
    if (ctx.ownerBoolBindings.has(inner.text)) return 'owner'
    if (ctx.nonOwnerBoolBindings.has(inner.text)) return 'non-owner'
    return 'none'
  }
  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.ExclamationToken) {
    const op = getPrincipalPolarity(inner.operand, ctx)
    if (op === 'owner') return 'non-owner'
    if (op === 'non-owner') return 'owner'
    return 'none'
  }
  if (ts.isBinaryExpression(inner)) {
    const op = inner.operatorToken.kind
    const isEq = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken
    const isNeq = op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken
    if (isEq || isNeq) {
      const matched = (isPrincipalKindRef(inner.left, ctx) && isOwnerLiteral(inner.right))
        || (isPrincipalKindRef(inner.right, ctx) && isOwnerLiteral(inner.left))
      if (!matched) return 'none'
      return isEq ? 'owner' : 'non-owner'
    }
    const lb = evaluateStaticBool(inner.left)
    const rb = evaluateStaticBool(inner.right)
    const lp = getPrincipalPolarity(inner.left, ctx)
    const rp = getPrincipalPolarity(inner.right, ctx)
    if ((lp === 'owner' && rp === 'non-owner') || (lp === 'non-owner' && rp === 'owner')) return 'none'
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      if (lb === false || rb === false) return 'none'
      if (
        (lp === 'owner' && isSideEffectFreeLocalExpr(inner.right, ctx.classGetters))
        || (rp === 'owner' && isSideEffectFreeLocalExpr(inner.left, ctx.classGetters))
      ) {
        return 'owner'
      }
      if ((lp === 'non-owner' && rb === true) || (rp === 'non-owner' && lb === true)) return 'non-owner'
    } else if (op === ts.SyntaxKind.BarBarToken) {
      if (lb === true || rb === true) return 'none'
      if (
        (lp === 'non-owner' && isSideEffectFreeLocalExpr(inner.right, ctx.classGetters))
        || (rp === 'non-owner' && isSideEffectFreeLocalExpr(inner.left, ctx.classGetters))
      ) {
        return 'non-owner'
      }
      if ((lp === 'owner' && rb === false) || (rp === 'owner' && lb === false)) return 'owner'
    }
  }
  return 'none'
}

export function isSafeRejectionLiteral(expr: ts.Expression, classGetters: ReadonlySet<string>): boolean {
  const inner = unwrapExpr(expr)
  if (
    inner.kind === ts.SyntaxKind.NullKeyword
    || inner.kind === ts.SyntaxKind.TrueKeyword
    || inner.kind === ts.SyntaxKind.FalseKeyword
    || ts.isNumericLiteral(inner)
    || ts.isStringLiteralLike(inner)
  ) {
    return true
  }
  if (ts.isIdentifier(inner) && inner.text === 'undefined') return true
  if (
    ts.isPrefixUnaryExpression(inner)
    && (
      inner.operator === ts.SyntaxKind.MinusToken
      || inner.operator === ts.SyntaxKind.PlusToken
      || inner.operator === ts.SyntaxKind.ExclamationToken
    )
  ) {
    return isSafeRejectionLiteral(inner.operand, classGetters)
  }
  if (ts.isVoidExpression(inner)) return isSafeRejectionLiteral(inner.expression, classGetters)
  if (ts.isArrayLiteralExpression(inner)) {
    return inner.elements.every(el => !ts.isSpreadElement(el) && isSafeRejectionLiteral(el, classGetters))
  }
  if (ts.isObjectLiteralExpression(inner)) {
    return inner.properties.every((prop) => {
      if (!ts.isPropertyAssignment(prop)) return false
      if (ts.isComputedPropertyName(prop.name) && !isSideEffectFreeLocalExpr(prop.name.expression, classGetters)) {
        return false
      }
      return isSafeRejectionLiteral(prop.initializer, classGetters)
    })
  }
  return false
}

export function blockHasAbruptCompletion(block: ts.Block): boolean {
  let found = false
  const visit = (node: ts.Node, loopDepth: number, switchDepth: number): void => {
    if (found || ts.isFunctionLike(node) || ts.isClassLike(node)) return
    if (ts.isReturnStatement(node)) {
      found = true
      return
    }
    if (ts.isBreakStatement(node)) {
      if (node.label !== undefined || (loopDepth === 0 && switchDepth === 0)) found = true
      return
    }
    if (ts.isContinueStatement(node)) {
      if (node.label !== undefined || loopDepth === 0) found = true
      return
    }
    const isLoop = ts.isForStatement(node) || ts.isForInStatement(node)
      || ts.isForOfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node)
    const nextLoop = loopDepth + (isLoop ? 1 : 0)
    const nextSwitch = switchDepth + (ts.isSwitchStatement(node) ? 1 : 0)
    ts.forEachChild(node, (child) => { visit(child, nextLoop, nextSwitch) })
  }
  for (const stmt of block.statements) visit(stmt, 0, 0)
  return found
}

export function collectImportedGuards(sf: ts.SourceFile): ImportedGuards {
  const guardNames = new Set<string>()
  const namespaceNames = new Set<string>()
  for (const stmt of sf.statements) {
    if (
      !ts.isImportDeclaration(stmt)
      || stmt.importClause === undefined
      || stmt.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword
    ) {
      continue
    }
    if (stmt.importClause.name !== undefined && KNOWN_GUARD_NAMES.has(stmt.importClause.name.text)) {
      guardNames.add(stmt.importClause.name.text)
    }
    const bindings = stmt.importClause.namedBindings
    if (bindings === undefined) continue
    if (ts.isNamespaceImport(bindings)) {
      namespaceNames.add(bindings.name.text)
    } else if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue
        if (KNOWN_GUARD_NAMES.has((el.propertyName ?? el.name).text)) guardNames.add(el.name.text)
      }
    }
  }
  return { guardNames, namespaceNames }
}

export function collectModuleDeclarations(sf: ts.SourceFile): {
  moduleDeclaredNames: Set<string>
  localFns: Map<string, ts.FunctionLikeDeclaration>
} {
  const moduleDeclaredNames = new Set<string>()
  const localFns = new Map<string, ts.FunctionLikeDeclaration>()
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      moduleDeclaredNames.add(stmt.name.text)
      localFns.set(stmt.name.text, stmt)
    } else if ((ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name !== undefined) {
      moduleDeclaredNames.add(stmt.name.text)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, moduleDeclaredNames)
        if (
          ts.isIdentifier(decl.name)
          && decl.initializer !== undefined
          && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))
        ) {
          localFns.set(decl.name.text, decl.initializer)
        }
      }
    }
  }
  return { moduleDeclaredNames, localFns }
}

export function hasAuthExemptComment(source: string, node: ts.MethodDeclaration): boolean {
  const modifierStarts = (node.modifiers ?? [])
    .filter(m => !ts.isDecorator(m))
    .map(m => m.getFullStart())
  return [node.getFullStart(), ...modifierStarts, node.name.getFullStart()].some(pos =>
    (ts.getLeadingCommentRanges(source, pos) ?? []).some((range) => {
      const raw = source.slice(range.pos, range.end)
      let body: string
      if (raw.startsWith('/*')) {
        const endIdx = raw.endsWith('*/') ? -2 : undefined
        body = raw.slice(2, endIdx)
      } else {
        body = raw.replace(/^\/\/+/u, '')
      }
      const idx = body.indexOf(REMOTE_AUTH_EXEMPT_MARKER)
      if (idx === -1) return false
      const afterMarker = body.slice(idx + REMOTE_AUTH_EXEMPT_MARKER.length)
      const sameLine = afterMarker.split(/\r?\n/u, 1)[0] ?? ''
      return /\S/u.test(sameLine)
    }),
  )
}
