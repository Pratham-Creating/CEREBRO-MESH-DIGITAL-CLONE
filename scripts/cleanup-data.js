import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { normalizeAppName } from '../src/tracker/app-normalizer.js';

function isLoopbackOnly(dataStr) {
  try {
    const parsed = JSON.parse(dataStr);
    const conns = parsed?.connections || [];
    if (conns.length === 0) return true;
    return conns.every((c) => {
      const addr = String(c.remoteAddress || '').toLowerCase();
      return !addr || addr === '127.0.0.1' || addr === '::1' || addr === 'localhost' || addr.startsWith('127.');
    });
  } catch {
    return false;
  }
}

function cleanJsonAppArray(jsonStr) {
  try {
    const arr = JSON.parse(jsonStr);
    if (!Array.isArray(arr)) return jsonStr;
    return JSON.stringify([...new Set(arr.map((a) => normalizeAppName(a) || a))]);
  } catch {
    return jsonStr;
  }
}

if (existsSync('activity_tracker.db')) {
  const act = new Database('activity_tracker.db');
  const sessions = act.prepare('SELECT id, app_name FROM window_sessions').all();
  const updSess = act.prepare('UPDATE window_sessions SET app_name = ? WHERE id = ?');
  for (const s of sessions) {
    const clean = normalizeAppName(s.app_name);
    if (clean && clean !== s.app_name) updSess.run(clean, s.id);
  }

  const events = act.prepare('SELECT id, occurred_at, event_type, app_name, data FROM activity_events ORDER BY id ASC').all();
  const updEvt = act.prepare('UPDATE activity_events SET app_name = ? WHERE id = ?');
  const updEvtData = act.prepare('UPDATE activity_events SET app_name = ?, data = ? WHERE id = ?');
  const delEvt = act.prepare('DELETE FROM activity_events WHERE id = ?');
  let prunedNet = 0;
  let lastNetKey = null;
  for (const e of events) {
    const cleanApp = e.app_name ? (normalizeAppName(e.app_name) || e.app_name) : null;
    if (e.event_type === 'network_activity') {
      let external = [];
      try {
        const conns = JSON.parse(e.data)?.connections || [];
        const uniq = new Map();
        for (const c of conns) {
          const addr = String(c.remoteAddress || '').toLowerCase();
          if (!addr || addr === '127.0.0.1' || addr === '::1' || addr === 'localhost' || addr.startsWith('127.')) continue;
          uniq.set(`${c.remoteAddress}:${c.remotePort || ''}`, { remoteAddress: c.remoteAddress, remotePort: c.remotePort ?? null });
        }
        external = [...uniq.values()];
      } catch {}
      const netKey = `${cleanApp || ''}|${JSON.stringify(external)}`;
      if (external.length === 0 || netKey === lastNetKey) {
        delEvt.run(e.id);
        prunedNet++;
        continue;
      }
      lastNetKey = netKey;
      updEvtData.run(cleanApp, JSON.stringify({ connections: external }), e.id);
      continue;
    }
    if (cleanApp && cleanApp !== e.app_name) updEvt.run(cleanApp, e.id);
  }
  console.log(`activity_tracker.db cleaned: pruned ${prunedNet} loopback network_activity rows`);
  act.close();
}

if (existsSync('behavioural_tracker.db')) {
  const beh = new Database('behavioural_tracker.db');
  const rows = beh.prepare('SELECT id, primary_app, apps_used, activity_summary, detailed_description, intent_or_task, evidence FROM behaviour_logs ORDER BY id ASC').all();
  const updBeh = beh.prepare(`
    UPDATE behaviour_logs
    SET primary_app = ?, apps_used = ?, activity_summary = ?, detailed_description = ?, intent_or_task = ?
    WHERE id = ?
  `);
  const delBeh = beh.prepare('DELETE FROM behaviour_logs WHERE id = ?');
  let prunedBeh = 0;
  let lastSummary = null;
  for (const r of rows) {
    let hasWork = true;
    try {
      const ev = JSON.parse(r.evidence || '{}');
      const inp = ev.inputStats || {};
      const files = ev.filesTouched?.length || 0;
      const switches = ev.windowSwitches || 0;
      if ((inp.keydowns || 0) === 0 && (inp.clicks || 0) === 0 && (inp.mouseMoves || 0) < 5 && files === 0 && switches === 0) {
        hasWork = false;
      }
    } catch {}
    if (!hasWork || (r.activity_summary && r.activity_summary === lastSummary)) {
      delBeh.run(r.id);
      prunedBeh++;
      continue;
    }
    lastSummary = r.activity_summary;
    const replaceText = (t) => (t ? t.replace(/com\.microsoft\.VSCode/gi, 'vscode') : t);
    updBeh.run(
      normalizeAppName(r.primary_app) || r.primary_app,
      cleanJsonAppArray(r.apps_used),
      replaceText(r.activity_summary),
      replaceText(r.detailed_description),
      replaceText(r.intent_or_task),
      r.id,
    );
  }
  console.log(`behavioural_tracker.db cleaned (${rows.length} checked, pruned ${prunedBeh} zero-work/duplicate rows)`);
  beh.close();
}

if (existsSync('cerebro_memory.db')) {
  const mem = new Database('cerebro_memory.db');
  const replaceText = (t) => (t ? t.replace(/com\.microsoft\.VSCode/gi, 'vscode') : t);

  for (const r of mem.prepare('SELECT id, primary_app, apps_used, title, summary FROM extracted_activities').all()) {
    mem.prepare('UPDATE extracted_activities SET primary_app = ?, apps_used = ?, title = ?, summary = ? WHERE id = ?')
      .run(normalizeAppName(r.primary_app) || r.primary_app, cleanJsonAppArray(r.apps_used), replaceText(r.title), replaceText(r.summary), r.id);
  }
  for (const r of mem.prepare('SELECT id, primary_app, apps_used, task_title, context_summary, approach, outcome FROM experience_memories').all()) {
    mem.prepare('UPDATE experience_memories SET primary_app = ?, apps_used = ?, task_title = ?, context_summary = ?, approach = ?, outcome = ? WHERE id = ?')
      .run(normalizeAppName(r.primary_app) || r.primary_app, cleanJsonAppArray(r.apps_used), replaceText(r.task_title), replaceText(r.context_summary), replaceText(r.approach), replaceText(r.outcome), r.id);
  }
  for (const r of mem.prepare('SELECT id, apps_involved, title, description, pattern_key FROM memory_patterns').all()) {
    if (/^theme:(web|information|lookup|digital|clone|problem|loading|happy|com\.microsoft\.vscode|downloads|mozilla)$/.test(r.pattern_key || '')) {
      mem.prepare('DELETE FROM memory_patterns WHERE id = ?').run(r.id);
      continue;
    }
    mem.prepare('UPDATE memory_patterns SET apps_involved = ?, title = ?, description = ? WHERE id = ?')
      .run(cleanJsonAppArray(r.apps_involved), replaceText(r.title), replaceText(r.description), r.id);
  }
  for (const r of mem.prepare('SELECT id, preferred_value, statement FROM memory_preferences').all()) {
    mem.prepare('UPDATE memory_preferences SET preferred_value = ?, statement = ? WHERE id = ?')
      .run(normalizeAppName(r.preferred_value) || r.preferred_value, replaceText(r.statement), r.id);
  }
  for (const r of mem.prepare('SELECT id, trigger_app, previous_app, predicted_objective, predicted_next_apps, actual_apps, actual_summary FROM behaviour_predictions').all()) {
    mem.prepare('UPDATE behaviour_predictions SET trigger_app = ?, previous_app = ?, predicted_objective = ?, predicted_next_apps = ?, actual_apps = ?, actual_summary = ? WHERE id = ?')
      .run(
        normalizeAppName(r.trigger_app) || r.trigger_app,
        r.previous_app ? (normalizeAppName(r.previous_app) || r.previous_app) : null,
        replaceText(r.predicted_objective),
        cleanJsonAppArray(r.predicted_next_apps),
        cleanJsonAppArray(r.actual_apps),
        replaceText(r.actual_summary),
        r.id,
      );
  }
  console.log('cerebro_memory.db cleaned');
  mem.close();
}
