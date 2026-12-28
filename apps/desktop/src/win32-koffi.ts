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

let cachedDefaultKoffi: Win32KoffiModule | undefined

const isCallable = (value: unknown): value is (...args: readonly unknown[]) => unknown =>
  typeof value === 'function'

function wrapCachedKoffiLibrary(library: Win32KoffiLibrary): Win32KoffiLibrary {
  const boundFuncs = new Map<string, (...args: never[]) => unknown>()
  return new Proxy(library, {
    get(target, prop): unknown {
      if (prop === 'func') {
        return (sig: string): ((...args: never[]) => unknown) => {
          const cached = boundFuncs.get(sig)
          if (cached !== undefined) return cached
          const fn = target.func(sig)
          boundFuncs.set(sig, fn)
          return fn
        }
      }
      const value: unknown = Reflect.get(target, prop, target)
      if (isCallable(value)) {
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args)
      }
      return value
    },
  })
}

function wrapCachedKoffiModule(raw: Win32KoffiModule): Win32KoffiModule {
  const loadedLibs = new Map<string, Win32KoffiLibrary>()
  return new Proxy(raw, {
    get(target, prop): unknown {
      if (prop === 'load') {
        return (lib: string): Win32KoffiLibrary => {
          const key = lib.toLowerCase()
          const cached = loadedLibs.get(key)
          if (cached !== undefined) return cached
          const wrapped = wrapCachedKoffiLibrary(target.load(lib))
          loadedLibs.set(key, wrapped)
          return wrapped
        }
      }
      const value: unknown = Reflect.get(target, prop, target)
      if (isCallable(value)) {
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args)
      }
      return value
    },
  })
}

/**
 * 解析 Windows 原生探针所需的 `koffi` 模块。
 * 开发态优先从当前模块路径解析；打包后的主进程位于 `app.asar/lib/main.js`，
 * 其 `app.asar/node_modules` 仅打包 `dependencies`，故回退到内置运行时 `../dsh/package.json`。
 */
export function loadWin32Koffi(
  moduleUrl: string = import.meta.url,
  requireFactory: (from: string | URL) => (id: string) => unknown = createRequire,
): Win32KoffiModule {
  const useSingletonCache = moduleUrl === import.meta.url && requireFactory === createRequire
  if (useSingletonCache && cachedDefaultKoffi !== undefined) {
    return cachedDefaultKoffi
  }
  let resolved: Win32KoffiModule
  try {
    const localMod = requireFactory(moduleUrl)('koffi')
    if (!isWin32KoffiModule(localMod)) throw new TypeError('invalid koffi module')
    resolved = localMod
  } catch (localError: unknown) {
    try {
      const bundledMod = requireFactory(new URL('../dsh/package.json', moduleUrl))('koffi')
      if (!isWin32KoffiModule(bundledMod)) throw new TypeError('invalid koffi module')
      resolved = bundledMod
    } catch {
      throw localError
    }
  }
  if (!useSingletonCache) return resolved
  cachedDefaultKoffi = wrapCachedKoffiModule(resolved)
  return cachedDefaultKoffi
}
