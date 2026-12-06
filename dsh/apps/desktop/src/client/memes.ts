/// <reference types="vite/client" />
/** 原件配图素材；仅在桌宠窗口本地打包，不进入模型请求。 */
const files = import.meta.glob('./memes/*.png', { eager: true, query: '?url', import: 'default' }) as Record<string, string>

/** 名称 → 打包后的图片 URL，按名称稳定排序。 */
export const PET_MEMES: readonly { name: string; url: string }[] = Object.entries(files)
  .map(([path, url]) => ({ name: (path.split('/').pop() ?? path).replace(/\.png$/u, ''), url }))
  .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'))
