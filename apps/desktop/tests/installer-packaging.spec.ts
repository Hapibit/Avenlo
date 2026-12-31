import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { readInstallerLocales } from '../scripts/installer-locales.mjs'
import { tmpdir } from 'node:os'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Arch, Platform } from 'electron-builder'
import { AppInfo, Packager } from 'app-builder-lib'
import { expandMacro } from 'app-builder-lib/out/util/macroExpander.js'
import { describe, expect, it, vi } from 'vitest'

const { execute, write } = vi.hoisted(() => ({ execute: vi.fn(async () => undefined), write: vi.fn(async () => undefined) }))
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) }
})

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(), writeFile: write,
}))

describe('installer preparation preserves application dependencies', () => {
  it('stages a local Linux AppImage with a named executable and no publish provider', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.deepseek.harness', DSH_DESKTOP_UNSIGNED: '1' }, 'linux', 'x64')
    expect(config).toMatchObject({ toolsets: { appimage: '1.0.3' }, linux: { syncDesktopName: true, target: ['AppImage'], executableName: 'deepseek-harness', executableArgs: [] }, publish: null })
    expect(config.files).toContainEqual(expect.objectContaining({ to: 'dsh' }))
    expect(config.files).toContainEqual(expect.objectContaining({ to: 'dsh/node_modules' }))
    expect(config.extraResources).not.toContainEqual(expect.objectContaining({ to: 'dsh' }))
    expect(config.directories.output).toContain('linux-x64')
    expect(config.extraMetadata).not.toHaveProperty('dshMandatoryUpdatePolicy')
  })

  it.skipIf(process.platform === 'win32').each([0, 1])('passes Linux sandbox fallback flags only for a failed namespace probe (%i)', async (status) => {
    const { generateAppRunScript } = await import('app-builder-lib/out/targets/appimage/appImageUtil.js')
    const appDir = mkdtempSync(join(tmpdir(), 'dsh-apprun-'))
    try {
      const launcher = generateAppRunScript({ ExecutableName: 'deepseek-harness', DesktopFileName: 'deepseek-harness.desktop', ProductFilename: 'Avenlo', ProductName: 'Avenlo', ResourceName: 'deepseek-harness' })
      writeFileSync(join(appDir, 'AppRun'), launcher)
      writeFileSync(join(appDir, 'unshare'), `#!/bin/sh\nexit ${status}\n`, { mode: 0o755 })
      writeFileSync(join(appDir, 'deepseek-harness'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
      const output = execFileSync('bash', [join(appDir, 'AppRun'), 'dsh://open'], {
        env: { ...process.env, APPDIR: appDir, APPIMAGE_EXIT_AFTER_INSTALL: '' }, encoding: 'utf8',
      })
      expect(output.trim().split('\n')).toEqual(status === 0 ? ['dsh://open'] : ['--no-sandbox', 'dsh://open'])
    } finally {
      rmSync(appDir, { recursive: true, force: true })
    }
  })

  it.each(['stable', 'develop', 'nightly'])('embeds the production %s feed in the Linux AppImage', async (channel) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.deepseek.dsh',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production', DSH_DESKTOP_UPDATE_CHANNEL: channel,
      DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com' }, 'linux', 'x64')
    expect(config).toMatchObject({ toolsets: { appimage: '1.0.3' }, appId: 'com.deepseek.dsh', extraMetadata: { dshDesktopUpdateChannel: channel },
      publish: [{ provider: 'generic', url: 'https://github.com/Hapibit/Avenlo/releases/latest/download', channel }] })
  })

  it('trims Electron locales and allows explicit HTTPS GitHub Releases feed overrides on unsigned CI builds', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const feedUrl = 'https://github.com/Hapibit/Avenlo/releases/latest/download'
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.avenlo.desktop',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_UPDATE_URL: feedUrl,
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
    }, 'win32', 'x64')
    expect(config.electronLanguages).toEqual(['en-US', 'zh-CN', 'zh-TW', 'ja', 'es', 'fr', 'de', 'ru', 'pt-BR'])
    expect(config.publish).toEqual([{ provider: 'generic', url: feedUrl, channel: 'stable' }])
    expect(config.nsis.differentialPackage).toBe(true)
    expect(() => createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.avenlo.desktop',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_UPDATE_URL: 'http://insecure.example.com/updates',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
    }, 'win32', 'x64')).toThrow(/https:/u)
  })

  it.each(['win32', 'darwin'] as const)('rejects a missing production policy before signing on %s', async (platform) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    expect(() => createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://test.example.com',
    }, platform, 'x64')).toThrow('DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN')
  })
  it.each(['win32', 'darwin'] as const)('preserves installer metadata and dependency ownership on %s', async (platform) => {
    execute.mockClear()
    write.mockClear()
    const env = {
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: platform,
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: platform === 'win32' ? '1' : '0',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
      DOWNLOAD_TEST_ORIGIN: 'https://desktop-updates.example.com', DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
    }
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    try {
      const { createElectronBuilderConfig } = await import('../electron-builder.config.mjs')
      const config = createElectronBuilderConfig(env, platform, 'x64')
      expect(config).not.toHaveProperty('toolsets')
      const metadataPackager = new Packager({ projectDir: tmpdir() })
      const metadata: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
      Object.defineProperties(metadataPackager, {
        config: { value: config },
        metadata: { value: metadata },
      })
      const appInfo = new AppInfo(metadataPackager, undefined)
      expect(appInfo.companyName).toBe('Hangzhou DeepSeek Artificial Intelligence Co., Ltd.')
      expect(appInfo.copyright).toBe(`Copyright © ${new Date().getFullYear()} Avenlo`)
      if (platform === 'win32') {
        expect(expandMacro(config.nsis.uninstallDisplayName, null, appInfo, {}, false)).toBe('Avenlo')
        expect(config.nsis.installerLanguages).toEqual(readInstallerLocales().map(locale => locale.id))
      }
      const aboutIcon = config.extraResources.find(resource => resource.to === 'icon.png')
      expect(aboutIcon).toBeDefined()
      expect(readFileSync(aboutIcon!.from)).toEqual(readFileSync(new URL('../resources/icon-windows.png', import.meta.url)))
      // Only the Windows package carries the tray bitmaps; macOS keeps the Dock.
      const trayIcon = config.extraResources.find(resource => resource.to === 'tray.ico')
      if (platform === 'win32') {
        expect(readFileSync(trayIcon!.from)).toEqual(readFileSync(new URL('../resources/tray-windows.ico', import.meta.url)))
      } else {
        expect(trayIcon).toBeUndefined()
      }
      const packager = new Packager({ projectDir: tmpdir() })
      // A foreign source-build target avoids rebuilding modules; the real dependency ownership decision still runs.
      Object.defineProperties(packager, {
        config: { value: { beforeBuild: config.beforeBuild, buildDependenciesFromSource: true } },
        framework: { value: { isNpmRebuildRequired: true, version: '42.0.0' } },
        appInfo: { value: { type: 'module' } },
      })
      vi.spyOn(packager, 'getWorkspaceRoot').mockResolvedValue(tmpdir())
      await packager.installAppDependencies(process.platform === 'win32' ? Platform.LINUX : Platform.WINDOWS, Arch.x64)
      expect(packager.areNodeModulesHandledExternally).toBe(false)
      expect(execute).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
      expect(write).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
      if (platform === 'win32') {
        expect(write).toHaveBeenCalledWith(expect.stringMatching(/installer-ui[\\/]strings\.nsh$/u),
          expect.stringContaining('LangString INSTALLER_INSTALL ${LANG_JAPANESE}'), 'utf8')
      }
    } finally {
      vi.unstubAllEnvs()
      vi.restoreAllMocks()
    }
  })

  it('names unsigned Windows artifacts so they cannot pass for release builds', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'win32', 'x64')
    expect(config.artifactName).toBe('Avenlo-${version}-${os}-${arch}-unsigned.${ext}')
  })

  it('uses the custom folder picker and the current build’s installer assets for NSIS', async () => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const buildRoot = resolve('custom avenlo build')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.avenlo.desktop',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_BUILD_ROOT: buildRoot,
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
    }, 'win32', 'x64')
    const ui = join(buildRoot, 'targets', 'win-x64', 'installer-ui')
    expect(config.win.target).toEqual(['nsis'])
    expect(config.nsis).toMatchObject({
      oneClick: false, allowToChangeInstallationDirectory: false, include: join(ui, 'avenlo-installer.nsh'),
    })
    await config.beforeBuild()
    expect(write).toHaveBeenCalledWith(config.nsis.include, expect.stringContaining(`!define INSTALLER_BUILD_DIR "${ui}"`), 'utf8')
    const page = readFileSync(new URL('../installer/pages.nsh', import.meta.url), 'utf8')
    expect(page).toContain('${NSD_OnClick} $InstallerChoose InstallerExpandPath')
    expect(page).toContain('${NSD_OnClick} $InstallerBrowse InstallerBrowsePath')
  })

  it('supports DSH_DESKTOP_WIN_TARGET=msi, DSH_DESKTOP_BUILD_ROOT, Avenlo branding, and OCR/pet packaging', async () => {
    execute.mockClear()
    write.mockClear()
    const require = createRequire(import.meta.url)
    const { validateConfiguration } = require('app-builder-lib/out/util/config/config.js') as {
      validateConfiguration: (config: object, logger: { isEnabled: false }) => Promise<void>
    }
    const buildRoot = resolve('custom-avenlo-build-root')
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.avenlo.desktop',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_WIN_TARGET: 'msi',
      DSH_DESKTOP_BUILD_ROOT: buildRoot,
    }, 'win32', 'x64')
    expect(config.protocols).toEqual([{ name: 'Avenlo', schemes: ['dsh'] }])
    expect(config.artifactName).toBe('Avenlo-${version}-${os}-${arch}-unsigned.${ext}')
    expect(config.directories.output).toBe(join(buildRoot, 'targets', 'win-x64', 'unsigned-artifacts'))
    expect(config).toMatchObject({
      productName: 'Avenlo',
      electronDist: join(buildRoot, 'targets', 'win-x64', 'electron'),
      win: { target: ['msi'] },
      msi: {
        oneClick: false,
        perMachine: false,
        createDesktopShortcut: true,
        createStartMenuShortcut: true,
        shortcutName: 'Avenlo',
        runAfterFinish: true,
        warningsAsErrors: false,
        additionalLightArgs: ['-sval'],
      },
    })
    expect(config.mac.extendInfo.NSMicrophoneUsageDescription).toContain('Avenlo')
    expect(config.files).toEqual(expect.arrayContaining([
      'lib/operation-report-worker.js',
      'lib/pet/**/*',
      'lib/preload-pet.cjs',
      'lib/preload-skydive.cjs',
      'lib/preload-spotlight.cjs',
      'THIRD_PARTY_NOTICES.md',
    ]))
    expect(config.asarUnpack).toEqual(expect.arrayContaining([
      '**/node_modules/@deepseek-ai/dsh-avenlo-knowledge/lib/index-worker.js',
      '**/node_modules/@deepseek-ai/dsh-avenlo-knowledge/assets/local-pdf-ocr.mjs',
      '**/node_modules/@deepseek-ai/dsh-avenlo-memory/assets/local-onnx-embed-worker.mjs',
      '**/node_modules/@deepseek-ai/dsh-avenlo-observation/lib/types/**/*',
      '**/node_modules/silk-wasm/lib/**/*.wasm',
      '**/node_modules/@trycua/cua-driver/**/*',
      '**/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/**/*',
    ]))
    await expect(validateConfiguration(config, { isEnabled: false })).resolves.toBeUndefined()
    await expect(config.beforeBuild()).resolves.toBe(true)
    expect(execute).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()

    const customBrand = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.avenlo.desktop',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_WIN_TARGET: 'msi',
      DSH_DESKTOP_PRODUCT_NAME: 'Avenlo Preview',
    }, 'win32', 'x64')
    expect(customBrand).toMatchObject({
      productName: 'Avenlo Preview',
      msi: { shortcutName: 'Avenlo Preview' },
    })

    expect(() => createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.avenlo.desktop',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_WIN_TARGET: 'zip',
    }, 'win32', 'x64')).toThrow(/DSH_DESKTOP_WIN_TARGET must be nsis or msi/u)
  })

  it('packages every preload entry point the shell loads', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const sourceDirectory = new URL('../src/', import.meta.url)
    const referenced = new Set<string>()
    for (const entry of readdirSync(sourceDirectory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      for (const match of readFileSync(new URL(entry.name, sourceDirectory), 'utf8').matchAll(/preload-[a-z-]+\.cjs/gu)) referenced.add(match[0])
    }
    expect(referenced.size).toBeGreaterThan(0)
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://harness-test.deepseek.com',
      DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
      DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
      APPLE_KEYCHAIN_PROFILE: 'installer-test',
    }, 'darwin', 'arm64')
    const packaged = new Set(config.files.filter((entry): entry is string => typeof entry === 'string'))
    for (const name of referenced) expect(packaged.has(`lib/${name}`)).toBe(true)
  })

  it.each(['win32', 'darwin', 'linux'] as const)('unpacks all standalone ELECTRON_RUN_AS_NODE workers on %s', async (platform) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.avenlo.desktop',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
    }, platform, 'x64')
    expect(config.asarUnpack).toEqual(expect.arrayContaining([
      '**/node_modules/@deepseek-ai/dsh-avenlo-knowledge/lib/index-worker.js',
      '**/node_modules/@deepseek-ai/dsh-avenlo-knowledge/assets/local-pdf-ocr.mjs',
      '**/node_modules/@deepseek-ai/dsh-avenlo-memory/assets/local-onnx-embed-worker.mjs',
      '**/node_modules/@deepseek-ai/dsh-avenlo-observation/lib/types/**/*',
      '**/node_modules/silk-wasm/lib/**/*.wasm',
    ]))
  })
})
