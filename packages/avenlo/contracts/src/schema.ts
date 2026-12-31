/**
 * Avenlo 跨包共享 SQLite 幂等建表 DDL 与后台辅助模型日度预算窗口常量（单一真相源）。
 */

/** 共享 `am_budget` 窗口账本表幂等建表 SQL（供 `avenlo-core.sqlite` 主模式与轻量预算适配器共用）。 */
export const AM_BUDGET_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS am_budget (
  window TEXT PRIMARY KEY,
  granted INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0
);`

/** 共享预算账本与策略代次表完整 DDL（涵盖 `am_state`、`am_budget`、`am_credit` 及初始策略行）。 */
export const AM_BUDGET_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS am_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL DEFAULT 0,
  generation INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO am_state (id, epoch, generation) VALUES (1, 0, 0);${AM_BUDGET_TABLE_SQL}
CREATE TABLE IF NOT EXISTS am_credit (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);`

/** 共享 `memory_tombstones` 零明文墓碑表及其基础查询索引幂等建表 SQL。 */
export const MEMORY_TOMBSTONES_TABLE_SQL = `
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
CREATE INDEX IF NOT EXISTS idx_memory_tombstones_scope ON memory_tombstones(scope_key);`

/** 全站共享后台辅助模型日度 Token 预算窗口前缀（`bg:aux:YYYY-MM-DD`）。 */
export const SHARED_AUX_BUDGET_WINDOW_PREFIX = 'bg:aux'

/** 全站共享后台辅助模型日度调用次数预算窗口前缀（`bg:aux-calls:YYYY-MM-DD`）。 */
export const SHARED_AUX_CALLS_WINDOW_PREFIX = 'bg:aux-calls'

/** 伴侣子配额后台辅助模型日度 Token 预算窗口前缀（`bg:aux-companion:YYYY-MM-DD`）。 */
export const SHARED_AUX_COMPANION_WINDOW_PREFIX = 'bg:aux-companion'

/** 学习助手子配额后台辅助模型日度 Token 预算窗口前缀（`bg:aux-study:YYYY-MM-DD`）。 */
export const SHARED_AUX_STUDY_WINDOW_PREFIX = 'bg:aux-study'

/** 学习助手子配额后台辅助模型日度调用次数窗口前缀（`bg:aux-study-calls:YYYY-MM-DD`）。 */
export const SHARED_AUX_STUDY_CALLS_WINDOW_PREFIX = 'bg:aux-study-calls'

/** 共享 `am_budget` 窗口默认日度 Token 授信额度（150,000）。 */
export const SHARED_AUX_DEFAULT_TOKEN_GRANT = 150_000

/** 学习助手子配额默认日度 Token 上限（25,000，独立于记忆抽取与预压缩池）。 */
export const SHARED_AUX_STUDY_DEFAULT_TOKEN_GRANT = 25_000

/** 学习助手子配额默认日度后台调用次数上限（20 次）。 */
export const SHARED_AUX_STUDY_DEFAULT_CALL_LIMIT = 20

/**
 * 解析 UTC ISO 自然日键（`YYYY-MM-DD`），用于与 `am_budget` 滚动窗口严格对齐。
 * @param nowMs - 可选 Unix 毫秒时间戳，默认取当前系统时间。
 * @returns 形如 `YYYY-MM-DD` 的 UTC 日期键字符串。
 */
export function utcDay(nowMs: number = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10)
}
