import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { globSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const packageName = '@deepseek-ai/dsh-avenlo-knowledge'
const root = fileURLToPath(new URL('../', import.meta.url))
const knowledgeDirectory = join(root, 'packages', 'avenlo', 'knowledge')
const { values } = parseArgs({
  options: {
    'host-tarball': { type: 'string' },
    'output-directory': { type: 'string' },
  },
})
assert(values['host-tarball'] && values['output-directory'],
  'Pass --host-tarball <pnpm-packed knowledge .tgz> and --output-directory <build directory>')

const output = resolve(values['output-directory'])
await mkdir(output, { recursive: true })
const staging = await mkdtemp(join(output, 'stage-'))
const payload = join(staging, 'package')
const tar = process.platform === 'win32' ? 'tar.exe' : 'tar'
execFileSync(tar, ['-xzf', resolve(values['host-tarball']), '-C', staging])
const readManifest = async directory => JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
const host = await readManifest(payload)
assert(host.name === packageName && /^\d+\.\d+\.\d+[\w.-]*$/.test(host.version), 'Expected the built Avenlo knowledge package')
assert(host.version === (await readManifest(knowledgeDirectory)).version, 'The Host archive version differs from the workspace')
for (const entry of ['lib/raglite.js', 'lib/codfish.js', 'lib/ragflow.js', 'lib/index-worker.js']) {
  assert((await stat(join(payload, entry))).isFile(), `The host tarball needs built ${entry}`)
}

async function findPackage(name, from, optional = false) {
  assert(/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) && name !== '..' && name !== '.', 'Invalid dependency name')
  const require = createRequire(join(from, 'package.json'))
  for (const modules of require.resolve.paths(name) ?? []) {
    const manifest = join(modules, name, 'package.json')
    try {
      return { dir: dirname(await realpath(manifest)), data: JSON.parse(await readFile(manifest, 'utf8')) }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
  }
  if (!optional) throw new Error(`Missing installed dependency ${name} for ${from}`)
}

async function copyPackage(source, target, data) {
  const scope = relative(root, source).split(sep)
  const isWorkspace = (scope[0] === 'packages' || scope[0] === 'vendor') && !scope.includes('node_modules')
  await mkdir(target, { recursive: true })
  if (!isWorkspace) {
    await cp(source, target, {
      recursive: true, dereference: true,
      filter: path => !relative(source, path).split(sep).includes('node_modules'),
    })
    return
  }
  assert(Array.isArray(data.files), `Missing publication files for ${data.name}`)
  const files = globSync([...data.files, 'LICENSE*', 'NOTICE*', 'README*'], { cwd: source })
  for (const file of files) {
    await mkdir(dirname(join(target, file)), { recursive: true })
    await cp(join(source, file), join(target, file), { recursive: true, dereference: true })
  }
}

// A separately installed plugin must use the invoking DSH runtime for its
// declared peers; bundle only production and available optional dependencies.
const queue = [{ directory: knowledgeDirectory, data: host, target: payload, ancestors: new Map([[host.name, host.version]]) }]
for (const { directory, data, target, ancestors } of queue) {
  const required = Object.keys(data.dependencies ?? {})
  const optional = Object.keys(data.optionalDependencies ?? {})
  for (const name of new Set([...required, ...optional])) {
    assert(!Object.hasOwn(host.peerDependencies ?? {}, name), `Production dependency would duplicate the DSH peer ${name}`)
    const location = await findPackage(name, directory, optional.includes(name))
    if (!location) continue
    if (ancestors.get(name) === location.data.version) continue
    assert(ancestors.size < 40, 'Unexpected cycle in the installed dependencies')
    const lineage = new Map(ancestors).set(name, location.data.version)
    queue.push({ directory: location.dir, data: location.data, target: join(target, 'node_modules', name), ancestors: lineage })
  }
}

const ui = queue.find(item => item.data.name === '@deepseek-ai/dsh-client-ui-avenlo-knowledge')
assert(ui && (await stat(join(ui.directory, 'lib', 'client.js'))).isFile(), 'Build the Avenlo knowledge Client before packing')
for (const { directory, data, target } of queue.slice(1)) {
  await copyPackage(directory, target, data)
  const normalized = { ...data }
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    if (!data[field]) continue
    normalized[field] = { ...data[field] }
    for (const [dependency, spec] of Object.entries(data[field])) {
      if (typeof spec === 'string' && spec.startsWith('workspace:')) {
        const resolved = await findPackage(dependency, directory, field === 'optionalDependencies')
        if (resolved) normalized[field][dependency] = resolved.data.version
        else delete normalized[field][dependency]
      }
    }
  }
  await writeFile(join(target, 'package.json'), JSON.stringify(normalized, null, 2) + '\n')
}
host.bundleDependencies = Object.keys(host.dependencies ?? {})
await writeFile(join(payload, 'package.json'), JSON.stringify(host, null, 2) + '\n')
const artifact = join(output, `avenlo-knowledge-${host.version}-${process.platform}-${process.arch}.tgz`)
const stagedArtifact = join(staging, 'plugin.tgz')
execFileSync(tar, ['-czf', stagedArtifact, '-C', staging, 'package'])
await rename(stagedArtifact, artifact)
assert(dirname(resolve(staging)) === output, 'The staging folder must be owned by this build')
await rm(staging, { recursive: true })
console.log(artifact)
