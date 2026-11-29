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

function normalizePrediction(row) {
  if (!row) return null;
  return {
    ...row,
    contextSnapshot: parseJson(row.contextSnapshot, {}),
    retrievedMemoryIds: parseJson(row.retrievedMemoryIds, {}),
    retrievedMemorySummary: parseJson(row.retrievedMemorySummary, {}),
    predictedNextActions: parseJson(row.predictedNextActions, []),
    predictedNextApps: parseJson(row.predictedNextApps, []),
    actualActions: parseJson(row.actualActions, []),
    actualApps: parseJson(row.actualApps, []),
    datasetReady: Boolean(row.datasetReady),
  };
}

const SELECT_COLUMNS = `
  id, predicted_at AS predictedAt, trigger_app AS triggerApp,
  trigger_window_title AS triggerWindowTitle, trigger_process_id AS triggerProcessId,
  previous_app AS previousApp, previous_window_title AS previousWindowTitle,
  time_of_day AS timeOfDay, day_of_week AS dayOfWeek,
  context_snapshot AS contextSnapshot, retrieved_memory_ids AS retrievedMemoryIds,
  retrieved_memory_summary AS retrievedMemorySummary,
  predicted_objective AS predictedObjective, predicted_next_actions AS predictedNextActions,
  predicted_next_apps AS predictedNextApps, predicted_category AS predictedCategory,
  confidence, reasoning, llm_model AS llmModel,
  evaluation_window_ms AS evaluationWindowMs, evaluated_at AS evaluatedAt,
  actual_summary AS actualSummary, actual_actions AS actualActions,
  actual_apps AS actualApps, actual_category AS actualCategory,
  accuracy_score AS accuracyScore, outcome_label AS outcomeLabel,
  prediction_error AS predictionError, error_type AS errorType,
  user_feedback_rating AS userFeedbackRating, user_feedback_label AS userFeedbackLabel,
  user_feedback_note AS userFeedbackNote, feedback_at AS feedbackAt,
  dataset_ready AS datasetReady
`;

/**
 * Repository for behavioural predictions, outcome evaluations, user feedback, and ML dataset rows
 * stored in CEREBRO's memory database (`cerebro_memory.db`).
 */
export function createPredictionRepository(db) {
  return {
    async recordPrediction(pred) {
      const [result] = await db.execute(
        `INSERT INTO behaviour_predictions (
          predicted_at, trigger_app, trigger_window_title, trigger_process_id,
          previous_app, previous_window_title, time_of_day, day_of_week,
          context_snapshot, retrieved_memory_ids, retrieved_memory_summary,
          predicted_objective, predicted_next_actions, predicted_next_apps,
          predicted_category, confidence, reasoning, llm_model,
          evaluation_window_ms, outcome_label, dataset_ready
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0)`,
        [
          sqlDate(pred.predictedAt),
          pred.triggerApp,
          pred.triggerWindowTitle ?? null,
          pred.triggerProcessId ?? null,
          pred.previousApp ?? null,
          pred.previousWindowTitle ?? null,
          pred.timeOfDay,
          Number(pred.dayOfWeek),
          JSON.stringify(pred.contextSnapshot || {}),
          JSON.stringify(pred.retrievedMemoryIds || {}),
          JSON.stringify(pred.retrievedMemorySummary || {}),
          pred.predictedObjective,
          JSON.stringify(pred.predictedNextActions || []),
          JSON.stringify(pred.predictedNextApps || []),
          pred.predictedCategory || 'other',
          Number(pred.confidence ?? 0.5),
          pred.reasoning ?? null,
          pred.llmModel ?? null,
          Math.max(5000, Number(pred.evaluationWindowMs || 60_000)),
        ],
      );
      return result.insertId;
    },

    async getPredictionById(id) {
      const [rows] = await db.execute(
        `SELECT ${SELECT_COLUMNS} FROM behaviour_predictions WHERE id = ?`,
        [Number(id)],
      );
      return normalizePrediction(rows[0] || null);
    },

    async listPredictions({ limit = 50, outcome, app } = {}) {
      const conditions = [];
      const params = [];
      if (outcome) {
        conditions.push('outcome_label = ?');
        params.push(outcome);
      }
      if (app) {
        conditions.push('LOWER(trigger_app) = LOWER(?)');
        params.push(app);
      }
      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      params.push(Math.min(Math.max(Number(limit) || 50, 1), 500));

      const [rows] = await db.execute(
        `SELECT ${SELECT_COLUMNS} FROM behaviour_predictions ${where}
         ORDER BY predicted_at DESC, id DESC
         LIMIT ?`,
        params,
      );
      return rows.map(normalizePrediction);
    },

    async listPendingForEvaluation(beforeDate = new Date()) {
      const [rows] = await db.execute(
        `SELECT ${SELECT_COLUMNS} FROM behaviour_predictions
         WHERE outcome_label = 'pending'
         ORDER BY predicted_at ASC
         LIMIT 50`,
      );
      const nowMs = beforeDate.getTime();
      return rows.map(normalizePrediction).filter((p) => {
        const predMs = new Date(`${p.predictedAt.replace(' ', 'T')}Z`).getTime();
        return nowMs - predMs >= p.evaluationWindowMs;
      });
    },

    async saveEvaluation(id, evaluation) {
      const readyFlag = evaluation.datasetReady === false ? 0 : 1;
      await db.execute(
        `UPDATE behaviour_predictions SET
          evaluated_at = ?,
          actual_summary = ?,
          actual_actions = ?,
          actual_apps = ?,
          actual_category = ?,
          accuracy_score = ?,
          outcome_label = ?,
          prediction_error = ?,
          error_type = ?,
          dataset_ready = ?
         WHERE id = ?`,
        [
          sqlDate(evaluation.evaluatedAt || new Date()),
          evaluation.actualSummary,
          JSON.stringify(evaluation.actualActions || []),
          JSON.stringify(evaluation.actualApps || []),
          evaluation.actualCategory || 'other',
          evaluation.accuracyScore != null ? Number(evaluation.accuracyScore) : null,
          evaluation.outcomeLabel || 'inaccurate',
          evaluation.predictionError ?? null,
          evaluation.errorType || 'none',
          readyFlag,
          Number(id),
        ],
      );
    },

    async saveFeedback(id, { rating, label, note }) {
      await db.execute(
        `UPDATE behaviour_predictions SET
          user_feedback_rating = ?,
          user_feedback_label = ?,
          user_feedback_note = ?,
          feedback_at = ?,
          dataset_ready = 1
         WHERE id = ?`,
        [
          rating != null ? Number(rating) : null,
          label ?? null,
          note ?? null,
          sqlDate(new Date()),
          Number(id),
        ],
      );
      return this.getPredictionById(id);
    },

    async getPredictionStats() {
      const [[totals]] = await db.execute(
        `SELECT
          COUNT(*) AS totalPredictions,
          SUM(CASE WHEN outcome_label = 'pending' THEN 1 ELSE 0 END) AS pendingCount,
          SUM(CASE WHEN outcome_label NOT IN ('pending', 'skipped_idle') THEN 1 ELSE 0 END) AS evaluatedCount,
          SUM(CASE WHEN outcome_label = 'accurate' THEN 1 ELSE 0 END) AS accurateCount,
          SUM(CASE WHEN outcome_label = 'partially_accurate' THEN 1 ELSE 0 END) AS partialCount,
          SUM(CASE WHEN outcome_label = 'inaccurate' THEN 1 ELSE 0 END) AS inaccurateCount,
          SUM(CASE WHEN dataset_ready = 1 THEN 1 ELSE 0 END) AS datasetCount,
          SUM(CASE WHEN user_feedback_rating IS NOT NULL THEN 1 ELSE 0 END) AS feedbackCount,
          AVG(CASE WHEN accuracy_score IS NOT NULL THEN accuracy_score END) AS avgAccuracy
         FROM behaviour_predictions`,
      );
      const [errorBreakdown] = await db.execute(
        `SELECT COALESCE(error_type, 'none') AS errorType, COUNT(*) AS count
         FROM behaviour_predictions
         WHERE outcome_label != 'pending' AND error_type IS NOT NULL AND error_type != 'none'
         GROUP BY error_type
         ORDER BY count DESC`,
      );
      return {
        totalPredictions: Number(totals?.totalPredictions || 0),
        pendingCount: Number(totals?.pendingCount || 0),
        evaluatedCount: Number(totals?.evaluatedCount || 0),
        accurateCount: Number(totals?.accurateCount || 0),
        partialCount: Number(totals?.partialCount || 0),
        inaccurateCount: Number(totals?.inaccurateCount || 0),
        datasetCount: Number(totals?.datasetCount || 0),
        feedbackCount: Number(totals?.feedbackCount || 0),
        avgAccuracy: totals?.avgAccuracy != null ? Number(Number(totals.avgAccuracy).toFixed(3)) : null,
        errorBreakdown,
      };
    },

    async exportDataset({ limit = 1000 } = {}) {
      const [rows] = await db.execute(
        `SELECT ${SELECT_COLUMNS} FROM behaviour_predictions
         WHERE dataset_ready = 1
         ORDER BY predicted_at ASC
         LIMIT ?`,
        [Math.min(Math.max(Number(limit) || 1000, 1), 10000)],
      );

      return rows.map(normalizePrediction).map((p) => ({
        id: p.id,
        timestamp: p.predictedAt,
        features: {
          trigger_app: p.triggerApp,
          trigger_window_title: p.triggerWindowTitle,
          previous_app: p.previousApp,
          previous_window_title: p.previousWindowTitle,
          time_of_day: p.timeOfDay,
          day_of_week: p.dayOfWeek,
          recent_apps: p.contextSnapshot?.recentApps || [],
          recent_files: p.contextSnapshot?.recentFiles || [],
          matched_pattern_keys: p.retrievedMemorySummary?.patternTitles || [],
          matched_preference_keys: p.retrievedMemorySummary?.preferenceStatements || [],
          retrieved_experience_count: (p.retrievedMemoryIds?.experienceIds || []).length,
        },
        prediction: {
          objective: p.predictedObjective,
          next_actions: p.predictedNextActions,
          next_apps: p.predictedNextApps,
          category: p.predictedCategory,
          confidence: p.confidence,
          model: p.llmModel,
        },
        ground_truth: {
          actual_summary: p.actualSummary,
          actual_actions: p.actualActions,
          actual_apps: p.actualApps,
          actual_category: p.actualCategory,
          user_feedback_rating: p.userFeedbackRating,
          user_feedback_label: p.userFeedbackLabel,
          user_feedback_note: p.userFeedbackNote,
        },
        evaluation: {
          accuracy_score: p.accuracyScore,
          outcome_label: p.outcomeLabel,
          error_type: p.errorType,
          prediction_error: p.predictionError,
        },
      }));
    },
  };
}
