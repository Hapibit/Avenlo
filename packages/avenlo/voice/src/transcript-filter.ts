/**
 * Noise, filler, and non-speech ASR tag filtering for live voice & Skydive transcripts.
 * Keeps active desktop control turns immune to ambient coughs, breaths, punctuation-only
 * artifacts, and hesitation fillers while preserving valid short commands ("停", "好", "等一下").
 * @module @deepseek-ai/dsh-avenlo-voice/src/transcript-filter
 */

const NON_SPEECH_ANNOTATION_RE = new RegExp(
  [
    '<\\|[^|>]+\\|>',
    '\\[(?:noise|cough|laughter|laugh|silence|music|breath|sigh|applause|snort|hum|哼|笑|笑声|咳嗽|噪音|静音|音乐|叹气)[^\\]]*\\]',
    '【(?:噪音|咳嗽|笑|笑声|静音|音乐|叹气)[^】]*】',
    '（(?:噪音|咳嗽|笑|笑声|静音|音乐|叹气)[^）]*）',
    '\\((?:noise|cough|laughter|laugh|silence|music|breath|sigh)\\)',
  ].join('|'),
  'giu',
)

const NOISE_TOKEN_SPLIT_RE = /[\s\p{P}\p{S}]+/gu

const SKYDIVE_NOISE_FILLER_RE = new RegExp(
  '^(?:' + [
    '嗯+', '啊+', '呃+', '额+', '哦+', '噢+', '诶+', '欸+', '哎+', '唉+',
    '哼+', '哈+', '呵+', '嘿+', '嘶+', '呼+', '咳+', '喂+', '唔+', '呐+', '呀+', '哇+', '咦+',
    'uh+', 'um+', 'ah+', 'oh+', 'hm+', 'mm+', 'mhm+', 'err+', 'er+', 'eh+',
    'huh+', 'ugh+', 'phew+', 'shh+', 'tsk+', 'ha+', 'haha+', 'hehe+',
  ].join('|') + ')$',
  'iu',
)

const COMPOUND_ZH_FILLER_RE = /^[嗯啊呃额哦噢诶欸哎唉哼哈呵嘿嘶呼咳喂唔]+$/u

/**
 * Detect short ambient-noise, non-speech ASR annotation, or hesitation-filler transcripts
 * (e.g. punctuation-only, `"嗯。"`, `"uh um"`, `"[cough]"`) so background noise never
 * interrupts active Skydive desktop control or locks the turn.
 * Valid short commands (`"停"`, `"好"`, `"等一下"`, `"打开记事本"`) always return `false`.
 * @param text - Raw ASR transcript text.
 * @returns `true` when the transcript should be discarded as non-command noise.
 */
export function isLikelySkydiveNoiseTranscript(text: string): boolean {
  const withoutTags = text.replace(NON_SPEECH_ANNOTATION_RE, ' ').trim()
  if (withoutTags.length === 0) return true
  const tokens = withoutTags.split(NOISE_TOKEN_SPLIT_RE).filter(token => token.length > 0)
  if (tokens.length === 0) return true
  if (tokens.every(token => SKYDIVE_NOISE_FILLER_RE.test(token))) return true
  const core = tokens.join('')
  return SKYDIVE_NOISE_FILLER_RE.test(core) || COMPOUND_ZH_FILLER_RE.test(core)
}
