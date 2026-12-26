/**
 * Shared types and pure TypeScript AST utilities for Avenlo invariant gates.
 * @module scripts/avenlo-gates/types
 */

import ts from 'typescript'

/** Ordered upgrade waves for `verify-avenlo-invariants.ts --wave=<0|1|2|3>`. */
export type AvenloUpgradeWave = 0 | 1 | 2 | 3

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

/** Manifest shape for the per-file size & silent-catch ratchet (`scripts/avenlo-file-size-ratchet.json`). */
export interface FileSizeRatchetConfig {
  readonly maxNewFileLines: number
  readonly maxNewFileBytes?: number
  readonly maxNewFileStatements?: number
  readonly legacyCeilings: Readonly<Record<string, number>>
  readonly legacySilentPromiseCatchCeilings?: Readonly<Record<string, number>>
}

/** Normalize Windows backslashes to POSIX forward slashes. */
export function normalizePosix(filePath: string): string {
  return filePath.replaceAll('\\', '/')
}

/** Return the 1-based starting line number of an AST node. */
export function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

/** Unwrap parenthesized expressions to expose the inner AST expression. */
export function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression
  }
  return current
}

/** Collect top-level and local `const NAME = "literal"` bindings into `into`. */
export function collectStringConstants(sf: ts.SourceFile, into: Map<string, string>): void {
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

/** Look up a statically named property initializer in an object literal. */
export function getObjectProperty(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : undefined
      if (key === name) return prop.initializer
    }
  }
  return undefined
}

/** Return whether an AST subtree contains an identifier with the given name. */
export function containsIdentifier(node: ts.Node, targetName: string): boolean {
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

/**
 * Walk every lexical comment range in `sf` (ignoring strings, JSX text, and template literal bodies)
 * and collect any violations returned by `checkComment`.
 */
export function collectCommentViolations(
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
