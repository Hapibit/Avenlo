/**
 * Project a DSH manifest to the same publication exports as pnpm's pack hook.
 * @param manifest - Workspace or effective publish manifest.
 * @returns The manifest with only the checkout source aliases removed from its publication exports.
 */
export function projectDshPublicationManifest(manifest: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>>
