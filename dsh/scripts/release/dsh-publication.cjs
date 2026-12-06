/**
 * @param {unknown} value - Manifest value to inspect.
 * @returns {value is Record<string, unknown>} Whether the value is a field map.
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Project DSH exports to the package payload. Checkout source aliases stay in
 * the workspace manifest. pnpm calls this after applying publishConfig.exports.
 * @param {Readonly<Record<string, unknown>>} manifest - Workspace or publish manifest.
 * @returns {Readonly<Record<string, unknown>>} Manifest as seen by a package consumer.
 */
function projectDshPublicationManifest(manifest) {
  const { name, publishConfig } = manifest
  if (typeof name !== 'string' || (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-'))) return manifest

  const hasOverride = isRecord(publishConfig) && Object.hasOwn(publishConfig, 'exports')
  const exportTargets = hasOverride ? publishConfig.exports : manifest.exports
  const sourceAlias = isRecord(exportTargets) && exportTargets['./src/*'] === './src/*'
  const exampleAlias = isRecord(exportTargets) && name === '@deepseek-ai/dsh-experimental-claude-code-mods'
    && exportTargets['./examples/*'] === './examples/*'
  if (!hasOverride && !sourceAlias && !exampleAlias) return manifest

  const projected = { ...manifest, exports: exportTargets }
  if (hasOverride) {
    const config = { ...publishConfig }
    delete config.exports
    if (Object.keys(config).length === 0) delete projected.publishConfig
    else projected.publishConfig = config
  }
  if (isRecord(exportTargets) && (sourceAlias || exampleAlias)) {
    const entries = { ...exportTargets }
    if (sourceAlias) delete entries['./src/*']
    if (exampleAlias) delete entries['./examples/*']
    projected.exports = entries
  }
  return projected
}

exports.projectDshPublicationManifest = projectDshPublicationManifest
exports.hooks = { beforePacking: projectDshPublicationManifest }
