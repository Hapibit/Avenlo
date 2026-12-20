/**
 * Shared dense float vector normalization, dot-product, and bounded top-K heap helpers.
 * @module @deepseek-ai/dsh-avenlo-knowledge/src/shared/vector
 */

/**
 * L2-normalize a floating-point vector in place.
 * @param vector - Vector to normalize.
 * @returns Whether the vector has a finite, nonzero length.
 */
export function normalizeVector(vector: Float32Array): boolean {
  let squaredLength = 0
  for (const component of vector) squaredLength += component * component
  const norm = Math.sqrt(squaredLength)
  if (norm <= 0 || !Number.isFinite(norm)) return false
  for (let i = 0; i < vector.length; i += 1) vector[i] = (vector[i] ?? 0) / norm
  return true
}

/**
 * Compute the dot product (cosine similarity) over L2-normalized vectors.
 * @param left - First normalized vector.
 * @param right - Second normalized vector.
 * @returns Cosine similarity, or `0` for mismatched dimensions.
 */
export function cosine(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) return 0
  let dot = 0
  for (let i = 0; i < left.length; i += 1) dot += (left[i] ?? 0) * (right[i] ?? 0)
  return dot
}

/**
 * Compute a 4-way unrolled dot product over L2-normalized `Float32Array` vectors.
 * @param vectors - Contiguous matrix buffer containing document segment vectors.
 * @param offset - Starting float index of the candidate vector inside `vectors`.
 * @param query - Normalized query vector buffer.
 * @param dimensions - Embedding vector dimensionality.
 * @returns Dot product similarity, or `0` when bounds are invalid.
 */
export function dotProduct4Way(
  vectors: Float32Array,
  offset: number,
  query: Float32Array,
  dimensions: number,
): number {
  if (dimensions <= 0 || offset < 0 || offset + dimensions > vectors.length || dimensions > query.length) {
    return 0
  }
  let s0 = 0
  let s1 = 0
  let s2 = 0
  let s3 = 0
  const unrolledEnd = dimensions & ~3
  let d = 0
  for (; d < unrolledEnd; d += 4) {
    const base = offset + d
    s0 += (vectors[base] ?? 0) * (query[d] ?? 0)
    s1 += (vectors[base + 1] ?? 0) * (query[d + 1] ?? 0)
    s2 += (vectors[base + 2] ?? 0) * (query[d + 2] ?? 0)
    s3 += (vectors[base + 3] ?? 0) * (query[d + 3] ?? 0)
  }
  let tail = 0
  for (; d < dimensions; d += 1) {
    tail += (vectors[offset + d] ?? 0) * (query[d] ?? 0)
  }
  return s0 + s1 + s2 + s3 + tail
}

interface ScoredChunkItem {
  chunkId: string
  score: number
}

function isWorseScoredChunk(a: ScoredChunkItem, b: ScoredChunkItem): boolean {
  return a.score < b.score || (a.score === b.score && a.chunkId.localeCompare(b.chunkId) > 0)
}

/**
 * Fixed-capacity min-heap tracking the highest-scoring distinct `chunkId`s in O(K) memory,
 * deduplicating multi-segment chunks by maximum score and preserving `b.score - a.score || a.chunkId.localeCompare(b.chunkId)` tie order.
 */
export class TopKMinHeap {
  private readonly heap: ScoredChunkItem[] = []
  private readonly indexById = new Map<string, number>()

  constructor(readonly capacity: number) {}

  /** Current number of distinct chunks retained in the heap. */
  get size(): number { return this.heap.length }

  /** Minimum positive score currently required to enter a full heap (`0` before capacity is reached). */
  get minThreshold(): number {
    return this.heap.length >= this.capacity ? (this.heap[0]?.score ?? 0) : 0
  }

  /**
   * Insert or upgrade a candidate chunk score while enforcing fixed heap capacity and deterministic tie-breaking.
   * @param chunkId - Stable chunk identifier.
   * @param score - Positive finite similarity score.
   */
  push(chunkId: string, score: number): void {
    if (score <= 0 || !Number.isFinite(score) || this.capacity <= 0) return
    const root = this.heap[0]
    if (this.heap.length >= this.capacity && root !== undefined) {
      if (score < root.score) return
      if (score === root.score) {
        if (!this.indexById.has(chunkId) && chunkId.localeCompare(root.chunkId) < 0) this.replaceRoot(chunkId, score)
        return
      }
    }
    const existingIndex = this.indexById.get(chunkId)
    if (existingIndex !== undefined) {
      const existing = this.heap[existingIndex]
      if (existing !== undefined && score > existing.score) {
        existing.score = score
        this.siftDown(existingIndex)
      }
      return
    }
    if (this.heap.length < this.capacity) {
      const idx = this.heap.length
      this.heap.push({ chunkId, score })
      this.indexById.set(chunkId, idx)
      this.siftUp(idx)
      return
    }
    if (root !== undefined) this.replaceRoot(chunkId, score)
  }

  /**
   * Merge all retained items from this heap into `target`, preserving max-score deduplication.
   * @param target - Destination heap receiving this heap's entries.
   */
  drainInto(target: TopKMinHeap): void {
    for (const item of this.heap) target.push(item.chunkId, item.score)
  }

  /**
   * Materialize retained entries sorted by descending `score` with lexicographical `chunkId` tie-breaking.
   * @returns Sorted descending array of `{ chunkId, score }` pairs.
   */
  toSortedDescending(): Array<{ readonly chunkId: string; readonly score: number }> {
    return this.heap
      .map(item => ({ chunkId: item.chunkId, score: item.score }))
      .sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId))
  }

  private replaceRoot(chunkId: string, score: number): void {
    const root = this.heap[0]
    if (root === undefined) return
    this.indexById.delete(root.chunkId)
    root.chunkId = chunkId
    root.score = score
    this.indexById.set(chunkId, 0)
    this.siftDown(0)
  }

  private siftUp(index: number): void {
    let idx = index
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1
      const current = this.heap[idx]
      const parent = this.heap[parentIdx]
      if (current === undefined || parent === undefined || !isWorseScoredChunk(current, parent)) break
      this.swap(idx, parentIdx)
      idx = parentIdx
    }
  }

  private siftDown(index: number): void {
    let idx = index
    const len = this.heap.length
    while (true) {
      const leftIdx = idx * 2 + 1
      if (leftIdx >= len) break
      const rightIdx = leftIdx + 1
      let worstIdx = leftIdx
      const left = this.heap[leftIdx]
      const right = rightIdx < len ? this.heap[rightIdx] : undefined
      if (left !== undefined && right !== undefined && isWorseScoredChunk(right, left)) worstIdx = rightIdx
      const current = this.heap[idx]
      const worst = this.heap[worstIdx]
      if (current === undefined || worst === undefined || !isWorseScoredChunk(worst, current)) break
      this.swap(idx, worstIdx)
      idx = worstIdx
    }
  }

  private swap(i: number, j: number): void {
    const a = this.heap[i]
    const b = this.heap[j]
    if (a === undefined || b === undefined) return
    this.heap[i] = b
    this.heap[j] = a
    this.indexById.set(b.chunkId, i)
    this.indexById.set(a.chunkId, j)
  }
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

/** Reusable byte/float scratch buffer pair for unaligned Float32 BLOB decoding. */
export interface Float32Scratch {
  readonly bytes: Uint8Array
  readonly floats: Float32Array
}

/** Allocate aligned scratch buffers sized for `dimensions` Float32 elements. */
export function createFloat32Scratch(dimensions: number): Float32Scratch {
  const bytes = new Uint8Array(dimensions * Float32Array.BYTES_PER_ELEMENT)
  return { bytes, floats: new Float32Array(bytes.buffer) }
}

/** L2-normalize and encode `values` into little-endian Float32 bytes (`null` when empty or zero). */
export function encodeFloat32Vector(
  values: readonly number[],
): { readonly vector: Float32Array; readonly bytes: Uint8Array; readonly dimensions: number } | null {
  if (values.length === 0 || values.length > 4096) return null
  const array = Float32Array.from(values)
  if (!normalizeVector(array)) return null
  if (IS_LITTLE_ENDIAN) {
    return { vector: array, bytes: Buffer.from(array.buffer, array.byteOffset, array.byteLength), dimensions: array.length }
  }
  const buffer = Buffer.allocUnsafe(Float32Array.BYTES_PER_ELEMENT * array.length)
  for (const [index, item] of array.entries()) buffer.writeFloatLE(item, index * Float32Array.BYTES_PER_ELEMENT)
  return { vector: array, bytes: buffer, dimensions: array.length }
}

/** Decode a little-endian Float32 SQLite BLOB into `target` starting at `targetOffset`. */
export function decodeBlobIntoFloat32(
  blob: Uint8Array,
  target: Float32Array,
  targetOffset: number,
  dimensions: number,
  scratchBytes: Uint8Array,
  scratchFloats: Float32Array,
): void {
  if (IS_LITTLE_ENDIAN) {
    if ((blob.byteOffset & 3) === 0) {
      target.set(new Float32Array(blob.buffer, blob.byteOffset, dimensions), targetOffset)
      return
    }
    scratchBytes.set(blob)
    target.set(scratchFloats, targetOffset)
    return
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  for (let i = 0; i < dimensions; i += 1) target[targetOffset + i] = view.getFloat32(i * Float32Array.BYTES_PER_ELEMENT, true)
}

/** Compute exact Float32 dot product for a serialized SQLite BLOB without extra allocations when 4-byte aligned. */
export function scoreFloat32Blob(
  blob: Uint8Array,
  queryArray: Float32Array,
  dimensions: number,
  scratch: Float32Scratch,
): number {
  if (IS_LITTLE_ENDIAN && (blob.byteOffset & 3) === 0) {
    return dotProduct4Way(new Float32Array(blob.buffer, blob.byteOffset, dimensions), 0, queryArray, dimensions)
  }
  decodeBlobIntoFloat32(blob, scratch.floats, 0, dimensions, scratch.bytes, scratch.floats)
  return dotProduct4Way(scratch.floats, 0, queryArray, dimensions)
}
