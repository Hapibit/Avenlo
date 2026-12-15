import type { Volatile } from '@deepseek-ai/cordis'
import type { OptionalRowWarning } from './mount.ts'
/** Public preset roster and selection configuration. */
/** One declared preset and its current activation failure or isolated optional warnings, if any. */
export interface AgentPreset {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly order?: number
  readonly broken?: string
  readonly warnings?: readonly OptionalRowWarning[]
}

/** Registry selection policy. */
export interface Config {
  /** Deployment default when the caller omits a preset. */
  default: string
  /** User-selected default; edited through Settings. */
  selectedDefault: Volatile<string | undefined>
}
