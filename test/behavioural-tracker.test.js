import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { createRepository } from '../src/db/repository.js';
import { createBehaviourRepository } from '../src/db/behaviour-repository.js';
import { BehaviourAnalyzer } from '../src/behaviour/behaviour-analyzer.js';
import { createServer } from '../src/server.js';

async function setupDatabases() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cerebro-behaviour-test-'));
  const activityDb = createDatabase({
    dbPath: path.join(tmpDir, 'activity_tracker.db'),
    schemaUrl: new URL('../src/db/schema.sql', import.meta.url),
  });
  const behaviourDb = createDatabase({
    dbPath: path.join(tmpDir, 'behavioural_tracker.db'),
    schemaUrl: new URL('../src/db/behaviour-schema.sql', import.meta.url),
  });
  await activityDb.migrate();
  await behaviourDb.migrate();

  return {
    tmpDir,
    activityDb,
    behaviourDb,
    activityRepo: createRepository(activityDb),
    behaviourRepo: createBehaviourRepository(behaviourDb),
    async cleanup() {
      await activityDb.close();
      await behaviourDb.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

test('stores behavioural logs in a separate database using heuristic analysis', async () => {
  const ctx = await setupDatabases();
  try {
    const t0 = new Date('2026-11-27T09:00:00.000Z');
    const t1 = new Date('2026-11-27T09:00:45.000Z');
    const t2 = new Date('2026-11-27T09:01:00.000Z');

    const sessionId = await ctx.activityRepo.openWindowSession({
      at: t0,
      appName: 'code',
      windowTitle: 'behaviour-analyzer.js - CEREBRO - Visual Studio Code',
      processId: 123,
    });
    await ctx.activityRepo.closeWindowSession(sessionId, t1);

    await ctx.activityRepo.recordEvent({
      occurredAt: new Date('2026-11-27T09:00:15.000Z'),
      type: 'input_batch',
      data: Array.from({ length: 50 }, () => ({ type: 'keydown', keycode: 30, time: t0.getTime() })),
    });
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date('2026-11-27T09:00:30.000Z'),
      type: 'file_modified',
      data: { path: '/workspace/src/db/behaviour-repository.js', extension: '.js' },
    });

    const analyzer = new BehaviourAnalyzer({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      apiKey: null,
      intervalMs: 60_000,
    });

    const entry = await analyzer.analyzeWindow(t0, t2);
    assert.ok(entry);
    assert.equal(entry.category, 'coding');
    assert.equal(entry.focusLevel, 'deep_work');
    assert.equal(entry.analysisSource, 'heuristic');
    assert.equal(entry.primaryApp, 'vscode');
    assert.match(entry.activitySummary, /Working in vscode/i);
    assert.match(entry.detailedDescription, /behaviour-repository\.js/);
    assert.match(entry.detailedDescription, /50 keystrokes/);

    // Verify activity_tracker.db does NOT contain behaviour_logs and behavioural_tracker.db does
    const [actTables] = await ctx.activityDb.query("SELECT name FROM sqlite_master WHERE type='table'");
    const [behTables] = await ctx.behaviourDb.query("SELECT name FROM sqlite_master WHERE type='table'");
    assert.equal(actTables.some((t) => t.name === 'behaviour_logs'), false);
    assert.equal(behTables.some((t) => t.name === 'behaviour_logs'), true);

    const rows = await ctx.behaviourRepo.listBehaviours({ category: 'coding', search: 'behaviour-repository' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].evidence.inputStats.keydowns, 50);

    const summary = await ctx.behaviourRepo.getBehaviourSummary();
    assert.equal(summary.totalEntries, 1);
    assert.equal(summary.totalDurationMs, 60_000);
    assert.equal(summary.byCategory[0].category, 'coding');
  } finally {
    await ctx.cleanup();
  }
});

test('uses Gemini multimodal result when available and falls back on error', async () => {
  const ctx = await setupDatabases();
  try {
    const t0 = new Date('2026-11-27T10:00:00.000Z');
    const t1 = new Date('2026-11-27T10:01:00.000Z');
    const shotPath = path.join(ctx.tmpDir, 'screen_1.png');
    await fs.writeFile(shotPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    await ctx.activityRepo.openWindowSession({
      at: t0,
      appName: 'firefox',
      windowTitle: 'SQLite WAL Mode Documentation - Mozilla Firefox',
      processId: 456,
    });
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date('2026-11-27T10:00:10.000Z'),
      type: 'input_batch',
      data: [{ type: 'mousedown', button: 1, x: 100, y: 200, time: t0.getTime() }],
    });
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date('2026-11-27T10:00:20.000Z'),
      type: 'screenshot',
      data: { path: shotPath },
    });

    let capturedParts = null;
    const analyzer = new BehaviourAnalyzer({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      apiKey: 'fake-key',
      generateFn: async ({ contents }) => {
        capturedParts = contents;
        return JSON.stringify({
          category: 'browsing_research',
          activitySummary: 'Researching SQLite WAL concurrency documentation in Firefox',
          detailedDescription: 'The user spent one minute reading official SQLite Write-Ahead Logging documentation in Firefox to design separate database persistence.',
          intentOrTask: 'Database architecture research',
          focusLevel: 'active',
          tags: ['sqlite', 'wal', 'firefox'],
        });
      },
    });

    const entry = await analyzer.analyzeWindow(t0, t1);
    assert.equal(entry.analysisSource, 'gemini');
    assert.equal(entry.category, 'browsing_research');
    assert.match(entry.activitySummary, /SQLite WAL/);
    assert.ok(capturedParts.some((p) => p.inlineData?.mimeType === 'image/png'));

    // Now simulate Gemini failure and confirm clean heuristic fallback
    const failingAnalyzer = new BehaviourAnalyzer({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      apiKey: 'fake-key',
      logger: { warn() {}, error() {} },
      generateFn: async () => {
        throw new Error('Quota exceeded');
      },
    });
    const fallbackEntry = await failingAnalyzer.analyzeWindow(t0, t1);
    assert.equal(fallbackEntry.analysisSource, 'heuristic');
    assert.equal(fallbackEntry.category, 'browsing_research');
  } finally {
    await ctx.cleanup();
  }
});

test('redacts excluded applications and skips screenshots captured during excluded windows', async () => {
  const ctx = await setupDatabases();
  try {
    const t0 = new Date('2026-11-27T11:00:00.000Z');
    const t1 = new Date('2026-11-27T11:01:00.000Z');
    const shotPath = path.join(ctx.tmpDir, 'secret_screen.png');
    await fs.writeFile(shotPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const sid = await ctx.activityRepo.openWindowSession({
      at: t0,
      appName: 'keepassxc',
      windowTitle: '[excluded application]',
      processId: 99,
    });
    await ctx.activityRepo.closeWindowSession(sid, t1);
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date('2026-11-27T11:00:15.000Z'),
      type: 'input_batch',
      data: [{ type: 'keydown', keycode: 10, time: t0.getTime() }],
    });
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date('2026-11-27T11:00:30.000Z'),
      type: 'screenshot',
      data: { path: shotPath },
    });

    let geminiCalled = false;
    const analyzer = new BehaviourAnalyzer({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      apiKey: 'fake-key',
      generateFn: async () => {
        geminiCalled = true;
        return '{}';
      },
    });

    const entry = await analyzer.analyzeWindow(t0, t1);
    assert.equal(geminiCalled, false);
    assert.equal(entry.evidence.screenshotPaths.length, 0);
    assert.match(entry.activitySummary, /excluded private application/i);
  } finally {
    await ctx.cleanup();
  }
});

test('checkpoints analyzed time slices and exposes HTTP API endpoints', async () => {
  const ctx = await setupDatabases();
  let server;
  try {
    const now = Date.now();
    const start = new Date(now - 90_000);
    const mid = new Date(now - 30_000);

    await ctx.activityRepo.openWindowSession({
      at: start,
      appName: 'kitty',
      windowTitle: 'npm test',
      processId: 777,
    });
    await ctx.activityRepo.recordEvent({
      occurredAt: mid,
      type: 'input_batch',
      data: [{ type: 'keydown', keycode: 10, time: mid.getTime() }],
    });

    const analyzer = new BehaviourAnalyzer({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      intervalMs: 30_000,
    });

    const created = await analyzer.analyzePending();
    assert.ok(created.length >= 1);

    // Calling analyzePending immediately again should not re-analyze the same periods
    const secondRun = await analyzer.analyzePending();
    assert.equal(secondRun.length, 0);

    server = createServer({
      db: ctx.activityDb,
      behaviourDb: ctx.behaviourDb,
      config: { geminiApiKey: null },
      repository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      behaviourAnalyzer: analyzer,
      trackerStatus: () => ({ running: true }),
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const listRes = await fetch(`http://127.0.0.1:${port}/api/behaviours`).then((r) => r.json());
    assert.ok(Array.isArray(listRes.behaviours));
    assert.ok(listRes.behaviours.length >= 1);

    const summaryRes = await fetch(`http://127.0.0.1:${port}/api/behaviours/summary`).then((r) => r.json());
    assert.equal(summaryRes.totalEntries, listRes.behaviours.length);

    // Record new event and trigger POST /api/behaviours/analyze
    await new Promise((r) => setTimeout(r, 1100));
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date(),
      type: 'file_created',
      data: { path: '/tmp/notes.md', extension: '.md' },
    });
    const analyzeRes = await fetch(`http://127.0.0.1:${port}/api/behaviours/analyze`, { method: 'POST' }).then((r) => r.json());
    assert.equal(analyzeRes.analyzed, true);
    assert.ok(analyzeRes.entry.id);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await ctx.cleanup();
  }
});

test('skips windows that were merely opened with zero user interaction', async () => {
  const ctx = await setupDatabases();
  try {
    const t0 = new Date('2026-11-28T09:00:00.000Z');
    const t1 = new Date('2026-11-28T09:01:00.000Z');
    await ctx.activityRepo.openWindowSession({
      at: t0,
      appName: 'firefox',
      windowTitle: 'New Tab - Mozilla Firefox',
      processId: 200,
    });
    // Only 1 initial screenshot, zero keystrokes, clicks, mouse moves, or file changes
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date('2026-11-28T09:00:05.000Z'),
      type: 'screenshot',
      data: { path: '/tmp/nonexistent.png' },
    });

    const analyzer = new BehaviourAnalyzer({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      apiKey: null,
    });

    const entry = await analyzer.analyzeWindow(t0, t1);
    assert.equal(entry, null);
    const all = await ctx.behaviourRepo.listBehaviours();
    assert.equal(all.length, 0);
  } finally {
    await ctx.cleanup();
  }
});
