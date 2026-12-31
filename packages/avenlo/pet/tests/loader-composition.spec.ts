import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import { openPetCoreDb } from '../src/core-db-client.ts'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const moduleUrl = (path: string) => new URL(path, import.meta.url).href
const adapter = String.raw`
import assert from 'node:assert/strict'
import { LlmAdapter, ToolCallId } from __LLM__
export const name = 'pet-fixture-model'
export const inject = ['llm']
class Adapter extends LlmAdapter {
  calls = new Map()
  resolveModel(provider, model) { return Promise.resolve({ provider, id:model, name:model, context:{contextWindow:128000} }) }
  async *stream(request) {
    const message = request.messages.findLast(item => item.role === 'user' && item.source?.kind === 'avenlo-pet')
    const id = message?.source.requestId
    assert.equal(typeof id, 'string')
    const state = request.messages.map(item => item.content?.map(part => part.type === 'text' ? part.text : '').join('') ?? '').join('\n')
    assert(state.includes('avenlo-pet') && state.includes('fish'), 'own domain must enter actual model context')
    assert(request.tools.some(tool => tool.name === 'avenlo_pet_action'))
    const count = this.calls.get(id) ?? 0; this.calls.set(id, count + 1)
    if (count === 0) {
      yield {type:'block-start',index:0,blockType:'tool-call'}
      yield {type:'block-end',index:0,block:{type:'tool-call',id:ToolCallId('pet-action-'+id),name:'avenlo_pet_action',arguments:JSON.stringify({name:'招手',appearance_revision:1})}}
      yield {type:'finish',reason:{kind:'tool-calls'}}
    } else {
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'block-end',index:0,block:{type:'text',text:'合成动作回执'}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
}
export function apply(ctx) { ctx.llm.registerAdapter(['pet-fixture-model'],new Adapter()) }
`.replace('__LLM__', JSON.stringify(moduleUrl('../../../llm/llm/src/index.ts')))
const driver = String.raw`
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bootProductionProfile } from __PROFILE__
import { openPetCoreDb, runSerializedForPetDb } from __CORE_DB__
assert.equal(process.env.DSH_HOME,join(process.cwd(),'.dsh'))
assert.equal(process.env.DSH_AGENTS_HOME,join(process.cwd(),'.agents'))
const ctx = await bootProductionProfile({ binName:'pet-loader',profile:'headless',overlayPaths:[process.argv[2]] })
const control = new AbortController(), signal = control.signal
const rootAgents = () => ctx.agents.list().filter(a => a.session.header.origin !== 'subagent')
const createChatRoot = async (sessionId = 'main') => {
  const handle = await ctx.agents.create({
    sessionId,
    agentOptions: { provider: 'pet-fixture-model', model: 'pet-fixture-model' },
    meta: { cwd: process.cwd(), agentPreset: 'chat' },
  })
  return handle
}
let stream
try {
  const stdHandle = await ctx.agents.create({
    sessionId: 'pet-standard-check',
    agentOptions: { provider: 'pet-fixture-model', model: 'pet-fixture-model' },
    meta: { cwd: process.cwd(), agentPreset: 'standard' },
  })
  const minHandle = await ctx.agents.create({
    sessionId: 'pet-minimal-check',
    agentOptions: { provider: 'pet-fixture-model', model: 'pet-fixture-model' },
    meta: { cwd: process.cwd(), agentPreset: 'minimal' },
  })
  const superHandle = await ctx.agents.create({
    sessionId: 'pet-super-agent-check',
    agentOptions: { provider: 'pet-fixture-model', model: 'pet-fixture-model' },
    meta: { cwd: process.cwd(), agentPreset: 'super-agent' },
  })
  try {
    assert.equal(stdHandle.agent.ctx.tools.get('avenlo_pet_action', stdHandle.agent), undefined, 'standard preset must never receive pet tools')
    assert.equal(minHandle.agent.ctx.tools.get('avenlo_pet_action', minHandle.agent), undefined, 'minimal preset must never receive pet tools')
    assert.equal(superHandle.agent.ctx.tools.get('avenlo_pet_action', superHandle.agent), undefined, 'idle super-agent without an enabled ready pet must omit pet tools')
  } finally {
    await superHandle.dispose()
    await minHandle.dispose()
    await stdHandle.dispose()
  }
  const mainHandle = await createChatRoot('main')
  const agent = mainHandle.agent; await agent.whenIdle()
  const invoke = principal => ({request:{namespace:'avenloPet',method:'watch',args:{}},service:'avenloPetUi',peer:{id:'pet-owner',ctx,principal,interactions:'none',signal,dispose:async()=>{}},signal,uplink:()=>({[Symbol.asyncIterator]:()=>({next:async()=>({done:true,value:undefined})})})})
  const owner=ctx.extend({invocation:invoke({kind:'owner'})}).avenloPetUi
  const guest=ctx.extend({invocation:invoke({kind:'fixture-guest'})}).avenloPetUi
  await assert.rejects(guest.configure({enabled:true},0,signal),/owner|拥有者/)
  stream=owner.watch(signal)[Symbol.asyncIterator]()
  let view=(await stream.next()).value
  assert.equal(view.appearance,null)
  view=await owner.importAppearance(JSON.stringify({id:'fish',version:'1',actions:[{name:'静止',file:'idle.webm',role:'idle'},{name:'招手',file:'wave.webm',role:'action'}]}),['idle.webm','wave.webm'].map(path=>({path,dataBase64:Buffer.from('fixture-'+path).toString('base64')})),view.revision,signal)
  assert.equal(view.appearance,null); assert.equal(view.pendingAppearance.id,'fish')
  view=await owner.confirmAppearance(view.pendingAppearance.requestId,true,'',signal)
  view=await owner.configure({enabled:true},view.revision,signal)
  view=owner.rendererReady(agent.session.id,view.renderer.generation,signal)
  const activeSuperHandle = await ctx.agents.create({
    sessionId: 'pet-super-agent-active-check',
    agentOptions: { provider: 'pet-fixture-model', model: 'pet-fixture-model' },
    meta: { cwd: process.cwd(), agentPreset: 'super-agent' },
  })
  try {
    assert.notEqual(activeSuperHandle.agent.ctx.tools.get('avenlo_pet_action', activeSuperHandle.agent), undefined, 'super-agent created with an enabled ready pet must receive pet tools')
  } finally {
    await activeSuperHandle.dispose()
  }
  const renderer=(async()=>{for await(const frame of owner.watch(signal)){if(frame.command?.status==='accepted' && frame.command.cancelRequestedAt===undefined){owner.report({...frame.command,status:'playing'},signal);owner.report({...frame.command,status:'ended'},signal);return}}})()
  const before=agent.session.snapshotEvents().length
  const receipt=await owner.sendInput(agent.session.id,'请桌宠招手','input-1',signal)
  assert.equal(receipt.queued,true)
  await agent.whenIdle(); await renderer
  const events=agent.session.snapshotEvents().slice(before)
  assert(events.some(e=>e.type==='user/message' && e.data.source.kind==='avenlo-pet' && e.data.source.requestId==='input-1'))
  assert(!events.some(e=>e.type==='user/message' && e.data.source.kind==='user'))
  assert(events.some(e=>e.type==='tool/call' && e.data.name==='avenlo_pet_action'))
  const results=events.filter(e=>e.type==='tool/result'); assert(results.some(e=>e.data.message.isError===false && JSON.stringify(e).includes('ended')))
  assert.equal(rootAgents().length,1)
  const fiber=[...ctx.loader.entries()].find(e=>e.options.id==='avenlo-pet-fixture')?.fiber
  assert(fiber)
  const domain=fiber.ctx.pluginState.register('avenlo-pet',{scope:{kind:'global'},maxBytes:16384,rootsOnly:true})
  const initialDomain=domain.read()
  assert.equal(initialDomain.pets.length,1); assert.equal(initialDomain.pets[0].petId,'avenlo-pet')
  assert.equal(initialDomain.pets[0].appearance.id,'fish')
  assert(!JSON.stringify(initialDomain).includes('招手'),'full action catalogs must not be copied into global state')
  const added=await owner.addPet('avenlo-pet','第二只',0,signal)
  assert.equal(domain.read().pets.length,2)
  assert(domain.read().pets.some(pet=>pet.petId===added.petId && pet.name==='第二只'))
  await owner.removePet(added.petId,added.collection.revision,signal)
  assert.equal(domain.read().pets.length,1)
  assert(!domain.read().pets.some(pet=>pet.petId===added.petId))
  const child=await ctx.agents.create({sessionId:'pet-child',meta:{parentSession:agent.session.id,origin:'subagent',agentPreset:'chat'},agentOptions:{provider:'pet-fixture-model',model:'pet-fixture-model'}})
  try { assert.equal(child.agent.ctx.tools.get('avenlo_pet_action',child.agent),undefined); await assert.rejects(owner.sendInput(child.agent.session.id,'x','child',signal),/root|session|主会话/) } finally {await child.dispose()}
  const dbPath=join(process.env.DSH_HOME,'avenlo','avenlo-core.sqlite')
  const readPetPayload=()=>{const db=openPetCoreDb(dbPath);try{return db.withRead((_db,p)=>{const row=p('SELECT payload_json FROM pet_state WHERE singleton = 1').get();return typeof row?.payload_json==='string'?row.payload_json:undefined},undefined)}finally{db.close()}}
  const previousBytes=readPetPayload(); assert.equal(typeof previousBytes,'string')
  const disk=JSON.parse(previousBytes)
  assert.equal(disk.format,2); assert.equal(disk.pets['avenlo-pet'].format,1); assert.equal(disk.pets['avenlo-pet'].boundSessionId,null); assert.equal(disk.pets['avenlo-pet'].appearance.id,'fish')
  let acquired,release
  const acquiredGate=new Promise(resolve=>{acquired=resolve}),releaseGate=new Promise(resolve=>{release=resolve})
  const lock=runSerializedForPetDb(dbPath,undefined,async()=>{acquired();await releaseGate})
  await acquiredGate
  const pending=owner.configure({placement:{x:12,y:34,width:200,height:200}},view.revision,signal)
  const outcome=pending.then(()=>({applied:true}),error=>({error:String(error)}))
  try {
    await fiber.dispose()
    const result=await outcome
    assert(result.error?.includes('disposed'),'owned pending mutation must settle as cancelled before unload completes')
    assert.equal(readPetPayload(),previousBytes)
    // Acquiring the exact old domain from another fiber proves the real owner registration was removed.
    const replacement=ctx.pluginState.register('avenlo-pet',{scope:{kind:'global'},maxBytes:16384})
    replacement.write({fixture:'replacement-owner'})
    assert.deepEqual(replacement.read(),{fixture:'replacement-owner'})
    replacement.clear()
  } finally {release();await lock}
  assert.equal(agent.ctx.tools.get('avenlo_pet_action',agent),undefined)
  await assert.rejects(owner.configure({enabled:false},view.revision,signal),/disposed/)
  await stream.return()
  stream = undefined
  process.stdout.write('AVENLO_PET_LOADER_OK\n')
} finally {await stream?.return?.().catch(()=>{});control.abort();await ctx.fiber.dispose()}
`.replace('__PROFILE__', JSON.stringify(moduleUrl('../../../test-support/loader-smoke/tests/fixtures/production-profile.ts')))
  .replace('__CORE_DB__', JSON.stringify(moduleUrl('../src/core-db-client.ts')))
const overlay = `
- id: headless-startup
  disabled: true
- id: headless-runner
  disabled: true
- id: llm-deepseek
  disabled: true
- id: avenlo-voice
  disabled: true
- id: session-title-llm
  disabled: true
- id: agent-loop
  config:
    agents:
      - id: main
        provider: pet-fixture-model
        model: pet-fixture-model
        cwd: !!js process.cwd()
- id: agent-instructions
  disabled: true
- id: shell-env
  config:
    dshHome: './.dsh-home'
- id: skill-filesystem
  config:
    dshHome: './.dsh-home'
    agentsHome: './.agents-home'
- id: session-persistence-jsonl
  config:
    root: './.sessions'
- insert:
    - id: avenlo-plugin-state
      name: ${JSON.stringify(moduleUrl('../../plugin-state/src/index.ts'))}
    - id: pet-fixture-model
      name: './adapter.ts'
    - id: avenlo-pet-fixture
      name: ${JSON.stringify(moduleUrl('../src/index.ts'))}
      config:
        actionWaitMs: 5000
`
const noLegacyDriver = String.raw`
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bootProductionProfile } from __PROFILE__
import { initialState } from __STATE__
import { ToolCallId } from __LLM__
import { openPetCoreDb } from __CORE_DB__
const dbPath=join(process.env.DSH_HOME,'avenlo','avenlo-core.sqlite')
await mkdir(join(process.env.DSH_HOME,'avenlo'),{recursive:true})
const pet=initialState(); pet.profile.name='存续宠'
const seedDb=openPetCoreDb(dbPath)
try { seedDb.withImmediateTx((_db,p)=>{p('INSERT OR REPLACE INTO pet_state (singleton, revision, payload_json, updated_at) VALUES (1, 1, ?, ?)').run(JSON.stringify({format:2,revision:1,pets:{'pet-existing':pet}}),Date.now())}) } finally { seedDb.close() }
const ctx=await bootProductionProfile({binName:'pet-no-legacy',profile:'headless',overlayPaths:[process.argv[2]]})
const control=new AbortController(), signal=control.signal
try {
  const execTool = async (name, callId, args, agent) => (await ctx.tools.execute({ calls: [{ type: 'tool-call', id: ToolCallId(callId), name, arguments: JSON.stringify(args) }], agent, signal })).results[0].result
  const mainHandle = await ctx.agents.create({ sessionId: 'main', agentOptions: { provider: 'pet-fixture-model', model: 'pet-fixture-model' }, meta: { cwd: process.cwd(), agentPreset: 'chat' } })
  const agent=mainHandle.agent; await agent.whenIdle()
  const fiber=[...ctx.loader.entries()].find(e=>e.options.id==='avenlo-pet-fixture')?.fiber; assert(fiber)
  const domain=fiber.ctx.pluginState.register('avenlo-pet',{scope:{kind:'global'},maxBytes:16384,rootsOnly:true})
  assert.deepEqual(domain.read().pets.map(p=>p.petId),['pet-existing'])
  const missing=await execTool('avenlo_pet_get','missing-target',{},agent)
  assert.equal(missing.isError,true); assert.match(JSON.stringify(missing.content),/pet_id|指定/i)
  const selected=await execTool('avenlo_pet_get','explicit-target',{pet_id:'pet-existing'},agent)
  assert.equal(selected.isError,false); assert.equal(JSON.parse(selected.value.result).petId,'pet-existing')
  process.stdout.write('AVENLO_PET_NO_LEGACY_OK\n')
} finally {control.abort();await ctx.fiber.dispose()}
`.replace('__PROFILE__', JSON.stringify(moduleUrl('../../../test-support/loader-smoke/tests/fixtures/production-profile.ts')))
  .replace('__STATE__', JSON.stringify(moduleUrl('../src/state.ts')))
  .replace('__CORE_DB__', JSON.stringify(moduleUrl('../src/core-db-client.ts')))
  .replace('__LLM__', JSON.stringify(moduleUrl('../../../llm/llm/src/index.ts')))

const budgetDriver = String.raw`
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bootProductionProfile } from __PROFILE__
import { openPetCoreDb } from __CORE_DB__
const ctx=await bootProductionProfile({binName:'pet-budget',profile:'headless',overlayPaths:[process.argv[2]]})
const control=new AbortController(), signal=control.signal
try {
  const invoke={request:{namespace:'avenloPet',method:'watch',args:{}},service:'avenloPetUi',peer:{id:'budget-owner',ctx,principal:{kind:'owner'},interactions:'none',signal,dispose:async()=>{}},signal,uplink:()=>({[Symbol.asyncIterator]:()=>({next:async()=>({done:true,value:undefined})})})}
  const owner=ctx.extend({invocation:invoke}).avenloPetUi
  const fiber=[...ctx.loader.entries()].find(e=>e.options.id==='avenlo-pet-fixture')?.fiber; assert(fiber)
  const domain=fiber.ctx.pluginState.register('avenlo-pet',{scope:{kind:'global'},maxBytes:1000,rootsOnly:true})
  const dbPath=join(process.env.DSH_HOME,'avenlo','avenlo-core.sqlite')
  const readPetPayload=()=>{const db=openPetCoreDb(dbPath);try{return db.withRead((_db,p)=>{const row=p('SELECT payload_json FROM pet_state WHERE singleton = 1').get();return typeof row?.payload_json==='string'?row.payload_json:undefined},undefined)}finally{db.close()}}
  let rejected=false, revision=0
  for(let i=0;i<16;i++){
    const before=readPetPayload(), prior=JSON.stringify(domain.read())
    try {revision=(await owner.addPet('avenlo-pet','萌'.repeat(20),revision,signal)).collection.revision}
    catch(error){
      assert.match(String(error),/collection.*(byte|budget)/i)
      assert.equal(readPetPayload(),before)
      assert.equal(JSON.stringify(domain.read()),prior)
      rejected=true;break
    }
  }
  assert.equal(rejected,true,'summary must reject before the pet limit')
  process.stdout.write('AVENLO_PET_BUDGET_OK\n')
} finally {control.abort();await ctx.fiber.dispose()}
`.replace('__PROFILE__', JSON.stringify(moduleUrl('../../../test-support/loader-smoke/tests/fixtures/production-profile.ts')))
  .replace('__CORE_DB__', JSON.stringify(moduleUrl('../src/core-db-client.ts')))

const removeLegacyDriver = String.raw`
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { bootProductionProfile } from __PROFILE__
import { PetStore } from __STORE__
import { ToolCallId } from __LLM__
const ctx=await bootProductionProfile({binName:'pet-remove-legacy',profile:'headless',overlayPaths:[process.argv[2]]})
const control=new AbortController(), signal=control.signal
let survivor
try {
  const execTool = async (name, callId, args, agent) => (await ctx.tools.execute({ calls: [{ type: 'tool-call', id: ToolCallId(callId), name, arguments: JSON.stringify(args) }], agent, signal })).results[0].result
  const mainHandle = await ctx.agents.create({ sessionId: 'main', agentOptions: { provider: 'pet-fixture-model', model: 'pet-fixture-model' }, meta: { cwd: process.cwd(), agentPreset: 'chat' } })
  const agent=mainHandle.agent; await agent.whenIdle()
  const invoke={request:{namespace:'avenloPet',method:'watch',args:{}},service:'avenloPetUi',peer:{id:'remove-owner',ctx,principal:{kind:'owner'},interactions:'none',signal,dispose:async()=>{}},signal,uplink:()=>({[Symbol.asyncIterator]:()=>({next:async()=>({done:true,value:undefined})})})}
  const owner=ctx.extend({invocation:invoke}).avenloPetUi
  const initialStream=owner.watch(signal)[Symbol.asyncIterator]()
  const initial=(await initialStream.next()).value
  await initialStream.return?.()
  let view=await owner.importAppearance(JSON.stringify({id:'fish',version:'1',actions:[{name:'idle',file:'idle.webm',role:'idle'},{name:'wave',file:'wave.webm',role:'action'}]}),['idle.webm','wave.webm'].map(path=>({path,dataBase64:Buffer.from('fixture-'+path).toString('base64')})),initial.revision,signal)
  view=await owner.confirmAppearance(view.pendingAppearance.requestId,true,'',signal)
  view=await owner.configure({enabled:true},view.revision,signal)
  view=owner.rendererPetReady('avenlo-pet',null,view.renderer.generation,signal)
  const oldCommand=await owner.playPet('avenlo-pet','wave',view.appearance.revision,signal)
  const added=await owner.addPet('avenlo-pet','存续宠',0,signal); survivor=added.petId
  const fiber=[...ctx.loader.entries()].find(e=>e.options.id==='avenlo-pet-fixture')?.fiber; assert(fiber)
  const domain=fiber.ctx.pluginState.register('avenlo-pet',{scope:{kind:'global'},maxBytes:16384,rootsOnly:true})
  const removed=await owner.removePet('avenlo-pet',added.collection.revision,signal)
  assert.deepEqual(removed.pets.map(p=>p.petId),[survivor])
  assert.deepEqual(domain.read().pets.map(p=>p.petId),[survivor])
  assert.equal(await owner.rendererPetDetached('avenlo-pet',view.renderer.generation,signal),null)
  assert.throws(()=>owner.reportPet('avenlo-pet',{...oldCommand,status:'ended'},signal),/unknown|removed/i)
  const removedStream=owner.watch(signal)[Symbol.asyncIterator]()
  await assert.rejects(removedStream.next(),/unknown|removed/i)
  await removedStream.return?.()
  await assert.rejects(owner.configure({enabled:false},view.revision,signal),/unknown|removed/i)
  for(const [index,name,args] of [
    [0,'avenlo_pet_get',{}],[1,'avenlo_pet_catalog',{}],[2,'avenlo_pet_stop',{}],
    [3,'avenlo_pet_action',{name:'wave',appearance_revision:1}],
    [4,'avenlo_pet_grow',{target_stage_id:'x',event_id:'x',expected_revision:0}],
  ]){
    const result=await execTool(name,'removed-'+index,args,agent)
    assert.equal(result.isError,true); assert.match(JSON.stringify(result.content),/pet_id|指定/i)
  }
  const explicit=await execTool('avenlo_pet_get','survivor',{pet_id:survivor},agent)
  assert.equal(explicit.isError,false); assert.equal(JSON.parse(explicit.value.result).petId,survivor)
} finally {control.abort();await ctx.fiber.dispose()}
const reopened=await PetStore.open(join(process.env.DSH_HOME,'avenlo','avenlo-core.sqlite'),{},join(process.env.DSH_HOME,'avenlo','pet','assets'))
try {
  assert.deepEqual(reopened.collectionView().pets.map(p=>p.petId),[survivor])
  assert.throws(()=>reopened.view(),/unknown|removed/i)
  assert.equal(reopened.viewFor(survivor).appearance.id,'fish')
} finally {await reopened.close()}
process.stdout.write('AVENLO_PET_REMOVE_LEGACY_OK\n')
`.replace('__PROFILE__', JSON.stringify(moduleUrl('../../../test-support/loader-smoke/tests/fixtures/production-profile.ts')))
  .replace('__STORE__', JSON.stringify(moduleUrl('../src/store.ts')))
  .replace('__LLM__', JSON.stringify(moduleUrl('../../../llm/llm/src/index.ts')))

async function runExtraDriver(label: string, driverText: string, patch: string): Promise<string> {
  const fixture = await mkdtemp(join(tmpdir(), 'avenlo-pet-loader-extra-'))
  try {
    const path = join(fixture, 'pet.patch.yml'), bin = join(fixture, 'driver.ts')
    await Promise.all([writeFile(path, patch), writeFile(bin, driverText), writeFile(join(fixture, 'adapter.ts'), adapter), writeFile(join(fixture, 'package.json'), '{"type":"module"}')])
    const result = await runLoaderSmoke({
      label, tempDirPrefix: 'avenlo-pet-loader-', binScript: bin, libBinScript: bin, configPath: path,
      tsconfigPath: join(root, 'tsconfig.json'), mode: 'src', sourceImport: 'tsx/esm', processTimeoutMs: 60_000,
      env: { DSH_TELEMETRY_DISABLED: '1' },
    })
    return result.stdout
  } finally {
    if (!resolve(fixture).startsWith(resolve(tmpdir()) + sep + 'avenlo-pet-loader-extra-')) throw new Error('unexpected cleanup')
    await rm(fixture, { recursive: true, force: true })
  }
}
it('loads the production owner, root tools, own domain and renderer receipts through the official profile', async () => {
  const fixture = await mkdtemp(join(tmpdir(), 'avenlo-pet-loader-fixture-'))
  try {
    const path = join(fixture, 'pet.patch.yml'), bin = join(fixture, 'driver.ts')
    await Promise.all([writeFile(path, overlay), writeFile(bin, driver), writeFile(join(fixture,'adapter.ts'),adapter), writeFile(join(fixture,'package.json'),'{"type":"module"}')])
    let disk: unknown
    const result = await runLoaderSmoke({
      label: 'avenlo-pet', tempDirPrefix: 'avenlo-pet-loader-', binScript: bin, libBinScript: bin, configPath: path,
      tsconfigPath: join(root, 'tsconfig.json'), mode: 'src', sourceImport: 'tsx/esm', processTimeoutMs: 60_000,
      env: { DSH_TELEMETRY_DISABLED: '1' },
      inspect: (cwd) => {
        const db = openPetCoreDb(join(cwd, '.dsh', 'avenlo', 'avenlo-core.sqlite'))
        try {
          const payload = db.withRead((_db, prepare) => {
            const row = prepare('SELECT payload_json FROM pet_state WHERE singleton = 1').get() as { payload_json?: string } | undefined
            return typeof row?.payload_json === 'string' ? row.payload_json : undefined
          }, undefined)
          expect(payload).toBeDefined()
          disk = JSON.parse(payload!)
        } finally {
          db.close()
        }
      },
    })
    expect(result.stdout).toContain('AVENLO_PET_LOADER_OK')
    expect(disk).toMatchObject({ format: 2, pets: { 'avenlo-pet': { format: 1, boundSessionId: null } } })
  } finally {if(!resolve(fixture).startsWith(resolve(tmpdir())+sep+'avenlo-pet-loader-fixture-'))throw new Error('unexpected cleanup');await rm(fixture,{ recursive:true,force:true })}
}, 90_000)

it('loads a collection without the legacy pet and requires explicit model target', async () => {
  expect(await runExtraDriver('pet-no-legacy', noLegacyDriver, overlay)).toContain('AVENLO_PET_NO_LEGACY_OK')
}, 90_000)

it('rejects an oversized global summary before the real owner writes its collection', async () => {
  const small = overlay.replace('actionWaitMs: 5000', 'actionWaitMs: 5000\n        maxSnapshotBytes: 1000')
  expect(await runExtraDriver('pet-budget', budgetDriver, small)).toContain('AVENLO_PET_BUDGET_OK')
}, 90_000)

it('removes the legacy pet through the real owner without redirecting old calls to the survivor', async () => {
  expect(await runExtraDriver('pet-remove-legacy', removeLegacyDriver, overlay)).toContain('AVENLO_PET_REMOVE_LEGACY_OK')
}, 90_000)
