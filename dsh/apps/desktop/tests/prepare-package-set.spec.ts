import { globSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as yaml from 'js-yaml'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertDesktopHostPackageFiles,
  assertDesktopProfileBundleFiles,
  selectDesktopPackageClosure,
  type PackedDesktopPackage,
} from '../scripts/prepare-package-set.ts'

function packed(name: string, manifest: Record<string, unknown> = {}): PackedDesktopPackage {
  return { tarball: `${name}.tgz`, manifest: { name, version: '1.0.0', ...manifest } }
}

describe('desktop package-set selection', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('does not select a packaging target when imported as a library', async () => {
    vi.stubEnv('DSH_DESKTOP_TARGET_PLATFORM', 'linux')
    vi.stubEnv('DSH_DESKTOP_TARGET_ARCH', 'x64')
    vi.resetModules()
    await expect(import('../scripts/prepare-package-set.ts')).resolves.toHaveProperty('prepareDesktopPackageSet')
  })

  it('includes only the available internal production closure', () => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', {
        dependencies: { '@deepseek-ai/dsh-base': '^1.0.0', external: '^2.0.0' },
        optionalDependencies: { '@deepseek-ai/platform-package': '1.0.0', '@deepseek-ai/missing-platform': '1.0.0' },
      })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host', {
        dependencies: { '@deepseek-ai/dsh': '^1.0.0' },
      })],
      ['@deepseek-ai/dsh-base', packed('@deepseek-ai/dsh-base', {
        peerDependencies: { '@deepseek-ai/cordis': '^1.0.0' },
      })],
      ['@deepseek-ai/cordis', packed('@deepseek-ai/cordis')],
      ['@deepseek-ai/platform-package', packed('@deepseek-ai/platform-package')],
      ['@deepseek-ai/unused', packed('@deepseek-ai/unused')],
    ])
    expect(selectDesktopPackageClosure(available).map(entry => entry.manifest.name)).toEqual([
      '@deepseek-ai/cordis',
      '@deepseek-ai/dsh',
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-desktop-host',
      '@deepseek-ai/platform-package',
    ])
  }, 20_000)

  it.each([
    '@deepseek-ai/dsh-base', '@deepseek-ai/cordis', '@deepseek-ai/node-addon-system',
  ])('rejects required prepared package %s absent from the packed release inputs', (dependency) => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', {
        dependencies: { [dependency]: '^1.0.0' },
      })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host', {
        dependencies: { '@deepseek-ai/dsh': '^1.0.0' },
      })],
    ])
    expect(() => selectDesktopPackageClosure(available)).toThrow(/unpacked package/u)
    expect(() => selectDesktopPackageClosure(new Map([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh')],
    ]))).toThrow(/omit @deepseek-ai\/dsh-desktop-host/u)
  })

  it('leaves independently published Office packages to npm resolution', () => {
    const available = new Map<string, PackedDesktopPackage>([
      ['@deepseek-ai/dsh', packed('@deepseek-ai/dsh', {
        dependencies: {
          '@deepseek-ai/libreoffice-kit': '0.0.1',
          '@deepseek-ai/libreoffice-kit-wasm': '0.0.1',
        },
      })],
      ['@deepseek-ai/dsh-desktop-host', packed('@deepseek-ai/dsh-desktop-host')],
    ])
    expect(selectDesktopPackageClosure(available).map(entry => entry.manifest.name)).toEqual([
      '@deepseek-ai/dsh', '@deepseek-ai/dsh-desktop-host',
    ])
  })

  it('requires both Desktop Host and public CLI entries', () => {
    const files = [
      'package/lib/index.js',
      'package/lib/cli.js',
    ]
    expect(() => {
      assertDesktopHostPackageFiles(files)
    }).not.toThrow()
    expect(() => {
      assertDesktopHostPackageFiles(files.slice(1))
    }).toThrow(/lib\/index\.js/u)
    expect(() => { assertDesktopHostPackageFiles(files.slice(0, 1)) }).toThrow(/lib\/cli\.js/u)
  })

  it('rejects an older tarball at the same version when it predates a default bundle', () => {
    const name = '@deepseek-ai/dsh-avenlo-knowledge'
    const older = packed(name, { version: '0.2.1-rc.5', exports: { '.': './lib/index.js' } })
    expect(() => { assertDesktopProfileBundleFiles(older, ['package/lib/index.js']) }).toThrow(/dsh\.bundle\.patch/u)

    const current = packed(name, { version: '0.2.1-rc.5', dsh: { bundle: { patch: './cordis.patch.yml' } } })
    expect(() => { assertDesktopProfileBundleFiles(current, ['package/lib/ragflow.js']) }).toThrow(/cordis\.patch\.yml/u)
    expect(() => { assertDesktopProfileBundleFiles(current, ['package/cordis.patch.yml', 'package/lib/ragflow.js']) }).not.toThrow()
  })

  it('includes every plugin referenced by real web-app cordis.patch.yml in the real workspace desktop closure', () => {
    const repoRoot = resolve(import.meta.dirname, '..', '..', '..')
    const workspace = yaml.load(readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8')) as { packages: string[] }
    const available = new Map<string, PackedDesktopPackage>()
    for (const rel of globSync(workspace.packages.map(pattern => `${pattern}/package.json`), { cwd: repoRoot })) {
      const manifest = JSON.parse(readFileSync(join(repoRoot, rel), 'utf8')) as Record<string, unknown>
      const pkgName = manifest.name
      if (typeof pkgName === 'string' && pkgName.length > 0) {
        available.set(pkgName, { tarball: `${pkgName}.tgz`, manifest })
      }
    }
    const closure = new Set(selectDesktopPackageClosure(available).map(entry => String(entry.manifest.name)))
    const patchText = readFileSync(join(repoRoot, 'packages/bundle/web-app/cordis.patch.yml'), 'utf8')
    const patchPackages = new Set(
      [...patchText.matchAll(/name:\s*['"]?(@deepseek-ai\/[^/\s'"]+)/gu)].map(match => match[1]!),
    )
    expect(patchPackages.has('@deepseek-ai/dsh-client-ui-avenlo-support')).toBe(true)
    const missing = [...patchPackages].filter(pkg => !closure.has(pkg)).sort()
    expect(missing).toEqual([])
  }, 20_000)
})
