/** 搭子身体、生活与日程面板共享的受控表单与指标进度条基础组件。 */
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { HomeField } from './HomeCard.tsx'
import { physicalVitalTone, type MeterTone } from './lifestyle-helpers.ts'
import css from './LifestylePanels.module.css'
import homeCss from './MemoryEntry.module.css'

/**
 * 带边界夹逼的受控数字输入字段。
 * @param props - 标签、当前数值、上下限、变更回调、禁用态及可选提示文本。
 * @returns 垂直布局的数字字段组件。
 */
export function NumberField({ label, value, min, max, step, onChange, disabled, hint }: {
  label: string
  value: number
  min: number
  max: number
  step?: number | 'any' | undefined
  onChange: (value: number) => void
  disabled: boolean
  hint?: string | undefined
}): React.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null)
  const focusedRef = useRef(false)
  useEffect(() => {
    if (!focusedRef.current) setDraft(null)
  }, [value])
  const handleFocus = useCallback(() => {
    focusedRef.current = true
    setDraft(String(value))
  }, [value])
  const handleChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const raw = event.currentTarget.value
    setDraft(raw)
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed === '-' || trimmed.endsWith('.')) return
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) return
    if (parsed >= min && parsed <= max) {
      onChange(parsed)
    }
  }, [max, min, onChange])
  const handleBlur = useCallback(() => {
    focusedRef.current = false
    const raw = draft
    setDraft(null)
    if (raw === null) return
    const trimmed = raw.trim()
    if (trimmed === '') return
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) return
    const clamped = Math.max(min, Math.min(max, parsed))
    if (clamped !== value) {
      onChange(clamped)
    }
  }, [draft, max, min, onChange, value])
  return (
    <HomeField label={label} {...hint === undefined ? {} : { hint }}>
      <Input
        className={`${homeCss.homeInput ?? ''} ${homeCss.numberInput ?? ''}`}
        type="number"
        aria-label={label}
        min={min}
        max={max}
        {...(step === undefined ? {} : { step })}
        value={draft ?? String(value)}
        disabled={disabled}
        onFocus={handleFocus}
        onChange={handleChange}
        onBlur={handleBlur}
      />
    </HomeField>
  )
}

/**
 * 受控单行文本或日期输入字段。
 * @param props - 标签、当前字符串值、变更回调、禁用态、输入类型与可选最大长度。
 * @returns 垂直布局的文本输入字段组件。
 */
export function TextField({ label, value, onChange, disabled, type = 'text', placeholder, maxLength }: {
  label: string
  value: string
  onChange: (value: string) => void
  disabled: boolean
  type?: string | undefined
  placeholder?: string | undefined
  maxLength?: number | undefined
}): React.JSX.Element {
  const numeric = type === 'date' || type === 'datetime-local'
  const handleChange = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    onChange(event.currentTarget.value)
  }, [onChange])
  return (
    <HomeField label={label}>
      <Input
        className={numeric ? `${homeCss.homeInput ?? ''} ${homeCss.numberInput ?? ''}` : (homeCss.homeInput ?? '')}
        type={type}
        placeholder={placeholder}
        aria-label={label}
        value={value}
        disabled={disabled}
        {...maxLength === undefined ? {} : { maxLength }}
        onChange={handleChange}
      />
    </HomeField>
  )
}

/**
 * 受控多行文本域输入字段。
 * @param props - 标签、当前字符串值、变更回调、禁用态与可选最大长度。
 * @returns 垂直布局的多行文本域组件。
 */
export function TextArea({ label, value, onChange, disabled, maxLength, rows = 3 }: {
  label: string
  value: string
  onChange: (value: string) => void
  disabled: boolean
  maxLength?: number | undefined
  rows?: number | undefined
}): React.JSX.Element {
  return (
    <HomeField label={label}>
      <textarea
        className={homeCss.textareaInput}
        aria-label={label}
        value={value}
        disabled={disabled}
        rows={rows}
        {...maxLength === undefined ? {} : { maxLength }}
        onChange={(event) => { onChange(event.currentTarget.value) }}
      />
    </HomeField>
  )
}

/** 指标进度条语义预警级别，仅在越过真实阈值时着色。 */
export type MeterAlertLevel = 'warn' | 'error'

/**
 * 渲染无障碍语义 `<meter>` 与按百分比缩放的视觉填充条。
 * @param props - 指标名称、0–100 数值、可选色调、语义预警级别及样式扩展。
 * @returns 包含标签、轨道及数字读数的指标条组件。
 */
export function Meter({ label, value, tone = 'blue', alert = false, alertLevel, metricKey, percent = false, vital, className }: {
  label: string
  value: number
  tone?: MeterTone | undefined
  alert?: boolean | undefined
  alertLevel?: MeterAlertLevel | undefined
  metricKey?: string | undefined
  percent?: boolean
  vital?: 'satiety' | 'hydration' | 'energy'
  className?: string | undefined
}): React.JSX.Element {
  const clampedValue = Number.isFinite(value) ? Math.round(Math.max(0, Math.min(100, value))) : 0
  const level = vital === undefined ? undefined : clampedValue <= 35 ? 'low' : clampedValue >= 70 ? 'high' : 'mid'
  const displayedTone = vital === undefined ? tone : physicalVitalTone(clampedValue)
  const warning = alert || (vital !== undefined && clampedValue < 30)
  const rootClass = className === undefined ? css.meter : `${css.meter} ${className}`
  return (
    <div className={rootClass} data-tone={displayedTone} data-metric={metricKey} data-vital={vital}
      data-level={level} data-percent={percent || undefined} data-alert-level={alertLevel}>
      <span className={css.meterLabel} data-meter-part="label">{label}</span>
      <span className={css.track} data-meter-part="track">
        <meter className={homeCss.srMeter} min={0} max={100} value={clampedValue} aria-label={label} aria-valuenow={clampedValue} />
        <span
          className={css.fill}
          data-meter-part="fill"
          data-nonzero={clampedValue > 0 ? 'true' : undefined}
          style={{ transform: `scaleX(${clampedValue / 100})` }}
          aria-hidden="true"
        />
      </span>
      <span className={css.value} data-meter-part="value" data-alert={warning || undefined}>{percent ? `${clampedValue}%` : clampedValue}</span>
    </div>
  )
}
