/**
 * Source-discovery and fragment validation coverage for `verify-md-links`: a
 * `#fragment` onto a Markdown target — same-file anchors included — must name
 * a real heading slug or explicit `<a id>`, while non-Markdown fragments and
 * external targets stay out of scope.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { documentAnchors, findViolations, githubSlug, markdownLinkCache, markdownLinkSourcePaths } from './verify-md-links.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function layout(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'md-links-'))
  roots.push(root)
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), content)
  }
  return root
}

function violationsIn(root: string, rel: string): { url: string; reason: string }[] {
  return findViolations(join(root, rel), markdownLinkCache(), root).map(({ url, reason }) => ({ url, reason }))
}

describe('Markdown source discovery', () => {
  it('rejects broken links in both top-level package indexes', () => {
    const root = layout({
      'packages/README.md': '[removed group](removed/README.md)\n',
      'packages/README.zh.md': '[removed group](removed/README.zh.md)\n',
    })
    const sources = markdownLinkSourcePaths(root)
    const violations = sources.flatMap(file => findViolations(join(root, file), markdownLinkCache(), root))
    expect(violations.map(({ file, reason }) => ({ file, reason })).sort((a, b) => a.file.localeCompare(b.file)))
      .toEqual([
        { file: join('packages', 'README.md'), reason: 'target' },
        { file: join('packages', 'README.zh.md'), reason: 'target' },
      ])
  })

  it('checks package instructions and nested docs while excluding unpatterned .agents/notes paths', () => {
    const root = layout({
      'packages/AGENTS.md': '[missing](missing.md)\n',
      'packages/core/README.md': '[missing](missing.md)\n',
      'packages/core/probe/README.md': '[missing](missing.md)\n',
      '.agents/notes/archived/process/frozen.md': '[historical](missing.md)\n',
    })
    const sources = markdownLinkSourcePaths(root)
    const violations = sources.flatMap(file => findViolations(join(root, file), markdownLinkCache(), root))
    expect(violations.map(({ file }) => file).sort()).toEqual([
      join('packages', 'AGENTS.md'),
      join('packages', 'core', 'README.md'),
      join('packages', 'core', 'probe', 'README.md'),
    ])
  })

  it('catches broken links in root design/notice docs, apps, benchmarks, and tooling AGENTS', () => {
    const root = layout({
      'DESIGN.md': '[missing](missing.md)\n',
      'THIRD_PARTY_NOTICES.md': '[missing](missing.md)\n',
      'apps/desktop/README.md': '[missing](missing.md)\n',
      'benchmarks/AGENTS.md': '[missing](missing.md)\n',
      'benchmarks/mini/README.md': '[missing](missing.md)\n',
      '.github/AGENTS.md': '[missing](missing.md)\n',
      'scripts/AGENTS.md': '[missing](missing.md)\n',
    })
    const sources = markdownLinkSourcePaths(root)
    const violations = sources.flatMap(file => findViolations(join(root, file), markdownLinkCache(), root))
    expect(violations.map(({ file }) => file).sort()).toEqual([
      join('.github', 'AGENTS.md'),
      'DESIGN.md',
      'THIRD_PARTY_NOTICES.md',
      join('apps', 'desktop', 'README.md'),
      join('benchmarks', 'AGENTS.md'),
      join('benchmarks', 'mini', 'README.md'),
      join('scripts', 'AGENTS.md'),
    ])
  })

  it('exempts removed upstream .agents/notes links only inside packages/core when .agents/notes is absent', () => {
    const root = layout({
      'packages/core/session/README.md': [
        '[hist](../../../.agents/notes/implemented/x.md)',
        '[broken](missing.md)',
        '[sibling-dir](../../../.agents/notes-extra/x.md)',
        '[dotdot](../../../.agents/notes/../secret.md)',
        '[encoded-dotdot](../../../.agents/notes/%2e%2e/secret.md)',
      ].join(' ') + '\n',
      'packages/core-extra/README.md': '[sibling-pkg](../../.agents/notes/implemented/x.md)\n',
      'docs/guide.md': '[stale](../.agents/notes/implemented/x.md)\n',
    })
    expect(violationsIn(root, 'packages/core/session/README.md')).toEqual([
      { url: 'missing.md', reason: 'target' },
      { url: '../../../.agents/notes-extra/x.md', reason: 'target' },
      { url: '../../../.agents/notes/../secret.md', reason: 'target' },
      { url: '../../../.agents/notes/%2e%2e/secret.md', reason: 'target' },
    ])
    expect(violationsIn(root, 'packages/core-extra/README.md')).toEqual([
      { url: '../../.agents/notes/implemented/x.md', reason: 'target' },
    ])
    expect(violationsIn(root, 'docs/guide.md')).toEqual([{ url: '../.agents/notes/implemented/x.md', reason: 'target' }])

    const rootWithNotes = layout({
      '.agents/notes/keep.md': '# Keep\n',
      'packages/core/session/README.md': '[hist](../../../.agents/notes/implemented/x.md)\n',
    })
    expect(violationsIn(rootWithNotes, 'packages/core/session/README.md')).toEqual([
      { url: '../../../.agents/notes/implemented/x.md', reason: 'target' },
    ])
  })
})

describe('documentAnchors', () => {
  it('slugs rendered heading text, suffixes repeats, and reads explicit <a id> anchors', () => {
    const anchors = documentAnchors([
      '# My Doc',
      '## Live `events` — mode!',
      '## Repeat',
      '## Repeat',
      '<a id="hand-anchor"></a>',
      '',
    ].join('\n'))
    expect(anchors).toEqual(new Set(['my-doc', 'live-events--mode', 'repeat', 'repeat-1', 'hand-anchor']))
    expect(githubSlug('Security and authority are non-goals')).toBe('security-and-authority-are-non-goals')
  })

  it('keeps underscores the way GitHub does', () => {
    expect(githubSlug('Showcase: web_fetch')).toBe('showcase-web_fetch')
    expect(documentAnchors('## Showcase: web_fetch\n')).toEqual(new Set(['showcase-web_fetch']))
  })

  it('slugs a heading containing a link from its rendered text', () => {
    expect(documentAnchors('## [Install](setup.md)\n')).toEqual(new Set(['install']))
  })

  it('bumps repeat suffixes past occupied slugs, matching GitHub', () => {
    const anchors = documentAnchors(['## Repeat', '## Repeat-1', '## Repeat', ''].join('\n'))
    expect(anchors).toEqual(new Set(['repeat', 'repeat-1', 'repeat-2']))
  })

  it('ignores <a id> inside code fences, inline code, and HTML comments', () => {
    const anchors = documentAnchors([
      '# Doc',
      '```md',
      '<a id="fenced"></a>',
      '```',
      'Inline `<a id="inline"></a>` sample.',
      '<!-- <a id="commented"></a> -->',
      '<a id="real"></a>',
      '',
    ].join('\n'))
    expect(anchors).toEqual(new Set(['doc', 'real']))
  })
})

describe('findViolations fragments', () => {
  it('accepts resolving same-file and cross-file fragments, non-md fragments, and externals', () => {
    const root = layout({
      'a.md': '# A\n\n## Deferred work\n\n[self](#deferred-work) [b](b.md#part-two) [code](x.ts#L10) [ext](https://x.example/#frag)\n',
      'b.md': '# B\n\n## Part two\n',
      'x.ts': 'export {}\n',
    })
    expect(violationsIn(root, 'a.md')).toEqual([])
  })

  it('rejects a same-file fragment that names no heading or <a id>', () => {
    const root = layout({ 'a.md': '# A\n\n[gone](#deferred-work)\n' })
    expect(violationsIn(root, 'a.md')).toEqual([{ url: '#deferred-work', reason: 'anchor' }])
  })

  it('rejects a case-variant fragment: element ids are case-sensitive', () => {
    const root = layout({ 'a.md': '# A\n\n## Default Loop\n\n[case](#Default-Loop)\n' })
    expect(violationsIn(root, 'a.md')).toEqual([{ url: '#Default-Loop', reason: 'anchor' }])
  })

  it('rejects a cross-file fragment missing from the target document', () => {
    const root = layout({
      'a.md': '# A\n\n[stale](b.md#old-heading)\n',
      'b.md': '# B\n\n## New heading\n',
    })
    expect(violationsIn(root, 'a.md')).toEqual([{ url: 'b.md#old-heading', reason: 'anchor' }])
  })

  it('still rejects a missing target file, reported as target not anchor', () => {
    const root = layout({ 'a.md': '# A\n\n[ghost](missing.md#anything)\n' })
    expect(violationsIn(root, 'a.md')).toEqual([{ url: 'missing.md#anything', reason: 'target' }])
  })
})
