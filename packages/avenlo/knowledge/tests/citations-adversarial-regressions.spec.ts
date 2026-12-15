import { describe, expect, it } from 'vitest'
import { verifyCitationSpans } from '../src/raglite/citations.ts'

describe('verifyCitationSpans adversarial grounding regressions', () => {
  it('still accepts valid CN/EN currency and scale equivalents', () => {
    expect(verifyCitationSpans('年度报销上限为 1.5万元。', ['年度报销上限为 15,000 元。']).verified).toBe(true)
    expect(verifyCitationSpans('每晚住宿报销上限为 ¥620。', ['每晚住宿报销上限为 620 元。']).verified).toBe(true)
  })

  it('rejects currency mismatches such as $620 against 620 元', () => {
    const result = verifyCitationSpans('每晚住宿报销上限为 $620。', ['每晚住宿报销上限为 620 元。'])
    expect(result.verified).toBe(false)
    expect(result.unsupportedTokens).toContain('$620')
  })

  it('rejects monetary values matched against non-monetary count units', () => {
    const millionToCount = verifyCitationSpans(
      '年度报销预算为 1.5万元。',
      ['年度报销预算共统计 15,000 篇文档。'],
    )
    expect(millionToCount.verified).toBe(false)
    expect(millionToCount.unsupportedTokens).toContain('1.5万元')

    const yuanToCharCount = verifyCitationSpans(
      '年度报销额度为 15,000 元。',
      ['年度报销额度说明共 1.5万字。'],
    )
    expect(yuanToCharCount.verified).toBe(false)
    expect(yuanToCharCount.unsupportedTokens).toContain('15,000 元')
  })

  it('rejects swapped entity numbers in pure-Chinese multi-clause sentences', () => {
    const result = verifyCitationSpans(
      '出差住宿标准为 100 元。',
      ['出差住宿标准为 620 元，餐补标准为 100 元。'],
    )
    expect(result.verified).toBe(false)
    expect(result.unsupportedTokens).toContain('100 元')
  })

  it('rejects swapped values across clause-anchored comma clauses and sentences while passing grounded claims', () => {
    const cnEvidence = ['第 3 条为 200 元，第 4 条为 100 元。']
    const cnSwapped = verifyCitationSpans('第 3 条为 100 元。', cnEvidence)
    expect(cnSwapped.verified).toBe(false)
    expect(cnSwapped.unsupportedTokens).toContain('100 元')

    const cnCommaIntroSwapped = verifyCitationSpans('第 3 条，为 100 元。', cnEvidence)
    expect(cnCommaIntroSwapped.verified).toBe(false)
    expect(cnCommaIntroSwapped.unsupportedTokens).toContain('100 元')

    const cnSentenceSwapped = verifyCitationSpans('第 3 条为 100 元。', ['第 3 条为 200 元。第 4 条为 100 元。'])
    expect(cnSentenceSwapped.verified).toBe(false)
    expect(cnSentenceSwapped.unsupportedTokens).toContain('100 元')

    expect(verifyCitationSpans('第 3 条为 200 元。', cnEvidence).verified).toBe(true)
    expect(verifyCitationSpans('第3条为 200 元。', cnEvidence).verified).toBe(true)
    expect(verifyCitationSpans('第 4 条为 100 元。', cnEvidence).verified).toBe(true)

    const enEvidence = ['Section 3 is $200, Section 4 is $100.']
    const enSwapped = verifyCitationSpans('Section 3 is $100.', enEvidence)
    expect(enSwapped.verified).toBe(false)
    expect(enSwapped.unsupportedTokens).toContain('$100')
    expect(verifyCitationSpans('Section 3 is $200.', enEvidence).verified).toBe(true)
  })

  it('rejects swapped values across year/date-anchored comma clauses while preserving cross-format date matching', () => {
    const yearEvidence = ['2025年营收 200 万元，2026年营收 100 万元。']
    const yearSwapped = verifyCitationSpans('2025年营收 100 万元。', yearEvidence)
    expect(yearSwapped.verified).toBe(false)
    expect(yearSwapped.unsupportedTokens).toContain('100 万元')

    const yearCommaIntroSwapped = verifyCitationSpans('2025年，营收 100 万元。', yearEvidence)
    expect(yearCommaIntroSwapped.verified).toBe(false)
    expect(yearCommaIntroSwapped.unsupportedTokens).toContain('100 万元')

    expect(verifyCitationSpans('2025年营收 200 万元。', yearEvidence).verified).toBe(true)
    expect(verifyCitationSpans('2026年营收 100 万元。', yearEvidence).verified).toBe(true)

    const isoDateEvidence = ['2025-04-15 营收 200 万元，2026-04-15 营收 100 万元。']
    const crossFormatSwapped = verifyCitationSpans('2025年4月15日营收 100 万元。', isoDateEvidence)
    expect(crossFormatSwapped.verified).toBe(false)
    expect(crossFormatSwapped.unsupportedTokens).toContain('100 万元')

    const partialYearSwapped = verifyCitationSpans('2025年营收 100 万元。', isoDateEvidence)
    expect(partialYearSwapped.verified).toBe(false)
    expect(partialYearSwapped.unsupportedTokens).toContain('100 万元')

    expect(verifyCitationSpans('2025年4月15日营收 200 万元。', isoDateEvidence).verified).toBe(true)
    expect(verifyCitationSpans('2025年营收 200 万元。', isoDateEvidence).verified).toBe(true)
  })

  it('rejects swapped values across version and code-ID comma clauses without breaking valid multi-anchor sentences', () => {
    const versionEvidence = ['v1.0 延迟 50ms，v2.0 延迟 10ms。']
    const versionSwapped = verifyCitationSpans('v1.0 延迟 10ms。', versionEvidence)
    expect(versionSwapped.verified).toBe(false)
    expect(versionSwapped.unsupportedTokens).toContain('10ms')
    expect(verifyCitationSpans('v1.0 延迟 50ms。', versionEvidence).verified).toBe(true)
    expect(verifyCitationSpans('v2.0 延迟 10ms。', versionEvidence).verified).toBe(true)

    const semverEvidence = ['v1.0.0 延迟 50ms，v2.0.0 延迟 10ms。']
    const semverSwapped = verifyCitationSpans('1.0.0 延迟 10ms。', semverEvidence)
    expect(semverSwapped.verified).toBe(false)
    expect(semverSwapped.unsupportedTokens).toContain('10ms')
    expect(verifyCitationSpans('1.0.0 延迟 50ms。', semverEvidence).verified).toBe(true)

    const codeEvidence = ['RFC-9110 超时 50ms，RFC-9111 超时 10ms。']
    const codeSwapped = verifyCitationSpans('RFC-9110 超时 10ms。', codeEvidence)
    expect(codeSwapped.verified).toBe(false)
    expect(codeSwapped.unsupportedTokens).toContain('10ms')
    expect(verifyCitationSpans('RFC-9110 超时 50ms。', codeEvidence).verified).toBe(true)

    const tableEvidence = ['| 版本 | 延迟 |\n| --- | --- |\n| v1.0 | 50ms |\n| v2.0 | 10ms |']
    const tableSwapped = verifyCitationSpans('v1.0 延迟 10ms。', tableEvidence)
    expect(tableSwapped.verified).toBe(false)
    expect(tableSwapped.unsupportedTokens).toContain('10ms')
    expect(verifyCitationSpans('v1.0 延迟 50ms。', tableEvidence).verified).toBe(true)

    expect(verifyCitationSpans('v1.0 has 10ms latency.', ['v1.0 and v2.0 have 10ms latency.']).verified).toBe(true)
    expect(
      verifyCitationSpans(
        '2026年4月15日起执行第 4.2 条。',
        ['自 2026-04-15 起按版本 v2.3.1 执行，详见第 4.2 条。'],
      ).verified,
    ).toBe(true)
  })

  it('parses Chinese compound monetary scales accurately and rejects scale mismatches', () => {
    expect(verifyCitationSpans('预算为 1 百万元。', ['预算为 1,000,000 元。']).verified).toBe(true)
    expect(verifyCitationSpans('预算为 1,000,000 元。', ['预算为 1 百万元。']).verified).toBe(true)
    expect(verifyCitationSpans('预算为 100 万元。', ['预算为 1 百万元。']).verified).toBe(true)
    expect(verifyCitationSpans('预算为 ¥1 百万。', ['预算为 1,000,000 元。']).verified).toBe(true)
    expect(verifyCitationSpans('年度营收为 1.5 千万元。', ['年度营收为 15,000,000 元。']).verified).toBe(true)
    expect(verifyCitationSpans('年度营收为 15,000,000 元。', ['年度营收为 1.5 千万元。']).verified).toBe(true)
    expect(verifyCitationSpans('年度营收为 1.5 千万美元。', ['年度营收为 $15,000,000。']).verified).toBe(true)
    expect(verifyCitationSpans('专项资金为 2 十万元。', ['专项资金为 200,000 元。']).verified).toBe(true)
    expect(verifyCitationSpans('长期基金为 1 十亿元。', ['长期基金为 1,000,000,000 元。']).verified).toBe(true)
    expect(verifyCitationSpans('资金规模为 2 百亿元。', ['资金规模为 20,000,000,000 元。']).verified).toBe(true)
    expect(verifyCitationSpans('基金规模为 1.15 千亿元。', ['基金规模为 115,000,000,000 元。']).verified).toBe(true)
    expect(verifyCitationSpans('总规模为 1 万亿元。', ['总规模为 1,000,000,000,000 元。']).verified).toBe(true)

    const millionVsHundred = verifyCitationSpans('预算为 100 元。', ['预算为 1 百万元。'])
    expect(millionVsHundred.verified).toBe(false)
    expect(millionVsHundred.unsupportedTokens).toContain('100 元')

    const prefixMillionVsHundred = verifyCitationSpans('预算为 100 元。', ['预算为 ¥1 百万。'])
    expect(prefixMillionVsHundred.verified).toBe(false)
    expect(prefixMillionVsHundred.unsupportedTokens).toContain('100 元')

    const claimMillionVsHundred = verifyCitationSpans('预算为 1 百万元。', ['预算为 100 元。'])
    expect(claimMillionVsHundred.verified).toBe(false)
    expect(claimMillionVsHundred.unsupportedTokens).toContain('1 百万元')

    const tenMillionVsThousand = verifyCitationSpans('年度营收为 1,500 元。', ['年度营收为 1.5 千万元。'])
    expect(tenMillionVsThousand.verified).toBe(false)
    expect(tenMillionVsThousand.unsupportedTokens).toContain('1,500 元')

    const hundredKVsTwoHundred = verifyCitationSpans('专项资金为 200 元。', ['专项资金为 2 十万元。'])
    expect(hundredKVsTwoHundred.verified).toBe(false)
    expect(hundredKVsTwoHundred.unsupportedTokens).toContain('200 元')

    const billionVsTen = verifyCitationSpans('长期基金为 10 元。', ['长期基金为 1 十亿元。'])
    expect(billionVsTen.verified).toBe(false)
    expect(billionVsTen.unsupportedTokens).toContain('10 元')
  })

  it('rejects anchor-followed-by-comma evidence swaps, Chinese enumeration swaps, and spaced prefix currency mismatches', () => {
    const yearCommaSwap = verifyCitationSpans(
      '2025年，公司营收 100 万元。',
      ['2025年，公司营收 200 万元，2026年，公司营收 100 万元。'],
    )
    expect(yearCommaSwap.verified).toBe(false)

    const clauseCommaSwap = verifyCitationSpans(
      '第 3 条，标准为 100 元。',
      ['第 3 条，标准为 200 元，第 4 条，标准为 100 元。'],
    )
    expect(clauseCommaSwap.verified).toBe(false)

    const versionCommaSwap = verifyCitationSpans(
      'v1.0，延迟 10ms。',
      ['v1.0，延迟 50ms，v2.0，延迟 10ms。'],
    )
    expect(versionCommaSwap.verified).toBe(false)

    const rfcCommaSwap = verifyCitationSpans(
      'RFC-9110，超时 10ms。',
      ['RFC-9110，超时 50ms，RFC-9111，超时 10ms。'],
    )
    expect(rfcCommaSwap.verified).toBe(false)

    const spacedCurrencyMismatch = verifyCitationSpans(
      '预算上限为 620 元。',
      ['Budget ceiling is $ 620.'],
    )
    expect(spacedCurrencyMismatch.verified).toBe(false)
    expect(spacedCurrencyMismatch.unsupportedTokens).toContain('620 元')

    // Legitimate matching anchor-followed-by-comma evidence & Chinese enumeration lists remain verified
    const legitCommaAnchor = verifyCitationSpans(
      '2025年，公司营收 200 万元。',
      ['2025年，公司营收 200 万元，2026年，公司营收 100 万元。'],
    )
    expect(legitCommaAnchor.verified).toBe(true)

    const parallelIdeographic = verifyCitationSpans(
      'A 模块支持 v2.0。',
      ['A 模块支持 v1.0、v2.0，B 模块支持 v3.0。'],
    )
    expect(parallelIdeographic.verified).toBe(true)

    const wrongModuleVersion = verifyCitationSpans(
      'B 模块支持 v2.0。',
      ['A 模块支持 v1.0、v2.0，B 模块支持 v3.0。'],
    )
    expect(wrongModuleVersion.verified).toBe(false)

    const enumMemoryList = verifyCitationSpans(
      '内存规格包含 8GB、16GB。',
      ['内存规格包含 8GB、16GB。'],
    )
    expect(enumMemoryList.verified).toBe(true)

    const enumThreeDates = verifyCitationSpans(
      '计划涵盖 2025年、2026年、2027年。',
      ['计划涵盖 2025年、2026年、2027年。'],
    )
    expect(enumThreeDates.verified).toBe(true)
  })

  it('distinguishes prefixed currency symbols such as HK$, US$, NT$, CN¥, and JP¥ accurately', () => {
    expect(verifyCitationSpans('每晚住宿报销上限为 HK$ 620。', ['每晚住宿报销上限为 620 港元。']).verified).toBe(true)
    expect(verifyCitationSpans('每晚住宿报销上限为 HK$ 620。', ['每晚住宿报销上限为 620 港币。']).verified).toBe(true)
    expect(verifyCitationSpans('每晚住宿报销上限为 HK$ 620。', ['每晚住宿报销上限为 HKD 620。']).verified).toBe(true)
    expect(verifyCitationSpans('每晚住宿报销上限为 US$ 620。', ['每晚住宿报销上限为 $620。']).verified).toBe(true)
    expect(verifyCitationSpans('每晚住宿报销上限为 US$ 620。', ['每晚住宿报销上限为 620 美元。']).verified).toBe(true)
    expect(verifyCitationSpans('每晚住宿报销上限为 CN¥ 620。', ['每晚住宿报销上限为 620 元。']).verified).toBe(true)
    expect(verifyCitationSpans('每晚住宿报销上限为 JP¥ 620。', ['每晚住宿报销上限为 620 日元。']).verified).toBe(true)
    expect(verifyCitationSpans('每晚住宿报销上限为 NT$ 620。', ['每晚住宿报销上限为 620 新台币。']).verified).toBe(true)

    const hkdAgainstUsd = verifyCitationSpans('每晚住宿报销上限为 HK$ 620。', ['每晚住宿报销上限为 $620。'])
    expect(hkdAgainstUsd.verified).toBe(false)
    expect(hkdAgainstUsd.unsupportedTokens).toContain('HK$ 620')

    const usdAgainstHkd = verifyCitationSpans('每晚住宿报销上限为 $620。', ['每晚住宿报销上限为 HK$ 620。'])
    expect(usdAgainstHkd.verified).toBe(false)
    expect(usdAgainstHkd.unsupportedTokens).toContain('$620')

    const twdAgainstUsd = verifyCitationSpans('每晚住宿报销上限为 NT$ 620。', ['每晚住宿报销上限为 $620。'])
    expect(twdAgainstUsd.verified).toBe(false)
    expect(twdAgainstUsd.unsupportedTokens).toContain('NT$ 620')

    const jpyAgainstCny = verifyCitationSpans('每晚住宿报销上限为 JP¥ 620。', ['每晚住宿报销上限为 620 元。'])
    expect(jpyAgainstCny.verified).toBe(false)
    expect(jpyAgainstCny.unsupportedTokens).toContain('JP¥ 620')
  })

  it('rejects CNY claims when evidence uses prefixed foreign currency followed by 元', () => {
    const hkdEvidence = ['每晚住宿报销上限为 HK$ 620 元。']
    const hkdWrongCny = verifyCitationSpans('每晚住宿报销上限为 620 元。', hkdEvidence)
    expect(hkdWrongCny.verified).toBe(false)
    expect(hkdWrongCny.unsupportedTokens).toContain('620 元')
    expect(verifyCitationSpans('每晚住宿报销上限为 HK$ 620。', hkdEvidence).verified).toBe(true)

    const usdEvidence = ['每晚住宿报销上限为 $620 元。']
    const usdWrongCny = verifyCitationSpans('每晚住宿报销上限为 620 元。', usdEvidence)
    expect(usdWrongCny.verified).toBe(false)
    expect(usdWrongCny.unsupportedTokens).toContain('620 元')
    expect(verifyCitationSpans('每晚住宿报销上限为 $620。', usdEvidence).verified).toBe(true)

    const jpyEvidence = ['每晚住宿报销上限为 JP¥ 620 元。']
    const jpyWrongCny = verifyCitationSpans('每晚住宿报销上限为 620 元。', jpyEvidence)
    expect(jpyWrongCny.verified).toBe(false)
    expect(jpyWrongCny.unsupportedTokens).toContain('620 元')
    expect(verifyCitationSpans('每晚住宿报销上限为 JP¥ 620。', jpyEvidence).verified).toBe(true)

    expect(
      verifyCitationSpans(
        '每晚住宿报销上限为 HK$ 620，折合 580 元。',
        ['每晚住宿报销上限为 HK$ 620，折合 580 元。'],
      ).verified,
    ).toBe(true)
  })

  it('avoids quadratic regex backtracking on long whitespace runs after numeric tokens', () => {
    const longWhitespaceInput = `预算基准 100${' '.repeat(5000)}x。`
    const startedAt = performance.now()
    const result = verifyCitationSpans(longWhitespaceInput, [longWhitespaceInput])
    const elapsedMs = performance.now() - startedAt
    expect(result.verified).toBe(true)
    expect(elapsedMs).toBeLessThan(500)
  })
})
