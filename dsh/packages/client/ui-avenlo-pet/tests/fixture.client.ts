import type { PetView } from '@deepseek-ai/dsh-avenlo-pet/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

export function petFixture(): PetView {
  return {
    revision: 3, enabled: false, boundSessionId: 'root-session' as SessionId,
    profile: { name: '小鱼', sizePx: 320, sizePercent: 20, anchor: 'bottom-right', offsetX: 24, offsetY: 100, fixed: false, workEnabled: true,
      clickSound: true, notifications: true, lockScreen: false, tray: true,
      frequency: { idle: 10, turn: 5, move: 5, action: 80 },
      physics: {
        gravity: 1400, elasticity: 0.78, friction: 2.5, force: 1, topBounce: true, petCollision: true,
        collisionShake: true, tiltGravity: true, shakeThrow: true,
      },
    },
    appearance: null, pendingAppearance: null,
    growth: { enabled: false, currentStageId: null, stages: [] },
    placement: { x: 30, y: 40, width: 320, height: 320 },
    renderer: { generation: 2, ready: false }, command: null,
    work: { state: 'idle', task: null },
  }
}
