/**
 * Enforce intra-package domain layering inside `packages/client/*\/src/client/`.
 * verify-module-graph covers package-level edges; this gate covers the
 * directory level: domain directories may import `contract/` and never each
 * other, and only the assembly point (`apply.ts` / `index.ts`) may import
 * across domains.
 *
 * Layer model (lower may not import higher):
 *   0  contract/            shared contract API (types + slot declarations)
 *   1  <domain>/ + service  domain implementations (skeleton/, chat/, ...)
 *   2  apply.ts, index.ts   assembly point and re-export shell
 *
 * Run directly:
 *   pnpm exec tsx scripts/verify-client-domain-graph.ts
 */

import { globSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, resolve, sep } from 'node:path'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '..')
const CLIENT_DIR = join(root, 'packages/client')

/** Directory names treated as the shared contract layer (importable by all). */
const CONTRACT_DIRS = new Set(['contract'])
/** Top-level client files allowed to import across domains (assembly layer). */
const ASSEMBLY_FILES = new Set(['apply.ts', 'index.ts', 'index.tsx'])

interface Violation { file: string; imported: string; reason: string }
interface ModuleEdge { specifier: string; plainDefaultImport: boolean }

/** Recursively list .ts/.tsx files under dir (relative paths). */
function listSources(dir: string): string[] {
  return globSync('**/*.{ts,tsx}', { cwd: dir })
    .map(rel => rel.split(sep).join('/'))
    .filter(rel => !/\.legacy\./.test(rel.slice(rel.lastIndexOf('/') + 1)))
    .sort()
}

/** First path segment of a client-relative file, or '' for top-level files. */
function domainOf(rel: string): string {
  const ix = rel.indexOf('/')
  return ix === -1 ? '' : rel.slice(0, ix)
}

/**
 * Resolve one relative import to a client-directory-relative path.
 * @param file - Importing file relative to `src/client`.
 * @param specifier - Relative module specifier from that file.
 * @returns Normalized path, preserving leading `..` segments outside `src/client`.
 */
export function resolveClientImport(file: string, specifier: string): string {
  return posix.normalize(posix.join(posix.dirname(file), specifier))
}

function moduleEdges(file: ts.SourceFile): ModuleEdge[] {
  const edges: ModuleEdge[] = []
  const add = (value: ts.Expression | undefined, plainDefaultImport = false): void => {
    if (value !== undefined && ts.isStringLiteralLike(value) && value.text.startsWith('.')) {
      edges.push({ specifier: value.text, plainDefaultImport })
    }
  }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const plainDefault = clause?.name !== undefined && clause.phaseModifier === undefined
        && clause.namedBindings === undefined && node.attributes === undefined
      add(node.moduleSpecifier, plainDefault)
    } else if (ts.isExportDeclaration(node)) {
      add(node.moduleSpecifier)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression)
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal)
    } else if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ts.isIdentifier(node.expression) && node.expression.text === 'require')) {
      add(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return edges
}

function checkPackage(pkgName: string, clientDir: string, files: readonly string[]): Violation[] {
  const violations: Violation[] = []
  for (const rel of files) {
    const fromDomain = domainOf(rel)
    const isAssembly = fromDomain === '' && ASSEMBLY_FILES.has(rel)
    if (isAssembly) continue
    const source = ts.createSourceFile(rel, readFileSync(join(clientDir, rel), 'utf8'), ts.ScriptTarget.Latest, false)
    for (const { specifier: spec, plainDefaultImport } of moduleEdges(source)) {
      const target = resolveClientImport(rel, spec)
      if (target === '..' || target.startsWith('../')) continue // package-level rules govern
      const toDomain = domainOf(target)
      if (toDomain === '' || CONTRACT_DIRS.has(toDomain)) continue // top-level shared file or contract layer
      if (fromDomain === toDomain) continue // inside one domain
      // A bare SVG/WebP default import produces a URL value in Vite and in our Client bundle loader.
      if (plainDefaultImport && /\.(?:svg|webp)$/u.test(spec)
        && lstatSync(join(clientDir, target), { throwIfNoEntry: false })?.isFile() === true) continue
      violations.push({
        file: `${pkgName}/src/client/${rel}`,
        imported: spec,
        reason: fromDomain === ''
          ? `top-level non-assembly file imports domain "${toDomain}" (only apply/index may assemble)`
          : `domain "${fromDomain}" imports sibling domain "${toDomain}" (route shared API through contract/)`,
      })
    }
  }
  return violations
}

/**
 * Inspect the Client source domains under one packages/client directory.
 * @param directory - Directory containing the Client packages to inspect.
 * @returns Every relative import that violates layering inside a Client package.
 * @throws When the directory contains no Client source files.
 */
export function collectClientDomainViolations(directory: string): Violation[] {
  const violations: Violation[] = []
  let sourceCount = 0
  for (const pkg of readdirSync(directory)) {
    const clientDir = join(directory, pkg, 'src/client')
    if (statSync(clientDir, { throwIfNoEntry: false })?.isDirectory() !== true) continue
    const files = listSources(clientDir)
    sourceCount += files.length
    violations.push(...checkPackage(pkg, clientDir, files))
  }
  if (sourceCount === 0) throw new Error(`No Client source files found under ${directory}`)
  return violations
}

function main(): void {
  const violations = collectClientDomainViolations(CLIENT_DIR)
  if (violations.length > 0) {
    console.error(`verify-client-domain-graph: ${violations.length} violation(s):`)
    for (const v of violations) console.error(`  ${v.file} -> ${v.imported}\n    ${v.reason}`)
    process.exitCode = 1
    return
  }
  console.log('verify-client-domain-graph: client domain layering clean.')
}

if (import.meta.filename === resolve(process.argv[1] ?? '')) main()
