import { resolve } from 'node:path'
import type { TsdownPlugin, UserConfig } from 'tsdown'
import { clientBundle } from '../tsdown.client.ts'

const kitOrigin = resolve(import.meta.dirname, 'package.json')

const dedupeKatexPlugin: TsdownPlugin = {
  name: 'ui-avenlo-kit-dedupe-katex',
  resolveId: {
    order: 'pre',
    async handler(source) {
      if (source !== 'katex' && !source.startsWith('katex/')) return null
      return await this.resolve(source, kitOrigin, { skipSelf: true })
    },
  },
}

const bundle = clientBundle(import.meta.dirname, ['lib/types/index.js'])

export default (options: Pick<UserConfig, 'env'>): UserConfig[] => bundle(options).map((config) => {
  if (config.name?.endsWith('/client') !== true) return config
  if (Array.isArray(config.plugins)) {
    return { ...config, plugins: [dedupeKatexPlugin, ...config.plugins] }
  }
  if (config.plugins !== undefined) {
    return { ...config, plugins: [dedupeKatexPlugin, config.plugins] }
  }
  return { ...config, plugins: [dedupeKatexPlugin] }
})
