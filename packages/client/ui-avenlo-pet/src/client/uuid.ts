/**
 * 兼容所有浏览器与非 HTTPS 局域网页面的 RFC 9562 v4 UUID 与本地问候工具。
 * 使用 `crypto.getRandomValues` 替代仅限安全上下文的 `crypto.randomUUID`。
 */

/**
 * 生成 RFC 9562 v4 随机 UUID。
 * @returns 标准 36 字符 UUID 字符串。
 */
export function randomUUID(): `${string}-${string}-${string}-${string}-${string}` {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  const hex = Array.from(bytes, (byte, index) => {
    const pinned = index === 6 ? (byte & 0x0f) | 0x40 : index === 8 ? (byte & 0x3f) | 0x80 : byte
    return pinned.toString(16).padStart(2, '0')
  }).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const WEEKDAY_HINTS: Readonly<Record<number, readonly string[]>> = {
  0: ['周日放轻松一点～', '周末尾巴也要开开心心！'],
  1: ['新的一周慢慢热身，别给自己太大压力～', '周一元气补给已送达！'],
  5: ['周五啦，收个漂亮尾就能迎周末～', '坚持到周五啦，今天节奏轻快点！'],
  6: ['周六好心情，按自己的步调来吧～', '周末愉快，随时叫我一起玩或干活！'],
}

function stripControlChars(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code >= 32 && code !== 127) out += value.charAt(i)
  }
  return out
}

/**
 * 生成零 LLM 调用的客户端本地动态启动问候台词。
 * @param options 宠物名称、可选当前时间、可选心情标签及随机源。
 * @returns 截断至安全长度的本地问候文本。
 */
export function buildClientStartupGreeting(options: {
  name: string
  now?: Date
  moodLabel?: string | undefined
  random?: () => number
  lines?: readonly string[]
  previous?: string
}): string {
  const safeName = stripControlChars(options.name).trim().slice(0, 24) || '大肥鱼'
  const date = options.now ?? new Date()
  const hour = date.getHours()
  const day = date.getDay()
  const pick = <T>(items: readonly T[]): T => {
    const sample = options.random?.() ?? Math.random()
    const normalized = Number.isFinite(sample) && sample >= 0 && sample < 1 ? sample : 0
    const picked = items[Math.min(items.length - 1, Math.floor(normalized * items.length))]
    if (picked === undefined) throw new Error('pet greeting pool is empty')
    return picked
  }
  const periodTag: '早' | '午' | '晚' | '夜' = hour >= 5 && hour < 12
    ? '早'
    : hour >= 12 && hour < 18
      ? '午'
      : hour >= 18 && hour < 23
        ? '晚'
        : '夜'
  const periodGreeting = hour >= 5 && hour < 9
    ? '早安'
    : hour >= 9 && hour < 12
      ? '上午好'
      : hour >= 12 && hour < 14
        ? '中午好'
        : hour >= 14 && hour < 18
          ? '下午好'
          : hour >= 18 && hour < 23
            ? '晚上好'
            : '夜深啦'
  const cleanMood = options.moodLabel ? stripControlChars(options.moodLabel).trim().slice(0, 16) : ''
  if (options.lines?.length) {
    const customLines = options.lines
      .map(line => stripControlChars(line).trim())
      .filter(Boolean)
    if (customLines.length > 0) {
      const taggedMatching: string[] = []
      const untagged: string[] = []
      for (const entry of customLines) {
        const match = /^\[(早|午|晚|夜)\]\s*(.+)$/u.exec(entry)
        if (match) {
          if (match[1] === periodTag && match[2] !== undefined && match[2].trim().length > 0) {
            taggedMatching.push(match[2].trim())
          }
        } else {
          untagged.push(entry)
        }
      }
      const rawPool = taggedMatching.length > 0 ? taggedMatching : untagged
      const renderedPool = rawPool
        .map(tpl => stripControlChars(
          tpl
            .replaceAll('{name}', safeName)
            .replaceAll('{greeting}', periodGreeting)
            .replaceAll('{mood}', cleanMood || '平常'),
        ).trim())
        .filter(Boolean)
        .map(rendered => Array.from(rendered).slice(0, 80).join(''))
      if (renderedPool.length > 0) {
        const choices = renderedPool.filter(line => line !== options.previous)
        return pick(choices.length > 0 ? choices : renderedPool)
      }
    }
  }
  const timePool = hour >= 5 && hour < 9
    ? [`早安！${safeName}已经冒泡就位啦～`, `清晨好呀，${safeName}精神满满来陪你啦！`]
    : hour >= 9 && hour < 12
      ? [`上午好！${safeName}准备就绪，今天想先推进哪件事？`, `嗨，上午好呀～${safeName}在桌角守着你！`]
      : hour >= 12 && hour < 14
        ? [`中午好呀，记得好好吃饭休息，${safeName}陪你充充电～`, `午安！${safeName}端着小碗来打个招呼～`]
        : hour >= 14 && hour < 18
          ? [`下午好！累了就伸个懒腰，${safeName}陪你稳稳推进～`, `嗨，下午好呀～${safeName}来给你鼓鼓劲！`]
          : hour >= 18 && hour < 23
            ? [`晚上好呀，${safeName}上线陪你啦～`, `傍晚好！忙完手头的事记得歇一歇，${safeName}在这儿呢。`]
            : [`夜深啦，${safeName}揉揉眼睛陪着你，忙完早点休息哦～`, `这么晚还在呀，${safeName}安静陪你把收尾做完～`]
  const alternatives = timePool.filter(line => !options.previous?.startsWith(line))
  const base = pick(alternatives.length > 0 ? alternatives : timePool)
  const dayPool = WEEKDAY_HINTS[day]
  const dayTail = dayPool !== undefined ? ` ${pick(dayPool)}` : ''
  return Array.from(`${base}${dayTail}`.trim()).slice(0, 80).join('')
}
