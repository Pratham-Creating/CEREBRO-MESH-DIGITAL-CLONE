import { GoogleGenAI } from '@google/genai';
import path from 'node:path';
import { parseSqlDate } from '../behaviour/behaviour-analyzer.js';
import { normalizeAppName } from '../tracker/app-normalizer.js';

const STATE_LAST_BEHAVIOUR_ID = 'last_consolidated_behaviour_id';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'user', 'using',
  'working', 'work', 'browsing', 'active', 'during', 'window', 'time', 'period',
  'other', 'unknown', 'desktop', 'mozilla', 'firefox', 'chrome', 'visual', 'studio',
  'code', 'file', 'files', 'page', 'http', 'https', 'www', 'com', 'org', 'net',
  'web', 'information', 'lookup', 'digital', 'clone', 'software', 'development',
  'research', 'session', 'downloads', 'problem', 'loading', 'happy', 'data',
  'separate', 'debugging', 'solving', 'following', 'tutorial', 'practicing',
  'completed', 'reviewed', 'navigated', 'content', 'handling', 'handles',
]);

function getTimeOfDayBucket(dateVal) {
  const d = parseSqlDate(dateVal) || new Date(dateVal);
  const hour = d.getHours();
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 22) return 'evening';
  return 'night';
}

function formatDurationShort(ms) {
  const sec = Math.max(1, Math.round((ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hrs = Math.floor(min / 60);
  const rem = min % 60;
  return rem ? `${hrs}h ${rem}m` : `${hrs}h`;
}

function extractKeywordsFromText(text = '') {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9._-]+/)
    .map((token) => token.replace(/^[._-]+|[._-]+$/g, ''))
    .filter((token) => token.length >= 3 && token.length <= 32 && !STOP_WORDS.has(token));
}

function collectTopics(logs) {
  const counts = new Map();
  for (const log of logs) {
    for (const tag of log.tags || []) {
      const cleanRaw = String(tag).trim().toLowerCase();
      const clean = normalizeAppName(cleanRaw) || cleanRaw;
      if (clean.length >= 2 && !STOP_WORDS.has(clean)) {
        counts.set(clean, (counts.get(clean) || 0) + 2);
      }
    }
    for (const file of log.evidence?.filesTouched || []) {
      if (file.path) {
        const base = path.basename(file.path).toLowerCase();
        counts.set(base, (counts.get(base) || 0) + 3);
      }
    }
    for (const kw of extractKeywordsFromText(log.intentOrTask || log.activitySummary)) {
      const normKw = normalizeAppName(kw) || kw;
      counts.set(normKw, (counts.get(normKw) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k)
    .slice(0, 10);
}

function computeImportanceScore(logs, durationMs) {
  let score = 0.2;
  const minutes = durationMs / 60_000;
  score += Math.min(0.35, minutes * 0.03);

  const hasDeepWork = logs.some((l) => l.focusLevel === 'deep_work');
  const hasActive = logs.some((l) => l.focusLevel === 'active');
  if (hasDeepWork) score += 0.25;
  else if (hasActive) score += 0.15;

  const filesCount = logs.reduce((sum, l) => sum + (l.evidence?.filesTouched?.length || 0), 0);
  const keydowns = logs.reduce((sum, l) => sum + (l.evidence?.inputStats?.keydowns || 0), 0);
  if (filesCount > 0) score += 0.15;
  if (keydowns >= 30) score += 0.1;

  return Number(Math.min(1, Math.max(0.1, score)).toFixed(2));
}

/**
 * STAGE 1: Activity Extraction
 * Filters low-signal noise and merges contiguous related behavioural logs into cohesive activities.
 */
export function extractImportantActivities(behaviourLogs = []) {
  const meaningful = behaviourLogs.filter((log) => {
    if (!log) return false;
    if (log.category === 'idle' || log.focusLevel === 'idle') return false;
    const files = log.evidence?.filesTouched?.length || 0;
    const keydowns = log.evidence?.inputStats?.keydowns || 0;
    const clicks = log.evidence?.inputStats?.clicks || 0;
    const mouseMoves = log.evidence?.inputStats?.mouseMoves || 0;
    const switches = log.evidence?.windowSwitches || 0;

    // If evidence is present and shows zero engagement, skip passive/empty log
    if (log.evidence?.inputStats && keydowns === 0 && clicks === 0 && files === 0 && mouseMoves < 5 && switches === 0) {
      return false;
    }
    if ((log.durationMs || 0) < 3000 && files === 0 && keydowns === 0) {
      return false;
    }
    return true;
  });

  if (meaningful.length === 0) return [];

  const groups = [];
  let currentGroup = [meaningful[0]];

  for (let i = 1; i < meaningful.length; i++) {
    const prev = currentGroup[currentGroup.length - 1];
    const curr = meaningful[i];
    const prevEnd = parseSqlDate(prev.endedAt)?.getTime() ?? 0;
    const currStart = parseSqlDate(curr.startedAt)?.getTime() ?? 0;
    const gapMs = currStart - prevEnd;

    const sameCategory = prev.category === curr.category;
    const samePrimaryApp = prev.primaryApp && prev.primaryApp === curr.primaryApp;
    const prevTags = new Set((prev.tags || []).map((t) => String(t).toLowerCase()));
    const sharedTag = (curr.tags || []).some((t) => prevTags.has(String(t).toLowerCase()) && !STOP_WORDS.has(String(t).toLowerCase()));

    if (gapMs <= 5 * 60_000 && (sameCategory || samePrimaryApp || sharedTag)) {
      currentGroup.push(curr);
    } else {
      groups.push(currentGroup);
      currentGroup = [curr];
    }
  }
  groups.push(currentGroup);

  const activities = groups.map((logs) => {
    const startedAt = parseSqlDate(logs[0].startedAt) || new Date();
    const endedAt = parseSqlDate(logs[logs.length - 1].endedAt) || startedAt;
    const durationMs = logs.reduce((sum, l) => sum + Math.max(0, Number(l.durationMs || 0)), 0);

    const appDurations = new Map();
    const categoryCounts = new Map();
    for (const log of logs) {
      const app = normalizeAppName(log.primaryApp) || 'Desktop';
      appDurations.set(app, (appDurations.get(app) || 0) + (log.durationMs || 1));
      categoryCounts.set(log.category, (categoryCounts.get(log.category) || 0) + (log.durationMs || 1));
    }

    const appsUsed = [...new Set(logs.flatMap((l) => l.appsUsed?.length ? l.appsUsed.map((a) => normalizeAppName(a) || a) : (l.primaryApp ? [normalizeAppName(l.primaryApp) || l.primaryApp] : [])))];
    const primaryApp = [...appDurations.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || normalizeAppName(logs[0].primaryApp) || null;
    const category = [...categoryCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || logs[0].category || 'other';
    const focusLevel = logs.some((l) => l.focusLevel === 'deep_work')
      ? 'deep_work'
      : logs.some((l) => l.focusLevel === 'active')
        ? 'active'
        : logs[0].focusLevel || 'active';

    const bestLog = [...logs].sort((a, b) => (b.durationMs || 0) - (a.durationMs || 0))[0];
    const title = (bestLog.intentOrTask || bestLog.activitySummary || `${category} in ${primaryApp || 'Desktop'}`).slice(0, 160);
    const summary = logs.length === 1
      ? logs[0].detailedDescription
      : logs.map((l) => l.activitySummary).filter(Boolean).slice(0, 4).join(' → ');

    return {
      sourceBehaviourIds: logs.map((l) => l.id).filter((id) => id != null),
      startedAt,
      endedAt,
      durationMs: Math.max(durationMs, endedAt.getTime() - startedAt.getTime()),
      title,
      summary,
      category,
      primaryApp,
      appsUsed,
      topics: collectTopics(logs),
      focusLevel,
      importanceScore: computeImportanceScore(logs, durationMs),
    };
  });

  // Merge consecutive duplicate activities with identical title & app within 15 minutes
  const deduped = [];
  for (const act of activities) {
    const prev = deduped[deduped.length - 1];
    if (
      prev &&
      prev.title === act.title &&
      prev.primaryApp === act.primaryApp &&
      act.startedAt.getTime() - prev.endedAt.getTime() <= 15 * 60_000
    ) {
      prev.endedAt = act.endedAt;
      prev.durationMs += act.durationMs;
      prev.sourceBehaviourIds = [...new Set([...prev.sourceBehaviourIds, ...act.sourceBehaviourIds])];
      prev.appsUsed = [...new Set([...prev.appsUsed, ...act.appsUsed])];
      prev.topics = [...new Set([...prev.topics, ...act.topics])].slice(0, 10);
      prev.importanceScore = Math.max(prev.importanceScore, act.importanceScore);
    } else {
      deduped.push(act);
    }
  }
  return deduped;
}

/**
 * STAGE 2: Pattern Detection
 * Identifies recurring activities, time-of-day routines, and multi-step workflows.
 */
export function detectPatterns(allActivities = []) {
  if (allActivities.length === 0) return [];

  const chronological = [...allActivities].sort(
    (a, b) => (parseSqlDate(a.startedAt)?.getTime() ?? 0) - (parseSqlDate(b.startedAt)?.getTime() ?? 0),
  );

  const patterns = [];

  // 1. Time-of-day routines
  const routineBuckets = new Map();
  for (const act of chronological) {
    const tod = getTimeOfDayBucket(act.startedAt);
    const key = `routine:${tod}:${act.category}:${(act.primaryApp || 'any').toLowerCase()}`;
    const bucket = routineBuckets.get(key) || {
      key,
      tod,
      category: act.category,
      app: act.primaryApp || 'Desktop',
      items: [],
    };
    bucket.items.push(act);
    routineBuckets.set(key, bucket);
  }

  for (const bucket of routineBuckets.values()) {
    if (bucket.items.length < 2) continue;
    const count = bucket.items.length;
    const confidence = Number(Math.min(0.95, 0.42 + count * 0.12).toFixed(2));
    const topics = [...new Set(bucket.items.flatMap((i) => i.topics || []))].slice(0, 6);
    patterns.push({
      patternKey: bucket.key,
      patternType: 'routine',
      title: `${bucket.tod[0].toUpperCase() + bucket.tod.slice(1)} ${bucket.category.replace(/_/g, ' ')} in ${bucket.app}`,
      description: `Observed ${count} recurring ${bucket.category.replace(/_/g, ' ')} sessions during ${bucket.tod} hours primarily using ${bucket.app}.`,
      frequencyCount: count,
      confidence,
      timeOfDay: bucket.tod,
      appsInvolved: [bucket.app],
      categoriesInvolved: [bucket.category],
      topics,
      firstSeenAt: bucket.items[0].startedAt,
      lastSeenAt: bucket.items[bucket.items.length - 1].endedAt,
    });
  }

  // 2. Sequential workflows across adjacent activities
  const transitionBuckets = new Map();
  for (let i = 1; i < chronological.length; i++) {
    const prev = chronological[i - 1];
    const curr = chronological[i];
    const gap = (parseSqlDate(curr.startedAt)?.getTime() ?? 0) - (parseSqlDate(prev.endedAt)?.getTime() ?? 0);
    if (gap > 30 * 60_000) continue;
    if (prev.category === curr.category && prev.primaryApp === curr.primaryApp) continue;

    const key = `workflow:${prev.category}->${curr.category}`;
    const bucket = transitionBuckets.get(key) || {
      key,
      fromCat: prev.category,
      toCat: curr.category,
      apps: new Set(),
      items: [],
    };
    if (prev.primaryApp) bucket.apps.add(prev.primaryApp);
    if (curr.primaryApp) bucket.apps.add(curr.primaryApp);
    bucket.items.push({ prev, curr });
    transitionBuckets.set(key, bucket);
  }

  for (const bucket of transitionBuckets.values()) {
    if (bucket.items.length < 2) continue;
    const count = bucket.items.length;
    patterns.push({
      patternKey: bucket.key,
      patternType: 'workflow',
      title: `${bucket.fromCat.replace(/_/g, ' ')} → ${bucket.toCat.replace(/_/g, ' ')} workflow`,
      description: `Frequently transitions from ${bucket.fromCat.replace(/_/g, ' ')} to ${bucket.toCat.replace(/_/g, ' ')} (${count} occurrences across ${[...bucket.apps].join(', ') || 'desktop apps'}).`,
      frequencyCount: count,
      confidence: Number(Math.min(0.95, 0.45 + count * 0.12).toFixed(2)),
      timeOfDay: null,
      appsInvolved: [...bucket.apps],
      categoriesInvolved: [bucket.fromCat, bucket.toCat],
      topics: [...new Set(bucket.items.flatMap((x) => [...(x.prev.topics || []), ...(x.curr.topics || [])]))].slice(0, 6),
      firstSeenAt: bucket.items[0].prev.startedAt,
      lastSeenAt: bucket.items[bucket.items.length - 1].curr.endedAt,
    });
  }

  // 3. Recurring task/topic themes
  const topicBuckets = new Map();
  for (const act of chronological) {
    for (const topic of (act.topics || []).slice(0, 4)) {
      if (topic.length < 3) continue;
      const key = `theme:${topic}`;
      const bucket = topicBuckets.get(key) || { key, topic, items: [], apps: new Set(), cats: new Set() };
      bucket.items.push(act);
      if (act.primaryApp) bucket.apps.add(act.primaryApp);
      bucket.cats.add(act.category);
      topicBuckets.set(key, bucket);
    }
  }

  for (const bucket of topicBuckets.values()) {
    if (bucket.items.length < 2) continue;
    const count = bucket.items.length;
    patterns.push({
      patternKey: bucket.key,
      patternType: 'recurring_activity',
      title: `Recurring work on "${bucket.topic}"`,
      description: `Returned to "${bucket.topic}" across ${count} separate activity episodes using ${[...bucket.apps].join(', ') || 'various apps'}.`,
      frequencyCount: count,
      confidence: Number(Math.min(0.92, 0.4 + count * 0.1).toFixed(2)),
      timeOfDay: null,
      appsInvolved: [...bucket.apps],
      categoriesInvolved: [...bucket.cats],
      topics: [bucket.topic],
      firstSeenAt: bucket.items[0].startedAt,
      lastSeenAt: bucket.items[bucket.items.length - 1].endedAt,
    });
  }

  return patterns;
}

/**
 * STAGE 3: Preference Extraction
 * Learns frequently demonstrated tool, schedule, work-style, and topic preferences.
 */
export function extractPreferences(allActivities = []) {
  if (allActivities.length === 0) return [];
  const preferences = [];

  // 1. Tool preferences per category
  const catApps = new Map();
  for (const act of allActivities) {
    if (!act.primaryApp) continue;
    const map = catApps.get(act.category) || new Map();
    const prev = map.get(act.primaryApp) || { count: 0, durationMs: 0, lastAt: act.endedAt };
    prev.count += 1;
    prev.durationMs += Number(act.durationMs || 0);
    if (String(act.endedAt) > String(prev.lastAt)) prev.lastAt = act.endedAt;
    map.set(act.primaryApp, prev);
    catApps.set(act.category, map);
  }

  for (const [category, appsMap] of catApps.entries()) {
    const entries = [...appsMap.entries()].sort((a, b) => b[1].count - a[1].count || b[1].durationMs - a[1].durationMs);
    const totalCount = entries.reduce((s, [, v]) => s + v.count, 0);
    const [topApp, topStats] = entries[0];
    if (topStats.count >= 2 || (entries.length === 1 && topStats.durationMs >= 30_000)) {
      const share = topStats.count / Math.max(1, totalCount);
      preferences.push({
        preferenceKey: `tool:${category}:${topApp.toLowerCase()}`,
        dimension: 'tool_preference',
        statement: `Prefers ${topApp} for ${category.replace(/_/g, ' ')} (${Math.round(share * 100)}% of sessions)`,
        preferredValue: topApp,
        category,
        evidenceCount: topStats.count,
        confidence: Number(Math.min(0.96, 0.45 + share * 0.35 + Math.min(0.2, topStats.count * 0.04)).toFixed(2)),
        metadata: { share: Number(share.toFixed(2)), durationMs: topStats.durationMs },
        lastReinforcedAt: topStats.lastAt,
      });
    }
  }

  // 2. Peak focus schedule preference
  const todFocus = new Map();
  for (const act of allActivities) {
    if (act.focusLevel !== 'deep_work' && act.focusLevel !== 'active') continue;
    const tod = getTimeOfDayBucket(act.startedAt);
    const prev = todFocus.get(tod) || { count: 0, durationMs: 0, deepCount: 0, lastAt: act.endedAt };
    prev.count += 1;
    prev.durationMs += Number(act.durationMs || 0);
    if (act.focusLevel === 'deep_work') prev.deepCount += 1;
    if (String(act.endedAt) > String(prev.lastAt)) prev.lastAt = act.endedAt;
    todFocus.set(tod, prev);
  }

  if (todFocus.size > 0) {
    const sortedTod = [...todFocus.entries()].sort((a, b) => (b[1].deepCount * 2 + b[1].count) - (a[1].deepCount * 2 + a[1].count));
    const [bestTod, stats] = sortedTod[0];
    if (stats.count >= 2) {
      preferences.push({
        preferenceKey: `schedule:peak:${bestTod}`,
        dimension: 'schedule_preference',
        statement: `Demonstrates strongest focus during ${bestTod} hours (${stats.count} focused sessions)`,
        preferredValue: bestTod,
        category: null,
        evidenceCount: stats.count,
        confidence: Number(Math.min(0.92, 0.45 + stats.count * 0.09).toFixed(2)),
        metadata: { deepWorkSessions: stats.deepCount, durationMs: stats.durationMs },
        lastReinforcedAt: stats.lastAt,
      });
    }
  }

  // 3. Work style preference
  const deepCount = allActivities.filter((a) => a.focusLevel === 'deep_work').length;
  const fragmentedCount = allActivities.filter((a) => a.focusLevel === 'fragmented').length;
  if (deepCount >= 2 && deepCount >= fragmentedCount) {
    preferences.push({
      preferenceKey: 'style:sustained_deep_work',
      dimension: 'work_style',
      statement: `Favors sustained deep-work blocks (${deepCount} deep focus episodes recorded)`,
      preferredValue: 'deep_work',
      category: null,
      evidenceCount: deepCount,
      confidence: Number(Math.min(0.9, 0.5 + deepCount * 0.08).toFixed(2)),
      metadata: { deepCount, fragmentedCount },
      lastReinforcedAt: allActivities[allActivities.length - 1].endedAt,
    });
  }

  // 4. Topic / tech affinity
  const topicCounts = new Map();
  for (const act of allActivities) {
    for (const topic of act.topics || []) {
      const prev = topicCounts.get(topic) || { count: 0, lastAt: act.endedAt };
      prev.count += 1;
      if (String(act.endedAt) > String(prev.lastAt)) prev.lastAt = act.endedAt;
      topicCounts.set(topic, prev);
    }
  }
  for (const [topic, stats] of [...topicCounts.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 5)) {
    if (stats.count < 2) continue;
    preferences.push({
      preferenceKey: `topic:${topic}`,
      dimension: 'topic_affinity',
      statement: `Frequently works with "${topic}" (${stats.count} activities)`,
      preferredValue: topic,
      category: null,
      evidenceCount: stats.count,
      confidence: Number(Math.min(0.9, 0.42 + stats.count * 0.09).toFixed(2)),
      metadata: { topic },
      lastReinforcedAt: stats.lastAt,
    });
  }

  return preferences;
}

function buildHeuristicExperience(activity, sourceLogs = []) {
  const files = [...new Set(sourceLogs.flatMap((l) => (l.evidence?.filesTouched || []).map((f) => `${path.basename(f.path)} (${f.action})`)))];
  const titles = [...new Set(sourceLogs.flatMap((l) => (l.evidence?.windowTitles || []).map((w) => w.title).filter(Boolean)))];
  const keydowns = sourceLogs.reduce((s, l) => s + (l.evidence?.inputStats?.keydowns || 0), 0);
  const clicks = sourceLogs.reduce((s, l) => s + (l.evidence?.inputStats?.clicks || 0), 0);

  const durationText = formatDurationShort(activity.durationMs);
  const appsText = activity.appsUsed?.length ? activity.appsUsed.join(', ') : (activity.primaryApp || 'Desktop');

  const contextSummary = `Worked in ${appsText} (${activity.category.replace(/_/g, ' ')}) for ${durationText}${titles.length ? ` on ${titles.slice(0, 2).join('; ')}` : ''}.`;

  const approachParts = [];
  if (keydowns > 0 || clicks > 0) {
    approachParts.push(`Actively engaged with ${keydowns} keystrokes and ${clicks} clicks across ${appsText}`);
  } else {
    approachParts.push(`Reviewed and navigated content in ${appsText}`);
  }
  if (files.length > 0) {
    approachParts.push(`directly working on ${files.slice(0, 4).join(', ')}`);
  }
  const approach = `${approachParts.join(', ')}.`;

  let status = 'completed';
  let outcome;
  if (files.length > 0) {
    outcome = `Updated/created ${files.length} file${files.length === 1 ? '' : 's'} (${files.slice(0, 3).join(', ')}) during a ${activity.focusLevel.replace(/_/g, ' ')} session.`;
  } else if (activity.category === 'browsing_research') {
    status = 'exploratory';
    outcome = `Completed ${durationText} research and reference review session in ${activity.primaryApp || 'browser'}.`;
  } else if (activity.focusLevel === 'fragmented') {
    status = 'interrupted';
    outcome = `Handled multi-app context switches across ${appsText} over ${durationText}.`;
  } else {
    outcome = `Sustained ${activity.focusLevel.replace(/_/g, ' ')} execution in ${activity.primaryApp || 'desktop'} for ${durationText}.`;
  }

  return {
    activityId: activity.id,
    taskTitle: activity.title,
    contextSummary,
    approach,
    outcome,
    status,
    lessonsOrNotes: activity.topics?.length ? `Key topics: ${activity.topics.slice(0, 5).join(', ')}` : null,
    category: activity.category,
    primaryApp: activity.primaryApp,
    appsUsed: activity.appsUsed,
    topics: activity.topics,
    importanceScore: activity.importanceScore,
    occurredAt: activity.startedAt,
    endedAt: activity.endedAt,
    durationMs: activity.durationMs,
    analysisSource: 'heuristic',
  };
}

/**
 * STAGE 4: Experience Memory
 * Remembers previous tasks, approaches, and outcomes for extracted activities.
 */
export async function buildExperienceMemories(newActivities, sourceLogsById, { apiKey = null, model = 'gemini-2.5-flash', generateFn = null, logger = console } = {}) {
  const results = [];

  for (const activity of newActivities) {
    const sourceLogs = (activity.sourceBehaviourIds || []).map((id) => sourceLogsById.get(id)).filter(Boolean);
    const heuristic = buildHeuristicExperience(activity, sourceLogs);

    if ((apiKey || generateFn) && activity.importanceScore >= 0.35) {
      try {
        const prompt = `Convert this extracted user activity into a concise structured Experience Memory (task, approach, outcome).
Activity Title: ${activity.title}
Summary: ${activity.summary}
Category: ${activity.category}
Apps: ${activity.appsUsed.join(', ')}
Duration: ${formatDurationShort(activity.durationMs)}
Topics: ${activity.topics.join(', ')}
Heuristic Context: ${heuristic.contextSummary}
Heuristic Approach: ${heuristic.approach}

Return ONLY valid JSON:
{
  "taskTitle": "Short clear task name",
  "contextSummary": "1 sentence situation/context",
  "approach": "1-2 sentences explaining how the user approached the task",
  "outcome": "1-2 sentences describing the observed outcome",
  "status": "completed|in_progress|exploratory|interrupted",
  "lessonsOrNotes": "Short takeaway or artifacts produced"
}`;
        let raw;
        if (generateFn) {
          raw = await generateFn({ model, contents: [{ text: prompt }] });
        } else {
          const ai = new GoogleGenAI({ apiKey: apiKey.trim() });
          const res = await ai.models.generateContent({ model, contents: [{ text: prompt }] });
          raw = res.text;
        }
        const cleaned = String(raw || '').replace(/```json\s*|```/gi, '').trim();
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start !== -1 && end > start) {
          const parsed = JSON.parse(cleaned.slice(start, end + 1));
          if (parsed.taskTitle && parsed.approach && parsed.outcome) {
            results.push({
              ...heuristic,
              taskTitle: String(parsed.taskTitle).slice(0, 180),
              contextSummary: String(parsed.contextSummary || heuristic.contextSummary),
              approach: String(parsed.approach),
              outcome: String(parsed.outcome),
              status: ['completed', 'in_progress', 'exploratory', 'interrupted'].includes(parsed.status)
                ? parsed.status
                : heuristic.status,
              lessonsOrNotes: parsed.lessonsOrNotes ? String(parsed.lessonsOrNotes) : heuristic.lessonsOrNotes,
              analysisSource: 'gemini',
            });
            continue;
          }
        }
      } catch (err) {
        logger.warn?.('Experience Memory Gemini enrichment failed, using heuristic:', err.message);
      }
    }

    results.push(heuristic);
  }

  return results;
}

/**
 * STAGE 5: Relationship Mapping
 * Connects related activities and experiences across different timelines, plus links to patterns and preferences.
 */
export function mapMemoryRelationships(newExperiences = [], allExperiences = [], patterns = [], preferences = []) {
  const edges = [];

  for (const exp of newExperiences) {
    const expTopics = new Set((exp.topics || []).map((t) => t.toLowerCase()));
    const expStart = parseSqlDate(exp.occurredAt)?.getTime() ?? 0;

    for (const other of allExperiences) {
      if (other.id === exp.id) continue;
      const otherTopics = new Set((other.topics || []).map((t) => t.toLowerCase()));
      const sharedTopics = [...expTopics].filter((t) => otherTopics.has(t));
      const unionSize = new Set([...expTopics, ...otherTopics]).size;
      const jaccard = unionSize > 0 ? sharedTopics.length / unionSize : 0;

      const otherStart = parseSqlDate(other.occurredAt)?.getTime() ?? 0;
      const otherEnd = parseSqlDate(other.endedAt)?.getTime() ?? otherStart;
      const isEarlier = otherStart < expStart;

      // 1. Continues task across timelines
      if (sharedTopics.length >= 2 || (sharedTopics.length >= 1 && jaccard >= 0.3)) {
        const [src, dst] = isEarlier ? [other, exp] : [exp, other];
        edges.push({
          edgeKey: `continues:${src.id}->${dst.id}`,
          sourceType: 'experience',
          sourceId: src.id,
          targetType: 'experience',
          targetId: dst.id,
          relationType: 'continues_task',
          strength: Number(Math.min(0.98, 0.45 + jaccard * 0.5).toFixed(2)),
          reason: `Shared project/topics across timelines: ${sharedTopics.slice(0, 4).join(', ')}`,
        });
      } else if (exp.category === other.category && exp.primaryApp && exp.primaryApp === other.primaryApp) {
        // 2. Similar approach
        const [src, dst] = isEarlier ? [other, exp] : [exp, other];
        edges.push({
          edgeKey: `similar:${src.id}->${dst.id}`,
          sourceType: 'experience',
          sourceId: src.id,
          targetType: 'experience',
          targetId: dst.id,
          relationType: 'similar_approach',
          strength: 0.55,
          reason: `Both used ${exp.primaryApp} for ${exp.category.replace(/_/g, ' ')}`,
        });
      }

      // 3. Temporal sequence (within 30 minutes)
      if (isEarlier) {
        const gapMs = expStart - otherEnd;
        if (gapMs >= 0 && gapMs <= 30 * 60_000) {
          edges.push({
            edgeKey: `seq:${other.id}->${exp.id}`,
            sourceType: 'experience',
            sourceId: other.id,
            targetType: 'experience',
            targetId: exp.id,
            relationType: 'follows_sequence',
            strength: Number(Math.max(0.4, 0.9 - gapMs / (30 * 60_000) * 0.5).toFixed(2)),
            reason: `Followed within ${formatDurationShort(gapMs)} in timeline`,
          });
        }
      }
    }

    // 4. Link experience -> detected patterns
    const expTod = getTimeOfDayBucket(exp.occurredAt);
    for (const pat of patterns) {
      if (!pat.id) continue;
      const matchesCat = (pat.categoriesInvolved || []).includes(exp.category);
      const matchesApp = exp.primaryApp && (pat.appsInvolved || []).includes(exp.primaryApp);
      const matchesTopic = (pat.topics || []).some((t) => expTopics.has(t.toLowerCase()));
      const matchesTod = !pat.timeOfDay || pat.timeOfDay === expTod;

      if ((matchesCat && matchesApp && matchesTod) || matchesTopic) {
        edges.push({
          edgeKey: `pat:${exp.id}->${pat.id}`,
          sourceType: 'experience',
          sourceId: exp.id,
          targetType: 'pattern',
          targetId: pat.id,
          relationType: 'exemplifies_pattern',
          strength: pat.confidence || 0.6,
          reason: `Matches ${pat.patternType}: ${pat.title}`,
        });
      }
    }

    // 5. Link experience -> learned preferences
    for (const pref of preferences) {
      if (!pref.id) continue;
      const matchesTool = pref.dimension === 'tool_preference' && pref.category === exp.category && pref.preferredValue === exp.primaryApp;
      const matchesSchedule = pref.dimension === 'schedule_preference' && pref.preferredValue === expTod;
      const matchesTopic = pref.dimension === 'topic_affinity' && expTopics.has(String(pref.preferredValue || '').toLowerCase());

      if (matchesTool || matchesSchedule || matchesTopic) {
        edges.push({
          edgeKey: `pref:${exp.id}->${pref.id}`,
          sourceType: 'experience',
          sourceId: exp.id,
          targetType: 'preference',
          targetId: pref.id,
          relationType: 'demonstrates_preference',
          strength: pref.confidence || 0.6,
          reason: pref.statement,
        });
      }
    }
  }

  return edges;
}

/**
 * Orchestrates Stages 1 -> 5 sequentially, converting behavioural logs into consolidated memories.
 */
export class MemoryConsolidator {
  constructor({
    behaviourRepository,
    memoryRepository,
    apiKey = null,
    model = 'gemini-2.5-flash',
    intervalMs = 120_000,
    generateFn = null,
    logger = console,
  }) {
    this.behaviourRepository = behaviourRepository;
    this.memoryRepository = memoryRepository;
    this.apiKey = apiKey;
    this.model = model;
    this.intervalMs = Math.max(Number(intervalMs) || 120_000, 15_000);
    this.generateFn = generateFn;
    this.logger = logger;
    this.timer = null;
    this.running = false;
    this.consolidating = false;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => {
      this.consolidate().catch((err) => this.logger.error('MemoryConsolidator tick failed:', err.message));
    }, this.intervalMs);
  }

  async stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      await this.consolidate();
    } catch (err) {
      this.logger.error('MemoryConsolidator final flush failed:', err.message);
    }
  }

  async consolidate() {
    if (this.consolidating) return { skipped: true };
    this.consolidating = true;

    try {
      const lastIdStr = await this.memoryRepository.getState(STATE_LAST_BEHAVIOUR_ID);
      const lastId = Number(lastIdStr || 0);
      const newBehaviours = await this.behaviourRepository.listBehavioursAfterId(lastId, 500);

      if (newBehaviours.length === 0) {
        return {
          processedBehaviours: 0,
          extractedActivities: 0,
          patternsUpserted: 0,
          preferencesUpserted: 0,
          experiencesCreated: 0,
          relationshipsMapped: 0,
        };
      }

      const maxBehaviourId = newBehaviours[newBehaviours.length - 1].id;
      const sourceLogsById = new Map(newBehaviours.map((b) => [b.id, b]));

      // Stage 1: Activity Extraction
      const extractedDrafts = extractImportantActivities(newBehaviours);
      const savedActivities = [];
      for (const act of extractedDrafts) {
        const id = await this.memoryRepository.recordExtractedActivity(act);
        savedActivities.push({ id, ...act });
      }

      const allActivities = await this.memoryRepository.listExtractedActivities({ limit: 500 });

      // Stage 2: Pattern Detection
      const detectedPatterns = detectPatterns(allActivities);
      const savedPatterns = [];
      for (const pat of detectedPatterns) {
        const id = await this.memoryRepository.upsertPattern(pat);
        savedPatterns.push({ id, ...pat });
      }

      // Stage 3: Preference Extraction
      const extractedPrefs = extractPreferences(allActivities);
      const savedPrefs = [];
      for (const pref of extractedPrefs) {
        const id = await this.memoryRepository.upsertPreference(pref);
        savedPrefs.push({ id, ...pref });
      }

      // Stage 4: Experience Memory
      const experienceDrafts = await buildExperienceMemories(savedActivities, sourceLogsById, {
        apiKey: this.apiKey,
        model: this.model,
        generateFn: this.generateFn,
        logger: this.logger,
      });
      const newExperiences = [];
      for (const exp of experienceDrafts) {
        const id = await this.memoryRepository.recordExperienceMemory(exp);
        newExperiences.push({ id, ...exp });
      }

      // Stage 5: Relationship Mapping
      const allExperiences = await this.memoryRepository.listExperiences({ limit: 500 });
      const allPatterns = savedPatterns.length ? savedPatterns : await this.memoryRepository.listPatterns({ limit: 200 });
      const allPrefs = savedPrefs.length ? savedPrefs : await this.memoryRepository.listPreferences({ limit: 200 });
      const relationships = mapMemoryRelationships(newExperiences, allExperiences, allPatterns, allPrefs);
      for (const rel of relationships) {
        await this.memoryRepository.upsertRelationship(rel);
      }

      await this.memoryRepository.setState(STATE_LAST_BEHAVIOUR_ID, maxBehaviourId);

      return {
        processedBehaviours: newBehaviours.length,
        extractedActivities: savedActivities.length,
        patternsUpserted: savedPatterns.length,
        preferencesUpserted: savedPrefs.length,
        experiencesCreated: newExperiences.length,
        relationshipsMapped: relationships.length,
      };
    } finally {
      this.consolidating = false;
    }
  }
}
