/**
 * Hardened `@Remote` owner-authorization AST invariant checker (fail-closed).
 *
 * Enforces: separate throwing vs safe-return helper propagation; generator rejection and
 * awaited/direct-returned `async` guards; abrupt-completion checks on `try ... finally`;
 * lexical/member/constructor-param/import shadowing defense; `static` vs instance separation;
 * class getter & call-argument purity; exact `@PublicRemote`/`@Remote` decorators, trusted
 * `this.ctx.invocation.peer.principal.kind` chains, and same-line `avenlo-remote-auth-exempt:` reasons.
 *
 * @module scripts/avenlo-gates/remote-auth
 */

import ts from 'typescript'
import {
  areCallArgsPure,
  areVarDeclsPure,
  blockHasAbruptCompletion,
  collectImportedGuards,
  collectModuleDeclarations,
  collectScopeBindings,
  evaluateStaticBool,
  getPrincipalPolarity,
  getStaticMemberName,
  hasAuthExemptComment,
  hasDecoratorNamed,
  isAsyncFn,
  isCtxRef,
  isGeneratorFn,
  isInvocationExpr,
  isOwnerLiteral,
  isPeerObjectExpr,
  isPrincipalKindRef,
  isPrincipalObjectExpr,
  isSafeRejectionLiteral,
  isStaticMember,
  isSymbolPropertyAccess,
  isVarDeclPure,
  KNOWN_GUARD_NAMES,
  REMOTE_AUTH_EXEMPT_MARKER,
  unwrapExpr,
  type CallContext,
  type GuardCtx,
  type GuardMode,
} from './remote-auth-expr.ts'
import { lineOf, normalizePosix, unwrapParens, type AvenloInvariantViolation } from './types.ts'

export { REMOTE_AUTH_EXEMPT_MARKER }

const isUnshadowedImportedGuard = (name: string, ctx: GuardCtx): boolean =>
  ctx.importedGuards.guardNames.has(name)
  && !ctx.shadowedNames.has(name)
  && !ctx.moduleDeclaredNames.has(name)
  && !ctx.localFns.has(name)

const isUnshadowedImportedNamespace = (name: string, ctx: GuardCtx): boolean =>
  ctx.importedGuards.namespaceNames.has(name)
  && !ctx.shadowedNames.has(name)
  && !ctx.moduleDeclaredNames.has(name)

const isUnshadowedThisGuardName = (name: string, ctx: GuardCtx): boolean =>
  KNOWN_GUARD_NAMES.has(name)
  && !ctx.classMethods.has(name)
  && !ctx.shadowedThisMembers.has(name)
  && !ctx.hasDynamicComputedMemberName

function fnBodyUnconditionallyThrows(
  fn: ts.FunctionLikeDeclaration,
  ctx: GuardCtx,
  visited: ReadonlySet<ts.Node>,
): boolean {
  if (visited.has(fn) || fn.body === undefined || isGeneratorFn(fn)) return false
  const nextVisited = new Set(visited)
  nextVisited.add(fn)
  const fnAsync = isAsyncFn(fn)
  const nextCtx: GuardCtx = {
    ...ctx,
    enclosingFnIsAsync: fnAsync,
    shadowedNames: collectScopeBindings(fn, ctx.shadowedNames),
  }
  if (ts.isBlock(fn.body)) return blockUnconditionallyThrows(fn.body, nextCtx, nextVisited)
  return isVerifiedThrowingExpr(fn.body, nextCtx, nextVisited, fnAsync ? 'direct-return' : 'discarded')
}

function isVerifiedThrowingExpr(
  expr: ts.Expression,
  ctx: GuardCtx,
  visited: ReadonlySet<ts.Node>,
  callCtx: CallContext,
): boolean {
  const inner = unwrapExpr(expr)
  if (ts.isAwaitExpression(inner)) {
    return isVerifiedThrowingExpr(inner.expression, ctx, visited, 'awaited')
  }
  if (!ts.isCallExpression(inner) || !areCallArgsPure(inner.arguments, ctx.classGetters)) return false
  const callee = unwrapParens(inner.expression)
  if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) {
    if (isGeneratorFn(callee) || (isAsyncFn(callee) && callCtx === 'discarded')) return false
    return fnBodyUnconditionallyThrows(callee, ctx, visited)
  }
  if (ts.isIdentifier(callee)) {
    if (ctx.shadowedNames.has(callee.text)) return false
    const local = ctx.localFns.get(callee.text)
    if (local !== undefined) {
      if (isGeneratorFn(local) || (isAsyncFn(local) && callCtx === 'discarded')) return false
      return fnBodyUnconditionallyThrows(local, ctx, visited)
    }
    return isUnshadowedImportedGuard(callee.text, ctx)
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const target = unwrapExpr(callee.expression)
    const name = callee.name.text
    if (target.kind === ts.SyntaxKind.ThisKeyword) {
      if (ctx.shadowedThisMembers.has(name) || ctx.hasDynamicComputedMemberName) return false
      const localMethod = ctx.classMethods.get(name)
      if (localMethod !== undefined) {
        if (isGeneratorFn(localMethod) || (isAsyncFn(localMethod) && callCtx === 'discarded')) return false
        return fnBodyUnconditionallyThrows(localMethod, ctx, visited)
      }
      return isUnshadowedThisGuardName(name, ctx)
    }
    return ts.isIdentifier(target)
      && isUnshadowedImportedNamespace(target.text, ctx)
      && KNOWN_GUARD_NAMES.has(name)
  }
  return false
}

function stmtUnconditionallyThrows(
  stmt: ts.Statement,
  ctx: GuardCtx,
  visited: ReadonlySet<ts.Node>,
): boolean {
  if (ts.isThrowStatement(stmt)) return true
  if (ts.isBlock(stmt)) return blockUnconditionallyThrows(stmt, ctx, visited)
  if (ts.isExpressionStatement(stmt)) return isVerifiedThrowingExpr(stmt.expression, ctx, visited, 'discarded')
  if (ts.isReturnStatement(stmt)) {
    return stmt.expression !== undefined
      && isVerifiedThrowingExpr(
        stmt.expression,
        ctx,
        visited,
        ctx.enclosingFnIsAsync ? 'direct-return' : 'discarded',
      )
  }
  if (ts.isIfStatement(stmt)) {
    const cond = evaluateStaticBool(stmt.expression)
    if (cond === true) return stmtUnconditionallyThrows(stmt.thenStatement, ctx, visited)
    if (cond === false) {
      return stmt.elseStatement !== undefined && stmtUnconditionallyThrows(stmt.elseStatement, ctx, visited)
    }
    return stmt.elseStatement !== undefined
      && stmtUnconditionallyThrows(stmt.thenStatement, ctx, visited)
      && stmtUnconditionallyThrows(stmt.elseStatement, ctx, visited)
  }
  if (ts.isTryStatement(stmt)) {
    if (stmt.finallyBlock !== undefined) {
      if (blockUnconditionallyThrows(stmt.finallyBlock, ctx, visited)) return true
      if (blockHasAbruptCompletion(stmt.finallyBlock)) return false
    }
    if (!blockUnconditionallyThrows(stmt.tryBlock, ctx, visited)) return false
    if (stmt.catchClause === undefined) {
      return stmt.finallyBlock === undefined || stmt.finallyBlock.statements.every(s => ts.isEmptyStatement(s))
    }
    return blockUnconditionallyThrows(stmt.catchClause.block, ctx, visited)
  }
  return false
}

function blockUnconditionallyThrows(block: ts.Block, ctx: GuardCtx, visited: ReadonlySet<ts.Node>): boolean {
  for (const stmt of block.statements) {
    if (ts.isEmptyStatement(stmt)) continue
    if (ts.isVariableStatement(stmt)) {
      if (!areVarDeclsPure(stmt, ctx.classGetters)) return false
      continue
    }
    return stmtUnconditionallyThrows(stmt, ctx, visited)
  }
  return false
}

function stmtRejectsSafely(
  stmt: ts.Statement,
  ctx: GuardCtx,
  visited: ReadonlySet<ts.Node>,
  mode: GuardMode,
): boolean {
  if (stmtUnconditionallyThrows(stmt, ctx, visited)) return true
  if (mode === 'allow-safe-return' && ts.isReturnStatement(stmt)) {
    return stmt.expression === undefined || isSafeRejectionLiteral(stmt.expression, ctx.classGetters)
  }
  if (ts.isBlock(stmt)) return statementsRejectSafely(stmt.statements, ctx, visited, mode)
  if (ts.isIfStatement(stmt)) {
    const cond = evaluateStaticBool(stmt.expression)
    if (cond === true) return stmtRejectsSafely(stmt.thenStatement, ctx, visited, mode)
    if (cond === false) {
      return stmt.elseStatement !== undefined && stmtRejectsSafely(stmt.elseStatement, ctx, visited, mode)
    }
    return stmt.elseStatement !== undefined
      && stmtRejectsSafely(stmt.thenStatement, ctx, visited, mode)
      && stmtRejectsSafely(stmt.elseStatement, ctx, visited, mode)
  }
  return false
}

function statementsRejectSafely(
  stmts: ts.NodeArray<ts.Statement>,
  ctx: GuardCtx,
  visited: ReadonlySet<ts.Node>,
  mode: GuardMode,
): boolean {
  for (const stmt of stmts) {
    if (ts.isEmptyStatement(stmt)) continue
    if (ts.isVariableStatement(stmt)) {
      if (!areVarDeclsPure(stmt, ctx.classGetters)) return false
      continue
    }
    return stmtRejectsSafely(stmt, ctx, visited, mode)
  }
  return false
}

function stmtUnconditionallyExits(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true
  if (ts.isBlock(stmt)) {
    for (const s of stmt.statements) {
      if (stmtUnconditionallyExits(s)) return true
      if (ts.isBreakStatement(s) || ts.isContinueStatement(s)) return false
    }
    return false
  }
  return ts.isIfStatement(stmt)
    && stmt.elseStatement !== undefined
    && stmtUnconditionallyExits(stmt.thenStatement)
    && stmtUnconditionallyExits(stmt.elseStatement)
}

function isValidSwitchGuard(stmt: ts.SwitchStatement, ctx: GuardCtx, mode: GuardMode): boolean {
  if (!isPrincipalKindRef(stmt.expression, ctx)) return false
  let hasDefault = false
  let pendingGroup: ts.CaseOrDefaultClause[] = []
  for (const clause of stmt.caseBlock.clauses) {
    pendingGroup.push(clause)
    if (clause.statements.length === 0) continue
    const includesDefault = pendingGroup.some(c => ts.isDefaultClause(c))
    const includesNonOwner = pendingGroup.some(c => ts.isCaseClause(c) && !isOwnerLiteral(c.expression))
    if (includesDefault) hasDefault = true
    if ((includesDefault || includesNonOwner) && !statementsRejectSafely(clause.statements, ctx, new Set(), mode)) {
      return false
    }
    pendingGroup = []
  }
  return hasDefault && !pendingGroup.some(c => ts.isDefaultClause(c))
}

function isStandAloneGuardExpr(rawExpr: ts.Expression, ctx: GuardCtx): boolean {
  let expr = unwrapExpr(rawExpr)
  if (ts.isAwaitExpression(expr)) expr = unwrapExpr(expr.expression)
  if (!ts.isCallExpression(expr) || !areCallArgsPure(expr.arguments, ctx.classGetters)) return false
  const callee = unwrapParens(expr.expression)
  if (ts.isIdentifier(callee)) return isUnshadowedImportedGuard(callee.text, ctx)
  if (ts.isPropertyAccessExpression(callee)) {
    const target = unwrapExpr(callee.expression)
    const name = callee.name.text
    if (target.kind === ts.SyntaxKind.ThisKeyword) return isUnshadowedThisGuardName(name, ctx)
    return ts.isIdentifier(target)
      && isUnshadowedImportedNamespace(target.text, ctx)
      && KNOWN_GUARD_NAMES.has(name)
  }
  return false
}

function isGuardExpression(expr: ts.Expression, ctx: GuardCtx, callCtx: CallContext): boolean {
  const inner = unwrapExpr(expr)
  if (ts.isAwaitExpression(inner)) return isGuardExpression(inner.expression, ctx, 'awaited')
  if (ts.isBinaryExpression(inner)) {
    const op = inner.operatorToken.kind
    const pol = getPrincipalPolarity(inner.left, ctx)
    if (
      (op === ts.SyntaxKind.AmpersandAmpersandToken && pol === 'non-owner')
      || (op === ts.SyntaxKind.BarBarToken && pol === 'owner')
    ) {
      return isVerifiedThrowingExpr(inner.right, ctx, new Set(), callCtx)
    }
  }
  if (ts.isConditionalExpression(inner)) {
    const pol = getPrincipalPolarity(inner.condition, ctx)
    if (pol === 'owner') return isVerifiedThrowingExpr(inner.whenFalse, ctx, new Set(), callCtx)
    if (pol === 'non-owner') return isVerifiedThrowingExpr(inner.whenTrue, ctx, new Set(), callCtx)
  }
  return false
}

function hasEnforcedPrincipalKindGuard(
  method: ts.MethodDeclaration,
  baseCtx: GuardCtx,
  mode: GuardMode,
  allowGeneratorEntrypoint = false,
): boolean {
  const body = method.body
  if (body === undefined || (!allowGeneratorEntrypoint && isGeneratorFn(method))) return false
  const ctxBindings = new Set<string>()
  const invocationBindings = new Set<string>()
  const peerObjBindings = new Set<string>()
  const principalObjBindings = new Set<string>()
  const principalBindings = new Set<string>()
  const ownerBoolBindings = new Set<string>()
  const nonOwnerBoolBindings = new Set<string>()
  const ctx: GuardCtx = {
    ...baseCtx,
    enclosingFnIsAsync: isAsyncFn(method),
    shadowedNames: collectScopeBindings(method, baseCtx.shadowedNames),
    ctxBindings, invocationBindings, peerObjBindings, principalObjBindings,
    principalBindings, ownerBoolBindings, nonOwnerBoolBindings,
  }
  for (let i = 0; i < body.statements.length; i += 1) {
    const stmt = body.statements[i]
    if (stmt === undefined || ts.isEmptyStatement(stmt)) continue
    if (ts.isVariableStatement(stmt)) {
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
      if (isConst && stmt.declarationList.declarations.length === 1) {
        const onlyDecl = stmt.declarationList.declarations[0]
        if (onlyDecl?.initializer !== undefined && isStandAloneGuardExpr(onlyDecl.initializer, ctx)) {
          return true
        }
      }
      for (const decl of stmt.declarationList.declarations) {
        if (!isVarDeclPure(decl, ctx.classGetters)) return false
        if (decl.initializer === undefined) continue
        if (isConst && ts.isIdentifier(decl.name)) {
          const name = decl.name.text
          if (isCtxRef(decl.initializer, ctx)) ctxBindings.add(name)
          else if (isInvocationExpr(decl.initializer, ctx)) invocationBindings.add(name)
          else if (isPeerObjectExpr(decl.initializer, ctx)) peerObjBindings.add(name)
          else if (isPrincipalObjectExpr(decl.initializer, ctx)) principalObjBindings.add(name)
          else if (isPrincipalKindRef(decl.initializer, ctx)) principalBindings.add(name)
          else {
            const pol = getPrincipalPolarity(decl.initializer, ctx)
            if (pol === 'owner') ownerBoolBindings.add(name)
            else if (pol === 'non-owner') nonOwnerBoolBindings.add(name)
          }
        }
      }
      continue
    }
    if (ts.isExpressionStatement(stmt) && isStandAloneGuardExpr(stmt.expression, ctx)) return true
    if (ts.isIfStatement(stmt)) {
      const pol = getPrincipalPolarity(stmt.expression, ctx)
      if (pol === 'non-owner') return stmtRejectsSafely(stmt.thenStatement, ctx, new Set(), mode)
      if (pol === 'owner') {
        if (stmt.elseStatement !== undefined) return stmtRejectsSafely(stmt.elseStatement, ctx, new Set(), mode)
        const nextStmt = body.statements[i + 1]
        return stmtUnconditionallyExits(stmt.thenStatement)
          && nextStmt !== undefined
          && stmtRejectsSafely(nextStmt, ctx, new Set(), mode)
      }
      return false
    }
    if (ts.isSwitchStatement(stmt)) return isValidSwitchGuard(stmt, ctx, mode)
    if (ts.isExpressionStatement(stmt)) return isGuardExpression(stmt.expression, ctx, 'discarded')
    if (ts.isReturnStatement(stmt) && stmt.expression !== undefined) {
      if (isStandAloneGuardExpr(stmt.expression, ctx)) return true
      return isGuardExpression(stmt.expression, ctx, ctx.enclosingFnIsAsync ? 'direct-return' : 'discarded')
    }
    return false
  }
  return false
}

interface LeadingCallEdge {
  readonly callee: string
  readonly awaitedOrReturnedInAsync: boolean
  readonly isDirectReturn: boolean
}

function extractLeadingThisCall(
  expr: ts.Expression,
  classGetters: ReadonlySet<string>,
  fnAsync: boolean,
  isDirectReturn: boolean,
): LeadingCallEdge | undefined {
  let inner = unwrapExpr(expr)
  let isAwaited = false
  if (ts.isAwaitExpression(inner)) {
    isAwaited = true
    inner = unwrapExpr(inner.expression)
  }
  if (
    ts.isCallExpression(inner)
    && areCallArgsPure(inner.arguments, classGetters)
    && ts.isPropertyAccessExpression(inner.expression)
    && unwrapExpr(inner.expression.expression).kind === ts.SyntaxKind.ThisKeyword
  ) {
    return {
      callee: inner.expression.name.text,
      awaitedOrReturnedInAsync: isAwaited || (isDirectReturn && fnAsync),
      isDirectReturn,
    }
  }
  return undefined
}

function getLeadingThisMethodCall(
  method: ts.MethodDeclaration,
  classGetters: ReadonlySet<string>,
  allowGeneratorEntrypoint = false,
): LeadingCallEdge | undefined {
  const body = method.body
  if (body === undefined || (!allowGeneratorEntrypoint && isGeneratorFn(method))) return undefined
  const fnAsync = isAsyncFn(method)
  for (const stmt of body.statements) {
    if (ts.isEmptyStatement(stmt)) continue
    if (ts.isVariableStatement(stmt)) {
      if (areVarDeclsPure(stmt, classGetters)) continue
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
      if (isConst && stmt.declarationList.declarations.length === 1) {
        const onlyDecl = stmt.declarationList.declarations[0]
        if (onlyDecl?.initializer !== undefined) {
          return extractLeadingThisCall(onlyDecl.initializer, classGetters, fnAsync, false)
        }
      }
      return undefined
    }
    const isDirectReturn = ts.isReturnStatement(stmt)
    const expr = ts.isExpressionStatement(stmt) || isDirectReturn ? stmt.expression : undefined
    if (expr === undefined) return undefined
    return extractLeadingThisCall(expr, classGetters, fnAsync, isDirectReturn)
  }
  return undefined
}

/** Result of scanning one AST for `@Remote` owner-authorization violations. */
export interface RemoteAuthScanResult {
  readonly remoteClasses: number
  readonly remoteMethods: number
  readonly violations: AvenloInvariantViolation[]
}

/** Check `@Remote` owner authorization on a pre-parsed `ts.SourceFile`. */
export function findRemoteAuthViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  source: string,
): RemoteAuthScanResult {
  const violations: AvenloInvariantViolation[] = []
  let remoteClasses = 0
  let remoteMethods = 0
  const importedGuards = collectImportedGuards(sf)
  const { moduleDeclaredNames, localFns } = collectModuleDeclarations(sf)

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const allMethods = node.members.filter(ts.isMethodDeclaration)
      const remotes = allMethods.filter(m => hasDecoratorNamed(m, 'Remote'))
      if (remotes.length > 0) {
        remoteClasses += 1
        remoteMethods += remotes.length
        const classMethods = new Map<string, ts.MethodDeclaration>()
        const classGetters = new Set<string>()
        const shadowedThisMembers = new Set<string>()
        let hasDynamicComputedMemberName = false
        for (const member of node.members) {
          if (ts.isConstructorDeclaration(member)) {
            for (const param of member.parameters) {
              if (ts.isParameterPropertyDeclaration(param, member) && ts.isIdentifier(param.name)) {
                shadowedThisMembers.add(param.name.text)
              }
            }
            continue
          }
          if (member.name !== undefined && ts.isPrivateIdentifier(member.name)) {
            violations.push({
              file: norm,
              line: lineOf(sf, member),
              rule: 'remote-no-es-private-member',
              what: `ES private member "${member.name.text}" on @Remote service breaks Cordis/Typert Proxy dispatch (use TypeScript private instead)`,
            })
          }
          if (isStaticMember(member)) continue
          if (member.name !== undefined && ts.isComputedPropertyName(member.name)) {
            const staticName = getStaticMemberName(member.name)
            if (staticName !== undefined) shadowedThisMembers.add(staticName)
            else if (isSymbolPropertyAccess(member.name.expression)) classGetters.add('__symbol_member__')
            else hasDynamicComputedMemberName = true
          }
          if (ts.isGetAccessorDeclaration(member)) {
            const name = getStaticMemberName(member.name)
            if (name !== undefined) {
              shadowedThisMembers.add(name)
              classGetters.add(name)
            }
          } else if (ts.isPropertyDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
            const name = getStaticMemberName(member.name)
            if (name !== undefined) shadowedThisMembers.add(name)
          } else if (ts.isMethodDeclaration(member) && member.body !== undefined) {
            const name = getStaticMemberName(member.name)
            if (name !== undefined) classMethods.set(name, member)
          }
        }
        const baseCtx: GuardCtx = {
          importedGuards, moduleDeclaredNames, localFns, classMethods, classGetters,
          shadowedThisMembers, hasDynamicComputedMemberName, shadowedNames: new Set(),
          enclosingFnIsAsync: false, ctxBindings: new Set(), invocationBindings: new Set(),
          peerObjBindings: new Set(), principalObjBindings: new Set(), principalBindings: new Set(),
          ownerBoolBindings: new Set(), nonOwnerBoolBindings: new Set(),
        }
        const throwing = new Set<string>()
        const safeReturn = new Set<string>()
        const callGraph = new Map<string, LeadingCallEdge>()
        const asyncMethods = new Set<string>()
        for (const method of allMethods) {
          if (isStaticMember(method) || method.body === undefined || isGeneratorFn(method)) continue
          const name = getStaticMemberName(method.name)
          if (name === undefined || shadowedThisMembers.has(name) || hasDynamicComputedMemberName) continue
          if (isAsyncFn(method)) asyncMethods.add(name)
          if (hasEnforcedPrincipalKindGuard(method, baseCtx, 'throw-only')) throwing.add(name)
          else if (hasEnforcedPrincipalKindGuard(method, baseCtx, 'allow-safe-return')) safeReturn.add(name)
          const edge = getLeadingThisMethodCall(method, classGetters)
          if (edge !== undefined) callGraph.set(name, edge)
        }
        let changed = true
        while (changed) {
          changed = false
          for (const [caller, edge] of callGraph) {
            if (throwing.has(edge.callee)) {
              const canPropagateThrow = !asyncMethods.has(edge.callee) || edge.awaitedOrReturnedInAsync
              if (canPropagateThrow && !throwing.has(caller)) {
                throwing.add(caller)
                changed = true
              } else if (edge.isDirectReturn && !safeReturn.has(caller) && !throwing.has(caller)) {
                safeReturn.add(caller)
                changed = true
              }
            } else if (edge.isDirectReturn && safeReturn.has(edge.callee) && !safeReturn.has(caller)) {
              safeReturn.add(caller)
              changed = true
            }
          }
        }
        for (const method of remotes) {
          const name = getStaticMemberName(method.name) ?? method.name.getText(sf)
          if (hasAuthExemptComment(source, method) || hasDecoratorNamed(method, 'PublicRemote')) continue
          let ok = false
          if (!isStaticMember(method)) {
            if (isGeneratorFn(method)) {
              if (method.body !== undefined) {
                if (hasEnforcedPrincipalKindGuard(method, baseCtx, 'throw-only', true)) {
                  ok = true
                } else if (!hasDynamicComputedMemberName) {
                  const edge = getLeadingThisMethodCall(method, classGetters, true)
                  if (
                    edge !== undefined
                    && !shadowedThisMembers.has(edge.callee)
                    && throwing.has(edge.callee)
                    && (!asyncMethods.has(edge.callee) || edge.awaitedOrReturnedInAsync)
                  ) {
                    ok = true
                  }
                }
              }
            } else {
              ok = throwing.has(name)
                || safeReturn.has(name)
                || (method.body !== undefined
                  && hasEnforcedPrincipalKindGuard(method, baseCtx, 'allow-safe-return'))
            }
          }
          if (!ok) {
            violations.push({
              file: norm,
              line: lineOf(sf, method),
              rule: 'remote-owner-auth',
              what: `@Remote method "${name}" does not reach an enforced principal.kind owner guard in its class`,
            })
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { remoteClasses, remoteMethods, violations }
}

/** Verify every `@Remote` method enforces a `principal.kind` owner guard or explicit exempt marker. */
export function findRemoteAuthViolations(file: string, source: string): RemoteAuthScanResult {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findRemoteAuthViolationsFromAst(norm, sf, source)
}
