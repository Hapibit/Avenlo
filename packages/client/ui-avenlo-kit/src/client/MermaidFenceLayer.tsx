/** Markdown `mermaid` fence layer registered into Chat's language-keyed fence slot. */
import type { ReactNode } from 'react'
import { MermaidBlock } from './MermaidBlock.tsx'

/** Fence data supplied by the owning Markdown document plus the Chat locale seat. */
export interface MermaidFenceLayerProps {
  /** Fence body without its closing newline. */
  readonly code: string
  /** Whether the surrounding document is still streaming. */
  readonly streaming: boolean
  /** The inner code block, shown while streaming and used as the preview fallback. */
  readonly children?: ReactNode
  /** Chat locale seat bound by the slot registration's `locale` option. */
  readonly t: (key: string, params?: Record<string, string | number>) => string
}

/**
 * Render a settled `mermaid` fence through the offline diagram preview; while the
 * document streams, the inner code block shows the source.
 * @param props - The fence source, streaming state, fallback block, and labels.
 * @returns The diagram, or the inner code block while streaming.
 */
export function MermaidFenceLayer({ code, streaming, children, t }: MermaidFenceLayerProps): ReactNode {
  if (streaming) return children
  return (
    <MermaidBlock
      source={code}
      labels={{
        imageAlt: t('mermaid.image'),
        invalidSource: t('mermaid.invalid'),
        unsafeSource: t('mermaid.unsafe'),
      }}
      fallback={children}
    />
  )
}
