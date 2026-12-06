/** Keep real cwd facts portable without discarding or abbreviating the path. */
export const name = 'teaching-task-policy-fixture'
export const inject = ['workingDirectory']

export function apply(ctx) {
  const directory = ctx.workingDirectory
  const original = directory.contextText
  directory.contextText = function (session) {
    return `Current working directory: ${JSON.stringify(this.get(session).replaceAll('\\', '/'))}.`
  }
  ctx.effect(() => () => { directory.contextText = original })
}
