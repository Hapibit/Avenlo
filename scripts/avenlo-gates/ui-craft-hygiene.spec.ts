/**
 * Regression tests for the L2 UI craft, token integrity, opacity, and consumer copy gate.
 * Verifies deliberate violations are deterministically rejected before review.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  collectDefinedUiTokens,
  findConsumerCopyViolationsInSource,
  findCssCraftViolationsInText,
  findMenuSurfaceOpacityViolations,
  findUiCraftHygieneViolations,
} from './ui-craft-hygiene.ts'

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))

describe('ui-craft-hygiene L2 CI gate', () => {
  it('rejects undefined --dsw-* and --avenlo-* tokens while allowing defined ones', () => {
    const defined = collectDefinedUiTokens([
      ':root { --dsw-alias-bg-layer-1: #fff; --dsw-alias-bg-layer-2: #f0f2f5; --avenlo-card-shadow: none; }',
    ])
    const badCss = `
      .card { background: var(--dsw-alias-bg-layer-0); color: var(--avenlo-ink-3); }
      .ok { background: var(--dsw-alias-bg-layer-1); box-shadow: var(--avenlo-card-shadow); }
    `
    const hits = findCssCraftViolationsInText('packages/client/ui-avenlo-knowledge/src/client/Test.module.css', badCss, defined)
    expect(hits.map(v => v.rule)).toEqual(['ui-undefined-css-token', 'ui-undefined-css-token'])
    expect(hits[0]?.what).toContain('--dsw-alias-bg-layer-0')
    expect(hits[1]?.what).toContain('--avenlo-ink-3')
  })

  it('rejects hardcoded backdrop-filter blur() on backdrop selectors', () => {
    const defined = new Set(['--dsw-mask-blur'])
    const badCss = '.popoverBackdrop { backdrop-filter: blur(4px); }'
    const goodCss = '.popoverBackdrop { backdrop-filter: var(--dsw-mask-blur); }'
    expect(findCssCraftViolationsInText('test.css', badCss, defined).map(v => v.rule)).toEqual(['ui-hardcoded-backdrop-blur'])
    expect(findCssCraftViolationsInText('test.css', goodCss, defined)).toEqual([])
  })

  it('rejects translucent --dsw-menu-surface-fill below 0.90 alpha', () => {
    const bad = 'body[data-ds-dark-theme] { --dsw-menu-surface-fill: rgba(67, 69, 74, 0.45); }'
    const good = 'body[data-ds-dark-theme] { --dsw-menu-surface-fill: rgba(48, 49, 54, 0.94); }'
    expect(findMenuSurfaceOpacityViolations('design-platform.css', bad).map(v => v.rule)).toEqual(['ui-translucent-menu-surface'])
    expect(findMenuSurfaceOpacityViolations('design-platform.css', good)).toEqual([])
  })

  it('rejects leaked FSRS/RAGFlow/anti-crawl/vendor-lockin consumer copy', () => {
    const src = `
      export const zh = {
        a: '一键加入明日 FSRS 复测队列',
        b: '配置外部 RAGFlow 服务器',
        c: '抖音触发反爬验证或风控拦截',
        d: '在对话输入栏选择「阿里云百炼 → Qwen Plus」',
        e: '懂我 / 仅本项目 / 无痕',
        ok: '已加入明日复习，支持任意对话模型。',
      }
    `
    const rules = findConsumerCopyViolationsInSource('packages/client/ui-agent-preset/src/client/locales.ts', src).map(v => v.rule)
    expect(rules).toEqual([
      'ui-consumer-copy/fsrs-jargon',
      'ui-consumer-copy/ragflow-jargon',
      'ui-consumer-copy/douyin-anticrawl',
      'ui-consumer-copy/bailian-qwen-lockin',
      'ui-consumer-copy/retired-memory-lens',
    ])
  })

  it('passes cleanly on the current repository working tree', () => {
    expect(findUiCraftHygieneViolations(repoRoot)).toEqual([])
  })
})
