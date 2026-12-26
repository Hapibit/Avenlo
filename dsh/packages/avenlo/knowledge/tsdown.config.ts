import { defineConfig } from 'tsdown'

/** Ship independent Loader entries and a self-contained SQLite worker entry. */
export default defineConfig(({ env }) => env?.DSH_BUILD_FACE === 'client' ? [] : [
  ...['index', 'ragflow', 'raglite'].map(name => ({
    entry: [`lib/types/${name}.js`],
    outDir: 'lib',
    format: ['esm'] as const,
    platform: 'node' as const,
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
  })),
  {
    entry: { 'index-worker': 'lib/types/shared/index-worker.js' },
    outDir: 'lib',
    format: ['esm'] as const,
    platform: 'node' as const,
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
  },
])
