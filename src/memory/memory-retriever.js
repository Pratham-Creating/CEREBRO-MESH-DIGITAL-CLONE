import { parseSqlDate } from '../behaviour/behaviour-analyzer.js';
import { normalizeAppName } from '../tracker/app-normalizer.js';

const SYNONYMS = new Map([
  ['db', ['database', 'sqlite', 'sql', 'schema']],
  ['database', ['db', 'sqlite', 'sql', 'schema']],
  ['bug', ['debug', 'debugging', 'error', 'fix', 'issue']],
  ['debug', ['bug', 'debugging', 'error', 'test']],
  ['code', ['coding', 'programming', 'editor', 'vscode', 'js', 'ts']],
  ['coding', ['code', 'programming', 'development']],
  ['research', ['browsing', 'browsing_research', 'docs', 'documentation', 'reading']],
  ['docs', ['documentation', 'writing_docs', 'readme', 'markdown', 'research']],
  ['chat', ['communication', 'slack', 'discord', 'email', 'teams']],
  ['app', ['application', 'tool', 'software']],
]);

function tokenize(text = '') {
  const base = String(text)
    .toLowerCase()
    .split(/[^a-z0-9._-]+/)
    .map((t) => t.replace(/^[._-]+|[._-]+$/g, ''))
    .filter((t) => t.length >= 2);
  const expanded = new Set(base);
  for (const token of base) {
    const extra = SYNONYMS.get(token);
    if (extra) {
      for (const item of extra) expanded.add(item);
    }
  }
  return [...expanded];
}

function scoreTextMatch(tokens, fields) {
  if (!tokens.length) return 0;
  const corpus = fields.filter(Boolean).join(' ').toLowerCase();
  if (!corpus) return 0;
  let hits = 0;
  for (const token of tokens) {
    if (corpus.includes(token)) hits += 1;
  }
  return hits / tokens.length;
}

/**
 * STAGE 6: Memory Retrieval
 * Retrieves task experiences, connected timeline branches, patterns, and preferences
 * for natural-language queries or current user situations.
 */
export function createMemoryRetriever({ memoryRepository, activityRepository = null }) {
  async function retrieve({ query = '', situation = null, limit = 12 } = {}) {
    const [experiences, patterns, preferences, relationships, stats] = await Promise.all([
      memoryRepository.listExperiences({ limit: 300 }),
      memoryRepository.listPatterns({ limit: 150 }),
      memoryRepository.listPreferences({ limit: 150 }),
      memoryRepository.listRelationships({ limit: 1000 }),
      memoryRepository.getMemoryStats(),
    ]);

    const situationText = situation
      ? [
          situation.appName,
          situation.windowTitle,
          situation.category,
          ...(situation.files || []),
        ].filter(Boolean).join(' ')
      : '';
    const effectiveQuery = [query, situationText].filter(Boolean).join(' ').trim();
    const tokens = tokenize(effectiveQuery);

    const expById = new Map(experiences.map((e) => [e.id, e]));
    const patById = new Map(patterns.map((p) => [p.id, p]));
    const prefById = new Map(preferences.map((p) => [p.id, p]));

    const situationApp = situation?.appName ? normalizeAppName(situation.appName) : null;
    const nowMs = Date.now();
    const scoredExperiences = experiences.map((exp) => {
      const expPrimaryApp = normalizeAppName(exp.primaryApp);
      const expApps = (exp.appsUsed || []).map((a) => normalizeAppName(a) || a);
      const textScore = tokens.length
        ? scoreTextMatch(tokens, [
            exp.taskTitle,
            exp.contextSummary,
            exp.approach,
            exp.outcome,
            exp.lessonsOrNotes,
            exp.category,
            expPrimaryApp,
            ...expApps,
            ...(exp.topics || []),
          ])
        : 0;

      let situationBoost = 0;
      if (situationApp) {
        if (expPrimaryApp === situationApp) situationBoost += 0.45;
        else if (expApps.includes(situationApp)) situationBoost += 0.15;
      }

      const occurredMs = parseSqlDate(exp.occurredAt)?.getTime() ?? nowMs;
      const ageHours = Math.max(0, (nowMs - occurredMs) / 3_600_000);
      const recencyScore = 1 / (1 + ageHours / 48);

      const relevanceScore = tokens.length
        ? Number((textScore * 0.55 + situationBoost + (exp.importanceScore || 0.5) * 0.15 + recencyScore * 0.1).toFixed(3))
        : Number(((exp.importanceScore || 0.5) * 0.4 + situationBoost + recencyScore * 0.4).toFixed(3));

      return { ...exp, textScore, relevanceScore };
    });

    const filteredExperiences = tokens.length
      ? scoredExperiences.filter((e) => e.textScore > 0)
      : scoredExperiences;

    const topExperiences = (filteredExperiences.length > 0 ? filteredExperiences : (tokens.length ? [] : scoredExperiences))
      .sort((a, b) => b.relevanceScore - a.relevanceScore)
      .slice(0, Math.min(Math.max(Number(limit) || 12, 1), 50));

    // Build branch connections from memory_relationships for each retrieved experience
    const branches = topExperiences.map((exp) => {
      const connectedExperiences = [];
      const linkedPatterns = [];
      const linkedPreferences = [];
      const seenExp = new Set([exp.id]);
      const seenPat = new Set();
      const seenPref = new Set();

      for (const rel of relationships) {
        const isSource = rel.sourceType === 'experience' && rel.sourceId === exp.id;
        const isTarget = rel.targetType === 'experience' && rel.targetId === exp.id;
        if (!isSource && !isTarget) continue;

        const otherType = isSource ? rel.targetType : rel.sourceType;
        const otherId = isSource ? rel.targetId : rel.sourceId;

        if (otherType === 'experience' && !seenExp.has(otherId)) {
          const targetExp = expById.get(otherId);
          if (targetExp) {
            seenExp.add(otherId);
            connectedExperiences.push({
              id: targetExp.id,
              taskTitle: targetExp.taskTitle,
              category: targetExp.category,
              primaryApp: targetExp.primaryApp,
              status: targetExp.status,
              occurredAt: targetExp.occurredAt,
              endedAt: targetExp.endedAt,
              durationMs: targetExp.durationMs,
              outcome: targetExp.outcome,
              relationType: rel.relationType,
              direction: isSource ? 'outgoing' : 'incoming',
              strength: rel.strength,
              reason: rel.reason,
            });
          }
        } else if (otherType === 'pattern' && !seenPat.has(otherId)) {
          const pat = patById.get(otherId);
          if (pat) {
            seenPat.add(otherId);
            linkedPatterns.push({
              id: pat.id,
              patternType: pat.patternType,
              title: pat.title,
              confidence: pat.confidence,
              frequencyCount: pat.frequencyCount,
            });
          }
        } else if (otherType === 'preference' && !seenPref.has(otherId)) {
          const pref = prefById.get(otherId);
          if (pref) {
            seenPref.add(otherId);
            linkedPreferences.push({
              id: pref.id,
              dimension: pref.dimension,
              statement: pref.statement,
              confidence: pref.confidence,
            });
          }
        }
      }

      connectedExperiences.sort((a, b) => b.strength - a.strength);

      return {
        ...exp,
        connectedExperiences: connectedExperiences.slice(0, 6),
        linkedPatterns: linkedPatterns.slice(0, 4),
        linkedPreferences: linkedPreferences.slice(0, 4),
      };
    });

    const scoredPatterns = patterns
      .map((p) => ({
        ...p,
        matchScore: tokens.length
          ? scoreTextMatch(tokens, [p.title, p.description, p.patternType, ...(p.appsInvolved || []), ...(p.topics || [])])
          : p.confidence,
      }))
      .filter((p) => !tokens.length || p.matchScore > 0)
      .sort((a, b) => b.matchScore - a.matchScore || b.confidence - a.confidence)
      .slice(0, 12);

    const scoredPreferences = preferences
      .map((p) => ({
        ...p,
        matchScore: tokens.length
          ? scoreTextMatch(tokens, [p.statement, p.dimension, p.preferredValue, p.category])
          : p.confidence,
      }))
      .filter((p) => !tokens.length || p.matchScore > 0)
      .sort((a, b) => b.matchScore - a.matchScore || b.confidence - a.confidence)
      .slice(0, 12);

    return {
      query: effectiveQuery,
      branches,
      patterns: scoredPatterns,
      preferences: scoredPreferences,
      stats: {
        ...stats,
        retrievedBranches: branches.length,
      },
    };
  }

  async function retrieveForCurrentSituation({ limit = 10 } = {}) {
    let situation = null;
    if (activityRepository) {
      const sessions = await activityRepository.listSessions({ limit: 3 });
      const latest = sessions[0];
      if (latest) {
        situation = {
          appName: latest.appName,
          windowTitle: latest.windowTitle === '[excluded application]' ? '' : latest.windowTitle,
        };
      }
    }
    const result = await retrieve({ situation, limit });
    return { situation, ...result };
  }

  return {
    retrieve,
    retrieveForCurrentSituation,
  };
}
