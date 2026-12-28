/**
 * Comment hygiene, type-escape blocking, silent-catch detection, local-path leak checks,
 * and fail-closed dual-cap (lines + bytes + AST statements) file-size ratchet.
 *
 * @module scripts/avenlo-gates/type-and-catch
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  collectCommentViolations,
  lineOf,
  normalizePosix,
  unwrapParens,
  type AvenloInvariantViolation,
  type FileSizeRatchetConfig,
} from './types.ts'

const WORKAROUND_MARKER_CASE_INSENSITIVE = /\b(?:WORKAROUND|TEMP\s+FIX)\b|\b(?:HACK|TEMPORARY)\s*:/i
const WORKAROUND_MARKER_UPPERCASE = /\b(?:HACK|TEMPORARY)\b/
const ESLINT_DISABLE_MARKER = /\beslint-disable(?:-next-line|-line)?\b/
const OXLINT_DISABLE_MARKER = /\boxlint-disable(?:-next-line|-line)?\b/
const OXLINT_DISABLE_REASON = /--[ \t]*(\S[^\r\n]*)/
const TS_IGNORE_OR_NOCHECK_MARKER = /@ts-(?:ignore|nocheck)\b/
const TS_EXPECT_ERROR_MARKER = /@ts-expect-error\b/
const ISSUE_LINK_PATTERN = /(?:https?:\/\/\S+|#\d+)/
const LOCAL_PATH_PATTERN = /[a-z]:\\(?:project|Users)\\/i

const DEFAULT_MAX_NEW_FILE_BYTES = 60_000
const DEFAULT_MAX_NEW_FILE_STATEMENTS = 750

function matchWorkaroundMarker(commentText: string): string | undefined {
  return WORKAROUND_MARKER_CASE_INSENSITIVE.exec(commentText)?.[0]
    ?? WORKAROUND_MARKER_UPPERCASE.exec(commentText)?.[0]
}

/** Reject banned temporary-patch marker comments using a pre-parsed AST. */
export function findWorkaroundCommentViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  source: string,
): AvenloInvariantViolation[] {
  if (matchWorkaroundMarker(source) === undefined) return []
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

/** Reject banned temporary-patch marker comments in one source file. */
export function findWorkaroundCommentViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findWorkaroundCommentViolationsFromAst(norm, sf, source)
}

/** Reject inert ESLint suppression comments using a pre-parsed AST (repo runs oxlint). */
export function findEslintDisableViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  source: string,
): AvenloInvariantViolation[] {
  if (!ESLINT_DISABLE_MARKER.test(source)) return []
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

/** Reject inert ESLint suppression comments in one source file. */
export function findEslintDisableViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findEslintDisableViolationsFromAst(norm, sf, source)
}

/** Reject `oxlint-disable` directives lacking a non-empty `-- <reason>` justification. */
export function findUnjustifiedOxlintDisableViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  source: string,
): AvenloInvariantViolation[] {
  if (!OXLINT_DISABLE_MARKER.test(source)) return []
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

/** Reject unjustified linter-suppression directives in one source file. */
export function findUnjustifiedOxlintDisableViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findUnjustifiedOxlintDisableViolationsFromAst(norm, sf, source)
}

function isTypeCastNode(node: ts.Node): node is ts.AsExpression | ts.TypeAssertion {
  return ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
}

function unwrapCastIntermediates(expr: ts.Expression): ts.Expression {
  let cur = unwrapParens(expr)
  while (ts.isSatisfiesExpression(cur) || ts.isNonNullExpression(cur)) {
    cur = unwrapParens(cur.expression)
  }
  return cur
}

function unwrapParenType(typeNode: ts.TypeNode): ts.TypeNode {
  let cur = typeNode
  while (ts.isParenthesizedTypeNode(cur)) {
    cur = cur.type
  }
  return cur
}

/**
 * Permanently block `as unknown as T` AND angle-bracket `<T><unknown>x` double casts,
 * including `satisfies` / `!` / parenthesized wrappers between the outer and inner casts.
 */
export function findUnknownCastViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const visit = (node: ts.Node): void => {
    if (isTypeCastNode(node)) {
      const inner = unwrapCastIntermediates(node.expression)
      if (isTypeCastNode(inner) && unwrapParenType(inner.type).kind === ts.SyntaxKind.UnknownKeyword) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-unknown-casts-in-avenlo',
          what: 'Avenlo source must not use `as unknown as` or `<T><unknown>` type assertions; narrow types cleanly instead',
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

/** Permanently block double-unknown casts in one source file. */
export function findUnknownCastViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findUnknownCastViolationsFromAst(norm, sf)
}

function isAssignmentOperatorKind(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment
}

function unwrapTypeWrappers(expr: ts.Expression): ts.Expression {
  let cur = unwrapParens(expr)
  while (
    ts.isAsExpression(cur)
    || ts.isTypeAssertionExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
  ) {
    cur = unwrapParens(cur.expression)
  }
  return cur
}

function isSideEffectFreeExpression(expr: ts.Expression): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (
    ts.isLiteralExpression(inner)
    || inner.kind === ts.SyntaxKind.NullKeyword
    || inner.kind === ts.SyntaxKind.TrueKeyword
    || inner.kind === ts.SyntaxKind.FalseKeyword
    || inner.kind === ts.SyntaxKind.ThisKeyword
    || ts.isIdentifier(inner)
  ) {
    return true
  }
  if (ts.isVoidExpression(inner)) return isSideEffectFreeExpression(inner.expression)
  if (ts.isPrefixUnaryExpression(inner)) {
    return inner.operator !== ts.SyntaxKind.PlusPlusToken
      && inner.operator !== ts.SyntaxKind.MinusMinusToken
      && isSideEffectFreeExpression(inner.operand)
  }
  if (ts.isArrayLiteralExpression(inner)) {
    return inner.elements.every(el =>
      ts.isOmittedExpression(el) || (!ts.isSpreadElement(el) && isSideEffectFreeExpression(el)),
    )
  }
  if (ts.isObjectLiteralExpression(inner)) {
    return inner.properties.every(prop =>
      ts.isShorthandPropertyAssignment(prop)
      || (ts.isPropertyAssignment(prop)
        && !ts.isComputedPropertyName(prop.name)
        && isSideEffectFreeExpression(prop.initializer)),
    )
  }
  if (ts.isTemplateExpression(inner)) {
    return inner.templateSpans.every(span => isSideEffectFreeExpression(span.expression))
  }
  if (ts.isPropertyAccessExpression(inner)) return isSideEffectFreeExpression(inner.expression)
  if (ts.isElementAccessExpression(inner)) {
    return isSideEffectFreeExpression(inner.expression) && isSideEffectFreeExpression(inner.argumentExpression)
  }
  if (ts.isBinaryExpression(inner)) {
    return !isAssignmentOperatorKind(inner.operatorToken.kind)
      && isSideEffectFreeExpression(inner.left)
      && isSideEffectFreeExpression(inner.right)
  }
  if (ts.isConditionalExpression(inner)) {
    return isSideEffectFreeExpression(inner.condition)
      && isSideEffectFreeExpression(inner.whenTrue)
      && isSideEffectFreeExpression(inner.whenFalse)
  }
  return false
}

function isPureVoidNoopExpression(expr: ts.Expression): boolean {
  const inner = unwrapTypeWrappers(expr)
  return ts.isVoidExpression(inner) && isSideEffectFreeExpression(inner.expression)
}

function isLegacyVoidZeroOrUndefined(expr: ts.Expression): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (!ts.isVoidExpression(inner)) return false
  const arg = unwrapTypeWrappers(inner.expression)
  return ts.isNumericLiteral(arg) || (ts.isIdentifier(arg) && arg.text === 'undefined')
}

function classifyTrivialReturnExpression(
  expr: ts.Expression,
  catchParamName?: string,
): 'empty-block' | 'silent-return' | undefined {
  const inner = unwrapTypeWrappers(expr)
  if (
    inner.kind === ts.SyntaxKind.NullKeyword
    || inner.kind === ts.SyntaxKind.FalseKeyword
    || inner.kind === ts.SyntaxKind.TrueKeyword
  ) {
    return 'silent-return'
  }
  if (ts.isIdentifier(inner) && inner.text === 'undefined') return 'silent-return'
  if ((ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) && inner.text === '') {
    return 'silent-return'
  }
  if (ts.isNumericLiteral(inner) && Number(inner.text) === 0) return 'silent-return'
  if (ts.isArrayLiteralExpression(inner) && inner.elements.length === 0) return 'silent-return'
  if (isPureVoidNoopExpression(inner)) {
    const arg = ts.isVoidExpression(inner) ? unwrapTypeWrappers(inner.expression) : undefined
    if (catchParamName !== undefined && arg !== undefined && ts.isIdentifier(arg) && arg.text === catchParamName) {
      return 'empty-block'
    }
    return isLegacyVoidZeroOrUndefined(inner) ? 'silent-return' : 'empty-block'
  }
  return undefined
}

function isTrivialNoopStatementExpression(expr: ts.Expression, catchParamName?: string): boolean {
  const inner = unwrapTypeWrappers(expr)
  if (isPureVoidNoopExpression(inner)) return true
  if (catchParamName !== undefined && ts.isIdentifier(inner) && inner.text === catchParamName) return true
  return isSideEffectFreeExpression(inner)
}

function isSilentCatchStatement(stmt: ts.Statement, catchParamName?: string): boolean {
  if (ts.isEmptyStatement(stmt)) return true
  if (ts.isBlock(stmt)) return isSilentCatchBlock(stmt, catchParamName)
  if (ts.isExpressionStatement(stmt)) {
    return isTrivialNoopStatementExpression(stmt.expression, catchParamName)
  }
  return false
}

function isSilentCatchBlock(block: ts.Block, catchParamName?: string): boolean {
  return block.statements.every(stmt => isSilentCatchStatement(stmt, catchParamName))
}

function collectStandalonePureVoidNoopLines(sf: ts.SourceFile, block: ts.Block): number[] {
  const lines: number[] = []
  const walkStmt = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isCatchClause(node)) return
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'catch'
    ) {
      return
    }
    if (ts.isExpressionStatement(node) && isPureVoidNoopExpression(node.expression)) {
      lines.push(lineOf(sf, node))
      return
    }
    ts.forEachChild(node, walkStmt)
  }
  for (const stmt of block.statements) walkStmt(stmt)
  return lines
}

function extractFirstCatchParamName(handler: ts.ArrowFunction | ts.FunctionExpression): string | undefined {
  const firstParamName = handler.parameters[0]?.name
  return firstParamName !== undefined && ts.isIdentifier(firstParamName) ? firstParamName.text : undefined
}

function isSilentPromiseCatchHandler(handler: ts.Expression | undefined): 'empty-block' | 'silent-return' | undefined {
  if (handler === undefined || (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler))) return undefined
  const catchParamName = extractFirstCatchParamName(handler)
  if (ts.isBlock(handler.body)) {
    if (isSilentCatchBlock(handler.body, catchParamName)) return 'empty-block'
    if (handler.body.statements.length === 1) {
      const stmt = handler.body.statements[0]
      if (stmt !== undefined && ts.isReturnStatement(stmt)) {
        if (stmt.expression === undefined) return 'silent-return'
        return classifyTrivialReturnExpression(stmt.expression, catchParamName)
      }
    }
    return undefined
  }
  return classifyTrivialReturnExpression(handler.body, catchParamName)
}

/** Options controlling whether legacy `.catch(() => undefined)` counts are ratcheted per file. */
export interface EmptyCatchCheckOptions {
  /** Maximum grandfathered `.catch(() => undefined | null | void 0)` handlers allowed in this file (default 0). */
  readonly maxLegacySilentPromiseCatches?: number
}

/**
 * Reject silent empty `catch {}`, no-op `catch { void 0 }`, and silent `.catch(() => undefined | null | void 0 | {})`
 * handlers using a pre-parsed `ts.SourceFile`.
 */
export function findEmptyCatchViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  options: EmptyCatchCheckOptions = {},
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const silentPromiseViolations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isCatchClause(node)) {
      const declName = node.variableDeclaration?.name
      const catchParamName = declName !== undefined && ts.isIdentifier(declName) ? declName.text : undefined
      if (isSilentCatchBlock(node.block, catchParamName)) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-empty-catch-in-avenlo',
          what: 'Avenlo source must not swallow errors in an empty or no-op catch block; log or narrow error codes explicitly',
        })
      } else {
        for (const noopLine of collectStandalonePureVoidNoopLines(sf, node.block)) {
          violations.push({
            file: norm,
            line: noopLine,
            rule: 'no-empty-catch-in-avenlo',
            what: 'Avenlo source must not place pure `void <expr>` no-op suppression statements inside catch blocks; log or narrow error codes explicitly',
          })
        }
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'catch'
    ) {
      const handler = node.arguments[0]
      const kind = isSilentPromiseCatchHandler(handler)
      if (kind === 'empty-block' && handler !== undefined) {
        violations.push({
          file: norm,
          line: lineOf(sf, handler),
          rule: 'no-empty-catch-in-avenlo',
          what: 'Avenlo source must not swallow rejections in an empty .catch(() => {}) handler; log or handle explicitly',
        })
      } else if (kind === 'silent-return' && handler !== undefined) {
        silentPromiseViolations.push({
          file: norm,
          line: lineOf(sf, handler),
          rule: 'no-empty-catch-in-avenlo',
          what: "Avenlo source must not swallow rejections with .catch(() => undefined | null | void 0 | false | true | '' | 0 | []); narrow expected error codes or log explicitly",
        })
      } else if (
        handler !== undefined
        && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))
        && ts.isBlock(handler.body)
      ) {
        for (const noopLine of collectStandalonePureVoidNoopLines(sf, handler.body)) {
          violations.push({
            file: norm,
            line: noopLine,
            rule: 'no-empty-catch-in-avenlo',
            what: 'Avenlo source must not place pure `void <expr>` no-op suppression statements inside .catch() blocks; log or narrow error codes explicitly',
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  const allowance = options.maxLegacySilentPromiseCatches ?? 0
  if (silentPromiseViolations.length > allowance) {
    violations.push(...silentPromiseViolations.slice(allowance))
  }
  return violations
}

/** Reject silent empty catches and `.catch(() => undefined | null | void 0)` in one source file. */
export function findEmptyCatchViolations(
  file: string,
  source: string,
  options: EmptyCatchCheckOptions = {},
): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findEmptyCatchViolationsFromAst(norm, sf, options)
}

/**
 * Reject `as any`, `<any>x`, explicit `: any`, `as never`, `<never>x`, and TypeScript compiler
 * suppression directives lacking an explicit issue reference (`https://...` or `#123`).
 */
export function findUnsafeTypeEscapeViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
  source: string,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  const visit = (node: ts.Node): void => {
    if (isTypeCastNode(node) && node.type.kind === ts.SyntaxKind.AnyKeyword) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-as-any-in-avenlo',
        what: 'Avenlo source must not use `as any` or `<any>` casts; narrow types cleanly instead',
      })
      // Avoid double-reporting the child AnyKeyword of this cast node.
      visit(node.expression)
      return
    }
    if (isTypeCastNode(node) && node.type.kind === ts.SyntaxKind.NeverKeyword) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-as-never-in-avenlo',
        what: 'Avenlo source must not use `as never` or `<never>` casts; declare or narrow types cleanly instead',
      })
      visit(node.expression)
      return
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: 'no-explicit-any-in-avenlo',
        what: 'Avenlo source must not annotate values with explicit `any`; use `unknown` and narrow cleanly instead',
      })
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  if (TS_IGNORE_OR_NOCHECK_MARKER.test(source) || TS_EXPECT_ERROR_MARKER.test(source)) {
    violations.push(
      ...collectCommentViolations(norm, sf, source, (commentText) => {
        const ignoreMatch = TS_IGNORE_OR_NOCHECK_MARKER.exec(commentText)
        if (ignoreMatch !== null) {
          return {
            rule: 'no-ts-ignore-in-avenlo',
            what: `Avenlo source must not suppress TypeScript with "${ignoreMatch[0]}"`,
          }
        }
        const expectMatch = TS_EXPECT_ERROR_MARKER.exec(commentText)
        if (expectMatch !== null) {
          const after = commentText.slice(expectMatch.index + expectMatch[0].length)
          if (!ISSUE_LINK_PATTERN.test(after)) {
            return {
              rule: 'no-ts-expect-error-in-avenlo',
              what: 'Avenlo production source must not use "@ts-expect-error" without an explicit issue link (e.g. #123 or https://...)',
            }
          }
        }
        return undefined
      }),
    )
  }
  return violations
}

/** Reject unsafe type escapes and TypeScript suppression directives in one source file. */
export function findUnsafeTypeEscapeViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findUnsafeTypeEscapeViolationsFromAst(norm, sf, source)
}

/** Reject imports from local-only `dsh-plugins` or hardcoded local machine paths. */
export function findLocalLeakViolationsFromAst(norm: string, sf: ts.SourceFile): AvenloInvariantViolation[] {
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

function readStaticString(node: ts.Expression | undefined): string | undefined {
  if (node === undefined) return undefined
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  return undefined
}

function extractStaticRegex(node: ts.Node): { pattern: string; flags: string } | undefined {
  if (ts.isRegularExpressionLiteral(node)) {
    const lastSlash = node.text.lastIndexOf('/')
    if (lastSlash <= 0) return undefined
    return {
      pattern: node.text.slice(1, lastSlash),
      flags: node.text.slice(lastSlash + 1),
    }
  }
  if (
    (ts.isNewExpression(node) || ts.isCallExpression(node))
    && ts.isIdentifier(node.expression)
    && node.expression.text === 'RegExp'
  ) {
    const pattern = readStaticString(node.arguments?.[0])
    if (pattern === undefined) return undefined
    const flagsArg = node.arguments?.[1]
    const flags = flagsArg === undefined ? '' : readStaticString(flagsArg)
    if (flags === undefined) return undefined
    return { pattern, flags }
  }
  return undefined
}

function isWindowsDeviceCandidatePattern(pattern: string): boolean {
  const lower = pattern.toLowerCase()
  return lower.includes('con')
    && lower.includes('prn')
    && lower.includes('aux')
    && lower.includes('nul')
    && lower.includes('com')
    && lower.includes('lpt')
}

const WIN_DEVICE_CORE_PROBES = ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT1'] as const
const WIN_DEVICE_SUPERSCRIPT_PROBES = ['COM¹', 'COM²', 'COM³', 'LPT¹', 'LPT²', 'LPT³'] as const

/**
 * Reject incomplete Windows reserved-device-name regexes (literals or `new RegExp(...)`)
 * by behaviorally probing compiled regexes against `CONIN$`/`CONOUT$`, `COM0`/`LPT0`,
 * superscript digits `¹²³`, and whitespace/extension suffixes (Encode Lessons in Structure).
 */
export function findIncompleteWindowsDeviceRegexViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []
  const visit = (node: ts.Node): void => {
    const extracted = extractStaticRegex(node)
    if (extracted !== undefined && isWindowsDeviceCandidatePattern(extracted.pattern)) {
      let compiled: RegExp | undefined
      try {
        compiled = new RegExp(extracted.pattern, extracted.flags.replace(/[gy]/gu, ''))
      } catch {
        compiled = undefined
      }
      if (
        compiled !== undefined
        && WIN_DEVICE_CORE_PROBES.every(sample => compiled.test(sample))
        && !compiled.test('common')
      ) {
        const missing: string[] = []
        if (!compiled.test('CONIN$') || !compiled.test('CONOUT$')) missing.push('CONIN$/CONOUT$')
        if (!compiled.test('COM0') || !compiled.test('LPT0')) missing.push('COM0/LPT0')
        if (!WIN_DEVICE_SUPERSCRIPT_PROBES.every(sample => compiled.test(sample))) missing.push('superscripts ¹²³')
        if (!compiled.test('CON.txt') || !compiled.test('CON .txt') || !compiled.test('CON\t.txt')) {
          missing.push('trailing whitespace/extension (\\s*(?:\\.|$))')
        }
        if (missing.length > 0) {
          violations.push({
            file: norm,
            line: lineOf(sf, node),
            rule: 'no-incomplete-windows-reserved-device-regex',
            what: `incomplete Windows reserved-device regex missing ${missing.join(', ')}; `
              + 'align with /^(?:con|prn|aux|nul|conin\\$|conout\\$|com[0-9¹²³]|lpt[0-9¹²³])\\s*(?:\\.|$)/iu',
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

/** Reject incomplete Windows reserved-device-name regexes in one source file. */
export function findIncompleteWindowsDeviceRegexViolations(
  file: string,
  source: string,
): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findIncompleteWindowsDeviceRegexViolationsFromAst(norm, sf)
}

/** Reject local leaks in one source file. */
export function findLocalLeakViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findLocalLeakViolationsFromAst(norm, sf)
}

/**
 * Load `scripts/avenlo-file-size-ratchet.json` fail-closed.
 * Missing or invalid manifest throws immediately instead of silently skipping size enforcement.
 */
export function loadFileSizeRatchet(dshRoot: string): FileSizeRatchetConfig {
  const ratchetPath = resolve(dshRoot, 'scripts/avenlo-file-size-ratchet.json')
  if (!existsSync(ratchetPath)) {
    throw new Error(
      `verify-avenlo-invariants: missing required ratchet manifest "${ratchetPath}" (fail-closed).`,
    )
  }
  const parsed: unknown = JSON.parse(readFileSync(ratchetPath, 'utf8'))
  if (
    typeof parsed !== 'object'
    || parsed === null
    || !('maxNewFileLines' in parsed)
    || typeof parsed.maxNewFileLines !== 'number'
    || !('legacyCeilings' in parsed)
    || typeof parsed.legacyCeilings !== 'object'
    || parsed.legacyCeilings === null
  ) {
    throw new Error(`verify-avenlo-invariants: invalid ratchet manifest schema in "${ratchetPath}".`)
  }
  return parsed as FileSizeRatchetConfig
}

function countLogicalLines(source: string): number {
  if (source.length === 0) return 0
  const trimmedTrailingNewline = source.replace(/\r?\n$/, '')
  return trimmedTrailingNewline.split(/\r?\n/).length
}

function countAstStatements(sf: ts.SourceFile): number {
  let count = 0
  const visit = (node: ts.Node): void => {
    if (ts.isStatement(node) && !ts.isBlock(node)) count += 1
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return count
}

/**
 * Enforce file-size ratchet using trailing-newline-normalized lines PLUS byte-size and AST
 * statement-count caps on new files (preventing single-line `;` packing from gaming line counts).
 */
export function findFileSizeRatchetViolations(
  file: string,
  source: string,
  ratchet: FileSizeRatchetConfig,
  preparsedSf?: ts.SourceFile,
): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const violations: AvenloInvariantViolation[] = []
  const isLegacy = Object.hasOwn(ratchet.legacyCeilings, norm)
  const lineCount = countLogicalLines(source)
  const ceiling = isLegacy ? (ratchet.legacyCeilings[norm] ?? ratchet.maxNewFileLines) : ratchet.maxNewFileLines
  if (lineCount > ceiling) {
    violations.push({
      file: norm,
      line: ceiling + 1,
      rule: 'file-size-ratchet',
      what: `file has ${String(lineCount)} lines, exceeding its ceiling of ${String(ceiling)} lines; split cohesive logic into a helper module instead of growing monoliths`,
    })
  }
  if (!isLegacy) {
    const maxBytes = ratchet.maxNewFileBytes ?? DEFAULT_MAX_NEW_FILE_BYTES
    const byteCount = Buffer.byteLength(source, 'utf8')
    if (byteCount > maxBytes) {
      violations.push({
        file: norm,
        line: 1,
        rule: 'file-size-ratchet',
        what: `file is ${String(byteCount)} bytes, exceeding new-file ceiling of ${String(maxBytes)} bytes; split cohesive logic into a helper module instead of packing lines`,
      })
    }
    const maxStatements = ratchet.maxNewFileStatements ?? DEFAULT_MAX_NEW_FILE_STATEMENTS
    const sf = preparsedSf ?? ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
    const stmtCount = countAstStatements(sf)
    if (stmtCount > maxStatements) {
      violations.push({
        file: norm,
        line: 1,
        rule: 'file-size-ratchet',
        what: `file has ${String(stmtCount)} AST statements, exceeding new-file ceiling of ${String(maxStatements)} statements; split cohesive logic into a helper module instead of packing semicolons`,
      })
    }
  }
  return violations
}

const STDOUT_CONSOLE_METHODS: ReadonlySet<string> = new Set(['log', 'debug', 'info', 'dir', 'table'])
const GLOBAL_CONSOLE_HOLDERS: ReadonlySet<string> = new Set(['globalThis', 'global', 'window'])

function isConsoleReceiver(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) return expr.text === 'console'
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'console' && ts.isIdentifier(expr.expression)) {
    return GLOBAL_CONSOLE_HOLDERS.has(expr.expression.text)
  }
  return false
}

function readStdoutCallTarget(callee: ts.Expression, isStdioWorkerProtocolEntry: boolean): string | undefined {
  if (ts.isPropertyAccessExpression(callee)) {
    if (isConsoleReceiver(callee.expression) && STDOUT_CONSOLE_METHODS.has(callee.name.text)) {
      return `console.${callee.name.text}`
    }
    if (
      !isStdioWorkerProtocolEntry
      && callee.name.text === 'write'
      && ts.isPropertyAccessExpression(callee.expression)
      && callee.expression.name.text === 'stdout'
      && ts.isIdentifier(callee.expression.expression)
      && callee.expression.expression.text === 'process'
    ) {
      return 'process.stdout.write'
    }
  } else if (
    ts.isElementAccessExpression(callee)
    && isConsoleReceiver(callee.expression)
    && ts.isStringLiteralLike(callee.argumentExpression)
    && STDOUT_CONSOLE_METHODS.has(callee.argumentExpression.text)
  ) {
    return `console[${JSON.stringify(callee.argumentExpression.text)}]`
  }
  return undefined
}

/**
 * Reject `console.(log|debug|info|dir|table)` (including `globalThis.console.*` / `console['log']`)
 * and `process.stdout.write(...)` in Avenlo host source files (`packages/avenlo/<pkg>/src/**`,
 * excluding browser `src/client/**`) so host JSON-RPC / stdio channels stay uncorrupted
 * (`/correct`: Encode Lessons in Structure).
 */
export function findConsoleStdoutViolationsFromAst(
  norm: string,
  sf: ts.SourceFile,
): AvenloInvariantViolation[] {
  if (
    !norm.startsWith('packages/avenlo/')
    || norm.includes('/src/client/')
    || norm.includes('/tests/')
  ) {
    return []
  }
  const isStdioWorkerProtocolEntry = norm.endsWith('-worker-entry.ts') || norm.endsWith('-worker.ts')
  const violations: AvenloInvariantViolation[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const target = readStdoutCallTarget(node.expression, isStdioWorkerProtocolEntry)
      if (target !== undefined) {
        violations.push({
          file: norm,
          line: lineOf(sf, node),
          rule: 'no-console-stdout-in-avenlo',
          what: `Avenlo host source must not write to stdout via ${target}(...); replace with ctx.logger('<scope>').debug(...) or stderr console.warn(...) so JSON-RPC stdio stays clean`,
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

/** Reject stdout-polluting `console.*` / `process.stdout.write` calls in one Avenlo host source file. */
export function findConsoleStdoutViolations(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  return findConsoleStdoutViolationsFromAst(norm, sf)
}
