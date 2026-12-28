/** 单一 `avenlo-core.sqlite` (`pet_state`) 中持久化的有界宠物集合结构与校验。 */
import { brandString } from '@deepseek-ai/dsh-brand'
import { initialState, object, parseState } from './state.ts'
import type { PetState } from './state.ts'
import type { PetId, PetLimits } from './types.ts'

/** 默认单宠保留的实例身份。 */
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
 * @param value 存储或请求中的实例身份。
 * @returns 受限、非原型键的宠物身份。
 */
export function parsePetId(value: unknown): PetId {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(value)
    || value === '__proto__' || value === 'prototype' || value === 'constructor') throw new Error('pet: invalid pet id')
  return brandString<PetId>(value)
}

/**
 * Create the initial persisted collection with its default pet entry.
 * @returns 含默认身份的全新集合；不会创建素材或运行态。
 */
export function initialCollection(): PetCollectionRead {
  const state: PetCollectionState = { format: 2, revision: 0, pets: { [LEGACY_PET_ID]: initialState() } }
  return { state, rawPets: { ...state.pets } }
}

/**
 * Validate the collection envelope and each pet state before opening storage.
 * @param value 持久化或变更后的集合。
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
  for (const [key, entry] of entries) pets[parsePetId(key)] = parseState(entry, limits)
  return { state: { format: 2, revision: input.revision, pets }, rawPets }
}
