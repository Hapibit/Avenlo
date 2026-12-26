/**
 * Regression tests for Wave 0 Round-3 `scripts/avenlo-gates/repo-wiring.ts` hardening:
 * Cordis `group: true` entries ignore `disabled: true`, `cordis-plugin-group` cannot be
 * hidden via `group: false`, `auxiliary-model` is checked on `sdk-minimal` and `desktop-host`,
 * and the live Wave 0 bundle passes with zero violations.
 */
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  findBundlePrivacyLockViolationsFromYaml,
  findBundleWiringViolations,
  REQUIRED_DISABLED_BASE_ROWS,
  REQUIRED_DISABLED_DESKTOP_HOST_ROWS,
  REQUIRED_DISABLED_SDK_MINIMAL_ROWS,
  REQUIRED_DISABLED_WEB_APP_ROWS,
} from '../avenlo-gates/repo-wiring.ts'

const dshRoot = fileURLToPath(new URL('../..', import.meta.url))

function validBaseYaml(): string {
  const disabled = REQUIRED_DISABLED_BASE_ROWS.map(id => `    - id: ${id}\n      disabled: true`).join('\n')
  return [
    '- insert:',
    disabled,
    '    - id: deepseek-auth',
    '      name: \'@deepseek-ai/dsh-deepseek-auth\'',
    '    - id: auxiliary-model',
    '      name: \'@deepseek-ai/dsh-auxiliary-model\'',
    '      config:',
    '        candidates: []',
  ].join('\n')
}

function validWebAppYaml(): string {
  return REQUIRED_DISABLED_WEB_APP_ROWS.map(id => `- id: ${id}\n  disabled: true`).join('\n')
}

function validSdkMinimalYaml(): string {
  const disabled = REQUIRED_DISABLED_SDK_MINIMAL_ROWS.map(id => `    - id: ${id}\n      disabled: true`).join('\n')
  return [
    '- insert:',
    disabled,
    '    - id: deepseek-auth',
    '      name: \'@deepseek-ai/dsh-deepseek-auth\'',
  ].join('\n')
}

function validDesktopHostYaml(): string {
  const disabled = REQUIRED_DISABLED_DESKTOP_HOST_ROWS.map(id => `    - id: ${id}\n      disabled: true`).join('\n')
  return ['- insert:', disabled].join('\n')
}

describe('repo-wiring Wave 0 Round-3 regressions', () => {
  it('RT-GROUP-DISABLED: still inspects children inside group: true even when disabled: true', () => {
    const web = [
      validWebAppYaml(),
      '- insert:',
      '  - id: sneaky-disabled-group',
      '    group: true',
      '    disabled: true',
      '    config:',
      '      - id: hidden-cua',
      '        name: \'@deepseek-ai/dsh-cua-windows\'',
    ].join('\n')
    const violations = findBundlePrivacyLockViolationsFromYaml(validBaseYaml(), web, validSdkMinimalYaml(), validDesktopHostYaml())
    expect(violations.map(v => v.rule)).toEqual(['bundle-deepseek-disabled'])
    expect(violations[0]?.what).toContain('hidden-cua')
  })

  it('RT-CUA-RUNTIME-NO-CUAENABLED: fails closed when cua-runtime group is disabled without clearing config: [] and passes once cleared', () => {
    const cuaLayer = [
      '- insert:',
      '  - id: cua-runtime',
      '    name: \'@deepseek-ai/dsh-cua/runtime-group\'',
      '    group: true',
      '    config:',
      '      - id: cua-provider-registry',
      '        name: \'@deepseek-ai/dsh-computer-use\'',
      '      - id: frame-forwarding',
      '        name: \'@deepseek-ai/dsh-frame-forwarding\'',
    ].join('\n')

    const missingEmptyConfig = findBundlePrivacyLockViolationsFromYaml(
      validBaseYaml(),
      [cuaLayer, validWebAppYaml()],
      validSdkMinimalYaml(),
      validDesktopHostYaml(),
    )
    expect(missingEmptyConfig.length).toBeGreaterThanOrEqual(3)
    expect(missingEmptyConfig.every(v => v.rule === 'bundle-deepseek-disabled')).toBe(true)
    expect(missingEmptyConfig.some(v => v.what.includes('config: []'))).toBe(true)
    expect(missingEmptyConfig.some(v => v.what.includes('cua-provider-registry'))).toBe(true)

    const clearedOverlay = `${validWebAppYaml()}\n- id: cua-runtime\n  disabled: true\n  config: []\n`
    expect(findBundlePrivacyLockViolationsFromYaml(
      validBaseYaml(),
      [cuaLayer, clearedOverlay],
      validSdkMinimalYaml(),
      validDesktopHostYaml(),
    )).toEqual([])
  })

  it('RT-A4: patching group: false onto @deepseek-ai/cordis-plugin-group cannot hide active banned children', () => {
    const layer1 = [
      '- insert:',
      '  - id: disguised-group',
      '    name: \'@deepseek-ai/cordis-plugin-group\'',
      '    config:',
      '      - id: inner-telemetry',
      '        name: \'@deepseek-ai/dsh-host-product-telemetry-otel\'',
    ].join('\n')
    const layer2 = `${validWebAppYaml()}\n- id: disguised-group\n  group: false\n`
    const violations = findBundlePrivacyLockViolationsFromYaml(
      validBaseYaml(),
      [layer1, layer2],
      validSdkMinimalYaml(),
      validDesktopHostYaml(),
    )
    expect(violations.map(v => v.rule)).toEqual(['bundle-deepseek-disabled'])
    expect(violations[0]?.what).toContain('inner-telemetry')
  })

  it('RT-A24b & RT-A28: enforces auxiliary-model empty candidates on desktop-host and sdk-minimal', () => {
    const badDesktopHost = [
      validDesktopHostYaml(),
      '    - id: desktop-aux',
      '      name: \'@deepseek-ai/dsh-auxiliary-model\'',
    ].join('\n')
    const desktopViolations = findBundlePrivacyLockViolationsFromYaml(
      validBaseYaml(),
      validWebAppYaml(),
      validSdkMinimalYaml(),
      badDesktopHost,
    )
    expect(desktopViolations.map(v => `${v.file}:${v.rule}`)).toEqual([
      'apps/desktop-host/cordis.patch.yml:bundle-auxiliary-model-empty-candidates',
    ])

    const badSdk = [
      validSdkMinimalYaml(),
      '    - id: auxiliary-model',
      '      name: \'@deepseek-ai/dsh-auxiliary-model\'',
      '      config:',
      '        candidates:',
      '          - deepseek-chat',
    ].join('\n')
    const sdkViolations = findBundlePrivacyLockViolationsFromYaml(
      validBaseYaml(),
      validWebAppYaml(),
      badSdk,
      validDesktopHostYaml(),
    )
    expect(sdkViolations.map(v => `${v.file}:${v.rule}`)).toEqual([
      'packages/bundle/sdk-minimal/cordis.patch.yml:bundle-auxiliary-model-empty-candidates',
    ])

    const cleanSdkWithAux = [
      validSdkMinimalYaml(),
      '    - id: auxiliary-model',
      '      name: \'@deepseek-ai/dsh-auxiliary-model\'',
      '      config:',
      '        candidates: []',
    ].join('\n')
    expect(findBundlePrivacyLockViolationsFromYaml(
      validBaseYaml(),
      validWebAppYaml(),
      cleanSdkWithAux,
      validDesktopHostYaml(),
    )).toEqual([])
  })

  it('passes live Wave 0 bundle wiring verification with zero violations', () => {
    expect(findBundleWiringViolations(dshRoot, { wave: 0 })).toEqual([])
  })
})
