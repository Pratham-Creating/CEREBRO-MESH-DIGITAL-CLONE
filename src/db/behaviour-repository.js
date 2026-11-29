import { sqlDate } from './repository.js';

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeBehaviourRow(row) {
  if (!row) return null;
  return {
    ...row,
    appsUsed: parseJson(row.appsUsed, []),
    tags: parseJson(row.tags, []),
    evidence: parseJson(row.evidence, {}),
  };
}

/**
 * Repository for the separate behavioural database (`behavioural_tracker.db`).
 */
export function createBehaviourRepository(db) {
  return {
    async recordBehaviour(entry) {
      const startedAt = sqlDate(entry.startedAt);
      const endedAt = sqlDate(entry.endedAt);
      const durationMs = Math.max(
        0,
        Number.isFinite(entry.durationMs)
          ? Math.round(entry.durationMs)
          : new Date(entry.endedAt).getTime() - new Date(entry.startedAt).getTime(),
      );
      const createdAt = sqlDate(entry.createdAt || new Date());

      const [result] = await db.execute(
        `INSERT INTO behaviour_logs (
          started_at, ended_at, duration_ms, primary_app, apps_used,
          category, activity_summary, detailed_description, intent_or_task,
          focus_level, tags, evidence, analysis_source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          startedAt,
          endedAt,
          durationMs,
          entry.primaryApp ?? null,
          JSON.stringify(entry.appsUsed || []),
          entry.category || 'other',
          entry.activitySummary,
          entry.detailedDescription,
          entry.intentOrTask ?? null,
          entry.focusLevel || 'active',
          JSON.stringify(entry.tags || []),
          JSON.stringify(entry.evidence || {}),
          entry.analysisSource || 'heuristic',
          createdAt,
        ],
      );
      return result.insertId;
    },

    async listBehaviours({ limit = 100, category, from, to, search } = {}) {
      const conditions = [];
      const values = [];

      if (category) {
        conditions.push('category = ?');
        values.push(category);
      }
      if (from) {
        conditions.push('ended_at >= ?');
        values.push(from.includes('T') ? sqlDate(from) : from);
      }
      if (to) {
        conditions.push('started_at <= ?');
        values.push(to.includes('T') ? sqlDate(to) : to);
      }
      if (search) {
        conditions.push(
          '(activity_summary LIKE ? OR detailed_description LIKE ? OR intent_or_task LIKE ? OR primary_app LIKE ? OR tags LIKE ?)',
        );
        const pattern = `%${search}%`;
        values.push(pattern, pattern, pattern, pattern, pattern);
      }

      values.push(Math.min(Math.max(Number(limit) || 100, 1), 1000));
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const [rows] = await db.execute(
        `SELECT id, started_at AS startedAt, ended_at AS endedAt, duration_ms AS durationMs,
                primary_app AS primaryApp, apps_used AS appsUsed, category,
                activity_summary AS activitySummary, detailed_description AS detailedDescription,
                intent_or_task AS intentOrTask, focus_level AS focusLevel, tags,
                evidence, analysis_source AS analysisSource, created_at AS createdAt
         FROM behaviour_logs ${where}
         ORDER BY started_at DESC
         LIMIT ?`,
        values,
      );
      return rows.map(normalizeBehaviourRow);
    },

    async listBehavioursAfterId(afterId = 0, limit = 500) {
      const [rows] = await db.execute(
        `SELECT id, started_at AS startedAt, ended_at AS endedAt, duration_ms AS durationMs,
                primary_app AS primaryApp, apps_used AS appsUsed, category,
                activity_summary AS activitySummary, detailed_description AS detailedDescription,
                intent_or_task AS intentOrTask, focus_level AS focusLevel, tags,
                evidence, analysis_source AS analysisSource, created_at AS createdAt
         FROM behaviour_logs
         WHERE id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [Number(afterId) || 0, Math.min(Math.max(Number(limit) || 500, 1), 2000)],
      );
      return rows.map(normalizeBehaviourRow);
    },

    async getBehaviourSummary({ from, to } = {}) {
      const conditions = [];
      const values = [];
      if (from) {
        conditions.push('ended_at >= ?');
        values.push(from.includes('T') ? sqlDate(from) : from);
      }
      if (to) {
        conditions.push('started_at <= ?');
        values.push(to.includes('T') ? sqlDate(to) : to);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

      const [totalsRows] = await db.execute(
        `SELECT COUNT(*) AS totalEntries, COALESCE(SUM(duration_ms), 0) AS totalDurationMs
         FROM behaviour_logs ${where}`,
        values,
      );
      const [byCategory] = await db.execute(
        `SELECT category, COUNT(*) AS count, COALESCE(SUM(duration_ms), 0) AS durationMs
         FROM behaviour_logs ${where}
         GROUP BY category
         ORDER BY durationMs DESC`,
        values,
      );
      const [byFocusLevel] = await db.execute(
        `SELECT focus_level AS focusLevel, COUNT(*) AS count, COALESCE(SUM(duration_ms), 0) AS durationMs
         FROM behaviour_logs ${where}
         GROUP BY focus_level
         ORDER BY durationMs DESC`,
        values,
      );
      const [byApp] = await db.execute(
        `SELECT COALESCE(primary_app, 'Unknown') AS primaryApp, COUNT(*) AS count,
                COALESCE(SUM(duration_ms), 0) AS durationMs
         FROM behaviour_logs ${where}
         GROUP BY primary_app
         ORDER BY durationMs DESC
         LIMIT 10`,
        values,
      );

      return {
        totalEntries: Number(totalsRows[0]?.totalEntries || 0),
        totalDurationMs: Number(totalsRows[0]?.totalDurationMs || 0),
        byCategory,
        byFocusLevel,
        byApp,
      };
    },

    async getLatestBehaviour() {
      const [rows] = await db.execute(
        `SELECT id, started_at AS startedAt, ended_at AS endedAt, duration_ms AS durationMs,
                primary_app AS primaryApp, apps_used AS appsUsed, category,
                activity_summary AS activitySummary, detailed_description AS detailedDescription,
                intent_or_task AS intentOrTask, focus_level AS focusLevel, tags,
                evidence, analysis_source AS analysisSource, created_at AS createdAt
         FROM behaviour_logs
         ORDER BY ended_at DESC
         LIMIT 1`,
      );
      return normalizeBehaviourRow(rows[0] || null);
    },

    async getCheckpoint(key) {
      const [rows] = await db.execute(
        `SELECT value FROM analysis_state WHERE key = ?`,
        [key],
      );
      return rows[0]?.value ?? null;
    },

    async setCheckpoint(key, value) {
      await db.execute(
        `INSERT INTO analysis_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [key, String(value), sqlDate(new Date())],
      );
    },
  };
}
