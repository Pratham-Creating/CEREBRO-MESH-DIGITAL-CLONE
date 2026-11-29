CREATE TABLE IF NOT EXISTS behaviour_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  primary_app TEXT NULL,
  apps_used TEXT NULL,
  category TEXT NOT NULL,
  activity_summary TEXT NOT NULL,
  detailed_description TEXT NOT NULL,
  intent_or_task TEXT NULL,
  focus_level TEXT NOT NULL,
  tags TEXT NULL,
  evidence TEXT NULL,
  analysis_source TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_behaviour_started ON behaviour_logs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_behaviour_ended ON behaviour_logs(ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_behaviour_category ON behaviour_logs(category, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_behaviour_app ON behaviour_logs(primary_app, started_at DESC);

CREATE TABLE IF NOT EXISTS analysis_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
