/**
 * Enforce Avenlo architectural, security, isolation, and lock invariants via TypeScript AST and
 * repository checks, replacing unstructured prose rules with executable CI verification.
 */

import { createHash } from 'node:crypto'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, posix, relative, resolve } from 'node:path'
import ts from 'typescript'

const defaultDshRoot = resolve(import.meta.dirname, '..')

/** Escape hatch comment for an intentionally public `@Remote` method. */
export const REMOTE_AUTH_EXEMPT_MARKER = 'avenlo-remote-auth-exempt:'

/** Approved `ctx.pluginState.register(domain)` owners by Avenlo package directory name. */
export const ALLOWED_PLUGIN_STATE_DOMAINS: Readonly<Record<string, readonly string[]>> = {
  companion: ['avenlo-companion', 'avenlo-companion-posture'],
  graph: ['avenlo-graph-selection'],
  observation: ['avenlo-observation'],
  pet: ['avenlo-pet'],
  practice: ['avenlo-practice'],
  voice: ['avenlo-voice'],
}

const REQUIRED_WEB_APP_HOST_PACKAGES = [
  '@deepseek-ai/dsh-avenlo-memory',
  '@deepseek-ai/dsh-avenlo-graph',
  '@deepseek-ai/dsh-avenlo-companion',
  '@deepseek-ai/dsh-avenlo-voice',
  '@deepseek-ai/dsh-avenlo-pet',
  '@deepseek-ai/dsh-avenlo-observation',
  '@deepseek-ai/dsh-avenlo-explain',
  '@deepseek-ai/dsh-avenlo-practice',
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

/** One executable invariant violation found in source, config, or docs. */
export interface AvenloInvariantViolation {
  /** Repository-relative path using `/` separators. */
  readonly file: string
  /** One-based line number (1 when file-level). */
  readonly line: number
  /** Stable invariant rule identifier. */
  readonly rule: string
  /** Human-readable explanation of what broke. */
  readonly what: string
}

function normalizePosix(p: string): string {
  return p.replaceAll('\\', '/')
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function collectStringConstants(sf: ts.SourceFile, into: Map<string, string>): void {
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer !== undefined
      && ts.isStringLiteralLike(node.initializer)
    ) {
      into.set(node.name.text, node.initializer.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

function avenloHostPackageName(file: string): string | undefined {
  const match = /^packages\/avenlo\/([^/]+)\/src\//.exec(normalizePosix(file))
  return match?.[1]
}

/**
 * Check plugin-state domain isolation, forbidden `MODEL_CONTEXT` access, and forbidden
 * `sessionController.prompt()` spoofing using a pre-parsed `ts.SourceFile`.
 */
function findPluginStateViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  packageConstants: ReadonlyMap<string, string> = new Map(),
): AvenloInvariantViolation[] {
  const localConstants = new Map<string, string>(packageConstants)
  collectStringConstants(sf, localConstants)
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
      const target = node.expression.expression

      if (prop === 'prompt' && ts.isPropertyAccessExpression(target) && target.name.text === 'sessionController') {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-direct-session-prompt',
          what: 'Avenlo plugins must not call sessionController.prompt() directly for non-human inputs',
        })
      }

      if (prop === 'prompt' && ts.isIdentifier(target) && target.text === 'sessionController') {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-direct-session-prompt',
          what: 'Avenlo plugins must not call sessionController.prompt() directly for non-human inputs',
        })
      }

      if (
        prop === 'register'
        && (
          (ts.isPropertyAccessExpression(target) && target.name.text === 'pluginState')
          || (ts.isIdentifier(target) && target.text === 'pluginState')
        )
      ) {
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

/**
 * Check plugin-state domain isolation, forbidden `MODEL_CONTEXT` access, and forbidden
 * `sessionController.prompt()` spoofing in one Avenlo source file.
 */
export function findPluginStateViolations(
  file: string,
  source: string,
  packageConstants: ReadonlyMap<string, string> = new Map(),
): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findPluginStateViolationsFromAst(norm, sf, packageConstants)
}

function getObjectProperty(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : undefined
      if (key === name) return prop.initializer
    }
  }
  return undefined
}

function containsIdentifier(node: ts.Node, targetName: string): boolean {
  let found = false
  const visit = (child: ts.Node): void => {
    if (found) return
    if (ts.isIdentifier(child) && child.text === targetName) {
      found = true
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function findProtectedContextViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'context'
      && (
        (ts.isPropertyAccessExpression(node.expression.expression) && node.expression.expression.name.text === 'systemPrompt')
        || (ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'systemPrompt')
      )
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

/**
 * Verify every `systemPrompt.context({ ... })` call in Avenlo source uses `required: true` and
 * `interpolate: false`, and that `avenlo-companion:expression` never injects `avenloMemoryDigest`.
 */
export function findProtectedContextViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findProtectedContextViolationsFromAst(norm, sf)
}

function hasRemoteDecorator(member: ts.MethodDeclaration, sf: ts.SourceFile): boolean {
  const decorators = ts.canHaveDecorators(member) ? ts.getDecorators(member) : undefined
  if (decorators === undefined) return false
  return decorators.some((dec) => {
    const expr = dec.expression
    if (ts.isIdentifier(expr)) return expr.text === 'Remote'
    if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression)) return expr.expression.text === 'Remote'
    return expr.getText(sf).startsWith('Remote')
  })
}

function hasPrincipalKindAccess(node: ts.Node): boolean {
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

function findRemoteAuthViolationsFromAst(norm: string, sf: ts.SourceFile, source: string): {
  readonly remoteClasses: number
  readonly remoteMethods: number
  readonly violations: AvenloInvariantViolation[]
} {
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

        const guarded = new Set<string>()
        const callGraph = new Map<string, Set<string>>()

        for (const method of methods) {
          const name = ts.isIdentifier(method.name) || ts.isStringLiteralLike(method.name)
            ? method.name.text
            : method.name.getText(sf)
          if (method.body === undefined) continue
          if (hasPrincipalKindAccess(method.body) || hasAuthExemptComment(source, method)) {
            guarded.add(name)
          }
          const existing = callGraph.get(name) ?? new Set<string>()
          for (const callee of collectThisMethodCalls(method.body)) existing.add(callee)
          callGraph.set(name, existing)
        }

        let changed = true
        while (changed) {
          changed = false
          for (const [caller, callees] of callGraph) {
            if (guarded.has(caller)) continue
            for (const callee of callees) {
              if (guarded.has(callee)) {
                guarded.add(caller)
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
          if (!guarded.has(name)) {
            violations.push({
              file: norm,
              line: lineOf(sf, method),
              rule: 'remote-owner-auth',
              what: `@Remote method "${name}" does not reach a principal.kind owner guard in its class`,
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
 * Verify every `@Remote` method in an Avenlo class transitively reaches a `principal.kind` owner
 * authorization check within its class call graph (unless explicitly marked with
 * `avenlo-remote-auth-exempt:`).
 */
export function findRemoteAuthViolations(file: string, source: string): {
  readonly remoteClasses: number
  readonly remoteMethods: number
  readonly violations: AvenloInvariantViolation[]
} {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findRemoteAuthViolationsFromAst(norm, sf, source)
}

const WORKAROUND_MARKER_CASE_INSENSITIVE = /\b(?:WORKAROUND|TEMP\s+FIX)\b|\b(?:HACK|TEMPORARY)\s*:/i
const WORKAROUND_MARKER_UPPERCASE = /\b(?:HACK|TEMPORARY)\b/
const ESLINT_DISABLE_MARKER = /\beslint-disable(?:-next-line|-line)?\b/
const OXLINT_DISABLE_MARKER = /\boxlint-disable(?:-next-line|-line)?\b/
const OXLINT_DISABLE_REASON = /--[ \t]*(\S[^\r\n]*)/

function matchWorkaroundMarker(commentText: string): string | undefined {
  return WORKAROUND_MARKER_CASE_INSENSITIVE.exec(commentText)?.[0]
    ?? WORKAROUND_MARKER_UPPERCASE.exec(commentText)?.[0]
}

function collectCommentViolations(
  norm: string,
  sf: ts.SourceFile,
  source: string,
  checkComment: (commentText: string) => Omit<AvenloInvariantViolation, 'file' | 'line'> | undefined,
): AvenloInvariantViolation[] {
  const seen = new Set<number>()
  const violations: AvenloInvariantViolation[] = []
  const inspectRange = (range: ts.CommentRange): void => {
    if (seen.has(range.pos)) return
    seen.add(range.pos)
    const finding = checkComment(source.slice(range.pos, range.end))
    if (finding !== undefined) {
      violations.push({
        file: norm,
        line: sf.getLineAndCharacterOfPosition(range.pos).line + 1,
        rule: finding.rule,
        what: finding.what,
      })
    }
  }
  const inspectLeading = (pos: number): void => {
    const leading = ts.getLeadingCommentRanges(source, pos)
    if (leading !== undefined) {
      for (const range of leading) inspectRange(range)
    }
  }
  const inspectTrailing = (end: number): void => {
    const trailing = ts.getTrailingCommentRanges(source, end)
    if (trailing !== undefined) {
      for (const range of trailing) inspectRange(range)
    }
  }
  const visitJsxChildren = (children: ts.NodeArray<ts.JsxChild>): void => {
    for (const child of children) {
      if (ts.isJsxExpression(child)) {
        const openBrace = child.getFirstToken(sf)
        if (openBrace !== undefined && openBrace.kind === ts.SyntaxKind.OpenBraceToken) {
          inspectTrailing(openBrace.end)
        }
        if (child.expression !== undefined) visit(child.expression, false, false)
        const closeBrace = child.getLastToken(sf)
        if (closeBrace !== undefined && closeBrace.kind === ts.SyntaxKind.CloseBraceToken) {
          inspectLeading(closeBrace.pos)
        }
      } else if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) {
        visit(child, true, true)
      }
    }
  }
  const visit = (node: ts.Node, skipLeading: boolean, skipTrailing: boolean): void => {
    if (ts.isJsxElement(node)) {
      visit(node.openingElement, skipLeading, true)
      visitJsxChildren(node.children)
      visit(node.closingElement, true, skipTrailing)
      return
    }
    if (ts.isJsxFragment(node)) {
      visit(node.openingFragment, skipLeading, true)
      visitJsxChildren(node.children)
      visit(node.closingFragment, true, skipTrailing)
      return
    }
    if (ts.isTemplateExpression(node)) {
      if (!skipLeading) inspectLeading(node.head.pos)
      let prevEnd = node.head.end
      for (const span of node.templateSpans) {
        inspectTrailing(prevEnd)
        visit(span.expression, false, false)
        prevEnd = span.literal.end
      }
      if (!skipTrailing) inspectTrailing(node.end)
      return
    }
    const kind = node.kind
    if (kind >= ts.SyntaxKind.FirstToken && kind <= ts.SyntaxKind.LastToken) {
      if (
        !skipLeading
        && kind !== ts.SyntaxKind.JsxText
        && kind !== ts.SyntaxKind.JsxTextAllWhiteSpaces
        && kind !== ts.SyntaxKind.TemplateMiddle
        && kind !== ts.SyntaxKind.TemplateTail
      ) {
        inspectLeading(node.pos)
      }
      if (
        !skipTrailing
        && kind !== ts.SyntaxKind.JsxText
        && kind !== ts.SyntaxKind.JsxTextAllWhiteSpaces
        && kind !== ts.SyntaxKind.TemplateHead
        && kind !== ts.SyntaxKind.TemplateMiddle
      ) {
        inspectTrailing(node.end)
      }
      return
    }
    const children = node.getChildren(sf)
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]
      if (child === undefined) continue
      visit(child, skipLeading && i === 0, skipTrailing && i === children.length - 1)
    }
  }

  visit(sf, false, false)
  violations.sort((left, right) => left.line - right.line)
  return violations
}

/**
 * Reject banned bypass-marker or temporary-patch marker comments using a pre-parsed
 * `ts.SourceFile` for position lookup.
 */
export function findWorkaroundCommentViolationsFromAst(norm: string, sf: ts.SourceFile, source: string): AvenloInvariantViolation[] {
  return collectCommentViolations(norm, sf, source, (commentText) => {
    const marker = matchWorkaroundMarker(commentText)
    return marker === undefined
      ? undefined
      : {
        rule: 'no-workaround-comments',
        what: `Avenlo source must not leave "${marker}" marker comments; fix root cause instead`,
      }
  })
}

/**
 * Reject banned bypass-marker or temporary-patch marker comments inside Avenlo source files
 * using the TypeScript lexical scanner (ignoring identifiers, string literals, and normal
 * lowercase prose such as "temporary lease").
 */
export function findWorkaroundCommentViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findWorkaroundCommentViolationsFromAst(norm, sf, source)
}

/**
 * Reject inert ESLint suppression directive comments using a pre-parsed `ts.SourceFile`
 * for line lookup (repository lint uses oxlint, so ESLint directives are non-functional).
 */
export function findEslintDisableViolationsFromAst(norm: string, sf: ts.SourceFile, source: string): AvenloInvariantViolation[] {
  return collectCommentViolations(norm, sf, source, (commentText) => {
    const match = ESLINT_DISABLE_MARKER.exec(commentText)
    return match === null
      ? undefined
      : {
        rule: 'no-eslint-disable-comments',
        what: `Avenlo source must not leave inert "${match[0]}" comment; repository uses oxlint and clean types instead`,
      }
  })
}

/**
 * Reject inert ESLint suppression directive comments inside Avenlo and desktop source files.
 */
export function findEslintDisableViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findEslintDisableViolationsFromAst(norm, sf, source)
}

/**
 * Reject `oxlint-disable` suppression directives lacking a non-empty `-- <reason>` justification
 * using a pre-parsed `ts.SourceFile` for position lookup.
 */
export function findUnjustifiedOxlintDisableViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  source: string,
): AvenloInvariantViolation[] {
  return collectCommentViolations(norm, sf, source, (commentText) => {
    const match = OXLINT_DISABLE_MARKER.exec(commentText)
    if (match === null) return undefined
    const body = commentText.replace(/\*\/$/, '')
    const reasonMatch = OXLINT_DISABLE_REASON.exec(body.slice(match.index + match[0].length))
    if (reasonMatch !== null && reasonMatch[1] !== undefined && reasonMatch[1].trim().length > 0) {
      return undefined
    }
    return {
      rule: 'no-unjustified-oxlint-disable',
      what: `Avenlo source must justify "${match[0]}" with a non-empty "-- <reason>" comment`,
    }
  })
}

/**
 * Reject `oxlint-disable` directives lacking a non-empty `-- <reason>` justification.
 */
export function findUnjustifiedOxlintDisableViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findUnjustifiedOxlintDisableViolationsFromAst(norm, sf, source)
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression
  }
  return current
}

/**
 * Permanently lock zero `as unknown as` type assertions using a pre-parsed `ts.SourceFile`.
 */
export function findUnknownCastViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isAsExpression(node)) {
      const inner = unwrapParens(node.expression)
      if (ts.isAsExpression(inner) && inner.type.kind === ts.SyntaxKind.UnknownKeyword) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-unknown-casts-in-avenlo',
          what: 'Avenlo source must not use `as unknown as` type assertions; narrow types cleanly instead',
        })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/**
 * Permanently lock zero `as unknown as` type assertions across all Avenlo host and UI packages.
 */
export function findUnknownCastViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findUnknownCastViolationsFromAst(norm, sf)
}

const TS_IGNORE_MARKER = /@ts-(?:ignore|nocheck)\b/

/**
 * Reject silent empty `catch {}` blocks and empty `.catch(() => {})` handlers using a pre-parsed
 * `ts.SourceFile`.
 */
export function findEmptyCatchViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-empty-catch-in-avenlo',
        what: 'Avenlo source must not swallow errors in an empty catch block; log or handle explicitly',
      })
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'catch'
    ) {
      const handler = node.arguments[0]
      if (
        handler !== undefined
        && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))
        && ts.isBlock(handler.body)
        && handler.body.statements.length === 0
      ) {
        violations.push({
          file: norm,
          line: lineOf(sf, handler),
          rule: 'no-empty-catch-in-avenlo',
          what: 'Avenlo source must not swallow rejections in an empty .catch(() => {}) handler; log or handle explicitly',
        })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/** Reject silent empty `catch {}` blocks and empty `.catch(() => {})` handlers in Avenlo source. */
export function findEmptyCatchViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findEmptyCatchViolationsFromAst(norm, sf)
}

/**
 * Reject `as any` casts and TypeScript suppression directives using a pre-parsed `ts.SourceFile`.
 */
export function findUnsafeTypeEscapeViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  source: string,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isAsExpression(node) && node.type.kind === ts.SyntaxKind.AnyKeyword) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-as-any-in-avenlo',
        what: 'Avenlo source must not use `as any`; narrow types cleanly instead',
      })
    } else if (ts.isAsExpression(node) && node.type.kind === ts.SyntaxKind.NeverKeyword) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-as-never-in-avenlo',
        what: 'Avenlo source must not use `as never`; declare or narrow types cleanly instead',
      })
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  violations.push(
    ...collectCommentViolations(norm, sf, source, (commentText) => {
      const match = TS_IGNORE_MARKER.exec(commentText)
      return match === null
        ? undefined
        : {
          rule: 'no-ts-ignore-in-avenlo',
          what: `Avenlo source must not suppress TypeScript with "${match[0]}"`,
        }
    }),
  )
  return violations
}

/** Reject `as any` casts and TypeScript suppression directives in Avenlo source. */
export function findUnsafeTypeEscapeViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findUnsafeTypeEscapeViolationsFromAst(norm, sf, source)
}

/** Manifest shape for the per-file line-count ratchet (`scripts/avenlo-file-size-ratchet.json`). */
export interface FileSizeRatchetConfig {
  readonly maxNewFileLines: number
  readonly legacyCeilings: Readonly<Record<string, number>>
}

function loadFileSizeRatchet(dshRoot: string): FileSizeRatchetConfig | undefined {
  const ratchetPath = resolve(dshRoot, 'scripts/avenlo-file-size-ratchet.json')
  if (!existsSync(ratchetPath)) return undefined
  return JSON.parse(readFileSync(ratchetPath, 'utf8')) as FileSizeRatchetConfig
}

/**
 * Enforce that new Avenlo source files stay at or below `maxNewFileLines` and existing oversized
 * files never exceed their recorded post-slimming ceiling.
 */
export function findFileSizeRatchetViolations(
  file: string,
  source: string,
  ratchet: FileSizeRatchetConfig,
): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const lineCount = source.split(/\r?\n/).length
  const ceiling = ratchet.legacyCeilings[norm] ?? ratchet.maxNewFileLines
  if (lineCount <= ceiling) return []
  return [{
    file: norm,
    line: ceiling + 1,
    rule: 'file-size-ratchet',
    what: `file has ${String(lineCount)} lines, exceeding its ceiling of ${String(ceiling)} lines; split cohesive logic into a helper module instead of growing monoliths`,
  }]
}

const LOCAL_PATH_PATTERN = /[a-z]:\\(?:project|Users)\\/i

function findLocalLeakViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text.includes('dsh-plugins')) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-dsh-plugins-import',
          what: `source must not import from local reference directory "${node.moduleSpecifier.text}"`,
        })
      }
    } else if (ts.isStringLiteralLike(node) && LOCAL_PATH_PATTERN.test(node.text)) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-hardcoded-local-path',
        what: `source embeds hardcoded local machine path "${node.text.slice(0, 60)}"`,
      })
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/**
 * Reject imports from local-only `dsh-plugins` or hardcoded local machine paths in Avenlo source.
 */
export function findLocalLeakViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findLocalLeakViolationsFromAst(norm, sf)
}

const ALLOWED_APPLY_BASE_METHODS = new Set(['previewPersona', 'updatePersona'])

function findCompanionBoundaryViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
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

/**
 * Enforce companion base-persona CAS confirmation boundaries (`applyBase` only inside
 * `previewPersona`/`updatePersona`) and orphan-subagent guarding in `assertLiveRootSession`.
 */
export function findCompanionBoundaryViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findCompanionBoundaryViolationsFromAst(norm, sf)
}

/**
 * Verify core kernel & upstream lock invariants (`SESSION_FORMAT_VERSION = 4`, untouched
 * `packages/llm/llm/src/message.ts`, and `docs/upstream/dsh-source.json` lock consistency).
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

  const outerRoot = resolve(dshRoot, '..')
  const lockPath = resolve(outerRoot, 'docs/upstream/dsh-source.json')
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {
      readonly packageManager?: string
      readonly nodeEngines?: string
      readonly licenseSha256?: string
    }
    const pkg = JSON.parse(readFileSync(resolve(dshRoot, 'package.json'), 'utf8')) as {
      readonly packageManager?: string
      readonly engines?: { readonly node?: string }
    }
    if (lock.packageManager !== undefined && pkg.packageManager !== lock.packageManager) {
      violations.push({
        file: 'package.json',
        line: 1,
        rule: 'upstream-lock-package-manager',
        what: `packageManager "${pkg.packageManager ?? ''}" does not match docs/upstream/dsh-source.json "${lock.packageManager}"`,
      })
    }
    if (lock.nodeEngines !== undefined && pkg.engines?.node !== lock.nodeEngines) {
      violations.push({
        file: 'package.json',
        line: 1,
        rule: 'upstream-lock-node-engines',
        what: `engines.node "${pkg.engines?.node ?? ''}" does not match docs/upstream/dsh-source.json "${lock.nodeEngines}"`,
      })
    }
    const licensePath = resolve(dshRoot, 'LICENSE')
    if (lock.licenseSha256 !== undefined && existsSync(licensePath)) {
      const actual = createHash('sha256').update(readFileSync(licensePath)).digest('hex').toUpperCase()
      if (actual !== lock.licenseSha256.toUpperCase()) {
        violations.push({
          file: 'LICENSE',
          line: 1,
          rule: 'upstream-lock-license-sha256',
          what: `dsh/LICENSE SHA-256 ${actual} does not match docs/upstream/dsh-source.json ${lock.licenseSha256}`,
        })
      }
    }
  }

  return violations
}

/**
 * Verify web-app bundle wiring and standalone knowledge plugin isolation & exports.
 */
export function findBundleWiringViolations(dshRoot: string): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const webAppPatchRel = 'packages/bundle/web-app/cordis.patch.yml'
  const webAppPatch = readFileSync(resolve(dshRoot, webAppPatchRel), 'utf8')
  for (const pkg of [...REQUIRED_WEB_APP_HOST_PACKAGES, ...REQUIRED_WEB_APP_UI_PACKAGES]) {
    if (!webAppPatch.includes(pkg)) {
      violations.push({
        file: webAppPatchRel,
        line: 1,
        rule: 'web-app-bundle-wiring',
        what: `missing required Avenlo bundle entry "${pkg}"`,
      })
    }
  }
  if (!webAppPatch.includes('@deepseek-ai/dsh-avenlo-explain/tool-deferral')) {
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

  if (webAppPatch.includes('@deepseek-ai/dsh-avenlo-knowledge') || webAppPatch.includes('@deepseek-ai/dsh-client-ui-avenlo-knowledge')) {
    violations.push({
      file: webAppPatchRel,
      line: 1,
      rule: 'knowledge-standalone-wiring',
      what: 'knowledge plugins must stay isolated in packages/avenlo/knowledge/cordis.patch.yml, not web-app/cordis.patch.yml',
    })
  }

  const kbPatchRel = 'packages/avenlo/knowledge/cordis.patch.yml'
  const kbPatch = readFileSync(resolve(dshRoot, kbPatchRel), 'utf8')
  for (const required of ['@deepseek-ai/dsh-avenlo-knowledge/raglite', '@deepseek-ai/dsh-client-ui-avenlo-knowledge']) {
    if (!kbPatch.includes(required)) {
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

function findReflectAndToolArgViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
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

/**
 * Detect unbound `Reflect.get(obj, fn)(...)` calls (which lose `this` on native Set/Map)
 * and ad-hoc `Reflect.get(args, ...)` reads inside `defineTool.execute()`.
 */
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
    if (left !== undefined && right !== undefined) return left + right
    return undefined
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

function findToolContractViolationsFromAst(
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

/**
 * Enforce Poteto Layer-2 guiding invariants encoded from real historical regressions:
 * 1. `no-raw-ctx-plan-mode`: preset-isolated `planMode` must resolve via `agentPresets.serviceFor(..., 'planMode')` first.
 * 2. `no-timed-webrtc-unmute`: WebRTC `<audio>` must never unmute inside a fixed `setTimeout`.
 * 3. `memory-content-keys-exhaustive`: `store-usage.ts` must cover `keyof MemoryRecord` exhaustively via `satisfies`.
 */
export function findPotetoBoundaryViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  // 1. Preset-isolated planMode guard (P1-H3), scoped per function/method rather than file-wide
  if (norm.startsWith('packages/avenlo/') || norm.startsWith('packages/api/session-controller/src/')) {
    interface PlanScope {
      usesServiceFor: boolean
      readonly rawGets: ts.CallExpression[]
    }
    const isFunctionScope = (node: ts.Node): boolean =>
      ts.isFunctionDeclaration(node)
      || ts.isMethodDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isConstructorDeclaration(node)
      || ts.isGetAccessorDeclaration(node)
      || ts.isSetAccessorDeclaration(node)
    const scopes: PlanScope[] = [{ usesServiceFor: false, rawGets: [] }]
    const flushScope = (scope: PlanScope): void => {
      if (scope.usesServiceFor) return
      for (const call of scope.rawGets) {
        violations.push({
          file: norm,
          line: lineOf(sf, call),
          rule: 'no-raw-ctx-plan-mode',
          what: 'Do not read preset-isolated planMode via raw ctx.get(\'planMode\') alone; resolve via agentPresets.serviceFor(agent, \'planMode\') first (see packages/api/session-controller/src/control.ts readPlanModeSeam)',
        })
      }
    }
    const scanPlan = (node: ts.Node): void => {
      const pushesScope = isFunctionScope(node)
      if (pushesScope) scopes.push({ usesServiceFor: false, rawGets: [] })
      const current = scopes[scopes.length - 1]
      if (current !== undefined && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text
        if (
          method === 'serviceFor'
          && node.arguments.some(arg => ts.isStringLiteralLike(arg) && arg.text === 'planMode')
        ) {
          current.usesServiceFor = true
        }
        const firstArg = node.arguments[0]
        if (
          method === 'get'
          && node.arguments.length === 1
          && firstArg !== undefined
          && ts.isStringLiteralLike(firstArg)
          && firstArg.text === 'planMode'
        ) {
          current.rawGets.push(node)
        }
      }
      ts.forEachChild(node, scanPlan)
      if (pushesScope) {
        const finished = scopes.pop()
        if (finished !== undefined) flushScope(finished)
      }
    }
    scanPlan(sf)
    const rootScope = scopes.pop()
    if (rootScope !== undefined) flushScope(rootScope)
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

  return violations
}

/** Check Poteto Layer-2 guiding invariants for a single source file. */
export function findPotetoBoundaryViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findPotetoBoundaryViolationsFromAst(norm, sf)
}

/**
 * Validate `defineTool({...})` contracts (non-empty descriptions, non-empty parameter enums,
 * and unique `avenlo_*` tool names when checking multiple sources).
 */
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

/**
 * Run all executable Avenlo invariants against a `dsh` workspace root.
 */
export function scanRepository(
  dshRoot: string = defaultDshRoot,
  options: { readonly checkOuterDocs?: boolean } = {},
): {
  readonly checkedFiles: number
  readonly remoteClasses: number
  readonly remoteMethods: number
  readonly violations: AvenloInvariantViolation[]
} {
  const hostFiles = globSync('packages/avenlo/*/src/**/*.{ts,tsx}', { cwd: dshRoot })
    .map(normalizePosix)
    .filter(file => !file.endsWith('.d.ts'))
  const uiFiles = globSync('packages/client/ui-avenlo-*/src/**/*.{ts,tsx}', { cwd: dshRoot })
    .map(normalizePosix)
    .filter(file => !file.endsWith('.d.ts'))
  const desktopFiles = globSync('apps/desktop/src/**/*.{ts,tsx}', { cwd: dshRoot })
    .map(normalizePosix)
    .filter(file => !file.endsWith('.d.ts'))
  const sizeRatchet = loadFileSizeRatchet(dshRoot)

  const hostPackages = new Set(hostFiles.map(f => f.split('/')[2]).filter(Boolean))
  const uiPackages = new Set(uiFiles.map(f => f.split('/')[2]).filter(Boolean))
  if (hostPackages.size < 9 || uiPackages.size < 7) {
    throw new Error(
      `verify-avenlo-invariants: unexpected corpus size (${String(hostPackages.size)} host packages, ${String(uiPackages.size)} UI packages).`,
    )
  }

  // Parse each Avenlo source file once and reuse its AST across every invariant pass.
  const constantsByPkg = new Map<string, Map<string, string>>()
  const hostEntries: Array<{
    readonly file: string
    readonly src: string
    readonly sf: ts.SourceFile
    readonly pkg: string | undefined
  }> = []
  for (const file of hostFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    const pkg = avenloHostPackageName(file)
    if (pkg !== undefined) {
      let map = constantsByPkg.get(pkg)
      if (map === undefined) {
        map = new Map<string, string>()
        constantsByPkg.set(pkg, map)
      }
      collectStringConstants(sf, map)
    }
    hostEntries.push({ file, src, sf, pkg })
  }

  const violations: AvenloInvariantViolation[] = []
  const seenAvenloToolNames = new Map<string, { readonly file: string; readonly line: number }>()
  let remoteClasses = 0
  let remoteMethods = 0

  for (const { file, src, sf, pkg } of hostEntries) {
    const pkgConstants = pkg === undefined ? new Map<string, string>() : (constantsByPkg.get(pkg) ?? new Map<string, string>())
    violations.push(...findPluginStateViolationsFromAst(file, sf, pkgConstants))
    violations.push(...findProtectedContextViolationsFromAst(file, sf))
    const remoteRes = findRemoteAuthViolationsFromAst(file, sf, src)
    remoteClasses += remoteRes.remoteClasses
    remoteMethods += remoteRes.remoteMethods
    violations.push(...remoteRes.violations)
    violations.push(...findLocalLeakViolationsFromAst(file, sf))
    violations.push(...findCompanionBoundaryViolationsFromAst(file, sf))
    violations.push(...findWorkaroundCommentViolationsFromAst(file, sf, src))
    violations.push(...findEslintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
    violations.push(...findEmptyCatchViolationsFromAst(file, sf))
    violations.push(...findUnsafeTypeEscapeViolationsFromAst(file, sf, src))
    violations.push(...findReflectAndToolArgViolationsFromAst(file, sf))
    violations.push(...findToolContractViolationsFromAst(file, sf, pkgConstants, seenAvenloToolNames))
    violations.push(...findPotetoBoundaryViolationsFromAst(file, sf))
    if (sizeRatchet !== undefined) violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet))
  }

  const controllerFiles = globSync('packages/api/session-controller/src/**/*.{ts,tsx}', { cwd: dshRoot })
    .map(normalizePosix)
    .filter(file => !file.endsWith('.d.ts'))
  for (const file of controllerFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findPotetoBoundaryViolationsFromAst(file, sf))
  }

  if (remoteClasses < 7) {
    throw new Error(`verify-avenlo-invariants: expected >= 7 @Remote classes, found ${String(remoteClasses)}.`)
  }

  for (const file of uiFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    violations.push(...findPluginStateViolationsFromAst(file, sf))
    violations.push(...findLocalLeakViolationsFromAst(file, sf))
    violations.push(...findWorkaroundCommentViolationsFromAst(file, sf, src))
    violations.push(...findEslintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
    violations.push(...findEmptyCatchViolationsFromAst(file, sf))
    violations.push(...findUnsafeTypeEscapeViolationsFromAst(file, sf, src))
    violations.push(...findReflectAndToolArgViolationsFromAst(file, sf))
    if (sizeRatchet !== undefined) violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet))
  }

  for (const file of desktopFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    violations.push(...findLocalLeakViolationsFromAst(file, sf))
    violations.push(...findWorkaroundCommentViolationsFromAst(file, sf, src))
    violations.push(...findEslintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnjustifiedOxlintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
    violations.push(...findEmptyCatchViolationsFromAst(file, sf))
    violations.push(...findUnsafeTypeEscapeViolationsFromAst(file, sf, src))
    violations.push(...findReflectAndToolArgViolationsFromAst(file, sf))
    if (sizeRatchet !== undefined) violations.push(...findFileSizeRatchetViolations(file, src, sizeRatchet))
  }

  violations.push(...findCoreBaselineViolations(dshRoot))
  violations.push(...findBundleWiringViolations(dshRoot))

  const outerRoot = resolve(dshRoot, '..')
  if (
    options.checkOuterDocs !== false
    && (
      existsSync(resolve(outerRoot, 'README.md'))
      || existsSync(resolve(outerRoot, 'AGENTS.md'))
      || existsSync(resolve(outerRoot, 'docs/upstream/dsh-source.json'))
    )
  ) {
    violations.push(...findOuterMarkdownLinkViolations(outerRoot))
  }

  return {
    checkedFiles: hostFiles.length + uiFiles.length + desktopFiles.length,
    remoteClasses,
    remoteMethods,
    violations,
  }
}

function main(): void {
  const codeOnly = process.argv.includes('--code-only')
  const result = scanRepository(defaultDshRoot, { checkOuterDocs: !codeOnly })
  if (result.violations.length === 0) {
    console.log(
      `verify-avenlo-invariants: PASS (${String(result.checkedFiles)} Avenlo source files, ${String(result.remoteClasses)} @Remote classes / ${String(result.remoteMethods)} methods verified).`,
    )
    return
  }
  console.error(`verify-avenlo-invariants: FAIL (${String(result.violations.length)} violation(s)):\n`)
  for (const v of result.violations) {
    console.error(`  ${v.file}:${String(v.line)} [${v.rule}] ${v.what}`)
  }
  process.exit(1)
}

if (import.meta.filename === resolve(process.argv[1] ?? '')) main()
