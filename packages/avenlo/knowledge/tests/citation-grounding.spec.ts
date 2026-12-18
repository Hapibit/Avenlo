import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as plugin from '../src/raglite.ts'
import { locateCitationQuoteSpan } from '../src/raglite/citation-grounding.ts'
import { closeRagliteDatabases } from '../src/raglite/sqlite-index.ts'

it('locates verbatim, whitespace-normalized, and shifted-line quotes with exact highlight offsets', () => {
  const sample = [
    'Line 1: Introduction to retrieval pipelines.',
    'Line 2: Context before citation.',
    'Line 3: Quote-and-retrieve aligns   coarse passages',
    '        back to exact source spans.',
    'Line 5: Trailing notes after citation.',
  ].join('\n')

  const exact = locateCitationQuoteSpan(sample, 'Context before citation.')
  expect(exact.found).toBe(true)
  expect(exact.matchKind).toBe('exact')
  expect(exact.startLine).toBe(2)
  expect(exact.endLine).toBe(2)
  expect(exact.excerpt.slice(exact.highlightStart, exact.highlightEnd)).toBe('Context before citation.')

  const normalized = locateCitationQuoteSpan(sample, '…Quote-and-retrieve aligns coarse passages back to exact source spans.…')
  expect(normalized.found).toBe(true)
  expect(normalized.matchKind).toBe('whitespace-normalized')
  expect(normalized.startLine).toBe(3)
  expect(normalized.endLine).toBe(4)
  const highlighted = normalized.excerpt.slice(normalized.highlightStart, normalized.highlightEnd)
  expect(highlighted).toContain('Quote-and-retrieve')
  expect(highlighted).toContain('exact source spans.')

  const shifted = `${'\n'.repeat(3)}# New Header\n${sample}`
  const shiftedSpan = locateCitationQuoteSpan(shifted, 'Quote-and-retrieve aligns coarse passages back to exact source spans.')
  expect(shiftedSpan.found).toBe(true)
  expect(shiftedSpan.startLine).toBe(7)
  expect(shiftedSpan.endLine).toBe(8)
})

it('verifies live SHA-256 staleness, detects disk modifications, refreshes after resync, and blocks guests', async () => {
  const base = await mkdtemp(join(tmpdir(), 'avenlo-citation-grounding-'))
  const home = join(base, 'home')
  const folder = join(base, 'source-folder')
  await Promise.all([mkdir(home, { recursive: true }), mkdir(folder, { recursive: true })])
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('DSH_HOME', join(home, '.dsh'))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    closeRagliteDatabases()
    await rm(base, { recursive: true, force: true })
  })

  const docPath = join(folder, 'spec.md')
  const v1Text = [
    '# Retrieval Grounding',
    '',
    'Paragraph one introduces the grounding contract.',
    'Target quote: deterministic sub-span highlighting improves citation auditability.',
    'Paragraph three summarizes evaluation.',
  ].join('\n')
  await writeFile(docPath, v1Text, 'utf8')
  const v1Sha = createHash('sha256').update(v1Text, 'utf8').digest('hex')

  const ctx = new Context()
  await ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  }).await()
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
  await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(plugin, { embeddingMode: 'lexical' }).await()
  onTestFinished(async () => { await ctx.fiber.dispose() })

  const ownerRemote = ctx.extend({ invocation: { peer: { principal: { kind: 'owner' } } } as Context['invocation'] }).avenloKnowledgeUi
  const guestRemote = ctx.extend({
    invocation: { peer: { principal: { kind: 'test-knowledge-guest' } } } as Context['invocation'],
  }).avenloKnowledgeUi

  const lib = await ownerRemote.createLibrary('Grounding Lib', AbortSignal.timeout(10_000))
  await ownerRemote.linkLibraryFolder(lib.id, folder, AbortSignal.timeout(15_000))

  const searchRes = await ownerRemote.searchLibrary(
    lib.id,
    'deterministic sub-span highlighting',
    undefined,
    undefined,
    AbortSignal.timeout(10_000),
  )
  expect(searchRes.hits).toHaveLength(1)
  const hit = searchRes.hits[0]
  if (hit === undefined) throw new Error('expected search hit')

  await expect(
    guestRemote.readCitationPreview({ libraryId: lib.id, path: hit.path, quote: hit.snippet }, AbortSignal.timeout(10_000)),
  ).rejects.toThrow(/仅拥有者/u)

  const preview = await ownerRemote.readCitationPreview(
    {
      libraryId: lib.id,
      path: hit.path,
      quote: 'deterministic sub-span highlighting improves citation auditability.',
      expectedSha256: v1Sha,
    },
    AbortSignal.timeout(10_000),
  )
  expect(preview.found).toBe(true)
  expect(preview.stale).toBe(false)
  expect(preview.currentSha256).toBe(v1Sha)
  expect(preview.startLine).toBe(4)
  expect(preview.excerpt.slice(preview.highlightStart, preview.highlightEnd)).toBe(
    'deterministic sub-span highlighting improves citation auditability.',
  )

  const v2Text = [
    '# Retrieval Grounding',
    '',
    'Inserted prologue line one.',
    'Inserted prologue line two.',
    'Paragraph one introduces the grounding contract.',
    'Target quote: deterministic sub-span highlighting improves citation auditability.',
    'Paragraph three summarizes evaluation.',
  ].join('\n')
  await writeFile(docPath, v2Text, 'utf8')
  const v2Sha = createHash('sha256').update(v2Text, 'utf8').digest('hex')

  const stalePreview = await ownerRemote.readCitationPreview(
    {
      libraryId: lib.id,
      path: hit.path,
      quote: 'deterministic sub-span highlighting improves citation auditability.',
      expectedSha256: v1Sha,
    },
    AbortSignal.timeout(10_000),
  )
  expect(stalePreview.found).toBe(true)
  expect(stalePreview.stale).toBe(true)
  expect(stalePreview.currentSha256).toBe(v2Sha)
  expect(stalePreview.startLine).toBe(6)
  expect(stalePreview.excerpt.slice(stalePreview.highlightStart, stalePreview.highlightEnd)).toBe(
    'deterministic sub-span highlighting improves citation auditability.',
  )

  await ownerRemote.syncLibrary(lib.id, undefined, AbortSignal.timeout(15_000))
  const resyncedPreview = await ownerRemote.readCitationPreview(
    {
      libraryId: lib.id,
      path: hit.path,
      quote: 'deterministic sub-span highlighting improves citation auditability.',
      expectedSha256: v2Sha,
    },
    AbortSignal.timeout(10_000),
  )
  expect(resyncedPreview.found).toBe(true)
  expect(resyncedPreview.stale).toBe(false)
  expect(resyncedPreview.currentSha256).toBe(v2Sha)
})
