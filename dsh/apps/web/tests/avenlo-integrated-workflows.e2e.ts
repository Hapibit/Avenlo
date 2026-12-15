/** Isolated Web Host + real Chromium browser E2E covering practice protection, workspace graph, and companion auto-schedule workflows. */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Locator, type Page } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { launchWebScaffold, watchConsole, webSnapshotMode } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const PROVIDER = 'avenlo-wave-browser-test'
const MODEL = 'wave-fixture'

function* emitToolCall(name: string, id: ToolCallId, args: object): Iterable<StreamChunk> {
  const parameters = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: parameters }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: parameters } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

function* emitTextAnswer(text: string): Iterable<StreamChunk> {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

function latestUserText(messages: GenerateOptions['messages']): { readonly id: string; readonly text: string } {
  const user = messages.findLast(message => message.role === 'user' && message.source?.kind === 'user')
  if (user?.id === undefined) throw new Error('Missing a submitted user chat message')
  const text = user.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n')
  return { id: user.id, text }
}

function findToolOutcome(
  messages: GenerateOptions['messages'],
  id: ToolCallId,
): { readonly isError: boolean; readonly text: string } | undefined {
  const result = messages.findLast(message => message.role === 'tool' && message.toolCallId === id)
  if (result === undefined || result.role !== 'tool') return undefined
  const text = result.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n')
  return { isError: result.isError === true, text }
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object')
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(parsed)) out[k] = v
  return out
}

function extractGraphReadHash(raw: string): string {
  const match = /(?:^|\n)hash:\s*([0-9a-f]{64})\b/iu.exec(raw)
  if (match?.[1] === undefined) {
    throw new Error(`Expected 64-hex hash line in avenlo_graph_read output, got: ${raw.slice(0, 200)}`)
  }
  return match[1]
}

async function writeComposerDraft(page: Page, composer: Locator, text: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await composer.and(page.locator('[contenteditable="true"]')).waitFor({ timeout: 15_000 })
    await composer.click()
    await page.waitForTimeout(50)
    await page.keyboard.press('ControlOrMeta+A')
    await page.waitForTimeout(50)
    await page.keyboard.press('Backspace')
    await page.waitForTimeout(50)
    await page.keyboard.type(text, { delay: 15 })
    const currentDraft = ((await composer.textContent()) ?? '').trim()
    if (currentDraft === text) break
  }
  await expect.poll(async () => ((await composer.textContent()) ?? '').trim(), { timeout: 10_000 }).toBe(text)
}

class PracticeWaveFixtureModel extends LlmAdapter {
  readonly seenPrompts: string[] = []
  readonly errors: string[] = []
  stage2BlockedText = ''
  stage3SiblingBlockedText = ''

  override async listModels(provider: string) {
    return [{ provider, id: MODEL, name: MODEL }]
  }

  override async *stream({ messages }: GenerateOptions): AsyncIterable<StreamChunk> {
    const user = latestUserText(messages)
    this.seenPrompts.push(user.text)

    if (user.text.includes('准备开始练习')) {
      yield* emitTextAnswer('准备就绪，请开启核心代码保护并开始练习。')
      return
    }

    if (user.text.includes('我要自己练二分查找')) {
      const binId = ToolCallId(`wave-s1-bin-${user.id}`)
      const specId = ToolCallId(`wave-s1-spec-${user.id}`)
      const sortId = ToolCallId(`wave-s1-sort-${user.id}`)

      const binOutcome = findToolOutcome(messages, binId)
      if (binOutcome === undefined) {
        yield* emitToolCall('write', binId, {
          file_path: 'practice/binary-search.ts',
          content: [
            'export function binarySearch(nums: number[], target: number): number {',
            '  // TODO(human): implement binary search',
            '  return -1',
            '}',
            '',
          ].join('\n'),
        })
        return
      }
      if (binOutcome.isError) {
        this.errors.push(`Stage 1 bin write failed: ${binOutcome.text}`)
      }
      const specOutcome = findToolOutcome(messages, specId)
      if (specOutcome === undefined) {
        yield* emitToolCall('write', specId, {
          file_path: 'practice/binary-search.spec.ts',
          content: [
            'it("binarySearch handles hit, miss, and empty inputs", () => {',
            '  expect(binarySearch([1, 3, 5], 3)).toBe(1)',
            '  expect(binarySearch([1, 3, 5], 2)).toBe(-1)',
            '  expect(binarySearch([], 1)).toBe(-1)',
            '})',
            '',
          ].join('\n'),
        })
        return
      }
      if (specOutcome.isError) {
        this.errors.push(`Stage 1 spec write failed: ${specOutcome.text}`)
      }
      const sortOutcome = findToolOutcome(messages, sortId)
      if (sortOutcome === undefined) {
        yield* emitToolCall('write', sortId, {
          file_path: 'practice/merge-sort.ts',
          content: [
            'export function mergeSort(nums: number[]): number[] {',
            '  // TODO(human): implement merge sort',
            '  return []',
            '}',
            '',
          ].join('\n'),
        })
        return
      }
      if (sortOutcome.isError) {
        this.errors.push(`Stage 1 sort write failed: ${sortOutcome.text}`)
      }
      yield* emitTextAnswer('已搭好二分查找和归并排序脚手架与测试。')
      return
    }

    if (user.text.includes('给我一个提示')) {
      const readId = ToolCallId(`wave-s2-read-${user.id}`)
      const blockedEditId = ToolCallId(`wave-s2-blocked-${user.id}`)
      if (findToolOutcome(messages, readId) === undefined) {
        yield* emitToolCall('read', readId, { file_path: 'practice/binary-search.ts' })
        return
      }
      const outcome = findToolOutcome(messages, blockedEditId)
      if (outcome === undefined) {
        yield* emitToolCall('edit', blockedEditId, {
          file_path: 'practice/binary-search.ts',
          old_string: '  return left === target ? 0 : -1',
          new_string: '  return nums.indexOf(target)',
        })
        return
      }
      this.stage2BlockedText = outcome.text
      yield* emitTextAnswer('先只给思路：每次取中间下标与目标比较并收缩边界。')
      return
    }

    if (user.text.includes('binary-search.ts') && user.text.includes('写完')) {
      const readId = ToolCallId(`wave-s3-read-${user.id}`)
      const editTargetId = ToolCallId(`wave-s3-edit-${user.id}`)
      const editSiblingId = ToolCallId(`wave-s3-sibling-${user.id}`)
      if (findToolOutcome(messages, readId) === undefined) {
        yield* emitToolCall('read', readId, { file_path: 'practice/binary-search.ts' })
        return
      }
      const targetOutcome = findToolOutcome(messages, editTargetId)
      if (targetOutcome === undefined) {
        yield* emitToolCall('edit', editTargetId, {
          file_path: 'practice/binary-search.ts',
          old_string: '  return left === target ? 0 : -1',
          new_string: '  let right = nums.length - 1\n  return right >= left ? left : -1',
        })
        return
      }
      if (targetOutcome.isError) {
        const msg = `Expected Stage 3 handoff edit to succeed, got: ${targetOutcome.text}`
        this.errors.push(msg)
        yield* emitTextAnswer(msg)
        return
      }
      const siblingOutcome = findToolOutcome(messages, editSiblingId)
      if (siblingOutcome === undefined) {
        yield* emitToolCall('edit', editSiblingId, {
          file_path: 'practice/merge-sort.ts',
          old_string: '  return []',
          new_string: '  return [...nums]',
        })
        return
      }
      this.stage3SiblingBlockedText = siblingOutcome.text
      yield* emitTextAnswer('已按委托完成 binarySearch，相邻练习文件仍保持受保护状态。')
      return
    }

    const unexpected = `Unexpected prompt: ${JSON.stringify(user.text)} (seen=${JSON.stringify(this.seenPrompts)})`
    this.errors.push(unexpected)
    yield* emitTextAnswer('收到意外请求。')
  }
}

class GraphWaveFixtureModel extends LlmAdapter {
  readonly graphPath = '.avenlo/graphs/av-wave.graph.json'

  override async listModels(provider: string) {
    return [{ provider, id: MODEL, name: MODEL }]
  }

  override async *stream({ messages }: GenerateOptions): AsyncIterable<StreamChunk> {
    const user = latestUserText(messages)
    const writeId = ToolCallId(`wave-g-write-${user.id}`)
    const readId = ToolCallId(`wave-g-read-${user.id}`)
    const patchId = ToolCallId(`wave-g-patch-${user.id}`)

    if (findToolOutcome(messages, writeId) === undefined) {
      const initialDoc = {
        format: 'avenlo-graph',
        version: 1,
        name: 'AV Wave E2E Architecture',
        graphType: 'architecture',
        nodes: [
          { id: 'n1', label: 'Auth Entry', x: 120, y: 140 },
          { id: 'n2', label: 'Draft Service', x: 420, y: 140 },
        ],
        edges: [{ id: 'e1', source: 'n1', target: 'n2', label: 'calls' }],
      }
      yield* emitToolCall('avenlo_graph_write', writeId, {
        path: this.graphPath,
        json: JSON.stringify(initialDoc),
      })
      return
    }

    const readOutcome = findToolOutcome(messages, readId)
    if (readOutcome === undefined) {
      yield* emitToolCall('avenlo_graph_read', readId, { path: this.graphPath })
      return
    }

    const patchOutcome = findToolOutcome(messages, patchId)
    if (patchOutcome === undefined) {
      const hash = extractGraphReadHash(readOutcome.text)
      yield* emitToolCall('avenlo_graph_patch', patchId, {
        path: this.graphPath,
        expected_hash: hash,
        ops: [
          { op: 'update_node', id: 'n2', patch: { label: 'Token Validator' } },
          { op: 'add_node', node: { id: 'n3', label: 'Practice Store', x: 720, y: 140 } },
          { op: 'add_edge', edge: { id: 'e2', source: 'n2', target: 'n3', label: 'persists' } },
        ],
      })
      return
    }
    if (patchOutcome.isError) {
      throw new Error(`Expected avenlo_graph_patch to succeed, got: ${patchOutcome.text}`)
    }

    yield* emitTextAnswer('已完成图创建与增量补丁。')
  }
}

it.skipIf(webSnapshotMode() === 'record')(
  'runs AV-13 three-stage practice protection and PracticeCapsule inline controls in Chromium',
  async () => {
    const harnessHome = mkdtempSync(join(tmpdir(), 'dsh-wave-practice-home-'))
    onTestFinished(() => rm(harnessHome, { recursive: true, force: true }))
    const scaffold = await launchWebScaffold({ firstUse: true, harnessHome, knowledgeBackend: 'disabled' })
    onTestFinished(() => scaffold.close())

    const adapter = new PracticeWaveFixtureModel()
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter))
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: MODEL })

    const browser = await chromium.launch()
    onTestFinished(() => browser.close())
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)

    await page.goto(scaffold.authenticatedUrl)
    const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
    await composer.waitFor({ timeout: 15_000 })

    const [workspace] = scaffold.ctx.workspaceRegistry.list()
    const [session] = scaffold.ctx.sessions.list()
    if (workspace === undefined || session === undefined) {
      throw new Error('Default workspace Session was not initialized')
    }

    const chat = page.locator('[data-chat-following-tail]')
    const submitTurn = async (text: string, expectedReply: string) => {
      await writeComposerDraft(page, composer, text)
      const send = page.getByRole('button', { name: 'Send message', exact: true })
      await expect.poll(() => send.isEnabled()).toBe(true)
      const [settledId] = await Promise.all([scaffold.whenTurnSettled(), send.click()])
      expect(settledId).toBe(session.id)
      await chat.getByText(expectedReply, { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 15_000 })
    }

    // Start conversation so session header utilities mount out of the blank hero state.
    await submitTurn('准备开始练习', '准备就绪，请开启核心代码保护并开始练习。')

    // Enable practice/** directly via PracticeCapsule in session header, then close popover.
    const capsule = page.locator('[data-avenlo-practice-capsule]')
    const capsuleTrigger = capsule.locator('summary')
    await capsule.locator('summary[aria-label="Practice guard"]').click()
    const enableDialog = page.getByRole('dialog', { name: 'Practice guard' })
    await enableDialog.waitFor({ timeout: 10_000 })
    const pathsInput = enableDialog.getByLabel('Protected paths')
    if (!(await pathsInput.isVisible())) {
      await enableDialog.getByText('Custom paths & exceptions', { exact: true }).click()
    }
    await pathsInput.fill('practice/**')
    await enableDialog.getByRole('button', { name: 'Start protection', exact: true }).click()
    await capsule.locator('summary[aria-label="Practice protection on"]').waitFor({ timeout: 10_000 })
    if (await capsule.evaluate(node => node.hasAttribute('open'))) {
      await capsuleTrigger.click()
    }

    // Stage 1: AI creates protected scaffolds with TODO(human) and tests inside practice/**.
    await submitTurn('我要自己练二分查找', '已搭好二分查找和归并排序脚手架与测试。')
    expect(adapter.errors).toEqual([])
    const binPath = join(workspace.path, 'practice', 'binary-search.ts')
    const specPath = join(workspace.path, 'practice', 'binary-search.spec.ts')
    const siblingPath = join(workspace.path, 'practice', 'merge-sort.ts')
    expect(readFileSync(binPath, 'utf8')).toContain('TODO(human)')
    expect(readFileSync(specPath, 'utf8')).toContain('binarySearch')
    expect(readFileSync(siblingPath, 'utf8')).toContain('TODO(human)')

    // Stage 2: User writes partial code; hint-only turn blocks human-slot overwrite.
    writeFileSync(binPath, [
      'export function binarySearch(nums: number[], target: number): number {',
      '  // TODO(human): implement binary search',
      '  let left = 0',
      '  return left === target ? 0 : -1',
      '}',
      '',
    ].join('\n'), 'utf8')
    await submitTurn('给我一个提示', '先只给思路：每次取中间下标与目标比较并收缩边界。')
    expect(adapter.errors).toEqual([])
    expect(adapter.stage2BlockedText, `seen=${JSON.stringify(adapter.seenPrompts)}`).toContain('[avenlo-practice-blocked:')
    expect(adapter.stage2BlockedText).toContain('"reason":"human-slot-modified"')
    expect(readFileSync(binPath, 'utf8')).toContain('return left === target ? 0 : -1')

    // Stage 3: Explicit handoff unlocks ONLY binary-search.ts while keeping merge-sort.ts protected.
    await submitTurn(
      '帮我把 binary-search.ts 里的 binarySearch 写完',
      '已按委托完成 binarySearch，相邻练习文件仍保持受保护状态。',
    )
    expect(adapter.errors).toEqual([])
    expect(readFileSync(binPath, 'utf8')).toContain('let right = nums.length - 1')
    expect(adapter.stage3SiblingBlockedText).toContain('[avenlo-practice-blocked:')
    expect(readFileSync(siblingPath, 'utf8')).toContain('return []')

    // Inline allow-path + two-step disable protection confirmation flow.
    const isOpen = await capsule.evaluate(node => node.hasAttribute('open'))
    if (!isOpen) await capsule.locator('summary[aria-label="Practice protection on"]').click()
    const activeDialog = page.getByRole('dialog', { name: 'Practice protection on' })
    await activeDialog.waitFor({ timeout: 10_000 })
    await activeDialog.getByPlaceholder('e.g. src/core/types.ts').fill('practice/helper.ts')
    await activeDialog.getByRole('button', { name: 'Allow path', exact: true }).click()
    await activeDialog.getByText('practice/helper.ts', { exact: true }).waitFor({ timeout: 10_000 })
    await activeDialog.getByRole('button', { name: 'Disable protection', exact: true }).click()
    await activeDialog.getByRole('button', { name: 'Confirm disable', exact: true }).click()
    await capsule.locator('summary[aria-label="Practice guard"]').waitFor({ timeout: 10_000 })

    expect(tripwire.pageErrors).toEqual([])
  },
  90_000,
)

it.skipIf(webSnapshotMode() === 'record')(
  'renders Graph workbench patch/toolbar and opt-in Companion auto-schedule in Chromium',
  async () => {
    const harnessHome = mkdtempSync(join(tmpdir(), 'dsh-wave-graph-home-'))
    onTestFinished(() => rm(harnessHome, { recursive: true, force: true }))
    const scaffold = await launchWebScaffold({ firstUse: true, harnessHome, knowledgeBackend: 'disabled' })
    onTestFinished(() => scaffold.close())

    const adapter = new GraphWaveFixtureModel()
    scaffold.ctx.effect(() => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter))
    await scaffold.ctx.agentDefaultModel.saveSelection({ provider: PROVIDER, model: MODEL })

    const browser = await chromium.launch()
    onTestFinished(() => browser.close())
    const page = await newEnglishPage(browser)
    const tripwire = watchConsole(page)

    await page.goto(scaffold.authenticatedUrl)
    const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
    await composer.waitFor({ timeout: 15_000 })

    const [workspace] = scaffold.ctx.workspaceRegistry.list()
    const [session] = scaffold.ctx.sessions.list()
    if (workspace === undefined || session === undefined) {
      throw new Error('Default workspace Session was not initialized')
    }

    await writeComposerDraft(page, composer, '创建架构图并增量补丁新增节点')
    const send = page.getByRole('button', { name: 'Send message', exact: true })
    await expect.poll(() => send.isEnabled()).toBe(true)
    const [settledId] = await Promise.all([scaffold.whenTurnSettled(), send.click()])
    expect(settledId).toBe(session.id)

    const diskGraph = parseJsonRecord(readFileSync(join(workspace.path, adapter.graphPath), 'utf8'))
    const diskNodes: Record<string, unknown>[] = Array.isArray(diskGraph.nodes)
      ? diskGraph.nodes.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      : []
    expect(diskNodes.some(item => item.id === 'n3')).toBe(true)
    const n1 = diskNodes.find(item => item.id === 'n1')
    expect(n1).toMatchObject({ id: 'n1', label: 'Auth Entry', x: 120, y: 140 })

    // Open or verify Graph tab in right sidebar, select a node, and test Ask action without JSON dump.
    await page.locator('.react-flow').waitFor({ state: 'visible', timeout: 5_000 }).catch(() => undefined)
    if (!(await page.locator('.react-flow').isVisible())) {
      await page.locator('main').getByRole('button', { name: 'Graph', exact: true }).first().click()
    }
    const gotIt = page.getByRole('button', { name: 'Got it', exact: true })
    if (await gotIt.isVisible()) await gotIt.click()
    const authNode = page.locator('.react-flow__node', { hasText: 'Auth Entry' }).first()
    await authNode.waitFor({ state: 'visible', timeout: 15_000 })
    expect(await page.locator('[data-avenlo-graph-input]').count()).toBe(0)

    await authNode.click()
    const askBtn = page.getByRole('button', { name: 'Ask about selection', exact: true })
    const practiceBtn = page.getByRole('button', { name: 'Practice this', exact: true })
    await askBtn.waitFor({ state: 'visible', timeout: 10_000 })
    await practiceBtn.waitFor({ state: 'visible', timeout: 10_000 })

    await askBtn.click()
    await expect.poll(async () => (await composer.textContent()) ?? '').toContain('Auth Entry')
    expect((await composer.textContent()) ?? '').not.toContain('"format":"avenlo-graph"')

    // Open Companion sidebar panel -> Life -> Diary · Reviews -> verify opt-in Auto-scheduling defaults OFF.
    await page.getByRole('button', { name: 'Companion', exact: true }).click()
    const companionRegion = page.getByRole('region', { name: 'Companion', exact: true })
    await companionRegion.waitFor({ state: 'visible', timeout: 15_000 })
    await companionRegion.getByRole('tab', { name: 'Life', exact: true }).click()
    await companionRegion.getByRole('tab', { name: 'Diary · Reviews', exact: true }).click()

    const autoSection = companionRegion.getByRole('region', { name: 'Auto-scheduling', exact: true })
    await autoSection.waitFor({ state: 'visible', timeout: 10_000 })
    const enabledToggle = autoSection.getByLabel('Enable life auto-scheduling')
    expect(await enabledToggle.isChecked()).toBe(true)

    const sessionSelect = autoSection.getByLabel('Target main conversation')
    await sessionSelect.selectOption(session.id)
    expect(await sessionSelect.inputValue()).toBe(session.id)
    await autoSection.getByRole('button', { name: 'Save auto-scheduling', exact: true }).click()
    const lifeSettingsCard = companionRegion.getByLabel('Life settings')
    await lifeSettingsCard.getByText('Scheduled', { exact: true }).waitFor({ timeout: 10_000 })

    await enabledToggle.uncheck()
    await autoSection.getByRole('button', { name: 'Save auto-scheduling', exact: true }).click()
    await expect.poll(() => lifeSettingsCard.getByText('Scheduled', { exact: true }).count()).toBe(0)

    expect(tripwire.pageErrors).toEqual([])
  },
  90_000,
)
