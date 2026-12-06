/** Private assembly contract between the composer shell and its mounted draft surface. */
import type { ComponentType, KeyboardEventHandler, MouseEvent, MutableRefObject, RefObject } from 'react'
import type { LexicalEditor } from 'lexical'
import type { ComposerKeyboard } from './draft-editor.ts'
import type { BusyEnterBehavior } from './composer-submission.ts'
import type { InputState } from './input.ts'
import type { ComposerBarProps } from './slots.ts'

/** Text-area values and the scrollport reference retained by the shell. */
export interface DraftEditorProps {
  readonly classNames: Readonly<Record<string, string>>
  readonly editor: LexicalEditor | null
  readonly scrollRef: RefObject<HTMLDivElement>
  readonly editable: boolean
  readonly editorDisabled: boolean
  readonly phase: InputState['phase'] | 'inert'
  readonly placeholderText: string
  readonly ariaLabel: string
  readonly workspaceTrigger: boolean
  readonly workspacePickerOpen: boolean
  readonly onWorkspaceKeyDown: KeyboardEventHandler<HTMLDivElement>
  readonly hint: string | null
  readonly showPlaceholder: boolean
}

/** Current shell guards read by the draft surface's installed handlers. */
export interface DraftViewGate {
  locked: boolean
  machineBusy: boolean
  canSteerQueue: boolean
  running: boolean
  steeringAvailable: boolean
  busyEnter: BusyEnterBehavior
  intakeFiles: (files: readonly File[], directories?: ReadonlySet<File>) => void
  uploadsPending: boolean
  showToast: (text: string) => void
  t: ComposerBarProps['t']
  canAcceptDrop: boolean
}

/** Draft presentation and DOM bindings installed by the composer shell. */
export interface DraftView {
  DraftEditor: ComponentType<DraftEditorProps>
  revealDraftSelection(this: void, scrollRef: RefObject<HTMLDivElement>): void
  focusDraftEditor(this: void, editor: LexicalEditor, revealSelection: () => void): void
  installDraftWheel(this: void, scrollRef: RefObject<HTMLDivElement>): (() => void) | undefined
  installDraftFilePicker(
    this: void,
    keyboard: ComposerKeyboard,
    gate: MutableRefObject<Pick<DraftViewGate, 'canAcceptDrop'>>,
    fileInputRef: RefObject<HTMLInputElement>,
  ): () => void
  installDraftKeymap(
    this: void,
    editor: LexicalEditor,
    keyboard: ComposerKeyboard,
    gate: MutableRefObject<DraftViewGate>,
    onCompositionChange: (composing: boolean) => void,
  ): () => void
  keepDraftFocus(this: void, event: MouseEvent<HTMLButtonElement>, editor: LexicalEditor | null): void
}
