import { resolve } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

it('keeps the voice client sources outside the Host compiler project', () => {
  const directory = resolve(import.meta.dirname, '..')
  const parse = (name: string) => {
    const config = ts.readConfigFile(resolve(directory, name), path => ts.sys.readFile(path))
    if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
    return ts.parseJsonConfigFileContent(config.config, ts.sys, directory)
  }
  const host = parse('tsconfig.host.json')
  const client = parse('tsconfig.client.json')
  expect(host.errors).toEqual([])
  expect(client.errors).toEqual([])
  expect(host.fileNames.some(path => /[/\\]src[/\\]client[/\\]/u.test(path))).toBe(false)
  expect(client.fileNames.some(path => /[/\\]src[/\\]client[/\\]index\.tsx$/u.test(path))).toBe(true)
  const solution = parse('tsconfig.json')
  expect(solution.projectReferences?.map(item => resolve(item.path))).toEqual([
    resolve(directory, 'tsconfig.host.json'), resolve(directory, 'tsconfig.client.json'),
  ])
})
