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

function normalizeActivity(row) {
  if (!row) return null;
  return {
    ...row,
    sourceBehaviourIds: parseJson(row.sourceBehaviourIds, []),
    appsUsed: parseJson(row.appsUsed, []),
    topics: parseJson(row.topics, []),
  };
}

function normalizePattern(row) {
  if (!row) return null;
  return {
    ...row,
    appsInvolved: parseJson(row.appsInvolved, []),
    categoriesInvolved: parseJson(row.categoriesInvolved, []),
    topics: parseJson(row.topics, []),
  };
}

function normalizePreference(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata, {}),
  };
}

function normalizeExperience(row) {
  if (!row) return null;
  return {
    ...row,
    appsUsed: parseJson(row.appsUsed, []),
    topics: parseJson(row.topics, []),
  };
}

/**
 * Repository for CEREBRO's accumulated long-term memory database (`cerebro_memory.db`).
 */
export function createMemoryRepository(db) {
  return {
    async recordExtractedActivity(activity) {
      const nowSql = sqlDate(new Date());
      const [result] = await db.execute(
        `INSERT INTO extracted_activities (
          source_behaviour_ids, started_at, ended_at, duration_ms, title, summary,
          category, primary_app, apps_used, topics, focus_level, importance_score, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          JSON.stringify(activity.sourceBehaviourIds || []),
          sqlDate(activity.startedAt),
          sqlDate(activity.endedAt),
          Math.max(0, Math.round(activity.durationMs || 0)),
          activity.title,
          activity.summary,
          activity.category || 'other',
          activity.primaryApp ?? null,
          JSON.stringify(activity.appsUsed || []),
          JSON.stringify(activity.topics || []),
          activity.focusLevel || 'active',
          Number(activity.importanceScore ?? 0.5),
          nowSql,
        ],
      );
      return result.insertId;
    },

    async listExtractedActivities({ limit = 200, category } = {}) {
      const where = category ? 'WHERE category = ?' : '';
      const params = category ? [category, Math.min(Number(limit) || 200, 1000)] : [Math.min(Number(limit) || 200, 1000)];
      const [rows] = await db.execute(
        `SELECT id, source_behaviour_ids AS sourceBehaviourIds, started_at AS startedAt,
                ended_at AS endedAt, duration_ms AS durationMs, title, summary, category,
                primary_app AS primaryApp, apps_used AS appsUsed, topics,
                focus_level AS focusLevel, importance_score AS importanceScore, created_at AS createdAt
         FROM extracted_activities ${where}
         ORDER BY started_at DESC
         LIMIT ?`,
        params,
      );
      return rows.map(normalizeActivity);
    },

    async upsertPattern(pattern) {
      const nowSql = sqlDate(new Date());
      await db.execute(
        `INSERT INTO memory_patterns (
          pattern_key, pattern_type, title, description, frequency_count, confidence,
          time_of_day, apps_involved, categories_involved, topics,
          first_seen_at, last_seen_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pattern_key) DO UPDATE SET
          title = excluded.title,
          description = excluded.description,
          frequency_count = excluded.frequency_count,
          confidence = excluded.confidence,
          apps_involved = excluded.apps_involved,
          categories_involved = excluded.categories_involved,
          topics = excluded.topics,
          last_seen_at = excluded.last_seen_at,
          updated_at = excluded.updated_at`,
        [
          pattern.patternKey,
          pattern.patternType,
          pattern.title,
          pattern.description,
          Number(pattern.frequencyCount || 1),
          Number(pattern.confidence ?? 0.5),
          pattern.timeOfDay ?? null,
          JSON.stringify(pattern.appsInvolved || []),
          JSON.stringify(pattern.categoriesInvolved || []),
          JSON.stringify(pattern.topics || []),
          sqlDate(pattern.firstSeenAt),
          sqlDate(pattern.lastSeenAt),
          nowSql,
        ],
      );
      const [rows] = await db.execute(
        `SELECT id FROM memory_patterns WHERE pattern_key = ?`,
        [pattern.patternKey],
      );
      return rows[0]?.id;
    },

    async listPatterns({ limit = 100, type } = {}) {
      const where = type ? 'WHERE pattern_type = ?' : '';
      const params = type ? [type, Math.min(Number(limit) || 100, 500)] : [Math.min(Number(limit) || 100, 500)];
      const [rows] = await db.execute(
        `SELECT id, pattern_key AS patternKey, pattern_type AS patternType, title, description,
                frequency_count AS frequencyCount, confidence, time_of_day AS timeOfDay,
                apps_involved AS appsInvolved, categories_involved AS categoriesInvolved, topics,
                first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt, updated_at AS updatedAt
         FROM memory_patterns ${where}
         ORDER BY confidence DESC, frequency_count DESC
         LIMIT ?`,
        params,
      );
      return rows.map(normalizePattern);
    },

    async upsertPreference(pref) {
      const nowSql = sqlDate(new Date());
      await db.execute(
        `INSERT INTO memory_preferences (
          preference_key, dimension, statement, preferred_value, category,
          evidence_count, confidence, metadata, last_reinforced_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(preference_key) DO UPDATE SET
          statement = excluded.statement,
          preferred_value = excluded.preferred_value,
          evidence_count = excluded.evidence_count,
          confidence = excluded.confidence,
          metadata = excluded.metadata,
          last_reinforced_at = excluded.last_reinforced_at,
          updated_at = excluded.updated_at`,
        [
          pref.preferenceKey,
          pref.dimension,
          pref.statement,
          pref.preferredValue ?? null,
          pref.category ?? null,
          Number(pref.evidenceCount || 1),
          Number(pref.confidence ?? 0.5),
          JSON.stringify(pref.metadata || {}),
          sqlDate(pref.lastReinforcedAt || new Date()),
          nowSql,
        ],
      );
      const [rows] = await db.execute(
        `SELECT id FROM memory_preferences WHERE preference_key = ?`,
        [pref.preferenceKey],
      );
      return rows[0]?.id;
    },

    async listPreferences({ limit = 100, dimension } = {}) {
      const where = dimension ? 'WHERE dimension = ?' : '';
      const params = dimension ? [dimension, Math.min(Number(limit) || 100, 500)] : [Math.min(Number(limit) || 100, 500)];
      const [rows] = await db.execute(
        `SELECT id, preference_key AS preferenceKey, dimension, statement,
                preferred_value AS preferredValue, category, evidence_count AS evidenceCount,
                confidence, metadata, last_reinforced_at AS lastReinforcedAt, updated_at AS updatedAt
         FROM memory_preferences ${where}
         ORDER BY confidence DESC, evidence_count DESC
         LIMIT ?`,
        params,
      );
      return rows.map(normalizePreference);
    },

    async recordExperienceMemory(exp) {
      const nowSql = sqlDate(new Date());
      const [result] = await db.execute(
        `INSERT INTO experience_memories (
          activity_id, task_title, context_summary, approach, outcome, status,
          lessons_or_notes, category, primary_app, apps_used, topics,
          importance_score, occurred_at, ended_at, duration_ms, analysis_source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          exp.activityId ?? null,
          exp.taskTitle,
          exp.contextSummary,
          exp.approach,
          exp.outcome,
          exp.status || 'completed',
          exp.lessonsOrNotes ?? null,
          exp.category || 'other',
          exp.primaryApp ?? null,
          JSON.stringify(exp.appsUsed || []),
          JSON.stringify(exp.topics || []),
          Number(exp.importanceScore ?? 0.5),
          sqlDate(exp.occurredAt),
          sqlDate(exp.endedAt),
          Math.max(0, Math.round(exp.durationMs || 0)),
          exp.analysisSource || 'heuristic',
          nowSql,
        ],
      );
      return result.insertId;
    },

    async listExperiences({ limit = 200, category, status } = {}) {
      const conditions = [];
      const params = [];
      if (category) {
        conditions.push('category = ?');
        params.push(category);
      }
      if (status) {
        conditions.push('status = ?');
        params.push(status);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(Math.min(Number(limit) || 200, 1000));

      const [rows] = await db.execute(
        `SELECT id, activity_id AS activityId, task_title AS taskTitle,
                context_summary AS contextSummary, approach, outcome, status,
                lessons_or_notes AS lessonsOrNotes, category, primary_app AS primaryApp,
                apps_used AS appsUsed, topics, importance_score AS importanceScore,
                occurred_at AS occurredAt, ended_at AS endedAt, duration_ms AS durationMs,
                analysis_source AS analysisSource, created_at AS createdAt
         FROM experience_memories ${where}
         ORDER BY occurred_at DESC
         LIMIT ?`,
        params,
      );
      return rows.map(normalizeExperience);
    },

    async upsertRelationship(rel) {
      const nowSql = sqlDate(new Date());
      await db.execute(
        `INSERT INTO memory_relationships (
          edge_key, source_type, source_id, target_type, target_id,
          relation_type, strength, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(edge_key) DO UPDATE SET
          strength = excluded.strength,
          reason = excluded.reason`,
        [
          rel.edgeKey,
          rel.sourceType,
          Number(rel.sourceId),
          rel.targetType,
          Number(rel.targetId),
          rel.relationType,
          Number(rel.strength ?? 0.5),
          rel.reason,
          nowSql,
        ],
      );
    },

    async listRelationships({ limit = 500, nodeType, nodeId } = {}) {
      const conditions = [];
      const params = [];
      if (nodeType && nodeId != null) {
        conditions.push('((source_type = ? AND source_id = ?) OR (target_type = ? AND target_id = ?))');
        params.push(nodeType, Number(nodeId), nodeType, Number(nodeId));
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(Math.min(Number(limit) || 500, 2000));

      const [rows] = await db.execute(
        `SELECT id, edge_key AS edgeKey, source_type AS sourceType, source_id AS sourceId,
                target_type AS targetType, target_id AS targetId, relation_type AS relationType,
                strength, reason, created_at AS createdAt
         FROM memory_relationships ${where}
         ORDER BY strength DESC, id DESC
         LIMIT ?`,
        params,
      );
      return rows;
    },

    async getMemoryStats() {
      const [[actCount], [patCount], [prefCount], [expCount], [relCount]] = await Promise.all([
        db.execute('SELECT COUNT(*) AS c FROM extracted_activities'),
        db.execute('SELECT COUNT(*) AS c FROM memory_patterns'),
        db.execute('SELECT COUNT(*) AS c FROM memory_preferences'),
        db.execute('SELECT COUNT(*) AS c FROM experience_memories'),
        db.execute('SELECT COUNT(*) AS c FROM memory_relationships'),
      ]);
      return {
        extractedActivities: Number(actCount[0]?.c || 0),
        patterns: Number(patCount[0]?.c || 0),
        preferences: Number(prefCount[0]?.c || 0),
        experiences: Number(expCount[0]?.c || 0),
        relationships: Number(relCount[0]?.c || 0),
      };
    },

    async getState(key) {
      const [rows] = await db.execute('SELECT value FROM memory_state WHERE key = ?', [key]);
      return rows[0]?.value ?? null;
    },

    async setState(key, value) {
      await db.execute(
        `INSERT INTO memory_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [key, String(value), sqlDate(new Date())],
      );
    },
  };
}
