/**
 * Shared Win32 `koffi` loader for Electron desktop main-process modules
 * (Pet window probes, capture exclusion, Ghost Spotlight, and WM input lease).
 */
import { createRequire } from 'node:module'

export interface Win32KoffiLibrary {
  func(sig: string): (...args: never[]) => unknown
}

export interface Win32KoffiModule {
  load(lib: string): Win32KoffiLibrary
  address?(value: unknown): bigint
}

const isWin32KoffiModule = (value: unknown): value is Win32KoffiModule =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'load') === 'function'

/**
 * 解析 Windows 原生探针所需的 `koffi` 模块。
 * 开发态优先从当前模块路径解析；打包后的主进程位于 `app.asar/lib/main.js`，
 * 其 `app.asar/node_modules` 仅打包 `dependencies`，故回退到内置运行时 `../dsh/package.json`。
 */
export function loadWin32Koffi(
  moduleUrl: string = import.meta.url,
  requireFactory: (from: string | URL) => (id: string) => unknown = createRequire,
): Win32KoffiModule {
  try {
    const localMod = requireFactory(moduleUrl)('koffi')
    if (!isWin32KoffiModule(localMod)) throw new TypeError('invalid koffi module')
    return localMod
  } catch (localError: unknown) {
    try {
      const bundledMod = requireFactory(new URL('../dsh/package.json', moduleUrl))('koffi')
      if (!isWin32KoffiModule(bundledMod)) throw new TypeError('invalid koffi module')
      return bundledMod
    } catch {
      throw localError
    }
  }
}
