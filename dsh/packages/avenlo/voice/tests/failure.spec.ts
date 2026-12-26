import { describe, expect, it } from 'vitest'
import { liveFailureBody, liveFailureFromUnknown, LiveVoiceError } from '../src/failure.ts'

describe('liveFailureFromUnknown', () => {
  it('maps missing API key failures to 401', () => {
    const failure = liveFailureFromUnknown(new Error('DASHSCOPE_API_KEY is required for Aliyun realtime voice'))
    expect(failure).toEqual({
      kind: 'auth',
      status: 401,
      message: 'DASHSCOPE_API_KEY is required for Aliyun realtime voice',
    })
  })

  it('preserves structured LiveVoiceError kinds and upstream statuses', () => {
    const quota = liveFailureFromUnknown(new LiveVoiceError('quota', 429, 'rate limit exceeded', 429))
    expect(quota.kind).toBe('quota')
    expect(quota.status).toBe(429)
    expect(quota.upstreamStatus).toBe(429)
    expect(liveFailureBody(quota)).toEqual({
      error: 'rate limit exceeded',
      kind: 'quota',
      upstreamStatus: 429,
    })

    const forbidden = liveFailureFromUnknown(new LiveVoiceError('forbidden', 403, 'forbidden', 403))
    expect(forbidden.kind).toBe('forbidden')
    expect(forbidden.status).toBe(403)
  })

  it('classifies quota messages to 429', () => {
    const failure = liveFailureFromUnknown(new Error('Too many requests: exceeded quota limit'))
    expect(failure.kind).toBe('quota')
    expect(failure.status).toBe(429)
  })

  it('classifies a missing DSH session separately from quota', () => {
    const failure = liveFailureFromUnknown(new Error('Session abc is not active.'))
    expect(failure).toEqual({
      kind: 'session',
      status: 409,
      message: 'Session abc is not active.',
    })
  })

  it('classifies fetch/network failures separately from quota', () => {
    const error = new Error('fetch failed')
    error.cause = new Error('connect ECONNREFUSED 127.0.0.1:1')
    const failure = liveFailureFromUnknown(error)
    expect(failure.kind).toBe('network')
    expect(failure.status).toBe(502)
    expect(failure.message).not.toContain('127.0.0.1')
  })

  it('redacts unknown and filesystem/lockPath errors instead of leaking raw host paths', () => {
    const lockErr = new Error('Timed out waiting for voice settings lock at C:\\Users\\alice\\.dsh\\avenlo-voice\\config.json.lock')
    const failure = liveFailureFromUnknown(lockErr)
    expect(failure.kind).toBe('unknown')
    expect(failure.status).toBe(502)
    expect(failure.message).not.toContain('C:\\Users')
    expect(failure.message).not.toContain('config.json.lock')
    expect(liveFailureBody(failure).error).not.toContain('alice')

    const posixErr = new Error('ENOENT: no such file or directory, open \'/home/alice/.dsh/secret.json\'')
    const posixFailure = liveFailureFromUnknown(posixErr)
    expect(posixFailure.kind).toBe('unknown')
    expect(posixFailure.message).not.toContain('/home/alice')
  })
})
