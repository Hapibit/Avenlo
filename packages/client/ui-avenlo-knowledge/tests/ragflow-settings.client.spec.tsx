// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { KnowledgeProfileConfig } from '../src/client/embedding-settings.ts'
import {
  disableRagflowConnection,
  RagflowSettings,
  saveRagflowBinding,
  saveRagflowEndpoint,
} from '../src/client/RagflowSettings.tsx'
import { zh } from '../src/client/locales.ts'
import type { KnowledgeUiKey } from '../src/client/locales.ts'

const t = (key: KnowledgeUiKey) => zh[key]
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const endpoint = 'http://127.0.0.1:9380'

function setup() {
  const snapshot = createSnapshotStore<ConfigFormSnapshot<KnowledgeProfileConfig>>({
    status: 'ready', value: { ragflow: { endpoint, workspaceDatasets: { first: 'dataset-a', second: 'dataset-b' } } },
    user: {}, base: {}, writable: true, revision: 7,
  })
  const profile = {
    getSnapshot: () => snapshot.getSnapshot(), subscribe: (listener: () => void) => snapshot.subscribe(listener),
    mutate: vi.fn(async () => true), set: vi.fn(), unset: vi.fn(),
  }
  const controls = {
    profile,
    connection: vi.fn(async () => ({ active: true, endpoint, keyConfigured: true })),
    setKey: vi.fn(async () => true), create: vi.fn(async () => 'new-id'),
  }
  return { controls, profile }
}

afterEach(() => { document.body.replaceChildren() })

it('saves an endpoint change and detaches the previous server datasets in one revisioned edit', async () => {
  const { profile } = setup()
  expect(await saveRagflowEndpoint(profile, 'https://kb.example.test/rag/', endpoint, 7)).toBe(true)
  expect(profile.mutate).toHaveBeenCalledWith([
    { op: 'set', path: ['ragflow'], value: { endpoint: 'https://kb.example.test/rag', workspaceDatasets: {} } },
  ], 7)
  await expect(saveRagflowEndpoint(profile, 'http://kb.example.test', endpoint, 7)).rejects.toThrow()
  expect(profile.mutate).toHaveBeenCalledTimes(1)
})

it('preserves other workspaces, rejects a duplicate dataset and rejects stale field edits', async () => {
  const { profile } = setup()
  expect(await saveRagflowBinding(profile, 'first', 'dataset-c', 7)).toBe(true)
  expect(profile.mutate).toHaveBeenCalledWith([
    { op: 'set', path: ['ragflow', 'workspaceDatasets', 'first'], value: 'dataset-c' },
  ], 7)
  await expect(saveRagflowBinding(profile, 'first', 'dataset-b', 7)).rejects.toThrow()
  expect(await saveRagflowBinding(profile, 'first', 'dataset-c', 6)).toBe(false)
  expect(profile.mutate).toHaveBeenCalledTimes(1)
})

it('shows the self-hosted service and a write-only key field even without an active Session', async () => {
  const { controls, profile } = setup()
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  try {
    await act(async () => { root.render(<RagflowSettings controls={controls} t={t} onChanged={() => {}} />) })
    expect(element.textContent).toContain(zh.ragflowTitle)
    const input = element.querySelector<HTMLInputElement>('input[type=password]')
    expect(input?.value).toBe('')
    expect(element.querySelector<HTMLInputElement>('input[type=url]')?.value).toBe(endpoint)
    expect(controls.setKey).not.toHaveBeenCalled()
    expect(profile.mutate).not.toHaveBeenCalled()
  } finally {
    await act(async () => { root.unmount() })
  }
})

it('renders remote-only RAGFlow notice without legacy local Docker service controls', async () => {
  const { controls } = setup()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => { root.render(<RagflowSettings controls={controls} t={t} onChanged={() => {}} />) })
    expect(container.textContent).toContain(zh.ragflowRemoteOnlyHint)
    const buttons = [...container.querySelectorAll('button')].map(button => button.textContent)
    expect(buttons).not.toContain('管理本机服务')
    expect(buttons).not.toContain('启动本机 RAGFlow')
    expect(buttons).not.toContain('停止本机 RAGFlow')
    expect(buttons).not.toContain('采用本机服务地址')
    expect(controls.setKey).not.toHaveBeenCalled()
  } finally { await act(async () => { root.unmount() }) }
})

it('syncs revision after partial endpoint+key failure and preserves created dataset id across ragflowConflict retry', async () => {
  const snapshot = createSnapshotStore<ConfigFormSnapshot<KnowledgeProfileConfig>>({
    status: 'ready',
    value: { ragflow: { endpoint, workspaceDatasets: {} } },
    user: {},
    base: {},
    writable: true,
    revision: 7,
  })
  let liveEndpoint = endpoint
  let keyConfigured = true
  const profile = {
    getSnapshot: () => snapshot.getSnapshot(),
    subscribe: (listener: () => void) => snapshot.subscribe(listener),
    mutate: vi.fn(async (ops: ReadonlyArray<{ op: string; path: readonly string[]; value?: unknown }>, rev: number) => {
      const current = snapshot.getSnapshot()
      if (current.revision !== rev) return false
      let nextRagflow = current.value?.ragflow
      for (const op of ops) {
        if (op.op === 'set' && op.path.length === 1 && op.path[0] === 'ragflow') {
          nextRagflow = op.value as KnowledgeProfileConfig['ragflow']
          liveEndpoint = nextRagflow?.endpoint ?? liveEndpoint
        } else if (op.op === 'set' && op.path.length === 3 && op.path[0] === 'ragflow' && op.path[1] === 'workspaceDatasets') {
          const wsId = op.path[2]
          if (wsId !== undefined) {
            nextRagflow = {
              ...(nextRagflow ?? {}),
              workspaceDatasets: { ...(nextRagflow?.workspaceDatasets ?? {}), [wsId]: String(op.value) },
            }
          }
        }
      }
      const nextValue: KnowledgeProfileConfig = {
        ...(current.value ?? {}),
        ...(nextRagflow === undefined ? {} : { ragflow: nextRagflow }),
      }
      snapshot.set({ ...current, value: nextValue, revision: rev + 1 })
      return true
    }),
    set: vi.fn(),
    unset: vi.fn(),
  }
  let failKeyOnce = true
  const controls = {
    profile,
    connection: vi.fn(async () => ({ active: true, endpoint: liveEndpoint, keyConfigured })),
    setKey: vi.fn(async () => {
      if (failKeyOnce) {
        failKeyOnce = false
        keyConfigured = false
        return false
      }
      keyConfigured = true
      return true
    }),
    create: vi.fn(async () => 'ds-created-99'),
  }
  const onChanged = vi.fn()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => {
      root.render(<RagflowSettings controls={controls} workspaceId="ws-1" t={t} onChanged={onChanged} />)
    })

    // 1. Change endpoint AND key simultaneously, where endpoint save succeeds (rev 7 -> 8) and setKey fails
    const urlInput = container.querySelector<HTMLInputElement>('input[type=url]')
    const keyInput = container.querySelector<HTMLInputElement>('input[type=password]')
    const saveConnBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowSaveConnection)
    if (!urlInput || !keyInput || !saveConnBtn) throw new Error('missing inputs')

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(urlInput, 'https://kb2.example.test')
      urlInput.dispatchEvent(new Event('input', { bubbles: true }))
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(keyInput, 'sk-retry')
      keyInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { saveConnBtn.click() })

    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain(zh.ragflowKeyFailed)
    expect(container.textContent).not.toContain(zh.ragflowConflict)

    // Retry saving key at the synced revision 8 (must not deadlock with ragflowConflict)
    const retryKeyInput = container.querySelector<HTMLInputElement>('input[type=password]')
    const retrySaveConnBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowSaveConnection)
    if (!retryKeyInput || !retrySaveConnBtn) throw new Error('missing retry key controls')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(retryKeyInput, 'sk-retry-ok')
      retryKeyInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { retrySaveConnBtn.click() })
    expect(controls.setKey).toHaveBeenCalledTimes(2)
    expect(container.textContent).not.toContain(zh.ragflowConflict)

    // 2. Create dataset succeeds, external revision bumps 8 -> 9 before binding, retryStatus preserves 'ds-created-99'
    controls.create.mockImplementationOnce(async () => {
      const snap = snapshot.getSnapshot()
      snapshot.set({ ...snap, revision: (snap.revision ?? 0) + 1 })
      return 'ds-created-99'
    })
    const createBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowCreate)
    if (!createBtn) throw new Error('missing create button')
    await act(async () => { createBtn.click() })
    expect(container.textContent).toContain(zh.ragflowConflict)

    const retryBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.retryStatus)
    if (!retryBtn) throw new Error('missing retry status button')
    await act(async () => { retryBtn.click() })

    const datasetInput = container.querySelector<HTMLInputElement>('input[type=text]')
    expect(datasetInput?.value).toBe('ds-created-99')
    const bindBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowBind)
    if (!bindBtn) throw new Error('missing bind button')
    await act(async () => { bindBtn.click() })
    expect(snapshot.getSnapshot().value?.ragflow?.workspaceDatasets?.['ws-1']).toBe('ds-created-99')
  } finally {
    await act(async () => { root.unmount() })
  }
})

it('disables active RAGFlow mode via two-step confirm, unsets ragflow config, notifies parent, and reveals local children', async () => {
  const { controls, profile } = setup()
  const onChanged = vi.fn()
  const onActiveChange = vi.fn()
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    expect(await disableRagflowConnection(profile, 6)).toBe(false)
    expect(profile.mutate).not.toHaveBeenCalled()

    await act(async () => {
      root.render(
        <RagflowSettings controls={controls} workspaceId="first" t={t} onChanged={onChanged} onActiveChange={onActiveChange}>
          <div data-local-engine-panel>本地知识库配置</div>
        </RagflowSettings>,
      )
    })
    expect(onActiveChange).toHaveBeenLastCalledWith(true)
    expect(container.querySelector('[data-local-engine-panel]')).toBeNull()

    const saveConnBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowSaveConnection)
    expect(saveConnBtn?.disabled).toBe(true)
    expect(saveConnBtn?.getAttribute('title')).toBe(zh.ragflowSaveConnectionDisabledHint)

    const disableBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowDisableButton)
    expect(disableBtn).toBeDefined()
    expect(disableBtn?.className).toContain('dangerButton')
    await act(async () => { disableBtn?.click() })

    expect(profile.mutate).not.toHaveBeenCalled()
    expect(container.textContent).toContain(zh.ragflowDisablePrompt)

    const confirmBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowDisableConfirm)
    expect(confirmBtn).toBeDefined()
    expect(confirmBtn?.className).toContain('dangerButton')
    await act(async () => { confirmBtn?.click() })

    expect(profile.mutate).toHaveBeenCalledWith([{ op: 'unset', path: ['ragflow'] }], 7)
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(onActiveChange).toHaveBeenLastCalledWith(false)
    expect(container.textContent).toContain(zh.ragflowDisabledNotice)
    expect(container.querySelector('[data-local-engine-panel]')).not.toBeNull()

    const reconnectBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent === zh.ragflowReconnectButton)
    expect(reconnectBtn).toBeDefined()
    await act(async () => { reconnectBtn?.click() })
    expect(onActiveChange).toHaveBeenLastCalledWith(true)
    expect(container.querySelector('[data-local-engine-panel]')).toBeNull()
  } finally {
    await act(async () => { root.unmount() })
  }
})
