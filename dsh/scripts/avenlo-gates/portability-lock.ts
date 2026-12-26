/**
 * Fail-closed CI portability red-light locks preventing unregistered Avenlo-specific coupling
 * from leaking into core kernel packages, shared UI primitives, the shared client bundler preset,
 * or cross-package `/src/` deep imports.
 *
 * Linkage with `base-mod-ledger.ts`:
 * - Wave 0 enforces 0 Avenlo coupling in `packages/core/*` and 0 in `packages/client/ui-primitives/*`.
 * - Wave 1+ permits `packages/core/*` entries explicitly registered in
 *   `docs/architecture/avenlo-base-modifications.md` while failing closed on unregistered coupling.
 * - `packages/client/ui-primitives/*` always enforces a hard ceiling of 0 (100% 0-diff).
 *
 * @module scripts/avenlo-gates/portability-lock
 */

import { existsSync, globSync, readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import ts from 'typescript'
import { loadBaseModLedger } from './base-mod-ledger.ts'
import {
  lineOf,
  normalizePosix,
  type AvenloInvariantViolation,
  type AvenloUpgradeWave,
} from './types.ts'

/** Legacy core packages excluded from core portability freeze (`plugin-state` migrated to `packages/avenlo/plugin-state`). */
export const PINNED_CORE_AVENLO_LEGACY_PACKAGES: ReadonlySet<string> = new Set<string>()

/** Exact pinned `/avenlo/gi` hit ceilings in `packages/core/<pkg>/src/` (zero legacy debt; Wave 1+ uses base-mod-ledger). */
export const PINNED_CORE_AVENLO_HIT_CEILINGS: Readonly<Record<string, number>> = {}

/**
 * Exact pinned `/avenlo/gi` comment-only ceilings in `packages/client/ui-primitives/src/`.
 * Kept empty so `packages/client/ui-primitives/*` stays 100% 0-diff with 0 Avenlo hits everywhere.
 */
export const PINNED_UI_PRIMITIVES_AVENLO_COMMENT_CEILINGS: Readonly<Record<string, number>> = {}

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
  'packages/experimental/webworker-packer/src/pack.ts': 1,
  'packages/sandbox/sandbox-local/src/index.ts': 1,
  'packages/test-support/client-runtime/src/assembly/roster.ts': 1,
  'packages/test-support/client-runtime/src/assembly/test-client.ts': 2,
  'packages/test-support/client-runtime/src/context-menu.ts': 1,
  'packages/test-support/client-runtime/src/index.ts': 2,
  'packages/test-support/client-runtime/src/sessions.ts': 3,
  'packages/test-support/client-runtime/src/synced-config.ts': 1,
}

const AVENLO_TOKEN_RE = /avenlo/giu
const JS_ESCAPE_RE = /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/gu
const CSS_ESCAPE_RE = /\\(?:\r\n|[\n\r\f]|([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|([^\r\n\f]))/gu
const HTML_NUMERIC_ENTITY_RE = /&#(?:[xX]([0-9a-fA-F]+)|(\d+));/gu
const TSDOWN_AVENLO_MARKER_RE = /dsh-avenlo-/giu
const TSDOWN_AVENLO_STRICT_ENTRY_RE = /^(dsh-avenlo-[a-z0-9-]+(?:(?:\\\/|\/)[a-z0-9-]+)+)\$(?=\||\))/u
const TSDOWN_AVENLO_DIAG_SPAN_RE = /^dsh-avenlo-[^\s|),;'"`]+/iu
const TSDOWN_AVENLO_PREFIX_RE = /(?:^|[|:^(])@deepseek-ai(?:\\\/|\/)$/u
const DEEP_SRC_SPECIFIER_RE = /^@deepseek-ai\/[^/]+\/src(?:\/|$)/u

interface MatchLocation {
  readonly line: number
  readonly text: string
}

/** Options linking core portability checks with the base-modifications ledger. */
export interface CorePortabilityOptions {
  /** Paths explicitly registered in `docs/architecture/avenlo-base-modifications.md`. */
  readonly ledgerRegisteredPaths?: ReadonlySet<string>
  /** Upgrade wave (`0` enforces clean core baseline with zero exemptions; `1+` honors ledger). */
  readonly wave?: AvenloUpgradeWave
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

function countNewlines(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

function decodeCssEscapeMatch(hex: string | undefined, escapedChar: string | undefined): string {
  if (hex !== undefined) {
    const codePoint = Number.parseInt(hex, 16)
    if (!Number.isFinite(codePoint) || codePoint === 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
      return '\uFFFD'
    }
    return String.fromCodePoint(codePoint)
  }
  if (escapedChar !== undefined) return escapedChar
  return ''
}

function decodeCssWithLines(source: string): {
  readonly decoded: string
  readonly lineAt: (index: number) => number
} {
  const re = new RegExp(CSS_ESCAPE_RE.source, CSS_ESCAPE_RE.flags)
  let decoded = ''
  const lineStarts: Array<{ readonly decodedOffset: number; readonly line: number }> = [
    { decodedOffset: 0, line: 1 },
  ]
  let lastIndex = 0
  let currentLine = 1

  const appendLiteral = (chunk: string): void => {
    if (chunk.length === 0) return
    let start = 0
    for (let i = 0; i < chunk.length; i += 1) {
      if (chunk.charCodeAt(i) === 10) {
        decoded += chunk.slice(start, i + 1)
        currentLine += 1
        lineStarts.push({ decodedOffset: decoded.length, line: currentLine })
        start = i + 1
      }
    }
    if (start < chunk.length) decoded += chunk.slice(start)
  }

  for (const match of source.matchAll(re)) {
    const matchIndex = match.index
    appendLiteral(source.slice(lastIndex, matchIndex))
    const full = match[0]
    decoded += decodeCssEscapeMatch(match[1], match[2])
    const consumedNewlines = countNewlines(full)
    if (consumedNewlines > 0) {
      currentLine += consumedNewlines
      lineStarts.push({ decodedOffset: decoded.length, line: currentLine })
    }
    lastIndex = matchIndex + full.length
  }
  appendLiteral(source.slice(lastIndex))

  const lineAt = (index: number): number => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if ((lineStarts[mid]?.decodedOffset ?? 0) <= index) lo = mid
      else hi = mid - 1
    }
    return lineStarts[lo]?.line ?? 1
  }

  return { decoded, lineAt }
}

function decodeHtmlNumericEntities(text: string): string {
  return text.replace(HTML_NUMERIC_ENTITY_RE, (full, hex: string | undefined, dec: string | undefined) => {
    const codePoint = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? '', 10)
    if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return full
    return String.fromCodePoint(codePoint)
  })
}

function findDecodedRegexMatches(source: string, pattern: RegExp, decodeCss = false): MatchLocation[] {
  const re = new RegExp(pattern.source, pattern.flags)
  const matches: MatchLocation[] = []
  if (decodeCss) {
    const { decoded, lineAt } = decodeCssWithLines(source)
    for (const match of decoded.matchAll(re)) {
      matches.push({ line: lineAt(match.index), text: match[0] })
    }
    return matches
  }
  const lines = source.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? ''
    const decodedLine = decodeJsEscapes(rawLine)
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
  const variant = (relPath.endsWith('.tsx') || relPath.endsWith('.jsx'))
    ? ts.LanguageVariant.JSX
    : ts.LanguageVariant.Standard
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

function decodeTokenText(isJsx: boolean, text: string): string {
  return isJsx ? decodeHtmlNumericEntities(text) : decodeJsEscapes(text)
}

function normalizeJsxTextChunk(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/u)
  if (lines.length === 1) return raw
  const nonEmpty: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i] ?? ''
    if (i > 0) line = line.replace(/^[ \t]+/u, '')
    if (i < lines.length - 1) line = line.replace(/[ \t]+$/u, '')
    if (line.length > 0) nonEmpty.push(line)
  }
  return nonEmpty.join(' ')
}

function collectExtraJsxAvenloHits(sf: ts.SourceFile): MatchLocation[] {
  const hits: MatchLocation[] = []
  const flushRun = (runRaw: string, runLine: number, sumIndividualDecoded: number): void => {
    if (runRaw.length === 0) return
    const runDecoded = decodeHtmlNumericEntities(runRaw)
    const extra = countRegexMatches(runDecoded, AVENLO_TOKEN_RE) - sumIndividualDecoded
    for (let i = 0; i < extra; i += 1) {
      hits.push({ line: runLine, text: runDecoded })
    }
  }
  const inspectJsxChildren = (children: readonly ts.JsxChild[]): void => {
    let runRaw = ''
    let runLine = 0
    let sumIndividualDecoded = 0
    let sawEmptyExpression = false
    for (const child of children) {
      if (ts.isJsxText(child)) {
        const chunk = normalizeJsxTextChunk(child.getText(sf))
        if (chunk.length === 0) continue
        if (runRaw.length === 0) runLine = lineOf(sf, child)
        runRaw += chunk
        sumIndividualDecoded += countRegexMatches(decodeHtmlNumericEntities(chunk), AVENLO_TOKEN_RE)
      } else if (ts.isJsxExpression(child) && child.expression === undefined) {
        if (runRaw.length > 0) sawEmptyExpression = true
      } else {
        if (sawEmptyExpression) flushRun(runRaw, runLine, sumIndividualDecoded)
        runRaw = ''
        runLine = 0
        sumIndividualDecoded = 0
        sawEmptyExpression = false
      }
    }
    if (sawEmptyExpression) flushRun(runRaw, runLine, sumIndividualDecoded)
  }

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      const raw = node.getText(sf)
      const decoded = decodeHtmlNumericEntities(raw)
      const extra = countRegexMatches(decoded, AVENLO_TOKEN_RE) - countRegexMatches(raw, AVENLO_TOKEN_RE)
      for (let i = 0; i < extra; i += 1) {
        hits.push({ line: lineOf(sf, node), text: decoded })
      }
    } else if (
      ts.isJsxAttribute(node)
      && node.initializer !== undefined
      && ts.isStringLiteral(node.initializer)
    ) {
      const raw = node.initializer.text
      const decoded = decodeHtmlNumericEntities(raw)
      const baseline = Math.max(
        countRegexMatches(raw, AVENLO_TOKEN_RE),
        countRegexMatches(decodeJsEscapes(raw), AVENLO_TOKEN_RE),
      )
      const extra = countRegexMatches(decoded, AVENLO_TOKEN_RE) - baseline
      for (let i = 0; i < extra; i += 1) {
        hits.push({ line: lineOf(sf, node.initializer), text: decoded })
      }
    } else if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      inspectJsxChildren(node.children)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

function findCodeTokenAvenloHits(relPath: string, source: string): MatchLocation[] {
  const hits: MatchLocation[] = []
  scanCodeTokens(relPath, source, (token, rawText, rawValue, start) => {
    const isJsx = token === ts.SyntaxKind.JsxText
    const decodedRaw = decodeTokenText(isJsx, rawText)
    const decodedValue = rawValue ? decodeTokenText(isJsx, rawValue) : ''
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

  // Also catch escaped RegExp literals (e.g. /\u0061venlo/) and JSX numeric entities / split text via AST.
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const visitAst = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node)) {
      const decoded = decodeJsEscapes(node.text)
      if (countRegexMatches(node.text, AVENLO_TOKEN_RE) === 0 && countRegexMatches(decoded, AVENLO_TOKEN_RE) > 0) {
        hits.push({ line: lineOf(sf, node), text: decoded })
      }
    }
    ts.forEachChild(node, visitAst)
  }
  visitAst(sf)
  hits.push(...collectExtraJsxAvenloHits(sf))
  return hits
}

function isCssFile(relPath: string): boolean {
  return relPath.endsWith('.css')
}

function findAllAvenloMatches(relPath: string, source: string): MatchLocation[] {
  if (isCssFile(relPath)) {
    return findDecodedRegexMatches(source, AVENLO_TOKEN_RE, true)
  }
  const matches = findDecodedRegexMatches(source, AVENLO_TOKEN_RE)
  scanCodeTokens(relPath, source, (token, rawText, rawValue, start) => {
    const isJsx = token === ts.SyntaxKind.JsxText
    if (!rawValue && !isJsx) return
    const decodedRaw = decodeTokenText(isJsx, rawText)
    const decodedValue = rawValue ? decodeTokenText(isJsx, rawValue) : ''
    const valHits = Math.max(
      rawValue ? countRegexMatches(rawValue, AVENLO_TOKEN_RE) : 0,
      decodedValue ? countRegexMatches(decodedValue, AVENLO_TOKEN_RE) : 0,
      isJsx ? countRegexMatches(decodedRaw, AVENLO_TOKEN_RE) : 0,
    )
    const rawHits = countRegexMatches(decodeJsEscapes(rawText), AVENLO_TOKEN_RE)
    if (valHits > rawHits) {
      const line = lineNumberAt(source, start)
      for (let i = 0; i < valHits - rawHits; i += 1) {
        matches.push({ line, text: decodedValue || decodedRaw })
      }
    }
  })
  if (relPath.endsWith('.tsx') || relPath.endsWith('.jsx')) {
    const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
    matches.push(...collectExtraJsxAvenloHits(sf))
  }
  matches.sort((a, b) => a.line - b.line)
  return matches
}

function ceilingOf(table: Readonly<Record<string, number>>, key: string): number {
  return Object.hasOwn(table, key) ? (table[key] ?? 0) : 0
}

function scriptKindFor(relPath: string): ts.ScriptKind {
  if (relPath.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (relPath.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (relPath.endsWith('.js') || relPath.endsWith('.mjs') || relPath.endsWith('.cjs')) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

/**
 * Rule 1: Freeze Avenlo references inside `packages/core/<pkg>/src/` unless registered in
 * `docs/architecture/avenlo-base-modifications.md` during Wave 1+.
 */
export function findCoreAvenloCouplingViolations(
  relPath: string,
  source: string,
  options: CorePortabilityOptions = {},
): AvenloInvariantViolation[] {
  const norm = normalizePosix(relPath)
  const pkgMatch = /^packages\/core\/([^/]+)\/src\//u.exec(norm)
  const pkgName = pkgMatch?.[1]
  if (pkgName === undefined || PINNED_CORE_AVENLO_LEGACY_PACKAGES.has(pkgName)) {
    return []
  }
  const wave = options.wave ?? 3
  if (wave >= 1 && options.ledgerRegisteredPaths?.has(norm) === true) {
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
    what: `packages/core/* Avenlo coupling freeze exceeded (${String(matches.length)} hit(s) > pinned ceiling ${String(ceiling)}); register Avenlo behavior via a Cordis extension, service, event, or an approved Wave 1+ entry in docs/architecture/avenlo-base-modifications.md`,
  }]
}

/**
 * Rule 2: Freeze Avenlo coupling inside `packages/client/ui-primitives/src/`.
 * Enforces 0 code/import/string/comment hits everywhere (100% 0-diff ui-primitives).
 */
export function findUiPrimitivesAvenloCouplingViolations(
  relPath: string,
  source: string,
): AvenloInvariantViolation[] {
  const norm = normalizePosix(relPath)
  if (!norm.startsWith('packages/client/ui-primitives/src/')) return []
  const violations: AvenloInvariantViolation[] = []
  if (!isCssFile(norm)) {
    const codeHits = findCodeTokenAvenloHits(norm, source)
    for (const hit of codeHits) {
      violations.push({
        file: norm,
        line: hit.line,
        rule: 'portability-ui-primitives-no-avenlo',
        what: `packages/client/ui-primitives/* must remain product-neutral and 0-diff (found Avenlo code/import/string token ${JSON.stringify(hit.text)}); move Avenlo-specific UI logic to packages/client/ui-avenlo-*`,
      })
    }
    if (violations.length > 0) return violations
  }

  const rawMatches = findAllAvenloMatches(norm, source)
  const commentCeiling = ceilingOf(PINNED_UI_PRIMITIVES_AVENLO_COMMENT_CEILINGS, norm)
  if (rawMatches.length > commentCeiling) {
    const firstExcess = rawMatches[commentCeiling]
    violations.push({
      file: norm,
      line: firstExcess?.line ?? 1,
      rule: 'portability-ui-primitives-no-avenlo',
      what: `packages/client/ui-primitives/* Avenlo reference freeze exceeded (${String(rawMatches.length)} hit(s) > pinned ceiling ${String(commentCeiling)}); keep ui-primitives 100% 0-diff`,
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

function safeDecodeSpecifier(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value.replace(/%[0-7][0-9a-fA-F]/gu, (hex) => {
      try {
        return decodeURIComponent(hex)
      } catch {
        return hex
      }
    })
  }
}

function normalizeDeepImportSpecifier(specifier: string): string {
  const stripped = specifier.replace(/[?#].*$/u, '')
  const cleaned = safeDecodeSpecifier(stripped).replaceAll('\\', '/')
  if (!cleaned.startsWith('@deepseek-ai/')) return cleaned
  return posix.normalize(cleaned)
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression
  }
  return current
}

function isModuleResolutionCall(expression: ts.Expression): boolean {
  const callee = unwrapParens(expression)
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return true
  if (ts.isIdentifier(callee) && callee.text === 'require') return true
  const isResolveTarget = (targetExpr: ts.Expression): boolean => {
    const target = unwrapParens(targetExpr)
    if (ts.isIdentifier(target) && target.text === 'require') return true
    return ts.isMetaProperty(target)
      && target.keywordToken === ts.SyntaxKind.ImportKeyword
      && target.name.text === 'meta'
  }
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'resolve') {
    return isResolveTarget(callee.expression)
  }
  if (
    ts.isElementAccessExpression(callee)
    && ts.isStringLiteralLike(callee.argumentExpression)
    && callee.argumentExpression.text === 'resolve'
  ) {
    return isResolveTarget(callee.expression)
  }
  return false
}

function collectDeepSrcImportsFromAst(sf: ts.SourceFile): DeepImportHit[] {
  const hits: DeepImportHit[] = []
  const recordIfDeep = (node: ts.Node, literal: ts.Expression | undefined): void => {
    const candidate = literal === undefined ? undefined : unwrapParens(literal)
    if (candidate === undefined || !ts.isStringLiteralLike(candidate)) return
    const normalized = normalizeDeepImportSpecifier(candidate.text)
    if (DEEP_SRC_SPECIFIER_RE.test(normalized)) {
      hits.push({ line: lineOf(sf, node), specifier: candidate.text })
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
      if (isModuleResolutionCall(node.expression)) {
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
export function findPortabilityLockViolations(
  dshRoot: string,
  options: { readonly wave?: AvenloUpgradeWave } = {},
): AvenloInvariantViolation[] {
  const wave: AvenloUpgradeWave = options.wave ?? 3
  const violations: AvenloInvariantViolation[] = []

  // Link with base-mod-ledger fail-closed: only a valid ledger in Wave 1+ authorizes registered core files.
  let ledgerRegisteredPaths: ReadonlySet<string> | undefined
  if (wave >= 1) {
    const ledger = loadBaseModLedger(dshRoot)
    if (ledger.parseViolations.length === 0) {
      ledgerRegisteredPaths = new Set(ledger.byPath.keys())
    }
  }

  // 1. packages/core/*/src/**/*.{ts,tsx,js,jsx,mjs,mts,cjs,cts,css}
  const coreFiles = collectSourceFiles(dshRoot, ['packages/core/*/src/**/*.{ts,tsx,js,jsx,mjs,mts,cjs,cts,css}'])
  if (coreFiles.length === 0) {
    violations.push({
      file: 'packages/core',
      line: 1,
      rule: 'portability-core-no-avenlo',
      what: 'fail-closed: found 0 source files under packages/core/*/src/ (cannot verify core Avenlo freeze)',
    })
  } else {
    const coreOptions = ledgerRegisteredPaths === undefined ? { wave } : { wave, ledgerRegisteredPaths }
    for (const file of coreFiles) {
      const src = readFileSync(resolve(dshRoot, file), 'utf8')
      violations.push(...findCoreAvenloCouplingViolations(file, src, coreOptions))
    }
  }

  // 2. packages/client/ui-primitives/src/**/*.{ts,tsx,js,jsx,mjs,mts,cjs,cts,css}
  const uiPrimitivesFiles = collectSourceFiles(dshRoot, ['packages/client/ui-primitives/src/**/*.{ts,tsx,js,jsx,mjs,mts,cjs,cts,css}'])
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
    'packages/*/src/**/*.{ts,tsx,js,jsx,mjs,mts,cjs,cts}',
    'packages/*/*/src/**/*.{ts,tsx,js,jsx,mjs,mts,cjs,cts}',
    'apps/*/src/**/*.{ts,tsx,js,jsx,mjs,mts,cjs,cts}',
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
