/** Install an isolated fixture bundle before the profile patch, with the original settings entry IDs. */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const knowledgeNamespace = 'avenlo-knowledge'

export async function prepareCodfish(root: string): Promise<void> {
  const profile = join(root, 'home', 'profiles', 'web')
  const name = 'avenlo-test-codfish'
  const bundle = join(profile, 'node_modules', name)
  await mkdir(bundle, { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: { [name]: `file:${bundle}` },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', name] } },
  }))
  await writeFile(join(bundle, 'package.json'), JSON.stringify({
    name, version: '1.0.0',
    dependencies: { '@deepseek-ai/dsh-avenlo-knowledge': '*', '@deepseek-ai/dsh-client-ui-avenlo-knowledge': '*' },
    dsh: { bundle: { patch: 'cordis.patch.yml' } },
  }))
  await writeFile(join(bundle, 'cordis.patch.yml'), JSON.stringify([{ insert: [
    { id: knowledgeNamespace, name: '@deepseek-ai/dsh-avenlo-knowledge/codfish' },
    { id: 'ui-avenlo-knowledge', name: '@deepseek-ai/dsh-client-ui-avenlo-knowledge' },
  ] }]))
}
