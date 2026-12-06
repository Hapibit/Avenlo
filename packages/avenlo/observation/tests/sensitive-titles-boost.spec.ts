import { describe, expect, it } from 'vitest'
import { classifyForegroundSample } from '../src/ambient-sense.ts'
import type { RawForegroundSenseSample } from '../src/types.ts'

describe('ambient-sense extended sensitive title desensitization', () => {
  const base: RawForegroundSenseSample = {
    pid: 2026,
    processName: 'chrome.exe',
    title: 'GitHub - Avenlo',
    displayAffinity: 0,
    notificationState: 5,
    idleMs: 120,
  }

  it.each([
    'Proton Pass - Vault',
    'KeePassXC Database',
    'Enpass Manager',
    '门诊病历记录 - 协和医院',
    '2026年度体检报告.pdf',
    '国家医保服务平台',
    '2026年11月工资单明细',
    '个人薪资单查询',
  ])('blinds sensitive medical/payroll/vault window title: %s', (title) => {
    expect(classifyForegroundSample({ ...base, title })).toMatchObject({
      category: 'blind',
      paused: true,
      pauseReason: 'privacy-title',
    })
  })

  it('does not false-positive on normal engineering coding or documentation windows', () => {
    expect(classifyForegroundSample({
      ...base,
      processName: 'code.exe',
      title: 'ambient-sense.ts - dsh - Visual Studio Code',
    })).toMatchObject({
      category: 'coding',
      paused: false,
    })
    expect(classifyForegroundSample({
      ...base,
      processName: 'chrome.exe',
      title: 'MDN Web Docs - Array.prototype.map',
    })).toMatchObject({
      category: 'docs',
      paused: false,
    })
  })
})
