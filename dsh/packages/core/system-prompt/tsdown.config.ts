import { defineConfig } from 'tsdown'

const entry = (path: string) => ({
  entry: [path],
  outDir: 'lib',
  format: ['esm'] as const,
  platform: 'node' as const,
  target: 'es2024' as const,
  fixedExtension: false,
  dts: false,
  clean: false,
})

/** 每个 Loader 入口独立打包，发布时不依赖未列入 files 的私有 chunk。 */
export default defineConfig([
  entry('lib/types/index.js'),
  entry('lib/types/teaching-policy.js'),
])
