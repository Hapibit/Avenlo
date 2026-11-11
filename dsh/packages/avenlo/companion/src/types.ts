/** 唯一产品人设与短时模拟状态；不包含长期记忆。 */
import type { Branded } from '@deepseek-ai/dsh-brand'

export type GrowthId = Branded<'AvenloGrowthId'>
export type CompanionStyle = {
  length: 'short' | 'normal' | 'long'
  sass: number
  cute: number
  action: number
  swearLevel: 'off' | 'light' | 'mid' | 'custom'
  swearWords: string[]
  filler: boolean
  selfMock: boolean
  custom: string
}
export type GrowthTrait = {
  id: GrowthId
  text: string
  source: string
  weight: number
  pinned: boolean
  enabled: boolean
  createdAt: number
  updatedAt: number
}
export type PersonaRecord = {
  name: string
  description: string
  style: CompanionStyle
  growthEnabled: boolean
  growth: GrowthTrait[]
}
export type PersonaUpdate = { name?: string; description?: string; style?: Partial<CompanionStyle> }
export type GrowthInput = { text: string; source: string; weight?: number; pinned?: boolean; enabled?: boolean }
export type GrowthUpdate = { text?: string; source?: string; weight?: number; pinned?: boolean; enabled?: boolean }
export type MoodDimension = 'energy' | 'warmth' | 'calm'
export type MoodState = { label: string; current: Record<MoodDimension, number>; updatedAt: number; reason: string }
export type MoodChange = { label?: string; deltas?: Partial<Record<MoodDimension, number>>; reason: string }
export type CompanionSnapshot = {
  persona: { name: string; description: string; style: CompanionStyle }
  growthPolicy: string
  growth: GrowthTrait[]
  mood: MoodState & { simulated: true }
}
export type CompanionLimits = { maxSnapshotBytes?: number; maxGrowthEntries?: number; maxVisibleGrowthEntries?: number }
