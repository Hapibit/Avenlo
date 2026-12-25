/**
 * Skydive safety-brake classifier (`play_control`), instant directional/scroll reflex classifier,
 * and non-destructive `desktop_quick_action` validator/dispatcher. Single-model Skydive
 * (`qwen3.8-omni-flash` over HTTP + ASR/TTS) runs local `play_control` brakes and instant
 * directional/page/scroll/Esc keys while handing desktop tasks to the backend Agent loop;
 * `desktop_quick_action` tool validation remains for legacy Omni Realtime tool-call paths.
 */
import type { Context } from '@deepseek-ai/cordis'

/** Validated safe Skydive reflex or Omni `desktop_quick_action` payload. */
export type SkydiveVoiceReflex =
  | { readonly kind: 'key'; readonly key: string; readonly label: string }
  | { readonly kind: 'scroll'; readonly deltaY: number; readonly label: string }
  | { readonly kind: 'open' | 'click'; readonly name: string; readonly label: string }
  | { readonly kind: 'play_control'; readonly action: 'pause' | 'faster' | 'slower' | 'resume' | 'stop' }

/** Discriminated authorization verdict for executing a `desktop_quick_action` against verified user speech. */
export type UtteranceAuthorization =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'user_negated_action' | 'read_only_query' }

/** Discriminated execution result preventing confusion between verified wins, unverified input sends, and denials. */
export type SkydiveVoiceReflexOutcome =
  | { readonly kind: 'done'; readonly verified: boolean; readonly spokenAck?: string }
  | { readonly kind: 'denied'; readonly spokenAck: string; readonly mutatedOs?: boolean }
  | { readonly kind: 'escalated' }

interface DuckSkydivePulse {
  dispatchSkydiveReflexKey?(
    sessionId: string,
    request: {
      readonly kind: 'key' | 'scroll' | 'open' | 'click'
      readonly key?: string
      readonly deltaY?: number
      readonly name?: string
      readonly traceId?: string
    },
    signal?: AbortSignal,
  ): Promise<{ readonly handled: boolean; readonly verified?: boolean; readonly reason?: string }>
  handleSkydivePlayControl?(
    sessionId: string,
    action: 'pause' | 'faster' | 'slower' | 'resume' | 'stop',
  ): { readonly handled: boolean; readonly spokenAck?: string }
  isSkydiveTerseSpeechActive?(sessionId: string): boolean
  currentSkydiveControlEpoch?(sessionId: string): number
  beginSkydiveCall?(sessionId: string, startedAtMs?: number): void
  prewarmSkydivePerception?(sessionId: string): void
  releaseSkydiveLease?(sessionId: string): void
}

const MAX_REFLEX_CHARS = 18
const MAX_INSTANT_KEY_OR_SCROLL_COMPACT_CHARS = 10
const MAX_INSTANT_KEY_OR_SCROLL_RAW_CHARS = 12
const TRIM_PUNCT_RE = /^[\s。！？.!?,，、;；:：…~～]+|[\s。！？.!?,，、;；:：…~～]+$/gu
const HARMLESS_NEGATION_IDIOM_RE = new RegExp(
  '(?:不用谢|不用客气|不用担心|不要紧|不要钱|不要怕|不必客气|不必担心|别客气|别担心|别见外|不用注册|不用登录|别动(?:按钮|键|图标|菜单|开关))',
  'gu',
)
const SELF_CORRECTION_OVERRIDE_RE = /(?:^|[\s，,。！？!?、;；])算了[\s，,、。!！]*(?=还是)/gu
const CLAUSE_SPLIT_RE = /(?<=[?？])\s*|[，,。！!;；\n]+|\s+(?=(?:but|instead)\b)|(?=(?:而是|改[成为]|换成|反而))/iu
const BARE_NEGATION_CLAUSE_RE = /^(?:no|nope|nah|不|不是(?:这个|那个)?)$/iu
const NON_COMMAND_TRAILING_RE = /(?:[?？]\s*$|(?:吗|嘛|呢|好不好|行不行|可不可以)\s*$|除非|的话|如果|要是|假如|否则|\b(?:unless|if)\b)/iu
const AFFIRMATIVE_TARGET_EXTRACT_RE = new RegExp(
  '(?:打开|启动|运行|点击|单击|点一下|点开|点(?!头|歌|外卖|菜|餐|赞|名|评|燃|亮)|换成|改[成为]|而是'
  + '|(?:^|[\\s，,、请帮我先再就])开(?![始关源心发机])|\\b(?:open|launch|click|tap|press|hit)\\b)(.*)$',
  'iu',
)
const NEGATED_TARGET_EXTRACT_RE = new RegExp(
  '(?:打开|启动|运行|点击|单击|点一下|点开|点(?!头|歌|外卖|菜|餐|赞|名|评|燃|亮)|换成|改[成为]|而是'
  + '|(?:^|[\\s，,、请帮我先再就别不去给乱替])开(?![始关源心发机])|\\b(?:open|launch|click|tap|press|hit)\\b)(.*)$',
  'iu',
)
const LEADING_NEGATION_STRIP_RE = new RegExp(
  '^(?:千万别|不需要|用不着|没让你|没叫你|不是让你|不是要|我没说要|不要|不用|先别|可别|无需|不必|不是|不想|别|不'
  + "|\\b(?:do\\s+not|don['’]t|never)\\b)[\\s，,、]*",
  'iu',
)
const CLAUSE_TARGET_HEAD_RE = /^(?:[\s。！？.!?,，、;；:：…~～]+|一下\s*|这个\s*|那个\s*|(?:the|app)\s+)+/iu
const CLAUSE_TARGET_TAIL_RE = /(?:一下|吧|呗|啊|呀|了|啦|嘛|呢|\s+(?:please|now)|[\s。！？.!?,，、;；:：…~～])+$/iu
const NEGATED_TARGET_SPLIT_RE = /(?:或者|以及|和|或|跟|及|、|,|[\\/]|\b(?:and|or)\b)/iu
const LEADING_SPLIT_VERB_RE = /^(?:打开|启动|运行|点击|单击|点一下|点开|open|launch|click|tap|press|hit)\s*/iu
const HANGUP_CLAUSE_SPLIT_RE = /[，,。！!;；\n]+/u
const NEGATED_HANGUP_RE = new RegExp(
  '(?:别先挂|不用先挂|先不用挂|先别挂|不要先挂|别挂|不要挂|不用挂|别结束|不要结束|别断开|不要断开|先别走|别再见|别拜拜'
  + '|don[\'’]?t\\s+(?:hang\\s*up|end|disconnect)|do\\s+not\\s+(?:hang\\s*up|end|disconnect))',
  'iu',
)
const MESSAGE_OR_QUOTED_HANGUP_RE = new RegExp(
  '(?:["“”「」『』《》]'
  + '|发(?:一[句条个段]|个|送|消息|给|出去)?|回复|回[一给个]|输入|打字|写(?:一[句个]|个|上|下|入)?|填(?:写|入)?'
  + '|粘贴|复制|搜索|搜一下|查(?:一下|找)?|翻译|念(?:一下)?|读(?:一下)?|告诉|转告|点击|单击|点一下|打开|启动'
  + '|(?:跟|和|对|向).{1,10}说|给.{1,10}(?:发|回|留|说|写)|在.{1,12}(?:里|中|上)'
  + '|\\b(?:send|type|write|reply|text|message|tell|say|input|enter|paste|copy|search|translate|read|click|tap|open|launch)\\b)',
  'iu',
)
const HANGUP_LEAD_ZH_RE = new RegExp(
  '^(?:那我就|那就|那我|那|我就|我|好了?|行了?|嗯+|哦+|好吧|行吧|可以了?|没事了?|没别的事了?|不用了?'
  + '|谢谢你?|多谢|感谢|辛苦了?|晚安|帮我|麻烦|请|快|赶紧|现在|直接|立刻|马上)[\\s、]*',
  'iu',
)
const HANGUP_LEAD_EN_RE = new RegExp(
  '^(?:okay|ok|alright|all\\s+right|well|so|now|just|please|thanks|thank\\s+you|great|good|got\\s+it'
  + '|that[\'’]?s\\s+all|i[\'’]?m\\s+done|we[\'’]?re\\s+done)[\\s,!]*',
  'iu',
)
const HANGUP_CORE_ZH_RE = new RegExp(
  '^(?:'
  + '(?:先)?挂(?:断|掉)?(?:一下)?(?:(?:这[个次]|当前)?(?:电话|通话|语音(?:通话)?))'
  + '|先挂(?:了吧?|啦|吧)?|挂(?:了吧?|啦|吧)|挂断|挂掉'
  + '|(?:结束|退出|关闭|关掉|断开)(?:这[个次]|当前)?(?:电话|通话|语音(?:通话)?)'
  + '|拜拜|再见|回见|回头见|下次见|先这样|就到这儿?|今天就到这儿?'
  + ')(?:吧|啦|了|呀|啊|哦|哈|呗)*'
  + '(?:[\\s、]*(?:晚安|谢谢你?|多谢|感谢|辛苦了?|早点休息|拜拜|再见|回见)(?:吧|啦|了|呀|啊|哦|哈|呗)*)*$',
  'iu',
)
const HANGUP_CORE_EN_RE = new RegExp(
  '^(?:'
  + 'hang\\s*up(?:\\s+(?:the\\s+|this\\s+)?(?:call|phone))?'
  + '|end\\s+(?:the\\s+|this\\s+)?(?:voice\\s+)?call'
  + '|disconnect(?:\\s+(?:the\\s+|this\\s+)?(?:call|voice))?'
  + '|goodbye|bye\\s*bye|bye|see\\s+(?:you|ya)(?:\\s+(?:later|soon|tomorrow))?'
  + ')(?:\\s+(?:now|please|for\\s+now))?$',
  'iu',
)
const HANGUP_CLOSING_FILLER_RE = /^(?:谢谢你?|多谢|感谢|晚安|辛苦了?|早点休息|拜拜|再见|好了?|行了?|嗯+|thanks|thank\s+you|good\s*night|bye|goodbye)$/iu
const CONDITIONAL_CLAUSE_RE = /(?:除非|的话|如果|要是|假如|假设|万一|否则|\b(?:if|unless|whether|suppose|what\s+if)\b)/iu
const MODAL_QUESTION_CLAUSE_RE = new RegExp(
  '(?:要不要|需不需要|应不应该|可不可以|能不能|行不行|好不好|是不是要|该不该|会不会|(?:吗|嘛|好不好|行不行|可不可以)\\s*[?？]?$'
  + '|^(?:should|would\\s+i|shall\\s+i|may\\s+i|might|do\\s+i|does|did|is|are|was|were|what|which|where|why|how|who|can\\s+i|could\\s+i)\\b)',
  'iu',
)
const POLITE_LEAD_ONLY_RE = /^(?:请|帮我|给我|替我|麻烦(?:你)?|你|先|再|去|来|快|顺便)+$/u
const INSPECTION_TAIL_RE = /(?:看看|看一下|看下|瞧瞧|告诉我|查一下|\band\s+(?:see|check|tell|read|look)\b|\bto\s+(?:see|check|read|look)\b)/iu
const PURE_READ_ONLY_QUERY_RE = new RegExp(
  '(?:念出来|读出来|念一下|读一下|念给我听|读给我听|念一遍|读一遍'
  + '|写了什么|写了啥|说了什么|说了啥|写的是|显示的是|是什么内容'
  + '|(?:^|[\\s，,])(?:他|她|他们|她们|别人|有人|人家|对方|同事|朋友|老板)(?:刚(?:刚|才)?)?(?:说|叫我|让我)'
  + '|(?:页面|屏幕|窗口|按钮|菜单|弹窗|对话框|标题|这里|那里|上面|下面)(?:上|里)?(?:写着|显示着?|标着|写的是)'
  + '|\\b(?:read\\s+(?:the\\s+)?(?:screen|text|content|aloud|out)|tell\\s+me\\s+(?:what|how|where|why|if|whether)|how\\s+to)\\b'
  + '|\\b(?:he|she|they|someone|somebody|the\\s+(?:button|screen|page|window|dialog|popup|menu|prompt|message|text|label|doc(?:ument)?))'
  + '\\s+(?:said|says|reads?|shows?|displays?|told\\s+me\\s+to|asked\\s+me\\s+to)\\b)',
  'iu',
)
const QUOTED_COMMAND_SPAN_RE = /(?:“[^”\n]{1,60}”|「[^」\n]{1,60}」|『[^』\n]{1,60}』|"[^"\n]{1,60}"|'[^'\n]{1,60}')/gu
const ALTERNATIVE_QUESTION_RE = new RegExp(
  '(?:(?:是|写的|显示的)[^，,。！？!?]{1,16}还是'
  + '|(?:打开|开启|关闭|点击|点开|按下?|滑|滚|翻|切|选|上|下|左|右)[^，,。！？!?]{0,12}还是)',
  'u',
)
const INTERROGATIVE_CONTENT_RE = /(?:什么|啥|哪|几(?!下|行|页|步|格|次|秒)|多少|怎么|如何|怎样|为什么|为啥|有没有|是不是|是否)/u
const POSITIVE_OPEN_CLICK_ZH_RE = new RegExp(
  '(?<!已经|有没有|是否|是不是|刚刚|刚才|刚|早就|怎么|如何|写的|显示的|打不|点不|没|未|已)'
  + '(?:打开|开启|启动|运行|调出|唤起|切到|切换到|切回|回到|转到|进入|进一下'
  + '|点击|单击|双击|点一下|点开|点选|按下|按一下|勾选|取消勾选|选中|选择|换成|改[成为]|而是)'
  + '(?!着|的|过|了吗|了没|没有|不了|不开|不动|方式|方法|步骤|教程)'
  + '|(?:^|[\\s，,、请帮我先再就快把])开(?![始关源心发机车门窗灯火玩笑着了没的])'
  + '|(?:^|[\\s，,、请帮我先再就快去来把])点(?![头歌外菜餐赞名评燃亮不没着了么吗呢的])',
  'u',
)
const POSITIVE_OPEN_CLICK_EN_RE = new RegExp(
  '(?:^|[\\s,;!]|(?:please|now|just|then|and|let[\'’]s|can\\s+you|could\\s+you|would\\s+you)\\s+)'
  + '\\b(?:open|launch|start|run|switch\\s+to|bring\\s+up|focus|activate|go\\s+to'
  + '|click|tap|press|hit|select|choose|check|uncheck|toggle)'
  + '\\s+(?!(?:on\\s+my\\s+screen\\b|in\\b|at\\b|right\\s+now\\b|\\?|\\s*$))',
  'iu',
)
const STANDALONE_DIR_OR_KEY_RE = new RegExp(
  '^(?:[上下左右]{1,8}|(?:arrow\\s*)?(?:up|down|left|right)|page\\s*(?:up|down)|esc(?:ape)?)'
  + '(?:\\s+(?:up|down|left|right))*$',
  'iu',
)
const POSITIVE_NAV_ACTION_RE = new RegExp(
  '(?:按(?:一下|个|一次)?(?:上|下|左|右|方向键|上键|下键|左键|右键|上一页|下一页|翻页|esc|escape)'
  + '|(?:往|向)(?:上|下|左|右)|上移|下移|左移|右移|上一页|下一页|翻页|翻一页|翻一下|上翻|下翻|往前翻|往后翻'
  + '|(?:上|下)滑|(?:上|下)拉(?!菜单|框|列表|选项)|(?:上|下)滚(?:动)?|(?:滑|滚)(?:动)?(?:到底|到顶|一下|一点|一屏|上去|下去)'
  + '|退出全屏|关[闭掉]弹窗|返回上一级|退回'
  + '|\\b(?:(?:press|hit|tap|push|go|move|navigate|scroll|swipe|turn|flip)\\s+(?:the\\s+)?(?:arrow\\s*)?'
  + '(?:up|down|left|right|page\\s*(?:up|down)|next\\s+page|prev(?:ious)?\\s+page|esc(?:ape)?)'
  + '|arrow\\s*(?:up|down|left|right)|page\\s*(?:up|down)|next\\s+page|prev(?:ious)?\\s+page|esc(?:ape)?|scroll|swipe)\\b)',
  'iu',
)
const DIRECTIONAL_ACTION_CUES: Readonly<Record<string, RegExp>> = {
  ArrowUp: /(?:(?:往|向)上|按(?:一下)?上|上移|(?:往|向)上翻|\b(?:up|arrow\s*up)\b)/iu,
  PageUp: /(?:上一页|(?:往|向)上翻|\bpage\s*up\b)/iu,
  ArrowDown: /(?:(?:往|向)下|按(?:一下)?下|下移|(?:往|向)下翻|\b(?:down|arrow\s*down)\b)/iu,
  PageDown: /(?:下一页|(?:往|向)下翻|\bpage\s*down\b)/iu,
  ArrowLeft: /(?:(?:往|向)左|按(?:一下)?左|左移|\b(?:left|arrow\s*left)\b)/iu,
  ArrowRight: /(?:(?:往|向)右|按(?:一下)?右|右移|\b(?:right|arrow\s*right)\b)/iu,
  Escape: /(?:按\s*esc|\besc(?:ape)?\b)/iu,
  scrollUp: /(?:(?:往|向)上(?:滚|滑|翻)|\bscroll\s+up\b)/iu,
  scrollDown: /(?:(?:往|向)下(?:滚|滑|翻)|\bscroll\s+down\b)/iu,
}
const NEGATION_RE = new RegExp(
  '(?:'
  + '(?<!要)不要|不用|不需要|用不着|先别|千万别|可别|无需|不必'
  + '|没让你|没叫你|不是让你|不是要|不想|我没说要|取消操作'
  + '|停止\\s*(?:操作|点|点击|打开|翻页|滚动|控制|执行)'
  + '|别\\s*(?:再|先|去|来|乱|瞎|随便|随手|特么|他妈的?|给我|帮我|帮着|替我|往[上下左右]|向[上下左右]){0,4}\\s*(?:按|敲|滚|滑|翻|点|点击|开|打开|关|关闭|动|操作|切|删|发|提|退)'
  + '|(?:^|[\\s，,。！？!?、;；]|那|就)算了(?:$|[\\s，,。！？!?、;；]|吧|罢|啦|呀|啊|别|不|先)'
  + '|\\b(?:do\\s+not|don[\'’]t|never)\\s+(?:(?:want\\s+to|need\\s+to|try\\s+to|actually|really|ever|just|even|please|go\\s+and)\\s+){0,2}(?:click|press|scroll|open|close|send|delete|touch|move|do|tap|type|run|switch|page|go|hit|act|launch|start|use|submit|confirm|navigate|execute|pay|buy|accept|approve|quit|exit|save|copy|paste|refresh|reload)\\b'
  + '|\\b(?:do\\s+not|don[\'’]t)\\s*(?:$|[,.!?，。！？])'
  + '|\\b(?:not\\s+now|no\\s+need\\s+to|hold\\s+off(?:\\s+on)?|skip\\s+that|please\\s+no|wait\\s+no|never\\s*mind|cancel\\s+that|abort\\s+that|stop\\s+(?:clicking|opening|scrolling|pressing))\\b'
  + '|(?:^|[\\s,，。！？!?])no,\\s*(?:click|press|scroll|open|close|send|delete|submit|do|don[\'’]t|go|hit|page|tap)\\b'
  + ')',
  'iu',
)

/** Direct array literal preserved for `skydive-reflex-no-destructive-keys` AST gate (no Enter/Space/Delete/Backspace/Ctrl+Z). */
export const KEY_REFLEX_RULES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^(?:按?上|往上按?|向上按?|up)$/iu, 'ArrowUp', '上'],
  [/^(?:按?下|往下按?|向下按?|down)$/iu, 'ArrowDown', '下'],
  [/^(?:按?左|往左按?|向左按?|left)$/iu, 'ArrowLeft', '左'],
  [/^(?:按?右|往右按?|向右按?|right)$/iu, 'ArrowRight', '右'],
  [/^(?:下一页|page\s*down)$/iu, 'PageDown', '下一页'],
  [/^(?:上一页|page\s*up)$/iu, 'PageUp', '上一页'],
  [/^(?:按\s*esc|escape|esc)$/iu, 'Escape', 'Esc'],
]

/** Maximum character length for a quick-action open/click target name from raw ASR text. */
export const MAX_SKYDIVE_TARGET_NAME_CHARS = 16

/** Maximum character length for a structured `desktop_quick_action` tool target name. */
export const MAX_SKYDIVE_STRUCTURED_TARGET_NAME_CHARS = 48

/** Non-destructive key enum derived directly from `KEY_REFLEX_RULES` (single source of truth). */
export const ALLOWED_SKYDIVE_QUICK_KEYS: readonly string[] = KEY_REFLEX_RULES.map(([, key]) => key)

const SCROLL_REFLEX_RULES: ReadonlyArray<readonly [RegExp, number, string]> = [
  [/^(?:往下滚|向下滚|往下滚动|向下滚动|scroll\s+down)$/iu, -4, '向下滚动'],
  [/^(?:往上滚|向上滚|往上滚动|向上滚动|scroll\s+up)$/iu, 4, '向上滚动'],
]

const PLAY_CONTROL_RULES: ReadonlyArray<readonly [RegExp, 'pause' | 'faster' | 'slower' | 'resume' | 'stop']> = [
  [/^(?:停|停下|停一下|暂停|先停一下|等一下|pause|hold\s+on)$/iu, 'pause'],
  [/^(?:快点|快一点|加速|faster|speed\s+up)$/iu, 'faster'],
  [/^(?:慢点|慢一点|减速|slower|slow\s+down)$/iu, 'slower'],
  [/^(?:继续|resume|continue)$/iu, 'resume'],
  [/^(?:停止(?:自动)?(?:操作|控制|控屏|执行)?|别动|stop|stop\s+playing)$/iu, 'stop'],
]

const MILESTONE_OR_QUESTION_RE = /(?:完成|结束|失败|错误|无法|权限|授权|确认|暂停|卡住|游戏结束|达成|目标|256|512|1024|2048|game\s*over|done|failed|confirm|[?？])/iu
const HIGH_SIGNAL_SKYDIVE_REPLY_RE = new RegExp(
  '(?:失败|错误|无法|找不到|没找到|未找到|打不开|点不了|权限|授权|确认|暂停|卡住|拦截|阻止|不支持|异常|超时'
  + '|游戏结束|达成|目标|合成|256|512|1024|2048'
  + '|\\b(?:game\\s*over|failed|error|blocked|denied|confirm|cannot|can[\'’]t)\\b|[?？])',
  'iu',
)
const BARE_ACK_RE = /^(?:好(?:的|了|哒|呀)?|行(?:了|的)?|嗯+|收到|搞定|没问题|ok|okay)$/iu
const ROUTINE_ACTION_CONFIRM_RE = new RegExp(
  '^(?:(?:好(?:的|了)?|行(?:了)?|嗯+|ok(?:ay)?)[，,\\s]*)?'
  + '(?:(?:我)?(?:已|已经|刚|刚才)?(?:帮你|替你|为你)?)?'
  + '(?:'
  + '(?:操作|步骤|动作|点击|单击|双击|滚动|翻页|滑动|移动|按键)(?:已|已经)?(?:完成|好了|完毕|搞定|成功|结束)了?'
  + '|(?:点|按|滑|滚|翻|移)(?:好了|完了|上去了|下去了|左了|右了|过了)'
  + '|(?:已|已经)(?:帮你|替你|为你)?(?:滚动|滑动|上滑|下滑|上滚|下滚|向上滚动|向下滚动|翻到|翻页|移动|(?:向|往)[上下左右](?:移动|滚动|滑动|翻页)?)'
  + '了?[^，,。！？!?：:；;\\n]{0,8}了?'
  + '|(?:done|scrolled|pressed)(?:\\s+[a-z0-9 ._+-]{1,12})?'
  + ')$',
  'iu',
)

const NAMED_TARGET_RE = /^(?:帮我|请)?(打开|启动|运行|点击|点一下|单击|点)\s*(.{1,16})$/u
const NAMED_TARGET_REJECT_RE = /(?:第.|这|那|它|上面|下面|左边|右边|中间|这里|那里|一下$|^一下|我的|你的|然后|并且|玩|输入|查找|^浏览器$|^\d+$|.+\s*搜索|搜索\s*.+)/u
const STRUCTURED_TARGET_REJECT_RE = /^(?:这|这个|那|那个|它|这里|那里|上面|下面|左边|右边|中间|一下|浏览器|\d+)$/u
const MULTI_CLAUSE_TASK_RE = /(?:发消息|写字|发给|告诉|查一下)/u
const DESTRUCTIVE_NORMALIZED_RE = new RegExp(
  '(?:发送|删除|清空|付款|支付|提交|卸载|注销|关机|重启|格式化|确认|确定|允许|同意|授权|购买|下单|转账|发布|关闭|退出'
  + '|send|delete|remove|erase|destroy|clear|empty|discard|pay|purchase|buy|submit|uninstall|signout|logout|logoff'
  + '|shutdown|poweroff|restart|reboot|format|reset|confirm|allow|approve|accept|authorize|grant|revoke'
  + '|publish|transfer|order|checkout|close|quit|exit)',
  'iu',
)

/** Matches `observation/src/skydive-open-target.ts` `normalizeDestructiveProbe` (strips all punctuation/symbols/combining marks). */
function normalizeDestructiveProbe(name: string): string {
  return name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\.exe$/iu, '')
    .replace(/[-_\s]*(?:快捷方式|shortcut)$/iu, '')
    .replace(/[\p{Cf}\p{Mn}\s\p{P}\p{S}]/gu, '')
}

/** Return `true` when `raw` matches a destructive/submitting/authorizing target forbidden on fast quick-action paths. */
export function isDestructiveQuickTarget(raw: string): boolean {
  const norm = normalizeDestructiveProbe(raw)
  return norm.length > 0 && DESTRUCTIVE_NORMALIZED_RE.test(norm)
}

/** Matches `observation/src/skydive-open-target.ts` `normalizeTargetName` (preserves `+` and `#` so `C++`/`C#` stay distinct from `C`). */
function normalizeTargetIdentity(raw: string): string {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\.exe$/iu, '')
    .replace(/[-_\s]*(?:快捷方式|shortcut)$/iu, '')
    .replace(/(?![+#])[\p{Cf}\s\p{P}\p{S}]/gu, '')
}
const BARE_DIAN_COMPOUND_RE = /^(?:点头|点歌|点外卖|点菜|点餐|点赞|点名|点评|点燃|点亮)/u
const NAMED_TARGET_TRAIL_RE = /(?:一下|吧|呗|啊|呀|[\s。！？.!?,，、;；:：…~～])+$/u
const NAMED_TARGET_HEAD_RE = /^[\s。！？.!?,，、;；:：…~～]+/u

const DELEGABLE_REASONS: ReadonlySet<string> = new Set([
  'requires_control_review', 'no_control_consent', 'capability_missing', 'capability_expired',
  'lease_not_armed', 'lease_revoked', 'stale_target', 'stale_perception', 'stale_security',
  'exe_mismatch', 'r2_requires_transactional', 'control_generation_changed', 'session_generation_changed',
  'unsupported_fast_action', 'unsupported_platform', 'z_order_toctou',
  'target_not_found', 'target_ambiguous', 'target_moved',
])

const DENIAL_ACK: Readonly<Record<string, string>> = {
  read_only: '当前处于只读或预演模式，没有按键。',
  control_stopped: '电脑控制已暂停，没有按键。',
  control_busy: '上一步还在执行，没有追加按键。',
  blocked_command_surface: '当前窗口不允许快捷操作。',
  password_blocked: '当前焦点在密码输入框，已阻止键盘操作。',
  secure_desktop_uac: '当前弹出系统权限或锁屏安全桌面，系统禁止自动键鼠操作，请你手动确认后我再继续。',
  dangerous_uri_blocked: '浏览器地址栏禁止输入危险协议脚本，已安全拦截。',
  driver_unavailable: '当前无法使用键盘控制。',
}

function readPulse(hostCtx: Context | undefined): DuckSkydivePulse | undefined {
  return hostCtx?.get('avenloDesktopPulse') as DuckSkydivePulse | undefined
}

/** Classify only deterministic local safety-brake commands (`stop` / `pause` / `faster` / `slower` / `resume`). */
export function classifySkydivePlayControl(
  rawText: string,
): Extract<SkydiveVoiceReflex, { readonly kind: 'play_control' }> | undefined {
  const trimmed = rawText.trim()
  if (/[?？]\s*$/u.test(trimmed)) return undefined
  const text = trimmed.replace(TRIM_PUNCT_RE, '').trim()
  if (text.length === 0 || text.length > MAX_REFLEX_CHARS) return undefined
  for (const [pattern, action] of PLAY_CONTROL_RULES) {
    if (pattern.test(text)) return { kind: 'play_control', action }
  }
  return undefined
}

/**
 * Classify ONLY ultra-safe, unambiguous directional/page/Esc key or scroll commands for zero-LLM local fast
 * execution (`KEY_REFLEX_RULES` & `SCROLL_REFLEX_RULES` only — strictly non-negated, non-question, `<= 10`
 * compact chars, NEVER `open`/`click` and NEVER destructive keys).
 */
export function classifySkydiveInstantKeyOrScroll(
  rawText: string,
): Extract<SkydiveVoiceReflex, { readonly kind: 'key' | 'scroll' }> | undefined {
  const trimmed = rawText.trim()
  if (/[?？]\s*$/u.test(trimmed)) return undefined
  const text = trimmed.replace(TRIM_PUNCT_RE, '').trim()
  const compactLength = text.replace(/\s+/gu, '').length
  if (
    text.length === 0
    || text.length > MAX_INSTANT_KEY_OR_SCROLL_RAW_CHARS
    || compactLength > MAX_INSTANT_KEY_OR_SCROLL_COMPACT_CHARS
  ) {
    return undefined
  }
  if (isNegatedSkydiveUtterance(text)) return undefined
  for (const [pattern, key, label] of KEY_REFLEX_RULES) {
    if (pattern.test(text)) return { kind: 'key', key, label }
  }
  for (const [pattern, deltaY, label] of SCROLL_REFLEX_RULES) {
    if (pattern.test(text)) return { kind: 'scroll', deltaY, label }
  }
  return undefined
}

/**
 * Resolve deterministic Skydive ASR-final reflex: `play_control` safety brakes always win;
 * instant directional/page/scroll/Esc keys only fire when no prior split-sentence segment is buffered.
 */
export function resolveSkydiveAsrReflex(
  content: string,
  hasPendingInput: boolean,
): {
  readonly reflex: SkydiveVoiceReflex | undefined
  readonly isStopOrPause: boolean
  readonly isInline: boolean
} {
  const playControl = classifySkydivePlayControl(content)
  if (playControl !== undefined) {
    const isStopOrPause = playControl.action === 'stop' || playControl.action === 'pause'
    return { reflex: playControl, isStopOrPause, isInline: !isStopOrPause }
  }
  const instant = hasPendingInput ? undefined : classifySkydiveInstantKeyOrScroll(content)
  return { reflex: instant, isStopOrPause: false, isInline: instant !== undefined }
}

function sanitizeNegationText(rawText: string): string {
  return rawText
    .trim()
    .replace(HARMLESS_NEGATION_IDIOM_RE, '')
    .replace(SELF_CORRECTION_OVERRIDE_RE, ' ')
    .trim()
}

/** Return `true` when the user's verified transcript explicitly prohibits performing a desktop action. */
export function isNegatedSkydiveUtterance(rawText: string): boolean {
  const sanitized = sanitizeNegationText(rawText)
  return sanitized.length > 0 && NEGATION_RE.test(sanitized)
}

function normalizeClauseTarget(raw: string): string {
  const cleaned = raw.replace(CLAUSE_TARGET_HEAD_RE, '').replace(CLAUSE_TARGET_TAIL_RE, '').trim()
  return normalizeTargetIdentity(cleaned)
}

function extractAffirmativeTarget(clause: string): string | undefined {
  const match = AFFIRMATIVE_TARGET_EXTRACT_RE.exec(clause)
  if (match === null) return undefined
  const normalized = normalizeClauseTarget(match[1])
  return normalized.length > 0 ? normalized : undefined
}

function extractNegatedTargets(clause: string): string[] {
  const verbMatch = NEGATED_TARGET_EXTRACT_RE.exec(clause)
  const raw = verbMatch !== null ? verbMatch[1] : clause.replace(LEADING_NEGATION_STRIP_RE, '')
  const stripped = raw.replace(CLAUSE_TARGET_HEAD_RE, '').replace(CLAUSE_TARGET_TAIL_RE, '').trim()
  if (stripped.length === 0) return []
  return stripped
    .split(NEGATED_TARGET_SPLIT_RE)
    .map((part) => {
      let cur = part.trim()
      for (let i = 0; i < 4; i += 1) {
        const next = cur
          .replace(CLAUSE_TARGET_HEAD_RE, '')
          .replace(LEADING_NEGATION_STRIP_RE, '')
          .replace(LEADING_SPLIT_VERB_RE, '')
          .trim()
        if (next === cur) break
        cur = next
      }
      return normalizeClauseTarget(cur)
    })
    .filter(part => part.length > 0)
}

function isExplicitHangupClause(clause: string): boolean {
  let cur = clause.replace(TRIM_PUNCT_RE, '').trim()
  if (cur.length === 0) return false
  for (let i = 0; i < 4; i += 1) {
    const next = cur.replace(HANGUP_LEAD_ZH_RE, '').replace(HANGUP_LEAD_EN_RE, '').trim()
    if (next === cur) break
    cur = next
  }
  return cur.length > 0 && (HANGUP_CORE_ZH_RE.test(cur) || HANGUP_CORE_EN_RE.test(cur))
}

/** Return `true` only when verified user speech explicitly asks to end or leave the voice call at utterance level. */
export function isExplicitVoiceHangupIntent(rawText: string): boolean {
  const trimmed = rawText.trim()
  if (trimmed.length === 0 || /[?？]\s*$/u.test(trimmed) || NEGATED_HANGUP_RE.test(trimmed)) return false
  if (MESSAGE_OR_QUOTED_HANGUP_RE.test(trimmed)) return false
  const cleaned = trimmed.replace(TRIM_PUNCT_RE, '').trim()
  if (cleaned.length === 0) return false
  const clauses = cleaned.split(HANGUP_CLAUSE_SPLIT_RE).map(c => c.trim()).filter(c => c.length > 0)
  if (clauses.length === 0) return false
  let lastHangupIdx = -1
  for (let i = 0; i < clauses.length; i += 1) {
    if (isExplicitHangupClause(clauses[i])) lastHangupIdx = i
  }
  if (lastHangupIdx < 0) return false
  for (let i = lastHangupIdx + 1; i < clauses.length; i += 1) {
    const tail = clauses[i].replace(TRIM_PUNCT_RE, '').trim()
    if (tail.length > 0 && !HANGUP_CLOSING_FILLER_RE.test(tail)) return false
  }
  return true
}

function clauseAuthorizesQuickAction(clause: string): boolean {
  const trimmed = clause.trim()
  if (trimmed.length === 0 || CONDITIONAL_CLAUSE_RE.test(trimmed) || MODAL_QUESTION_CLAUSE_RE.test(trimmed)) return false
  let effective = trimmed
  const tailMatch = INSPECTION_TAIL_RE.exec(effective)
  if (/[?？]\s*$/u.test(effective)) {
    if (tailMatch === null) return false
    const prefix = effective.slice(0, tailMatch.index).trim()
    if (prefix.length === 0 || POLITE_LEAD_ONLY_RE.test(prefix)) return false
    effective = prefix
  } else if (tailMatch !== null) {
    const prefix = effective.slice(0, tailMatch.index).trim()
    if (prefix.length > 0 && !POLITE_LEAD_ONLY_RE.test(prefix)) effective = prefix
  }
  const bare = effective.replace(TRIM_PUNCT_RE, '').trim()
  if (bare.length === 0) return false
  if (STANDALONE_DIR_OR_KEY_RE.test(bare)) return true
  if (PURE_READ_ONLY_QUERY_RE.test(effective) || ALTERNATIVE_QUESTION_RE.test(effective)) return false
  if (INTERROGATIVE_CONTENT_RE.test(effective)) return false
  const unquoted = effective.replace(QUOTED_COMMAND_SPAN_RE, ' TARGET ')
  if (POSITIVE_OPEN_CLICK_ZH_RE.test(unquoted) || POSITIVE_OPEN_CLICK_EN_RE.test(unquoted)) return true
  return POSITIVE_NAV_ACTION_RE.test(unquoted)
}

/**
 * Authorize whether verified speech `rawText` permits executing `reflex` via `desktop_quick_action`.
 * Enforces explicit negation checks first, then fail-closed positive desktop action authorization so pure
 * read-only visual queries ("帮我看看屏幕上写了什么", "what is on my screen") never mutate the OS.
 */
export function authorizeSkydiveQuickAction(rawText: string, reflex: SkydiveVoiceReflex): UtteranceAuthorization {
  if (reflex.kind === 'play_control') return { allowed: true }
  if (isNegatedForSkydiveReflex(rawText, reflex)) return { allowed: false, reason: 'user_negated_action' }
  const sanitized = sanitizeNegationText(rawText)
  if (sanitized.length === 0) return { allowed: false, reason: 'read_only_query' }
  const clauses = sanitized.split(CLAUSE_SPLIT_RE).map(c => c.trim()).filter(c => c.length > 0)
  let candidateClauses = clauses
  if (NEGATION_RE.test(sanitized)) {
    let lastNegIdx = -1
    for (let i = 0; i < clauses.length; i += 1) {
      if (NEGATION_RE.test(clauses[i]) || BARE_NEGATION_CLAUSE_RE.test(clauses[i])) lastNegIdx = i
    }
    candidateClauses = lastNegIdx >= 0 ? clauses.slice(lastNegIdx + 1) : []
  }
  return candidateClauses.some(clause => clauseAuthorizesQuickAction(clause))
    ? { allowed: true }
    : { allowed: false, reason: 'read_only_query' }
}

function reflexActionCue(reflex: SkydiveVoiceReflex): RegExp | undefined {
  if (reflex.kind === 'key') return DIRECTIONAL_ACTION_CUES[reflex.key]
  if (reflex.kind === 'scroll') return reflex.deltaY > 0 ? DIRECTIONAL_ACTION_CUES.scrollUp : DIRECTIONAL_ACTION_CUES.scrollDown
  return undefined
}

/**
 * Evaluate whether `rawText` prohibits executing `reflex`.
 * Pure prohibitions block unconditionally; compound corrective utterances ("不要打开微信，打开 QQ" /
 * "先别往下翻，往上翻一页") allow only the explicitly supported, non-conflicting trailing affirmative action.
 */
export function isNegatedForSkydiveReflex(rawText: string, reflex?: SkydiveVoiceReflex): boolean {
  const sanitized = sanitizeNegationText(rawText)
  if (sanitized.length === 0 || !NEGATION_RE.test(sanitized)) return false
  if (reflex === undefined || reflex.kind === 'play_control') return true
  const clauses = sanitized.split(CLAUSE_SPLIT_RE).map(c => c.trim()).filter(c => c.length > 0)
  let lastNegIdx = -1
  const negatedClauses: string[] = []
  for (let i = 0; i < clauses.length; i += 1) {
    const clause = clauses[i]
    if (NEGATION_RE.test(clause) || BARE_NEGATION_CLAUSE_RE.test(clause)) {
      lastNegIdx = i
      negatedClauses.push(clause)
    }
  }
  if (lastNegIdx < 0) return true
  const trailing = clauses.slice(lastNegIdx + 1).filter(c => !NON_COMMAND_TRAILING_RE.test(c))
  if (trailing.length === 0) return true
  if (reflex.kind === 'open' || reflex.kind === 'click') {
    const normTarget = normalizeClauseTarget(reflex.name)
    if (normTarget.length === 0) return true
    if (negatedClauses.some(c => extractNegatedTargets(c).includes(normTarget))) return true
    return !trailing.some(c => extractAffirmativeTarget(c) === normTarget)
  }
  const cue = reflexActionCue(reflex)
  if (cue === undefined) return true
  if (negatedClauses.some(c => cue.test(c))) return true
  return !trailing.some(c => cue.test(c))
}

/** Classify a short spoken command across all safe reflex categories (used by tests & play-control matching). */
export function classifySkydiveVoiceReflex(rawText: string): SkydiveVoiceReflex | undefined {
  const playControl = classifySkydivePlayControl(rawText)
  if (playControl !== undefined) return playControl
  const trimmed = rawText.trim()
  if (/[?？]\s*$/u.test(trimmed)) return undefined
  const text = trimmed.replace(TRIM_PUNCT_RE, '').trim()
  if (text.length === 0 || text.length > MAX_REFLEX_CHARS) return undefined
  if (isNegatedSkydiveUtterance(text)) return undefined
  for (const [pattern, key, label] of KEY_REFLEX_RULES) {
    if (pattern.test(text)) return { kind: 'key', key, label }
  }
  for (const [pattern, deltaY, label] of SCROLL_REFLEX_RULES) {
    if (pattern.test(text)) return { kind: 'scroll', deltaY, label }
  }
  const named = NAMED_TARGET_RE.exec(text)
  if (named !== null) {
    const verb = named[1]
    const rawUntrimmed = named[2].replace(NAMED_TARGET_HEAD_RE, '').trim()
    const rawTarget = rawUntrimmed.replace(NAMED_TARGET_TRAIL_RE, '').trim()
    const kind = verb === '打开' || verb === '启动' || verb === '运行' ? 'open' : 'click'
    const isBareDianCompound = verb === '点' && BARE_DIAN_COMPOUND_RE.test(`点${rawTarget}`)
    const isDestructiveTarget = isDestructiveQuickTarget(rawTarget)
    const isMultiClauseTask = MULTI_CLAUSE_TASK_RE.test(rawUntrimmed)
    if (
      rawTarget.length > 0
      && rawTarget.length <= MAX_SKYDIVE_TARGET_NAME_CHARS
      && !isBareDianCompound
      && !isDestructiveTarget
      && !isMultiClauseTask
      && !NAMED_TARGET_REJECT_RE.test(rawTarget)
    ) {
      return { kind, name: rawTarget, label: rawTarget }
    }
  }
  return undefined
}

const ALLOWED_REFLEX_KEYS_LOWER: ReadonlyMap<string, { readonly key: string; readonly label: string }> = new Map(
  KEY_REFLEX_RULES.map(([, key, label]) => [key.toLowerCase(), { key, label }]),
)

/**
 * Return `true` when `rawArgs` is a JSON `open`/`click` quick-action call targeting a non-destructive name
 * (safe to escalate to the full desktop Agent when quick-action eligibility rules reject it).
 */
export function isNonDestructiveQuickActionTarget(rawArgs: string): boolean {
  let parsed: unknown
  try { parsed = JSON.parse(rawArgs) } catch { return false }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false
  const obj = parsed as Record<string, unknown>
  if (obj.action !== 'open' && obj.action !== 'click') return false
  if (typeof obj.name !== 'string') return false
  const name = obj.name.replace(NAMED_TARGET_HEAD_RE, '').replace(NAMED_TARGET_TRAIL_RE, '').trim()
  return name.length > 0 && !isDestructiveQuickTarget(name)
}

/**
 * Parse and validate an Omni `desktop_quick_action` JSON payload against non-destructive
 * key, scroll, and open/click target safety rules.
 */
export function toSkydiveQuickActionReflex(rawArgs: string): SkydiveVoiceReflex | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(rawArgs) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const action = obj.action
  if (action === 'key') {
    const key = typeof obj.key === 'string' ? obj.key.trim() : ''
    const matched = ALLOWED_REFLEX_KEYS_LOWER.get(key.toLowerCase())
    return matched === undefined ? undefined : { kind: 'key', key: matched.key, label: matched.label }
  }
  if (action === 'scroll') {
    if (obj.direction === 'up') return { kind: 'scroll', deltaY: 4, label: '向上滚动' }
    if (obj.direction === 'down') return { kind: 'scroll', deltaY: -4, label: '向下滚动' }
    return undefined
  }
  if (action === 'open' || action === 'click') {
    if (typeof obj.name !== 'string') return undefined
    const name = obj.name.replace(NAMED_TARGET_HEAD_RE, '').replace(NAMED_TARGET_TRAIL_RE, '').trim()
    if (name.length === 0 || name.length > MAX_SKYDIVE_STRUCTURED_TARGET_NAME_CHARS) return undefined
    if (MULTI_CLAUSE_TASK_RE.test(name) || STRUCTURED_TARGET_REJECT_RE.test(name)) return undefined
    if (isDestructiveQuickTarget(name)) return undefined
    return { kind: action, name, label: name }
  }
  return undefined
}

/** Execute one validated reflex or quick action, distinguishing `done`, `denied`, and `escalated`. */
export async function executeSkydiveVoiceReflex(
  hostCtx: Context | undefined,
  sessionId: string,
  reflex: SkydiveVoiceReflex,
  traceId?: string,
  signal?: AbortSignal,
): Promise<SkydiveVoiceReflexOutcome> {
  if (signal?.aborted) return { kind: 'denied', spokenAck: '电脑控制已暂停，没有按键。' }
  const pulse = readPulse(hostCtx)
  try {
    if (reflex.kind === 'play_control') {
      const result = pulse?.handleSkydivePlayControl?.(sessionId, reflex.action)
      const ack = result?.spokenAck ?? (result?.handled ? undefined : '当前没有可控制的自动任务。')
      return ack === undefined ? { kind: 'done', verified: true } : { kind: 'done', verified: true, spokenAck: ack }
    }
    if (pulse?.dispatchSkydiveReflexKey === undefined) return { kind: 'escalated' }
    const payload = { ...reflex, ...(traceId ? { traceId } : {}) }
    const result = signal === undefined
      ? await pulse.dispatchSkydiveReflexKey(sessionId, payload)
      : await pulse.dispatchSkydiveReflexKey(sessionId, payload, signal)
    if (result.handled) {
      if (reflex.kind === 'open') {
        return { kind: 'done', verified: result.verified !== false, spokenAck: `已打开${reflex.label}` }
      }
      if (reflex.kind === 'click') {
        return { kind: 'done', verified: result.verified === true, spokenAck: `已点击${reflex.label}` }
      }
      return { kind: 'done', verified: result.verified === true }
    }
    if (result.reason !== undefined && DELEGABLE_REASONS.has(result.reason)) return { kind: 'escalated' }
    return {
      kind: 'denied',
      spokenAck: (result.reason && DENIAL_ACK[result.reason]) ?? '无法确认操作结果，不会重试。',
      ...(result.reason === 'unconfirmed_input' ? { mutatedOs: true } : {}),
    }
  } catch (error: unknown) {
    hostCtx?.logger.debug('[avenlo-voice] skydive-reflex failed (%s)', error instanceof Error ? error.name : typeof error)
    return { kind: 'denied', spokenAck: '无法确认操作结果，不会重试。', mutatedOs: true }
  }
}

export function beginSkydiveCallForVoice(hostCtx: Context | undefined, sessionId: string, startedAtMs?: number): void {
  const pulse = readPulse(hostCtx)
  if (pulse?.beginSkydiveCall !== undefined) pulse.beginSkydiveCall(sessionId, startedAtMs)
  else pulse?.prewarmSkydivePerception?.(sessionId)
}

export function prewarmSkydivePerceptionForVoice(hostCtx: Context | undefined, sessionId: string): void {
  readPulse(hostCtx)?.prewarmSkydivePerception?.(sessionId)
}

export function releaseSkydiveLeaseForVoice(hostCtx: Context | undefined, sessionId: string): void {
  readPulse(hostCtx)?.releaseSkydiveLease?.(sessionId)
}

export function isSkydiveTerseSpeechActive(hostCtx: Context | undefined, sessionId: string): boolean {
  return readPulse(hostCtx)?.isSkydiveTerseSpeechActive?.(sessionId) === true
}

/** Read the host observation service's monotonic hard-revoke epoch for `sessionId`, when available. */
export function readSkydiveControlEpoch(hostCtx: Context | undefined, sessionId: string): number | undefined {
  const epoch = readPulse(hostCtx)?.currentSkydiveControlEpoch?.(sessionId)
  return typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch >= 0 ? epoch : undefined
}

/** Return `true` when a hard-revoke has advanced the observation control epoch past `expectedEpoch`. */
export function isSkydiveControlEpochStale(
  hostCtx: Context | undefined,
  sessionId: string,
  expectedEpoch: number | undefined,
): boolean {
  const current = readSkydiveControlEpoch(hostCtx, sessionId)
  if (current === undefined) return false
  if (expectedEpoch === undefined) return current > 0
  return current !== expectedEpoch
}

export function isMilestoneOrQuestionSpeech(text: string): boolean {
  return MILESTONE_OR_QUESTION_RE.test(text)
}

/**
 * Decide whether a Skydive tool-turn reply carries information worth speaking aloud.
 * Silences empty replies, bare acknowledgements ("好了", "好的", "ok"), and routine low-information
 * action confirmations ("已打开记事本", "点击完成了", "操作完成", "已经切过去了") when they carry no
 * question, blocker/error/confirmation, milestone, or substantive answer content.
 */
export function shouldSpeakSkydiveToolReply(text: string): boolean {
  const cleaned = text.trim().replace(TRIM_PUNCT_RE, '').trim()
  if (cleaned.length === 0) return false
  if (HIGH_SIGNAL_SKYDIVE_REPLY_RE.test(text) || HIGH_SIGNAL_SKYDIVE_REPLY_RE.test(cleaned)) return true
  if (BARE_ACK_RE.test(cleaned)) return false
  if (ROUTINE_ACTION_CONFIRM_RE.test(cleaned)) return false
  return true
}
