import { openCompanionCoreDb } from '../../src/core-db-client.ts'

/** Write raw JSON or arbitrary text into `companion_kv` inside `avenlo-core.sqlite` for test seeding or corruption checks. */
export function writeRawKv(dbPath: string, key: string, valueJson: string, now = Date.now()): void {
  const db = openCompanionCoreDb(dbPath)
  try {
    db.writeKvRaw(key, valueJson, now)
  } finally {
    db.close()
  }
}

/** Seed a custom `persona_base` (+ optional `persona_insights`) into `avenlo-core.sqlite`. */
export function seedPersonaKv(
  dbPath: string,
  persona: Record<string, unknown>,
  growth: readonly Record<string, unknown>[] = [],
): void {
  const db = openCompanionCoreDb(dbPath)
  try {
    const now = Date.now()
    db.withImmediateTx((_db, prepare) => {
      const { growth: _ignored, ...baseFields } = persona
      prepare(
        `INSERT INTO companion_kv (key, value_json, updated_at) VALUES ('persona_base', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(JSON.stringify({ format: 1, persona: baseFields }), now)
      prepare('DELETE FROM persona_insights').run()
      const insert = prepare(
        `INSERT INTO persona_insights (
           id, text, source, weight, pinned, enabled, has_memory_evidence, evidence_status, created_at, updated_at, payload_json
         ) VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?)`,
      )
      for (const item of growth) {
        insert.run(
          String(item['id']),
          String(item['text']),
          String(item['source']),
          Number(item['weight'] ?? 1),
          item['pinned'] === true ? 1 : 0,
          item['enabled'] === false ? 0 : 1,
          Number(item['createdAt'] ?? now),
          Number(item['updatedAt'] ?? now),
          JSON.stringify(item),
        )
      }
    })
  } finally {
    db.close()
  }
}

/** Read raw `companion_kv` values for the given keys from `avenlo-core.sqlite`. */
export function readKvSnapshot(dbPath: string, keys: readonly string[]): (string | undefined)[] {
  const db = openCompanionCoreDb(dbPath)
  try {
    return keys.map(key => db.readKvRaw(key))
  } finally {
    db.close()
  }
}
