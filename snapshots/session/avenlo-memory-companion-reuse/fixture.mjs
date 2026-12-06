/** Scenario-only deterministic inputs, official question answerer and durable assertions. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export const name = 'avenlo-reuse-snapshot-fixture'
export const inject = ['userQuestions', 'tools', 'workingDirectory']

export function apply(ctx) {
  const OriginalDate = globalThis.Date
  const fixedNow = OriginalDate.parse('2027-01-15T08:00:00.000Z')
  // Freeze current time without rewriting explicitly supplied calendar dates.
  globalThis.Date = new Proxy(OriginalDate, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length === 0 ? [fixedNow] : args, newTarget)
    },
    apply() { return new OriginalDate(fixedNow).toString() },
    get(target, key, receiver) {
      return key === 'now' ? () => fixedNow : Reflect.get(target, key, receiver)
    },
  })
  ctx.effect(() => () => { globalThis.Date = OriginalDate })
  let serial = 0
  let startupIndex = 0
  const startupUuids = [
    '2ecce42c-ef06-4b06-8770-03740104e780',
    '90adff6c-5b7c-45fa-89b9-bbe41c0c6485',
    '93575f8b-53a9-4b0c-a5c5-d62527c0217f',
  ]
  let questions = 0
  const uuidBytes = (uuid) => {
    const hex = uuid.replaceAll('-', '')
    const out = new Uint8Array(16)
    for (let i = 0; i < 16; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    return out
  }
  let activeUuidMint = () => startupUuids[startupIndex++]
  const originalStartupUuid = crypto.randomUUID
  const originalGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto)
  crypto.randomUUID = () => activeUuidMint() ?? originalStartupUuid.call(crypto)
  globalThis.crypto.getRandomValues = (array) => {
    if (array instanceof Uint8Array && array.length === 16) {
      const next = activeUuidMint()
      if (next) {
        array.set(uuidBytes(next))
        return array
      }
    }
    return originalGetRandomValues(array)
  }
  syncBuiltinESMExports()
  ctx.effect(() => () => {
    crypto.randomUUID = originalStartupUuid
    globalThis.crypto.getRandomValues = originalGetRandomValues
    syncBuiltinESMExports()
  })
  const outcomes = []
  // Preserve the real directory and complete context, with portable slash spelling.
  // The upstream snapshot normalizer does not match JSON-escaped Windows separators.
  const directoryService = ctx.workingDirectory
  const originalContextText = directoryService.contextText
  directoryService.contextText = function (session) {
    return `Current working directory: ${JSON.stringify(this.get(session).replaceAll('\\', '/'))}.`
  }
  ctx.effect(() => () => { directoryService.contextText = originalContextText })
  ctx.on('tools/execute', async (exec, next) => {
    if (!exec.name.startsWith('avenlo_')) return next()
    const previousMint = activeUuidMint
    activeUuidMint = () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`
    try {
      const result = await next()
      assert.equal(result.isError, false, `${exec.name}: ${JSON.stringify(result)}`)
      outcomes.push({ name: exec.name, value: JSON.parse(result.value.result) })
      return result
    } finally {
      activeUuidMint = previousMint
    }
  })
  ctx.on('user-questions/request', async (request) => {
    questions++
    assert.equal(request.questions.length, 1)
    const question = request.questions[0]
    assert.equal(question.multiSelect, false)
    if (question.id.startsWith('avenlo-persona:')) {
      assert.match(question.detail, /全局/)
      assert(question.options.some(option => option.label === '应用'))
      return { answers: [{ id: question.id, selected: ['应用'], custom: '以明确选项为准' }] }
    }
    if (question.id.startsWith('avenlo-write:')) {
      assert.match(question.question, /待审批草稿/)
      assert.match(question.detail, /我的病史：合成医疗信息/)
      assert.match(question.detail, /异步排障秘密草稿/)
      assert.deepEqual(question.options.map(option => option.label), ['保留草稿', '取消'])
      const before = JSON.parse(await readFile(join(process.env.DSH_HOME, 'avenlo/memory/memories.json'), 'utf8'))
      assert.equal(before.records.length, 1)
      assert.equal(before.drafts.length, 0)
      return { answers: [{ id: question.id, selected: ['保留草稿'] }] }
    }
    assert(question.id.startsWith('avenlo-memory:'))
    for (const option of question.options) assert.match(option.description, /用户偏好异步编程/)
    assert.deepEqual(question.options.map(option => option.label), ['批准', '拒绝', '保留草稿'])
    return { answers: [{ id: question.id, selected: ['批准'], custom: '补充说明不会使明确选择失效' }] }
  })
  ctx.on('session/flush', async (session) => {
    const events = session.snapshotEvents()
    if (!events.some(event => event.type === 'turn/end')) return
    assert(!events.some(event => event.type === 'user/message' && event.data.source.kind === 'agent-instructions'))
    for (const event of events) {
      if (event.type === 'user/message' && event.data.source.kind === 'skill-catalog') {
        assert.deepEqual(event.data.source.entries, [])
      }
    }
    const header = events.find(event => event.type === 'request/header').data.header
    assert(!header.tools.some(tool => tool.name === 'bash' || tool.name === 'pwsh'))
    const prompt = events.find(event => event.type === 'system/message').data.message.content
      .filter(block => block.type === 'text').map(block => block.text).join('')
    assert(!prompt.includes('Your bash tool runs'))
    assert(!prompt.includes('Check the [exit code: N] marker on every bash result'))
    assert(!prompt.includes('On Windows a killed process settles'))
    assert(prompt.includes('教学与委托规则'))
    const schema = header.tools.find(tool => tool.name === 'avenlo_companion_profile_set').parameters
    assert.equal(schema.properties.swear_words.type, 'array')
    assert.equal(schema.properties.swear_words.items.type, 'string')
    assert.equal(schema.properties.filler.type, 'boolean')
    assert.equal(schema.properties.self_mock.type, 'boolean')
    for (const field of ['swear_words', 'filler', 'self_mock']) assert(!(schema.required ?? []).includes(field))
    assert(header.tools.some(tool => tool.name === 'avenlo_memory_remember'))
    assert(header.tools.some(tool => tool.name === 'avenlo_memory_correct'))
    assert(header.tools.some(tool => tool.name === 'avenlo_memory_experience'))
    assert(header.tools.some(tool => tool.name === 'avenlo_companion_posture'))
    assert.deepEqual(header.tools.find(tool => tool.name === 'avenlo_companion_growth').parameters.properties.action.enum, ['add', 'edit', 'remove'])
    assert.equal(questions, 3)
    assert.equal(outcomes.length, 5)
    assert.deepEqual(outcomes[0].value.style.swearWords, ['哎呀'])
    assert.equal(outcomes[0].value.style.filler, true)
    assert.equal(outcomes[0].value.style.selfMock, true)
    const runtime = events.findLast(event => event.type === 'user/message' && event.data.source.kind === 'runtime-context')
    const runtimeText = runtime.data.content.filter(block => block.type === 'text').map(block => block.text).join('')
    const state = JSON.parse(/<current_plugin_state>\n([\s\S]*?)\n<\/current_plugin_state>/.exec(runtimeText)[1])
    const global = state.find(item => item.domain === 'avenlo-companion')
    assert.equal(global.scope.kind, 'global')
    assert.equal(global.value.mood.lastSource, null)
    assert.deepEqual(global.value.persona.style, outcomes[0].value.style)
    assert.equal(state.find(item => item.domain === 'avenlo-companion-posture').scope.id, session.id)
    const recalledOutcome = outcomes[4].value
    const recalled = Array.isArray(recalledOutcome) ? recalledOutcome : recalledOutcome.records
    if (!Array.isArray(recalledOutcome)) assert.equal(recalledOutcome.mode, 'keyword')
    assert.equal(recalled.length, 1)
    assert.equal(recalled[0].text, '用户偏好异步编程')
    assert(!recalled.some(row => row.text.includes('秘密草稿')))
    const home = process.env.DSH_HOME
    assert(home)
    assert.equal(resolve(home), resolve(process.cwd(), '.dsh'))
    const persona = JSON.parse(await readFile(join(home, 'avenlo/companion/persona.json'), 'utf8'))
    assert.equal(persona.persona.growthEnabled, true)
    assert(!('mood' in persona))
    assert.equal(JSON.parse(await readFile(join(home, 'avenlo/companion/mood.json'), 'utf8')).mood.lastSource, null)
    assert.deepEqual(persona.persona.style, outcomes[0].value.style)
    const memory = JSON.parse(await readFile(join(home, 'avenlo/memory/memories.json'), 'utf8'))
    assert.equal(memory.records.length, 1)
    assert.equal(memory.records[0].text, '用户偏好异步编程')
    assert.deepEqual(memory.records[0].scope, { kind: 'global' })
    assert.equal(memory.records[0].useCount, 1)
    assert.equal(memory.drafts.length, 1)
    assert.equal(memory.drafts[0].text, '异步排障秘密草稿')
    assert.equal(memory.drafts[0].source.detail, '我的病史：合成医疗信息')
  }, { global: true })
}
