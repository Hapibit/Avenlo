import { withFileLock, type FileLockOptions } from '@deepseek-ai/dsh-atomic-write'

/** Use the same writer wait across the companion's persisted stores.
 * @param path - Authoritative file to serialize.
 * @param operation - Read, validate and write under this lock.
 * @param options - Caller cancellation or an explicit wait limit.
 * @returns The operation's result after the writer lock releases.
 */
export function withCompanionFileLock<T>(path: string, operation: () => Promise<T>, options?: FileLockOptions): Promise<T> {
  return withFileLock(path, operation, { waitMs: 15_000, ...options })
}
