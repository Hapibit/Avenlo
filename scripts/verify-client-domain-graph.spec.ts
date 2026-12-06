import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { collectClientDomainViolations, resolveClientImport } from './verify-client-domain-graph.ts'

function checkFixture(files: Readonly<Record<string, string>>): string[] {
  const root = mkdtempSync(join(tmpdir(), 'dsh-client-domain-graph-'))
  try {
    for (const [relative, source] of Object.entries(files)) {
      const path = join(root, 'ui-test', 'src', 'client', relative)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, source)
    }
    return collectClientDomainViolations(root).map(violation => violation.imported)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('client domain import resolution', () => {
  it('preserves imports that leave src/client from a top-level file', () => {
    expect(resolveClientImport('styles.ts', '../styles/base.css?inline'))
      .toBe('../styles/base.css?inline')
  })

  it('normalizes imports between domains inside src/client', () => {
    expect(resolveClientImport('input/hub.ts', '../queue/store.ts'))
      .toBe('queue/store.ts')
  })
})

describe('client domain source collection', () => {
  it('accepts only plain default imports of existing SVG and WebP files', () => {
    const imports = [
      "import svg from './assets/guide.svg'",
      "import webp from './assets/guide.webp'",
      "import missing from './assets/missing.svg'",
      "import directory from './assets/folder.webp'",
      "import raw from './assets/guide.svg?raw'",
      "import component from './assets/guide.svg?component'",
      "import image from './assets/guide.webp' with { type: 'module' }",
      "import './assets/guide.svg'",
      "import type illustration from './assets/guide.svg'",
      "import cover, { width } from './assets/guide.webp'",
      "export { default as guide } from './assets/guide.svg'",
      "import css from './assets/guide.module.css'",
      "import script from './assets/guide.svg.ts'",
    ]
    expect(checkFixture({
      'Page.tsx': imports.join('\n'),
      'assets/guide.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
      'assets/guide.webp': 'fixture WebP bytes',
      'assets/folder.webp/entry.txt': 'directory with an asset suffix',
      'assets/guide.module.css': '.guide {}',
      'assets/guide.svg.ts': 'export default () => 0',
    })).toEqual([
      './assets/missing.svg', './assets/folder.webp', './assets/guide.svg?raw', './assets/guide.svg?component',
      './assets/guide.webp', './assets/guide.svg', './assets/guide.svg', './assets/guide.webp', './assets/guide.svg',
      './assets/guide.module.css', './assets/guide.svg.ts',
    ])
  })

  it('uses syntax instead of comments or strings and checks statically known module dependencies', () => {
    const source = [
      "// import value from '../modules/comment.ts'",
      "const explanation = `export { fake } from '../modules/example.ts'`",
      "import { value } from /* comment */ '../modules/value.ts'",
      "import type { Type } from '../modules/type.ts'",
      "export { RUNTIME } from '../modules/runtime.ts'",
      "export type { Options } from '../modules/options.ts'",
      "import '../modules/side-effect.css'",
      "import legacy = require('../modules/legacy.ts')",
      "type ImportType = typeof import('../modules/type-expression.ts')",
      'const lazy = () => import(`../modules/lazy.ts`)',
      "const common = require('../modules/common.js')",
      "import { shared } from '../contract/common.ts'",
      "import { local } from './local.ts'",
    ].join('\n')
    expect(checkFixture({ 'view/Panel.tsx': source })).toEqual([
      '../modules/value.ts', '../modules/type.ts', '../modules/runtime.ts', '../modules/options.ts', '../modules/side-effect.css',
      '../modules/legacy.ts', '../modules/type-expression.ts', '../modules/lazy.ts', '../modules/common.js',
    ])
  })

  it('refuses an empty source corpus', () => {
    expect(() => checkFixture({ 'assets/image.svg': '<svg/>' })).toThrow('No Client source files found')
  })
})
