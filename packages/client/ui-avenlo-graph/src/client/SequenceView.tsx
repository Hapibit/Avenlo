/**
 * Display-only UML sequence diagram in the ThoughtDAG canvas language:
 * participant headers over dashed lifelines, numbered accent messages (solid
 * calls with a filled head, dashed replies with an open head), merged
 * activation bars, and a folded loop for self messages.
 * Every input arrives through props; this component owns no state or data.
 */
import { useId } from 'react'
import type * as React from 'react'
import { computeActivations, parseMessages, type SequenceMessage } from './sequence.ts'
import css from './SequenceView.module.css'

/** Participant names shown as header boxes, left to right. */
export interface SequenceViewProps {
  participants: readonly string[]
  messages: readonly string[]
}

const COLUMN_WIDTH = 170
const BOX_WIDTH = 140
const BOX_HEIGHT = 40
const BOX_TOP = 16
const BOX_RADIUS = 8
const HEADER_PAD_RIGHT = 8
const MIN_WIDTH = 460
/** First message band starts here; the canvas adds one band per message. */
const ROW_START = 110
const ROW_HEIGHT = 56
const ROW_CENTER = ROW_HEIGHT / 2
const BOTTOM_PAD = 16
const ACTIVATION_WIDTH = 8
const ACTIVATION_HEIGHT = 28
const ACTIVATION_OFFSET = ACTIVATION_WIDTH / 2
const CAPSULE_HEIGHT = 20
const CAPSULE_PAD_X = 8
const NUMBER_GAP = 4
const LABEL_GAP = 8
const LABEL_FONT_SIZE = 13
const SELF_LOOP_WIDTH = 36
const SELF_LOOP_HALF = 12
const SELF_LOOP_RADIUS = 4
const ACTOR_ICON_SIZE = 12
const ACTOR_ICON_LEFT = 10
const ACTOR_ICON_GAP = 6
/** Material "person" glyph; the canvas scales the 24px path down to 12px. */
const ACTOR_ICON_PATH =
  'M12 12c2.21 0 4-1.79 4-4s-1.79-4-4-4-4 1.79-4 4 1.79 4 4 4zm0 2c-2.67 0-8 1.34-8 4v2h16v-2c0-2.66-5.33-4-8-4z'

/** Rough advance width; CJK and full-width glyphs take a full em. */
function estimateTextWidth(text: string, fontSize: number): number {
  let width = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    width += code >= 0x2e80 ? fontSize : fontSize * 0.55
  }
  return width
}

/** Declared names first, then message-only names appended in first-use order. */
function orderParticipantNames(
  participants: readonly string[],
  rows: readonly SequenceMessage[],
): string[] {
  const names: string[] = []
  const addName = (raw: string): void => {
    const name = raw.trim()
    if (name !== '' && !names.includes(name)) names.push(name)
  }
  participants.forEach(addName)
  for (const row of rows) {
    addName(row.from)
    addName(row.to)
  }
  return names
}

/** Rounded rectangular return path for a self message. */
function selfLoopPath(x: number, y: number): string {
  const right = x + SELF_LOOP_WIDTH
  return [
    `M ${x + ACTIVATION_OFFSET} ${y - SELF_LOOP_HALF}`,
    `H ${right - SELF_LOOP_RADIUS}`,
    `Q ${right} ${y - SELF_LOOP_HALF} ${right} ${y - SELF_LOOP_HALF + SELF_LOOP_RADIUS}`,
    `V ${y + SELF_LOOP_HALF - SELF_LOOP_RADIUS}`,
    `Q ${right} ${y + SELF_LOOP_HALF} ${right - SELF_LOOP_RADIUS} ${y + SELF_LOOP_HALF}`,
    `H ${x + ACTIVATION_OFFSET}`,
  ].join(' ')
}

/** Pure SVG canvas; the host container decides the final on-screen size. */
export function SequenceView({ participants, messages }: SequenceViewProps): React.JSX.Element {
  // Sanitised id base keeps marker ids unique when several diagrams coexist.
  const idBase = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const solidHeadId = `avenlo-sequence-head-${idBase}`
  const openHeadId = `avenlo-sequence-head-open-${idBase}`
  const rows = parseMessages(messages)
  const names = orderParticipantNames(participants, rows)
  const width = Math.max(MIN_WIDTH, names.length * COLUMN_WIDTH)
  const height = ROW_START + rows.length * ROW_HEIGHT + BOTTOM_PAD
  const groupLeft = (width - names.length * COLUMN_WIDTH) / 2
  const columnIndexes = new Map<string, number>(
    names.map((name, index): [string, number] => [name, index]),
  )
  const centerOf = (name: string): number =>
    groupLeft + (columnIndexes.get(name) ?? 0) * COLUMN_WIDTH + COLUMN_WIDTH / 2
  const rowY = (index: number): number => ROW_START + index * ROW_HEIGHT + ROW_CENTER
  const activeAt = (name: string, index: number): boolean =>
    (activationRuns.get(name) ?? []).some(run => index >= run.start && index <= run.end)

  // UML activation: only receivers grow bars, replies close the sender's bar.
  const activationRuns = computeActivations(rows)

  return (
    <div className={css.root}>
      <svg
        className={css.canvas}
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="xMidYMin meet"
        role="img"
        aria-label={participants.join(' · ') || '—'}
      >
        <defs>
          <marker
            id={solidHeadId}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="10"
            markerHeight="10"
            markerUnits="userSpaceOnUse"
            orient="auto"
          >
            <path className={css.arrowHead} d="M1 1 L9 5 L1 9 Z" />
          </marker>
          <marker
            id={openHeadId}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="10"
            markerHeight="10"
            markerUnits="userSpaceOnUse"
            orient="auto"
          >
            <path className={css.openArrowHead} d="M1 1 L9 5 L1 9" />
          </marker>
        </defs>

        {names.map((name) => {
          const center = centerOf(name)
          const left = center - BOX_WIDTH / 2
          const actor = name.endsWith(':')
          const iconX = left + ACTOR_ICON_LEFT
          const iconY = BOX_TOP + (BOX_HEIGHT - ACTOR_ICON_SIZE) / 2
          // The actor glyph shifts the label right inside the remaining space.
          const textRight = left + BOX_WIDTH - HEADER_PAD_RIGHT
          const textCenter = actor
            ? (left + ACTOR_ICON_LEFT + ACTOR_ICON_SIZE + ACTOR_ICON_GAP + textRight) / 2
            : center
          return (
            <g key={name}>
              <rect
                className={css.participantBox}
                x={left}
                y={BOX_TOP}
                width={BOX_WIDTH}
                height={BOX_HEIGHT}
                rx={BOX_RADIUS}
              />
              <line
                className={css.participantTop}
                x1={left + BOX_RADIUS}
                y1={BOX_TOP + 1}
                x2={left + BOX_WIDTH - BOX_RADIUS}
                y2={BOX_TOP + 1}
              />
              {actor && (
                <g transform={`translate(${String(iconX)} ${String(iconY)}) scale(0.5)`}>
                  <path className={css.actorIcon} d={ACTOR_ICON_PATH} />
                </g>
              )}
              <text
                className={css.participantLabel}
                x={textCenter}
                y={BOX_TOP + BOX_HEIGHT / 2}
                textAnchor="middle"
                dominantBaseline="central"
              >
                {name}
              </text>
              <line
                className={css.lifeline}
                x1={center}
                y1={BOX_TOP + BOX_HEIGHT}
                x2={center}
                y2={height}
              />
            </g>
          )
        })}

        {names.flatMap((name) => {
          const center = centerOf(name)
          return (activationRuns.get(name) ?? []).map(run => (
            <rect
              key={`activation:${name}:${String(run.start)}`}
              className={css.activation}
              x={center - ACTIVATION_OFFSET}
              y={rowY(run.start) - ACTIVATION_HEIGHT / 2}
              width={ACTIVATION_WIDTH}
              height={(run.end - run.start) * ROW_HEIGHT + ACTIVATION_HEIGHT}
              rx={2}
            />
          ))
        })}

        {rows.map((row, index) => {
          const y = rowY(index)
          const selfMessage = row.from === row.to
          const number = `${String(index + 1)}.`
          const labelGap = row.label === '' ? 0 : NUMBER_GAP
          const capsuleWidth =
            estimateTextWidth(number, LABEL_FONT_SIZE)
            + estimateTextWidth(row.label, LABEL_FONT_SIZE)
            + labelGap
            + CAPSULE_PAD_X * 2
          // Normal labels sit above the arrow; a self label sits beside its loop.
          const capsuleTop = selfMessage ? y - CAPSULE_HEIGHT / 2 : y - LABEL_GAP - CAPSULE_HEIGHT
          const strokeClass = row.dashed ? css.messageDashed : css.message
          const headId = row.dashed ? openHeadId : solidHeadId
          const fromX = centerOf(row.from)
          let arrow: React.JSX.Element
          let capsuleLeft: number
          if (selfMessage) {
            // Self message: leave the activation bar, fold right and come back.
            const loopRight = fromX + SELF_LOOP_WIDTH
            capsuleLeft = loopRight + LABEL_GAP
            arrow = (
              <path
                className={strokeClass}
                d={selfLoopPath(fromX, y)}
                markerEnd={`url(#${headId})`}
              />
            )
          } else {
            // Stop at the activation edges so heads sit beside the bars; a
            // column without a bar receives the arrow on its lifeline.
            const direction = centerOf(row.to) > fromX ? 1 : -1
            const startX = fromX + direction * (activeAt(row.from, index) ? ACTIVATION_OFFSET : 0)
            const endX = centerOf(row.to) - direction * (activeAt(row.to, index) ? ACTIVATION_OFFSET : 0)
            capsuleLeft = (startX + endX) / 2 - capsuleWidth / 2
            arrow = (
              <line
                className={strokeClass}
                x1={startX}
                y1={y}
                x2={endX}
                y2={y}
                markerEnd={`url(#${headId})`}
              />
            )
          }
          return (
            <g key={`${String(index)}:${row.from}:${row.to}`}>
              {arrow}
              <rect
                className={css.messageCapsule}
                x={capsuleLeft}
                y={capsuleTop}
                width={capsuleWidth}
                height={CAPSULE_HEIGHT}
                rx={6}
              />
              <text
                className={css.messageLabel}
                x={capsuleLeft + CAPSULE_PAD_X}
                y={capsuleTop + CAPSULE_HEIGHT / 2}
                dominantBaseline="central"
              >
                <tspan className={css.messageNumber}>{number}</tspan>
                {row.label !== '' && <tspan dx={NUMBER_GAP}>{row.label}</tspan>}
              </text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}
