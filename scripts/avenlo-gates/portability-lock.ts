/**
 * Fail-closed CI portability red-light locks preventing Avenlo-specific coupling from leaking
 * back into core kernel packages, shared UI primitives, the shared client bundler preset, or
 * cross-package `/src/` deep imports.
 *
 * Every allowlist is strictly zero-growth / shrinking: removing legacy coupling passes, while
 * adding any new coupling or exceeding any pinned per-file ceiling fails immediately.
 *
 * @module scripts/avenlo-gates/portability-lock
 */

import { existsSync, globSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { lineOf, normalizePosix, type AvenloInvariantViolation } from './types.ts'

/** Legacy core packages explicitly excluded until migrated out of `packages/core/`. */
export const PINNED_CORE_AVENLO_LEGACY_PACKAGES: ReadonlySet<string> = new Set([
  'plugin-state',
])

/** Exact pinned `/avenlo/gi` hit ceilings in `packages/core/<pkg>/src/` (shrinking allowlist). */
export const PINNED_CORE_AVENLO_HIT_CEILINGS: Readonly<Record<string, number>> = {
  'packages/core/session/src/known-event-types.ts': 1,
  'packages/core/system-prompt/src/teaching-policy.ts': 1,
}

/**
 * Exact pinned `/avenlo/gi` comment-only ceilings in `packages/client/ui-primitives/src/`.
 * Non-comment code/identifier/string/import references have a hard ceiling of 0 everywhere.
 */
export const PINNED_UI_PRIMITIVES_AVENLO_COMMENT_CEILINGS: Readonly<Record<string, number>> = {
  'packages/client/ui-primitives/src/BrandWordmark.tsx': 2,
  'packages/client/ui-primitives/src/FishLogo.tsx': 2,
}

/** Exact pinned `@deepseek-ai/dsh-avenlo-*` entries permitted in `packages/client/tsdown.client.ts`. */
export const PINNED_TSDOWN_CLIENT_AVENLO_INLINE_SAFE: ReadonlySet<string> = new Set([
  'dsh-avenlo-pet/todo-constraints',
  'dsh-avenlo-memory/confirmation-policy',
  'dsh-avenlo-graph/compound-layout',
  'dsh-avenlo-graph/memory-projection',
])

/**
 * Exact pinned cross-package `@deepseek-ai/<pkg>/src/...` deep-import ceilings across
 * `packages/` and `apps/` source trees (shrinking allowlist; 0 everywhere else).
 */
export const PINNED_DEEP_SRC_IMPORT_CEILINGS: Readonly<Record<string, number>> = {
  'apps/desktop/src/client/WelcomePage.tsx': 2,
  'apps/desktop/src/client/pet-action-choreography.ts': 1,
  'apps/desktop/src/client/pet-document-dom.ts': 2,
  'apps/desktop/src/client/pet-document-interactions.ts': 1,
  'apps/desktop/src/client/pet-document-protocol.ts': 2,
  'apps/desktop/src/client/pet-document-types.ts': 1,
  'apps/desktop/src/client/pet-document.ts': 2,
  'apps/desktop/src/client/pet-motion-runner.ts': 1,
  'apps/desktop/src/client/pet-tactile-reactions.ts': 1,
  'apps/desktop/src/client/welcome.tsx': 2,
  'apps/desktop/src/preload-skydive.ts': 1,
  'packages/test-support/client-runtime/src/assembly/roster.ts': 1,
  'packages/test-support/client-runtime/src/assembly/test-client.ts': 2,
  'packages/test-support/client-runtime/src/index.ts': 2,
  'packages/test-support/client-runtime/src/sessions.ts': 1,
}

const AVENLO_TOKEN_RE = /avenlo/giu
const JS_ESCAPE_RE = /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/gu
const TSDOWN_AVENLO_MARKER_RE = /dsh-avenlo-/giu
const TSDOWN_AVENLO_STRICT_ENTRY_RE = /^(dsh-avenlo-[a-z0-9-]+(?:(?:\\\/|\/)[a-z0-9-]+)+)\$(?=\||\))/u
const TSDOWN_AVENLO_DIAG_SPAN_RE = /^dsh-avenlo-[^\s|),;'"`]+/iu
const TSDOWN_AVENLO_PREFIX_RE = /(?:^|[|:^(])@deepseek-ai(?:\\\/|\/)$/u
const DEEP_SRC_SPECIFIER_RE = /^@deepseek-ai\/[^/]+\/src(?:\/|$)/u

interface MatchLocation {
  readonly line: number
  readonly text: string
}

function lineNumberAt(source: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1
  }
  return line
}

function decodeJsEscapes(text: string): string {
  return text.replace(
    JS_ESCAPE_RE,
    (full, bracedHex: string | undefined, u4Hex: string | undefined, x2Hex: string | undefined) => {
      const hex = bracedHex ?? u4Hex ?? x2Hex
      if (hex === undefined) return full
      const codePoint = Number.parseInt(hex, 16)
      if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return full
      return String.fromCodePoint(codePoint)
    },
  )
}

function countRegexMatches(text: string, pattern: RegExp): number {
  const re = new RegExp(pattern.source, pattern.flags)
  let count = 0
  for (const _match of text.matchAll(re)) count += 1
  return count
}

function findDecodedRegexMatches(source: string, pattern: RegExp): MatchLocation[] {
  const re = new RegExp(pattern.source, pattern.flags)
  const matches: MatchLocation[] = []
  const lines = source.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const decodedLine = decodeJsEscapes(lines[i] ?? '')
    for (const match of decodedLine.matchAll(re)) {
      matches.push({ line: i + 1, text: match[0] })
    }
  }
  return matches
}

function isValueBearingToken(token: ts.SyntaxKind): boolean {
  return token === ts.SyntaxKind.Identifier
    || token === ts.SyntaxKind.PrivateIdentifier
    || token === ts.SyntaxKind.StringLiteral
    || token === ts.SyntaxKind.NoSubstitutionTemplateLiteral
    || token === ts.SyntaxKind.TemplateHead
    || token === ts.SyntaxKind.TemplateMiddle
    || token === ts.SyntaxKind.TemplateTail
    || token === ts.SyntaxKind.JsxText
}

function scanCodeTokens(
  relPath: string,
  source: string,
  onToken: (token: ts.SyntaxKind, rawText: string, rawValue: string, start: number) => void,
): void {
  const variant = relPath.endsWith('.tsx') ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, variant, source)
  const templateBraceDepths: number[] = []

  const scanNext = (): ts.SyntaxKind => {
    let token = scanner.scan()
    if (token === ts.SyntaxKind.TemplateHead) {
      templateBraceDepths.push(0)
    } else if (token === ts.SyntaxKind.OpenBraceToken && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1] = (templateBraceDepths[templateBraceDepths.length - 1] ?? 0) + 1
    } else if (token === ts.SyntaxKind.CloseBraceToken && templateBraceDepths.length > 0) {
      const depth = templateBraceDepths[templateBraceDepths.length - 1] ?? 0
      if (depth === 0) {
        token = scanner.reScanTemplateToken(false)
        if (token === ts.SyntaxKind.TemplateTail) templateBraceDepths.pop()
      } else {
        templateBraceDepths[templateBraceDepths.length - 1] = depth - 1
      }
    }
    return token
  }

  for (let token = scanNext(); token !== ts.SyntaxKind.EndOfFileToken; token = scanNext()) {
    const rawText = scanner.getTokenText()
    const rawValue = isValueBearingToken(token) ? scanner.getTokenValue() : ''
    onToken(token, rawText, rawValue, scanner.getTokenStart())
  }
}

function findCodeTokenAvenloHits(relPath: string, source: string): MatchLocation[] {
  const hits: MatchLocation[] = []
  scanCodeTokens(relPath, source, (_token, rawText, rawValue, start) => {
    const decodedRaw = decodeJsEscapes(rawText)
    const decodedValue = rawValue ? decodeJsEscapes(rawValue) : ''
    const hitCount = Math.max(
      countRegexMatches(rawText, AVENLO_TOKEN_RE),
      countRegexMatches(decodedRaw, AVENLO_TOKEN_RE),
      rawValue ? countRegexMatches(rawValue, AVENLO_TOKEN_RE) : 0,
      decodedValue ? countRegexMatches(decodedValue, AVENLO_TOKEN_RE) : 0,
    )
    if (hitCount === 0) return
    const line = lineNumberAt(source, start)
    const display = decodedValue || decodedRaw
    for (let i = 0; i < hitCount; i += 1) {
      hits.push({ line, text: display })
    }
  })

  // Also catch escaped RegExp literals (e.g. /\u0061venlo/) via AST where the scanner lacks expression context.
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const visitRegex = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node)) {
      const decoded = decodeJsEscapes(node.text)
      if (countRegexMatches(node.text, AVENLO_TOKEN_RE) === 0 && countRegexMatches(decoded, AVENLO_TOKEN_RE) > 0) {
        hits.push({ line: lineOf(sf, node), text: decoded })
      }
    }
    ts.forEachChild(node, visitRegex)
  }
  visitRegex(sf)
  return hits
}

function findAllAvenloMatches(relPath: string, source: string): MatchLocation[] {
  const matches = findDecodedRegexMatches(source, AVENLO_TOKEN_RE)
  scanCodeTokens(relPath, source, (_token, rawText, rawValue, start) => {
    if (!rawValue) return
    const valHits = Math.max(
      countRegexMatches(rawValue, AVENLO_TOKEN_RE),
      countRegexMatches(decodeJsEscapes(rawValue), AVENLO_TOKEN_RE),
    )
    const rawHits = countRegexMatches(decodeJsEscapes(rawText), AVENLO_TOKEN_RE)
    if (valHits > rawHits) {
      const line = lineNumberAt(source, start)
      for (let i = 0; i < valHits - rawHits; i += 1) {
        matches.push({ line, text: rawValue })
      }
    }
  })
  matches.sort((a, b) => a.line - b.line)
  return matches
}

function ceilingOf(table: Readonly<Record<string, number>>, key: string): number {
  return Object.hasOwn(table, key) ? (table[key] ?? 0) : 0
}

function scriptKindFor(relPath: string): ts.ScriptKind {
  return relPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
}

/**
 * Rule 1: Freeze Avenlo references inside `packages/core/<pkg>/src/` (excluding pinned legacy
 * packages) so core kernel packages stay upstream-portable.
 */
export function findCoreAvenloCouplingViolations(
  relPath: string,
  source: string,
): AvenloInvariantViolation[] {
  const norm = normalizePosix(relPath)
  const pkgMatch = /^packages\/core\/([^/]+)\/src\//u.exec(norm)
  const pkgName = pkgMatch?.[1]
  if (pkgName === undefined || PINNED_CORE_AVENLO_LEGACY_PACKAGES.has(pkgName)) {
    return []
  }
  const matches = findAllAvenloMatches(norm, source)
  const ceiling = ceilingOf(PINNED_CORE_AVENLO_HIT_CEILINGS, norm)
  if (matches.length <= ceiling) return []
  const firstExcess = matches[ceiling]
  return [{
    file: norm,
    line: firstExcess?.line ?? 1,
    rule: 'portability-core-no-avenlo',
    what: `packages/core/* Avenlo coupling freeze exceeded (${String(matches.length)} hit(s) > pinned ceiling ${String(ceiling)}); register Avenlo behavior via a Cordis extension, service, or event instead of referencing Avenlo in core`,
  }]
}

/**
 * Rule 2: Freeze Avenlo coupling inside `packages/client/ui-primitives/src/`.
 * Non-comment code/identifier/string/import references are strictly forbidden (ceiling 0);
 * only the pinned brand JSDoc comments in `BrandWordmark.tsx` and `FishLogo.tsx` are tolerated.
 */
export function findUiPrimitivesAvenloCouplingViolations(
  relPath: string,
  source: string,
): AvenloInvariantViolation[] {
  const norm = normalizePosix(relPath)
  if (!norm.startsWith('packages/client/ui-primitives/src/')) return []
  const violations: AvenloInvariantViolation[] = []
  const codeHits = findCodeTokenAvenloHits(norm, source)
  for (const hit of codeHits) {
    violations.push({
      file: norm,
      line: hit.line,
      rule: 'portability-ui-primitives-no-avenlo',
      what: `packages/client/ui-primitives/* must remain product-neutral (found Avenlo code/import/string token ${JSON.stringify(hit.text)}); move Avenlo-specific UI logic to packages/client/ui-avenlo-*`,
    })
  }
  if (violations.length > 0) return violations

  const rawMatches = findAllAvenloMatches(norm, source)
  const commentCeiling = ceilingOf(PINNED_UI_PRIMITIVES_AVENLO_COMMENT_CEILINGS, norm)
  if (rawMatches.length > commentCeiling) {
    const firstExcess = rawMatches[commentCeiling]
    violations.push({
      file: norm,
      line: firstExcess?.line ?? 1,
      rule: 'portability-ui-primitives-no-avenlo',
      what: `packages/client/ui-primitives/* Avenlo reference freeze exceeded (${String(rawMatches.length)} hit(s) > pinned ceiling ${String(commentCeiling)}); keep ui-primitives product-neutral`,
    })
  }
  return violations
}

/**
 * Rule 3: Freeze Avenlo entries in `packages/client/tsdown.client.ts` (`INLINE_SAFE`) to the
 * exact 4 pinned pure-helper subpaths (zero growth, no wildcards, no duplicate entries).
 */
export function findTsdownClientAvenloViolations(
  source: string,
  relPath = 'packages/client/tsdown.client.ts',
): AvenloInvariantViolation[] {
  const norm = normalizePosix(relPath)
  const violations: AvenloInvariantViolation[] = []
  const seen = new Set<string>()
  const markerRe = new RegExp(TSDOWN_AVENLO_MARKER_RE.source, TSDOWN_AVENLO_MARKER_RE.flags)

  for (const marker of source.matchAll(markerRe)) {
    const idx = marker.index
    const line = lineNumberAt(source, idx)
    const tail = source.slice(idx)
    const head = source.slice(Math.max(0, idx - 32), idx)
    const strict = TSDOWN_AVENLO_STRICT_ENTRY_RE.exec(tail)
    const validPrefix = TSDOWN_AVENLO_PREFIX_RE.test(head)

    if (strict === null || !validPrefix) {
      const rawSpan = (TSDOWN_AVENLO_DIAG_SPAN_RE.exec(tail)?.[0] ?? marker[0]).replaceAll('\\/', '/')
      violations.push({
        file: norm,
        line,
        rule: 'portability-tsdown-inline-safe-freeze',
        what: `unpinned or improperly anchored Avenlo entry "${rawSpan}" in tsdown.client.ts (every INLINE_SAFE Avenlo entry must match an exact pinned subpath ending in "$" followed by "|" or ")")`,
      })
      continue
    }

    const normalized = (strict[1] ?? '').replaceAll('\\/', '/')
    if (!PINNED_TSDOWN_CLIENT_AVENLO_INLINE_SAFE.has(normalized)) {
      violations.push({
        file: norm,
        line,
        rule: 'portability-tsdown-inline-safe-freeze',
        what: `unpinned Avenlo entry "${normalized}" in tsdown.client.ts (frozen at ${String(PINNED_TSDOWN_CLIENT_AVENLO_INLINE_SAFE.size)} legacy INLINE_SAFE entries); collaborate through Cordis services or package exports instead`,
      })
      continue
    }
    if (seen.has(normalized)) {
      violations.push({
        file: norm,
        line,
        rule: 'portability-tsdown-inline-safe-freeze',
        what: `duplicate pinned Avenlo entry "${normalized}" in tsdown.client.ts`,
      })
      continue
    }
    seen.add(normalized)
  }

  const allAvenloHits = findAllAvenloMatches(norm, source)
  if (allAvenloHits.length > seen.size && violations.length === 0) {
    const extra = allAvenloHits[seen.size]
    violations.push({
      file: norm,
      line: extra?.line ?? 1,
      rule: 'portability-tsdown-inline-safe-freeze',
      what: `unrecognized Avenlo reference in tsdown.client.ts (${String(allAvenloHits.length)} total "avenlo" hits > ${String(seen.size)} pinned entries); do not add new Avenlo entries or wildcards to INLINE_SAFE`,
    })
  }

  return violations
}

interface DeepImportHit {
  readonly line: number
  readonly specifier: string
}

function normalizeDeepImportSpecifier(specifier: string): string {
  const cleaned = specifier.replace(/[?#].*$/u, '').replaceAll('\\', '/')
  if (!cleaned.startsWith('@deepseek-ai/')) return cleaned
  return posix.normalize(cleaned)
}

function collectDeepSrcImportsFromAst(sf: ts.SourceFile): DeepImportHit[] {
  const hits: DeepImportHit[] = []
  const recordIfDeep = (node: ts.Node, literal: ts.Expression | undefined): void => {
    if (literal === undefined || !ts.isStringLiteralLike(literal)) return
    const normalized = normalizeDeepImportSpecifier(literal.text)
    if (DEEP_SRC_SPECIFIER_RE.test(normalized)) {
      hits.push({ line: lineOf(sf, node), specifier: literal.text })
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      recordIfDeep(node, node.moduleSpecifier)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      recordIfDeep(node, node.moduleSpecifier)
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
    ) {
      recordIfDeep(node, node.moduleReference.expression)
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require'
      if (isDynamicImport || isRequire) {
        recordIfDeep(node, node.arguments[0])
      }
    } else if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)
    ) {
      recordIfDeep(node, node.argument.literal)
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return hits
}

/**
 * Rule 4: Freeze cross-package `@deepseek-ai/<pkg>/src/...` deep imports across `packages/`
 * and `apps/` source trees using TypeScript AST (ignores JSDoc `@module` comments).
 */
export function findDeepSrcImportViolations(
  relPath: string,
  source: string,
): AvenloInvariantViolation[] {
  const norm = normalizePosix(relPath)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true, scriptKindFor(norm))
  const hits = collectDeepSrcImportsFromAst(sf)
  const ceiling = ceilingOf(PINNED_DEEP_SRC_IMPORT_CEILINGS, norm)
  if (hits.length <= ceiling) return []
  return hits.slice(ceiling).map(hit => ({
    file: norm,
    line: hit.line,
    rule: 'portability-no-deep-src-import',
    what: `new cross-package "/src/" deep import "${hit.specifier}" (${String(hits.length)} import(s) > pinned ceiling ${String(ceiling)}); import via the package's public "exports" entrypoint instead`,
  }))
}

function collectSourceFiles(dshRoot: string, patterns: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const pattern of patterns) {
    for (const match of globSync(pattern, { cwd: dshRoot })) {
      const norm = normalizePosix(match)
      if (norm.endsWith('.d.ts')) continue
      if (/(?:^|\/)(?:lib|node_modules)\//u.test(norm)) continue
      seen.add(norm)
    }
  }
  return [...seen].sort()
}

/**
 * Run all 4 fail-closed portability red-light locks against a `dsh` workspace root.
 */
export function findPortabilityLockViolations(dshRoot: string): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  // 1. packages/core/*/src/**/*.{ts,tsx}
  const coreFiles = collectSourceFiles(dshRoot, ['packages/core/*/src/**/*.{ts,tsx}'])
  if (coreFiles.length === 0) {
    violations.push({
      file: 'packages/core',
      line: 1,
      rule: 'portability-core-no-avenlo',
      what: 'fail-closed: found 0 source files under packages/core/*/src/ (cannot verify core Avenlo freeze)',
    })
  } else {
    for (const file of coreFiles) {
      const src = readFileSync(resolve(dshRoot, file), 'utf8')
      violations.push(...findCoreAvenloCouplingViolations(file, src))
    }
  }

  // 2. packages/client/ui-primitives/src/**/*.{ts,tsx}
  const uiPrimitivesFiles = collectSourceFiles(dshRoot, ['packages/client/ui-primitives/src/**/*.{ts,tsx}'])
  if (uiPrimitivesFiles.length === 0) {
    violations.push({
      file: 'packages/client/ui-primitives/src',
      line: 1,
      rule: 'portability-ui-primitives-no-avenlo',
      what: 'fail-closed: found 0 source files under packages/client/ui-primitives/src/ (cannot verify ui-primitives Avenlo freeze)',
    })
  } else {
    for (const file of uiPrimitivesFiles) {
      const src = readFileSync(resolve(dshRoot, file), 'utf8')
      violations.push(...findUiPrimitivesAvenloCouplingViolations(file, src))
    }
  }

  // 3. packages/client/tsdown.client.ts
  const tsdownRel = 'packages/client/tsdown.client.ts'
  const tsdownAbs = resolve(dshRoot, tsdownRel)
  if (!existsSync(tsdownAbs)) {
    violations.push({
      file: tsdownRel,
      line: 1,
      rule: 'portability-tsdown-inline-safe-freeze',
      what: 'fail-closed: packages/client/tsdown.client.ts is missing (cannot verify INLINE_SAFE Avenlo freeze)',
    })
  } else {
    violations.push(...findTsdownClientAvenloViolations(readFileSync(tsdownAbs, 'utf8'), tsdownRel))
  }

  // 4. Cross-package /src/ deep imports in packages/**/src and apps/**/src
  const deepScanFiles = collectSourceFiles(dshRoot, [
    'packages/*/src/**/*.{ts,tsx}',
    'packages/*/*/src/**/*.{ts,tsx}',
    'apps/*/src/**/*.{ts,tsx}',
  ])
  if (deepScanFiles.length === 0) {
    violations.push({
      file: 'packages',
      line: 1,
      rule: 'portability-no-deep-src-import',
      what: 'fail-closed: found 0 source files under packages/*/src, packages/*/*/src, or apps/*/src',
    })
  } else {
    for (const file of deepScanFiles) {
      const src = readFileSync(resolve(dshRoot, file), 'utf8')
      violations.push(...findDeepSrcImportViolations(file, src))
    }
  }

  return violations
}
