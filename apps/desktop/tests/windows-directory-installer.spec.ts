/** The pinned builder template keeps its registration flow around staged directory replacement. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { directoryInstallerExits, directoryInstallSection, directoryUninstaller } from '../scripts/windows-directory-installer.mjs'

const require = createRequire(import.meta.url)
const section = readFileSync(join(dirname(require.resolve('app-builder-lib/package.json')),
  'templates/nsis/installSection.nsh'), 'utf8')
const installer = readFileSync(new URL('../scripts/installer.nsh', import.meta.url), 'utf8')
const pathRules = readFileSync(new URL('../installer/path.nsh', import.meta.url), 'utf8')

it('keeps data cleanup out of the upstream template while retaining application removal and registration cleanup', () => {
  const source = readFileSync(join(dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis/uninstaller.nsh'), 'utf8')
  const adapted = directoryUninstaller(source)
  expect(adapted).not.toContain('--delete-app-data')
  expect(adapted).not.toContain('RMDir /r "$APPDATA')
  expect(adapted).toContain('!insertmacro customUnInstall')
  expect(adapted).toContain('DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"')
  expect(adapted).toContain('DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY_2}"')
  expect(directoryUninstaller(source.replaceAll('\n', '\r\n'))).toBe(adapted)
  expect(adapted).toContain('RMDir /r "\\\\?\\$INSTDIR"')
  const remove = adapted.indexOf('RMDir /r "\\\\?\\$INSTDIR"')
  const cleanup = adapted.indexOf('!insertmacro customUnInstall')
  const registry = adapted.indexOf('DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"')
  expect(cleanup).toBeGreaterThan(remove)
  expect(cleanup).toBeLessThan(registry)
  const removalGate = adapted.slice(remove, cleanup)
  expect(removalGate).toContain('${If} ${Errors}')
  expect(removalGate).toContain('GetFileAttributesW')
  expect(removalGate).toContain('SetErrorLevel 2')
  expect(removalGate).toContain('Abort')
  expect(() => directoryUninstaller(source.replace('  Var /GLOBAL isDeleteAppData\n', ''))).toThrow('template changed')
  expect(() => directoryUninstaller(source.replace('  DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"', ''))).toThrow('template changed')
})

it('normalizes the silent target before checking for the running application', () => {
  const init = installer.match(/^!macro customInit\n([\s\S]*?)^!macroend/mu)?.[1]
  expect(init).toBeDefined()
  const preflight = init?.indexOf('Call InstallerPreflight') ?? -1
  const running = init?.indexOf('Call InstallerCheckAppRunning') ?? -1
  expect(preflight).toBeGreaterThan(-1)
  expect(running).toBeGreaterThan(preflight)
  expect(init?.slice(preflight, running)).toContain('Quit')
})

it('uses the same trailing-separator normalization for path validation and registered ownership checks', () => {
  expect(pathRules).toContain('!insertmacro InstallerTrimTrailingSeparators $InstallerPath')
  expect(pathRules).toContain('!insertmacro InstallerTrimTrailingSeparators $0')
  const adapted = directoryInstallSection(section)
  expect(adapted).toContain('!insertmacro InstallerTrimTrailingSeparators $R4')
  expect(adapted.indexOf('!insertmacro InstallerTrimTrailingSeparators $R4')).toBeLessThan(adapted.indexOf('${If} $R4 == $INSTDIR'))
})

it.each(['allowOnlyOneInstallerInstance.nsh', 'installUtil.nsh'])('cleans staged files before %s exits', (helper) => {
  const source = readFileSync(join(dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis/include', helper), 'utf8')
  const exits = source.match(/^\s*Quit\s*$/gm) ?? []
  expect(exits.length).toBeGreaterThan(0)
  const adapted = directoryInstallerExits(source)
  expect(adapted.match(/Call dshCleanupDirectories/g)).toHaveLength(exits.length)
  expect(adapted).toContain('!ifndef BUILD_UNINSTALLER')
})

it('stages before stopping the application and promotes before registering the installation', () => {
  const result = directoryInstallSection(section)
  expect(result.indexOf('!insertmacro dshStageApplication')).toBeLessThan(result.indexOf('!insertmacro CHECK_APP_RUNNING'))
  expect(result.indexOf('Call dshPromoteDirectories')).toBeLessThan(result.indexOf('!insertmacro registryAddInstallInfo'))
  expect(result).toContain('!insertmacro addStartMenuLink $keepShortcuts')
  expect(result).toContain('!insertmacro addDesktopLink $keepShortcuts')
  expect(result).toContain('!insertmacro handleUninstallResult HKEY_CURRENT_USER')
  expect(result).not.toContain('!insertmacro installApplicationFiles')
  expect(result).not.toContain('File /oname=uninstallerIcon.ico')
})

it.each(['!include installer.nsh', '!insertmacro setLinkVars', '!insertmacro installApplicationFiles'])(
  'rejects a missing or duplicate upstream insertion point: %s', (point) => {
    expect(() => directoryInstallSection(section.replace(point, ''))).toThrow('Desktop NSIS template changed')
    expect(() => directoryInstallSection(`${section}\n${point}`)).toThrow('Desktop NSIS template changed')
  },
)
