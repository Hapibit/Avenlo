import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { clientBundle } from '../tsdown.client.ts'

const VOICE_PACK_URL_EXPR = /new URL\((['"])\.\/voices\/([a-z0-9-]+\.(?:mp3|wav))\1,\s*import\.meta\.url\)\.href/g

function inlineWebPetVoicePackPlugin() {
  return {
    name: 'ui-avenlo-pet-inline-audio',
    transform(this: { addWatchFile(id: string): void }, code: string, id: string) {
      const normalized = id.replaceAll('\\', '/')
      if (!normalized.endsWith('/web-pet-voice-pack.ts') && !normalized.endsWith('/web-pet-voice-pack.js')) {
        return null
      }
      if (!VOICE_PACK_URL_EXPR.test(code)) return null
      VOICE_PACK_URL_EXPR.lastIndex = 0
      const transformed = code.replace(VOICE_PACK_URL_EXPR, (_match, _quote: string, fileName: string) => {
        const assetPath = resolve(import.meta.dirname, 'src/client/voices', fileName)
        this.addWatchFile(assetPath)
        const mime = fileName.endsWith('.wav') ? 'audio/wav' : 'audio/mpeg'
        const dataUrl = `data:${mime};base64,${readFileSync(assetPath).toString('base64')}`
        return JSON.stringify(dataUrl)
      })
      return { code: transformed, map: null }
    },
  }
}

const bundle = clientBundle(import.meta.dirname, [
  'lib/types/index.js',
  'lib/types/client/player.js',
  'lib/types/client/schedule.js',
  'lib/types/client/web-pet-voice-pack.js',
])

export default ((options) => bundle(options).map((config) => {
  const existingPlugins = Array.isArray(config.plugins) ? config.plugins : config.plugins ? [config.plugins] : []
  if (config.entry === '') return config
  return {
    ...config,
    plugins: [...existingPlugins, inlineWebPetVoicePackPlugin()],
  }
})) satisfies typeof bundle
