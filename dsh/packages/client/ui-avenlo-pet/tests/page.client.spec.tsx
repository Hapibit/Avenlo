// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PetPage, type PetPageProps } from '../src/client/PetPage.tsx'
import { isPetRevisionConflictError } from '../src/client/usePetProfileDraft.ts'
import { NS, zh } from '../src/client/locales.ts'
import { petFixture } from './fixture.client.ts'
import { createTestPetPageProps } from './test-pet-page-props.client.ts'
import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { PetCollectionView, SelectedPetView } from '../src/client/types.ts'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'

afterEach(cleanup)
const messages: Readonly<Record<string, string>> = { ...commonZh, ...zh }
const translate: TranslateNS<typeof NS> = (key, params) => {
  const message = messages[key] ?? key
  return message.replace(/\{([^}]+)\}/gu, (match: string, name: string) =>
    params !== undefined && Object.hasOwn(params, name) ? String(params[name]) : match)
}
function fixture() {
  const view = petFixture()
  const configure = vi.fn<PetPageProps['configure']>(async () => view)
  const props = createTestPetPageProps(view, {
    desktopAvailable: false,
    t: translate,
    configure,
  })
  return { view, props, configure }
}

function collectionFixture() {
  const f = fixture()
  const cat = petFixture()
  cat.revision = 8
  cat.profile.name = '小猫'
  const collection: PetCollectionView = { revision: 7, pets: [
    { petId: 'avenlo-pet', name: f.view.profile.name, placement: f.view.placement },
    { petId: 'pet-cat', name: cat.profile.name, placement: cat.placement },
  ] }
  let selected: SelectedPetView | undefined = { petId: 'avenlo-pet', view: f.view }
  f.props.usePetCollection = select => select(collection)
  f.props.useCollectionStatus = select => select('ready')
  f.props.useSelectedPet = select => select(selected)
  const show = (petId: string, view?: PetView) => { selected = { petId, view: view ?? (petId === 'pet-cat' ? cat : f.view) } }
  return { ...f, cat, collection, show }
}

it('does not fall back to a legacy pet while the collection is loading', () => {
  const f = fixture()
  f.props.useCollectionStatus = select => select('loading')
  render(<PetPage {...f.props} />)
  expect(screen.getByText('正在读取宠物列表…')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: zh.petName })).toBeNull()
  expect(f.configure).not.toHaveBeenCalled()
})

it('hides stale pets after collection failure and offers an explicit retry', () => {
  const f = collectionFixture()
  f.props.useCollectionStatus = select => select('failed')
  render(<PetPage {...f.props} />)
  expect(screen.getByRole('alert').textContent).toContain(zh.collectionReadFailed)
  expect(screen.queryByRole('button', { name: '选择宠物 小鱼' })).toBeNull()
  expect(screen.queryByRole('textbox', { name: zh.petName })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: zh.retryCollection }))
  expect(f.props.retryCollection).toHaveBeenCalledOnce()
})

it('gives a current transport error precedence over an older ready frame', () => {
  const f = fixture()
  f.props.desktopAvailable = true
  f.view.renderer.ready = true
  f.props.useDesktopError = select => select(true)
  render(<PetPage {...f.props} />)
  expect(screen.queryByText(zh.ready)).toBeNull()
  expect(screen.getByText(zh.offline)).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toContain(zh.desktopFailed)
})

it('adds a named pet from the selected template and selects the returned identity', async () => {
  const f = collectionFixture()
  render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '+ 添加宠物' }))
  fireEvent.change(screen.getByRole('textbox', { name: '新宠物名称' }), { target: { value: '小狗' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认添加宠物' })) })
  expect(f.props.addPet).toHaveBeenCalledWith('avenlo-pet', '小狗', 7, expect.any(AbortSignal))
  expect(f.props.selectPet).toHaveBeenCalledWith('pet-new')
})

it('keeps the new pet selected while its collection frame is still arriving', async () => {
  const f = collectionFixture()
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '+ 添加宠物' }))
  fireEvent.change(screen.getByRole('textbox', { name: '新宠物名称' }), { target: { value: '小狗' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认添加宠物' })) })
  expect(screen.getByText('正在切换桌宠…')).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: zh.petName })).toBeNull()
  const puppy = petFixture(); puppy.profile.name = '小狗'
  f.collection.pets.push({ petId: 'pet-new', name: '小狗', placement: puppy.placement })
  f.collection.revision = 8
  f.show('pet-new', puppy); mounted.rerender(<PetPage {...f.props} />)
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: zh.petName }).value).toBe('小狗')
})

it('keeps the current pet selected and reports a collection conflict on add failure', async () => {
  const f = collectionFixture()
  f.props.addPet = vi.fn(async () => { throw new Error('pet: revision conflict') })
  render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '+ 添加宠物' }))
  fireEvent.change(screen.getByRole('textbox', { name: '新宠物名称' }), { target: { value: '小狗' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认添加宠物' })) })
  expect(f.props.selectPet).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toContain('revision conflict')
})

it('preserves each pet draft while switching and waits for the requested owner frame', () => {
  const f = collectionFixture()
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '小鱼草稿' } })
  fireEvent.click(screen.getByRole('button', { name: '选择宠物 小猫' }))
  expect(f.props.selectPet).toHaveBeenCalledWith('pet-cat')
  expect(screen.getByText('正在切换桌宠…')).toBeTruthy()
  const savingWhileLoading = screen.queryByRole<HTMLButtonElement>('button', { name: zh.save })
  expect(savingWhileLoading === null || savingWhileLoading.disabled).toBe(true)
  f.show('pet-cat'); mounted.rerender(<PetPage {...f.props} />)
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: zh.petName }).value).toBe('小猫')
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '小猫草稿' } })
  fireEvent.click(screen.getByRole('button', { name: '选择宠物 小鱼' }))
  f.show('avenlo-pet'); mounted.rerender(<PetPage {...f.props} />)
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: zh.petName }).value).toBe('小鱼草稿')
})

it('follows the surviving pet after external deletion without losing its draft', () => {
  const f = collectionFixture()
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '选择宠物 小猫' }))
  f.show('pet-cat'); mounted.rerender(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '小猫草稿' } })
  fireEvent.click(screen.getByRole('button', { name: '选择宠物 小鱼' }))
  f.show('avenlo-pet'); mounted.rerender(<PetPage {...f.props} />)
  f.collection.pets.splice(0, 1)
  f.collection.revision = 8
  f.show('pet-cat'); mounted.rerender(<PetPage {...f.props} />)
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: zh.petName }).value).toBe('小猫草稿')
})

it('prevents deleting or copying a saving pet while allowing a switch to another pet', async () => {
  const f = collectionFixture()
  let complete: (value: PetView) => void = () => {}
  f.props.configurePet = vi.fn(async () => await new Promise<PetView>((resolve) => { complete = resolve }))
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: zh.save }))
  expect(screen.getByRole('button', { name: '删除宠物 小鱼' })).toHaveProperty('disabled', true)
  expect(screen.getByRole('button', { name: '+ 添加宠物' })).toHaveProperty('disabled', true)
  const selectCat = screen.getByRole('button', { name: '选择宠物 小猫' })
  expect(selectCat).toHaveProperty('disabled', false)
  fireEvent.click(selectCat)
  f.show('pet-cat'); mounted.rerender(<PetPage {...f.props} />)
  expect(screen.getByRole('button', { name: '删除宠物 小猫' })).toHaveProperty('disabled', false)
  expect(screen.getByRole('button', { name: '+ 添加宠物' })).toHaveProperty('disabled', false)
  await act(async () => { complete(f.view) })
})

it.each(['add', 'remove'] as const)('blocks writes to the pet while %s is pending but permits editing another pet', async (operation) => {
  const f = collectionFixture()
  let finishAdd: (value: { petId: string }) => void = () => {}
  let finishRemove: () => void = () => {}
  f.props.addPet = vi.fn(async () => await new Promise<{ petId: string }>((resolve) => { finishAdd = resolve }))
  f.props.removePet = vi.fn(async () =>{  await new Promise<void>((resolve) => { finishRemove = resolve }) })
  const mounted = render(<PetPage {...f.props} />)
  if (operation === 'add') {
    fireEvent.click(screen.getByRole('button', { name: '+ 添加宠物' }))
    fireEvent.change(screen.getByRole('textbox', { name: '新宠物名称' }), { target: { value: '小狗' } })
    fireEvent.click(screen.getByRole('button', { name: '确认添加宠物' }))
  } else {
    fireEvent.click(screen.getByRole('button', { name: '删除宠物 小鱼' }))
    fireEvent.click(screen.getByRole('button', { name: '确认删除宠物 小鱼' }))
  }
  expect(screen.getByRole('button', { name: zh.save })).toHaveProperty('disabled', true)
  fireEvent.click(screen.getByRole('button', { name: '选择宠物 小猫' }))
  f.show('pet-cat'); mounted.rerender(<PetPage {...f.props} />)
  expect(screen.getByRole('button', { name: zh.save })).toHaveProperty('disabled', false)
  await act(async () => { if (operation === 'add') finishAdd({ petId: 'pet-new' }); else finishRemove() })
  expect(f.props.selectPet).toHaveBeenLastCalledWith('pet-cat')
})

it('attributes a late save to its original pet after the user switches', async () => {
  const f = collectionFixture()
  let complete: (value: PetView) => void = () => {}
  f.props.configurePet = vi.fn(async () => await new Promise<PetView>((resolve) => { complete = resolve }))
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '小鱼草稿' } })
  fireEvent.click(screen.getByRole('button', { name: zh.save }))
  expect(f.props.configurePet).toHaveBeenCalledWith('avenlo-pet', expect.anything(), 3, expect.any(AbortSignal))
  fireEvent.click(screen.getByRole('button', { name: '选择宠物 小猫' }))
  f.show('pet-cat'); mounted.rerender(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '小猫草稿' } })
  await act(async () => { complete(f.view) })
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: zh.petName }).value).toBe('小猫草稿')
  expect(screen.queryByText(zh.saved)).toBeNull()
})

it('imports files for the initiating pet even when selection changes during file reading', async () => {
  const f = collectionFixture()
  f.props.desktopAvailable = true
  const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }] })
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByLabelText(zh.manifest), { target: { files: [new File([manifest], 'manifest.json', { type: 'application/json' })] } })
  fireEvent.change(screen.getByLabelText(zh.videos), { target: { files: [new File(['hello'], 'idle.webm')] } })
  fireEvent.click(screen.getByRole('button', { name: zh.import }))
  fireEvent.click(screen.getByRole('button', { name: '选择宠物 小猫' }))
  f.show('pet-cat'); mounted.rerender(<PetPage {...f.props} />)
  await waitFor(() => { expect(f.props.importPetAppearance).toHaveBeenCalledWith(
    'avenlo-pet', manifest, [{ path: 'idle.webm', dataBase64: 'aGVsbG8=' }], 3, expect.any(AbortSignal),
  ) })
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: zh.petName }).value).toBe('小猫')
})

it('requires confirmation before deleting the selected pet and selects a survivor', async () => {
  const f = collectionFixture()
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '选择宠物 小猫' }))
  f.show('pet-cat'); mounted.rerender(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '删除宠物 小猫' }))
  expect(f.props.removePet).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除宠物 小猫' })) })
  expect(f.props.removePet).toHaveBeenCalledWith('pet-cat', 7, expect.any(AbortSignal))
  expect(f.props.selectPet).toHaveBeenLastCalledWith('avenlo-pet')
})

it('keeps at least one pet and leaves it selected after a failed deletion', async () => {
  const f = collectionFixture()
  f.collection.pets.splice(1, 1)
  const mounted = render(<PetPage {...f.props} />)
  expect(screen.getByRole('button', { name: '删除宠物 小鱼' })).toHaveProperty('disabled', true)
  f.collection.pets.push({ petId: 'pet-cat', name: f.cat.profile.name, placement: f.cat.placement })
  f.props.removePet = vi.fn(async () => { throw new Error('pet: revision conflict') })
  mounted.rerender(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '删除宠物 小鱼' }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除宠物 小鱼' })) })
  expect(f.props.selectPet).not.toHaveBeenCalled()
  expect(screen.getByRole('alert').textContent).toContain('revision conflict')
})

it('shows a truthful empty state and desktop requirement without simulated animation', () => {
  const f = fixture()
  render(<PetPage {...f.props} />)
  expect(screen.getByText(zh.empty)).toBeTruthy()
  expect(screen.getByText(zh.desktopRequired)).toBeTruthy()
  expect(screen.getAllByRole('button', { name: zh.show })[0]).toHaveProperty('disabled', true)
  expect(document.querySelector('video')).toBeNull()
})

it('renders nothing but a loading line until the live pet view arrives', () => {
  const f = fixture()
  f.props.usePetView = select => select(undefined)
  render(<PetPage {...f.props} />)
  expect(screen.getByRole('status').textContent).toContain(zh.loading)
  expect(screen.queryByText(zh.configTitle)).toBeNull()
})

it('writes growth using the durable revision and waits for the owner frame before toggling', async () => {
  const f = fixture()
  render(<PetPage {...f.props} />)
  await act(async () => { fireEvent.click(screen.getByRole('switch', { name: zh.growthEnabled })) })
  expect(f.configure).toHaveBeenCalledWith({ growth: { enabled: true } }, 3, expect.any(AbortSignal))
  expect(screen.getByRole('switch', { name: zh.growthEnabled }).getAttribute('aria-checked')).toBe('false')
  expect(screen.getByRole('status').textContent).toContain(zh.saved)
})

it('keeps the available-actions card and renderer receipts out of settings', () => {
  const f = fixture()
  f.props.desktopAvailable = true
  f.view.appearance = { id: 'fish', version: '1', revision: 7, actions: [{ name: 'wave', role: 'action' }] }
  f.view.renderer.ready = true
  render(<PetPage {...f.props} />)
  expect(screen.queryByRole('heading', { name: '可用动作' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'wave' })).toBeNull()
  expect(screen.queryByRole('button', { name: '停止动作' })).toBeNull()
})

it('applies a growth mapping through the owner and does not claim candidate persistence before confirmation', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  f.view.growth.stages = [{ id: 'grown', label: '长大', appearanceId: 'fish-grown', appearanceVersion: '2' }]
  render(<PetPage {...f.props} />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: `${zh.applyStage} 长大` })) })
  expect(f.configure).toHaveBeenCalledWith({ growth: { currentStageId: 'grown' } }, 3, expect.any(AbortSignal))
  expect(screen.getByRole('status').textContent).toContain(zh.prepared)
})

it('shows growth stages without internal appearance identifiers', () => {
  const f = fixture()
  f.view.appearance = { id: 'fish', version: '1', revision: 1, actions: [] }
  f.view.growth.currentStageId = 'first'
  f.view.growth.stages = [{ id: 'first', label: '第一形态', appearanceId: 'dafeiyu-form1', appearanceVersion: '1' }]
  render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByText(zh.growth))
  const section = screen.getByRole('region', { name: zh.growth })
  expect(within(section).getByText('先切换到喜欢的形象，再将它添加为成长阶段。')).toBeTruthy()
  expect(within(section).getByText('新阶段将使用当前形象。')).toBeTruthy()
  expect(within(section).getByText('第一形态')).toBeTruthy()
  expect(within(section).getByText('当前阶段')).toBeTruthy()
  expect(within(section).queryByText(/dafeiyu-form1/)).toBeNull()
  expect(within(section).getByRole('button', { name: '应用阶段 第一形态' })).toBeTruthy()
  expect(within(section).getByRole('button', { name: '编辑阶段 第一形态' })).toBeTruthy()
  expect(within(section).getByRole('button', { name: '删除阶段 第一形态' })).toBeTruthy()
})

it('links an existing standing appearance as stage 1 only on explicit selection', async () => {
  const f = fixture()
  f.view.appearance = { id: 'standing', version: '1', revision: 1, actions: [] }
  const page = render(<PetPage {...f.props} />)
  expect(f.configure).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.useCurrentAsFirstStage })) })
  expect(f.configure).toHaveBeenCalledWith({ growth: {
    stages: [{ id: 'stage-1', label: '阶段 1', appearanceId: 'standing', appearanceVersion: '1' }],
    currentStageId: 'stage-1',
  } }, 3, expect.any(AbortSignal))
  f.view.growth = { enabled: false, stages: [
    { id: 'custom', label: '旧形态', appearanceId: 'other', appearanceVersion: '2' },
  ], currentStageId: null }
  page.rerender(<PetPage {...f.props} />)
  expect(screen.queryByRole('button', { name: zh.useCurrentAsFirstStage })).toBeNull()
  expect(screen.getByText('旧形态')).toBeTruthy()
})

it('adds a named stage from the confirmed appearance without asking for technical identifiers', async () => {
  const f = fixture()
  f.view.appearance = { id: 'fish', version: '1', revision: 7, actions: [] }
  f.view.growth.stages = [{ id: 'stage-1', label: '已有阶段', appearanceId: 'old', appearanceVersion: '1' }]
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: '阶段名称' }), { target: { value: '幼年' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '添加阶段' })) })
  expect(f.configure).toHaveBeenCalledWith({ growth: { stages: [
    { id: 'stage-1', label: '已有阶段', appearanceId: 'old', appearanceVersion: '1' },
    { id: 'stage-2', label: '幼年', appearanceId: 'fish', appearanceVersion: '1' },
  ] } }, 3, expect.any(AbortSignal))
})

it('does not offer to add a stage without a confirmed current appearance', () => {
  const f = fixture()
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: '阶段名称' }), { target: { value: '幼年' } })
  expect(screen.getByRole('button', { name: '添加阶段' })).toHaveProperty('disabled', true)
  expect(f.configure).not.toHaveBeenCalled()
})

it('confirms removal of the current stage and keeps the current appearance', async () => {
  const f = fixture()
  f.view.growth.currentStageId = 'grown'
  f.view.growth.stages = [
    { id: 'small', label: '幼年', appearanceId: 'small-fish', appearanceVersion: '1' },
    { id: 'grown', label: '长大', appearanceId: 'grown-fish', appearanceVersion: '2' },
  ]
  render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '删除阶段 长大' }))
  expect(f.configure).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除 长大' })) })
  expect(f.configure).toHaveBeenCalledWith({ growth: {
    currentStageId: null,
    stages: [{ id: 'small', label: '幼年', appearanceId: 'small-fish', appearanceVersion: '1' }],
  } }, 3, expect.any(AbortSignal))
})

it('renames a stage without changing its identity or mapped appearance', async () => {
  const f = fixture()
  f.view.growth.stages = [{ id: 'grown', label: '长大', appearanceId: 'fish', appearanceVersion: '2' }]
  render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '编辑阶段 长大' }))
  fireEvent.change(screen.getByRole('textbox', { name: '阶段名称' }), { target: { value: '成年' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存阶段' })) })
  expect(f.configure).toHaveBeenCalledWith({ growth: { stages: [
    { id: 'grown', label: '成年', appearanceId: 'fish', appearanceVersion: '2' },
  ] } }, 3, expect.any(AbortSignal))
})

it('prevents another stage application while an appearance is being confirmed', () => {
  const f = fixture()
  f.props.desktopAvailable = true
  f.view.growth.stages = [{ id: 'grown', label: '长大', appearanceId: 'fish', appearanceVersion: '2' }]
  f.view.pendingAppearance = { requestId: 'pending', id: 'fish', version: '2', revision: 1, actions: [] }
  render(<PetPage {...f.props} />)
  expect(screen.getByRole('button', { name: '应用阶段 长大' })).toHaveProperty('disabled', true)
  expect(f.configure).not.toHaveBeenCalled()
})

it('shows a growth write failure beside the growth controls', async () => {
  const f = fixture()
  f.props.configure = vi.fn(async () => { throw new Error('pet: revision conflict') })
  render(<PetPage {...f.props} />)
  await act(async () => { fireEvent.click(screen.getByRole('switch', { name: zh.growthEnabled })) })
  const growth = screen.getByRole('region', { name: '形态成长' })
  expect(within(growth).getByRole('alert').textContent).toContain('revision conflict')
})

it('aborts an in-flight settings write when the control page unmounts', async () => {
  const f = fixture()
  let signal: AbortSignal | undefined
  f.props.configure = vi.fn<PetPageProps['configure']>(async (_update, _revision, requestSignal) => {
    signal = requestSignal
    return await new Promise<PetView>(() => {})
  })
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('switch', { name: zh.growthEnabled }))
  expect(signal?.aborted).toBe(false)
  mounted.unmount()
  expect(signal?.aborted).toBe(true)
})

it('uploads only the selected manifest and video contents without a client filesystem root', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  const manifest = JSON.stringify({ id: 'fish', version: '1', actions: [{ name: 'idle', file: 'idle.webm', role: 'idle' }, { name: 'wave', file: 'wave.mov', role: 'action' }] })
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByLabelText(zh.manifest), { target: { files: [new File([manifest], 'manifest.json', { type: 'application/json' })] } })
  fireEvent.change(screen.getByLabelText(zh.videos), { target: { files: [new File(['hello'], 'idle.webm'), new File(['world'], 'wave.mov')] } })
  fireEvent.click(screen.getByRole('button', { name: zh.import }))
  await waitFor(() =>{  expect(f.props.importAppearance).toHaveBeenCalledWith(manifest, [
    { path: 'idle.webm', dataBase64: 'aGVsbG8=' }, { path: 'wave.mov', dataBase64: 'd29ybGQ=' },
  ], 3, expect.any(AbortSignal)) })
  expect(screen.getAllByText(zh.noAppearance).length).toBeGreaterThan(0)
  expect(screen.queryByText(zh.submitted)).toBeNull()
})

it('asks for confirmation and only removes the selected unreferenced appearance version', async () => {
  const f = fixture()
  const list = vi.fn(() => Promise.resolve([
    { id: 'standing', version: '1', bytes: 1000, used: true },
    { id: 'unused', version: '2', bytes: 1000, used: false },
  ]))
  const remove = vi.fn(() => Promise.resolve())
  render(<PetPage {...f.props} listCustomAppearances={list} removeCustomAppearance={remove} />)
  expect(screen.queryByRole('button', { name: zh.loadCustomAppearances })).toBeNull()
  await waitFor(() => {
    expect(screen.getByRole('button', { name: '删除形象 standing · 1' })).toHaveProperty('disabled', true)
  })
  fireEvent.click(screen.getByRole('button', { name: '删除形象 unused · 2' }))
  expect(remove).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认删除形象' })) })
  expect(remove).toHaveBeenCalledWith('unused', '2', expect.any(AbortSignal))
  expect(screen.queryByRole('button', { name: '删除形象 unused · 2' })).toBeNull()
})

it('keeps nested video paths relative to the selected manifest directory', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  const makeFile = (path: string, content: string) => {
    const file = new File([content], path.split('/').at(-1) ?? '')
    Object.defineProperty(file, 'webkitRelativePath', { value: path })
    return file
  }
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByLabelText(zh.appearanceFolder), { target: { files: [
    makeFile('my-pet/manifest.json', '{"id":"my-pet"}'),
    makeFile('my-pet/states/idle.webm', 'idle'),
    makeFile('my-pet/gestures/idle.webm', 'wave'),
  ] } })
  fireEvent.click(screen.getByRole('button', { name: zh.import }))
  await waitFor(() => { expect(f.props.importAppearance).toHaveBeenCalledWith('{"id":"my-pet"}', [
    { path: 'states/idle.webm', dataBase64: 'aWRsZQ==' },
    { path: 'gestures/idle.webm', dataBase64: 'd2F2ZQ==' },
  ], 3, expect.any(AbortSignal)) })
})

it('requests an imported appearance without changing last-good display before an owner confirmation frame', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  f.view.appearance = { id: 'original', version: '1', revision: 2, actions: [] }
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.appearanceId }), { target: { value: 'grown' } })
  fireEvent.change(screen.getByRole('textbox', { name: zh.appearanceVersion }), { target: { value: '2' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.applyAppearance })) })
  expect(f.configure).toHaveBeenCalledWith({ appearance: { id: 'grown', version: '2' } }, 3, expect.any(AbortSignal))
  expect(screen.getAllByText('自定义形象（版本 1）').length).toBeGreaterThan(0)
  expect(screen.queryByText('original · 1')).toBeNull()
  expect(screen.getByRole('status').textContent).toContain(zh.prepared)
})

it('does not create a native preparation that cannot finish in a browser-only control page', () => {
  const f = fixture()
  f.view.appearance = { id: 'original', version: '1', revision: 2, actions: [] }
  f.view.growth.stages = [{ id: 'grown', label: '成长形态', appearanceId: 'grown', appearanceVersion: '2' }]
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.appearanceId }), { target: { value: 'grown' } })
  fireEvent.change(screen.getByRole('textbox', { name: zh.appearanceVersion }), { target: { value: '2' } })
  expect(screen.getByRole('button', { name: zh.applyAppearance })).toHaveProperty('disabled', true)
  expect(screen.getByRole('button', { name: `${zh.applyStage} 成长形态` })).toHaveProperty('disabled', true)
  fireEvent.click(screen.getByRole('button', { name: zh.applyAppearance }))
  expect(f.configure).not.toHaveBeenCalled()
  expect(f.props.importAppearance).not.toHaveBeenCalled()
})

it('keeps one visibility control and one save action in their owning cards', () => {
  const f = fixture()
  f.view.appearance = { id: 'fish', version: '1', revision: 1, actions: [] }
  f.view.enabled = true
  render(<PetPage {...f.props} />)
  expect(screen.getAllByRole('button', { name: zh.hide })).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: zh.save })).toHaveLength(1)
})

it('saves either whisper switch immediately without saving unrelated drafts', async () => {
  const f = fixture()
  let stored = f.view
  f.configure.mockImplementation(async (update, revision) => {
    stored = { ...stored, revision: revision + 1, profile: { ...stored.profile, ...update.profile } }
    return stored
  })
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '未保存的名字' } })

  fireEvent.click(screen.getByRole('switch', { name: zh.whisperFeature }))
  await waitFor(() => { expect(screen.getByRole('switch', { name: zh.whisperFeature }).getAttribute('aria-checked')).toBe('true') })
  expect(f.configure).toHaveBeenNthCalledWith(1, {
    profile: { automaticWhisper: { enabled: true, minMinutes: 60, maxMinutes: 180 } },
  }, f.view.revision, expect.any(AbortSignal))
  await waitFor(() => { expect(screen.getByRole('switch', { name: zh.voiceBroadcast })).toHaveProperty('disabled', false) })
  fireEvent.click(screen.getByRole('switch', { name: zh.voiceBroadcast }))
  await waitFor(() => { expect(screen.getByRole('switch', { name: zh.voiceBroadcast }).getAttribute('aria-checked')).toBe('true') })
  expect(f.configure).toHaveBeenNthCalledWith(2, { profile: { voiceBroadcast: true } }, f.view.revision + 1, expect.any(AbortSignal))
  expect(screen.getByRole('textbox', { name: zh.petName })).toHaveProperty('value', '未保存的名字')
  expect(stored.profile.name).toBe(f.view.profile.name)
})

it('keeps a failed whisper switch at the saved value and reports the failure beside the settings', async () => {
  const f = fixture()
  f.configure.mockRejectedValue(new Error('fixture persistence failure'))
  render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('switch', { name: zh.voiceBroadcast }))
  await screen.findByText('碎碎念设置保存失败，请重试。')
  expect(screen.getByRole('switch', { name: zh.voiceBroadcast }).getAttribute('aria-checked')).toBe('false')
})

it('commits the current minute draft when enabling whispers and leaves other edits unsaved', async () => {
  const f = fixture()
  f.configure.mockImplementation(async (update, revision) => ({
    ...f.view, revision: revision + 1, profile: { ...f.view.profile, ...update.profile },
  }))
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '未保存的名字' } })
  fireEvent.change(screen.getByRole('spinbutton', { name: zh.whisperMinimum }), { target: { value: '90' } })
  fireEvent.change(screen.getByRole('spinbutton', { name: zh.whisperMaximum }), { target: { value: '240' } })
  fireEvent.click(screen.getByRole('switch', { name: zh.whisperFeature }))
  await waitFor(() => {
    expect(screen.getByRole('switch', { name: zh.whisperFeature }).getAttribute('aria-checked')).toBe('true')
  })
  expect(f.configure).toHaveBeenCalledExactlyOnceWith({
    profile: { automaticWhisper: { enabled: true, minMinutes: 90, maxMinutes: 240 } },
  }, f.view.revision, expect.any(AbortSignal))
  expect(screen.getByRole('textbox', { name: zh.petName })).toHaveProperty('value', '未保存的名字')
})

it('shows newly confirmed minutes when an older draft loses its revision', () => {
  const f = fixture()
  const { rerender } = render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('spinbutton', { name: zh.whisperMinimum }), { target: { value: '90' } })
  f.view.revision++
  f.view.profile.automaticWhisper = { enabled: false, minMinutes: 125, maxMinutes: 200 }
  rerender(<PetPage {...f.props} />)
  expect(screen.getByRole('spinbutton', { name: zh.whisperMinimum })).toHaveProperty('value', '125')
  expect(screen.getByRole('spinbutton', { name: zh.whisperMaximum })).toHaveProperty('value', '200')
})

it('offers the narration voice shortcut through the registered settings section', () => {
  const f = fixture()
  const openSection = vi.fn()
  render(<PetPage {...f.props} openSection={openSection} />)
  fireEvent.click(screen.getByRole('button', { name: zh.voiceBroadcastSettings }))
  expect(openSection).toHaveBeenCalledExactlyOnceWith('avenlo-voice')
})

it('saves automatic whisper intervals and rejects an invalid interval', async () => {
  const f = fixture()
  f.view.profile.automaticWhisper = { enabled: true, minMinutes: 60, maxMinutes: 180 }
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('spinbutton', { name: zh.whisperMinimum }), { target: { value: '90' } })
  fireEvent.change(screen.getByRole('spinbutton', { name: zh.whisperMaximum }), { target: { value: '240' } })
  fireEvent.click(screen.getByRole('button', { name: zh.save }))
  await waitFor(() => {
    const call = f.configure.mock.lastCall
    expect(call?.[0].profile?.automaticWhisper).toEqual({ enabled: true, minMinutes: 90, maxMinutes: 240 })
    expect(typeof call?.[1]).toBe('number')
    expect(call?.[2]).toBeInstanceOf(AbortSignal)
  })
  fireEvent.change(screen.getByRole('spinbutton', { name: zh.whisperMinimum }), { target: { value: '300' } })
  expect(screen.getByRole('button', { name: zh.save })).toHaveProperty('disabled', true)
})

it('renders core pet settings directly while collapsing size and margin pixel parameters into one compact disclosure', () => {
  const f = fixture()
  render(<PetPage {...f.props} />)
  for (const label of [zh.petName, zh.positionCorner, zh.proactiveChatFeature, zh.proactiveVoiceEnabled]) {
    expect(screen.getByLabelText(label).closest('details')).toBeNull()
  }
  for (const label of [zh.growth, zh.importTitle, zh.physicsTitle, zh.desktopInteractionTitle]) {
    expect(screen.getByText(label).closest('details')).toBeNull()
  }
  expect(screen.getByLabelText(zh.startupGreetingLines).closest('details')).toBeNull()
  const detailsList = document.querySelectorAll<HTMLDetailsElement>('details')
  expect(detailsList).toHaveLength(1)
  const sizeDetails = detailsList[0]!
  expect(sizeDetails.hasAttribute('data-pet-size-margins-details')).toBe(true)
  expect(sizeDetails.open).toBe(false)
  for (const label of [zh.petSize, zh.screenLimit, zh.offsetX, zh.offsetY]) {
    expect(screen.getByLabelText(label).closest('details')).toBe(sizeDetails)
  }
  expect(screen.queryByText('拖文件喂桌宠')).toBeNull()
})

it('hides unsupported placeholders in the legacy pet view while keeping implemented controls', () => {
  const f = fixture()
  render(<PetPage {...f.props} />)
  expect(screen.queryByText('自动余额提示')).toBeNull()
  expect(screen.getByText(zh.whisperFeature)).toBeTruthy()
  expect(screen.getByText('可在桌宠右键菜单手动触发碎碎念。')).toBeTruthy()
  expect(screen.getByRole('switch', { name: zh.whisperFeature }).getAttribute('aria-checked')).toBe('false')
  expect(screen.getByRole('switch', { name: zh.voiceBroadcast }).getAttribute('aria-checked')).toBe('false')
  expect(screen.queryByText('人设（可选）')).toBeNull()
  expect(screen.queryByText('宠物互撞')).toBeNull()
  expect(screen.queryByRole('button', { name: zh.addPet })).toBeNull()
  expect(screen.getByText(zh.collisionShake)).toBeTruthy()
  expect(screen.queryByText('未接通')).toBeNull()
  expect(screen.queryByLabelText('显示位置')).toBeNull()
  expect(screen.queryAllByText('桌面应用管理')).toHaveLength(0)
})

it('leaves supported pet behavior toggles editable', () => {
  const f = fixture()
  render(<PetPage {...f.props} />)
  expect(screen.getByRole('switch', { name: zh.workFeature })).toHaveProperty('disabled', false)
  expect(screen.getByRole('switch', { name: zh.topBounce })).toHaveProperty('disabled', false)
  expect(screen.getByRole('switch', { name: zh.collisionShake })).toHaveProperty('disabled', false)
  expect(screen.getByRole('switch', { name: zh.clickSound })).toHaveProperty('disabled', false)
  expect(screen.getByRole('switch', { name: zh.systemNotify })).toHaveProperty('disabled', false)
  expect(screen.getByRole('switch', { name: zh.lockScreen })).toHaveProperty('disabled', false)
  expect(screen.queryByRole('switch', { name: '系统托盘' })).toBeNull()
  expect(screen.queryByRole('switch', { name: '摇一摇抛出' })).toBeNull()
  expect(screen.queryByRole('switch', { name: '倾斜控制重力' })).toBeNull()
})

it('collapses desktop-only toggles and placement into one summary in web carrier mode while keeping clickSound editable', () => {
  const f = fixture()
  f.props.desktopAvailable = true
  f.props.isWebCarrier = true
  render(<PetPage {...f.props} />)
  expect(screen.getByRole('switch', { name: zh.clickSound })).toHaveProperty('disabled', false)
  expect(screen.getByText(zh.webDesktopOnlySummaryTitle)).toBeTruthy()
  expect(screen.queryByText(zh.petList)).toBeNull()
  expect(screen.queryByRole('switch', { name: zh.systemNotify })).toBeNull()
  expect(screen.queryByRole('switch', { name: zh.lockScreen })).toBeNull()
  expect(screen.queryByRole('spinbutton', { name: zh.x })).toBeNull()
  expect(screen.queryByRole('spinbutton', { name: zh.y })).toBeNull()
  expect(screen.queryByRole('button', { name: zh.savePlacement })).toBeNull()
  expect(screen.queryByRole('button', { name: zh.voiceHotkeyLabel })).toBeNull()
  expect(screen.queryByRole('switch', { name: zh.ambientSightEnabled })).toBeNull()
  expect(screen.queryByRole('switch', { name: zh.desktopWatchEnabled })).toBeNull()
  expect(screen.queryByRole('switch', { name: zh.edgePeekEnabled })).toBeNull()
  expect(screen.queryByRole('switch', { name: zh.windowSupervisorEnabled })).toBeNull()
})

it.each([
  { screenWidth: 1280, requested: 320, percent: 20 },
  { screenWidth: 1344, requested: 462, percent: 20 },
  { screenWidth: 600, requested: 462, percent: 20 },
  { screenWidth: 600, requested: 462, percent: 1 },
  { screenWidth: 600, requested: 16, percent: 1 },
])('preserves the $requested px setting and cross-screen placement on a $screenWidth px screen', async ({ screenWidth, requested, percent }) => {
  const f = fixture()
  f.view.profile.sizePercent = percent
  f.view.profile.sizePx = requested
  f.view.placement = { x: -1100, y: 40, width: 150, height: 150 }
  const width = Object.getOwnPropertyDescriptor(window.screen, 'availWidth')
  const height = Object.getOwnPropertyDescriptor(window.screen, 'availHeight')
  Object.defineProperty(window.screen, 'availWidth', { configurable: true, value: screenWidth })
  Object.defineProperty(window.screen, 'availHeight', { configurable: true, value: 720 })
  try {
    render(<PetPage {...f.props} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
    expect(f.configure).toHaveBeenCalledWith({
      profile: f.view.profile,
    }, 3, expect.any(AbortSignal))
  } finally {
    if (width !== undefined) Object.defineProperty(window.screen, 'availWidth', width)
    else Reflect.deleteProperty(window.screen, 'availWidth')
    if (height !== undefined) Object.defineProperty(window.screen, 'availHeight', height)
    else Reflect.deleteProperty(window.screen, 'availHeight')
  }
})

it('treats an existing 16 px frame as a valid editable size', () => {
  const f = fixture()
  f.view.profile.sizePercent = 1
  f.view.profile.sizePx = 16
  f.view.placement = { ...f.view.placement, width: 16, height: 16 }
  render(<PetPage {...f.props} />)
  const size = screen.getByRole<HTMLInputElement>('spinbutton', { name: zh.petSize })
  expect(size.value).toBe('16')
  expect(size.validity.valid).toBe(true)
})

it('shows configured width rather than the currently clamped placement', () => {
  const f = fixture()
  f.view.profile.sizePx = 462
  f.view.placement = { ...f.view.placement, width: 269, height: 264 }
  render(<PetPage {...f.props} />)
  expect(screen.getByRole('spinbutton', { name: zh.petSize })).toHaveProperty('value', '462')
})

it('restores the default width as a draft and preserves other edits until saving', async () => {
  const f = fixture()
  f.view.profile.sizePx = 269
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '改名字' } })
  fireEvent.click(screen.getByRole('button', { name: '恢复默认大小' }))
  expect(screen.getByRole('spinbutton', { name: zh.petSize })).toHaveProperty('value', '462')
  expect(screen.queryByText('恢复后请点击“保存设置”应用。')).toBeNull()
  expect(f.configure).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(f.configure).toHaveBeenCalledWith({ profile: { ...f.view.profile, name: '改名字', sizePx: 462 } }, 3, expect.any(AbortSignal))
})

it.each(['0', '-10', '2049', '12.5'])('prevents saving an invalid configured size %s', async (value) => {
  const f = fixture()
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('spinbutton', { name: zh.petSize }), { target: { value } })
  const save = screen.getByRole('button', { name: zh.save })
  expect(save).toHaveProperty('disabled', true)
  await act(async () => { fireEvent.click(save) })
  expect(f.configure).not.toHaveBeenCalled()
})

it('keeps an unsaved 240 px size draft when a newer owner frame arrives', () => {
  const f = fixture()
  const mounted = render(<PetPage {...f.props} />)
  const size = screen.getByRole('spinbutton', { name: zh.petSize })
  fireEvent.change(size, { target: { value: '240' } })
  const newer = { ...f.view, revision: 4, placement: { ...f.view.placement, width: 410, height: 410 } }
  f.props.usePetView = select => select(newer)
  mounted.rerender(<PetPage {...f.props} />)
  expect(size).toHaveProperty('value', '240')
})

it('retains a conflicted draft until the user explicitly reloads the latest profile', async () => {
  const f = fixture()
  f.configure.mockRejectedValueOnce(new Error('pet: revision conflict'))
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '草稿名字' } })
  f.view.revision = 4
  f.view.profile = { ...f.view.profile, name: '外部名字', offsetX: 99 }
  mounted.rerender(<PetPage {...f.props} />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(f.configure.mock.lastCall?.[0].profile?.name).toBe('草稿名字')
  expect(f.configure.mock.lastCall?.[1]).toBe(3)
  expect(f.configure.mock.lastCall?.[2]).toBeInstanceOf(AbortSignal)
  expect(screen.getByRole('textbox', { name: zh.petName })).toHaveProperty('value', '草稿名字')
  expect(screen.queryByRole('button', { name: '放弃草稿并加载最新设置' })).toBeNull()
  expect(screen.getByText(zh.profileConflictHint)).toBeTruthy()
  mounted.unmount()
  render(<PetPage {...f.props} />)
  expect(screen.getByRole('textbox', { name: zh.petName })).toHaveProperty('value', '外部名字')
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '重新编辑' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(f.configure.mock.lastCall?.[0].profile).toMatchObject({ name: '重新编辑', offsetX: 99 })
  expect(f.configure.mock.lastCall?.[1]).toBe(4)
  expect(f.configure.mock.lastCall?.[2]).toBeInstanceOf(AbortSignal)
})

it('preserves a legacy oversized setting and explains why profile saving is disabled', () => {
  const f = fixture()
  f.view.profile.sizePx = 3000
  render(<PetPage {...f.props} />)
  expect(screen.getByRole('spinbutton', { name: zh.petSize })).toHaveProperty('value', '3000')
  expect(screen.getByRole('button', { name: zh.save })).toHaveProperty('disabled', true)
  expect(screen.getByText('大小需为 1–2048 像素；调整后才能保存设置。')).toBeTruthy()
  expect(f.configure).not.toHaveBeenCalled()
})

it('previews the selected appearance idle and replaces it when the pet changes', async () => {
  const f = collectionFixture()
  f.view.appearance = { id: 'fish', version: '1', revision: 1, actions: [{ name: 'idle-fish', role: 'idle' }] }
  f.cat.appearance = { id: 'cat', version: '2', revision: 3, actions: [{ name: 'idle-cat', role: 'idle' }] }
  const previewAsset = vi.fn(async () => ({ mime: 'video/webm' as const, dataBase64: 'Y2F0', digest: 'digest' }))
  const create = vi.fn().mockReturnValueOnce('blob:fish').mockReturnValueOnce('blob:cat')
  const revoke = vi.fn()
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke })
  Object.assign(f.props, { previewAsset })
  const mounted = render(<PetPage {...f.props} />)
  await waitFor(() =>{  expect(document.querySelector('video')?.getAttribute('src')).toBe('blob:fish') })
  f.show('pet-cat'); mounted.rerender(<PetPage {...f.props} />)
  await waitFor(() =>{  expect(document.querySelector('video')?.getAttribute('src')).toBe('blob:cat') })
  expect(previewAsset).toHaveBeenCalledWith('pet-cat', 'cat', '2', 'idle-cat', expect.any(AbortSignal))
  expect(revoke).toHaveBeenCalledWith('blob:fish')
  mounted.unmount()
  expect(revoke).toHaveBeenCalledWith('blob:cat')
})

it('explicitly requests the full Dafeiyu actions for the selected pet without replacing the confirmed appearance', async () => {
  const f = collectionFixture()
  f.props.desktopAvailable = true
  f.view.appearance = { id: 'custom', version: '1', revision: 2, actions: [] }
  f.view.growth.currentStageId = 'stage-1'
  const importBuiltinPetAppearance = vi.fn(async () => f.view)
  Object.assign(f.props, { importBuiltinPetAppearance })
  render(<PetPage {...f.props} />)
  const configuration = screen.getByRole('heading', { name: zh.configTitle }).closest('section')!
  expect(within(configuration).getByText('当前形象动作素材： 0')).toBeTruthy()
  expect(within(configuration).getByRole('button', { name: '使用大肥鱼完整动作' })).toBeTruthy()
  expect(within(configuration).getByText('切换成功后会退出当前成长阶段；已保存的成长阶段仍会保留。')).toBeTruthy()
  expect(within(configuration).queryByText(/素材许可/)).toBeNull()
  expect(importBuiltinPetAppearance).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '使用大肥鱼完整动作' }))
  await waitFor(() =>{  expect(importBuiltinPetAppearance).toHaveBeenCalledWith('avenlo-pet', f.view.revision, expect.any(AbortSignal)) })
  expect(screen.getAllByText('自定义形象（版本 1）')).toHaveLength(1)
  expect(screen.queryByText('custom · 1')).toBeNull()
})
it('does not reimport an already selected full action pack', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  f.view.appearance = { id: 'dsh-pet-original', version: 'c253868-1', revision: 2, actions: [] }
  f.view.growth.currentStageId = 'young'
  render(<PetPage {...f.props} />)
  expect(screen.queryByRole('button', { name: '使用大肥鱼完整动作' })).toBeNull()
  expect(screen.queryByText(/当前形象动作素材/)).toBeNull()
  expect(screen.queryByText(/切换成功后会退出当前成长阶段/)).toBeNull()
  expect(screen.queryByText(/CC BY-NC-SA 4\.0/)).toBeNull()
})
it('reports the confirmed action pack only after matching appearance is published', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  const pending = { requestId: 'req', id: 'dsh-pet-original', version: 'c253868-1', revision: 4, actions: [] }
  f.props.importBuiltinPetAppearance = vi.fn(async () => ({ ...f.view, pendingAppearance: pending }))
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '使用大肥鱼完整动作' }))
  await screen.findByText(zh.prepared)
  f.view.pendingAppearance = pending
  mounted.rerender(<PetPage {...f.props} />)
  f.view.pendingAppearance = null
  f.view.appearance = { ...pending, actions: [] }
  mounted.rerender(<PetPage {...f.props} />)
  expect(await screen.findByText('大肥鱼完整动作已启用。')).toBeTruthy()
})

it('does not treat a discarded pending appearance as success', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  const pending = { requestId: 'req', id: 'dsh-pet-original', version: 'c253868-1', revision: 4, actions: [] }
  f.props.importBuiltinPetAppearance = vi.fn(async () => ({ ...f.view, pendingAppearance: pending }))
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '使用大肥鱼完整动作' }))
  await screen.findByText(zh.prepared)
  f.view.pendingAppearance = pending
  mounted.rerender(<PetPage {...f.props} />)
  f.view.pendingAppearance = null
  mounted.rerender(<PetPage {...f.props} />)
  expect(await screen.findByText('完整动作未确认，原形象保留。可重试。')).toBeTruthy()
})
it('bounds waiting when the candidate subscription is never observed', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  const pending = { requestId: 'req', id: 'dsh-pet-original', version: 'c253868-1', revision: 4, actions: [] }
  f.props.importBuiltinPetAppearance = vi.fn(async () => ({ ...f.view, pendingAppearance: pending }))
  vi.useFakeTimers()
  try {
    render(<PetPage {...f.props} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '使用大肥鱼完整动作' })) })
    expect(screen.getByText(zh.prepared)).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
    expect(screen.getByText('尚未收到结果，请检查当前形象后重试。')).toBeTruthy()
  } finally { vi.useRealTimers() }
})
it('does not time out a candidate that is still pending', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  const pending = { requestId: 'req', id: 'dsh-pet-original', version: 'c253868-1', revision: 4, actions: [] }
  f.props.importBuiltinPetAppearance = vi.fn(async () => ({ ...f.view, pendingAppearance: pending }))
  vi.useFakeTimers()
  try {
    const mounted = render(<PetPage {...f.props} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '使用大肥鱼完整动作' })) })
    f.view.pendingAppearance = pending
    mounted.rerender(<PetPage {...f.props} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(12000) })
    expect(screen.queryByText('尚未收到结果，请检查当前形象后重试。')).toBeNull()
    expect(screen.getByText(zh.prepared)).toBeTruthy()
  } finally { vi.useRealTimers() }
})

it('clears the missing-result timer on unmount', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  const pending = { requestId: 'req', id: 'dsh-pet-original', version: 'c253868-1', revision: 4, actions: [] }
  f.props.importBuiltinPetAppearance = vi.fn(async () => ({ ...f.view, pendingAppearance: pending }))
  vi.useFakeTimers()
  try {
    const mounted = render(<PetPage {...f.props} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '使用大肥鱼完整动作' })) })
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    mounted.unmount()
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})
it('does not deliver a missing-result timeout to another selected pet', async () => {
  const f = collectionFixture()
  f.props.desktopAvailable = true
  const pending = { requestId: 'req', id: 'dsh-pet-original', version: 'c253868-1', revision: 4, actions: [] }
  f.props.importBuiltinPetAppearance = vi.fn(async () => ({ ...f.view, pendingAppearance: pending }))
  vi.useFakeTimers()
  try {
    const mounted = render(<PetPage {...f.props} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '使用大肥鱼完整动作' })) })
    f.show('pet-cat')
    fireEvent.click(screen.getByRole('button', { name: '选择宠物 小猫' }))
    mounted.rerender(<PetPage {...f.props} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(7000) })
    expect(screen.queryByText('尚未收到结果，请检查当前形象后重试。')).toBeNull()
  } finally { vi.useRealTimers() }
})

it('binds only the chosen stage to the confirmed current appearance after explicit confirmation', async () => {
  const f = fixture()
  f.view.appearance = { id: 'dsh-pet-original', version: 'c253868-1', revision: 5, actions: [] }
  f.view.growth.stages = [{ id: 'young', label: '幼年', appearanceId: 'custom', appearanceVersion: '1' }, { id: 'grown', label: '成年', appearanceId: 'other', appearanceVersion: '2' }]
  render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '使用当前形象 幼年' }))
  expect(f.configure).not.toHaveBeenCalled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认使用当前形象 幼年' })) })
  expect(f.configure).toHaveBeenCalledWith({ growth: { stages: [
    { id: 'young', label: '幼年', appearanceId: 'dsh-pet-original', appearanceVersion: 'c253868-1' },
    { id: 'grown', label: '成年', appearanceId: 'other', appearanceVersion: '2' },
  ] } }, f.view.revision, expect.any(AbortSignal))
})

it('does not bind a stage when the confirmation was cancelled or its revision changed', () => {
  const f = fixture()
  f.view.appearance = { id: 'fish', version: '1', revision: 1, actions: [] }
  f.view.growth.stages = [{ id: 'young', label: '幼年', appearanceId: 'old', appearanceVersion: '1' }]
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '使用当前形象 幼年' }))
  fireEvent.click(within(screen.getByRole('button', { name: '确认使用当前形象 幼年' }).parentElement!).getByRole('button', { name: '取消' }))
  expect(f.configure).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '使用当前形象 幼年' }))
  f.view.revision++
  mounted.rerender(<PetPage {...f.props} />)
  expect(screen.getByRole('button', { name: '确认使用当前形象 幼年' })).toHaveProperty('disabled', true)
  expect(f.configure).not.toHaveBeenCalled()
})

it('explains how to restore a replaced stage appearance and reports stale confirmation', () => {
  const f = fixture()
  f.view.appearance = { id: 'fish', version: '1', revision: 1, actions: [] }
  f.view.growth.stages = [{ id: 'young', label: '幼年', appearanceId: 'old', appearanceVersion: '1' }]
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.click(screen.getByRole('button', { name: '使用当前形象 幼年' }))
  expect(screen.getByText(zh.bindStageHint)).toBeTruthy()
  f.view.revision++
  mounted.rerender(<PetPage {...f.props} />)
  expect(screen.getByText('设置已变化，请取消后重试。')).toBeTruthy()
})

it('omits license banner from PetPage UI and persists startupGreeting toggle', async () => {
  const f = fixture()
  render(<PetPage {...f.props} />)
  expect(screen.queryByText(/素材许可/)).toBeNull()
  expect(screen.queryByText(/CC BY-NC-SA 4\.0/)).toBeNull()

  const greetingMode = screen.getByRole('button', { name: zh.startupGreetingFeature })
  fireEvent.click(greetingMode)
  fireEvent.click(screen.getByRole('menuitem', { name: zh.startupGreetingSpeak }))
  fireEvent.change(screen.getByRole('textbox', { name: zh.startupGreetingLines }), { target: { value: '早呀\n来啦' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(f.configure.mock.lastCall?.[0].profile?.startupGreeting).toEqual({ enabled: true, mode: 'speak', lines: ['早呀', '来啦'] })
  expect(f.configure.mock.lastCall?.[1]).toBe(3)
  expect(f.configure.mock.lastCall?.[2]).toBeInstanceOf(AbortSignal)
})

it.each([
  Array.from({ length: 21 }, (_, index) => String(index)).join('\n'),
  '呀'.repeat(81),
])('prevents saving or previewing custom greetings beyond the configured limits', async (lines) => {
  const f = fixture()
  render(<PetPage {...f.props} />)
  const input = screen.getByRole('textbox', { name: zh.startupGreetingLines })
  fireEvent.change(input, { target: { value: lines } })
  expect(input.getAttribute('aria-invalid')).toBe('true')
  expect(screen.getByRole('button', { name: zh.save })).toHaveProperty('disabled', true)
  expect(screen.getByRole('button', { name: zh.startupGreetingPreview })).toHaveProperty('disabled', true)
  expect(f.configure).not.toHaveBeenCalled()
})

it('advances base revision across background placement updates so custom greeting saves cleanly', async () => {
  const f = fixture()
  const mounted = render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.startupGreetingLines }), { target: { value: '自定义开场\t来啦' } })
  // Simulate dragging the pet on desktop bumping revision without altering profile fields
  f.view.revision = 9
  f.view.placement = { ...f.view.placement, x: 420, y: 310 }
  mounted.rerender(<PetPage {...f.props} />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(f.configure.mock.lastCall?.[0].profile?.startupGreeting).toMatchObject({
    enabled: true,
    lines: ['自定义开场 来啦'],
  })
  expect(f.configure.mock.lastCall?.[1]).toBe(9)
})

it('detects structured pet/revision-conflict codes and manages revisionConflict state lifecycle', async () => {
  expect(isPetRevisionConflictError(new RemoteError('pet/revision-conflict', '版本已更新', {}))).toBe(true)
  expect(isPetRevisionConflictError(new RemoteError('gateway/internal', 'pet: revision conflict', {}))).toBe(false)
  expect(isPetRevisionConflictError({ code: 'pet/revision-conflict', message: 'conflict' })).toBe(true)
  expect(isPetRevisionConflictError(new Error('wrapped', { cause: { code: 'pet/revision-conflict', isDSHRemoteError: true } }))).toBe(true)
  expect(isPetRevisionConflictError(new Error('pet: revision conflict'))).toBe(true)
  expect(isPetRevisionConflictError(new Error('network down'))).toBe(false)

  const f = fixture()
  f.configure
    .mockRejectedValueOnce(new RemoteError('pet/revision-conflict', '状态已变更', {}))
    .mockResolvedValueOnce({ ...f.view, revision: 4, profile: { ...f.view.profile, name: '保存成功' } })
  render(<PetPage {...f.props} />)
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '草稿名' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(screen.getByText(zh.profileConflictHint)).toBeTruthy()

  // Successful retry clears revisionConflict hint.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(screen.queryByText(zh.profileConflictHint)).toBeNull()

  // Discard resets revisionConflict when a conflict is active.
  f.configure.mockRejectedValueOnce(new RemoteError('pet/revision-conflict', '再次冲突', {}))
  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '新草稿' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(screen.getByText(zh.profileConflictHint)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: zh.discardChanges }))
  expect(screen.queryByText(zh.profileConflictHint)).toBeNull()
})

it('clears profileConflictHint when a subsequent page action runs after pet/revision-conflict', async () => {
  const f = fixture()
  f.props.desktopAvailable = true
  f.view.enabled = false
  f.view.appearance = { id: 'fish', version: '1', revision: 1, actions: [] }
  f.configure
    .mockRejectedValueOnce(new RemoteError('pet/revision-conflict', '状态已变更', {}))
    .mockResolvedValueOnce({ ...f.view, revision: 4, enabled: true })
    .mockRejectedValueOnce(new RemoteError('pet/revision-conflict', '再次冲突', {}))
    .mockRejectedValueOnce(new Error('network down'))
  render(<PetPage {...f.props} />)

  fireEvent.change(screen.getByRole('textbox', { name: zh.petName }), { target: { value: '草稿名' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(screen.getByText(zh.profileConflictHint)).toBeTruthy()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.show })) })
  expect(screen.queryByText(zh.profileConflictHint)).toBeNull()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.save })) })
  expect(screen.getByText(zh.profileConflictHint)).toBeTruthy()

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: zh.show })) })
  expect(screen.queryByText(zh.profileConflictHint)).toBeNull()
  expect(screen.getByText('network down')).toBeTruthy()
})
