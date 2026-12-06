import { defineConfig } from 'tsdown'

/** Ship independent Loader entries and a self-contained SQLite worker entry. */
export default defineConfig([
  ...['index', 'ragflow', 'raglite', 'codfish'].map(name => ({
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
    entry: { 'index-worker': 'lib/types/codfish/index-worker.js' },
    outDir: 'lib',
    format: ['esm'] as const,
    platform: 'node' as const,
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
  },
])
