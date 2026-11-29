import { GoogleGenAI } from '@google/genai';
import path from 'node:path';
import { hasMeaningfulActivity, parseSqlDate, summarizeActivityWindow } from '../behaviour/behaviour-analyzer.js';
import { normalizeAppName } from '../tracker/app-normalizer.js';

const ALLOWED_CATEGORIES = new Set([
  'coding',
  'debugging',
  'browsing_research',
  'writing_docs',
  'communication',
  'design',
  'media_entertainment',
  'system_admin',
  'idle',
  'other',
]);

const ALLOWED_ERROR_TYPES = new Set([
  'none',
  'wrong_objective',
  'wrong_next_app',
  'unexpected_context_switch',
  'insufficient_memory',
  'other',
]);

function getTimeOfDay(date) {
  const h = date.getHours();
  if (h >= 5 && h < 12) return 'morning';
  if (h >= 12 && h < 17) return 'afternoon';
  if (h >= 17 && h < 22) return 'evening';
  return 'night';
}

function inferCategorySimple(appName = '', title = '') {
  const app = String(normalizeAppName(appName) || appName).toLowerCase();
  const win = String(title).toLowerCase();
  if (/debug|error|test|vitest|jest|pytest|bug|fix/.test(win)) return 'debugging';
  if (/vscode|code|cursor|antigravity|windsurf|nvim|vim|kitty|alacritty|wezterm|ghostty|powershell|terminal/.test(app)) return 'coding';
  if (/chatgpt|claude|perplexity|gemini/.test(app + ' ' + win)) return 'coding';
  if (/slack|discord|teams|telegram|gmail|outlook|whatsapp/.test(app) || /slack|discord|gmail|inbox/.test(win)) return 'communication';
  if (/figma|canva|gimp|inkscape|blender/.test(app)) return 'design';
  if (/youtube|netflix|spotify|vlc|mpv|twitch/.test(win) || /spotify|vlc|mpv/.test(app)) return 'media_entertainment';
  if (/obsidian|notion|libreoffice|typora|\.md|\.pdf/.test(app + ' ' + win)) return 'writing_docs';
  if (/firefox|chrome|chromium|brave|edge|zen|safari/.test(app)) return 'browsing_research';
  return 'other';
}

const EVAL_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'using', 'during', 'this', 'that', 'episode', 'window',
  'user', 'primarily', 'spent', 'time', 'breakdown', 'continue', 'perform', 'task',
  'similar', 'minimal', 'keyboard', 'click', 'input', 'detected', 'suggesting',
  'across', 'switches', 'switch', 'movements', 'cursor', 'pointer', 'activity',
]);

function tokenize(text = '') {
  return new Set(
    String(text)
      .toLowerCase()
      .split(/[^a-z0-9._-]+/)
      .filter((w) => w.length >= 3 && !EVAL_STOP_WORDS.has(w)),
  );
}

function parseJsonObject(raw) {
  if (!raw) return null;
  const cleaned = String(raw).replace(/```json\s*|```/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  return JSON.parse(cleaned.slice(start, end + 1));
}

function buildFallbackPrediction(context, retrieved) {
  const branches = retrieved?.branches || [];
  const patterns = retrieved?.patterns || [];
  const preferences = retrieved?.preferences || [];
  const triggerApp = normalizeAppName(context.triggerApp) || context.triggerApp;
  const triggerTitle = context.triggerWindowTitle;
  const inferredCategory = inferCategorySimple(triggerApp, triggerTitle);

  // Only adopt a past experience if it actually matches the opened app or inferred category
  const matchingExp = branches.find(
    (b) => normalizeAppName(b.primaryApp) === triggerApp || b.category === inferredCategory,
  ) || null;
  const category = matchingExp?.category || inferredCategory;

  const nextApps = new Set([triggerApp]);
  for (const pat of patterns) {
    if (pat.patternType === 'workflow' && (pat.appsInvolved || []).some((a) => normalizeAppName(a) === triggerApp)) {
      for (const app of pat.appsInvolved || []) nextApps.add(normalizeAppName(app) || app);
    }
  }
  if (matchingExp) {
    for (const app of matchingExp.appsUsed || []) nextApps.add(normalizeAppName(app) || app);
  }

  const actions = [];
  if (matchingExp) {
    actions.push(`Continue work related to "${matchingExp.taskTitle}" in ${triggerApp}`);
  } else if (triggerTitle) {
    actions.push(`Work on "${triggerTitle.slice(0, 80)}" inside ${triggerApp}`);
  } else {
    actions.push(`Work inside ${triggerApp}`);
  }

  const workflowPattern = patterns.find(
    (p) => p.patternType === 'workflow' && (p.appsInvolved || []).some((a) => normalizeAppName(a) === triggerApp),
  );
  if (workflowPattern) {
    actions.push(`Follow recurring workflow: ${workflowPattern.title}`);
  } else if (context.recentFiles?.length) {
    actions.push(`Inspect or edit recently active file ${path.basename(context.recentFiles[0])}`);
  } else if (category === 'coding' || category === 'debugging') {
    actions.push(`Edit project files or test changes in ${triggerApp}`);
  } else {
    actions.push(`Review content or switch between ${[...nextApps].join(', ')}`);
  }

  if (preferences.length > 0) {
    const relevantPref = preferences.find((p) => p.category === category || normalizeAppName(p.preferredValue) === triggerApp) || preferences[0];
    actions.push(`Apply preference: ${relevantPref.statement}`);
  }

  const objective = matchingExp
    ? `Continue "${matchingExp.taskTitle}" in ${triggerApp}`
    : triggerTitle
      ? `${category.replace(/_/g, ' ')} on "${triggerTitle.slice(0, 80)}" in ${triggerApp}`
      : `${category.replace(/_/g, ' ')} task in ${triggerApp}`;

  const confidence = matchingExp
    ? Number(Math.min(0.85, 0.48 + (matchingExp.relevanceScore || 0.3) * 0.35).toFixed(2))
    : 0.45;

  const reasoning = matchingExp
    ? `Grounded in past ${triggerApp} experience "${matchingExp.taskTitle}" and ${patterns.length} pattern(s).`
    : `Inferred from opened application ${triggerApp}${triggerTitle ? ` ("${triggerTitle.slice(0, 60)}")` : ''} and ${category} context.`;

  return {
    predictedObjective: objective.slice(0, 220),
    predictedNextActions: actions.slice(0, 4),
    predictedNextApps: [...nextApps].slice(0, 5),
    predictedCategory: ALLOWED_CATEGORIES.has(category) ? category : 'other',
    confidence,
    reasoning,
    llmModel: 'memory_heuristic',
  };
}

function evaluateDeterministic(prediction, actual) {
  const predCat = prediction.predictedCategory || 'other';
  const actCat = actual.actualCategory || 'other';
  const catScore = predCat === actCat ? 1 : 0;

  const predApps = new Set((prediction.predictedNextApps || []).map((a) => a.toLowerCase()));
  const actApps = new Set((actual.actualApps || []).map((a) => a.toLowerCase()));
  let appScore = 0;
  if (actApps.size > 0 && predApps.size > 0) {
    const hits = [...actApps].filter((a) => predApps.has(a)).length;
    appScore = hits / Math.max(actApps.size, 1);
  } else if (actApps.has((prediction.triggerApp || '').toLowerCase())) {
    appScore = 1;
  }

  const predTokens = tokenize([prediction.predictedObjective, ...(prediction.predictedNextActions || [])].join(' '));
  const actTokens = tokenize([actual.actualSummary, ...(actual.actualActions || [])].join(' '));
  let tokenOverlap = 0;
  if (predTokens.size > 0 && actTokens.size > 0) {
    const shared = [...predTokens].filter((t) => actTokens.has(t)).length;
    tokenOverlap = Math.min(1, shared / Math.min(predTokens.size, actTokens.size));
  }

  const accuracyScore = Number((catScore * 0.35 + appScore * 0.3 + tokenOverlap * 0.35).toFixed(2));
  let outcomeLabel = 'inaccurate';
  if (accuracyScore >= 0.7) outcomeLabel = 'accurate';
  else if (accuracyScore >= 0.35) outcomeLabel = 'partially_accurate';

  let errorType = 'none';
  let predictionError = null;
  if (outcomeLabel !== 'accurate') {
    if (actApps.size > 0 && appScore === 0) {
      errorType = 'wrong_next_app';
      predictionError = `Expected apps [${[...predApps].join(', ')}], but user switched to [${[...actApps].join(', ')}].`;
    } else if (predCat !== actCat) {
      errorType = 'wrong_objective';
      predictionError = `Predicted ${predCat} ("${prediction.predictedObjective}"), but observed ${actCat} ("${actual.actualSummary}").`;
    } else if ((prediction.retrievedMemoryIds?.experienceIds || []).length === 0) {
      errorType = 'insufficient_memory';
      predictionError = `Partial mismatch due to limited prior memories for ${prediction.triggerApp}.`;
    } else {
      errorType = 'other';
      predictionError = `Action details diverged: observed "${actual.actualSummary}".`;
    }
  }

  return { accuracyScore, outcomeLabel, errorType, predictionError };
}

export class BehaviourPredictor {
  constructor({
    activityRepository,
    behaviourRepository = null,
    memoryRetriever,
    predictionRepository,
    apiKey = null,
    model = 'gemini-2.5-flash',
    cooldownMs = 15_000,
    minActiveDwellMs = 4_000,
    dedupeWindowMs = 120_000,
    evaluationWindowMs = 60_000,
    evalCheckIntervalMs = 30_000,
    generateFn = null,
    logger = console,
  }) {
    this.activityRepository = activityRepository;
    this.behaviourRepository = behaviourRepository;
    this.memoryRetriever = memoryRetriever;
    this.predictionRepository = predictionRepository;
    this.apiKey = apiKey || null;
    this.model = model;
    this.cooldownMs = Math.max(Number(cooldownMs) || 15_000, 1000);
    this.minActiveDwellMs = Math.max(Number(minActiveDwellMs) || 4_000, 1000);
    this.dedupeWindowMs = Math.max(Number(dedupeWindowMs) || 120_000, 5000);
    this.evaluationWindowMs = Math.max(Number(evaluationWindowMs) || 60_000, 5000);
    this.evalCheckIntervalMs = Math.max(Number(evalCheckIntervalMs) || 30_000, 5000);
    this.generateFn = generateFn;
    this.logger = logger;

    this.running = false;
    this.evalTimer = null;
    this.predicting = false;
    this.evaluating = false;
    this.lastPredictionAtMs = 0;
    this.lastTriggerFingerprint = null;
    this.pendingTrigger = null;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.evalTimer = setInterval(() => {
      this.evaluatePendingPredictions().catch((err) => {
        this.logger.error('BehaviourPredictor evaluation tick failed:', err.message);
      });
    }, this.evalCheckIntervalMs);
  }

  async stop() {
    this.running = false;
    if (this.evalTimer) {
      clearInterval(this.evalTimer);
      this.evalTimer = null;
    }
  }

  async callLlm(prompt) {
    if (!this.apiKey && !this.generateFn) return { text: null, model: null };
    if (this.generateFn) {
      const text = await this.generateFn({ model: this.model, contents: [{ text: prompt }] });
      return { text, model: this.model };
    }
    const ai = new GoogleGenAI({ apiKey: this.apiKey.trim() });
    const modelsToTry = [...new Set([this.model, 'gemini-2.5-flash', 'gemini-2.0-flash'])];
    for (const candidate of modelsToTry) {
      try {
        const res = await ai.models.generateContent({ model: candidate, contents: [{ text: prompt }] });
        return { text: res.text, model: candidate };
      } catch (err) {
        this.logger.warn?.(`BehaviourPredictor model ${candidate} failed:`, err.message);
      }
    }
    return { text: null, model: null };
  }

  /**
   * Called when ActivityTracker opens/switches to a new window or application.
   * Unless `force: true`, stages the window and waits for active user engagement before predicting.
   */
  async onWindowOpened(snapshot, { privateApp = false, previousSnapshot = null, force = false } = {}) {
    if (privateApp || !snapshot?.appName || snapshot.windowTitle === '[excluded application]') {
      this.pendingTrigger = null;
      return null;
    }
    const nowMs = (snapshot.at ? new Date(snapshot.at) : new Date()).getTime();
    const cleanApp = normalizeAppName(snapshot.appName) || snapshot.appName;
    const fp = `${cleanApp}|${snapshot.windowTitle || ''}`;

    if (!force) {
      if (this.predicting) return null;
      if (fp === this.lastTriggerFingerprint && nowMs - this.lastPredictionAtMs < this.dedupeWindowMs) {
        this.pendingTrigger = null;
        return null;
      }
      this.pendingTrigger = {
        snapshot,
        previousSnapshot,
        fingerprint: fp,
        openedAtMs: nowMs,
      };
      return null;
    }

    this.pendingTrigger = null;
    this.lastPredictionAtMs = nowMs;
    this.lastTriggerFingerprint = fp;
    return this.predictForContext({ snapshot, previousSnapshot });
  }

  /**
   * Called on subsequent ActivityTracker ticks to confirm the user is actively working in the staged window.
   */
  async onActivityTick(snapshot, { privateApp = false } = {}) {
    if (!this.pendingTrigger || this.predicting) return null;
    if (privateApp || !snapshot?.appName || snapshot.windowTitle === '[excluded application]') {
      this.pendingTrigger = null;
      return null;
    }

    const cleanApp = normalizeAppName(snapshot.appName) || snapshot.appName;
    const fp = `${cleanApp}|${snapshot.windowTitle || ''}`;
    if (fp !== this.pendingTrigger.fingerprint) return null;

    const nowMs = (snapshot.at ? new Date(snapshot.at) : new Date()).getTime();
    if (nowMs - this.lastPredictionAtMs < this.cooldownMs) return null;

    const idleMs = Number(snapshot.idleMs || 0);
    // User is not actively interacting (just opened window and left it idle)
    if (idleMs >= 5000) return null;

    const elapsedMs = nowMs - this.pendingTrigger.openedAtMs;
    // Check either sufficient active dwell OR explicit recent input/file events in this window
    let confirmedActivity = elapsedMs >= this.minActiveDwellMs;
    if (!confirmedActivity) {
      const recentWindow = await this.activityRepository.getActivityWindow({
        from: new Date(this.pendingTrigger.openedAtMs),
        to: new Date(nowMs),
      });
      const hasEvents = (recentWindow.events || []).some(
        (e) => e.type === 'input_batch' || e.type?.startsWith('file_') || e.type === 'clipboard_changed',
      );
      if (hasEvents) confirmedActivity = true;
    }

    if (!confirmedActivity) return null;

    const staged = this.pendingTrigger;
    this.pendingTrigger = null;
    this.lastPredictionAtMs = nowMs;
    this.lastTriggerFingerprint = staged.fingerprint;
    return this.predictForContext({
      snapshot: { ...staged.snapshot, at: new Date(nowMs) },
      previousSnapshot: staged.previousSnapshot,
    });
  }

  /**
   * Analyze context, retrieve relevant past memories, predict likely next actions/objectives via LLM, and store prediction.
   */
  async predictForContext({ snapshot, previousSnapshot = null }) {
    this.predicting = true;
    try {
      const predictedAt = snapshot.at ? new Date(snapshot.at) : new Date();
      const lookbackFrom = new Date(predictedAt.getTime() - 5 * 60_000);
      const recentWindow = await this.activityRepository.getActivityWindow({
        from: lookbackFrom,
        to: predictedAt,
      });
      const recentSummary = summarizeActivityWindow(recentWindow, lookbackFrom, predictedAt);
      const recentFiles = recentSummary.filesTouched.map((f) => f.path);
      const recentApps = recentSummary.appsUsed;

      const timeOfDay = getTimeOfDay(predictedAt);
      const dayOfWeek = predictedAt.getDay();

      const cleanTriggerApp = normalizeAppName(snapshot.appName) || snapshot.appName;
      const cleanPrevApp = previousSnapshot?.appName ? (normalizeAppName(previousSnapshot.appName) || previousSnapshot.appName) : null;

      // Retrieve relevant past memories from CEREBRO's memory database
      const retrieved = await this.memoryRetriever.retrieve({
        situation: {
          appName: cleanTriggerApp,
          windowTitle: snapshot.windowTitle,
          files: recentFiles,
        },
        query: [cleanTriggerApp, snapshot.windowTitle, cleanPrevApp].filter(Boolean).join(' '),
        limit: 6,
      });

      const contextPayload = {
        triggerApp: cleanTriggerApp,
        triggerWindowTitle: snapshot.windowTitle || null,
        previousApp: cleanPrevApp,
        previousWindowTitle: previousSnapshot?.windowTitle || null,
        timeOfDay,
        dayOfWeek,
        recentApps: [...new Set(recentApps.map((a) => normalizeAppName(a) || a))],
        recentFiles: recentFiles.slice(0, 8),
      };

      const retrievedSummary = {
        experienceTitles: retrieved.branches.map((b) => ({
          id: b.id,
          taskTitle: b.taskTitle,
          approach: b.approach,
          outcome: b.outcome,
          category: b.category,
        })),
        patternTitles: retrieved.patterns.map((p) => p.title),
        preferenceStatements: retrieved.preferences.map((p) => p.statement),
      };

      const retrievedMemoryIds = {
        experienceIds: retrieved.branches.map((b) => b.id),
        patternIds: retrieved.patterns.map((p) => p.id),
        preferenceIds: retrieved.preferences.map((p) => p.id),
      };

      let predictionData = null;
      if (this.apiKey || this.generateFn) {
        const prompt = `You are CEREBRO's Behavioural Prediction Engine.
A user has just opened or switched to a new application/window. Based on their current context and retrieved past memories, predict their likely objective and immediate next actions.

Current Context:
- Opened App: ${contextPayload.triggerApp}
- Window Title: ${contextPayload.triggerWindowTitle || '(none)'}
- Previous App: ${contextPayload.previousApp || '(none)'} (${contextPayload.previousWindowTitle || 'none'})
- Time of Day: ${timeOfDay} (dayOfWeek=${dayOfWeek})
- Recent Apps (last 5m): ${recentApps.join(', ') || 'None'}
- Recent Files Touched: ${recentFiles.slice(0, 6).join(', ') || 'None'}

Retrieved Past Experience Memories:
${JSON.stringify(retrievedSummary.experienceTitles, null, 2)}

Detected Patterns & Workflows:
${retrievedSummary.patternTitles.map((t) => `- ${t}`).join('\n') || '- None'}

Learned Preferences:
${retrievedSummary.preferenceStatements.map((s) => `- ${s}`).join('\n') || '- None'}

Respond ONLY with valid JSON:
{
  "predictedObjective": "Concise 1-sentence objective",
  "predictedNextActions": ["Specific next action 1", "Specific next action 2", "Specific next action 3"],
  "predictedNextApps": ["app1", "app2"],
  "predictedCategory": "coding|debugging|browsing_research|writing_docs|communication|design|media_entertainment|system_admin|other",
  "confidence": 0.0 to 1.0,
  "reasoning": "Brief explanation referencing retrieved memories and context"
}`;

        try {
          const { text, model } = await this.callLlm(prompt);
          const parsed = parseJsonObject(text);
          if (parsed && parsed.predictedObjective && Array.isArray(parsed.predictedNextActions)) {
            predictionData = {
              predictedObjective: String(parsed.predictedObjective).slice(0, 240),
              predictedNextActions: parsed.predictedNextActions.map((a) => String(a)).slice(0, 6),
              predictedNextApps: Array.isArray(parsed.predictedNextApps)
                ? parsed.predictedNextApps.map((a) => String(a)).slice(0, 6)
                : [snapshot.appName],
              predictedCategory: ALLOWED_CATEGORIES.has(parsed.predictedCategory)
                ? parsed.predictedCategory
                : inferCategorySimple(snapshot.appName, snapshot.windowTitle),
              confidence: Number(Math.min(1, Math.max(0.05, Number(parsed.confidence) || 0.6)).toFixed(2)),
              reasoning: parsed.reasoning ? String(parsed.reasoning) : null,
              llmModel: model || this.model,
            };
          }
        } catch (err) {
          this.logger.warn?.('BehaviourPredictor LLM prediction failed, using fallback:', err.message);
        }
      }

      if (!predictionData) {
        predictionData = buildFallbackPrediction(contextPayload, retrieved);
      }

      const record = {
        predictedAt,
        triggerApp: cleanTriggerApp,
        triggerWindowTitle: snapshot.windowTitle ?? null,
        triggerProcessId: snapshot.processId ?? null,
        previousApp: cleanPrevApp,
        previousWindowTitle: previousSnapshot?.windowTitle ?? null,
        timeOfDay,
        dayOfWeek,
        contextSnapshot: contextPayload,
        retrievedMemoryIds,
        retrievedMemorySummary: retrievedSummary,
        ...predictionData,
        evaluationWindowMs: this.evaluationWindowMs,
      };

      const id = await this.predictionRepository.recordPrediction(record);
      return this.predictionRepository.getPredictionById(id);
    } finally {
      this.predicting = false;
    }
  }

  /**
   * Compare a stored prediction against the user's actual subsequent behaviour and record accuracy + errors.
   */
  async evaluatePrediction(prediction) {
    const predStart = parseSqlDate(prediction.predictedAt);
    const evalEnd = new Date(predStart.getTime() + prediction.evaluationWindowMs);

    const [rawWindow, behaviourLogs] = await Promise.all([
      this.activityRepository.getActivityWindow({ from: predStart, to: evalEnd }),
      this.behaviourRepository
        ? this.behaviourRepository.listBehaviours({ from: predStart.toISOString(), to: evalEnd.toISOString(), limit: 20 })
        : Promise.resolve([]),
    ]);

    const summary = summarizeActivityWindow(rawWindow, predStart, evalEnd);

    // If user performed zero subsequent activity after opening the window, don't pollute the ML dataset
    if (!hasMeaningfulActivity(summary) && (!behaviourLogs || behaviourLogs.length === 0)) {
      await this.predictionRepository.saveEvaluation(prediction.id, {
        evaluatedAt: new Date(),
        actualSummary: 'No active work observed after opening this window.',
        actualActions: [],
        actualApps: summary.appsUsed || [],
        actualCategory: 'idle',
        accuracyScore: null,
        outcomeLabel: 'skipped_idle',
        predictionError: null,
        errorType: 'none',
        datasetReady: false,
      });
      return this.predictionRepository.getPredictionById(prediction.id);
    }

    const actualApps = summary.appsUsed.length
      ? summary.appsUsed
      : [...new Set((behaviourLogs || []).flatMap((b) => b.appsUsed || (b.primaryApp ? [b.primaryApp] : [])))];

    const actualActions = [];
    for (const w of summary.windowBreakdown.slice(0, 5)) {
      if (w.windowTitle && w.windowTitle !== '[excluded application]') {
        actualActions.push(`Focused ${w.appName}: "${w.windowTitle}"`);
      } else {
        actualActions.push(`Used ${w.appName}`);
      }
    }
    for (const f of summary.filesTouched.slice(0, 5)) {
      actualActions.push(`File ${f.action}: ${path.basename(f.path)}`);
    }
    if (summary.inputStats.keydowns > 0 || summary.inputStats.clicks > 0) {
      actualActions.push(`Input: ${summary.inputStats.keydowns} keystrokes, ${summary.inputStats.clicks} clicks`);
    }

    const dominantBehaviour = (behaviourLogs || []).find((b) => b.category !== 'idle') || behaviourLogs?.[0] || null;
    const actualCategory = dominantBehaviour?.category
      || inferCategorySimple(summary.primaryApp || prediction.triggerApp, summary.windowBreakdown[0]?.windowTitle || '');

    const actualSummary = dominantBehaviour?.detailedDescription
      || (actualActions.length
        ? actualActions.join('; ')
        : `Remained in ${prediction.triggerApp} with minimal recorded transitions.`);

    const actualObserved = {
      actualSummary,
      actualActions,
      actualApps,
      actualCategory,
    };

    let evalResult = null;
    if (this.apiKey || this.generateFn) {
      const evalPrompt = `You are evaluating a behavioural prediction made by CEREBRO.
Compare the prediction with the user's ACTUAL subsequent behaviour and score accuracy from 0.0 to 1.0, classifying any prediction error.

Prediction (at ${prediction.predictedAt} upon opening ${prediction.triggerApp}):
- Objective: ${prediction.predictedObjective}
- Predicted Next Actions: ${JSON.stringify(prediction.predictedNextActions)}
- Predicted Next Apps: ${JSON.stringify(prediction.predictedNextApps)}
- Predicted Category: ${prediction.predictedCategory}

Actual Subsequent Behaviour (next ${Math.round(prediction.evaluationWindowMs / 1000)}s):
- Actual Summary: ${actualSummary}
- Actual Actions: ${JSON.stringify(actualActions)}
- Actual Apps Used: ${JSON.stringify(actualApps)}
- Actual Category: ${actualCategory}

Respond ONLY with valid JSON:
{
  "accuracyScore": 0.0 to 1.0,
  "outcomeLabel": "accurate|partially_accurate|inaccurate",
  "errorType": "none|wrong_objective|wrong_next_app|unexpected_context_switch|insufficient_memory|other",
  "predictionError": "Null if accurate, otherwise 1 sentence describing what the prediction got wrong"
}`;
      try {
        const { text } = await this.callLlm(evalPrompt);
        const parsed = parseJsonObject(text);
        if (parsed && parsed.accuracyScore != null) {
          const score = Number(Math.min(1, Math.max(0, Number(parsed.accuracyScore))).toFixed(2));
          const outcomeLabel = ['accurate', 'partially_accurate', 'inaccurate'].includes(parsed.outcomeLabel)
            ? parsed.outcomeLabel
            : (score >= 0.7 ? 'accurate' : score >= 0.35 ? 'partially_accurate' : 'inaccurate');
          const errorType = ALLOWED_ERROR_TYPES.has(parsed.errorType) ? parsed.errorType : 'other';
          evalResult = {
            accuracyScore: score,
            outcomeLabel,
            errorType: outcomeLabel === 'accurate' ? 'none' : errorType,
            predictionError: outcomeLabel === 'accurate' ? null : (parsed.predictionError ? String(parsed.predictionError) : null),
          };
        }
      } catch (err) {
        this.logger.warn?.('BehaviourPredictor LLM evaluation failed, using deterministic scorer:', err.message);
      }
    }

    if (!evalResult) {
      evalResult = evaluateDeterministic(prediction, actualObserved);
    }

    await this.predictionRepository.saveEvaluation(prediction.id, {
      evaluatedAt: new Date(),
      ...actualObserved,
      ...evalResult,
    });

    return this.predictionRepository.getPredictionById(prediction.id);
  }

  /**
   * Evaluate all pending predictions whose observation window has elapsed.
   */
  async evaluatePendingPredictions({ now = new Date() } = {}) {
    if (this.evaluating) return [];
    this.evaluating = true;
    const evaluated = [];
    try {
      const pending = await this.predictionRepository.listPendingForEvaluation(now);
      for (const pred of pending) {
        const updated = await this.evaluatePrediction(pred);
        if (updated) evaluated.push(updated);
      }
      return evaluated;
    } finally {
      this.evaluating = false;
    }
  }
}
