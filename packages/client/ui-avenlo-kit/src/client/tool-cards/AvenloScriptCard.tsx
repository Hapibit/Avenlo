/** Script/program execution tool card archetype composing CodeBlock and bounded output. */
import { memo, useMemo, type ReactNode } from 'react'
import { CodeBlock } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { AvenloToolRow, useDisclosureState, type AvenloToolStatus } from './AvenloToolRow.tsx'
import css from './AvenloToolCard.module.css'

/** Props for {@link AvenloScriptCard}. */
export interface AvenloScriptCardProps {
  /** Machine tool identifier stamped on `data-avenlo-tool-card`. */
  readonly toolName: string
  /** Leading 16px tool glyph. */
  readonly icon: ReactNode
  /** Localized primary row title. */
  readonly title: string
  /** Optional concise purpose summary rendered inline beside the title. */
  readonly purpose?: string | undefined
  /** Optional compact metadata pill (for example, tool-call count). */
  readonly metaLabel?: string | undefined
  /** Current execution lifecycle status. */
  readonly status: AvenloToolStatus
  /** Optional localized status pill text. */
  readonly statusLabel?: string | undefined
  /** Script source rendered via {@link CodeBlock}. */
  readonly code: string
  /** Optional grammar hint forwarded to {@link CodeBlock}. */
  readonly language?: string | undefined
  /** Whether the script source is still streaming. */
  readonly streaming?: boolean | undefined
  /** Whether to show line numbers in {@link CodeBlock}. */
  readonly lineNumbers?: boolean | undefined
  /** Localized copy button idle label forwarded to {@link CodeBlock}. */
  readonly copyLabel: string
  /** Localized copy button confirmation label forwarded to {@link CodeBlock}. */
  readonly copiedLabel: string
  /** Optional bounded output text shown below the script block. */
  readonly outputText?: string | undefined
  /** Optional localized heading above `outputText`. */
  readonly outputLabel?: string | undefined
  /** Optional error text shown inside an alert box. */
  readonly errorText?: string | undefined
  /** Optional inspector callback. */
  readonly inspect?: (() => void) | undefined
  /** Localized inspector button label. */
  readonly inspectLabel?: string | undefined
  /** Controlled expanded state. */
  readonly open?: boolean | undefined
  /** Initial expanded state when uncontrolled. */
  readonly defaultOpen?: boolean | undefined
  /** Toggle notification callback. */
  readonly onToggle?: (() => void) | undefined
  /** Optional extra class merged onto the card root. */
  readonly className?: string | undefined
}

/**
 * Render a script-execution tool card composing {@link AvenloToolRow} with {@link CodeBlock},
 * optional bounded output, and error notice.
 * @param props - Script metadata, code text, localized copy/output labels, and disclosure controls.
 * @returns Memoized script tool card element.
 */
export const AvenloScriptCard = memo(function AvenloScriptCard({
  toolName,
  icon,
  title,
  purpose,
  metaLabel,
  status,
  statusLabel,
  code,
  language,
  streaming,
  lineNumbers,
  copyLabel,
  copiedLabel,
  outputText,
  outputLabel,
  errorText,
  inspect,
  inspectLabel,
  open: controlledOpen,
  defaultOpen,
  onToggle,
  className,
}: AvenloScriptCardProps) {
  const [open, handleToggle] = useDisclosureState(controlledOpen, defaultOpen, onToggle)
  const hasCode = code.length > 0
  const hasOutput = outputText !== undefined && outputText.length > 0
  const hasError = errorText !== undefined && errorText.length > 0
  const expandable = hasCode || hasOutput || hasError

  const metaAccessory = useMemo(() => {
    if (metaLabel === undefined || metaLabel.length === 0) return undefined
    return <span className={css.metaPill}>{metaLabel}</span>
  }, [metaLabel])

  return (
    <AvenloToolRow
      toolName={toolName}
      icon={icon}
      title={title}
      summary={purpose}
      status={status}
      statusLabel={statusLabel}
      open={open}
      expandable={expandable}
      onToggle={handleToggle}
      headerAccessory={metaAccessory}
      inspect={inspect}
      inspectLabel={inspectLabel}
      className={className}
    >
      {expandable && (
        <>
          {hasCode && (
            <CodeBlock
              code={code}
              lang={language}
              streaming={streaming}
              lineNumbers={lineNumbers}
              copyLabel={copyLabel}
              copiedLabel={copiedLabel}
              className={css.scriptCode}
            />
          )}
          {hasOutput && (
            <div className={css.outputSection}>
              {outputLabel !== undefined && outputLabel.length > 0 && (
                <span className={css.outputLabel}>{outputLabel}</span>
              )}
              <pre className={css.outputPre}><code>{outputText}</code></pre>
            </div>
          )}
          {hasError && <div className={css.errorBox} role="alert">{errorText}</div>}
        </>
      )}
    </AvenloToolRow>
  )
})
