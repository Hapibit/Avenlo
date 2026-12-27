'use strict'
const bridge = window.dshSkydive
const voice = document.getElementById('voice')
const stop = document.getElementById('stop')
const exit = document.getElementById('exit')
const cloud = document.getElementById('wave')
const pointer = document.getElementById('pointer')
const phase = document.getElementById('phase')
const statusLine = document.getElementById('status')
const stream = document.getElementById('stream')
const streamText = stream.firstElementChild
let state
let lastEscape = 0
let issue = ''
let lastRenderedLevel = -1

const text = (zh, en) => state.locale === 'en' ? en : zh
function label(button, value) {
  button.setAttribute('aria-label', value)
  button.title = value
}

function renderCaption() {
  const row = statusLine.parentElement
  const hide = row.classList.contains('urgent') || ['muted', 'error', 'idle'].includes(state.voicePhase)
  const value = hide ? '' : state.caption || ''
  if (streamText.textContent !== value) streamText.textContent = value
  stream.hidden = !value
  const nextHidden = !value && !statusLine.textContent
  if (row.hidden !== nextHidden) {
    row.hidden = nextHidden
    invalidateButtonRects()
  }
}

function renderLevel() {
  const live = state.voicePhase === 'listening' || state.voicePhase === 'speaking'
  const raw = live ? state.voiceLevel || 0 : 0
  const quantized = Math.round(raw * 100) / 100
  if (quantized === lastRenderedLevel) return
  lastRenderedLevel = quantized
  cloud.style.setProperty('--level', String(quantized))
}

function render() {
  const { voicePhase, takeover, running, controlling, questionPending, busy, sessionId } = state
  const muted = voicePhase === 'muted'
  const offline = voicePhase === 'idle' || voicePhase === 'error'
  const task = running || controlling || questionPending || voicePhase === 'working'
  const warning = {
    stopping: text('正在接管，等待停止确认…', 'Taking over, waiting for confirmation…'),
    unconfirmed: text('未确认停止，请按停止键并检查键鼠', 'Stop unconfirmed. Use Stop and check input.'),
    unavailable: text('键鼠接管不可用，请使用停止键', 'Input takeover unavailable. Use Stop.'),
    background: text('后台操作中，请使用停止键', 'Background action. Use Stop.'),
  }[takeover]
  document.body.classList.toggle('dark', state.dark)
  document.body.dataset.voicePhase = voicePhase
  document.body.classList.toggle('offline', offline)
  document.documentElement.lang = text('zh-CN', 'en')
  const title = {
    connecting: text('正在连接', 'Connecting'), listening: text('正在听', 'Listening'),
    speaking: text('正在说话', 'Speaking'), muted: text('已静音', 'Muted'),
    working: text('正在处理', 'Working'),
  }[voicePhase] || text('未连接', 'Offline')
  const activity = questionPending ? text('待确认', 'Review') : controlling ? text('操作中', 'Acting') : text('正在处理', 'Working')
  phase.textContent = text('语音控屏 · ', 'Voice control · ') + (!muted && !offline && task ? activity : title)
  phase.title = phase.textContent
  label(voice, offline ? text('重新连接语音通话', 'Reconnect voice call')
    : muted ? text('恢复麦克风', 'Unmute microphone') : text('静音麦克风', 'Mute microphone'))
  label(stop, text('停止当前任务并静音', 'Stop task and mute'))
  label(exit, text('挂断并退出控屏', 'Hang up and exit'))
  pointer.classList.toggle('away', state.pointerAway === true)
  if (offline) voice.removeAttribute('aria-pressed')
  else voice.setAttribute('aria-pressed', String(muted))
  voice.disabled = !sessionId || busy || voicePhase === 'connecting' || (Boolean(warning) && (muted || offline))
  stop.hidden = !sessionId || !(task || warning)
  stop.disabled = Boolean(busy)
  exit.disabled = false
  renderLevel()

  const status = warning || issue || state.feedback || (questionPending ? text('请在 Avenlo 确认', 'Please confirm in Avenlo') : '')
  statusLine.textContent = status
  statusLine.title = status
  const error = Boolean(warning || issue || state.feedbackKind === 'error')
  statusLine.parentElement.classList.toggle('error', error)
  statusLine.parentElement.classList.toggle('urgent', error || Boolean(busy || questionPending))
  renderCaption()
  invalidateButtonRects()
}

function isFastPathStateUpdate(previous, next) {
  return Boolean(previous)
    && previous.enabled === next.enabled
    && previous.sessionId === next.sessionId
    && previous.running === next.running
    && previous.voicePhase === next.voicePhase
    && previous.takeover === next.takeover
    && previous.controlling === next.controlling
    && previous.questionPending === next.questionPending
    && previous.busy === next.busy
    && previous.dark === next.dark
    && previous.locale === next.locale
    && previous.feedback === next.feedback
    && previous.feedbackKind === next.feedbackKind
    && previous.shortcut === next.shortcut
    && previous.liveVision === next.liveVision
    && previous.mediaState === next.mediaState
}

function update(next) {
  const previous = state
  state = next
  if (previous?.sessionId !== next.sessionId) {
    issue = ''
    lastEscape = 0
  }
  // Audio levels and streamed text never replace buttons or re-announce the call state.
  if (isFastPathStateUpdate(previous, next)) {
    if (next.voiceLevel !== previous.voiceLevel) renderLevel()
    if (next.caption !== previous.caption) renderCaption()
    if (next.pointerAway !== previous.pointerAway) pointer.classList.toggle('away', next.pointerAway === true)
    return
  }
  render()
}

async function act(type) {
  if (!state) return
  const { sessionId } = state
  if (issue) { issue = ''; render() }
  try {
    if (await bridge.input(type === 'voice' || type === 'stop' ? { type, sessionId } : { type })) return
  } catch (error) {
    // A renderer restart may disconnect the owner before the action can be acknowledged.
    console.debug('[skydive] input dispatch failed:', error instanceof Error ? error.message : String(error))
  }
  if (sessionId !== state.sessionId) return
  issue = text('操作未确认，请回到 Avenlo 检查', 'Not confirmed. Check Avenlo.')
  render()
}

const interactiveButtons = [stop, voice, exit]
let hoveringControls = false
let cachedButtonRects = null

function invalidateButtonRects() {
  cachedButtonRects = null
}

function getInteractiveButtonRects() {
  if (cachedButtonRects !== null) return cachedButtonRects
  const rects = []
  for (const btn of interactiveButtons) {
    if (!btn || btn.hidden || btn.disabled) continue
    const rect = btn.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) {
      rects.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom })
    }
  }
  cachedButtonRects = rects
  return rects
}

function setHoveringControls(next) {
  if (hoveringControls === next || typeof bridge.hover !== 'function') return
  hoveringControls = next
  void bridge.hover(next)
}

function isPointOverControls(x, y) {
  const rects = getInteractiveButtonRects()
  for (const rect of rects) {
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return true
  }
  return false
}

stop.onclick = () => { if (!stop.hidden && !stop.disabled) void act('stop') }
voice.onclick = () => { void act('voice') }
exit.onclick = () => { void act('exit') }
window.addEventListener('resize', invalidateButtonRects)
window.addEventListener('mousemove', event => { setHoveringControls(isPointOverControls(event.clientX, event.clientY)) })
document.documentElement.addEventListener('mouseleave', () => { setHoveringControls(false) })
window.addEventListener('blur', () => {
  lastEscape = 0
  setHoveringControls(false)
})
window.addEventListener('keydown', event => {
  if (!state || event.isComposing || event.repeat || event.keyCode === 229) return
  if (event.key === 'Escape') {
    const now = Date.now()
    if (lastEscape && now - lastEscape <= 900) {
      lastEscape = 0
      void act('emergency')
    } else lastEscape = now
  } else if (!state.shortcut && (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.code === 'Space') {
    event.preventDefault()
    void act('exit')
  }
})
const unsubscribe = bridge.subscribe(update)
function clearHiddenCaption() {
  if (!document.hidden) return
  setHoveringControls(false)
  if (!state?.caption) return
  state = { ...state, caption: '' }
  renderCaption()
}
document.addEventListener('visibilitychange', clearHiddenCaption)
window.addEventListener('pagehide', () => {
  setHoveringControls(false)
  window.removeEventListener('resize', invalidateButtonRects)
  document.removeEventListener('visibilitychange', clearHiddenCaption)
  unsubscribe()
}, { once: true })
void bridge.ready()
