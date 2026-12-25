/**
 * Hardened `@Remote` owner-authorization AST invariant checker.
 *
 * Prevents two bypasses:
 * 1. Exemption contagion: `avenlo-remote-auth-exempt:` / `@PublicRemote` marks ONLY that method
 *    and NEVER propagates along intra-class `callGraph` edges to callers.
 * 2. Read-only fake guards: bare `void this.ctx.invocation?.peer.principal.kind` or unread
 *    variable initializers do NOT satisfy the guard — `.principal.kind` (or a local binding
 *    derived from it) must actually participate in a conditional branch that rejects (throws or
 *    returns early) when unauthorized.
 *
 * @module scripts/avenlo-gates/remote-auth
 */

import ts from 'typescript'
import { lineOf, normalizePosix, unwrapParens, type AvenloInvariantViolation } from './types.ts'

/** Escape hatch comment for an intentionally public `@Remote` method. */
export const REMOTE_AUTH_EXEMPT_MARKER = 'avenlo-remote-auth-exempt:'

function hasDecoratorNamed(member: ts.MethodDeclaration, sf: ts.SourceFile, name: string): boolean {
  const decorators = ts.canHaveDecorators(member) ? ts.getDecorators(member) : undefined
  if (decorators === undefined) return false
  return decorators.some((dec) => {
    const expr = dec.expression
    if (ts.isIdentifier(expr)) return expr.text === name
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) return expr.expression.text === name
    return expr.getText(sf).startsWith(name)
  })
}

function hasRemoteDecorator(member: ts.MethodDeclaration, sf: ts.SourceFile): boolean {
  return hasDecoratorNamed(member, sf, 'Remote')
}

function hasPublicRemoteDecorator(member: ts.MethodDeclaration, sf: ts.SourceFile): boolean {
  return hasDecoratorNamed(member, sf, 'PublicRemote')
}

function isPrincipalKindExpr(node: ts.Node): boolean {
  let found = false
  const visit = (child: ts.Node): void => {
    if (found) return
    if (
      ts.isPropertyAccessExpression(child)
      && child.name.text === 'kind'
      && ts.isPropertyAccessExpression(child.expression)
      && child.expression.name.text === 'principal'
    ) {
      found = true
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function referencesAnyName(node: ts.Node, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false
  let found = false
  const visit = (child: ts.Node): void => {
    if (found) return
    if (ts.isIdentifier(child) && names.has(child.text)) {
      found = true
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function branchRejects(node: ts.Node): boolean {
  let rejects = false
  const visit = (child: ts.Node): void => {
    if (rejects) return
    if (ts.isThrowStatement(child) || ts.isReturnStatement(child)) {
      rejects = true
      return
    }
    // Nested function bodies do not reject the enclosing RPC method.
    if (ts.isFunctionLike(child)) return
    ts.forEachChild(child, visit)
  }
  visit(node)
  return rejects
}

/**
 * Verify that `body` does not merely read `.principal.kind`, but actually branches on it
 * (or on a local variable initialized from it) to reject unauthorized callers via `throw`
 * or early `return`.
 */
function hasEnforcedPrincipalKindGuard(body: ts.Block): boolean {
  const principalBindings = new Set<string>()
  const collectBindings = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer !== undefined
      && isPrincipalKindExpr(node.initializer)
    ) {
      principalBindings.add(node.name.text)
    }
    ts.forEachChild(node, collectBindings)
  }
  ts.forEachChild(body, collectBindings)

  const testsPrincipal = (expr: ts.Node): boolean =>
    isPrincipalKindExpr(expr) || referencesAnyName(expr, principalBindings)

  let enforced = false
  const visit = (node: ts.Node): void => {
    if (enforced || ts.isFunctionLike(node)) return
    if (ts.isIfStatement(node) && testsPrincipal(node.expression)) {
      if (branchRejects(node.thenStatement) || (node.elseStatement !== undefined && branchRejects(node.elseStatement))) {
        enforced = true
        return
      }
    }
    if (ts.isSwitchStatement(node) && testsPrincipal(node.expression)) {
      if (branchRejects(node.caseBlock)) {
        enforced = true
        return
      }
    }
    if (ts.isConditionalExpression(node) && testsPrincipal(node.condition)) {
      // A ternary guard returning or calling a rejecting helper inside an expression.
      enforced = true
      return
    }
    if (ts.isBinaryExpression(node) && (
      node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      || node.operatorToken.kind === ts.SyntaxKind.BarBarToken
    )) {
      const left = unwrapParens(node.left)
      const right = unwrapParens(node.right)
      if (testsPrincipal(left) && ts.isCallExpression(right)) {
        enforced = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(body, visit)
  return enforced
}

function collectThisMethodCalls(node: ts.Node): Set<string> {
  const calls = new Set<string>()
  const visit = (child: ts.Node): void => {
    if (
      ts.isCallExpression(child)
      && ts.isPropertyAccessExpression(child.expression)
      && child.expression.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      calls.add(child.expression.name.text)
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return calls
}

function hasAuthExemptComment(source: string, node: ts.MethodDeclaration): boolean {
  const modifierStarts = (node.modifiers ?? [])
    .filter(modifier => !ts.isDecorator(modifier))
    .map(modifier => modifier.getFullStart())
  const starts = [node.getFullStart(), ...modifierStarts, node.name.getFullStart()]
  return starts.some(pos => (ts.getLeadingCommentRanges(source, pos) ?? [])
    .some(range => source.slice(range.pos, range.end).includes(REMOTE_AUTH_EXEMPT_MARKER)))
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

  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const methods = node.members.filter(ts.isMethodDeclaration)
      const remotes = methods.filter(m => hasRemoteDecorator(m, sf))
      if (remotes.length > 0) {
        remoteClasses += 1
        remoteMethods += remotes.length

        for (const member of node.members) {
          if (member.name !== undefined && ts.isPrivateIdentifier(member.name)) {
            violations.push({
              file: norm,
              line: lineOf(sf, member),
              rule: 'remote-no-es-private-member',
              what: `ES private member "${member.name.text}" on @Remote service breaks Cordis/Typert Proxy dispatch (use TypeScript private instead)`,
            })
          }
        }

        // Separate real auth-enforcing guards from per-method exemptions: exemptions NEVER propagate.
        const authGuarded = new Set<string>()
        const exemptMethods = new Set<string>()
        const callGraph = new Map<string, Set<string>>()

        for (const method of methods) {
          const name = ts.isIdentifier(method.name) || ts.isStringLiteralLike(method.name)
            ? method.name.text
            : method.name.getText(sf)
          if (method.body === undefined) continue
          if (hasEnforcedPrincipalKindGuard(method.body)) {
            authGuarded.add(name)
          }
          if (hasAuthExemptComment(source, method) || hasPublicRemoteDecorator(method, sf)) {
            exemptMethods.add(name)
          }
          const existing = callGraph.get(name) ?? new Set<string>()
          for (const callee of collectThisMethodCalls(method.body)) existing.add(callee)
          callGraph.set(name, existing)
        }

        let changed = true
        while (changed) {
          changed = false
          for (const [caller, callees] of callGraph) {
            if (authGuarded.has(caller)) continue
            for (const callee of callees) {
              if (authGuarded.has(callee)) {
                authGuarded.add(caller)
                changed = true
                break
              }
            }
          }
        }

        for (const method of remotes) {
          const name = ts.isIdentifier(method.name) || ts.isStringLiteralLike(method.name)
            ? method.name.text
            : method.name.getText(sf)
          if (!authGuarded.has(name) && !exemptMethods.has(name)) {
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

/**
 * Verify every `@Remote` method in an Avenlo class transitively reaches an enforced `principal.kind`
 * owner guard (or is explicitly annotated with `avenlo-remote-auth-exempt:` / `@PublicRemote` on
 * that method itself).
 */
export function findRemoteAuthViolations(file: string, source: string): RemoteAuthScanResult {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findRemoteAuthViolationsFromAst(norm, sf, source)
}
