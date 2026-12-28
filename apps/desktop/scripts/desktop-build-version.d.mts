/** Environment variable that carries the build version through one packaging and upload run. */
export const DESKTOP_BUILD_VERSION_ENV: 'DSH_DESKTOP_BUILD_VERSION'

/** Environment variable that carries an installed-app version override through one unsigned packaging run. */
export const DESKTOP_APP_VERSION_ENV: 'DSH_DESKTOP_APP_VERSION'

/**
 * Validate a build version against the product version it extends.
 * @param buildVersion - Version this build publishes.
 * @param productVersion - Version the manifests declare.
 * @returns The version as semver normalizes it, which is what the artifacts will carry.
 */
export function validateDesktopBuildVersion(buildVersion: string, productVersion: string): string

/**
 * Resolve the version a build publishes.
 * @param env - Packaging or upload environment.
 * @param productVersion - Version the manifests declare.
 * @returns The build version when one is present, otherwise the product version.
 */
export function resolveDesktopBuildVersion(env: NodeJS.ProcessEnv, productVersion: string): string

/**
 * Validate an explicit installed-app version, which may leave the dsh product release line.
 * @param version - Version the application and installer will carry.
 * @returns The version as semver normalizes it.
 */
export function validateDesktopAppVersion(version: string): string

/**
 * Resolve the installed-app version: an explicit override, otherwise the build version.
 * @param env - Packaging environment.
 * @param buildVersion - Version the build publishes.
 * @returns The version electron-builder stamps on the application and installer.
 */
export function resolveDesktopAppVersion(env: NodeJS.ProcessEnv, buildVersion: string): string

/**
 * Everything a build version carries before its date, including the trailing separator.
 * @param productVersion - Version the manifests declare.
 * @returns The prefix shared by every build version of that product version.
 */
export function desktopBuildVersionPrefix(productVersion: string): string
