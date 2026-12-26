import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Volatile } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/raglite.ts'
import { Config, configuredKnowledgeServices } from '../src/host.ts'
import * as raglitePlugin from '../src/raglite.ts'
import { createNodeRagliteEngine, RagliteWorkspaceStore } from '../src/raglite/store.ts'
import type { KnowledgePdfOcr } from '../src/types.ts'
import { computeWorkspaceHash } from '../src/workspace.ts'
import { buildTestPdf, executeSingleTool } from './fixtures.ts'

class OfflineLlm extends LlmAdapter {
  override stream(): AsyncIterable<StreamChunk> {
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new Error('OCR tool verification must not call a model')),
      }),
    }
  }
}

const runtimeDirectory = process.env.AVENLO_LOCAL_PDF_OCR_RUNTIME
const modelDirectory = process.env.AVENLO_LOCAL_PDF_OCR_MODELS
const scanPath = process.env.AVENLO_LOCAL_PDF_OCR_FIXTURE

describe('the Host OCR opt-in', () => {
  it('boots cleanly when localPdfOcr is unset', async () => {
    expect(Config({}).localPdfOcr.get()).toBeUndefined()
    for (const candidate of [plugin, raglitePlugin] as const) {
      const ctx = new Context()
      try {
        await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
        await ctx.plugin(candidate, {}).await()
      } finally {
        await ctx.fiber.dispose()
      }
    }
  })

  it('rejects partial or relative localPdfOcr paths at boot and on live internal/config updates', async () => {
    const absRuntime = join(tmpdir(), 'avenlo-ocr-runtime-fixture')
    const absModels = join(tmpdir(), 'avenlo-ocr-models-fixture')
    for (const invalid of [
      { runtimeDirectory: absRuntime },
      { modelDirectory: absModels },
      { runtimeDirectory: 'isolated-ocr-runtime', modelDirectory: absModels },
      { runtimeDirectory: absRuntime, modelDirectory: 'isolated-ocr-models' },
      { runtimeDirectory: '   ', modelDirectory: absModels },
      { runtimeDirectory: `${absRuntime}\n`, modelDirectory: absModels },
      { runtimeDirectory: absRuntime, modelDirectory: `${absModels}\t` },
    ] as const) {
      const bootCtx = new Context()
      try {
        await mountAgentLoopTestDependencies(bootCtx, { systemPrompt: { includeHarnessIdentity: false } })
        await expect(plugin.apply(bootCtx, { localPdfOcr: invalid }))
          .rejects.toThrow(/runtimeDirectory.*modelDirectory/u)
      } finally {
        await bootCtx.fiber.dispose()
      }
    }

    const liveCtx = new Context()
    try {
      await mountAgentLoopTestDependencies(liveCtx, { systemPrompt: { includeHarnessIdentity: false } })
      const fiber = await liveCtx.plugin(plugin, {}).await()
      for (const invalid of [
        { runtimeDirectory: absRuntime },
        { modelDirectory: absModels },
        { runtimeDirectory: 'relative-ocr-runtime', modelDirectory: absModels },
        { runtimeDirectory: absRuntime, modelDirectory: './relative-ocr-models' },
      ] as const) {
        expect(() => {
          void fiber.update({ localPdfOcr: invalid })
        }).toThrow(/runtimeDirectory.*modelDirectory/u)
      }
      expect(() => {
        void fiber.update({ localPdfOcr: { runtimeDirectory: absRuntime, modelDirectory: absModels } })
      }).not.toThrow()
      await fiber.await()
      expect(() => {
        void fiber.update({})
      }).not.toThrow()
      await fiber.await()
    } finally {
      await liveCtx.fiber.dispose()
    }
  })

  it('switches services.pdfOcr() dynamically across live localPdfOcr mutations and caches per path pair', async () => {
    const ctx = new Context()
    try {
      let currentPaths: { readonly runtimeDirectory?: string; readonly modelDirectory?: string } | undefined
      const volatileOcr: Volatile<{ readonly runtimeDirectory?: string; readonly modelDirectory?: string } | undefined> = {
        get: () => currentPaths,
      }
      const createPdfOcr = vi.fn(({ runtimeDirectory: rt, modelDirectory: md }): KnowledgePdfOcr => ({
        key: `ocr:${rt}:${md}`,
        recognizePages: async () => [],
      }))
      const services = configuredKnowledgeServices(ctx, { localPdfOcr: volatileOcr }, createPdfOcr)
      expect(services.pdfOcr()).toBeUndefined()
      expect(createPdfOcr).not.toHaveBeenCalled()

      const runtimeA = join(tmpdir(), 'avenlo-ocr-runtime-a')
      const modelsA = join(tmpdir(), 'avenlo-ocr-models-a')
      currentPaths = { runtimeDirectory: runtimeA, modelDirectory: modelsA }
      const firstProvider = services.pdfOcr()
      expect(firstProvider?.key).toBe(`ocr:${runtimeA}:${modelsA}`)
      expect(services.pdfOcr()).toBe(firstProvider)
      expect(createPdfOcr).toHaveBeenCalledTimes(1)

      const runtimeB = join(tmpdir(), 'avenlo-ocr-runtime-b')
      const modelsB = join(tmpdir(), 'avenlo-ocr-models-b')
      currentPaths = { runtimeDirectory: runtimeB, modelDirectory: modelsB }
      const secondProvider = services.pdfOcr()
      expect(secondProvider?.key).toBe(`ocr:${runtimeB}:${modelsB}`)
      expect(secondProvider).not.toBe(firstProvider)
      expect(createPdfOcr).toHaveBeenCalledTimes(2)

      currentPaths = undefined
      expect(services.pdfOcr()).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('activates AVENLO_BUNDLED_OCR_DIR automatically when localPdfOcr is unset and lets custom paths override it', async () => {
    const bundleRoot = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-ocr-bundled-host-')))
    const bundledRuntime = join(bundleRoot, 'runtime')
    const bundledModels = join(bundleRoot, 'models')
    await mkdir(bundledRuntime, { recursive: true })
    await mkdir(bundledModels, { recursive: true })
    vi.stubEnv('AVENLO_BUNDLED_OCR_DIR', bundleRoot)

    const ctx = new Context()
    try {
      let currentPaths: { readonly runtimeDirectory?: string; readonly modelDirectory?: string } | undefined
      const volatileOcr: Volatile<{ readonly runtimeDirectory?: string; readonly modelDirectory?: string } | undefined> = {
        get: () => currentPaths,
      }
      const createPdfOcr = vi.fn(({ runtimeDirectory: rt, modelDirectory: md }): KnowledgePdfOcr => ({
        key: `ocr:${rt}:${md}`,
        recognizePages: async () => [],
      }))
      const services = configuredKnowledgeServices(ctx, { localPdfOcr: volatileOcr }, createPdfOcr)

      expect(services.localPdfOcrStatus()).toEqual({ source: 'bundled', bundledAvailable: true })
      const bundledProvider = services.pdfOcr()
      expect(bundledProvider?.key).toBe(`ocr:${bundledRuntime}:${bundledModels}`)

      const customRuntime = join(tmpdir(), 'avenlo-ocr-custom-rt')
      const customModels = join(tmpdir(), 'avenlo-ocr-custom-models')
      currentPaths = { runtimeDirectory: customRuntime, modelDirectory: customModels }
      expect(services.localPdfOcrStatus()).toEqual({ source: 'custom', bundledAvailable: true })
      expect(services.pdfOcr()?.key).toBe(`ocr:${customRuntime}:${customModels}`)

      currentPaths = undefined
      expect(services.localPdfOcrStatus()).toEqual({ source: 'bundled', bundledAvailable: true })
      expect(services.pdfOcr()?.key).toBe(`ocr:${bundledRuntime}:${bundledModels}`)
      expect(createPdfOcr).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllEnvs()
      await ctx.fiber.dispose()
      await rm(bundleRoot, { recursive: true, force: true })
    }
  })

  it('recovers previously ocr_required PDFs in RagliteWorkspaceStore as soon as dynamic pdfOcr is enabled and synced', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'avenlo-raglite-ocr-recovery-')))
    const workspace = join(root, 'workspace')
    const storage = join(root, 'storage')
    await mkdir(workspace, { recursive: true })
    let activeOcr: KnowledgePdfOcr | undefined
    const engine = createNodeRagliteEngine(storage)
    const store = new RagliteWorkspaceStore(workspace, computeWorkspaceHash(workspace), storage, engine, {
      workspaceId: 'ocr-recovery',
      pdfOcr: () => activeOcr,
    })
    try {
      const blankPdf = buildTestPdf([''])
      const receipt = await store.importOriginal({
        name: 'scan.pdf',
        body: new Response(Uint8Array.from(blankPdf).buffer).body,
        signal: new AbortController().signal,
        validateWorkspace: async () => {},
        reportIncomplete: (error) => { throw error },
      })
      expect(receipt.file).toMatchObject({
        path: '.avenlo/knowledge/scan.pdf',
        status: 'ocr_required',
        blankPages: [1],
      })
      await expect(store.status()).resolves.toMatchObject({
        indexedFileCount: 0,
        ocrRequiredFiles: [expect.objectContaining({ path: '.avenlo/knowledge/scan.pdf' })],
      })
      await expect(store.search('RECOVERED SCAN CLAUSE')).resolves.toMatchObject({ hits: [], totalHits: 0 })

      const recognizePages = vi.fn<KnowledgePdfOcr['recognizePages']>(async (_bytes, pages) =>
        pages.map(page => ({ page, text: `RECOVERED SCAN CLAUSE PAGE ${page}` })))
      activeOcr = {
        key: 'avenlo-local-pdf-ocr/ppocrv5-cpu-v1',
        recognizePages,
      }
      const synced = await store.sync()
      expect(synced).toMatchObject({
        updated: ['.avenlo/knowledge/scan.pdf'],
        ocrRequired: [],
        indexedFileCount: 1,
      })
      expect(recognizePages).toHaveBeenCalledTimes(1)

      await expect(store.search('RECOVERED SCAN CLAUSE')).resolves.toMatchObject({
        hits: [expect.objectContaining({
          path: '.avenlo/knowledge/scan.pdf',
          page: 1,
          ocr: true,
        })],
      })
      await expect(store.read('.avenlo/knowledge/scan.pdf', { page: 1 })).resolves.toMatchObject({
        path: '.avenlo/knowledge/scan.pdf',
        page: 1,
        ocr: true,
        stale: false,
        content: 'RECOVERED SCAN CLAUSE PAGE 1',
      })
      await expect(store.sync()).resolves.toMatchObject({
        updated: [],
        unchangedCount: 1,
      })
      expect(recognizePages).toHaveBeenCalledTimes(1)
    } finally {
      await store.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(!runtimeDirectory || !modelDirectory || !scanPath)(
    'imports a two-page image-only PDF and follows each OCR citation through the actual Host tools',
    async () => {
      if (!runtimeDirectory || !modelDirectory || !scanPath) throw new Error('Isolated OCR fixture is incomplete')
      const root = await mkdtemp(join(tmpdir(), 'avenlo-raglite-host-'))
      const workspace = join(root, 'workspace')
      const ctx = new Context()
      vi.stubEnv('DSH_HOME', join(root, 'home'))
      try {
        await mkdir(workspace)
        const scan = await readFile(scanPath)
        const sha256 = createHash('sha256').update(scan).digest('hex')
        const path = 'scan.pdf'
        await writeFile(join(workspace, path), scan)
        await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false } })
        ctx.llm.registerAdapter(['offline'], new OfflineLlm())
        const loop = await mountAgentLoopTestHarness(ctx)
        await ctx.plugin(plugin, { localPdfOcr: { runtimeDirectory, modelDirectory } })
        const agent = await loop.create(SessionId('raglite-ocr'), { provider: 'offline', model: 'offline' }, { cwd: workspace })

        const execute = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
          const result = await executeSingleTool(ctx, {
            name,
            callId: ToolCallId(`fixture-${name}`),
            arguments: args,
            agent,
            signal: new AbortController().signal,
          })
          const value = result.value
          if (result.isError || typeof value !== 'object' || value === null || !('result' in value)
            || typeof value.result !== 'string') {
            throw new Error(`OCR tool ${name} failed: ${JSON.stringify(result)}`)
          }
          return JSON.parse(value.result)
        }

        await expect(execute('avenlo_kb_sync', {})).resolves.toMatchObject({
          added: [path], indexedFileCount: 1, ocrRequired: [],
        })
        for (const [page, text] of [[1, 'WORKSPACE FIRST PAGE'], [2, '工作区知识库第二页']] as const) {
          await expect(execute('avenlo_kb_search', { query: text })).resolves.toMatchObject({
            hits: [expect.objectContaining({ path, sha256, page, ocr: true })],
          })
          const read = await execute('avenlo_kb_read', { path, page, expected_sha256: sha256 })
          expect(read).toMatchObject({
            path, page, currentSha256: sha256, ocr: true, stale: false,
          })
          const content = typeof read === 'object' && read !== null && 'content' in read ? read.content : undefined
          expect(content).toContain(text)
        }
      } finally {
        await ctx.fiber.dispose()
        vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true })
      }
    },
    90_000,
  )
})
