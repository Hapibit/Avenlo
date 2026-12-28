import { afterEach, describe, expect, it } from 'vitest'
import { createInventoryRepo, removeInventoryRepos, writeFixture } from './baseline-inventory.fixture.ts'
import { countInventory } from './baseline-inventory.ts'
import { resolveClientImport, scanClientDomainGraph, verifyClientDomainGraph } from './verify-client-domain-graph.ts'

afterEach(removeInventoryRepos)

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

describe('client domain baseline', () => {
  const baseline = 'scripts/client-domain-graph.baseline.json'
  const source = 'packages/client/example/src/client/input/hub.ts'
  const legacy = "import { queue } from '../queue/store.ts'\n"

  it('accepts only recorded imports and does not grant a file-wide allowance', () => {
    const root = createInventoryRepo(baseline, 'export {}\n')
    writeFixture(root, source, legacy)
    const contents = `${JSON.stringify(countInventory(scanClientDomainGraph(root)), null, 2)}\n`
    writeFixture(root, baseline, contents)
    expect(verifyClientDomainGraph(root)).toBe(1)

    writeFixture(root, source, `${legacy}import { format } from '../render/format.ts'\n`)
    expect(() => verifyClientDomainGraph(root)).toThrow('../render/format.ts')

    writeFixture(root, source, `${legacy}${legacy}`)
    expect(() => verifyClientDomainGraph(root)).toThrow('../queue/store.ts')
  })

  it('ignores comments and detects real re-exports across domains', () => {
    const root = createInventoryRepo(baseline, 'export {}\n')
    writeFixture(root, source, `// ${legacy}export { queue } from '../queue/store.ts'\n`)
    expect(scanClientDomainGraph(root)).toHaveLength(1)
  })
})
