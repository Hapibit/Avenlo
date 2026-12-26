import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DesktopFileWatcher, locateDesktopIconDip, raceWithAbort, Win32DesktopIconProbe } from '../src/desktop-watcher.ts'

function encodeIconRow(leaf: string, display: string, x: number, y: number): string {
  return `${Buffer.from(leaf, 'utf8').toString('base64')}\t${Buffer.from(display, 'utf8').toString('base64')}\t${x}\t${y}`
}

function spawnNodeWorker(script: string, children: ChildProcess[]): ChildProcess {
  const child = spawn(process.execPath, ['-e', script], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  children.push(child)
  return child
}

function waitForStderrLine(child: ChildProcess, expected: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const stderr = child.stderr
    if (stderr === null) {
      reject(new Error('expected piped stderr'))
      return
    }
    const onData = (chunk: Buffer | string): void => {
      buffer += String(chunk)
      if (buffer.split(/\r?\n/u).includes(expected)) {
        cleanup()
        resolve()
      }
    }
    const onExit = (): void => {
      cleanup()
      reject(new Error(`worker exited before emitting ${expected}`))
    }
    const cleanup = (): void => {
      stderr.off('data', onData)
      child.off('exit', onExit)
    }
    stderr.on('data', onData)
    child.on('exit', onExit)
  })
}

async function cleanupChildren(children: readonly ChildProcess[]): Promise<void> {
  await Promise.all(children.map(child => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    child.once('exit', () => { resolve() })
    try {
      if (!child.killed) child.kill()
    } catch {
      resolve()
    }
  })))
}

function listChildPowershellPids(parentPid: number): number[] {
  const stdout = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='powershell.exe' AND ParentProcessId=${parentPid}" | Where-Object { $_.ProcessId -ne $PID } | Select-Object -ExpandProperty ProcessId`,
    ],
    { encoding: 'utf8', windowsHide: true },
  )
  return stdout
    .split(/\r?\n/u)
    .map(line => Number(line.trim()))
    .filter(pid => Number.isSafeInteger(pid) && pid > 0)
}

it.skipIf(process.platform !== 'win32')(
  'does not spawn a leaked powershell.exe child when concurrent locateDesktopIconDip calls race with dispose()',
  async () => {
    const watchDir = await mkdtemp(join(tmpdir(), 'avenlo-win32-probe-race-'))
    const watcher = new DesktopFileWatcher({
      watchDir,
      settleMs: 50,
      reconcileMs: 5000,
      onFileDiscovered: () => {},
    })
    try {
      await watcher.setEnabled(true)
      const p1 = locateDesktopIconDip('race-probe-1.txt')
      const p2 = locateDesktopIconDip('race-probe-2.txt')
      await new Promise(resolve => setTimeout(resolve, 20))
      watcher.dispose()
      await Promise.allSettled([p1, p2])

      let remaining: number[] = []
      for (let attempt = 0; attempt < 3; attempt += 1) {
        remaining = listChildPowershellPids(process.pid)
        if (remaining.length === 0) break
        await new Promise(resolve => setTimeout(resolve, 150))
      }
      expect(remaining).toEqual([])
    } finally {
      watcher.dispose()
      for (const pid of listChildPowershellPids(process.pid)) {
        try {
          process.kill(pid)
        } catch (_alreadyExited) {
          // Child PowerShell worker may have already exited before teardown kills remaining PIDs.
        }
      }
      await rm(watchDir, { recursive: true, force: true })
    }
  },
  15_000,
)

describe('Win32DesktopIconProbe frame sync and cache integrity', () => {
  it('tears down worker on abort after __SNAP__ so subsequent and queued locate calls never receive stale frames', async () => {
    const children: ChildProcess[] = []
    let spawnCount = 0
    let firstSnapReceived: Promise<void> | undefined

    const staleRow = encodeIconRow('target.txt', 'target.txt', 111, 222)
    const freshRow = encodeIconRow('target.txt', 'target.txt', 999, 888)

    const slowFirstWorker = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      let count = 0;
      let chain = Promise.resolve();
      process.stdout.write('__DSH_READY__\\n');
      rl.on('line', (line) => {
        if (line === '__EXIT__') process.exit(0);
        if (line !== '__SNAP__') return;
        const seq = ++count;
        chain = chain.then(() => new Promise((resolve) => {
          process.stderr.write('SNAP:' + seq + '\\n');
          if (seq === 1) {
            setTimeout(() => {
              process.stdout.write(${JSON.stringify(`${staleRow}\n__DSH_END__\n`)});
              resolve();
            }, 250);
            return;
          }
          process.stdout.write(${JSON.stringify(`${freshRow}\n__DSH_END__\n`)});
          resolve();
        }));
      });
    `
    const freshWorker = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      process.stdout.write('__DSH_READY__\\n');
      rl.on('line', (line) => {
        if (line === '__EXIT__') process.exit(0);
        if (line !== '__SNAP__') return;
        process.stdout.write(${JSON.stringify(`${freshRow}\n__DSH_END__\n`)});
      });
    `

    const probe = new Win32DesktopIconProbe({
      locateTimeoutMs: 2_000,
      snapshotTtlMs: 5_000,
      spawnWorker: () => {
        spawnCount += 1
        if (spawnCount === 1) {
          const child = spawnNodeWorker(slowFirstWorker, children)
          firstSnapReceived = waitForStderrLine(child, 'SNAP:1')
          return child
        }
        return spawnNodeWorker(freshWorker, children)
      },
    })

    try {
      const ctrl1 = new AbortController()
      const p1 = probe.locate('target.txt', ctrl1.signal)
      await new Promise<void>((resolve) => {
        const poll = (): void => {
          if (firstSnapReceived !== undefined) {
            void firstSnapReceived.then(resolve)
            return
          }
          setTimeout(poll, 5)
        }
        poll()
      })
      const p2 = probe.locate('target.txt')
      ctrl1.abort()

      expect(await p1).toBeUndefined()
      expect(await p2).toEqual({ x: 999, y: 888 })
      expect(spawnCount).toBe(2)
    } finally {
      probe.dispose()
      await cleanupChildren(children)
    }
  }, 15_000)

  it('tears down worker on timeout without polluting cachedSnapshot and delivers fresh frames to next locate()', async () => {
    const children: ChildProcess[] = []
    let spawnCount = 0

    const cachedRow = encodeIconRow('cached.txt', 'cached.txt', 10, 20)
    const staleRow = encodeIconRow('fresh.txt', 'fresh.txt', 111, 222)
    const freshRow = encodeIconRow('fresh.txt', 'fresh.txt', 333, 444)

    const worker1Script = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      let count = 0;
      let chain = Promise.resolve();
      process.stdout.write('__DSH_READY__\\n');
      rl.on('line', (line) => {
        if (line === '__EXIT__') process.exit(0);
        if (line !== '__SNAP__') return;
        const seq = ++count;
        chain = chain.then(() => new Promise((resolve) => {
          if (seq === 1) {
            process.stdout.write(${JSON.stringify(`${cachedRow}\n__DSH_END__\n`)});
            resolve();
            return;
          }
          setTimeout(() => {
            process.stdout.write(${JSON.stringify(`${staleRow}\n__DSH_END__\n`)});
            resolve();
          }, 400);
        }));
      });
    `
    const worker2Script = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      process.stdout.write('__DSH_READY__\\n');
      rl.on('line', (line) => {
        if (line === '__EXIT__') process.exit(0);
        if (line !== '__SNAP__') return;
        process.stdout.write(${JSON.stringify(`${freshRow}\n__DSH_END__\n`)});
      });
    `

    const probe = new Win32DesktopIconProbe({
      locateTimeoutMs: 100,
      snapshotTtlMs: 5_000,
      spawnWorker: () => {
        spawnCount += 1
        return spawnNodeWorker(spawnCount === 1 ? worker1Script : worker2Script, children)
      },
    })

    try {
      expect(await probe.locate('cached.txt')).toEqual({ x: 10, y: 20 })
      expect(spawnCount).toBe(1)

      expect(await probe.locate('fresh.txt')).toBeUndefined()

      // Prior valid cached snapshot must not be overwritten with an empty snapshot on timeout.
      expect(await probe.locate('cached.txt')).toEqual({ x: 10, y: 20 })
      expect(spawnCount).toBe(1)

      // Next cache miss must spawn a fresh worker and receive aligned frames, never Worker #1's late frame.
      expect(await probe.locate('fresh.txt')).toEqual({ x: 333, y: 444 })
      expect(spawnCount).toBe(2)
    } finally {
      probe.dispose()
      await cleanupChildren(children)
    }
  }, 15_000)

  it('does not pollute cachedSnapshot when worker exits unexpectedly mid-snapshot', async () => {
    const children: ChildProcess[] = []
    let spawnCount = 0

    const cachedRow = encodeIconRow('cached.txt', 'cached.txt', 10, 20)
    const freshRow = encodeIconRow('recovered.txt', 'recovered.txt', 555, 666)

    const crashingWorker = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      let count = 0;
      process.stdout.write('__DSH_READY__\\n');
      rl.on('line', (line) => {
        if (line === '__EXIT__') process.exit(0);
        if (line !== '__SNAP__') return;
        count += 1;
        if (count === 1) {
          process.stdout.write(${JSON.stringify(`${cachedRow}\n__DSH_END__\n`)});
          return;
        }
        process.exit(1);
      });
    `
    const healthyWorker = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      process.stdout.write('__DSH_READY__\\n');
      rl.on('line', (line) => {
        if (line === '__EXIT__') process.exit(0);
        if (line !== '__SNAP__') return;
        process.stdout.write(${JSON.stringify(`${freshRow}\n__DSH_END__\n`)});
      });
    `

    const probe = new Win32DesktopIconProbe({
      locateTimeoutMs: 2_000,
      snapshotTtlMs: 5_000,
      spawnWorker: () => {
        spawnCount += 1
        return spawnNodeWorker(spawnCount === 1 ? crashingWorker : healthyWorker, children)
      },
    })

    try {
      expect(await probe.locate('cached.txt')).toEqual({ x: 10, y: 20 })
      expect(await probe.locate('recovered.txt')).toBeUndefined()

      expect(await probe.locate('cached.txt')).toEqual({ x: 10, y: 20 })
      expect(spawnCount).toBe(1)

      expect(await probe.locate('recovered.txt')).toEqual({ x: 555, y: 666 })
      expect(spawnCount).toBe(2)
    } finally {
      probe.dispose()
      await cleanupChildren(children)
    }
  }, 15_000)

  it('aborts promptly during worker startup without waiting for startupTimeoutMs', async () => {
    const children: ChildProcess[] = []
    const slowStartupWorker = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (line === '__EXIT__') process.exit(0);
      });
      setTimeout(() => {}, 60_000);
    `
    const probe = new Win32DesktopIconProbe({
      startupTimeoutMs: 5_000,
      locateTimeoutMs: 2_000,
      spawnWorker: () => spawnNodeWorker(slowStartupWorker, children),
    })

    try {
      const ctrl = new AbortController()
      const startedAt = Date.now()
      const abortTimer = setTimeout(() => { ctrl.abort() }, 50)
      try {
        const result = await probe.locate('target.txt', ctrl.signal)
        const elapsedMs = Date.now() - startedAt
        expect(result).toBeUndefined()
        expect(elapsedMs).toBeLessThan(500)
      } finally {
        clearTimeout(abortTimer)
      }
    } finally {
      probe.dispose()
      await cleanupChildren(children)
    }
  }, 10_000)

  it('keeps startup alive for concurrent waiters when one caller aborts during startup, and cleans up idle workers', async () => {
    const children: ChildProcess[] = []
    let spawnCount = 0
    const readyRow = encodeIconRow('target.txt', 'target.txt', 777, 888)
    const delayedReadyWorker = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      setTimeout(() => {
        process.stdout.write('__DSH_READY__\\n');
      }, 280);
      rl.on('line', (line) => {
        if (line === '__EXIT__') process.exit(0);
        if (line !== '__SNAP__') return;
        process.stdout.write(${JSON.stringify(`${readyRow}\n__DSH_END__\n`)});
      });
    `

    const probe = new Win32DesktopIconProbe({
      startupTimeoutMs: 5_000,
      locateTimeoutMs: 2_000,
      idleMs: 15_000,
      spawnWorker: () => {
        spawnCount += 1
        return spawnNodeWorker(delayedReadyWorker, children)
      },
    })

    try {
      const ctrl1 = new AbortController()
      const startedAt = Date.now()
      const p1 = probe.locate('target.txt', ctrl1.signal)
      const p2 = probe.locate('target.txt')
      const abortTimer = setTimeout(() => { ctrl1.abort() }, 50)
      try {
        expect(await p1).toBeUndefined()
        expect(Date.now() - startedAt).toBeLessThan(500)
      } finally {
        clearTimeout(abortTimer)
      }
      expect(await p2).toEqual({ x: 777, y: 888 })
      expect(spawnCount).toBe(1)
    } finally {
      probe.dispose()
      await cleanupChildren(children)
    }

    const soloChildren: ChildProcess[] = []
    const soloProbe = new Win32DesktopIconProbe({
      startupTimeoutMs: 5_000,
      locateTimeoutMs: 2_000,
      idleMs: 120,
      spawnWorker: () => spawnNodeWorker(delayedReadyWorker, soloChildren),
    })

    try {
      const ctrlSolo = new AbortController()
      const pSolo = soloProbe.locate('target.txt', ctrlSolo.signal)
      setTimeout(() => { ctrlSolo.abort() }, 30)
      expect(await pSolo).toBeUndefined()
      const child = soloChildren[0]
      expect(child).toBeDefined()
      const exited = await new Promise<boolean>((resolve) => {
        if (child === undefined || child.exitCode !== null || child.signalCode !== null) {
          resolve(true)
          return
        }
        const guard = setTimeout(() => { resolve(false) }, 3_000)
        child.once('exit', () => {
          clearTimeout(guard)
          resolve(true)
        })
      })
      expect(exited).toBe(true)
    } finally {
      soloProbe.dispose()
      await cleanupChildren(soloChildren)
    }
  }, 15_000)

  it('handles synchronous spawnWorker, unref, and readline setup failures without unhandledRejection and recovers cleanly', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)

    const children: ChildProcess[] = []
    let attempt = 0
    const healthyRow = encodeIconRow('recovered.txt', 'recovered.txt', 42, 84)
    const healthyWorker = `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      process.stdout.write('__DSH_READY__\\n');
      rl.on('line', (line) => {
        if (line === '__EXIT__') process.exit(0);
        if (line !== '__SNAP__') return;
        process.stdout.write(${JSON.stringify(`${healthyRow}\n__DSH_END__\n`)});
      });
    `
    const idleWorker = 'setTimeout(() => {}, 60_000);'

    const probe = new Win32DesktopIconProbe({
      startupTimeoutMs: 2_000,
      locateTimeoutMs: 2_000,
      spawnWorker: () => {
        attempt += 1
        if (attempt === 1) {
          throw new Error('simulated spawnWorker throw')
        }
        if (attempt === 2) {
          const child = spawnNodeWorker(idleWorker, children)
          vi.spyOn(child, 'unref').mockImplementation(() => {
            throw new Error('simulated unref throw')
          })
          return child
        }
        if (attempt === 3) {
          const child = spawnNodeWorker(idleWorker, children)
          if (child.stdout !== null) {
            vi.spyOn(child.stdout, 'resume').mockImplementation(() => {
              throw new Error('simulated createInterface throw')
            })
          }
          return child
        }
        return spawnNodeWorker(healthyWorker, children)
      },
    })

    try {
      expect(await probe.locate('recovered.txt')).toBeUndefined()
      expect(await probe.locate('recovered.txt')).toBeUndefined()
      expect(await probe.locate('recovered.txt')).toBeUndefined()
      expect(await probe.locate('recovered.txt')).toEqual({ x: 42, y: 84 })
      expect(attempt).toBe(4)

      await new Promise(resolve => setTimeout(resolve, 30))
      expect(unhandled).toEqual([])
    } finally {
      probe.dispose()
      await cleanupChildren(children)
      process.off('unhandledRejection', onUnhandled)
    }
  }, 15_000)

  it('prevents unhandledRejection when abort beats a delayed rejection while still propagating non-aborted rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)

    try {
      let rejectDelayed: ((reason?: unknown) => void) | undefined
      const delayedPromise = new Promise<boolean>((_resolve, reject) => {
        rejectDelayed = reject
      })
      const abortCtrl = new AbortController()
      const raced = raceWithAbort(delayedPromise, abortCtrl.signal, false)
      abortCtrl.abort()
      expect(await raced).toBe(false)
      rejectDelayed?.(new Error('delayed ensureWorker failure after abort'))

      const preAborted = new AbortController()
      preAborted.abort()
      const lateAfterPreAbort = new Promise<boolean>((_resolve, reject) => {
        setTimeout(() => { reject(new Error('late reject after pre-aborted signal')) }, 5)
      })
      expect(await raceWithAbort(lateAfterPreAbort, preAborted.signal, false)).toBe(false)
      expect(await raceWithAbort(Promise.reject(new Error('already rejected')), preAborted.signal, false)).toBe(false)

      const liveCtrl = new AbortController()
      await expect(
        raceWithAbort(Promise.reject(new Error('propagated failure')), liveCtrl.signal, false),
      ).rejects.toThrow('propagated failure')

      const throwingProbe = new Win32DesktopIconProbe({
        spawnWorker: () => { throw new Error('sync spawn failure under abort') },
      })
      try {
        const locateCtrl = new AbortController()
        const pendingLocate = throwingProbe.locate('target.txt', locateCtrl.signal)
        locateCtrl.abort()
        expect(await pendingLocate).toBeUndefined()
      } finally {
        throwingProbe.dispose()
      }

      await new Promise(resolve => setTimeout(resolve, 40))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  }, 10_000)
})
