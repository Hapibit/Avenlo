/** Desktop-only omissions from already installed production npm packages. */

/** Non-production inspector packages excluded from the packaged Desktop runtime payload. */
export const DESKTOP_EXCLUDED_RUNTIME_PACKAGES: ReadonlySet<string> = new Set([
  '@deepseek-ai/dsh-experimental-inspector',
  '@deepseek-ai/dsh-experimental-inspector-profile',
])

function expectedCuaDriverSubpackage(target: { platform: NodeJS.Platform; arch: string }): string {
  switch (target.platform) {
    case 'win32':
      return `@trycua/cua-driver-win32-${target.arch}-msvc`
    case 'darwin':
      return `@trycua/cua-driver-darwin-${target.arch}`
    case 'linux':
      return `@trycua/cua-driver-linux-${target.arch}-gnu`
    default:
      return `@trycua/cua-driver-${target.platform}-${target.arch}`
  }
}

/**
 * Identify build, diagnostic and other-platform files omitted from the immutable Desktop runtime.
 * Unrecognized assets and target runtime binaries are retained. Paths name the copied
 * node_modules tree, including nested package containers.
 * @param path - Path relative to the production node_modules directory.
 * @param target - Platform and architecture of the Electron Node runtime.
 * @param officeEngine - Engine selected from the installed kit manifest.
 * @returns Omission reason, or undefined when the entry must be copied.
 */
export function desktopRuntimeFileExclusion(
  path: string, target: { platform: NodeJS.Platform; arch: string }, officeEngine: string,
): string | undefined {
  const parts = path.split(/[\\/]/u)
  if (parts.some(part => ['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json'].includes(part))) {
    return 'package-manager metadata'
  }
  const file = parts.at(-1)!
  if (/\.(?:[cm]?[jt]s|css)\.map$/u.test(file)) return 'source map'
  if (/\.d\.[cm]?ts$/u.test(file)) return 'TypeScript declaration'
  if (/\.tsbuildinfo$/u.test(file)) return 'TypeScript build cache'
  const packageParts = parts.slice(parts.lastIndexOf('node_modules') + 1)
  const nameParts = packageParts[0]?.startsWith('@') ? 2 : 1
  const name = packageParts.slice(0, nameParts).join('/')
  if (target.platform === 'linux' && target.arch === 'x64' && ['sharp', '@img/sharp-linux-x64', '@img/sharp-libvips-linux-x64'].includes(name)) {
    return 'replaced by the Linux Electron sharp distribution'
  }
  const entry = packageParts.slice(nameParts).join('/')
  if (DESKTOP_EXCLUDED_RUNTIME_PACKAGES.has(name)) {
    return 'non-production inspector package omitted from Desktop runtime'
  }
  if (name.startsWith('@deepseek-ai/') && (entry === 'src' || entry.startsWith('src/'))) {
    return 'workspace TypeScript sources'
  }
  if (name === '@deepseek-ai/dsh-cua-macos' && entry.startsWith('native/bin/')) {
    const platform = packageParts[nameParts + 2]
    if (platform !== `${target.platform}-${target.arch}`) return 'Computer Use helper for another target'
  }
  if (name.startsWith('@trycua/cua-driver-')) {
    if (name !== expectedCuaDriverSubpackage(target)) return 'cua-driver other platform'
  }
  if (name.startsWith('@deepseek-ai/libreoffice-kit-')) {
    if (name !== `@deepseek-ai/libreoffice-kit-${officeEngine}`) return 'LibreOffice other platform'
  }
  if (name === 'fs-ext' && /^build\/(?:Release|Debug)\/(?:obj(?:\/|$)|fs_ext\.(?:exp|lib|pdb|iobj|ipdb)$)/u.test(entry)) {
    return 'fs-ext compiler output'
  }
  if (name === 'fs-ext' && /^build\/(?:binding\.sln|config\.gypi|fs_ext\.vcxproj(?:\.filters)?)$/u.test(entry)) {
    return 'fs-ext build configuration'
  }
  if (name === '@mixmark-io/domino' && (entry === 'test' || entry.startsWith('test/'))) return 'Domino test fixtures'
  if (name === '@mixmark-io/domino' && (entry === '.yarn' || entry.startsWith('.yarn/'))) return 'Domino development tooling'
  if (name === 'node-pty' && target.platform !== 'win32' && /^third_party\/conpty(?:\/|$)/u.test(entry)) {
    return 'node-pty Windows ConPTY sources'
  }
  if (name === 'node-pty' && entry.startsWith('prebuilds/')) {
    const platform = packageParts[nameParts + 1]
    if (platform !== undefined && platform !== `${target.platform}-${target.arch}`) return 'node-pty other platform'
    if (file.endsWith('.pdb')) return 'node-pty debug symbols'
  }
  if (file === 'koffi.lib') return 'Koffi import library'
  if (name === '@napi-rs/canvas' || name.startsWith('@napi-rs/canvas-')) {
    return 'optional PDF canvas renderer (bundled OCR ships isolated runtime)'
  }
  return undefined
}
