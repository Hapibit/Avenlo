/** 单个pet.json中的有界宠物集合及format1原字节备份。 */
import { open, lstat, readFile } from 'node:fs/promises'
import { brandString } from '@deepseek-ai/dsh-brand'
import { initialState, object, parseState } from './state.ts'
import type { PetState } from './state.ts'
import type { PetId, PetLimits } from './types.ts'

/** 旧单宠迁入集合时保留的实例身份。 */
export const LEGACY_PET_ID = brandString<PetId>('avenlo-pet')

/** 集合修订只表示成员增删；每只宠物保留自己的持久修订。 */
export interface PetCollectionState {
  format: 2
  revision: number
  pets: Record<string, PetState>
}

/** 原始宠物条目用于写回其他宠物时保留其未识别字段。 */
export interface PetCollectionRead {
  state: PetCollectionState
  rawPets: Record<string, unknown>
}

/**
 * Validate and brand the identity of a pet in the local collection.
 * @param value 文件或请求中的实例身份。
 * @returns 受限、非原型键的宠物身份。
 */
export function parsePetId(value: unknown): PetId {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)
    || value === '__proto__' || value === 'prototype' || value === 'constructor') throw new Error('pet: invalid pet id')
  return brandString<PetId>(value)
}

/**
 * Create the initial persisted collection with its default pet entry.
 * @returns 含旧身份的全新集合；不会创建素材或运行态。
 */
export function initialCollection(): PetCollectionRead {
  const state: PetCollectionState = { format: 2, revision: 0, pets: { [LEGACY_PET_ID]: initialState() } }
  return { state, rawPets: { ...state.pets } }
}

/**
 * Validate the collection envelope and each pet state before opening storage.
 * @param value 磁盘或变更后的集合。
 * @param limits 部署预算。
 * @returns 已验证状态及原始条目。
 */
export function parseCollection(value: unknown, limits: PetLimits): PetCollectionRead {
  const input = object(value)
  if (input.format !== 2) throw new Error('pet: unsupported collection format')
  if (typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 0) throw new Error('pet: invalid collection revision')
  const rawPets = object(input.pets)
  const entries = Object.entries(rawPets)
  if (entries.length < 1 || entries.length > limits.maxPets) throw new Error('pet: collection size limit')
  const pets = Object.create(null) as Record<string, PetState>
  for (const [key, value] of entries) pets[parsePetId(key)] = parseState(value, limits)
  return { state: { format: 2, revision: input.revision, pets }, rawPets }
}

/**
 * 非覆盖保存旧文件的完整字节；只接受相同内容的既有普通备份。
 * @param path 旧pet.json的绝对路径。 @param bytes 已验证的原始字节。
 * @param bytes Bytes supplied for validation or decoding.
 */
export async function backupFormat1(path: string, bytes: Buffer): Promise<void> {
  const backup = `${path}.format1.bak`
  try {
    const handle = await open(backup, 'wx', 0o600)
    try { await handle.writeFile(bytes); await handle.sync() }
    finally { await handle.close() }
  } catch (error) {
    if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) {
      throw new Error('pet: format1 backup failed', { cause: error })
    }
  }
  const stat = await lstat(backup)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('pet: unsafe format1 backup')
  if (!(await readFile(backup)).equals(bytes)) throw new Error('pet: format1 backup conflict')
}
