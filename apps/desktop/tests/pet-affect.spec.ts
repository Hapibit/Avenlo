import { describe, expect, it } from 'vitest'
import { createPetAffect } from '../src/client/pet-affect.ts'

describe('pet-affect transient emotion state machine', () => {
  it('escalates through L1 warn (4th poke), L2 protest (5th), L3 tail-slap (6th) with 15m cooldown, and L4 sulking', () => {
    let now = 1_000_000
    const controller = createPetAffect({ now: () => now })

    // First 3 pokes stay normal; 4th enters L1 warn, 5th enters L2 protest, 6th triggers L3 screen tail-slap
    for (let i = 0; i < 3; i += 1) {
      expect(controller.onPoke().state.phase).toBe('normal')
    }
    const l1 = controller.onPoke()
    expect(l1.state.phase).toBe('warn')
    expect(l1.preferredActions).toContain('点击回应-傲娇生气')

    const l2 = controller.onPoke()
    expect(l2.state.phase).toBe('protest')

    const l3 = controller.onPoke()
    expect(l3.state.phase).toBe('tail-slap')
    expect(l3.triggerTailSlapFx).toBe(true)
    expect(l3.preferredActions[0]).toBe('用鲸鱼尾巴拍打屏幕')
    expect(l3.preferredActions).toContain('用鲸鱼尾巴拍打地面')
    expect(l3.rushScale).toBeGreaterThan(1)

    const sulk = controller.enterSulkingAfterTailSlap()
    expect(sulk.phase).toBe('sulking')

    // 15-minute cooldown suppresses immediate second L3 tail-slap
    now += 60_000
    const repeat = controller.onChatAffect('angry', 0.95)
    expect(repeat.triggerTailSlapFx).not.toBe(true)

    // After 15 minutes pass, angry trigger can fire L3 tail-slap again
    now += 16 * 60_000
    const afterCooldown = controller.onChatAffect('angry', 0.95)
    expect(afterCooldown.triggerTailSlapFx).toBe(true)
  })

  it('soothes upset or sulking phases via gentle petting, cooling drinks, or Token treats', () => {
    const now = 5_000_000
    const controller = createPetAffect({ now: () => now })

    controller.onChatAffect('angry', 0.95)
    controller.enterSulkingAfterTailSlap()
    expect(controller.snapshot().phase).toBe('sulking')

    const cooled = controller.onFeeding('drink')
    expect(cooled.state.phase).toBe('normal')
    expect(cooled.preferredActions).toContain('吃西瓜')
    expect(cooled.reverseFacing).toBe(false)

    // Poke -> soothing head petting lifts affection & triggers heart pulse
    for (let i = 0; i < 4; i += 1) controller.onPoke()
    const petted = controller.onGesture('petting')
    expect(petted.heartPulse).toBe(true)
    expect(petted.state.phase).toBe('normal')

    // Soft sleep poke enters groggy wakeup and chains超大伸懒腰
    const woken = controller.onSoftSleepWakePoke()
    expect(woken.state.phase).toBe('groggy')
    expect(woken.preferredActions).toContain('打瞌睡被惊醒')
    expect(woken.followUpAction).toBe('超大伸懒腰')
  })

  it('supports belly tickle coaxing during sulking, uses dynamic petName, and fixes cooling copy typo', () => {
    const now = 9_000_000
    const controller = createPetAffect({ now: () => now, getPetName: () => '小鲸' })

    // Escalate to L4 sulking with very low patience (< 0.2)
    for (let i = 0; i < 10; i += 1) {
      const res = controller.onPoke()
      if (res.state.phase === 'tail-slap') break
    }
    const sulk = controller.enterSulkingAfterTailSlap()
    expect(sulk.phase).toBe('sulking')
    expect(sulk.patience).toBeLessThan(0.25)

    // Sulking pokes use dynamic petName instead of hardcoded 大肥鱼
    const firstSulkPoke = controller.onPoke()
    const secondSulkPoke = controller.onPoke()
    const combinedSulkText = `${firstSulkPoke.bubbleText ?? ''}\n${secondSulkPoke.bubbleText ?? ''}`
    expect(combinedSulkText).toContain('小鲸')
    expect(combinedSulkText).not.toContain('大肥鱼')

    // First tickle while patience + 0.18 < 0.48 returns intermediate coaxing copy and keeps reverseFacing
    const coaxing = controller.onGesture('tickle')
    expect(coaxing.state.phase).toBe('sulking')
    expect(coaxing.reverseFacing).toBe(true)
    expect(coaxing.bubbleText).toContain('蒙混过关')

    // Second/third tickle reaches >= 0.48 and recovers to normal
    let recovered = coaxing
    for (let i = 0; i < 3 && recovered.state.phase === 'sulking'; i += 1) {
      recovered = controller.onGesture('tickle')
    }
    expect(recovered.state.phase).toBe('normal')
    expect(recovered.reverseFacing).toBe(false)
    expect(recovered.heartPulse).toBe(true)

    // Drink feeding during upset fixes typo '跟你和好咯！'
    controller.onChatAffect('angry', 0.95)
    controller.enterSulkingAfterTailSlap()
    const drink = controller.onFeeding('drink')
    expect(drink.bubbleText).toContain('跟你和好咯！')
    expect(drink.bubbleText).not.toContain('跟令和好咯')

    // onChatAffect('happy') during tail-slap keeps phase === 'tail-slap'
    const freshAffect = createPetAffect({ now: () => 50_000, getPetName: () => '小鲸' })
    const slapRes = freshAffect.onChatAffect('angry', 0.95)
    expect(slapRes.state.phase).toBe('tail-slap')
    const happyDuringSlap = freshAffect.onChatAffect('happy', 0.9)
    expect(happyDuringSlap.state.phase).toBe('tail-slap')
  })
})
