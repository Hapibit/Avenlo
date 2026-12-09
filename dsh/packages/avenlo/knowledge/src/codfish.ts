import type { Context } from '@deepseek-ai/cordis'
import { codfishBackend } from './codfish/backend.ts'
import { mountWorkspaceKnowledge } from './host.ts'
import type { Config } from './host.ts'
import { createLocalPdfOcr, disposeLocalPdfOcrHost } from './local-pdf-ocr.ts'

export { Config } from './host.ts'
export { MAX_WORKSPACE_STORES } from './store-lru.ts'

export const name = 'avenlo-codfish-knowledge'

/**
 * Mount the CodfishYao knowledge backend for registered Avenlo workspaces.
 * @param ctx - Host plugin context.
 * @param config - Indexing limits and embedding settings.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  ctx.effect(() => () => disposeLocalPdfOcrHost())
  await mountWorkspaceKnowledge(ctx, config, codfishBackend, createLocalPdfOcr)
}
