import { GoogleGenAI } from '@google/genai';
import path from 'node:path';
import { parseSqlDate } from '../behaviour/behaviour-analyzer.js';
import { normalizeAppName } from '../tracker/app-normalizer.js';

const APP_ALIASES = new Map([
  ['vscode', ['vscode', 'com.microsoft.vscode', 'code-oss', 'visual studio code', 'code.exe', 'code']],
  ['code', ['vscode', 'com.microsoft.vscode', 'code-oss', 'visual studio code', 'code.exe', 'code']],
  ['kitty', ['kitty']],
  ['terminal', ['kitty', 'alacritty', 'wezterm', 'ghostty', 'konsole', 'gnome-terminal', 'powershell', 'terminal', 'wt.exe']],
  ['firefox', ['firefox', 'org.mozilla.firefox']],
  ['chrome', ['chrome', 'chromium', 'google-chrome', 'com.google.chrome']],
  ['chatgpt', ['chatgpt', 'openai']],
  ['youtube', ['youtube']],
  ['slack', ['slack', 'com.slack.slack']],
  ['discord', ['discord', 'com.discordapp.discord']],
  ['antigravity', ['antigravity']],
]);

const QUERY_STOP_WORDS = new Set([
  'what', 'which', 'when', 'where', 'who', 'how', 'did', 'was', 'were', 'are', 'is',
  'the', 'last', 'latest', 'recent', 'recently', 'most', 'previous', 'task', 'tasks', 'thing',
  'things', 'doing', 'done', 'work', 'worked', 'used', 'using', 'spent', 'time',
  'for', 'with', 'about', 'from', 'that', 'this', 'have', 'had', 'tell', 'show',
  'give', 'only', 'exact', 'data', 'all', 'today', 'yesterday', 'week', 'into', 'in', 'on', 'at', 'my', 'i', 'me',
  'file', 'files', 'modify', 'modified', 'edit', 'edited', 'create', 'created', 'delete', 'deleted',
  'pattern', 'patterns', 'routine', 'routines', 'workflow', 'workflows', 'recurring',
  'prefer', 'preference', 'preferences', 'predict', 'prediction', 'predictions',
  'summarize', 'summary', 'explain', 'describe', 'activity', 'activities', 'behaviour', 'behavior',
  'memory', 'memories', 'history', 'list', 'find', 'check', 'remember', 'know', 'happened', 'app', 'apps',
]);

function formatDuration(ms) {
  const sec = Math.max(1, Math.round((ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m ${remSec}s` : `${min}m`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hrs}h ${remMin}m` : `${hrs}h`;
}

function parseQueryIntent(query = '', knownApps = []) {
  const q = String(query || '').toLowerCase();
  const isLatest = /\b(last|latest|most recent|previous|just did|newest)\b/.test(q);
  const timeScope = /\btoday\b/.test(q)
    ? 'today'
    : /\byesterday\b/.test(q)
      ? 'yesterday'
      : /\b(this week|last 7 days|week)\b/.test(q)
        ? 'week'
        : 'all';

  let targetFacet = 'task';
  if (/\b(file|files|edited|modified|created|deleted)\b/.test(q)) targetFacet = 'file';
  else if (/\b(pattern|patterns|routine|routines|habit|habits|workflow)\b/.test(q)) targetFacet = 'pattern';
  else if (/\b(prefer|preference|preferences|favorite|favourite)\b/.test(q)) targetFacet = 'preference';
  else if (/\b(predict|prediction|predictions|accuracy|forecast)\b/.test(q)) targetFacet = 'prediction';
  else if (/\b(how long|duration|time spent|hours|minutes)\b/.test(q)) targetFacet = 'duration';

  const appTerms = new Set();
  for (const [alias, variants] of APP_ALIASES.entries()) {
    if (new RegExp(`\\b${alias}\\b`, 'i').test(q)) {
      for (const v of variants) appTerms.add(v.toLowerCase());
    }
  }
  for (const app of knownApps) {
    const clean = String(app || '').trim().toLowerCase();
    if (clean && clean.length >= 2 && q.includes(clean)) {
      appTerms.add(clean);
    }
  }

  const keywords = q
    .split(/[^a-z0-9._-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !QUERY_STOP_WORDS.has(t) && !appTerms.has(t));

  return {
    isLatest,
    timeScope,
    targetFacet,
    appTerms: [...appTerms],
    keywords,
  };
}

function matchesApp(recordApps = [], titleOrSummary = '', appTerms = []) {
  if (!appTerms.length) return true;
  const expandedApps = recordApps.flatMap((a) => {
    const raw = String(a || '').toLowerCase();
    const norm = normalizeAppName(raw);
    return norm && norm !== raw ? [raw, norm] : [raw];
  });
  const haystack = [
    ...expandedApps,
    String(titleOrSummary || '').toLowerCase(),
  ].join(' ');
  return appTerms.some((term) => haystack.includes(term));
}

function keywordHits(text = '', keywords = []) {
  if (!keywords.length) return 0;
  const lower = String(text).toLowerCase();
  return keywords.filter((kw) => lower.includes(kw)).length;
}

function getTimeBounds(timeScope) {
  if (timeScope === 'all') return {};
  const now = new Date();
  if (timeScope === 'today') {
    const from = new Date(now);
    from.setHours(0, 0, 0, 0);
    return { from: from.toISOString() };
  }
  if (timeScope === 'yesterday') {
    const from = new Date(now);
    from.setDate(from.getDate() - 1);
    from.setHours(0, 0, 0, 0);
    const to = new Date(from);
    to.setHours(23, 59, 59, 999);
    return { from: from.toISOString(), to: to.toISOString() };
  }
  const from = new Date(now);
  from.setDate(from.getDate() - 7);
  return { from: from.toISOString() };
}

export function createPersonalRecallService({
  activityRepository,
  behaviourRepository = null,
  memoryRepository = null,
  predictionRepository = null,
}) {
  /**
   * Build the Brain Map structure representing everything CEREBRO has stored about the user.
   */
  async function getBrainMap() {
    const [
      dashboard,
      sessions,
      fileEvents,
      behaviours,
      behaviourSummary,
      experiences,
      activities,
      patterns,
      preferences,
      relationships,
      memoryStats,
      predictions,
      predictionStats,
    ] = await Promise.all([
      activityRepository.dashboard({}),
      activityRepository.listSessions({ limit: 30 }),
      activityRepository.listEvents({ limit: 40 }),
      behaviourRepository ? behaviourRepository.listBehaviours({ limit: 40 }) : Promise.resolve([]),
      behaviourRepository ? behaviourRepository.getBehaviourSummary({}) : Promise.resolve({ totalEntries: 0, totalDurationMs: 0, byCategory: [] }),
      memoryRepository ? memoryRepository.listExperiences({ limit: 40 }) : Promise.resolve([]),
      memoryRepository ? memoryRepository.listExtractedActivities({ limit: 40 }) : Promise.resolve([]),
      memoryRepository ? memoryRepository.listPatterns({ limit: 30 }) : Promise.resolve([]),
      memoryRepository ? memoryRepository.listPreferences({ limit: 30 }) : Promise.resolve([]),
      memoryRepository ? memoryRepository.listRelationships({ limit: 60 }) : Promise.resolve([]),
      memoryRepository ? memoryRepository.getMemoryStats() : Promise.resolve({}),
      predictionRepository ? predictionRepository.listPredictions({ limit: 20 }) : Promise.resolve([]),
      predictionRepository ? predictionRepository.getPredictionStats() : Promise.resolve({ totalPredictions: 0 }),
    ]);

    const expById = new Map(experiences.map((e) => [e.id, e]));
    const patById = new Map(patterns.map((p) => [p.id, p]));
    const prefById = new Map(preferences.map((p) => [p.id, p]));

    const resolveNodeLabel = (type, id) => {
      if (type === 'experience') return expById.get(id)?.taskTitle || `Experience #${id}`;
      if (type === 'pattern') return patById.get(id)?.title || `Pattern #${id}`;
      if (type === 'preference') return prefById.get(id)?.statement || `Preference #${id}`;
      return `${type} #${id}`;
    };

    const recentFiles = fileEvents
      .filter((e) => e.type?.startsWith('file_') && e.data?.path)
      .slice(0, 12)
      .map((e) => ({
        action: e.type.replace('file_', ''),
        name: path.basename(e.data.path),
        path: e.data.path,
        occurredAt: e.occurredAt,
      }));

    const dedupeLobeItems = (items) => {
      const grouped = new Map();
      for (const item of items) {
        const key = String(item.title || '').trim().toLowerCase();
        if (!key) continue;
        const existing = grouped.get(key);
        if (!existing) {
          grouped.set(key, { ...item, _count: 1 });
        } else {
          existing._count += 1;
        }
      }
      return [...grouped.values()].slice(0, 10).map((it) => {
        const countTag = it._count > 1 ? ` (×${it._count})` : '';
        const { _count, ...rest } = it;
        return { ...rest, title: `${it.title}${countTag}` };
      });
    };

    const lobes = [
      {
        id: 'experiences',
        hemisphere: 'left',
        heading: 'Tasks & Experience Memories',
        subtitle: 'Past tasks, approaches, and outcomes',
        count: memoryStats.experiences ?? experiences.length,
        items: dedupeLobeItems(experiences.map((e) => ({
          title: e.taskTitle,
          meta: `${e.category.replace(/_/g, ' ')} · ${normalizeAppName(e.primaryApp) || 'Desktop'} · ${formatDuration(e.durationMs)}`,
          detail: `${e.approach} Outcome: ${e.outcome}`,
          timestamp: e.occurredAt,
        }))),
      },
      {
        id: 'patterns',
        hemisphere: 'left',
        heading: 'Routines & Workflows',
        subtitle: 'Recurring cross-app workflows & daily habits',
        count: memoryStats.patterns ?? patterns.length,
        items: dedupeLobeItems(patterns.map((p) => ({
          title: p.title,
          meta: `${p.patternType.replace(/_/g, ' ')} · ${p.frequencyCount}x · ${Math.round((p.confidence || 0.5) * 100)}% conf`,
          detail: p.description,
          timestamp: p.lastSeenAt,
        }))),
      },
      {
        id: 'preferences',
        hemisphere: 'left',
        heading: 'User Preferences',
        subtitle: 'Tools, schedules, work style & topic affinities',
        count: memoryStats.preferences ?? preferences.length,
        items: dedupeLobeItems(preferences.map((pref) => ({
          title: pref.statement,
          meta: `${pref.dimension.replace(/_/g, ' ')} · ${pref.evidenceCount} signals · ${Math.round((pref.confidence || 0.5) * 100)}% conf`,
          detail: pref.preferredValue ? `Preferred: ${pref.preferredValue}` : '',
          timestamp: pref.lastReinforcedAt,
        }))),
      },
      {
        id: 'behaviours',
        hemisphere: 'right',
        heading: 'Behavioural Episodes',
        subtitle: 'Cross-window activities & actual time spent',
        count: behaviourSummary.totalEntries ?? behaviours.length,
        items: dedupeLobeItems(behaviours.map((b) => ({
          title: b.activitySummary,
          meta: `${b.category.replace(/_/g, ' ')} · ${(b.appsUsed || []).map((a) => normalizeAppName(a) || a).join(' + ') || normalizeAppName(b.primaryApp) || 'Desktop'} · ${formatDuration(b.durationMs)}`,
          detail: b.detailedDescription,
          timestamp: b.startedAt,
        }))),
      },
      {
        id: 'relationships',
        hemisphere: 'right',
        heading: 'Timeline Connections',
        subtitle: 'Linked experiences across different days & contexts',
        count: memoryStats.relationships ?? relationships.length,
        items: dedupeLobeItems(relationships.map((r) => ({
          title: `${resolveNodeLabel(r.sourceType, r.sourceId)} → ${resolveNodeLabel(r.targetType, r.targetId)}`,
          meta: `${r.relationType.replace(/_/g, ' ')} · strength ${Math.round((r.strength || 0.5) * 100)}%`,
          detail: r.reason,
          timestamp: r.createdAt,
        }))),
      },
      {
        id: 'telemetry',
        hemisphere: 'right',
        heading: 'Tracked Apps, Files & Predictions',
        subtitle: 'Top applications, touched files & prediction accuracy',
        count: (dashboard.apps?.length || 0) + (predictionStats.totalPredictions || 0),
        items: dedupeLobeItems([
          ...(dashboard.apps || []).slice(0, 5).map((a) => ({
            title: `App: ${normalizeAppName(a.appName) || a.appName}`,
            meta: `${a.sessionCount} sessions · ${formatDuration(a.durationMs)} total`,
            detail: 'Raw foreground usage from activity_tracker.db',
            timestamp: null,
          })),
          ...recentFiles.slice(0, 3).map((f) => ({
            title: `File ${f.action}: ${f.name}`,
            meta: f.path,
            detail: 'Captured via file tracker',
            timestamp: f.occurredAt,
          })),
          ...predictions.slice(0, 3).map((p) => ({
            title: `Prediction (${normalizeAppName(p.triggerApp) || p.triggerApp}): ${p.predictedObjective}`,
            meta: `${p.outcomeLabel.replace(/_/g, ' ')}${p.accuracyScore != null ? ` · ${Math.round(p.accuracyScore * 100)}% accuracy` : ''}`,
            detail: p.actualSummary || p.reasoning || '',
            timestamp: p.predictedAt,
          })),
        ]),
      },
    ];

    return {
      centerNode: {
        title: 'CEREBRO Personal Digital Twin',
        subtitle: `${experiences.length} experiences · ${behaviours.length} episodes · ${patterns.length} patterns · ${preferences.length} preferences`,
        stats: {
          appsTracked: dashboard.apps?.length || 0,
          sessionsRecorded: sessions.length,
          behaviourEpisodes: behaviourSummary.totalEntries || 0,
          extractedActivities: memoryStats.extractedActivities ?? activities.length,
          experiences: memoryStats.experiences ?? experiences.length,
          patterns: memoryStats.patterns ?? patterns.length,
          preferences: memoryStats.preferences ?? preferences.length,
          relationships: memoryStats.relationships ?? relationships.length,
          predictions: predictionStats.totalPredictions || 0,
          avgPredictionAccuracy: predictionStats.avgAccuracy,
        },
      },
      lobes,
    };
  }

  /**
   * Retrieve ONLY the exact personal records needed to answer the user's question across all 3 databases.
   */
  async function recall(userQuery, { apiKey = null, model = 'gemini-2.5-flash', generateFn = null } = {}) {
    const dashboard = await activityRepository.dashboard({});
    const knownApps = (dashboard.apps || [])
      .flatMap((a) => [a.appName, normalizeAppName(a.appName)])
      .filter(Boolean);
    const intent = parseQueryIntent(userQuery, knownApps);
    const bounds = getTimeBounds(intent.timeScope);

    const [experiences, behaviours, sessions, events, patterns, preferences, predictions] = await Promise.all([
      memoryRepository ? memoryRepository.listExperiences({ limit: 200 }) : Promise.resolve([]),
      behaviourRepository ? behaviourRepository.listBehaviours({ ...bounds, limit: 200 }) : Promise.resolve([]),
      activityRepository.listSessions({ ...bounds, limit: 200 }),
      intent.targetFacet === 'file' ? activityRepository.listEvents({ ...bounds, limit: 200 }) : Promise.resolve([]),
      intent.targetFacet === 'pattern' && memoryRepository ? memoryRepository.listPatterns({ limit: 100 }) : Promise.resolve([]),
      intent.targetFacet === 'preference' && memoryRepository ? memoryRepository.listPreferences({ limit: 100 }) : Promise.resolve([]),
      intent.targetFacet === 'prediction' && predictionRepository ? predictionRepository.listPredictions({ limit: 100 }) : Promise.resolve([]),
    ]);

    const exactMatches = [];

    if (intent.targetFacet === 'pattern') {
      for (const p of patterns) {
        if (!matchesApp(p.appsInvolved || [], `${p.title} ${p.description}`, intent.appTerms)) continue;
        const hits = keywordHits(`${p.title} ${p.description} ${(p.topics || []).join(' ')}`, intent.keywords);
        if (!intent.keywords.length || hits > 0) {
          exactMatches.push({
            source: 'cerebro_memory.db (memory_patterns)',
            timestamp: p.lastSeenAt,
            score: 10 + hits + (p.confidence || 0),
            summary: `${p.title}: ${p.description}`,
            detail: p,
          });
        }
      }
    } else if (intent.targetFacet === 'preference') {
      for (const pref of preferences) {
        if (!matchesApp([pref.preferredValue], pref.statement, intent.appTerms)) continue;
        const hits = keywordHits(`${pref.statement} ${pref.dimension} ${pref.category || ''}`, intent.keywords);
        if (!intent.keywords.length || hits > 0) {
          exactMatches.push({
            source: 'cerebro_memory.db (memory_preferences)',
            timestamp: pref.lastReinforcedAt,
            score: 10 + hits + (pref.confidence || 0),
            summary: pref.statement,
            detail: pref,
          });
        }
      }
    } else if (intent.targetFacet === 'file') {
      for (const evt of events) {
        if (!evt.type?.startsWith('file_') || !evt.data?.path) continue;
        const hits = keywordHits(evt.data.path, intent.keywords);
        if (!intent.keywords.length || hits > 0) {
          exactMatches.push({
            source: 'activity_tracker.db (activity_events)',
            timestamp: evt.occurredAt,
            score: 10 + hits,
            summary: `${evt.type.replace('file_', '')} ${evt.data.path}`,
            detail: { path: evt.data.path, action: evt.type.replace('file_', ''), occurredAt: evt.occurredAt },
          });
        }
      }
    } else if (intent.targetFacet === 'prediction') {
      for (const pred of predictions) {
        if (!matchesApp([pred.triggerApp, ...(pred.actualApps || [])], pred.predictedObjective, intent.appTerms)) continue;
        exactMatches.push({
          source: 'cerebro_memory.db (behaviour_predictions)',
          timestamp: pred.predictedAt,
          score: 10,
          summary: `Predicted on ${pred.triggerApp}: "${pred.predictedObjective}" (${pred.outcomeLabel})`,
          detail: pred,
        });
      }
    } else if (intent.targetFacet === 'duration') {
      const matchingApps = intent.appTerms.length
        ? (dashboard.apps || []).filter((a) => matchesApp([a.appName], '', intent.appTerms))
        : (dashboard.apps || []).slice(0, 5);
      for (const a of matchingApps) {
        const cleanName = normalizeAppName(a.appName) || a.appName;
        exactMatches.push({
          source: 'activity_tracker.db (window_sessions)',
          timestamp: new Date().toISOString(),
          durationMs: a.durationMs,
          score: 12,
          summary: `Spent ${formatDuration(a.durationMs)} in ${cleanName} across ${a.sessionCount} session${a.sessionCount === 1 ? '' : 's'}.`,
          detail: a,
        });
      }
    }

    // Default / task / fallback across experience_memories -> behaviour_logs -> window_sessions
    if (exactMatches.length === 0 || intent.targetFacet === 'task') {
      for (const exp of experiences) {
        const expApps = [...(exp.appsUsed || []), exp.primaryApp].filter(Boolean);
        const expText = `${exp.taskTitle} ${exp.contextSummary} ${exp.approach} ${exp.outcome} ${(exp.topics || []).join(' ')}`;
        if (!matchesApp(expApps, expText, intent.appTerms)) continue;
        const hits = keywordHits(expText, intent.keywords);
        if (!intent.appTerms.length && intent.keywords.length && hits === 0) continue;
        exactMatches.push({
          source: 'cerebro_memory.db (experience_memories)',
          timestamp: exp.occurredAt,
          endedAt: exp.endedAt,
          durationMs: exp.durationMs,
          app: exp.primaryApp,
          score: (intent.appTerms.length ? 8 : 5) + hits * 2,
          summary: exp.taskTitle,
          detailText: `${exp.approach} Outcome: ${exp.outcome}`,
          detail: exp,
        });
      }

      for (const b of behaviours) {
        const bApps = [...(b.appsUsed || []), b.primaryApp].filter(Boolean);
        const bText = `${b.activitySummary} ${b.detailedDescription} ${b.intentOrTask || ''} ${(b.tags || []).join(' ')}`;
        if (!matchesApp(bApps, bText, intent.appTerms)) continue;
        const hits = keywordHits(bText, intent.keywords);
        if (!intent.appTerms.length && intent.keywords.length && hits === 0) continue;
        exactMatches.push({
          source: 'behavioural_tracker.db (behaviour_logs)',
          timestamp: b.startedAt,
          endedAt: b.endedAt,
          durationMs: b.durationMs,
          app: b.primaryApp,
          score: (intent.appTerms.length ? 7 : 4) + hits * 2,
          summary: b.activitySummary,
          detailText: b.detailedDescription,
          detail: b,
        });
      }

      for (const s of sessions) {
        if (s.windowTitle === '[excluded application]') continue;
        if (!matchesApp([s.appName], s.windowTitle || '', intent.appTerms)) continue;
        const hits = keywordHits(`${s.appName} ${s.windowTitle || ''}`, intent.keywords);
        if (!intent.appTerms.length && intent.keywords.length && hits === 0) continue;
        exactMatches.push({
          source: 'activity_tracker.db (window_sessions)',
          timestamp: s.startedAt,
          endedAt: s.endedAt,
          durationMs: s.durationMs,
          app: s.appName,
          score: (intent.appTerms.length ? 5 : 2) + hits,
          summary: `${s.appName}: ${s.windowTitle || '(no title)'}`,
          detailText: `Active window "${s.windowTitle || 'unknown'}" in ${s.appName}${s.durationMs ? ` for ${formatDuration(s.durationMs)}` : ''}.`,
          detail: s,
        });
      }
    }

    // Sort by recency strictly when asking for "last / latest", otherwise by relevance score then recency
    exactMatches.sort((a, b) => {
      const timeA = parseSqlDate(a.timestamp)?.getTime() ?? 0;
      const timeB = parseSqlDate(b.timestamp)?.getTime() ?? 0;
      if (intent.isLatest) {
        // Prioritize richer semantic records if timestamps belong to the exact same task window (within 10s), otherwise strictly newest
        if (Math.abs(timeB - timeA) <= 10_000 && b.score !== a.score) {
          return b.score - a.score;
        }
        return timeB - timeA;
      }
      if (b.score !== a.score) return b.score - a.score;
      return timeB - timeA;
    });

    const maxResults = intent.isLatest ? 1 : 5;
    const selected = exactMatches.slice(0, maxResults);

    if (selected.length === 0) {
      return {
        query: userQuery,
        intent,
        answer: `No matching personal records were found for "${userQuery}".`,
        records: [],
        databasesSearched: ['cerebro_memory.db', 'behavioural_tracker.db', 'activity_tracker.db'],
      };
    }

    if (apiKey || generateFn) {
      const prompt = `You are CEREBRO Personal Recall.
Answer the user's question directly and concisely using ONLY the exact matched personal record(s) below.
Rules:
- Give ONLY the exact information requested. Do NOT add unrelated memories, patterns, preferences, or extra filler.
- If the user asked for the "last" or "latest" task, report only that single latest task, when it occurred, and what was done.

User question: "${userQuery}"

Exact Matched Records:
${JSON.stringify(selected.map((r) => ({
  source: r.source,
  timestamp: r.timestamp,
  duration: r.durationMs ? formatDuration(r.durationMs) : null,
  summary: r.summary,
  detail: r.detailText || r.summary,
})), null, 2)}`;

      try {
        let text;
        if (generateFn) {
          text = await generateFn({ model, contents: [{ text: prompt }] });
        } else {
          const ai = new GoogleGenAI({ apiKey: apiKey.trim() });
          const res = await ai.models.generateContent({ model, contents: [{ text: prompt }] });
          text = res.text;
        }
        if (text && text.trim()) {
          return {
            query: userQuery,
            intent,
            answer: text.trim(),
            records: selected,
            databasesSearched: ['cerebro_memory.db', 'behavioural_tracker.db', 'activity_tracker.db'],
          };
        }
      } catch {
        // Fall through to deterministic exact formatting
      }
    }

    // Crisp deterministic exact answer (zero unnecessary data)
    let answer;
    if (selected.length === 1) {
      const top = selected[0];
      const dur = top.durationMs ? ` (${formatDuration(top.durationMs)})` : '';
      const when = top.timestamp ? ` at ${top.timestamp}` : '';
      const detailSuffix = top.detailText && top.detailText !== top.summary ? ` — ${top.detailText}` : '';
      answer = `${top.summary}${dur}${when}${detailSuffix}`;
    } else {
      answer = selected
        .map((r) => `• ${r.summary}${r.durationMs ? ` (${formatDuration(r.durationMs)})` : ''}${r.timestamp ? ` — ${r.timestamp}` : ''}`)
        .join('\n');
    }

    return {
      query: userQuery,
      intent,
      answer,
      records: selected,
      databasesSearched: ['cerebro_memory.db', 'behavioural_tracker.db', 'activity_tracker.db'],
    };
  }

  return {
    getBrainMap,
    recall,
  };
}
