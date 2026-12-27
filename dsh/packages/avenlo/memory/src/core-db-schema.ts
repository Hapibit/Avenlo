/**
 * `avenlo-core.sqlite` 统一权威数据库 DDL 定义：
 * 涵盖共享 `core_meta`、统一因果承诺（`commitments` / `commitment_tombstones`）、
 * Memory 领域表、Runtime 派生索引表、Episodic FTS5 表、Budget 账本表、
 * Companion 领域表及跨领域物理级联触发器、以及 Pet 领域表。
 */
import type { DatabaseSync } from 'node:sqlite'

/** `memories` 软删/失效时级联清理证据并安全标记洞察状态（严禁物理删除 `persona_insights` 行）。 */
const TRG_MEMORIES_CASCADE_UPDATE_NAME = 'trg_memories_cascade_persona_evidence_update'
const TRG_MEMORIES_CASCADE_DELETE_NAME = 'trg_memories_cascade_persona_evidence_delete'

const TRG_MEMORIES_CASCADE_UPDATE_SQL = `CREATE TRIGGER ${TRG_MEMORIES_CASCADE_UPDATE_NAME}
AFTER UPDATE OF status ON memories
WHEN NEW.status IN ('deleted', 'invalidated')
BEGIN
  UPDATE persona_insights
  SET evidence_status = CASE
        WHEN pinned = 0 AND has_memory_evidence = 1 AND NOT EXISTS (
          SELECT 1 FROM persona_insight_evidence e2
          WHERE e2.insight_id = persona_insights.id AND e2.memory_id != NEW.id
        ) THEN 'demoted'
        WHEN evidence_status = 'demoted' THEN 'demoted'
        ELSE 'needs_review'
      END,
      weight = CASE
        WHEN pinned = 0 AND has_memory_evidence = 1 AND NOT EXISTS (
          SELECT 1 FROM persona_insight_evidence e2
          WHERE e2.insight_id = persona_insights.id AND e2.memory_id != NEW.id
        ) AND weight > 0.5 THEN 0.5
        ELSE weight
      END
  WHERE id IN (
    SELECT insight_id FROM persona_insight_evidence WHERE memory_id = NEW.id
  );
  DELETE FROM persona_insight_evidence WHERE memory_id = NEW.id;
END`

const TRG_MEMORIES_CASCADE_DELETE_SQL = `CREATE TRIGGER ${TRG_MEMORIES_CASCADE_DELETE_NAME}
AFTER DELETE ON memories
BEGIN
  UPDATE persona_insights
  SET evidence_status = CASE
        WHEN pinned = 0 AND has_memory_evidence = 1 AND NOT EXISTS (
          SELECT 1 FROM persona_insight_evidence e2
          WHERE e2.insight_id = persona_insights.id AND e2.memory_id != OLD.id
        ) THEN 'demoted'
        WHEN evidence_status = 'demoted' THEN 'demoted'
        ELSE 'needs_review'
      END,
      weight = CASE
        WHEN pinned = 0 AND has_memory_evidence = 1 AND NOT EXISTS (
          SELECT 1 FROM persona_insight_evidence e2
          WHERE e2.insight_id = persona_insights.id AND e2.memory_id != OLD.id
        ) AND weight > 0.5 THEN 0.5
        ELSE weight
      END
  WHERE id IN (
    SELECT insight_id FROM persona_insight_evidence WHERE memory_id = OLD.id
  );
  DELETE FROM persona_insight_evidence WHERE memory_id = OLD.id;
END`

function normalizeTriggerSql(sql: string): string {
  return sql
    .replace(/^CREATE\s+TRIGGER\s+IF\s+NOT\s+EXISTS\s+/iu, 'CREATE TRIGGER ')
    .replace(/;\s*$/u, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

function upgradeMemoriesCascadeTriggers(db: DatabaseSync): void {
  const rows = db.prepare(
    `SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name IN ('${TRG_MEMORIES_CASCADE_UPDATE_NAME}', '${TRG_MEMORIES_CASCADE_DELETE_NAME}')`,
  ).all() as { name?: unknown; sql?: unknown }[]
  const existing = new Map<string, string>()
  for (const row of rows) {
    if (typeof row.name === 'string' && typeof row.sql === 'string') {
      existing.set(row.name, normalizeTriggerSql(row.sql))
    }
  }
  const updateMatches = existing.get(TRG_MEMORIES_CASCADE_UPDATE_NAME) === normalizeTriggerSql(TRG_MEMORIES_CASCADE_UPDATE_SQL)
  const deleteMatches = existing.get(TRG_MEMORIES_CASCADE_DELETE_NAME) === normalizeTriggerSql(TRG_MEMORIES_CASCADE_DELETE_SQL)
  if (updateMatches && deleteMatches) return
  db.exec('SAVEPOINT sp_avenlo_upgrade_triggers')
  try {
    db.exec(`DROP TRIGGER IF EXISTS ${TRG_MEMORIES_CASCADE_UPDATE_NAME};`)
    db.exec(`${TRG_MEMORIES_CASCADE_UPDATE_SQL};`)
    db.exec(`DROP TRIGGER IF EXISTS ${TRG_MEMORIES_CASCADE_DELETE_NAME};`)
    db.exec(`${TRG_MEMORIES_CASCADE_DELETE_SQL};`)
    db.exec('RELEASE SAVEPOINT sp_avenlo_upgrade_triggers')
  } catch (error: unknown) {
    db.exec('ROLLBACK TO SAVEPOINT sp_avenlo_upgrade_triggers; RELEASE SAVEPOINT sp_avenlo_upgrade_triggers;')
    throw error
  }
}

/** Budget 账本与策略代次表 DDL（供 `avenlo-core.sqlite` 主模式与独立注入 `DatabaseSync` 共享）。 */
export const AM_BUDGET_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS am_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO am_state (id, epoch, generation) VALUES (1, 0, 0);
CREATE TABLE IF NOT EXISTS am_budget (
  window TEXT PRIMARY KEY,
  granted INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS am_credit (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);`

/** `avenlo-core.sqlite` 幂等建表、建索引与跨领域级联触发器 DDL。 */
export const AVENLO_CORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS core_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS commitments (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('todo', 'promise', 'prospective')),
  status TEXT NOT NULL CHECK (status IN ('open', 'done', 'cancelled', 'snoozed', 'expired')),
  text TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  source TEXT NOT NULL,
  session_id TEXT,
  workspace_id TEXT,
  due_at INTEGER,
  snooze_until INTEGER,
  last_reminded_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER,
  utterance_started_at INTEGER,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_commitments_kind_status ON commitments(kind, status, due_at);
CREATE INDEX IF NOT EXISTS idx_commitments_norm ON commitments(normalized_key, status);

CREATE TABLE IF NOT EXISTS commitment_tombstones (
  id TEXT PRIMARY KEY,
  commitment_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  text TEXT NOT NULL,
  resolved_at INTEGER NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_commitment_tombstones_norm ON commitment_tombstones(normalized_key, resolved_at DESC);

CREATE TABLE IF NOT EXISTS memory_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  fact_id TEXT,
  status TEXT NOT NULL,
  category TEXT NOT NULL,
  kind TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_id TEXT,
  text TEXT NOT NULL,
  serial_no INTEGER,
  valid_from TEXT,
  valid_to TEXT,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_status_scope ON memories(status, scope_kind, scope_id);
CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at);
CREATE INDEX IF NOT EXISTS idx_memories_fact_id ON memories(fact_id);
CREATE INDEX IF NOT EXISTS idx_memories_status_updated ON memories(status, updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_drafts (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_approvals (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_evolutions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_recent_notes (
  id TEXT PRIMARY KEY,
  scope_kind TEXT NOT NULL,
  scope_id TEXT,
  shared INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_preferences (
  fact_id TEXT PRIMARY KEY,
  updated_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_cues (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_tombstones (
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  category TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  content_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_tombstones_mem ON memory_tombstones(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_tombstones_scope ON memory_tombstones(scope_key);

CREATE TABLE IF NOT EXISTS ripple_alerts (
  id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  source_memory_id TEXT NOT NULL,
  target_memory_id TEXT NOT NULL,
  severity TEXT NOT NULL,
  confidence REAL NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ripple_alerts_scope_created ON ripple_alerts(scope_key, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_ripple_dismissals (
  dismiss_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_ops (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id TEXT NOT NULL,
  commit_seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_ops_commit_seq ON memory_ops(commit_seq);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS node_vectors (
  card_id TEXT NOT NULL,
  revision_hash TEXT NOT NULL,
  model_fingerprint TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector BLOB NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (card_id, model_fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_node_vectors_fp ON node_vectors(model_fingerprint);
CREATE TABLE IF NOT EXISTS entities (
  eid TEXT PRIMARY KEY,
  canonical_key TEXT NOT NULL,
  scope_key TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS entity_aliases (
  alias_norm TEXT NOT NULL,
  eid TEXT NOT NULL,
  origin TEXT NOT NULL,
  PRIMARY KEY (alias_norm, eid)
);
CREATE TABLE IF NOT EXISTS card_entity_edges (
  card_id TEXT NOT NULL,
  eid TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  PRIMARY KEY (card_id, eid)
);
CREATE INDEX IF NOT EXISTS idx_card_entity_eid ON card_entity_edges(eid);
CREATE TABLE IF NOT EXISTS temporal_slots (
  scope_key TEXT NOT NULL,
  slot_key TEXT NOT NULL,
  active_card_id TEXT NOT NULL,
  max_serial INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, slot_key)
);
CREATE TABLE IF NOT EXISTS slot_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  slot_key TEXT NOT NULL,
  value_hash TEXT NOT NULL,
  at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_slot_history_lookup ON slot_history(scope_key, slot_key, id DESC);
CREATE TABLE IF NOT EXISTS card_entity_refs (
  card_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  PRIMARY KEY (card_id, scope_key, entity_key)
);
CREATE INDEX IF NOT EXISTS idx_card_entity_refs_lookup ON card_entity_refs(scope_key, entity_key);
CREATE TABLE IF NOT EXISTS retrieval_stats (
  card_id TEXT PRIMARY KEY,
  retrieval_count INTEGER NOT NULL DEFAULT 0,
  last_retrieved_at TEXT NOT NULL,
  utility_score REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS consolidation_leases (
  scope_key TEXT PRIMARY KEY,
  fencing_token INTEGER NOT NULL,
  owner_pid INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS subagent_proposals (
  proposal_id TEXT PRIMARY KEY,
  root_session_id TEXT NOT NULL,
  subagent_session_id TEXT NOT NULL,
  workspace_id TEXT,
  base_commit_seq INTEGER NOT NULL,
  trust_tier TEXT NOT NULL,
  tainted INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subagent_proposals_root ON subagent_proposals(root_session_id, status);
CREATE TABLE IF NOT EXISTS model_index (
  card_id TEXT PRIMARY KEY,
  revision_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  aliases_json TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  enriched_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS belief_states (
  card_id TEXT PRIMARY KEY,
  belief_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS episodic_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS episodic_events (
  id TEXT PRIMARY KEY,
  occurred_at TEXT NOT NULL,
  occurred_ms INTEGER NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  workspace_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  summary_hash TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  memory_ids_json TEXT NOT NULL DEFAULT '[]',
  scene TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episodic_occurred ON episodic_events(occurred_ms DESC);
CREATE INDEX IF NOT EXISTS idx_episodic_ws_occurred ON episodic_events(workspace_id, occurred_ms DESC);
CREATE INDEX IF NOT EXISTS idx_episodic_session_occurred ON episodic_events(session_id, occurred_ms DESC);
CREATE INDEX IF NOT EXISTS idx_episodic_summary_hash ON episodic_events(summary_hash, occurred_ms DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS episodic_events_fts USING fts5(event_id UNINDEXED, content);
${AM_BUDGET_SCHEMA_SQL}

CREATE TABLE IF NOT EXISTS companion_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS persona_insights (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  source TEXT NOT NULL,
  weight REAL NOT NULL,
  pinned INTEGER NOT NULL,
  enabled INTEGER NOT NULL,
  has_memory_evidence INTEGER NOT NULL DEFAULT 0,
  evidence_status TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS persona_insight_evidence (
  insight_id TEXT NOT NULL REFERENCES persona_insights(id) ON DELETE CASCADE,
  memory_id TEXT NOT NULL,
  PRIMARY KEY (insight_id, memory_id)
);
CREATE INDEX IF NOT EXISTS idx_persona_insight_evidence_mem ON persona_insight_evidence(memory_id);

CREATE TRIGGER IF NOT EXISTS trg_memories_cascade_persona_evidence_update
AFTER UPDATE OF status ON memories
WHEN NEW.status IN ('deleted', 'invalidated')
BEGIN
  UPDATE persona_insights
  SET evidence_status = CASE
        WHEN pinned = 0 AND has_memory_evidence = 1 AND NOT EXISTS (
          SELECT 1 FROM persona_insight_evidence e2
          WHERE e2.insight_id = persona_insights.id AND e2.memory_id != NEW.id
        ) THEN 'demoted'
        WHEN evidence_status = 'demoted' THEN 'demoted'
        ELSE 'needs_review'
      END,
      weight = CASE
        WHEN pinned = 0 AND has_memory_evidence = 1 AND NOT EXISTS (
          SELECT 1 FROM persona_insight_evidence e2
          WHERE e2.insight_id = persona_insights.id AND e2.memory_id != NEW.id
        ) AND weight > 0.5 THEN 0.5
        ELSE weight
      END
  WHERE id IN (
    SELECT insight_id FROM persona_insight_evidence WHERE memory_id = NEW.id
  );
  DELETE FROM persona_insight_evidence WHERE memory_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_memories_cascade_persona_evidence_delete
AFTER DELETE ON memories
BEGIN
  UPDATE persona_insights
  SET evidence_status = CASE
        WHEN pinned = 0 AND has_memory_evidence = 1 AND NOT EXISTS (
          SELECT 1 FROM persona_insight_evidence e2
          WHERE e2.insight_id = persona_insights.id AND e2.memory_id != OLD.id
        ) THEN 'demoted'
        WHEN evidence_status = 'demoted' THEN 'demoted'
        ELSE 'needs_review'
      END,
      weight = CASE
        WHEN pinned = 0 AND has_memory_evidence = 1 AND NOT EXISTS (
          SELECT 1 FROM persona_insight_evidence e2
          WHERE e2.insight_id = persona_insights.id AND e2.memory_id != OLD.id
        ) AND weight > 0.5 THEN 0.5
        ELSE weight
      END
  WHERE id IN (
    SELECT insight_id FROM persona_insight_evidence WHERE memory_id = OLD.id
  );
  DELETE FROM persona_insight_evidence WHERE memory_id = OLD.id;
END;

CREATE TABLE IF NOT EXISTS companion_diary (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_reviews (
  period_key TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_dayplans (
  date TEXT PRIMARY KEY,
  updated_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_rhythm_days (
  day TEXT PRIMARY KEY,
  weekday INTEGER NOT NULL,
  hours_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pet_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  revision INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pet_leases (
  lease_key TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pet_proactive_feedback (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pet_organized_entries (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  source_path TEXT NOT NULL,
  dest_path TEXT NOT NULL,
  category TEXT NOT NULL,
  file_name TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT,
  organized_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  undone_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_pet_organized_at ON pet_organized_entries(organized_at DESC);
CREATE INDEX IF NOT EXISTS idx_pet_organized_status_at ON pet_organized_entries(status, organized_at DESC);
CREATE INDEX IF NOT EXISTS idx_pet_organized_category_at ON pet_organized_entries(category, organized_at DESC);
CREATE INDEX IF NOT EXISTS idx_pet_organized_batch_status ON pet_organized_entries(batch_id, status, organized_at DESC);

CREATE TABLE IF NOT EXISTS token_usage_daily (
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  call_count INTEGER NOT NULL DEFAULT 0,
  estimated INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (day, source, provider, model, estimated)
);
CREATE INDEX IF NOT EXISTS idx_token_usage_daily_day ON token_usage_daily(day DESC);

CREATE TABLE IF NOT EXISTS token_usage_session_cursor (
  session_id TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT -1,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS token_usage_live_events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
);
`

function ensureMemoriesFactIdColumn(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(memories)').all() as { name?: unknown }[]
  if (cols.length === 0) return
  if (!cols.some(col => col.name === 'fact_id')) {
    db.exec('ALTER TABLE memories ADD COLUMN fact_id TEXT;')
  }
}

function backfillMemoriesFactId(db: DatabaseSync): void {
  if (db.prepare('SELECT 1 FROM memories WHERE fact_id IS NULL LIMIT 1').get() !== undefined) {
    db.exec("UPDATE memories SET fact_id = json_extract(payload_json, '$.factId') WHERE fact_id IS NULL;")
  }
}

function upgradeMemoryTombstonesSchema(db: DatabaseSync): void {
  const cols = db.prepare('PRAGMA table_info(memory_tombstones)').all() as { name?: unknown }[]
  if (cols.length === 0) return
  if (!cols.some(col => col.name === 'content_hash')) {
    db.exec('ALTER TABLE memory_tombstones ADD COLUMN content_hash TEXT;')
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_tombstones_hash_scope ON memory_tombstones(content_hash, scope_key);')
}

function dropDeprecatedCardTokensTable(db: DatabaseSync): void {
  db.exec('DROP INDEX IF EXISTS idx_card_tokens_token;')
  db.exec('DROP TABLE IF EXISTS card_tokens;')
}

/**
 * 幂等初始化 `avenlo-core.sqlite` 全部表结构、索引、FTS5 虚拟表与跨领域物理级联触发器。
 * @param db - 已打开的可写 `DatabaseSync` 实例。
 */
export function initAvenloCoreSchema(db: DatabaseSync): void {
  ensureMemoriesFactIdColumn(db)
  db.exec(AVENLO_CORE_SCHEMA_SQL)
  backfillMemoriesFactId(db)
  dropDeprecatedCardTokensTable(db)
  upgradeMemoryTombstonesSchema(db)
  upgradeMemoriesCascadeTriggers(db)
}
