import { tmpdir } from 'node:os'
import { readFileSync } from 'node:fs'
import { Arch, Platform } from 'electron-builder'
import { Packager } from 'app-builder-lib'
import { describe, expect, it, vi } from 'vitest'
import { directoryInstallerPages } from '../scripts/windows-directory-installer.mjs'

const { execute } = vi.hoisted(() => ({ execute: vi.fn(async () => undefined) }))
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: execute }) }
})

it('uses the custom welcome directory selection and goes directly to the progress page', () => {
  const source = readFileSync(new URL('../node_modules/app-builder-lib/templates/nsis/assistedInstaller.nsh', import.meta.url), 'utf8')
  const pages = directoryInstallerPages(source)
  expect(pages).not.toContain('MUI_PAGE_DIRECTORY')
  expect(pages).not.toContain('instFilesPre')
  expect(pages.indexOf('!insertmacro customWelcomePage')).toBeGreaterThanOrEqual(0)
  expect(pages.indexOf('!insertmacro customWelcomePage')).toBeLessThan(pages.indexOf('!insertmacro customPageAfterChangeDir'))
  expect(pages.indexOf('!insertmacro customPageAfterChangeDir')).toBeLessThan(pages.indexOf('!insertmacro MUI_PAGE_INSTFILES'))
  expect(pages.indexOf('!insertmacro MUI_PAGE_INSTFILES')).toBeLessThan(pages.indexOf('!insertmacro customFinishPage'))
  expect(pages).toContain('!insertmacro MUI_UNPAGE_INSTFILES')
  expect(pages).toContain('ReadRegStr $perUserInstallationFolder')
  expect(directoryInstallerPages(source.replaceAll('\n', '\r\n'))).toBe(pages)
  expect(() => directoryInstallerPages(source.replace('!insertmacro MUI_PAGE_DIRECTORY', ''))).toThrow('template changed')
})

it('offers an application subfolder when browsing to a drive root and still validates the selected path', () => {
  const pages = readFileSync(new URL('../installer/pages.nsh', import.meta.url), 'utf8')
  const browse = pages.split('Function InstallerBrowsePath')[1]?.split('FunctionEnd')[0] ?? ''
  expect(browse).toContain('StrLen $1 $0')
  expect(browse).toContain('StrCpy $0 "$0${APP_FILENAME}"')
  expect(browse).toContain('Call InstallerValidateEditedPath')
  const leave = pages.split('Function InstallerWelcomeLeave')[1]?.split('FunctionEnd')[0] ?? ''
  expect(leave).toContain('Call InstallerPreflight')
})

describe('installer preparation preserves application dependencies', () => {
  it.each(['win32', 'darwin'] as const)('rejects a missing production policy before signing on %s', async (platform) => {
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    expect(() => createElectronBuilderConfig({ DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://test.example.com',
    }, platform, 'x64')).toThrow('DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN')
  })
  it.each(['win32', 'darwin'] as const)('keeps electron-builder responsible for node_modules on %s', async (platform) => {
    execute.mockClear()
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
    expect(config.productName).toBe('Avenlo')
    expect(config.protocols).toEqual([{ name: 'Avenlo', schemes: ['dsh'] }])
    expect(config.mac.extendInfo).toEqual({
      CFBundleLocalizations: ['en', 'zh_CN'],
      NSMicrophoneUsageDescription: 'Avenlo uses your microphone to transcribe speech into message drafts.',
    })
    expect(config.nsis.allowToChangeInstallationDirectory).toBe(true)
    const overridden = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_PRODUCT_NAME: 'Custom Avenlo Build',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'win32', 'x64')
    expect(overridden.productName).toBe('Custom Avenlo Build')
    expect(overridden.win.target).toEqual(['nsis'])

    const msiConfig = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
      DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_WIN_TARGET: 'msi',
    }, 'win32', 'x64')
    expect(msiConfig.win.target).toEqual(['msi'])
    expect(msiConfig.msi.oneClick).toBe(false)
    expect(msiConfig.msi.perMachine).toBe(false)
    expect(msiConfig.msi.warningsAsErrors).toBe(false)
    expect(msiConfig.msi.additionalLightArgs).toEqual(['-sval'])
    expect(await msiConfig.beforeBuild()).toBe(true)

    expect(() => createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_TARGET_PLATFORM: 'win32',
      DSH_DESKTOP_TARGET_ARCH: 'x64',
      DSH_DESKTOP_UNSIGNED: '1',
      DSH_DESKTOP_WIN_TARGET: 'dmg',
    }, 'win32', 'x64')).toThrow(/DSH_DESKTOP_WIN_TARGET/u)
  })

  it('ships third-party notices covering dsh-pet MIT code and CC BY-NC-SA 4.0 character assets', () => {
    const notices = readFileSync(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), 'utf8')
    expect(notices).toContain('PC2005-cloud/dsh-pet')
    expect(notices).toContain('0.4.7')
    expect(notices).toContain('MIT')
    expect(notices).toContain('CC BY-NC-SA 4.0')
    expect(notices).toContain('上善无形')
    expect(notices).toContain('溟月')
    expect(notices).toContain('ZipZipPipe')
    expect(notices).not.toContain('click-duck.wav')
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
})
