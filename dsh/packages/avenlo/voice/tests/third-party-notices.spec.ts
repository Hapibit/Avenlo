import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

describe('voice third-party notices and package manifest', () => {
  it('documents upstream adaptation and missing upstream license restriction in THIRD_PARTY_NOTICES.md and package.json', async () => {
    const manifestRaw = await readFile(new URL('../package.json', import.meta.url), 'utf8')
    const manifest = JSON.parse(manifestRaw) as { files?: string[] }
    expect(manifest.files).toContain('THIRD_PARTY_NOTICES.md')

    const notices = await readFile(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8')
    expect(notices).toContain('aa2246740/dsh-livevoice')
    expect(notices).toContain('0.1.7')
    expect(notices).toContain('66a83058cb449ef15608573ca48eddbafb84f57c')
    expect(notices).toMatch(/no\s+`?LICENSE`?/iu)
    expect(notices).toMatch(/redistribution/iu)
    expect(notices).toMatch(/clean-room/iu)
  })
})
