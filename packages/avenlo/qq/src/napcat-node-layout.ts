/**
 * Pure filesystem layout helpers distinguishing standalone zero-injection NapCat Windows Node
 * installations (`NapCat.Shell.Windows.Node.zip`) from classic DLL-injection Shell installations.
 *
 * @module packages/avenlo/qq/src/napcat-node-layout.ts
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Launcher search order prioritizing non-UAC user launchers first for classic Shell installs. */
export const LAUNCHER_ORDER = [
  'launcher-user.bat',
  'launcher-win10-user.bat',
  'launcher.bat',
  'launcher-win10.bat',
  'napcat.bat',
] as const

/** Files identifying an extracted NapCat installation directory. */
export const MARKER_FILES = [
  'launcher-user.bat',
  'launcher-win10-user.bat',
  'launcher.bat',
  'launcher-win10.bat',
  'napcat.bat',
  'napcat.mjs',
  'qqnt.json',
  'NapCatWinBootMain.exe',
] as const

/**
 * Check whether `dir` is a standalone zero-injection NapCat Windows Node installation
 * (`napcat.bat` + `index.js` alongside bundled `node.exe` or `napcat/napcat.mjs`).
 * @param dir - Candidate NapCat root directory.
 * @returns `true` when `dir` matches the standalone Node layout.
 */
export function isStandaloneNodeNapcatDir(dir: string): boolean {
  const base = dir.trim()
  if (!base) return false
  if (!existsSync(join(base, 'napcat.bat')) || !existsSync(join(base, 'index.js'))) return false
  return existsSync(join(base, 'node.exe')) || existsSync(join(base, 'napcat', 'napcat.mjs'))
}

/**
 * Resolve NapCat's active config directory (`<dir>/napcat/config` for standalone Node archives
 * whose runtime lives under `napcat/`, otherwise `<dir>/config` for classic Shell archives).
 * @param dir - NapCat installation root directory.
 * @returns Absolute path to the NapCat config directory.
 */
export function resolveNapcatConfigDir(dir: string): string {
  const base = dir.trim()
  if (existsSync(join(base, 'napcat', 'napcat.mjs')) || existsSync(join(base, 'napcat', 'config'))) {
    return join(base, 'napcat', 'config')
  }
  return join(base, 'config')
}

/** Return NapCat marker filenames present inside `dir`.
 * @param dir - Candidate directory path.
 * @returns Array of matched marker filenames. */
export function napcatMarkers(dir: string): string[] {
  const found: string[] = []
  for (const name of MARKER_FILES) {
    try {
      if (existsSync(join(dir, name))) found.push(name)
    } catch {
      continue
    }
  }
  return found
}

/** Check whether `dir` looks like a valid extracted NapCat directory.
 * @param dir - Candidate directory path.
 * @returns `true` when required launcher or runtime markers exist. */
export function isNapcatDir(dir: string): boolean {
  if (!dir) return false
  const markers = napcatMarkers(dir)
  if (!markers.length) return false
  const hasLauncher = markers.some(name => /^launcher.*\.bat$/iu.test(name) || name === 'napcat.bat')
  const hasMain = markers.includes('napcat.mjs') || markers.includes('qqnt.json')
  return hasLauncher || hasMain || markers.length >= 2
}

/** Locate the NapCat root inside an extracted folder (root, 1 level deep, or 2 levels deep).
 * @param root - Extracted archive root directory.
 * @returns Matched NapCat directory path or empty string. */
export function locateNapcatDir(root: string): string {
  if (!root || !existsSync(root)) return ''
  if (isNapcatDir(root)) return root
  let children: string[] = []
  try {
    children = readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(root, e.name))
  } catch {
    return ''
  }
  for (const child of children) if (isNapcatDir(child)) return child
  for (const child of children) {
    try {
      for (const grand of readdirSync(child, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(child, e.name))) {
        if (isNapcatDir(grand)) return grand
      }
    } catch {
      continue
    }
  }
  return ''
}

/** Pick the highest-priority `.bat` launcher inside a NapCat directory (always preferring root `napcat.bat`
 * without UAC for standalone Node installs, and non-UAC user launchers first for classic Shell installs).
 * @param dir - NapCat installation directory.
 * @returns Launcher descriptor or `null` when none exists. */
export function pickLauncher(dir: string): { readonly name: string; readonly path: string; readonly needsUac: boolean } | null {
  if (isStandaloneNodeNapcatDir(dir)) {
    return { name: 'napcat.bat', path: join(dir, 'napcat.bat'), needsUac: false }
  }
  for (const name of LAUNCHER_ORDER) {
    const file = join(dir, name)
    if (existsSync(file)) return { name, path: file, needsUac: !/user/iu.test(name) }
  }
  return null
}
