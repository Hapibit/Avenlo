/** Official Qwen3.8-Omni / Qwen3.5-Omni realtime voices.
 * Source: https://help.aliyun.com/zh/model-studio/omni-voice-list (fetched 2026-11-13).
 */
export interface OmniVoice {
  readonly value: string
  readonly name: string
  readonly description: string
}

export const QWEN_OMNI_DEFAULT_VOICE = 'Tina'

export const QWEN_OMNI_VOICES: readonly OmniVoice[] = [
  { value: 'Tina', name: '甜甜', description: '我的声音像温热的奶茶，甜甜的、暖暖的，但解决问题可一点都不含糊哦！' },
  { value: 'Cindy', name: '林欣宜', description: '台湾说话嗲嗲的小姐姐' },
  { value: 'Liora Mira', name: '清欢', description: '用声音织就烟火人间的温柔' },
  { value: 'Raymond', name: '林川野', description: '声音清亮，爱吃外卖的宅男' },
  { value: 'Zane', name: '泽恩', description: '磁性迷人' },
  { value: 'Katerina', name: '卡捷琳娜', description: '御姐音色，韵律回味十足' },
  { value: 'Ryan', name: '甜茶', description: '节奏拉满，戏感炸裂，真实与张力共舞' },
  { value: 'Mia', name: '温柔生活博主-舒然', description: '以细腻声音，传递慢生活美学与日常治愈力量的生活艺术家' },
  { value: 'Cici', name: '绵绵', description: '邻家妹妹，活泼可爱，声线软糯' },
  { value: 'Theo Calm', name: '予安', description: '在静默处传递理解，在言语间疗愈人心。' },
  { value: 'Serena', name: '苏瑶', description: '温柔小姐姐' },
  { value: 'Maia', name: '四月', description: '知性与温柔的碰撞' },
  { value: 'Evan', name: '江晨', description: '男大学生，年下奶狗' },
  { value: 'Qiao', name: '小乔妹', description: "超关键！她不是普通可爱，而是'表面甜妹，个性十足'" },
  { value: 'Momo', name: '茉兔', description: '撒娇搞怪，逗你开心' },
  { value: 'Wil', name: '伟伦', description: '在深圳长大的港台腔小哥哥' },
  { value: 'Angel', name: '台普-安琪', description: '略带台式口音，她超甜的哦！' },
  { value: 'Li Cassian', name: '东厂-李公公', description: '话中三分留白、七分察言观色' },
  { value: 'Joyner', name: '喜剧担当-阿逗', description: '搞笑、夸张、接地气' },
  { value: 'Gold', name: '金爷', description: '西海岸黑人 Rapper' },
  { value: 'Jennifer', name: '詹妮弗', description: '品牌级、电影质感般美语女声' },
  { value: 'Aiden', name: '艾登', description: '精通厨艺的美语大男孩' },
  { value: 'Mione', name: '敏儿', description: '成熟，知性英国邻家妹妹' },
  { value: 'Sunny', name: '四川-晴儿', description: '甜到你心里的川妹子' },
  { value: 'Dylan', name: '北京-晓东', description: '北京胡同里长大的少年' },
  { value: 'Eric', name: '四川-程川', description: '一个跳脱市井的四川成都男子' },
  { value: 'Peter', name: '天津-李彼得', description: '天津相声，专业捧哏' },
  { value: 'Joseph Chen', name: '阿樸伯', description: '我是阿樸伯，本名陳志樸，南洋老華僑。' },
  { value: 'Marcus', name: '陕西-秦川', description: '面宽话短，心实声沉——老陕的味道。' },
  { value: 'Li', name: '南京-老李', description: '骂骂咧咧的南京话伯伯。' },
  { value: 'Rocky', name: '粤语-阿强', description: '幽默风趣的阿强，在线陪聊' },
  { value: 'Kiki', name: '粤语-阿清', description: '甜美的港妹闺蜜' },
  { value: 'Sohee', name: '素熙', description: '温柔开朗，情绪丰富的韩国欧尼' },
  { value: 'Eliška', name: '艾莉卡', description: '每个单词都传递中欧的匠心与温度' },
  { value: 'Alek', name: '阿列克', description: '一开口，是战斗民族的冷，也是毛呢大衣下的暖' },
  { value: 'Arda', name: '阿尔达', description: '不高亢，也不低沉，干净利落中带着温润的气质' },
  { value: 'Dolce', name: '多尔切', description: '慵懒的意大利大叔' },
  { value: 'Lenn', name: '莱恩', description: '理性是底色，叛逆藏在细节里——穿西装也听后朋克的德国青年。' },
  { value: 'Ono Anna', name: '小野杏', description: '鬼灵精怪的青梅竹马' },
  { value: 'Sonrisa', name: '索尼莎', description: '热情开朗的拉美大姐' },
  { value: 'Bodega', name: '博德加', description: '热情的西班牙大叔' },
  { value: 'Andre', name: '安德雷', description: '声音磁性，自然舒服、沉稳男生' },
  { value: 'Radio Gol', name: '拉迪奥·戈尔', description: '足球诗人 Rádio Gol！今天我要用名字为你们解说足球。' },
  { value: 'Rizky', name: '阿力', description: '印尼的青年小伙，声线个性' },
  { value: 'Roya', name: '萝雅', description: '热爱运动的女孩，拥有一颗自由的心。' },
  { value: 'Hana', name: '阿幸', description: '爱狗狗的越南成熟姐姐' },
  { value: 'Jakub', name: '雅克', description: '波兰小镇文艺青年，声线磁性性感' },
  { value: 'Griet', name: '海娜', description: '荷兰成熟又文艺的女性' },
  { value: 'Marina', name: '玛丽娜', description: '一个在多元文化城市中长大的女孩。' },
  { value: 'Siiri', name: '西芮', description: '内敛温柔，语速舒缓如湖面微澜' },
  { value: 'Ingrid', name: '林恩', description: '挪威乡村姑娘' },
  { value: 'Sigga', name: '海娜', description: '冰岛小镇的知性女青年' },
  { value: 'Bea', name: '雅娜', description: '爱喝咖啡的菲律宾甜甜小姐姐' },
  { value: 'Chloe', name: '思怡', description: '马来西亚白领女生' },
  { value: 'Emilien', name: '埃米尔安', description: '浪漫的法国大哥哥' },
]

/** Aliyun Model Studio service region (browser-safe constant union). */
export type AliyunRegion = 'beijing' | 'singapore'
/** Aliyun Beijing region default API base URL (browser-safe constant). */
export const ALIYUN_BEIJING_BASE_URL = 'https://dashscope.aliyuncs.com'
/** Aliyun Singapore region default API base URL (browser-safe constant). */
export const ALIYUN_SINGAPORE_BASE_URL = 'https://dashscope-intl.aliyuncs.com'

/** 内置鲸鱼娘（大肥鱼）默认音色标识（用于客户端本地试听与默认选中语义）。 */
export const BUILTIN_WHALE_VOICE_ID = 'builtin-whale'

/** CosyVoice v3 Flash 系统预置语音合成音色列表（客户端可安全复用）。 */
export const ALIYUN_TTS_SYSTEM_VOICES = ['longanhuan_v3', 'longanyang', 'longhuhu_v3', 'longanhuan'] as const
export const ALIYUN_TTS_DEFAULT_VOICE = ALIYUN_TTS_SYSTEM_VOICES[0]

/** Whether a narration voice can be used in the selected Model Studio region. */
export function isTtsVoiceAvailableInRegion(voice: string, region: AliyunRegion | undefined): boolean {
  // Bailian lists Dragon Anhuan V3 in Beijing only. Classic is a separate, cross-region system voice.
  return region !== 'singapore' || voice !== 'longanhuan_v3'
}

/** Resolve the effective narration voice without changing the saved selection. */
export function resolveTtsVoiceInRegion(region: AliyunRegion | undefined, selected?: string): string {
  const voice = selected?.trim()
  if (voice && isTtsVoiceAvailableInRegion(voice, region)) return voice
  return region === 'singapore' ? 'longanhuan' : ALIYUN_TTS_DEFAULT_VOICE
}
