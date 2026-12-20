/** Adapt the pinned NSIS template to stage and rename complete application directories. */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { resolveDesktopTargetBuildPaths } from './desktop-build-paths.mjs'

const require = createRequire(import.meta.url)
const templates = join(dirname(require.resolve('app-builder-lib/package.json')), 'templates/nsis')
const patched = Symbol.for('@deepseek-ai/dsh-desktop/directory-installer')

function assertSafeNsisDefineValue(name, value) {
  if (typeof value !== 'string' || /["\r\n]/u.test(value)) {
    throw new Error(`Unsafe character in NSIS define ${name}`)
  }
  return value
}

function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`Desktop NSIS template changed: ${before}`)
  return source.replace(before, after)
}

/**
 * Keep the custom welcome page as the only directory selector.
 * @param {string} source - Pinned electron-builder assistedInstaller.nsh contents.
 * @returns {string} Assisted flow with the existing progress, finish and uninstall pages.
 */
export function directoryInstallerPages(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  const matches = [...normalized.matchAll(/^  !ifdef allowToChangeInstallationDirectory\n[\s\S]*?^  !endif\n\n/gm)]
  const directory = matches[0]?.[0]
  if (matches.length !== 1 || directory === undefined || !directory.includes('!insertmacro MUI_PAGE_DIRECTORY')
    || !directory.includes('Function instFilesPre')) {
    throw new Error('Desktop NSIS assisted directory page template changed')
  }
  return replaceOnce(normalized, directory, '')
}

/**
 * Preserve upstream registration and uninstall UI while replacing payload installation.
 * @param {string} source - Pinned electron-builder installSection.nsh contents.
 * @returns {string} Section with staging before shutdown and directory promotion before registration.
 */
export function directoryInstallSection(source) {
  let result = source.replaceAll('\r\n', '\n')
  result = replaceOnce(result, '!include installer.nsh', `!include installer.nsh
!macroundef extractUsing7za
!macro extractUsing7za FILE
  !insertmacro dshExtractPayload "\${FILE}"
!macroend
!macroundef uninstallOldVersion
!macro uninstallOldVersion ROOT_KEY
  !insertmacro readReg $R4 "\${ROOT_KEY}" "\${INSTALL_REGISTRY_KEY}" InstallLocation
  !insertmacro InstallerTrimTrailingSeparators $R4
  \${If} $R4 == $INSTDIR
    StrCpy $R0 0
    ClearErrors
  \${Else}
    Push "\${ROOT_KEY}"
    Call uninstallOldVersion
  \${EndIf}
!macroend`)
  result = replaceOnce(result, '!insertmacro setLinkVars', `!insertmacro setLinkVars
!insertmacro dshStageApplication`)
  result = replaceOnce(result, '!insertmacro installApplicationFiles', 'Call dshPromoteDirectories\nIfErrors 0 +3\n  SetErrorLevel 2\n  Quit')
  result = replaceOnce(result, '!ifdef UNINSTALLER_ICON\n  File /oname=uninstallerIcon.ico "${UNINSTALLER_ICON}"\n!endif\n', '')
  // The staging macro uses the upstream installer macro, including its signed uninstaller.
  return result
}

/**
 * Clean staged directories on upstream Quit paths, including silent installers.
 * @param {string} source - Pinned NSIS helper source.
 * @returns {string} Helper with cleanup before installer exits.
 */
export function directoryInstallerExits(source) {
  return source.replaceAll(/^(\s*)Quit\s*$/gm, '$1!ifndef BUILD_UNINSTALLER\n$1Call dshCleanupDirectories\n$1!endif\n$1Quit')
}

/** Install the build-only NSIS adapter without replacing electron-builder's signed bootstrap path. */
export function installWindowsDirectoryInstaller() {
  // The package entry initializes the platform classes before their mutually dependent leaves.
  require('app-builder-lib')
  const { NsisTarget } = require('app-builder-lib/out/targets/nsis/NsisTarget.js')
  const { getPath7za } = require('app-builder-lib/out/toolsets/7zip.js')
  const prototype = NsisTarget.prototype
  if (prototype[patched]) return
  prototype[patched] = true
  const execMakensis = prototype.executeMakensis
  prototype.executeMakensis = async function (defines, ...args) {
    const nextDefines = {
      INSTALLER_BUILD_DIR: join(resolveDesktopTargetBuildPaths().root, 'installer-ui'),
      ...defines,
    }
    return execMakensis.call(this, nextDefines, ...args)
  }
  const compute = prototype.computeFinalScript
  prototype.computeFinalScript = async function (source, ...args) {
    const directory = join(this.outDir, '.nsis-directory-installer')
    await mkdir(directory, { recursive: true })
    const section = join(directory, 'installSection.nsh')
    await writeFile(section, directoryInstallSection(await readFile(join(templates, 'installSection.nsh'), 'utf8')))
    const sourceTool = await getPath7za()
    const tool = join(directory, '7za.exe')
    await copyFile(sourceTool, tool)
    await this.packager.signIf(tool)
    let adapted = replaceOnce(source, '!include "installSection.nsh"', `!include "${section}"`)
    const pages = join(directory, 'assistedInstaller.nsh')
    await writeFile(pages, directoryInstallerPages(await readFile(join(templates, 'assistedInstaller.nsh'), 'utf8')))
    adapted = replaceOnce(adapted, '!include "assistedInstaller.nsh"', `!include "${pages}"`)
    for (const helper of ['allowOnlyOneInstallerInstance.nsh', 'installUtil.nsh']) {
      const path = join(directory, helper)
      await writeFile(path, directoryInstallerExits(await readFile(join(templates, 'include', helper), 'utf8')))
      adapted = replaceOnce(adapted, `!include "${helper}"`, `!include "${path}"`)
    }
    const uninstaller = join(directory, 'uninstaller.nsh')
    await writeFile(uninstaller, directoryUninstaller(await readFile(join(templates, 'uninstaller.nsh'), 'utf8')))
    adapted = replaceOnce(adapted, '!include "uninstaller.nsh"', `!include "${uninstaller}"`)
    const updaterCacheName = assertSafeNsisDefineValue('DSH_UPDATER_CACHE_NAME', this.packager.appInfo.updaterCacheDirName)
    const sevenZipPath = assertSafeNsisDefineValue('DSH_SEVENZIP_PATH', tool)
    const sevenZipLicenseDir = assertSafeNsisDefineValue('DSH_SEVENZIP_LICENSE_DIR', dirname(dirname(sourceTool)))
    return `!define DSH_UPDATER_CACHE_NAME "${updaterCacheName}"\n!define DSH_SEVENZIP_PATH "${sevenZipPath}"\n!define DSH_SEVENZIP_LICENSE_DIR "${sevenZipLicenseDir}"\n${await compute.call(this, adapted, ...args)}`
  }
}

/**
 * Keep user-data removal in the native helper, which refuses unsafe roots and never follows links.
 * @param {string} source - Pinned upstream uninstaller source.
 * @returns {string} Uninstaller with long-path application removal and no upstream RMDir data removal.
 */
export function directoryUninstaller(source) {
  const normalized = source.replaceAll('\r\n', '\n')
  const start = normalized.indexOf('  Var /GLOBAL isDeleteAppData\n')
  const end = normalized.indexOf('  DeleteRegKey SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}"', start)
  if (start < 0 || end < 0) throw new Error('NSIS uninstaller data removal template changed')
  const cleanup = '  !ifmacrodef customUnInstall\n    !insertmacro customUnInstall\n  !endif\n\n'
  const result = replaceOnce(normalized.slice(0, start) + normalized.slice(end), cleanup, '')
  return replaceOnce(result, '    RMDir /r $INSTDIR\n  !endif\n\n', [
    '    ClearErrors',
    '    RMDir /r "\\\\?\\$INSTDIR"',
    '  !endif',
    '',
    '  ${If} ${Errors}',
    '    SetErrorLevel 2',
    '    Abort "$(UNINSTALLER_REMOVE_FAILED)"',
    '  ${EndIf}',
    '  System::Call \'kernel32::GetFileAttributesW(w "\\\\?\\$INSTDIR") i.r0 ?e\'',
    '  Pop $R0',
    '  StrCpy $R1 0',
    '  ${If} $0 == -1',
    '    ${If} $R0 == 2',
    '    ${OrIf} $R0 == 3',
    '      StrCpy $R1 1',
    '    ${EndIf}',
    '  ${EndIf}',
    '  ${If} $R1 != 1',
    '    SetErrorLevel 2',
    '    Abort "$(UNINSTALLER_REMOVE_FAILED)"',
    '  ${EndIf}',
    '',
    cleanup,
  ].join('\n'))
}
