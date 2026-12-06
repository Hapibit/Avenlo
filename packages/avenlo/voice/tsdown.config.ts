import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { clientBundle } from '../../client/tsdown.client.ts'

const WHALE_REF_URL_EXPR = /new URL\((['"])\.\/(?:client\/)?assets\/bigfish-whale-ref\.mp3\1,\s*import\.meta\.url\)\.href/g

function inlineBuiltinVoiceAssetPlugin() {
  return {
    name: 'avenlo-voice-inline-mp3',
    transform(this: { addWatchFile(id: string): void }, code: string, id: string) {
      const normalized = id.replaceAll('\\', '/')
      if (
        !normalized.endsWith('/builtin-whale-voice.ts')
        && !normalized.endsWith('/builtin-whale-voice.js')
        && !normalized.endsWith('/builtin-whale.ts')
        && !normalized.endsWith('/builtin-whale.js')
      ) {
        return null
      }
      if (!WHALE_REF_URL_EXPR.test(code)) return null
      WHALE_REF_URL_EXPR.lastIndex = 0
      const assetPath = resolve(import.meta.dirname, 'src/client/assets/bigfish-whale-ref.mp3')
      this.addWatchFile(assetPath)
      const dataUrl = `data:audio/mpeg;base64,${readFileSync(assetPath).toString('base64')}`
      return {
        code: code.replace(WHALE_REF_URL_EXPR, JSON.stringify(dataUrl)),
        map: null,
      }
    },
  }
}

const bundle = clientBundle(import.meta.dirname, ['lib/types/index.js'], { hostPhase: true })

export default ((options) => bundle(options).map((config) => {
  const existingPlugins = Array.isArray(config.plugins) ? config.plugins : config.plugins ? [config.plugins] : []
  if (config.name?.endsWith('/client') !== true) {
    return {
      ...config,
      plugins: [...existingPlugins, inlineBuiltinVoiceAssetPlugin()],
    }
  }
  return {
    ...config,
    ...(options?.env?.DSH_BUILD_FACE === undefined ? { entry: { client: 'src/client/index.tsx' } } : {}),
    plugins: [...existingPlugins, inlineBuiltinVoiceAssetPlugin()],
  }
})) satisfies typeof bundle
