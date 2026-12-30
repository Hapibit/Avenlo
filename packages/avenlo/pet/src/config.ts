/** 桌宠部署预算，所有调节项都由Host插件Config暴露。 */
import z from '@deepseek-ai/schemastery'
import type { PetLimits } from './types.ts'
/** 省略配置时采用的有界预算。 */
export const defaults: PetLimits = {
  maxPets: 16,
  maxSnapshotBytes: 16_384, maxManifestBytes: 256 * 1024, maxAssetBytes: 32 * 1024 * 1024, maxTotalAssetBytes: 128 * 1024 * 1024,
  maxAppearanceActions: 128, maxGrowthStages: 16, maxGrowthEvents: 128,
  maxPlaybackRecords: 128, playbackKeepMs: 60_000, actionWaitMs: 10_000,
}
/** Host部署配置；可缩小字节预算，也可在首次空目录启动时自动预置内置大肥鱼形象。 */
export interface Config extends Partial<PetLimits> {
  /** 是否在会话启动前启用桌宠运行时（默认 `true`；设为 `false` 时零存储、零定时器、零工具注册）。 */
  enabled?: boolean
  /** 首次初始化未修改过的空 `pet.json` 时，自动安装并启用内置大肥鱼形象。 */
  autoProvisionBuiltin?: boolean
}
/** Host配置解析器。 */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(true),
  autoProvisionBuiltin: z.boolean().default(false),
  maxPets: z.number().step(1).min(1).max(16).default(defaults.maxPets),
  maxSnapshotBytes: z.number().step(1).min(512).max(16_384).default(defaults.maxSnapshotBytes),
  maxManifestBytes: z.number().step(1).min(1024).max(1024 * 1024).default(defaults.maxManifestBytes),
  maxAssetBytes: z.number().step(1).min(1).max(128 * 1024 * 1024).default(defaults.maxAssetBytes),
  maxTotalAssetBytes: z.number().step(1).min(1).max(1024 * 1024 * 1024).default(defaults.maxTotalAssetBytes),
  maxAppearanceActions: z.number().step(1).min(1).max(256).default(defaults.maxAppearanceActions),
  maxGrowthStages: z.number().step(1).min(1).max(32).default(defaults.maxGrowthStages),
  maxGrowthEvents: z.number().step(1).min(1).max(256).default(defaults.maxGrowthEvents),
  maxPlaybackRecords: z.number().step(1).min(1).max(1024).default(defaults.maxPlaybackRecords),
  playbackKeepMs: z.number().step(1).min(1).max(600_000).default(defaults.playbackKeepMs),
  actionWaitMs: z.number().step(1).min(0).max(10_000).default(defaults.actionWaitMs),
})
/**
 * Resolve the bounds used to admit pet state and assets.
 * @param config 显式或省略的部署值。
 * @returns 已验证的完整预算。
 */
export function resolveLimits(config: Config): PetLimits {
  const limits: PetLimits = {
    maxPets: config.maxPets ?? defaults.maxPets,
    maxSnapshotBytes: config.maxSnapshotBytes ?? defaults.maxSnapshotBytes,
    maxManifestBytes: config.maxManifestBytes ?? defaults.maxManifestBytes,
    maxAssetBytes: config.maxAssetBytes ?? defaults.maxAssetBytes,
    maxTotalAssetBytes: config.maxTotalAssetBytes ?? defaults.maxTotalAssetBytes,
    maxAppearanceActions: config.maxAppearanceActions ?? defaults.maxAppearanceActions,
    maxGrowthStages: config.maxGrowthStages ?? defaults.maxGrowthStages,
    maxGrowthEvents: config.maxGrowthEvents ?? defaults.maxGrowthEvents,
    maxPlaybackRecords: config.maxPlaybackRecords ?? defaults.maxPlaybackRecords,
    playbackKeepMs: config.playbackKeepMs ?? defaults.playbackKeepMs,
    actionWaitMs: config.actionWaitMs ?? defaults.actionWaitMs,
  }
  for (const [key, value] of Object.entries(limits)) if (!Number.isSafeInteger(value) || value < (key === 'actionWaitMs' ? 0 : 1)) throw new Error(`pet: invalid limit ${key}`)
  if (limits.maxPets > 16 || limits.maxSnapshotBytes < 512 || limits.maxSnapshotBytes > 16_384 || limits.actionWaitMs > 10_000
    || limits.maxManifestBytes < 1024 || limits.maxManifestBytes > 1024 * 1024
    || limits.maxAppearanceActions > 256 || limits.maxGrowthStages > 32 || limits.maxGrowthEvents > 256
    || limits.maxPlaybackRecords > 1024 || limits.playbackKeepMs > 600_000
    || limits.maxAssetBytes > 128 * 1024 * 1024 || limits.maxTotalAssetBytes > 1024 * 1024 * 1024) throw new Error('pet: invalid limit')
  return limits
}
