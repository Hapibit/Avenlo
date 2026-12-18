/** Node-half coverage for the model guidance paired with Web file references. */

import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import SystemPrompt, { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { apply, inject } from '../src/index.ts'

let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
})

describe('ui-deliverables node plugin', () => {
  it('registers final-response file-reference guidance in its prompt order slot only while mounted', async () => {
    ctx = new Context()
    await ctx.plugin(SystemPrompt, { personaPrefix: '' })
    ctx.systemPrompt.section({
      name: 'test:tools-sdk',
      order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK'),
      text: 'SDK section.',
    })
    ctx.systemPrompt.section({
      name: 'test:structured-output',
      order: ctx.systemPrompt.getSectionOrder('STRUCTURED_OUTPUT'),
      text: 'Structured output section.',
    })
    ctx.provide('connection', { fetch: { register: () => () => {} } } as never)
    ctx.provide('sessionQuery', {} as never)
    ctx.provide('sessionController', {} as never)
    ctx.provide('workspaceFiles', {} as never)
    ctx.provide('fs', {} as never)
    ctx.provide('sandboxPolicy', {} as never)
    ctx.provide('workspaceChanges', {} as never)
    const mounted = ctx.plugin({ apply, inject })
    await mounted.await()

    const assembly = await ctx.systemPrompt.assemble()
    const names = assembly.sections.map(entry => entry.name)
    const section = assembly.sections.find(entry => entry.name === 'ui:deliverable-file-references')
    expect(section?.text).toMatchInlineSnapshot('"Prefer showing the primary results within your final response alongside a brief explanation. Use ![Description](<path/to/image.png>) when an image supports an explanation or comparison. Use [Description](<path/to/image.png>) when referring to an image or listing files. Enclose Markdown file destinations in angle brackets, especially paths containing spaces. Do not call present just to list edited source files, or run commands to check whether a diff view will appear. Use present when a separate file card helps the user open the complete deliverable, including images, Office documents, spreadsheets, and slide decks. Each presented file adds a card below the reply, with preview and native-open actions. Avoid repeating results already shown inline unless the separate card adds useful access. Outside commands, configuration expressions, and code blocks, link every mention of an existing file, including repeats and tables, to its full path relative to the working directory or absolute; append #L24 or #L24-L30 to the target for known lines. Use the filename or a clear alias as the label, adding only enough parent directories to distinguish files; keep full paths out of labels. Default to the name alone; when precise locations matter, append :24 or :24–30, with no # or L in the line suffix."')
    expect(names.indexOf('test:tools-sdk')).toBeLessThan(names.indexOf('ui:deliverable-file-references'))
    expect(names.indexOf('ui:deliverable-file-references')).toBeLessThan(names.indexOf('test:structured-output'))
    expect(renderPrompt(assembly)).toContain(section!.text)

    await mounted.dispose()
    const afterDispose = await ctx.systemPrompt.assemble()
    expect(afterDispose.sections.some(entry => entry.name === 'ui:deliverable-file-references')).toBe(false)
    expect(renderPrompt(afterDispose)).not.toContain(section!.text)
  })
})
