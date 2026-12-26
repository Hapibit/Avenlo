// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import type { PetDesktopMessage, PetRendererApi } from '@deepseek-ai/dsh-avenlo-pet/desktop'
import { createPetBehaviorBrain } from '../src/client/pet-behavior-brain.ts'
import { mountPetDocument } from '../src/client/pet-document.ts'
import type { DesktopPetHudMessage } from '../src/client/pet-document-types.ts'

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

async function mountHudHarness() {
  const container = document.createElement('div')
  document.body.append(container)
  let subscriber: ((msg: PetDesktopMessage) => void) | undefined
  const reportedEvents: unknown[] = []
  const api: PetRendererApi = {
    ready: async () => ({
      generation: 1,
      layout: { bounds: { x: 100, y: 100, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 800, height: 600 } },
    }),
    report: async (event) => { reportedEvents.push(event) },
    input: async () => {},
    move: async () => {},
    subscribe: (listener) => {
      subscriber = listener
      return () => { subscriber = undefined }
    },
  }
  const petDoc = mountPetDocument(container, api, { loadTimeoutMs: 5_000 })
  await flushMicrotasks()
  subscriber?.({
    type: 'init',
    generation: 1,
    layout: { bounds: { x: 100, y: 100, width: 240, height: 240 }, viewport: { x: 0, y: 0, width: 800, height: 600 } },
  })
  await flushMicrotasks()
  const deliverHudMessage = (msg: DesktopPetHudMessage): void => {
    const dispatch = subscriber as ((message: PetDesktopMessage | DesktopPetHudMessage) => void) | undefined
    dispatch?.(msg)
  }
  const deliverNotice = (msg: PetDesktopMessage): void => {
    subscriber?.(msg)
  }
  const dispose = (): void => {
    petDoc.dispose()
    container.remove()
  }
  return { container, reportedEvents, deliverHudMessage, deliverNotice, dispose }
}

describe('Pet Co-Driving HUD & R2 confirmation card (client)', () => {
  it('renders R2 highlighted confirmation card on Pet HUD and emits bubble-action decisions', async () => {
    const { container, reportedEvents, deliverHudMessage, dispose } = await mountHudHarness()
    try {
      const validPngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const previewDataUrl = `data:image/png;base64,${validPngHeader.toString('base64')}`

      deliverHudMessage({
        type: 'co-drive',
        generation: 1,
        active: true,
        phase: 'spotlight',
        nx: 0.75,
        ny: -0.25,
        label: '点击确定',
      })
      expect(container.dataset.coDrivePhase).toBe('spotlight')

      // Pause co-drive updates dataset.coDrivePhase cleanly to 'paused'.
      deliverHudMessage({
        type: 'co-drive',
        generation: 1,
        active: false,
        phase: 'paused',
        reason: 'wm_input',
        label: '已暂停',
      })
      expect(container.dataset.coDrivePhase).toBe('paused')

      // Rejects unsafe non-PNG previewDataUrl (e.g. javascript: / data:text/html) while still rendering R2 action buttons.
      deliverHudMessage({
        type: 'r2-confirm',
        generation: 1,
        payload: {
          token: 'tok-r2-unsafe',
          eventId: 'ev-r2-unsafe',
          sessionId: 'sess-1',
          actionSummary: '未安全预览的操作',
          targetLabel: 'Terminal',
          previewDataUrl: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
        },
      })
      const unsafeBubble = container.querySelector('.pet-bubble')!
      expect(unsafeBubble.classList.contains('has-img')).toBe(false)
      expect(unsafeBubble.classList.contains('has-actions')).toBe(true)
      expect(unsafeBubble.querySelector('.pet-bubble-img')).toBeNull()
      expect(unsafeBubble.querySelector('.pet-bubble-detail')?.textContent).toBe('Terminal')
      expect(unsafeBubble.querySelectorAll('.pet-bubble-chip')).toHaveLength(3)

      deliverHudMessage({
        type: 'r2-confirm',
        generation: 1,
        payload: {
          token: 'tok-r2-unsafe-js',
          eventId: 'ev-r2-unsafe-js',
          sessionId: 'sess-1',
          actionSummary: '禁用伪协议图片',
          targetLabel: 'Terminal',
          previewDataUrl: 'javascript:alert(1)',
        },
      })
      expect(container.querySelector('.pet-bubble')?.classList.contains('has-img')).toBe(false)

      deliverHudMessage({
        type: 'r2-confirm',
        generation: 1,
        payload: {
          token: 'tok-r2-1',
          eventId: 'ev-r2-1',
          sessionId: 'sess-1',
          actionSummary: '点击「发送」',
          targetLabel: 'WeChat',
          detail: '发送',
          previewDataUrl,
        },
      })
      expect(container.dataset.coDrivePhase).toBe('escalate_prompt')

      const bubble = container.querySelector('.pet-bubble')!
      expect(bubble.classList.contains('has-img')).toBe(true)
      expect(bubble.classList.contains('has-actions')).toBe(true)
      expect(bubble.querySelector<HTMLImageElement>('.pet-bubble-img')?.src).toBe(previewDataUrl)

      const approveOnceBtn = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="r2-approve-once"]')!
      expect(approveOnceBtn.textContent).toBe('仅此一次允许')
      approveOnceBtn.click()
      expect(reportedEvents.at(-1)).toMatchObject({
        type: 'bubble-action',
        actionId: 'r2-approve-once',
        noticeId: 'r2-confirm:tok-r2-1',
        sessionId: 'sess-1',
      })

      const r2ConfirmMsg: DesktopPetHudMessage = {
        type: 'r2-confirm',
        generation: 1,
        payload: {
          token: 'tok-r2-1',
          eventId: 'ev-r2-1',
          sessionId: 'sess-1',
          actionSummary: '点击「发送」',
          targetLabel: 'WeChat',
          detail: '发送',
          previewDataUrl,
        },
      }
      deliverHudMessage(r2ConfirmMsg)
      const approveSessionBtn = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="r2-approve-session"]')!
      expect(approveSessionBtn.textContent).toBe('本会话内允许')
      approveSessionBtn.click()
      expect(reportedEvents.at(-1)).toMatchObject({
        type: 'bubble-action',
        actionId: 'r2-approve-session',
        noticeId: 'r2-confirm:tok-r2-1',
        sessionId: 'sess-1',
      })

      deliverHudMessage(r2ConfirmMsg)
      const denyBtn = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="r2-deny"]')!
      expect(denyBtn.textContent).toBe('拒绝')
      denyBtn.click()
      expect(reportedEvents.at(-1)).toMatchObject({
        type: 'bubble-action',
        actionId: 'r2-deny',
        noticeId: 'r2-confirm:tok-r2-1',
        sessionId: 'sess-1',
      })

      // Re-open R2 confirm then clear with payload: null -> dismisses prompt and clears dataset.coDrivePhase.
      deliverHudMessage(r2ConfirmMsg)
      expect(container.dataset.coDrivePhase).toBe('escalate_prompt')
      deliverHudMessage({
        type: 'r2-confirm',
        generation: 1,
        payload: null,
      })
      expect(container.dataset.coDrivePhase).toBeUndefined()
    } finally {
      dispose()
    }
  })

  it('renders all 3 R2 action chips and fires callbacks when image is undefined and detail is non-empty', async () => {
    const { container, reportedEvents, deliverHudMessage, dispose } = await mountHudHarness()
    try {
      const r2WithoutImage: DesktopPetHudMessage = {
        type: 'r2-confirm',
        generation: 1,
        payload: {
          token: 'tok-r2-no-img',
          eventId: 'ev-r2-no-img',
          sessionId: 'sess-no-img',
          actionSummary: '执行高风险命令',
          targetLabel: 'Terminal',
          detail: 'rm -rf ./tmp-cache',
        },
      }

      for (const expected of [
        { actionId: 'r2-approve-once', label: '仅此一次允许' },
        { actionId: 'r2-approve-session', label: '本会话内允许' },
        { actionId: 'r2-deny', label: '拒绝' },
      ] as const) {
        deliverHudMessage(r2WithoutImage)
        const bubble = container.querySelector('.pet-bubble')!
        expect(bubble.classList.contains('has-img')).toBe(false)
        expect(bubble.classList.contains('has-actions')).toBe(true)
        expect(bubble.querySelector('.pet-bubble-title')?.textContent).toBe('执行高风险命令')
        expect(bubble.querySelector('.pet-bubble-detail')?.textContent).toBe('Terminal · rm -rf ./tmp-cache')
        const chips = bubble.querySelectorAll<HTMLButtonElement>('.pet-bubble-chip')
        expect(chips).toHaveLength(3)
        const btn = bubble.querySelector<HTMLButtonElement>(`[data-pet-bubble-action="${expected.actionId}"]`)!
        expect(btn.textContent).toBe(expected.label)
        btn.click()
        expect(reportedEvents.at(-1)).toMatchObject({
          type: 'bubble-action',
          actionId: expected.actionId,
          noticeId: 'r2-confirm:tok-r2-no-img',
          sessionId: 'sess-no-img',
          draft: 'tok-r2-no-img',
        })
      }
    } finally {
      dispose()
    }
  })

  it('retains image-backed R2 interactive snapshot in recall history and restores image and buttons', async () => {
    const { container, reportedEvents, deliverHudMessage, deliverNotice, dispose } = await mountHudHarness()
    try {
      const validPngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const previewDataUrl = `data:image/png;base64,${validPngHeader.toString('base64')}`

      deliverHudMessage({
        type: 'r2-confirm',
        generation: 1,
        payload: {
          token: 'tok-r2-recall',
          eventId: 'ev-r2-recall',
          sessionId: 'sess-recall',
          actionSummary: '点击「发送」',
          targetLabel: 'WeChat',
          detail: '发送给张三',
          previewDataUrl,
        },
      })
      const bubble = container.querySelector('.pet-bubble')!
      expect(bubble.classList.contains('has-img')).toBe(true)
      expect(bubble.classList.contains('has-actions')).toBe(true)

      // Replace the image-backed R2 snapshot with a normal notice; 上条 recall chip must appear.
      deliverNotice({
        type: 'notice',
        generation: 1,
        text: '路过的普通状态消息',
        priority: 'normal',
      })
      expect(bubble.classList.contains('has-img')).toBe(false)
      expect(bubble.classList.contains('has-actions')).toBe(true)
      const recallBtn = bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-recall]')
      expect(recallBtn).not.toBeNull()
      expect(recallBtn?.textContent).toBe('上条')

      // Clicking 上条 restores the full R2 card: image, detail, capsule, and all 3 action buttons.
      recallBtn!.click()
      expect(bubble.classList.contains('has-img')).toBe(true)
      expect(bubble.classList.contains('has-actions')).toBe(true)
      expect(bubble.querySelector<HTMLImageElement>('.pet-bubble-img')?.src).toBe(previewDataUrl)
      expect(bubble.querySelector('.pet-bubble-title')?.textContent).toBe('点击「发送」')
      expect(bubble.querySelector('.pet-bubble-detail')?.textContent).toBe('WeChat · 发送给张三')
      expect(bubble.querySelector('[data-pet-bubble-capsule]')?.textContent).toBe('R2 高风险确认')
      expect(bubble.querySelectorAll('.pet-bubble-chip')).toHaveLength(3)

      bubble.querySelector<HTMLButtonElement>('[data-pet-bubble-action="r2-approve-once"]')!.click()
      expect(reportedEvents.at(-1)).toMatchObject({
        type: 'bubble-action',
        actionId: 'r2-approve-once',
        noticeId: 'r2-confirm:tok-r2-recall',
        sessionId: 'sess-recall',
        draft: 'tok-r2-recall',
      })
    } finally {
      dispose()
    }
  })

  it('routes pet-behavior-brain coDrivePhase postures and suppresses thinking gaze aversion during spotlight', () => {
    const brain = createPetBehaviorBrain({ breathingHz: 0.25, seed: 11 })
    const stepBrain = (nowMs: number) => brain.step({
      dtMs: 40,
      nowMs,
      paused: false,
      voicePulse: 0,
      headYawDeg: 0,
      headPitchDeg: 0,
      translateXPx: 0,
      translateYPx: 0,
      scaleX: 1,
      scaleY: 1,
    })

    brain.setContext({ coDrivePhase: 'spotlight' })
    brain.setCursorTarget(0.8, -0.2)
    let spotlightFrame = brain.snapshot()
    for (let i = 0; i < 15; i += 1) {
      spotlightFrame = stepBrain((i + 1) * 40)
    }
    expect(spotlightFrame.posture).toBe('thinking')
    expect(spotlightFrame.eyeBallX).toBeCloseTo(0.8, 1)
    // setCursorTarget(nx, ny) flips screen Y-down (-0.2) to rig Y-up (+0.2).
    expect(spotlightFrame.eyeBallY).toBeCloseTo(0.2, 1)

    brain.setContext({ coDrivePhase: 'escalate_prompt' })
    const escalateFrame = stepBrain(640)
    expect(escalateFrame.posture).toBe('empathizing')

    // Unlike 'spotlight', 'background' triggers thinking gaze aversion away from neutral (0, 0) cursor target.
    brain.setCursorTarget(0, 0)
    brain.setContext({ coDrivePhase: 'spotlight' })
    let neutralSpotlight = stepBrain(680)
    for (let i = 0; i < 20; i += 1) {
      neutralSpotlight = stepBrain(720 + i * 40)
    }
    expect(Math.abs(neutralSpotlight.eyeBallX)).toBeLessThan(0.08)

    brain.setContext({ coDrivePhase: 'background' })
    let bgFrame = stepBrain(1520)
    for (let i = 0; i < 20; i += 1) {
      bgFrame = stepBrain(1560 + i * 40)
    }
    expect(bgFrame.posture).toBe('thinking')
    expect(bgFrame.eyeBallX).toBeGreaterThan(0.15)
    expect(bgFrame.eyeBallY).toBeGreaterThan(0.2)

    // Transition from 'paused' -> 'empathizing' posture.
    brain.setContext({ coDrivePhase: 'paused' })
    const pausedFrame = stepBrain(2400)
    expect(pausedFrame.posture).toBe('empathizing')
  })
})
