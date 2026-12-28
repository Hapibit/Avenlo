import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it, vi } from 'vitest'
import { AutomaticWhisperLease } from '../src/automatic-whisper-lease.ts'
import { resolveLimits } from '../src/config.ts'
import { closeAllPetCoreDbs, openPetCoreDb } from '../src/core-db-client.ts'
import { automaticWhisperSettings, initialState, parseState } from '../src/state.ts'

it('reads absent legacy preferences as disabled without growing the default view', () => {
  const old = initialState()
  const parsed = parseState(old, resolveLimits({}))
  expect(parsed.profile).not.toHaveProperty('automaticWhisper')
  expect(parsed.profile).not.toHaveProperty('voiceBroadcast')
  expect(automaticWhisperSettings(parsed.profile)).toEqual({ enabled: false, minMinutes: 60, maxMinutes: 180 })
  const configured = { ...old, profile: { ...old.profile, automaticWhisper: { enabled: true, minMinutes: 90, maxMinutes: 240 } } }
  expect(automaticWhisperSettings(parseState(configured, resolveLimits({})).profile)).toEqual(configured.profile.automaticWhisper)
  configured.profile.automaticWhisper.maxMinutes = 90
  expect(() => parseState(configured, resolveLimits({}))).toThrow()
  const broadcast = { ...old, profile: { ...old.profile, voiceBroadcast: true } }
  expect(parseState(broadcast, resolveLimits({})).profile.voiceBroadcast).toBe(true)
  expect(() => parseState({ ...old, profile: { ...old.profile, voiceBroadcast: 'yes' } }, resolveLimits({}))).toThrow()
})

it('serializes independent same-machine owners and rejects expired or backward-clock commits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-auto-lease-'))
  try {
    let now = 1000
    const dbPath = join(dir, 'avenlo-core.sqlite')
    const one = new AutomaticWhisperLease(dbPath, () => now)
    const two = new AutomaticWhisperLease(dbPath, () => now)
    const signal = new AbortController().signal
    const [a, b] = await Promise.all([one.acquire(signal, 3_600_000), two.acquire(signal, 3_600_000)])
    expect([a, b].filter(Boolean)).toHaveLength(1)
    const token = a ?? b!
    expect(await one.commit(token, signal, () => 'published')).toBe('published')
    now = 999
    expect(await two.acquire(signal, 3_600_000)).toBeNull()
    expect(await one.commit(token, signal, () => 'stale')).toBeNull()
    now = 121001
    expect(await two.acquire(signal, 3_600_000)).toBeNull()
    now = 3_601_000
    const replacement = await two.acquire(signal, 3_600_000)
    expect(replacement).not.toBeNull()
    expect(await one.commit(token, signal, () => 'stale')).toBeNull()
    expect(await two.commit(replacement!, signal, () => 'new')).toBe('new')
    one.close()
    two.close()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

it('permits one of two separate same-machine processes to acquire a lease', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-auto-process-'))
  try {
    const moduleUrl = new URL('../src/automatic-whisper-lease.ts', import.meta.url).href
    const script = `import { AutomaticWhisperLease } from ${JSON.stringify(moduleUrl)}; const lease = new AutomaticWhisperLease(process.argv[1], () => 1000); try { process.stdout.write((await lease.acquire(new AbortController().signal, 3600000)) ?? 'none') } finally { lease.close() }`
    const run = promisify(execFile)
    const args = ['--no-warnings', '--experimental-transform-types', '--input-type=module', '-e', script, join(dir, 'avenlo-core.sqlite')]
    const values = await Promise.all([run(process.execPath, args), run(process.execPath, args)])
    expect(values.filter(value => value.stdout !== 'none')).toHaveLength(1)
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})

it('fails closed when the shared lease record is malformed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'avenlo-auto-corrupt-'))
  try {
    const path = join(dir, 'avenlo-core.sqlite')
    const db = openPetCoreDb(path)
    db.withImmediateTx((tx) => {
      tx.prepare(
        `INSERT INTO pet_leases (lease_key, token, expires_at, payload_json)
         VALUES ('automatic-whisper', 'x', 2000, '{"token":"x"}')
         ON CONFLICT(lease_key) DO UPDATE SET payload_json = excluded.payload_json`,
      ).run()
    })
    db.close()
    const lease = new AutomaticWhisperLease(path, () => 1000)
    await expect(lease.acquire(new AbortController().signal, 3_600_000)).rejects.toThrow(/invalid whisper lease/)
    const publish = vi.fn()
    await expect(lease.commit('x', new AbortController().signal, publish)).rejects.toThrow(/invalid whisper lease/)
    expect(publish).not.toHaveBeenCalled()
    lease.close()
  } finally { closeAllPetCoreDbs(); await rm(dir, { recursive: true, force: true }) }
})
