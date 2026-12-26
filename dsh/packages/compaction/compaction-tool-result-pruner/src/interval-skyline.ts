/** Exact single-witness interval skyline for O(log K) stale-read coverage queries. */

/**
 * Exact single-witness interval skyline supporting O(log K) coverage queries and
 * Pareto-frontier updates without merging disjoint or partially overlapping intervals.
 *
 * Maintains bounded non-dominated intervals `(starts[i], ends[i])` in strictly descending
 * `starts` order (`starts[0] > starts[1] > ...`), which implies strictly descending `ends`
 * (`ends[0] > ends[1] > ...`), plus `unboundedStart` for open-ended `[s, Infinity]` witnesses.
 * Because `planStaleReadReplacements` scans reads newest-to-oldest, normal top-to-bottom
 * disjoint reads arrive in strictly decreasing `start` order and append in O(1) via `push`.
 *
 * An interval `[start, end]` is covered by at least one inserted witness if and only if
 * either `start >= unboundedStart` or the first skyline entry with `starts[idx] <= start`
 * satisfies `ends[idx] >= end`.
 */
export class SingleWitnessIntervalSkyline {
  private readonly starts: number[] = []
  private readonly ends: number[] = []
  private unboundedStart = Number.POSITIVE_INFINITY

  /**
   * Current number of non-dominated bounded intervals stored in the skyline.
   * @returns count of stored bounded intervals.
   */
  get size(): number {
    return this.starts.length
  }

  /**
   * Minimum start line among open-ended `[s, Infinity]` witnesses, or `Infinity` when none exist.
   * @returns smallest open-ended witness start line, or `Number.POSITIVE_INFINITY`.
   */
  get minUnboundedStart(): number {
    return this.unboundedStart
  }

  /**
   * Clear all recorded witnesses so the instance can be reused across file buckets.
   * @returns void.
   */
  reset(): void {
    this.starts.length = 0
    this.ends.length = 0
    this.unboundedStart = Number.POSITIVE_INFINITY
  }

  /**
   * Check whether a single previously inserted witness completely covers `[start, end]`.
   * @param start - inclusive 1-based start line of the query interval.
   * @param end - inclusive 1-based end line (or `Infinity`) of the query interval.
   * @returns `true` if and only if some single witness `[ws, we]` satisfies `ws <= start && we >= end`.
   */
  covers(start: number, end: number): boolean {
    if (start >= this.unboundedStart) return true
    if (end === Number.POSITIVE_INFINITY) return false
    const len = this.starts.length
    if (len === 0) return false
    const minStart = this.starts[len - 1]
    if (minStart === undefined || start < minStart) return false
    if (len === 1) {
      const onlyEnd = this.ends[0]
      return onlyEnd !== undefined && onlyEnd >= end
    }
    let lo = 0
    let hi = len
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const midStart = this.starts[mid]
      if (midStart !== undefined && midStart > start) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    const candidateEnd = this.ends[lo]
    return candidateEnd !== undefined && candidateEnd >= end
  }

  /**
   * Insert a witness interval `[start, end]`, discarding it if dominated or pruning any
   * existing skyline entries that it dominates.
   * @param start - inclusive 1-based start line of the witness interval.
   * @param end - inclusive 1-based end line (or `Infinity`) of the witness interval.
   * @returns void.
   */
  insert(start: number, end: number): void {
    if (start >= this.unboundedStart) return
    if (end === Number.POSITIVE_INFINITY) {
      this.unboundedStart = start
      let lo = 0
      let hi = this.starts.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        const midStart = this.starts[mid]
        if (midStart !== undefined && midStart >= start) {
          lo = mid + 1
        } else {
          hi = mid
        }
      }
      if (lo > 0) {
        if (lo === this.starts.length) {
          this.starts.length = 0
          this.ends.length = 0
        } else {
          this.starts.splice(0, lo)
          this.ends.splice(0, lo)
        }
      }
      return
    }

    const len = this.starts.length
    if (len === 0) {
      this.starts.push(start)
      this.ends.push(end)
      return
    }

    const lastStart = this.starts[len - 1]
    const lastEnd = this.ends[len - 1]
    if (lastStart !== undefined && lastEnd !== undefined && start < lastStart && end < lastEnd) {
      this.starts.push(start)
      this.ends.push(end)
      return
    }

    let lo = 0
    let hi = len
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const midStart = this.starts[mid]
      if (midStart !== undefined && midStart > start) {
        lo = mid + 1
      } else {
        hi = mid
      }
    }
    const pos = lo

    if (pos < len) {
      const candidateEnd = this.ends[pos]
      if (candidateEnd !== undefined && candidateEnd >= end) return
    }

    const removeEnd = pos < len && this.starts[pos] === start ? pos + 1 : pos
    let remLo = 0
    let remHi = pos
    while (remLo < remHi) {
      const mid = (remLo + remHi) >>> 1
      const midEnd = this.ends[mid]
      if (midEnd !== undefined && midEnd > end) {
        remLo = mid + 1
      } else {
        remHi = mid
      }
    }
    const removeStart = remLo
    const removeCount = removeEnd - removeStart

    if (removeCount === 1) {
      this.starts[removeStart] = start
      this.ends[removeStart] = end
    } else if (removeCount === 0 && removeStart === len) {
      this.starts.push(start)
      this.ends.push(end)
    } else if (removeEnd === len) {
      this.starts.length = removeStart
      this.ends.length = removeStart
      this.starts.push(start)
      this.ends.push(end)
    } else {
      this.starts.splice(removeStart, removeCount, start)
      this.ends.splice(removeStart, removeCount, end)
    }
  }
}
