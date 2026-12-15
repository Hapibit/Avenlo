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
  './codfish',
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

function hasAuthExemptComment(sf: ts.SourceFile, source: string, node: ts.Node): boolean {
  const ranges = ts.getLeadingCommentRanges(source, node.getFullStart()) ?? []
  return ranges.some(range => source.slice(range.pos, range.end).includes(REMOTE_AUTH_EXEMPT_MARKER))
    || source.slice(Math.max(0, node.getStart(sf) - 200), node.getStart(sf)).includes(REMOTE_AUTH_EXEMPT_MARKER)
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
          if (hasPrincipalKindAccess(method.body) || hasAuthExemptComment(sf, source, method)) {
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
  const variant = norm.endsWith('.tsx') || norm.endsWith('.jsx')
    ? ts.LanguageVariant.JSX
    : ts.LanguageVariant.Standard
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, variant, source)
  const violations: AvenloInvariantViolation[] = []

  let token = scanner.scan()
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const finding = checkComment(scanner.getTokenText())
      if (finding !== undefined) {
        violations.push({
          file: norm,
          line: sf.getLineAndCharacterOfPosition(scanner.getTokenStart()).line + 1,
          rule: finding.rule,
          what: finding.what,
        })
      }
    }
    token = scanner.scan()
  }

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
  const hostFiles = globSync('packages/avenlo/*/src/**/*.ts', { cwd: dshRoot }).map(normalizePosix)
  const uiFiles = globSync('packages/client/ui-avenlo-*/src/**/*.{ts,tsx}', { cwd: dshRoot }).map(normalizePosix)
  const desktopFiles = globSync('apps/desktop/src/**/*.{ts,tsx}', { cwd: dshRoot })
    .map(normalizePosix)
    .filter(file => !file.endsWith('.d.ts'))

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
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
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
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
  }

  for (const file of desktopFiles) {
    const src = readFileSync(resolve(dshRoot, file), 'utf8')
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    violations.push(...findLocalLeakViolationsFromAst(file, sf))
    violations.push(...findWorkaroundCommentViolationsFromAst(file, sf, src))
    violations.push(...findEslintDisableViolationsFromAst(file, sf, src))
    violations.push(...findUnknownCastViolationsFromAst(file, sf))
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
