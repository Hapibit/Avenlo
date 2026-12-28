/**
 * Enforce intra-package domain layering inside `packages/client/*\/src/client/`.
 * verify-package-dependencies covers package-level edges; this gate covers the
 * directory level: domain directories may import `contract/` and never each
 * other, and only the assembly point (`apply.ts` / `index.ts`) may import
 * across domains. The recorded inventory permits only existing imports and
 * can be pruned as shared packages are migrated.
 *
 * Layer model (lower may not import higher):
 *   0  contract/            shared contract API (types + slot declarations)
 *   1  <domain>/ + service  domain implementations (skeleton/, chat/, ...)
 *   2  apply.ts, index.ts   assembly point and re-export shell
 *
 * Run directly:
 *   pnpm exec tsx scripts/verify-client-domain-graph.ts
 */

import { globSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, resolve, sep } from 'node:path'
import ts from 'typescript'
import { runInventoryGate, syntaxFingerprint, verifyInventory, type InventoryFinding, type InventoryGate } from './baseline-inventory.ts'

const root = resolve(import.meta.dirname, '..')

/** Directory names treated as the shared contract layer (importable by all). */
const CONTRACT_DIRS = new Set(['contract'])
/** Top-level client files allowed to import across domains (assembly layer). */
const ASSEMBLY_FILES = new Set(['apply.ts', 'index.ts', 'index.tsx'])

interface Violation extends InventoryFinding { imported: string; reason: string }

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

function checkPackage(pkgName: string, clientDir: string, files: readonly string[]): Violation[] {
  const violations: Violation[] = []
  for (const rel of files) {
    const fromDomain = domainOf(rel)
    const isAssembly = fromDomain === '' && ASSEMBLY_FILES.has(rel)
    if (isAssembly) continue
    const source = ts.createSourceFile(rel, readFileSync(join(clientDir, rel), 'utf8'), ts.ScriptTarget.Latest)
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue
      const moduleSpecifier = statement.moduleSpecifier
      if (moduleSpecifier === undefined || !ts.isStringLiteral(moduleSpecifier) || !moduleSpecifier.text.startsWith('.')) continue
      const spec = moduleSpecifier.text
      const target = resolveClientImport(rel, spec)
      if (target === '..' || target.startsWith('../')) continue // package-level rules govern
      const toDomain = domainOf(target)
      if (toDomain === '' || CONTRACT_DIRS.has(toDomain)) continue // top-level shared file or contract layer
      if (fromDomain === toDomain) continue // inside one domain
      violations.push({
        file: `packages/client/${pkgName}/src/client/${rel}`,
        fingerprint: syntaxFingerprint(statement, source),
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
 * Find violations of client domain imports in the repository.
 * @param repoRoot - Repository root containing the client packages.
 * @returns Invalid imports and their syntax identities.
 */
export function scanClientDomainGraph(repoRoot: string): Violation[] {
  const violations: Violation[] = []
  const packagesDir = join(repoRoot, 'packages/client')
  let fileCount = 0
  for (const pkg of readdirSync(packagesDir)) {
    const clientDir = join(packagesDir, pkg, 'src/client')
    if (!statSync(clientDir, { throwIfNoEntry: false })?.isDirectory()) continue
    const files = listSources(clientDir)
    fileCount += files.length
    violations.push(...checkPackage(pkg, clientDir, files))
  }
  if (fileCount === 0) throw new Error('verify-client-domain-graph: no client sources found')
  return violations
}

const gate: InventoryGate<Violation> = {
  name: 'verify-client-domain-graph',
  baselinePath: 'scripts/client-domain-graph.baseline.json',
  scan: scanClientDomainGraph,
  rejection: 'new cross-domain imports must use the shared contract or the assembly entry.',
  describe: finding => `${finding.file} -> ${finding.imported}\n    ${finding.reason}`,
  success: count => `verify-client-domain-graph: no new violations; ${String(count)} recorded imports remain.`,
}

/**
 * Enforce the client domain baseline.
 * @param repoRoot - Repository root containing the baseline and source files.
 * @returns The number of recorded violations still present.
 */
export function verifyClientDomainGraph(repoRoot: string): number {
  return verifyInventory(gate, repoRoot)
}

if (import.meta.filename === resolve(process.argv[1] ?? '')) runInventoryGate(gate, root)
