import { expect, it } from 'vitest'
import { enclosingMacApp, missingAudioEntitlement } from '../src/microphone-host.js'

it('inspects the enclosing App only, not an arbitrary global installation', () => {
  expect(enclosingMacApp('/Users/user/Applications/DeepSeek Harness.app/Contents/Resources/runtime/node')).toBe('/Users/user/Applications/DeepSeek Harness.app')
  expect(enclosingMacApp('/usr/local/bin/node')).toBeUndefined()
})

it('distinguishes a missing signing entitlement from user denial or unknown signatures', () => {
  expect(missingAudioEntitlement('flags=0x10000(runtime)', '[Dict]')).toBe(true)
  expect(missingAudioEntitlement('flags=0x10000(runtime)', '<key>com.apple.security.device.audio-input</key><true/>')).toBe(false)
  expect(missingAudioEntitlement('flags=0x10000(runtime)', '[Key] com.apple.security.device.audio-input\n[Value]\n[Bool] true')).toBe(false)
  expect(missingAudioEntitlement('flags=0x10000(runtime)', '<key>com.apple.security.device.audio-input</key><false/>')).toBe(true)
  expect(missingAudioEntitlement('flags=0x10000(runtime)', '<key>com.apple.security.device.audio-input</key><false/><key>other</key><true/>')).toBe(true)
  expect(missingAudioEntitlement('', '')).toBe(false)
})
