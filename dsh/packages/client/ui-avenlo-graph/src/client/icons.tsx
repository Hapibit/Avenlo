/** Inline 14px toolbar icons in ThoughtDAG's stroke style; no icon dependency. */
import type { ReactNode } from 'react'
import type * as React from 'react'

type IconProps = { size?: number }

function Svg({ size = 15, children }: IconProps & { children: ReactNode }): React.JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  )
}

export function FolderOpenIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1" /><path d="M3 9h18l-2 10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /></Svg>
}

export function SaveIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" /><path d="M17 21v-8H7v8" /><path d="M7 3v5h8" /></Svg>
}

export function SaveAsIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v6" /><path d="M7 3v5h8" /><path d="M18 15v6" /><path d="M15 18h6" /></Svg>
}

export function PlusIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="M12 5v14" /><path d="M5 12h14" /></Svg>
}

export function TrashIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><path d="M10 11v6" /><path d="M14 11v6" /></Svg>
}

export function UndoIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" /></Svg>
}

export function RedoIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="m15 14 5-5-5-5" /><path d="M20 9H10a6 6 0 0 0 0 12h3" /></Svg>
}

export function FrameIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><rect x="3" y="4" width="18" height="16" rx="2.5" strokeDasharray="3 2.4" /><path d="M3 9h18" /></Svg>
}

export function ShapeIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><rect x="3" y="4" width="8" height="6" rx="1.5" /><path d="M17 4l4 5-4 5-4-5z" /><circle cx="7" cy="16" r="3" /><path d="M13 17h8" /></Svg>
}

export function SendIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="M22 2 11 13" /><path d="M22 2 15 22l-4-9-9-4z" /></Svg>
}

export function ImportIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /><path d="M12 11v6" /><path d="m9 14 3-3 3 3" /></Svg>
}

export function TemplateIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M4 9h16" /><path d="M9 9v12" /><path d="M13 13h4" /><path d="M13 17h4" /></Svg>
}

export function SearchIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></Svg>
}

export function FitIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="M8 3H5a2 2 0 0 0-2 2v3" /><path d="M21 8V5a2 2 0 0 0-2-2h-3" /><path d="M3 16v3a2 2 0 0 0 2 2h3" /><path d="M16 21h3a2 2 0 0 0 2-2v-3" /></Svg>
}

export function LayoutIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><path d="M10 6.5h4" /><path d="M6.5 10v4" /><path d="M17.5 10v4" /></Svg>
}

export function CopyIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><rect x="8" y="8" width="14" height="14" rx="2" ry="2" /><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" /></Svg>
}

export function BackArrowIcon(props: IconProps): React.JSX.Element {
  return <Svg {...props}><path d="m11 6-6 6 6 6" /><path d="M5 12h14" /></Svg>
}

export function SubgraphOpenIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M5 4v7a3 3 0 0 0 3 3h11" />
      <path d="m15 10 4 4-4 4" />
    </Svg>
  )
}

export function SubgraphAddIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="3" width="9" height="7" rx="1.5" />
      <path d="M7.5 10v5.5a2 2 0 0 0 2 2H13" />
      <path d="M17 14v7" />
      <path d="M13.5 17.5h7" />
    </Svg>
  )
}

/** Export menu trigger icon (upward tray arrow). */
export function ExportIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 3v12" />
      <path d="m7 8 5-5 5 5" />
      <path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
    </Svg>
  )
}

/** File download action icon (downward tray arrow). */
export function DownloadIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
    </Svg>
  )
}

/** Overflow menu trigger icon (three horizontal dots). */
export function MoreIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <circle cx="5" cy="12" r="1.25" fill="currentColor" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" />
      <circle cx="19" cy="12" r="1.25" fill="currentColor" />
    </Svg>
  )
}

/** Compact downward chevron icon for split toolbar triggers. */
export function ChevronDownIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  )
}

/** Compact upward chevron icon for search and reader navigation triggers. */
export function ChevronUpIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="m18 15-6-6-6 6" />
    </Svg>
  )
}

/** Close / dismiss cross icon for overlays and search bars. */
export function CloseIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </Svg>
  )
}

/** Sparkle icon for AI subgraph expansion actions. */
export function SparkleIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z" />
      <path d="M19 17v4M17 19h4" />
    </Svg>
  )
}

/** Bolt icon for interactive explain actions. */
export function BoltIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
    </Svg>
  )
}

/** Top-to-bottom layout direction icon. */
export function LayoutVerticalIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <rect x="7" y="3" width="10" height="5" rx="1.5" />
      <rect x="3" y="16" width="7" height="5" rx="1.5" />
      <rect x="14" y="16" width="7" height="5" rx="1.5" />
      <path d="M12 8v4" />
      <path d="M6.5 16v-2a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v2" />
    </Svg>
  )
}

/** Left-to-right layout direction icon. */
export function LayoutHorizontalIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <rect x="3" y="7" width="5" height="10" rx="1.5" />
      <rect x="16" y="3" width="5" height="7" rx="1.5" />
      <rect x="16" y="14" width="5" height="7" rx="1.5" />
      <path d="M8 12h4" />
      <path d="M16 6.5h-2a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
    </Svg>
  )
}

/** Checkmark indicator icon for active layout direction items. */
export function CheckIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </Svg>
  )
}

/** Keyboard shortcuts cheatsheet icon. */
export function KeyboardIcon(props: IconProps): React.JSX.Element {
  return (
    <Svg {...props}>
      <rect x="2" y="5" width="20" height="14" rx="2" />
      <path d="M6 9h.01" />
      <path d="M10 9h.01" />
      <path d="M14 9h.01" />
      <path d="M18 9h.01" />
      <path d="M6 13h.01" />
      <path d="M18 13h.01" />
      <path d="M8 15h8" />
    </Svg>
  )
}
