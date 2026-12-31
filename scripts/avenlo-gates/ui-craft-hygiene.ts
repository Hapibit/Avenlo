/**
 * L2 deterministic UI craft, token integrity, backdrop hygiene, and consumer copy gate.
 * Encodes recurring UI regressions from Poteto audits into CI so they fail before review.
 * @module scripts/avenlo-gates/ui-craft-hygiene
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import { lineOf, normalizePosix, type AvenloInvariantViolation } from './types.ts'

const CSS_SCAN_ROOTS = [
  'packages/client/ui-avenlo-brand/src',
  'packages/client/ui-avenlo-explain/src',
  'packages/client/ui-avenlo-graph/src',
  'packages/client/ui-avenlo-kit/src',
  'packages/client/ui-avenlo-knowledge/src',
  'packages/client/ui-avenlo-memory/src',
  'packages/client/ui-avenlo-observation/src',
  'packages/client/ui-avenlo-pet/src',
  'packages/client/ui-avenlo-support/src',
  'packages/client/ui-agent-preset/src',
  'packages/client/ui-conversation/src',
  'packages/client/ui-model-selection/src',
  'packages/client/ui-settings-account/src',
  'packages/client/ui-settings-general/src',
  'packages/client/ui-settings-models/src',
  'packages/client/ui-settings-subagent/src',
  'packages/client/ui-sidebar/src',
] as const

const COPY_SCAN_ROOTS = [
  'packages/client/ui-avenlo-brand/src',
  'packages/client/ui-avenlo-explain/src',
  'packages/client/ui-avenlo-graph/src',
  'packages/client/ui-avenlo-kit/src',
  'packages/client/ui-avenlo-knowledge/src',
  'packages/client/ui-avenlo-memory/src',
  'packages/client/ui-avenlo-observation/src',
  'packages/client/ui-avenlo-pet/src',
  'packages/client/ui-avenlo-support/src',
  'packages/client/ui-agent-preset/src',
  'packages/client/ui-settings-general/src',
  'packages/client/ui-settings-models/src',
] as const

const BANNED_CONSUMER_COPY_PATTERNS: readonly { readonly id: string; readonly re: RegExp; readonly what: string }[] = [
  { id: 'fsrs-jargon', re: /\bFSRS\b/u, what: 'Consumer UI copy leaks algorithm jargon "FSRS"; use plain review wording.' },
  { id: 'ragflow-jargon', re: /\bRAGFlow\b/iu, what: 'Consumer UI copy leaks retired "RAGFlow" jargon.' },
  { id: 'douyin-anticrawl', re: /douyin_anticrawl|抖音触发反爬/iu, what: 'Consumer UI copy retains retired Douyin anti-crawl strings.' },
  { id: 'bili-video-share', re: /B\s*站逛到好视频|和分享视频时/u, what: 'Consumer UI copy retains retired Bilibili video-share strings.' },
  { id: 'bailian-qwen-lockin', re: /阿里云百炼\s*→\s*Qwen\s*Plus/u, what: 'Consumer UI copy hardcodes vendor/model recommendation violating P2 neutrality.' },
  { id: 'retired-memory-lens', re: /懂我\s*\/\s*仅本项目\s*\/\s*无痕/u, what: 'Consumer UI copy references retired 3-tier Session Memory Lens.' },
]

const RETIRED_DEAD_UI_FILES = [
  'packages/client/ui-avenlo-knowledge/src/client/RagflowSettings.tsx',
] as const

function walkMatchingFiles(dir: string, predicate: (rel: string) => boolean, out: string[], root: string): void {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkMatchingFiles(full, predicate, out, root)
    } else if (entry.isFile()) {
      const rel = normalizePosix(relative(root, full))
      if (predicate(rel)) out.push(rel)
    }
  }
}

function lineNumberAt(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//gu, match => match.replace(/[^\n]/gu, ' '))
}

/**
 * Collect every `--dsw-*` and `--avenlo-*` custom property declared in a CSS text corpus.
 * @param cssTexts - Stylesheet contents to scan for `--token:` declarations.
 * @returns Set of declared custom property names.
 */
export function collectDefinedUiTokens(cssTexts: readonly string[]): ReadonlySet<string> {
  const defined = new Set<string>()
  const declRe = /(--(?:dsw|avenlo)-[a-z0-9-]+)\s*:/giu
  for (const raw of cssTexts) {
    const cleaned = stripCssComments(raw)
    for (const match of cleaned.matchAll(declRe)) {
      const token = match[1]
      if (token !== undefined) defined.add(token)
    }
  }
  return defined
}

/**
 * Check a CSS stylesheet for undefined `--dsw-*` / `--avenlo-*` references and hardcoded backdrop blur.
 * @param file - Repository-relative file path.
 * @param css - Raw stylesheet content.
 * @param definedTokens - Complete set of defined design tokens across the client shell.
 * @returns List of UI craft violations found in `css`.
 */
export function findCssCraftViolationsInText(
  file: string,
  css: string,
  definedTokens: ReadonlySet<string>,
): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const violations: AvenloInvariantViolation[] = []
  const cleaned = stripCssComments(css)

  const varRe = /var\(\s*(--(?:dsw|avenlo)-[a-z0-9-]+)\b/giu
  for (const match of cleaned.matchAll(varRe)) {
    const token = match[1]
    if (token === undefined || definedTokens.has(token)) continue
    violations.push({
      file: norm,
      line: lineNumberAt(cleaned, match.index),
      rule: 'ui-undefined-css-token',
      what: `CSS references undefined design token "${token}".`,
    })
  }

  const backdropBlurRe = /(?:Backdrop|backdrop)[^{}]*\{[^}]*backdrop-filter\s*:\s*blur\(/gu
  for (const match of cleaned.matchAll(backdropBlurRe)) {
    violations.push({
      file: norm,
      line: lineNumberAt(cleaned, match.index),
      rule: 'ui-hardcoded-backdrop-blur',
      what: 'Backdrop rule hardcodes backdrop-filter: blur(...); use var(--dsw-mask-blur) instead.',
    })
  }

  return violations
}

/**
 * Verify `--dsw-menu-surface-fill` keeps high opacity (`>= 0.90`) in both Light and Dark themes.
 * @param file - Repository-relative path to `design-platform.css`.
 * @param css - Raw stylesheet text.
 * @returns Violations for translucent menu surfaces (`alpha < 0.90`).
 */
export function findMenuSurfaceOpacityViolations(file: string, css: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const cleaned = stripCssComments(css)
  const violations: AvenloInvariantViolation[] = []
  const fillRe = /--dsw-menu-surface-fill\s*:\s*rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)/gu
  for (const match of cleaned.matchAll(fillRe)) {
    const alpha = Number(match[1])
    if (!Number.isFinite(alpha) || alpha >= 0.9) continue
    violations.push({
      file: norm,
      line: lineNumberAt(cleaned, match.index),
      rule: 'ui-translucent-menu-surface',
      what: `--dsw-menu-surface-fill alpha=${String(alpha)} is below 0.90 and bleeds background text through.`,
    })
  }
  return violations
}

/**
 * Check TypeScript locale/guide/onboarding string literals for banned engineering jargon or retired copy.
 * @param file - Repository-relative TS/TSX file path.
 * @param source - Raw TypeScript source text.
 * @returns List of banned consumer copy violations.
 */
export function findConsumerCopyViolationsInSource(file: string, source: string): AvenloInvariantViolation[] {
  const norm = normalizePosix(file)
  const sf = ts.createSourceFile(norm, source, ts.ScriptTarget.Latest, true)
  const violations: AvenloInvariantViolation[] = []

  const checkLiteral = (node: ts.Node, text: string): void => {
    for (const rule of BANNED_CONSUMER_COPY_PATTERNS) {
      if (!rule.re.test(text)) continue
      violations.push({
        file: norm,
        line: lineOf(sf, node),
        rule: `ui-consumer-copy/${rule.id}`,
        what: rule.what,
      })
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const parent = node.parent
      if (ts.isPropertyAssignment(parent) && parent.name === node) return
      checkLiteral(node, node.text)
      return
    }
    if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      checkLiteral(node, node.text)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

/**
 * Run all repository-wide L2 UI craft, token integrity, opacity, dead-UI, and consumer-copy gates.
 * @param dshRoot - Absolute path to the repository root.
 * @returns All detected UI craft invariant violations.
 */
export function findUiCraftHygieneViolations(dshRoot: string): AvenloInvariantViolation[] {
  const violations: AvenloInvariantViolation[] = []

  for (const deadFile of RETIRED_DEAD_UI_FILES) {
    if (existsSync(resolve(dshRoot, deadFile))) {
      violations.push({
        file: deadFile,
        line: 1,
        rule: 'ui-retired-dead-component',
        what: `Retired unmounted UI file "${deadFile}" must stay deleted.`,
      })
    }
  }

  const allCssFiles: string[] = []
  walkMatchingFiles(resolve(dshRoot, 'packages/client'), rel => rel.endsWith('.css'), allCssFiles, dshRoot)
  walkMatchingFiles(resolve(dshRoot, 'packages/avenlo'), rel => rel.endsWith('.css'), allCssFiles, dshRoot)

  const cssContents = new Map<string, string>()
  for (const rel of allCssFiles) {
    cssContents.set(rel, readFileSync(resolve(dshRoot, rel), 'utf8'))
  }
  const webPetStylesRel = 'packages/client/ui-avenlo-pet/src/client/web-pet-carrier-styles.ts'
  if (existsSync(resolve(dshRoot, webPetStylesRel))) {
    cssContents.set(webPetStylesRel, readFileSync(resolve(dshRoot, webPetStylesRel), 'utf8'))
  }

  const definedTokens = new Set(collectDefinedUiTokens([...cssContents.values()]))
  // Also collect custom properties dynamically written via style.setProperty('--avenlo-*' / '--dsw-*', ...).
  const tsFiles: string[] = []
  for (const rootPrefix of CSS_SCAN_ROOTS) {
    walkMatchingFiles(resolve(dshRoot, rootPrefix), rel => /\.tsx?$/u.test(rel), tsFiles, dshRoot)
  }
  const setPropRe = /setProperty\(\s*['"](--(?:dsw|avenlo)-[a-z0-9-]+)['"]/gu
  for (const rel of tsFiles) {
    const src = readFileSync(resolve(dshRoot, rel), 'utf8')
    for (const match of src.matchAll(setPropRe)) {
      const token = match[1]
      if (token !== undefined) definedTokens.add(token)
    }
  }
  const platformRel = 'packages/client/ui-theme/src/styles/design-platform.css'
  const platformCss = cssContents.get(platformRel)
  if (platformCss !== undefined) {
    violations.push(...findMenuSurfaceOpacityViolations(platformRel, platformCss))
  }

  for (const [rel, text] of cssContents) {
    if (!CSS_SCAN_ROOTS.some(prefix => rel.startsWith(prefix))) continue
    violations.push(...findCssCraftViolationsInText(rel, text, definedTokens))
  }

  const copyFiles: string[] = []
  for (const rootPrefix of COPY_SCAN_ROOTS) {
    walkMatchingFiles(
      resolve(dshRoot, rootPrefix),
      rel => /(?:^|\/)(?:.*locales.*|.*guide.*)\.tsx?$/u.test(rel),
      copyFiles,
      dshRoot,
    )
  }
  const welcomeRel = 'apps/desktop/src/client/WelcomePage.tsx'
  if (existsSync(resolve(dshRoot, welcomeRel))) copyFiles.push(welcomeRel)

  for (const rel of copyFiles) {
    violations.push(...findConsumerCopyViolationsInSource(rel, readFileSync(resolve(dshRoot, rel), 'utf8')))
  }

  return violations
}
