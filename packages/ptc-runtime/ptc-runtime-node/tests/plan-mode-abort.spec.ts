import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, onTestFinished } from 'vitest'
import { mountRuntime } from './setup.ts'

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    try {
      await readFile(path)
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  throw new Error(`timed out waiting for ${path}`)
}

async function setup(mode: 'per-call' | 'persistent-in-memory' = 'per-call') {
  const root = await mkdtemp(join(homedir(), '.dsh-plan-ptc-'))
  const cwd = join(root, 'workspace')
  await mkdir(cwd)
  const ctx = new Context()
  onTestFinished(async () => { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) })
  const { fiber, runtime } = await mountRuntime(ctx, { executionMode: mode }, { mode: 'workspace-write', workspaceRoot: cwd })
  const session = ctx.sessions.create(SessionId(`plan-ptc-${mode}`), { meta: { cwd } })
  return { cwd, ctx, fiber, runtime, session }
}

const PROGRAM = `const fsp = await import('node:fs/promises')
await fsp.writeFile('started.txt', 'started')
await new Promise(resolve => setTimeout(resolve, 1500))
await fsp.writeFile('after-plan.txt', 'leaked')
'finished'`

it('aborts an in-flight per-call program when plan mode is committed', async () => {
  const { cwd, ctx, runtime, session } = await setup()
  const result = runtime.run(runtime.resolve({
    program: PROGRAM,
    bindings: [],
    sandboxPolicy: ctx.sandboxPolicy.resolve({ session }),
  }))
  await waitForFile(join(cwd, 'started.txt'))
  session.append('plan/mode', { active: true })
  const settled = await result
  expect(settled.error?.kind).toBe('abort')
  await expect(readFile(join(cwd, 'after-plan.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('leaves a program running when plan mode stays inactive', async () => {
  const { cwd, ctx, runtime, session } = await setup()
  const settled = await runtime.run(runtime.resolve({
    program: PROGRAM,
    bindings: [],
    sandboxPolicy: ctx.sandboxPolicy.resolve({ session }),
  }))
  expect(settled.error).toBeUndefined()
  expect(await readFile(join(cwd, 'after-plan.txt'), 'utf8')).toBe('leaked')
})

it('clears a retained kernel when plan mode is committed', async () => {
  const { cwd, ctx, runtime, session } = await setup('persistent-in-memory')
  const policy = ctx.sandboxPolicy.resolve({ session })
  const owner = {}
  const first = runtime.run(runtime.resolve({ program: 'var retained = 7; retained', bindings: [], stateOwner: owner, sandboxPolicy: policy }))
  expect((await first).value).toBe(7)
  const long = runtime.run(runtime.resolve({
    program: `await (await import('node:fs/promises')).writeFile('started.txt', 'started')
await new Promise(resolve => setTimeout(resolve, 1500))
var retained = typeof retained`,
    bindings: [],
    stateOwner: owner,
    sandboxPolicy: policy,
  }))
  await waitForFile(join(cwd, 'started.txt'))
  session.append('plan/mode', { active: true })
  expect((await long).error?.kind).toBe('abort')
  expect((await runtime.run(runtime.resolve({
    program: 'typeof retained',
    bindings: [],
    stateOwner: owner,
    sandboxPolicy: policy,
  }))).value).toBe('undefined')
})

it('ignores a committed inactive plan/mode value', async () => {
  const { cwd, ctx, runtime, session } = await setup()
  const settledPromise = runtime.run(runtime.resolve({
    program: PROGRAM,
    bindings: [],
    sandboxPolicy: ctx.sandboxPolicy.resolve({ session }),
  }))
  await waitForFile(join(cwd, 'started.txt'))
  session.append('plan/mode', { active: false })
  const settled = await settledPromise
  expect(settled.error).toBeUndefined()
  expect(await readFile(join(cwd, 'after-plan.txt'), 'utf8')).toBe('leaked')
})

it('aborts before process startup when plan mode commits first', async () => {
  const { cwd, ctx, runtime, session } = await setup()
  const settledPromise = runtime.run(runtime.resolve({
    program: PROGRAM,
    bindings: [],
    sandboxPolicy: ctx.sandboxPolicy.resolve({ session }),
  }))
  session.append('plan/mode', { active: true })
  expect((await settledPromise).error?.kind).toBe('abort')
  await expect(readFile(join(cwd, 'started.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('aborts only the Session whose plan mode committed', async () => {
  const { cwd, ctx, runtime, session } = await setup()
  const other = ctx.sessions.create(SessionId('plan-ptc-other'), { meta: { cwd } })
  const settledPromise = runtime.run(runtime.resolve({
    program: PROGRAM,
    bindings: [],
    sandboxPolicy: ctx.sandboxPolicy.resolve({ session }),
  }))
  await waitForFile(join(cwd, 'started.txt'))
  other.append('plan/mode', { active: true })
  const settled = await settledPromise
  expect(settled.error).toBeUndefined()
  expect(await readFile(join(cwd, 'after-plan.txt'), 'utf8')).toBe('leaked')
})

it('does not abort a live per-call run that carries no Session identity', async () => {
  const { cwd, ctx, runtime, session } = await setup()
  const settledPromise = runtime.run(runtime.resolve({
    program: PROGRAM,
    bindings: [],
    sandboxPolicy: ctx.sandboxPolicy.resolve(),
  }))
  await waitForFile(join(cwd, 'started.txt'))
  session.append('plan/mode', { active: true })
  const settled = await settledPromise
  expect(settled.error).toBeUndefined()
  expect(await readFile(join(cwd, 'after-plan.txt'), 'utf8')).toBe('leaked')
})

it('aborts only the retained Session whose plan mode committed', async () => {
  const { cwd, ctx, runtime, session } = await setup('persistent-in-memory')
  const other = ctx.sessions.create(SessionId('plan-ptc-other'), { meta: { cwd } })
  const first = runtime.run(runtime.resolve({
    program: PROGRAM,
    bindings: [],
    stateOwner: {},
    sandboxPolicy: ctx.sandboxPolicy.resolve({ session }),
  }))
  const second = runtime.run(runtime.resolve({
    program: PROGRAM,
    bindings: [],
    stateOwner: {},
    sandboxPolicy: ctx.sandboxPolicy.resolve({ session: other }),
  }))
  await waitForFile(join(cwd, 'started.txt'))
  other.append('plan/mode', { active: true })
  expect((await first).error).toBeUndefined()
  expect((await second).error?.kind).toBe('abort')
})

it('does not abort a live retained run that carries no Session identity', async () => {
  const { cwd, ctx, runtime, session } = await setup('persistent-in-memory')
  const settledPromise = runtime.run(runtime.resolve({
    program: PROGRAM,
    bindings: [],
    stateOwner: {},
    sandboxPolicy: ctx.sandboxPolicy.resolve(),
  }))
  await waitForFile(join(cwd, 'started.txt'))
  session.append('plan/mode', { active: true })
  const settled = await settledPromise
  expect(settled.error).toBeUndefined()
  expect(await readFile(join(cwd, 'after-plan.txt'), 'utf8')).toBe('leaked')
})

it('leaves an idle retained kernel untouched when plan mode commits', async () => {
  const { ctx, runtime, session } = await setup('persistent-in-memory')
  const policy = ctx.sandboxPolicy.resolve({ session })
  const owner = {}
  expect((await runtime.run(runtime.resolve({
    program: 'var retained = 7; retained',
    bindings: [],
    stateOwner: owner,
    sandboxPolicy: policy,
  }))).value).toBe(7)
  session.append('plan/mode', { active: true })
  // The observer is edge-triggered: only runs live at commit are aborted, and
  // plan-mode's tool guard — not this runtime — owns admission of later runs.
  expect((await runtime.run(runtime.resolve({
    program: 'retained',
    bindings: [],
    stateOwner: owner,
    sandboxPolicy: policy,
  }))).value).toBe(7)
})

it('discards a retained kernel when plan mode commits before startup', async () => {
  const { ctx, runtime, session } = await setup('persistent-in-memory')
  const policy = ctx.sandboxPolicy.resolve({ session })
  const owner = {}
  const pending = runtime.run(runtime.resolve({
    program: 'var retained = 7; retained',
    bindings: [],
    stateOwner: owner,
    sandboxPolicy: policy,
  }))
  session.append('plan/mode', { active: true })
  expect((await pending).error?.kind).toBe('abort')
  expect((await runtime.run(runtime.resolve({
    program: 'typeof retained',
    bindings: [],
    stateOwner: owner,
    sandboxPolicy: policy,
  }))).value).toBe('undefined')
})

it('stops observing plan mode after the runtime is disposed', async () => {
  const { ctx, fiber, session } = await setup()
  await fiber.dispose()
  expect(() => session.append('plan/mode', { active: true })).not.toThrow()
  expect(ctx.get('ptcRuntime')).toBeUndefined()
})
