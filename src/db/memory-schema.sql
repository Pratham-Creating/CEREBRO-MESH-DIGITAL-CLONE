CREATE TABLE IF NOT EXISTS extracted_activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_behaviour_ids TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  category TEXT NOT NULL,
  primary_app TEXT NULL,
  apps_used TEXT NULL,
  topics TEXT NULL,
  focus_level TEXT NOT NULL,
  importance_score REAL NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_extracted_started ON extracted_activities(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_extracted_category ON extracted_activities(category, started_at DESC);

CREATE TABLE IF NOT EXISTS memory_patterns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern_key TEXT NOT NULL UNIQUE,
  pattern_type TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  frequency_count INTEGER NOT NULL,
  confidence REAL NOT NULL,
  time_of_day TEXT NULL,
  apps_involved TEXT NULL,
  categories_involved TEXT NULL,
  topics TEXT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_patterns_type ON memory_patterns(pattern_type, confidence DESC);

CREATE TABLE IF NOT EXISTS memory_preferences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  preference_key TEXT NOT NULL UNIQUE,
  dimension TEXT NOT NULL,
  statement TEXT NOT NULL,
  preferred_value TEXT NULL,
  category TEXT NULL,
  evidence_count INTEGER NOT NULL,
  confidence REAL NOT NULL,
  metadata TEXT NULL,
  last_reinforced_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_preferences_dim ON memory_preferences(dimension, confidence DESC);

CREATE TABLE IF NOT EXISTS experience_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  activity_id INTEGER NULL,
  task_title TEXT NOT NULL,
  context_summary TEXT NOT NULL,
  approach TEXT NOT NULL,
  outcome TEXT NOT NULL,
  status TEXT NOT NULL,
  lessons_or_notes TEXT NULL,
  category TEXT NOT NULL,
  primary_app TEXT NULL,
  apps_used TEXT NULL,
  topics TEXT NULL,
  importance_score REAL NOT NULL,
  occurred_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  analysis_source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_experience_occurred ON experience_memories(occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_experience_category ON experience_memories(category, occurred_at DESC);

CREATE TABLE IF NOT EXISTS memory_relationships (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  edge_key TEXT NOT NULL UNIQUE,
  source_type TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  target_type TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  relation_type TEXT NOT NULL,
  strength REAL NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rel_source ON memory_relationships(source_type, source_id);
CREATE INDEX IF NOT EXISTS idx_rel_target ON memory_relationships(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_rel_type ON memory_relationships(relation_type, strength DESC);

CREATE TABLE IF NOT EXISTS memory_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS behaviour_predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  predicted_at TEXT NOT NULL,
  trigger_app TEXT NOT NULL,
  trigger_window_title TEXT NULL,
  trigger_process_id INTEGER NULL,
  previous_app TEXT NULL,
  previous_window_title TEXT NULL,
  time_of_day TEXT NOT NULL,
  day_of_week INTEGER NOT NULL,
  context_snapshot TEXT NOT NULL,
  retrieved_memory_ids TEXT NOT NULL,
  retrieved_memory_summary TEXT NULL,
  predicted_objective TEXT NOT NULL,
  predicted_next_actions TEXT NOT NULL,
  predicted_next_apps TEXT NOT NULL,
  predicted_category TEXT NOT NULL,
  confidence REAL NOT NULL,
  reasoning TEXT NULL,
  llm_model TEXT NULL,
  evaluation_window_ms INTEGER NOT NULL,
  evaluated_at TEXT NULL,
  actual_summary TEXT NULL,
  actual_actions TEXT NULL,
  actual_apps TEXT NULL,
  actual_category TEXT NULL,
  accuracy_score REAL NULL,
  outcome_label TEXT NOT NULL DEFAULT 'pending',
  prediction_error TEXT NULL,
  error_type TEXT NULL,
  user_feedback_rating INTEGER NULL,
  user_feedback_label TEXT NULL,
  user_feedback_note TEXT NULL,
  feedback_at TEXT NULL,
  dataset_ready INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_pred_time ON behaviour_predictions(predicted_at DESC);
CREATE INDEX IF NOT EXISTS idx_pred_outcome ON behaviour_predictions(outcome_label, predicted_at DESC);
CREATE INDEX IF NOT EXISTS idx_pred_dataset ON behaviour_predictions(dataset_ready, predicted_at DESC);
CREATE INDEX IF NOT EXISTS idx_pred_app ON behaviour_predictions(trigger_app, predicted_at DESC);
