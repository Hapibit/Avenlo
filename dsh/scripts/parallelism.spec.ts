import { describe, expect, it } from 'vitest'
import {
  LOCAL_PARALLELISM_CAP,
  LOCAL_POSIX_TEST_PARALLELISM_CAP,
  LOCAL_TEST_PARALLELISM_CAP,
  LOCAL_WINDOWS_TEST_PARALLELISM_CAP,
  defaultParallelism,
  describeDefaultParallelism,
  isCiEnvironment,
  localTestParallelismCap,
  vitestParallelism,
} from './parallelism.ts'

describe('default worker budget', () => {
  it('recognizes both CI=true and CI=1 for general worker budgets', () => {
    expect(isCiEnvironment({ CI: 'true' })).toBe(true)
    expect(isCiEnvironment({ CI: '1' })).toBe(true)
    expect(isCiEnvironment({ CI: ' TRUE ' })).toBe(true)
    expect(isCiEnvironment({ CI: 'false' })).toBe(false)
    expect(isCiEnvironment({ CI: '0' })).toBe(false)
    expect(isCiEnvironment({})).toBe(false)

    expect(defaultParallelism({ CI: 'true' }, 256)).toBe(256)
    expect(defaultParallelism({ CI: '1' }, 256, LOCAL_TEST_PARALLELISM_CAP, 'win32')).toBe(256)
    expect(describeDefaultParallelism({ CI: 'true' }, 16, LOCAL_PARALLELISM_CAP, 'linux')).toBe('16 CI worker(s) of 16 CPU(s) (linux)')
    expect(describeDefaultParallelism({ CI: '1' }, 16, LOCAL_PARALLELISM_CAP, 'win32')).toBe('16 CI worker(s) of 16 CPU(s) (win32)')
  })

  it('keeps Vitest overrides isolated from defaultParallelism and safely clamps invalid/non-positive CPU counts', () => {
    expect(LOCAL_PARALLELISM_CAP).toBe(12)
    expect(defaultParallelism({ DSH_VITEST_MAX_WORKERS: '24' }, 256)).toBe(12)
    expect(defaultParallelism({ DSH_LOCAL_TEST_PARALLELISM: '32' }, 256, LOCAL_POSIX_TEST_PARALLELISM_CAP, 'linux')).toBe(48)
    expect(defaultParallelism({ CI: 'false' }, 256, LOCAL_PARALLELISM_CAP, 'linux')).toBe(12)
    expect(defaultParallelism({}, 4, LOCAL_PARALLELISM_CAP, 'linux')).toBe(4)

    // Non-positive or non-finite CPU / cap counts safely clamp to >= 1.
    expect(defaultParallelism({}, 0, LOCAL_PARALLELISM_CAP, 'linux')).toBe(1)
    expect(defaultParallelism({}, -8, LOCAL_PARALLELISM_CAP, 'win32')).toBe(1)
    expect(defaultParallelism({ CI: '1' }, 0, LOCAL_PARALLELISM_CAP, 'linux')).toBe(1)
    expect(defaultParallelism({}, Number.NaN, 0, 'linux')).toBe(1)

    expect(describeDefaultParallelism({}, 256, LOCAL_PARALLELISM_CAP, 'linux')).toBe(
      '12 local default worker(s) of 256 CPU(s) (local cap 12, linux)',
    )
    expect(describeDefaultParallelism({}, 256, LOCAL_POSIX_TEST_PARALLELISM_CAP, 'win32')).toBe(
      '12 local default worker(s) of 256 CPU(s) (local cap 12, win32)',
    )
    expect(describeDefaultParallelism({}, 4, LOCAL_PARALLELISM_CAP, 'linux')).toBe(
      '4 local default worker(s) of 4 CPU(s) (local CPUs, cap 12, linux)',
    )
    expect(describeDefaultParallelism({}, 0, LOCAL_PARALLELISM_CAP, 'linux')).toBe(
      '1 local default worker(s) of 1 CPU(s) (local CPUs, cap 12, linux)',
    )
  })

  it('caps Vitest forks safely on Windows in both local and CI runs while clamping explicit overrides to [1, available]', () => {
    expect(LOCAL_WINDOWS_TEST_PARALLELISM_CAP).toBe(12)
    expect(LOCAL_POSIX_TEST_PARALLELISM_CAP).toBe(48)
    expect(localTestParallelismCap('win32')).toBe(12)
    expect(localTestParallelismCap('linux')).toBe(48)
    expect(localTestParallelismCap('darwin')).toBe(48)
    expect(LOCAL_TEST_PARALLELISM_CAP).toBe(process.platform === 'win32' ? 12 : 48)

    expect(vitestParallelism({}, 256, undefined, 'linux')).toBe(48)
    expect(vitestParallelism({}, 256, LOCAL_POSIX_TEST_PARALLELISM_CAP, 'win32')).toBe(12)
    expect(vitestParallelism({}, 32, undefined, 'win32')).toBe(12)
    expect(vitestParallelism({}, 6, undefined, 'win32')).toBe(6)
    expect(vitestParallelism({}, 0, undefined, 'win32')).toBe(1)

    // CI on Windows stays safely capped at 12 unless explicitly overridden; POSIX CI uses available CPUs.
    expect(vitestParallelism({ CI: 'true' }, 64, undefined, 'win32')).toBe(12)
    expect(vitestParallelism({ CI: '1' }, 64, undefined, 'win32')).toBe(12)
    expect(vitestParallelism({ CI: 'true' }, 64, undefined, 'linux')).toBe(64)
    expect(vitestParallelism({ CI: '1' }, 64, undefined, 'linux')).toBe(64)

    // Explicit Vitest overrides work in both local and CI, bounded to [1, Math.max(1, available)].
    expect(vitestParallelism({ DSH_VITEST_MAX_WORKERS: '24' }, 256, undefined, 'win32')).toBe(24)
    expect(vitestParallelism({ CI: 'true', DSH_VITEST_MAX_WORKERS: '24' }, 64, undefined, 'win32')).toBe(24)
    expect(vitestParallelism({ CI: '1', DSH_VITEST_MAX_WORKERS: '999' }, 32, undefined, 'linux')).toBe(32)
    expect(vitestParallelism({ DSH_VITEST_MAX_WORKERS: '999' }, 0, undefined, 'win32')).toBe(1)
    expect(vitestParallelism({ DSH_LOCAL_TEST_PARALLELISM: '16' }, 256, undefined, 'win32')).toBe(16)
    expect(vitestParallelism({ DSH_VITEST_MAX_WORKERS: '' }, 256, undefined, 'win32')).toBe(12)
    expect(vitestParallelism({ DSH_VITEST_MAX_WORKERS: '0' }, 256, undefined, 'win32')).toBe(12)
    expect(vitestParallelism({ DSH_VITEST_MAX_WORKERS: 'abc' }, 256, undefined, 'win32')).toBe(12)
  })
})
