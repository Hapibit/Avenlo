import { execFile } from 'node:child_process'
import { setImmediate } from 'node:timers/promises'
import { promisify } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import { runWorkflowGuest } from '../src/guest.ts'
import { WORKFLOW_GUEST_SOURCE } from '../src/guest-source.ts'
import type { WorkflowGuestHost, WorkflowProgress } from '../src/guest-types.ts'
import type { ChildResult, ChildStartRequest, WorkerInit, WorkerLimits } from '../src/types.ts'

function fixture(body: string, overrides: Partial<WorkflowGuestHost> = {}, limits: Partial<WorkerLimits> = {}) {
  const requests: ChildStartRequest[] = []
  const events: WorkflowProgress[] = []
  const disposed: number[] = []
  const init: WorkerInit = {
    meta: { name: 'guest-test', description: 'exercise workflow guest callbacks' },
    body,
    args: { prompt: 'answer this' },
    limits: { maxConcurrentAgents: 4, maxTotalAgents: 8, maxItemsPerCall: 8, syncTimeoutMs: 5000, ...limits },
  }
  const host: WorkflowGuestHost = {
    begin: async () => init,
    async startChild(request) {
      requests.push(request)
      return { callId: requests.length, childId: `child-${requests.length}` }
    },
    childResult: async ({ callId }) => ({ output: [{ type: 'text', text: requests[callId - 1]!.prompt }], stopReason: 'completed' }),
    async disposeChild({ callId }) { disposed.push(callId); return null },
    async progress(batch) { events.push(...batch); return null },
    ...overrides,
  }
  return { host, init, requests, events, disposed }
}

describe('workflow guest callbacks', () => {
  it('runs the six-global script API and forwards structured child options and progress', async () => {
    const test = fixture(`
      phase('Read')
      log('starting')
      return await agent(args.prompt, { label: 'Answer', provider: 'openai', model: 'small', schema: { type: 'object' } })
    `, { childResult: async () => ({ output: [], structured: { answer: 42 }, stopReason: 'completed' }) })
    await expect(runWorkflowGuest(test.host)).resolves.toEqual({ value: { answer: 42 }, stopReason: 'completed', agentsStarted: 1, agentActivity: { failed: 0, incomplete: 0 }, stageFailures: 0 })
    expect(test.requests).toEqual([{ prompt: 'answer this', provider: 'openai', model: 'small', schema: { type: 'object' } }])
    expect(test.events).toEqual([
      { type: 'phase', title: 'Read' },
      { type: 'log', message: 'starting' },
      { type: 'agent-start', info: { seq: 1, label: 'Answer', phase: 'Read', childId: 'child-1' } },
      { type: 'agent-end', info: { seq: 1, label: 'Answer', phase: 'Read', childId: 'child-1', outcome: 'completed' } },
    ])
    expect(test.disposed).toEqual([1])
  })

  it('keeps combinator functions inside the VM and maps ordinary stage failures to null', async () => {
    const { host } = fixture(`
      const first = await parallel([() => agent('a'), () => { throw new Error('ordinary') }, () => { throw { fatal: true } }])
      const second = await pipeline([1, 2, 3], (prev, item, index) => prev + item + index, value => { if (value === 5) throw 'skip'; return value * 2 })
      return { first, second }
    `)
    await expect(runWorkflowGuest(host)).resolves.toMatchObject({ value: { first: ['a', null, null], second: [4, null, 16] }, stopReason: 'completed', stageFailures: 3 })
  })

  it('reports zero stage failures instead of omitting the observation', async () => {
    const { host } = fixture('return await parallel([() => 1])')
    await expect(runWorkflowGuest(host)).resolves.toMatchObject({ stopReason: 'completed', stageFailures: 0 })
  })

  it('reports ordinary stage failures even when the script filters every null result', async () => {
    const { host } = fixture(`
      const rows = await pipeline([1, 2], value => {
        if (value === 2) throw new Error('second failed')
        return value
      })
      return rows.filter(row => row !== null)
    `)
    await expect(runWorkflowGuest(host)).resolves.toMatchObject({
      value: [1],
      stopReason: 'completed',
      agentActivity: { failed: 0, incomplete: 0 },
      stageFailures: 1,
    })
  })

  it('does not expose ambient Node globals and maps a missing return to null', async () => {
    const test = fixture('log([typeof process, typeof setTimeout, typeof fetch].join(","))')
    await expect(runWorkflowGuest(test.host)).resolves.toEqual({ value: null, stopReason: 'completed', agentsStarted: 0, agentActivity: { failed: 0, incomplete: 0 }, stageFailures: 0 })
    expect(test.events).toEqual([{ type: 'log', message: 'undefined,undefined,undefined' }])
  })

  it.each([
    ['return 42', 'completed'],
    ['throw new Error("body failed")', 'error'],
  ])('waits for progress before publishing script settlement: %s', async (settlement, stopReason) => {
    const entered = Promise.withResolvers<undefined>()
    const delivered = Promise.withResolvers<null>()
    onTestFinished(() => { delivered.resolve(null) })
    const test = fixture(`log("last"); ${settlement}`, { progress: () => { entered.resolve(undefined); return delivered.promise } })
    let finished = false
    const active = runWorkflowGuest(test.host).then((result) => { finished = true; return result })
    await entered.promise
    expect(finished).toBe(false)
    delivered.resolve(null)
    await expect(active).resolves.toMatchObject({ stopReason })
  })

  it('retains a progress failure that arrives before script completion', async () => {
    const { host } = fixture('log("progress"); await agent("work"); return 42', {
      progress: async () => { throw new Error('progress delivery failed') },
    })
    const result = await runWorkflowGuest(host)
    expect(result).toMatchObject({ value: null, stopReason: 'error', agentsStarted: 1, agentActivity: { failed: 0, incomplete: 0 } })
    expect(result.error).toContain('progress delivery failed')
  })

  it('coalesces a synchronous progress burst while one acknowledgement is pending', async () => {
    const first = Promise.withResolvers<undefined>()
    const second = Promise.withResolvers<undefined>()
    const firstAck = Promise.withResolvers<null>()
    const secondAck = Promise.withResolvers<null>()
    const batches: WorkflowProgress[][] = []
    let pending = 0
    let peak = 0
    const test = fixture('for (let index = 0; index < 200; index++) log(String(index)); return "done"', {
      async progress(events) {
        batches.push(events)
        peak = Math.max(peak, ++pending)
        const firstBatch = batches.length === 1
        if (firstBatch) first.resolve(undefined)
        else second.resolve(undefined)
        await (firstBatch ? firstAck.promise : secondAck.promise)
        pending -= 1
        return null
      },
    })
    let settled = false
    const active = runWorkflowGuest(test.host).then((result) => { settled = true; return result })
    onTestFinished(async () => { firstAck.resolve(null); secondAck.resolve(null); await active })
    await first.promise
    expect(batches).toHaveLength(1)
    expect(batches[0]).toEqual([{ type: 'log', message: '0' }])
    firstAck.resolve(null)
    await second.promise
    expect(batches).toHaveLength(2)
    expect(batches[1]).toEqual(Array.from({ length: 199 }, (_, index) => ({ type: 'log', message: String(index + 1) })))
    expect(peak).toBe(1)
    await setImmediate()
    expect(settled).toBe(false)
    secondAck.resolve(null)
    await expect(active).resolves.toMatchObject({ value: 'done', stopReason: 'completed' })
  })

  it('reports a rejected batch and stops dispatching its queued progress', async () => {
    const entered = Promise.withResolvers<undefined>()
    const acknowledgement = Promise.withResolvers<null>()
    const batches: WorkflowProgress[][] = []
    const test = fixture('for (let index = 0; index < 200; index++) log(String(index)); return "done"', {
      progress(events) {
        batches.push(events)
        entered.resolve(undefined)
        return acknowledgement.promise
      },
    })
    const active = runWorkflowGuest(test.host)
    onTestFinished(async () => { acknowledgement.resolve(null); await active })
    await entered.promise
    acknowledgement.reject(new Error('progress batch rejected'))
    const result = await active
    expect(result).toMatchObject({ value: null, stopReason: 'error' })
    expect(result.error).toContain('progress batch rejected')
    expect(batches).toEqual([[{ type: 'log', message: '0' }]])
  })

  it('delivers queued child lifecycle events before disposing the published child', async () => {
    const firstAck = Promise.withResolvers<null>()
    const events: WorkflowProgress[] = []
    let batches = 0
    const test = fixture('log("hold"); return await agent("work")', {
      async progress(batch) {
        events.push(...batch)
        if (++batches === 1) await firstAck.promise
        return null
      },
    })
    const active = runWorkflowGuest(test.host)
    onTestFinished(async () => { firstAck.resolve(null); await active })
    // All child callbacks are fulfilled promises; the next turn drains their microtasks.
    await setImmediate()
    expect(test.requests).toHaveLength(1)
    expect(test.disposed).toEqual([])
    expect(events).toEqual([{ type: 'log', message: 'hold' }])
    firstAck.resolve(null)
    await expect(active).resolves.toMatchObject({ value: 'work', stopReason: 'completed' })
    expect(events.map(event => event.type)).toEqual(['log', 'agent-start', 'agent-end'])
    expect(test.disposed).toEqual([1])
  })

  it('reports initialization failure before any child or progress call', async () => {
    const test = fixture('return 42', { begin: async () => { throw new Error('run already cancelled') } })
    await expect(runWorkflowGuest(test.host)).rejects.toThrow('run already cancelled')
    expect(test.requests).toEqual([])
    expect(test.events).toEqual([])
  })

  it('rejects a body that does not parse, including TypeScript-only syntax', async () => {
    for (const body of ['return (((', 'const value: number = 1; return value']) {
      await expect(runWorkflowGuest(fixture(body).host)).rejects.toThrow('workflow script does not parse')
    }
  })

  it('ends an initial synchronous loop at the VM timeout after emitting its progress', async () => {
    const test = fixture('log("before loop"); while (true) {}', {}, { syncTimeoutMs: 20 })
    const result = await runWorkflowGuest(test.host)
    expect(result.stopReason).toBe('error')
    expect(result.error).toContain('Script execution timed out')
    expect(test.events).toEqual([{ type: 'log', message: 'before loop' }])
  })

  it('rejects non-JSON completion values with the workflow diagnostic', async () => {
    const result = await runWorkflowGuest(fixture('return { date: new Date(0) }').host)
    expect(result.stopReason).toBe('error')
    expect(result.error).toContain("the workflow's return value is not plain JSON data")
  })

  it('loads the shipped generated module from a data URL and retains fresh VM state per run', async () => {
    const guest = await import(`data:text/javascript,${encodeURIComponent(WORKFLOW_GUEST_SOURCE)}`) as { runWorkflowGuest: typeof runWorkflowGuest }
    const test = fixture('globalThis.count = (globalThis.count ?? 0) + 1; return await agent(String(globalThis.count))')
    await expect(guest.runWorkflowGuest(test.host)).resolves.toMatchObject({ value: '1', stopReason: 'completed' })
    await expect(guest.runWorkflowGuest(test.host)).resolves.toMatchObject({ value: '1', stopReason: 'completed' })
  })

  it('names generated helper frames without exposing the encoded guest module in errors', async () => {
    // Vitest replaces stack formatting; plain Node must honor the guest's sourceURL.
    const active = promisify(execFile)(process.execPath, ['--input-type=module', '--eval', `
      let source = ''
      for await (const chunk of process.stdin) source += chunk
      const { runWorkflowGuest } = await import('data:text/javascript,' + encodeURIComponent(source))
      const result = await runWorkflowGuest({
        begin: async () => ({
          meta: { name: 'helper-error', description: 'helper error stack' },
          body: 'return await parallel([1])',
          limits: { maxConcurrentAgents: 1, maxTotalAgents: 1, maxItemsPerCall: 1, syncTimeoutMs: 5000 },
        }),
      })
      process.stdout.write(JSON.stringify(result))
    `], { encoding: 'utf8', timeout: 30_000 })
    onTestFinished(async () => { active.child.kill(); await active.catch(() => {}) })
    active.child.stdin!.end(WORKFLOW_GUEST_SOURCE)
    const { stdout } = await active
    const result = JSON.parse(stdout) as { stopReason: string; error: string }
    expect(result.stopReason).toBe('error')
    expect(result.error.includes('dsh-workflow-guest.js:')).toBe(true)
    expect(result.error.includes('data:text/javascript')).toBe(false)
  })

  it('contains a delayed child-result chain in a strict plain Node process', async () => {
    const active = promisify(execFile)(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '--eval', `
      let source = ''
      for await (const chunk of process.stdin) source += chunk
      const { runWorkflowGuest } = await import('data:text/javascript,' + encodeURIComponent(source))
      const getterStarts = []
      const denied = await runWorkflowGuest({
        begin: async () => ({
          meta: { name: 'late-getter', description: 'deny late delegation' },
          body: 'return { get answer() { Promise.resolve().then(() => agent("late")); return 42 } }',
          limits: { maxConcurrentAgents: 2, maxTotalAgents: 2, maxItemsPerCall: 2, syncTimeoutMs: 5000 },
        }),
        startChild: async ({ prompt }) => { getterStarts.push(prompt); return { callId: 1, childId: 'unexpected' } },
        childResult: async () => ({ output: [], stopReason: 'completed' }),
        disposeChild: async () => null,
        progress: async () => null,
      })
      const child = Promise.withResolvers()
      const starts = []
      const result = await runWorkflowGuest({
        begin: async () => ({
          meta: { name: 'late-child-chain', description: 'deny late delegation' },
          body: 'agent("first").then(() => agent("late")); return "done"',
          limits: { maxConcurrentAgents: 2, maxTotalAgents: 2, maxItemsPerCall: 2, syncTimeoutMs: 5000 },
        }),
        startChild: async ({ prompt }) => { starts.push(prompt); return { callId: starts.length, childId: String(starts.length) } },
        childResult: () => child.promise,
        disposeChild: async () => null,
        progress: async () => null,
      })
      child.resolve({ output: [], stopReason: 'completed' })
      await new Promise(resolve => setImmediate(resolve))
      process.stdout.write(JSON.stringify({ denied, getterStarts, result, starts }))
    `], { encoding: 'utf8', timeout: 30_000 })
    onTestFinished(async () => { active.child.kill(); await active.catch(() => {}) })
    active.child.stdin!.end(WORKFLOW_GUEST_SOURCE)
    const { stdout } = await active
    const observed = JSON.parse(stdout) as {
      denied: { stopReason: string; error?: string }
      getterStarts: string[]
      result: { stopReason: string; agentActivity: { incomplete: number } }
      starts: string[]
    }
    expect(observed.denied.stopReason).toBe('error')
    expect(observed.denied.error).toContain('agent() cannot start after workflow result materialization')
    expect(observed.getterStarts).toEqual([])
    expect(observed.result).toMatchObject({ stopReason: 'completed', agentActivity: { incomplete: 1 } })
    expect(observed.starts).toEqual(['first'])
  })
})

describe('workflow child results', () => {
  it.each([
    ['failed child', { output: [], stopReason: 'error' }],
    ['missing structured value', { output: [], stopReason: 'completed' }],
  ] as const)('returns null for a %s and disposes its child', async (_name, result) => {
    const test = fixture('return await agent("work", {schema: {type: "object"}})', { childResult: async () => ({ ...result, output: [] }) })
    await expect(runWorkflowGuest(test.host)).resolves.toMatchObject({ value: null, stopReason: 'completed', agentsStarted: 1, agentActivity: { failed: 1, incomplete: 0 } })
    expect(test.events.at(-1)).toMatchObject({ type: 'agent-end', info: { outcome: 'failed' } })
    expect(test.disposed).toEqual([1])
  })

  it('reports a failed child even when the script handles its null result', async () => {
    const test = fixture('const value = await agent("work"); return value === null ? "handled" : value', {
      childResult: async () => ({ output: [], stopReason: 'error' }),
    })
    await expect(runWorkflowGuest(test.host)).resolves.toMatchObject({
      value: 'handled', stopReason: 'completed', agentActivity: { failed: 1, incomplete: 0 },
    })
  })

  it.each([
    ['returns', 'return "done"', 'completed', 'done'],
    ['throws', 'throw new Error("script failed")', 'error', null],
  ] as const)('counts starting and queued calls when the script %s', async (_name, ending, stopReason, value) => {
    const release = Promise.withResolvers<undefined>()
    const disposed = Promise.withResolvers<undefined>()
    let starts = 0
    let disposals = 0
    const test = fixture(`agent("starting"); agent("queued"); ${ending}`, {
      async startChild() {
        const callId = ++starts
        if (callId === 1) await release.promise
        return { callId, childId: `child-${callId}` }
      },
      childResult: async () => ({ output: [], stopReason: 'completed' }),
      async disposeChild() {
        if (++disposals === 2) disposed.resolve(undefined)
        return null
      },
    }, { maxConcurrentAgents: 1 })
    onTestFinished(async () => { release.resolve(undefined); await disposed.promise })
    const result = await runWorkflowGuest(test.host)
    expect(result).toMatchObject({ value, stopReason, agentsStarted: 2, agentActivity: { failed: 0, incomplete: 2 } })
    expect(starts).toBe(1)
    release.resolve(undefined)
    await disposed.promise
    expect(result.agentActivity).toEqual({ failed: 0, incomplete: 2 })
  })

  it.each([
    ['returns', 'return 42', 'completed', { answer: 42 }],
    ['throws', 'throw new Error("accessor failed")', 'error', null],
  ] as const)('captures accepted calls when a returned value accessor %s', async (_name, ending, stopReason, value) => {
    const release = Promise.withResolvers<undefined>()
    const disposed = Promise.withResolvers<undefined>()
    let started = false
    const test = fixture(`return { get answer() { agent("late"); ${ending} } }`, {
      async startChild() { started = true; await release.promise; return { callId: 1, childId: 'late-child' } },
      childResult: async () => ({ output: [], stopReason: 'completed' }),
      async disposeChild() { disposed.resolve(undefined); return null },
    })
    onTestFinished(async () => { release.resolve(undefined); if (started) await disposed.promise })
    const result = await runWorkflowGuest(test.host)
    expect(result).toMatchObject({ value, stopReason, agentsStarted: 1, agentActivity: { failed: 0, incomplete: 1 } })
    release.resolve(undefined)
    await disposed.promise
  })

  it('does not count an invalid call made by a returned value accessor', async () => {
    const test = fixture('return { get answer() { agent(1); return 42 } }')
    await expect(runWorkflowGuest(test.host)).resolves.toMatchObject({
      value: { answer: 42 }, stopReason: 'completed', agentsStarted: 0, agentActivity: { failed: 0, incomplete: 0 },
    })
  })

  it.each([
    ['one', 'Promise.resolve().then(() => agent("late"))'],
    ['nested', 'let task = Promise.resolve(); for (let i = 0; i < 25; i++) task = task.then(() => null); task.then(() => agent("late"))'],
  ])('rejects a post-materialization %s microtask chain without starting a child', async (_name, expression) => {
    const test = fixture(`return { get answer() { ${expression}; return 42 } }`)
    const result = await runWorkflowGuest(test.host)
    await setImmediate()
    expect(test.requests).toEqual([])
    expect(result.stopReason).toBe('error')
    expect(result.error).toContain('agent() cannot start after workflow result materialization')
  })

  it('rejects a new agent call chained from an already accepted child result', async () => {
    const child = Promise.withResolvers<ChildResult>()
    const reported = Promise.withResolvers<string>()
    const test = fixture('agent("first").then(() => agent("late")).then(value => log(value === null ? "denied" : "unexpected")); return "done"', {
      childResult: () => child.promise,
      async progress(events) {
        for (const event of events) if (event.type === 'log') reported.resolve(event.message)
        return null
      },
    })
    onTestFinished(() => { child.resolve({ output: [], stopReason: 'completed' }); reported.resolve('cleanup') })
    const result = await runWorkflowGuest(test.host)
    expect(result).toMatchObject({ stopReason: 'completed', value: 'done', agentsStarted: 1, agentActivity: { failed: 0, incomplete: 1 } })
    child.resolve({ output: [{ type: 'text', text: 'first done' }], stopReason: 'completed' })
    expect(await reported.promise).toBe('denied')
    expect(test.requests.map(request => request.prompt)).toEqual(['first'])
  })

  it('counts a failed child as incomplete while its cleanup is pending', async () => {
    const disposing = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const disposed = Promise.withResolvers<undefined>()
    const test = fixture('agent("failed"); return await agent("kept")', {
      async childResult({ callId }) {
        if (callId === 1) return { output: [], stopReason: 'error' }
        await disposing.promise
        return { output: [{ type: 'text', text: 'kept result' }], stopReason: 'completed' }
      },
      async disposeChild({ callId }) {
        if (callId === 1) {
          disposing.resolve(undefined)
          await release.promise
          disposed.resolve(undefined)
        }
        return null
      },
    })
    onTestFinished(async () => { release.resolve(undefined); await disposed.promise })
    const result = await runWorkflowGuest(test.host)
    expect(result).toMatchObject({ value: 'kept result', stopReason: 'completed', agentActivity: { failed: 1, incomplete: 1 } })
    release.resolve(undefined)
    await disposed.promise
    expect(result.agentActivity).toEqual({ failed: 1, incomplete: 1 })
  })

  it('reports an observed child-start failure even when the script catches it', async () => {
    const test = fixture('try { await agent("work") } catch { return "handled" }', {
      startChild: async () => { throw new Error('provider unavailable') },
    })
    await expect(runWorkflowGuest(test.host)).resolves.toMatchObject({
      value: 'handled', stopReason: 'completed', agentActivity: { failed: 1, incomplete: 0 },
    })
  })

  it.each(['completed', 'error'] as const)('counts a child and cleanup failure once when its result is %s', async (stopReason) => {
    const test = fixture('try { await agent("work") } catch { return "handled" }', {
      childResult: async () => ({ output: [], stopReason }),
      disposeChild: async () => { throw new Error('cleanup failed') },
    })
    await expect(runWorkflowGuest(test.host)).resolves.toMatchObject({
      value: 'handled', stopReason: 'completed', agentsStarted: 1, agentActivity: { failed: 1, incomplete: 0 },
    })
  })

  it('cleans up and counts a child when its start observer throws', async () => {
    const test = fixture('try { await agent("work") } catch { return "handled" }', {
      progress: (events) => {
        if (events.some(event => event.type === 'agent-start')) throw new Error('start observer failed')
        return Promise.resolve(null)
      },
    })
    const result = await runWorkflowGuest(test.host)
    expect(result).toMatchObject({
      value: 'handled', stopReason: 'completed', agentsStarted: 1, agentActivity: { failed: 1, incomplete: 0 },
    })
    expect(test.disposed).toEqual([1])
  })

  it('does not count invalid or over-limit calls that were never admitted', async () => {
    const invalid = fixture('try { await agent(1) } catch {} return "handled"')
    await expect(runWorkflowGuest(invalid.host)).resolves.toMatchObject({
      value: 'handled', stopReason: 'completed', agentsStarted: 0, agentActivity: { failed: 0, incomplete: 0 },
    })
    const capped = fixture('await agent("first"); try { await agent("second") } catch {} return "handled"', {}, { maxTotalAgents: 1 })
    await expect(runWorkflowGuest(capped.host)).resolves.toMatchObject({
      value: 'handled', stopReason: 'completed', agentsStarted: 1, agentActivity: { failed: 0, incomplete: 0 },
    })
  })

  it('returns text blocks and derives a short first-line label unless options override it', async () => {
    const long = 'x'.repeat(70)
    const test = fixture(`phase('default'); await agent(${JSON.stringify(`${long}\nsecond line`)}); return await agent('short', {phase: 'override'})`, {
      childResult: async () => ({ output: [{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: 'b' }], stopReason: 'completed' }),
    })
    await expect(runWorkflowGuest(test.host)).resolves.toMatchObject({ value: 'ab', stopReason: 'completed' })
    expect(test.events.filter(event => event.type === 'agent-start')).toMatchObject([
      { info: { label: `${'x'.repeat(47)}…`, phase: 'default' } },
      { info: { label: 'short', phase: 'override' } },
    ])
  })

  it('propagates child-start infrastructure failure through a combinator', async () => {
    const test = fixture('return await parallel([() => agent("work")])', {
      startChild: async () => { throw new Error('provider unavailable') },
    })
    const result = await runWorkflowGuest(test.host)
    expect(result.stopReason).toBe('error')
    expect(result.error).toContain('agent() could not start a child')
    expect(result.agentActivity).toEqual({ failed: 1, incomplete: 0 })
    expect(test.events).toEqual([])
  })

  it('pairs and disposes a child whose result rejects, preserving a fatal pipeline failure', async () => {
    const test = fixture('return await pipeline([1], () => agent("work"))', {
      childResult: async () => { throw new Error('provider result failed') },
    })
    const result = await runWorkflowGuest(test.host)
    expect(result.stopReason).toBe('error')
    expect(result.error).toContain('child agent run failed')
    expect(result.agentActivity).toEqual({ failed: 1, incomplete: 0 })
    expect(test.events.at(-1)).toMatchObject({ type: 'agent-end', info: { outcome: 'failed' } })
    expect(test.disposed).toEqual([1])
  })

  it('contains the rejection of an agent() promise the script dropped', async () => {
    const droppedDisposed = Promise.withResolvers<undefined>()
    onTestFinished(() => { droppedDisposed.resolve(undefined) })
    const test = fixture('agent("dropped"); return await agent("kept")', {
      async childResult({ callId }) {
        if (callId === 1) throw new Error('dropped child failed')
        await droppedDisposed.promise
        return { output: [{ type: 'text', text: 'kept result' }], stopReason: 'completed' }
      },
      async disposeChild({ callId }) {
        if (callId === 1) droppedDisposed.resolve(undefined)
        return null
      },
    })
    await expect(runWorkflowGuest(test.host)).resolves.toMatchObject({ value: 'kept result', stopReason: 'completed' })
    expect(test.events).toContainEqual({
      type: 'agent-end', info: { seq: 1, label: 'dropped', childId: 'child-1', outcome: 'failed' },
    })
  })

  it('admits queued child calls in FIFO order after each previous child finishes', async () => {
    const starts = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()]
    const results = [Promise.withResolvers<ChildResult>(), Promise.withResolvers<ChildResult>(), Promise.withResolvers<ChildResult>()]
    onTestFinished(() => { for (const result of results) result.resolve({ output: [], stopReason: 'cancelled' }) })
    const test = fixture('return await parallel([() => agent("one"), () => agent("two"), () => agent("three")])', {}, { maxConcurrentAgents: 1 })
    const startChild = test.host.startChild.bind(test.host)
    test.host.startChild = async (request) => {
      const child = await startChild(request)
      starts[child.callId - 1]!.resolve(undefined)
      return child
    }
    test.host.childResult = ({ callId }) => results[callId - 1]!.promise
    const active = runWorkflowGuest(test.host)
    for (let index = 0; index < results.length; index++) {
      await starts[index]!.promise
      expect(test.requests).toHaveLength(index + 1)
      results[index]!.resolve({ output: [{ type: 'text', text: String(index) }], stopReason: 'completed' })
    }
    await expect(active).resolves.toMatchObject({ value: ['0', '1', '2'], stopReason: 'completed' })
    expect(test.requests.map(request => request.prompt)).toEqual(['one', 'two', 'three'])
  })
})

describe('workflow script validation', () => {
  it.each([
    ['return await agent(1)', 'non-empty prompt'],
    ['return await agent("x", new Date())', 'options must be plain JSON'],
    ['return await agent("x", [])', 'options must be an object'],
    ['return await agent("x", {effort: "high"})', 'deferred and not supported'],
    ['return await agent("x", {unknown: true})', 'not recognized'],
    ['return await agent("x", {label: 1})', 'must be a string'],
    ['return await agent("x", {schema: {type: "object", pattern: "x"}})', 'outside the supported subset'],
    ['return await parallel(1)', 'requires an array'],
    ['return await parallel([1])', 'not a function'],
    ['return await parallel([() => agent("x", {unknown: true})])', 'not recognized'],
    ['return await pipeline(1, () => 1)', 'requires an items array'],
    ['return await pipeline([])', 'requires at least one stage'],
    ['return await pipeline([], 1)', 'not a function'],
    ['phase(1)', 'non-empty title'],
    ['log(1)', 'message string'],
  ])('rejects invalid script calls: %s', async (body, message) => {
    const result = await runWorkflowGuest(fixture(body).host)
    expect(result.stopReason).toBe('error')
    expect(result.error).toContain(message)
  })

  it('applies the ordinary total-child and per-combinator item limits', async () => {
    const total = await runWorkflowGuest(fixture('await agent("one"); return await agent("two")', {}, { maxTotalAgents: 1 }).host)
    expect(total.stopReason).toBe('error')
    expect(total.error).toContain('total agent cap (1)')
    for (const body of ['return await parallel([() => 1, () => 2])', 'return await pipeline([1, 2], value => value)']) {
      const result = await runWorkflowGuest(fixture(body, {}, { maxItemsPerCall: 1 }).host)
      expect(result.stopReason).toBe('error')
      expect(result.error).toContain('per-call cap (1)')
    }
  })
})
