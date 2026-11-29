import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { createRepository } from '../src/db/repository.js';
import { createBehaviourRepository } from '../src/db/behaviour-repository.js';
import { createMemoryRepository } from '../src/db/memory-repository.js';
import { createPredictionRepository } from '../src/db/prediction-repository.js';
import { MemoryConsolidator } from '../src/memory/memory-pipeline.js';
import { createMemoryRetriever } from '../src/memory/memory-retriever.js';
import { BehaviourPredictor } from '../src/prediction/behaviour-predictor.js';
import { ActivityTracker } from '../src/tracker/activity-tracker.js';
import { createServer } from '../src/server.js';

async function setupEnv() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cerebro-pred-test-'));
  const activityDb = createDatabase({
    dbPath: path.join(tmpDir, 'activity_tracker.db'),
    schemaUrl: new URL('../src/db/schema.sql', import.meta.url),
  });
  const behaviourDb = createDatabase({
    dbPath: path.join(tmpDir, 'behavioural_tracker.db'),
    schemaUrl: new URL('../src/db/behaviour-schema.sql', import.meta.url),
  });
  const memoryDb = createDatabase({
    dbPath: path.join(tmpDir, 'cerebro_memory.db'),
    schemaUrl: new URL('../src/db/memory-schema.sql', import.meta.url),
  });
  await Promise.all([activityDb.migrate(), behaviourDb.migrate(), memoryDb.migrate()]);

  const activityRepo = createRepository(activityDb);
  const behaviourRepo = createBehaviourRepository(behaviourDb);
  const memoryRepo = createMemoryRepository(memoryDb);
  const predictionRepo = createPredictionRepository(memoryDb);

  // Seed memory database with past CEREBRO coding + test workflow
  await behaviourRepo.recordBehaviour({
    startedAt: new Date(Date.now() - 3_600_000),
    endedAt: new Date(Date.now() - 3_300_000),
    durationMs: 300_000,
    primaryApp: 'code',
    appsUsed: ['code'],
    category: 'coding',
    activitySummary: 'Editing schema.sql in VS Code',
    detailedDescription: 'Modified database schema for CEREBRO and ran npm test in kitty.',
    intentOrTask: 'Update CEREBRO database schema',
    focusLevel: 'deep_work',
    tags: ['cerebro', 'schema', 'sqlite'],
    evidence: { filesTouched: [{ action: 'modified', path: '/repo/src/db/schema.sql' }], inputStats: { keydowns: 120, clicks: 10 } },
    analysisSource: 'heuristic',
  });
  await behaviourRepo.recordBehaviour({
    startedAt: new Date(Date.now() - 3_250_000),
    endedAt: new Date(Date.now() - 3_100_000),
    durationMs: 150_000,
    primaryApp: 'kitty',
    appsUsed: ['kitty'],
    category: 'debugging',
    activitySummary: 'Running npm test in kitty',
    detailedDescription: 'Executed unit tests after editing CEREBRO schema.',
    intentOrTask: 'Verify schema changes with npm test',
    focusLevel: 'active',
    tags: ['test', 'cerebro', 'sqlite'],
    evidence: { inputStats: { keydowns: 25, clicks: 2 } },
    analysisSource: 'heuristic',
  });

  const consolidator = new MemoryConsolidator({ behaviourRepository: behaviourRepo, memoryRepository: memoryRepo });
  await consolidator.consolidate();

  const memoryRetriever = createMemoryRetriever({ memoryRepository: memoryRepo, activityRepository: activityRepo });

  return {
    tmpDir,
    activityDb,
    behaviourDb,
    memoryDb,
    activityRepo,
    behaviourRepo,
    memoryRepo,
    predictionRepo,
    memoryRetriever,
    async cleanup() {
      await Promise.all([activityDb.close(), behaviourDb.close(), memoryDb.close()]);
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

test('triggers LLM prediction on window open, respects excluded apps, and evaluates accurate vs inaccurate outcomes', async () => {
  const ctx = await setupEnv();
  try {
    let llmMode = 'predict_accurate';
    const predictor = new BehaviourPredictor({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      memoryRetriever: ctx.memoryRetriever,
      predictionRepository: ctx.predictionRepo,
      apiKey: 'fake-key',
      cooldownMs: 1000,
      evaluationWindowMs: 5000,
      generateFn: async ({ contents }) => {
        const prompt = contents[0].text;
        if (prompt.includes('evaluating a behavioural prediction')) {
          if (llmMode === 'eval_inaccurate') {
            return JSON.stringify({
              accuracyScore: 0.15,
              outcomeLabel: 'inaccurate',
              errorType: 'wrong_objective',
              predictionError: 'Predicted coding tests, but user switched to watching YouTube.',
            });
          }
          return JSON.stringify({
            accuracyScore: 0.92,
            outcomeLabel: 'accurate',
            errorType: 'none',
            predictionError: null,
          });
        }
        // Prediction prompt for `code` should contain retrieved memories
        if (prompt.includes('Opened App: code')) {
          assert.match(prompt, /Update CEREBRO database schema/i);
        }
        return JSON.stringify({
          predictedObjective: 'Edit CEREBRO database schema and run tests in kitty',
          predictedNextActions: ['Modify schema.sql in code', 'Switch to kitty and run npm test'],
          predictedNextApps: ['code', 'kitty'],
          predictedCategory: 'coding',
          confidence: 0.88,
          reasoning: 'User previously edited CEREBRO schema in code and verified with npm test in kitty.',
        });
      },
    });

    const snapshots = [
      { appName: 'firefox', processId: 1, windowTitle: 'GitHub', idleMs: 0, clipboard: { kind: 'empty' } },
      { appName: 'keepassxc', processName: 'keepassxc', processId: 2, windowTitle: 'Vault.kdbx', idleMs: 0, clipboard: { kind: 'empty' } },
      { appName: 'code', processId: 3, windowTitle: 'schema.sql - CEREBRO', idleMs: 0, clipboard: { kind: 'empty' } },
    ];

    let capturedPredictionPromise = null;
    const tracker = new ActivityTracker({
      repository: ctx.activityRepo,
      sampler: async () => snapshots.shift(),
      pollIntervalMs: 1000,
      clipboardCapture: 'none',
      excludedProcessNames: new Set(['keepassxc']),
      onWindowChange: (snapshot, meta) => {
        capturedPredictionPromise = predictor.onWindowOpened(snapshot, { ...meta, force: true });
        return capturedPredictionPromise;
      },
    });
    tracker.running = true;

    // 1. Open firefox
    await tracker.tick();
    const pred1 = await capturedPredictionPromise;
    assert.ok(pred1);
    assert.equal(pred1.triggerApp, 'firefox');
    assert.equal(pred1.outcomeLabel, 'pending');

    // 2. Open excluded keepassxc -> must NOT create a prediction
    const skipped = await predictor.onWindowOpened(
      { appName: 'keepassxc', windowTitle: '[excluded application]', at: new Date() },
      { privateApp: true, force: true },
    );
    assert.equal(skipped, null);
    await tracker.tick();

    // 3. Open code -> predicts coding & kitty tests using retrieved memories
    await tracker.tick();
    const pred2 = await capturedPredictionPromise;
    assert.ok(pred2);
    assert.equal(pred2.triggerApp, 'vscode');
    assert.equal(pred2.previousApp, 'keepassxc');
    assert.ok(pred2.retrievedMemoryIds.experienceIds.length >= 1);
    assert.match(pred2.predictedObjective, /Edit CEREBRO database schema/i);

    // Record actual subsequent behaviour matching pred2
    const pred2Time = new Date(`${pred2.predictedAt.replace(' ', 'T')}Z`);
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date(pred2Time.getTime() + 1500),
      type: 'file_modified',
      data: { path: '/repo/src/db/schema.sql', extension: '.sql' },
    });
    await ctx.activityRepo.openWindowSession({
      at: new Date(pred2Time.getTime() + 2500),
      appName: 'kitty',
      windowTitle: 'npm test',
      processId: 4,
    });

    // Evaluate pending predictions (simulate time > 5s later)
    const futureNow = new Date(pred2Time.getTime() + 6000);
    // First evaluate pred2 as accurate, pred1 also evaluated
    const evaluated = await predictor.evaluatePendingPredictions({ now: futureNow });
    assert.equal(evaluated.length, 2);
    const evalPred2 = await ctx.predictionRepo.getPredictionById(pred2.id);
    assert.equal(evalPred2.outcomeLabel, 'accurate');
    assert.equal(evalPred2.accuracyScore, 0.92);
    assert.equal(evalPred2.datasetReady, true);
    assert.ok(evalPred2.actualApps.includes('kitty'));

    // Also test an inaccurate prediction + error recording (with real subsequent YouTube activity)
    llmMode = 'eval_inaccurate';
    const pred3Time = new Date(Date.now() - 10_000);
    const pred3 = await predictor.onWindowOpened(
      { appName: 'code', windowTitle: 'index.js', at: pred3Time },
      { force: true },
    );
    await ctx.activityRepo.openWindowSession({
      at: new Date(pred3Time.getTime() + 1000),
      appName: 'firefox',
      windowTitle: 'YouTube',
      processId: 5,
    });
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date(pred3Time.getTime() + 2000),
      type: 'input_batch',
      data: [{ type: 'mousedown', button: 1, x: 50, y: 50, time: pred3Time.getTime() + 2000 }],
    });
    const evalPred3 = await predictor.evaluatePrediction(pred3);
    assert.equal(evalPred3.outcomeLabel, 'inaccurate');
    assert.equal(evalPred3.errorType, 'wrong_objective');
    assert.match(evalPred3.predictionError, /YouTube/i);
  } finally {
    await ctx.cleanup();
  }
});

test('supports deterministic fallback, user feedback, and ML dataset export endpoints', async () => {
  const ctx = await setupEnv();
  let server;
  try {
    await ctx.activityRepo.openWindowSession({
      at: new Date(Date.now() - 20_000),
      appName: 'code',
      windowTitle: 'schema.sql - CEREBRO',
      processId: 10,
    });

    const predictor = new BehaviourPredictor({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      memoryRetriever: ctx.memoryRetriever,
      predictionRepository: ctx.predictionRepo,
      apiKey: null,
      evaluationWindowMs: 5000,
    });

    // Create prediction from past window (12s ago) and simulate real subsequent coding activity
    const predAt = new Date(Date.now() - 12_000);
    const pred = await predictor.onWindowOpened(
      { appName: 'code', windowTitle: 'schema.sql - CEREBRO', at: predAt },
      { force: true },
    );
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date(predAt.getTime() + 2000),
      type: 'input_batch',
      data: Array.from({ length: 12 }, () => ({ type: 'keydown', keycode: 20, time: predAt.getTime() + 2000 })),
    });
    assert.equal(pred.llmModel, 'memory_heuristic');
    assert.ok(pred.predictedNextActions.length >= 1);

    server = createServer({
      db: ctx.activityDb,
      behaviourDb: ctx.behaviourDb,
      memoryDb: ctx.memoryDb,
      config: { geminiApiKey: null },
      repository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      memoryRepository: ctx.memoryRepo,
      predictionRepository: ctx.predictionRepo,
      behaviourPredictor: predictor,
      trackerStatus: () => ({ running: true }),
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    // Evaluate via API
    const evalRes = await fetch(`http://127.0.0.1:${port}/api/predictions/evaluate`, { method: 'POST' }).then((r) => r.json());
    assert.equal(evalRes.evaluatedCount, 1);

    // Submit user feedback via API
    const fbRes = await fetch(`http://127.0.0.1:${port}/api/predictions/${pred.id}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rating: 1, label: 'correct', note: 'Spot on prediction for schema work' }),
    }).then((r) => r.json());
    assert.equal(fbRes.prediction.userFeedbackRating, 1);
    assert.equal(fbRes.prediction.userFeedbackLabel, 'correct');

    // Trigger predict-now via API
    const nowRes = await fetch(`http://127.0.0.1:${port}/api/predictions/predict-now`, { method: 'POST' }).then((r) => r.json());
    assert.equal(nowRes.predicted, true);

    // Check /api/predictions stats
    const listRes = await fetch(`http://127.0.0.1:${port}/api/predictions`).then((r) => r.json());
    assert.equal(listRes.stats.totalPredictions, 2);
    assert.equal(listRes.stats.datasetCount, 1);
    assert.equal(listRes.stats.feedbackCount, 1);

    // Export JSONL ML dataset
    const jsonlText = await fetch(`http://127.0.0.1:${port}/api/predictions/dataset?format=jsonl`).then((r) => r.text());
    const lines = jsonlText.trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].features.trigger_app, 'vscode');
    assert.equal(lines[0].ground_truth.user_feedback_label, 'correct');
    assert.ok(lines[0].evaluation.accuracy_score != null);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await ctx.cleanup();
  }
});

test('does not predict on passive window open until user actively works, and skips idle evaluations from ML dataset', async () => {
  const ctx = await setupEnv();
  try {
    const predictor = new BehaviourPredictor({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      memoryRetriever: ctx.memoryRetriever,
      predictionRepository: ctx.predictionRepo,
      apiKey: null,
      cooldownMs: 1000,
      minActiveDwellMs: 3000,
      evaluationWindowMs: 5000,
    });

    const openedAt = new Date(Date.now() - 10_000);
    // 1. Passive window open (without force) -> stages candidate, does NOT predict yet
    const immediate = await predictor.onWindowOpened({
      appName: 'vscode',
      windowTitle: 'schema.sql - CEREBRO',
      at: openedAt,
      idleMs: 0,
    });
    assert.equal(immediate, null);
    assert.equal((await ctx.predictionRepo.listPredictions()).length, 0);

    // 2. Subsequent tick while user is idle (idleMs >= 5000) -> still does NOT predict
    const whileIdle = await predictor.onActivityTick({
      appName: 'vscode',
      windowTitle: 'schema.sql - CEREBRO',
      at: new Date(openedAt.getTime() + 6000),
      idleMs: 6000,
    });
    assert.equal(whileIdle, null);
    assert.equal((await ctx.predictionRepo.listPredictions()).length, 0);

    // 3. Subsequent tick with active engagement (idleMs = 0, dwell >= 3000ms) -> confirms & predicts!
    const confirmed = await predictor.onActivityTick({
      appName: 'vscode',
      windowTitle: 'schema.sql - CEREBRO',
      at: new Date(openedAt.getTime() + 4000),
      idleMs: 0,
    });
    assert.ok(confirmed);
    assert.equal(confirmed.triggerApp, 'vscode');

    // 4. Evaluating a forced prediction that had zero subsequent work marks skipped_idle (datasetReady = false)
    const passivePred = await predictor.onWindowOpened(
      { appName: 'firefox', windowTitle: 'Empty', at: new Date(Date.now() - 12_000) },
      { force: true },
    );
    const evaluatedPassive = await predictor.evaluatePrediction(passivePred);
    assert.equal(evaluatedPassive.outcomeLabel, 'skipped_idle');
    assert.equal(evaluatedPassive.datasetReady, false);
  } finally {
    await ctx.cleanup();
  }
});
