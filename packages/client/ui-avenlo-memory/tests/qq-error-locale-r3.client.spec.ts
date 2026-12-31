import { describe, expect, it } from 'vitest'
import { translateQqErrorCode } from '../src/client/qq/locales/errors.ts'

describe('R3-W6: translateQqErrorCode fallback humanization and zero credential leakage', () => {
  it('hides raw English stacks, internal error codes, and sensitive tokens/cookies while keeping safe localized messages', () => {
    const rawInputs = [
      'OneBot retcode 1400',
      'ONEBOT_QUEUE_OVERFLOW',
      'SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed: memories.id',
      'RangeError: Invalid array length\n    at Object.run (/home/dev/packages/avenlo/qq/src/runtime.ts:42:9)',
      'Unexpected native bridge panic in worker thread',
      '同步失败：Authorization: Bearer sk-supersecretkey123456',
      '登录异常：Cookie: SESSDATA=secret_cookie_999; bili_jct=csrf_secret_888',
      '请求报错 api_key=sk-abcdef1234567890 token=my_secret_tok',
      '未知内部错误\n    at handleFrame (C:\\Users\\alice\\project\\runtime.ts:18:3)',
    ]

    for (const raw of rawInputs) {
      const zh = translateQqErrorCode(raw, 'zh')
      const en = translateQqErrorCode(raw, 'en')
      expect(/[\u3400-\u9fff]/u.test(zh)).toBe(true)
      expect(/[\u3400-\u9fff]/u.test(en)).toBe(false)
      for (const output of [zh, en]) {
        expect(output).not.toContain('sk-supersecretkey')
        expect(output).not.toContain('sk-abcdef1234567890')
        expect(output).not.toContain('secret_cookie_999')
        expect(output).not.toContain('csrf_secret_888')
        expect(output).not.toContain('my_secret_tok')
        expect(output).not.toContain('SQLITE_CONSTRAINT_UNIQUE')
        expect(output).not.toContain('ONEBOT_QUEUE_OVERFLOW')
        expect(output).not.toContain('OneBot retcode')
        expect(output).not.toContain('runtime.ts')
        expect(output).not.toContain('RangeError')
      }
    }

    // Existing safe user-facing Chinese messages still scrub internal identifiers cleanly
    const zhMirror = translateQqErrorCode('mirrorBase 仅允许 https:// 协议：http://127.0.0.1', 'zh')
    expect(zhMirror).not.toContain('mirrorBase')
    expect(zhMirror).toContain('下载镜像地址')
    expect(zhMirror).toContain('https://')
  })

  it('translates MISSING_SHA256_DIGEST and its Chinese diagnostic into English with local .zip hint', () => {
    const byCode = translateQqErrorCode('MISSING_SHA256_DIGEST', 'en')
    expect(byCode).toContain('SHA-256')
    expect(byCode).toContain('.zip')
    expect(byCode).not.toMatch(/[\u3400-\u9fff]/u)

    const byMessage = translateQqErrorCode(
      '当前远程安装包缺少安全校验摘要，已暂停安装以保障安全。请稍后重试、升级 Avenlo，或改用本地 .zip 安装包导入。',
      'en',
    )
    expect(byMessage).toBe(byCode)
  })
})
