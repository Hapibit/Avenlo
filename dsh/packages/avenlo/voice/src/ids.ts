export const PLUGIN_ID = 'avenlo-voice'
export const PLUGIN_NAME = 'avenlo-voice'
export const LIVE_SAY_COMMAND = 'avenlo-voice'
export const LIVE_HEAR_COMMAND = 'avenlo-voice-hear'
export const BOOT_MARKER = '[avenlo-voice] loaded'

export const LIVE_HTTP_PREFIX = '/plugins/avenlo-voice'
export const LIVE_STATUS_PATH = `${LIVE_HTTP_PREFIX}/status`
export const LIVE_CALLS_PATH = `${LIVE_HTTP_PREFIX}/calls`
export const LIVE_EVENTS_PATH = `${LIVE_HTTP_PREFIX}/events`
export const LIVE_AUDIO_PATH = `${LIVE_HTTP_PREFIX}/audio`
export const LIVE_ASR_STREAM_PATH = `${LIVE_HTTP_PREFIX}/asr-stream`
export const LIVE_STOP_PATH = `${LIVE_HTTP_PREFIX}/stop`
export const LIVE_CANCEL_PATH = `${LIVE_HTTP_PREFIX}/cancel`
export const LIVE_MICROPHONE_SETTINGS_PATH = `${LIVE_HTTP_PREFIX}/microphone-settings`
export const LIVE_SETTINGS_PATH = `${LIVE_HTTP_PREFIX}/settings`
export const LIVE_VOICES_PATH = `${LIVE_HTTP_PREFIX}/voices`
export const LIVE_VOICES_PREVIEW_PATH = `${LIVE_HTTP_PREFIX}/voices/preview`
export const LIVE_CACHE_CLEAR_PATH = `${LIVE_HTTP_PREFIX}/cache/clear`
export const LIVE_LOCAL_DISCOVERY_PATH = `${LIVE_HTTP_PREFIX}/local-discovery`

// Browser routes resolve beneath the served document's mount. Host registration keeps the absolute path keys.
export const LIVE_STATUS_ROUTE = LIVE_STATUS_PATH.slice(1)
export const LIVE_CALLS_ROUTE = LIVE_CALLS_PATH.slice(1)
export const LIVE_EVENTS_ROUTE = LIVE_EVENTS_PATH.slice(1)
export const LIVE_AUDIO_ROUTE = LIVE_AUDIO_PATH.slice(1)
export const LIVE_ASR_STREAM_ROUTE = LIVE_ASR_STREAM_PATH.slice(1)
export const LIVE_STOP_ROUTE = LIVE_STOP_PATH.slice(1)
export const LIVE_CANCEL_ROUTE = LIVE_CANCEL_PATH.slice(1)
export const LIVE_MICROPHONE_SETTINGS_ROUTE = LIVE_MICROPHONE_SETTINGS_PATH.slice(1)
export const LIVE_SETTINGS_ROUTE = LIVE_SETTINGS_PATH.slice(1)
export const LIVE_VOICES_ROUTE = LIVE_VOICES_PATH.slice(1)
export const LIVE_VOICES_PREVIEW_ROUTE = LIVE_VOICES_PREVIEW_PATH.slice(1)
export const LIVE_CACHE_CLEAR_ROUTE = LIVE_CACHE_CLEAR_PATH.slice(1)
export const LIVE_LOCAL_DISCOVERY_ROUTE = LIVE_LOCAL_DISCOVERY_PATH.slice(1)

export const LIVE_ACTION_HEADER = 'x-avenlo-voice-action'
export const LEGACY_ACTION_HEADER = 'x-dsh-livevoice-action'
