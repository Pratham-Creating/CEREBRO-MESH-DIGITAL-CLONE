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
import {
  BehaviourAnalyzer,
  segmentActivityIntoEpisodes,
  summarizeActivityWindow,
  buildHeuristicBehaviour,
} from '../src/behaviour/behaviour-analyzer.js';
import { MemoryConsolidator } from '../src/memory/memory-pipeline.js';
import { createMemoryRetriever } from '../src/memory/memory-retriever.js';
import { createPersonalRecallService } from '../src/memory/personal-recall.js';
import { createServer } from '../src/server.js';

async function setupAll() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cerebro-recall-test-'));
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

  return {
    tmpDir,
    activityDb,
    behaviourDb,
    memoryDb,
    activityRepo: createRepository(activityDb),
    behaviourRepo: createBehaviourRepository(behaviourDb),
    memoryRepo: createMemoryRepository(memoryDb),
    predictionRepo: createPredictionRepository(memoryDb),
    async cleanup() {
      await Promise.all([activityDb.close(), behaviourDb.close(), memoryDb.close()]);
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

test('captures VS Code + ChatGPT bug solving and YouTube + VS Code tutorial as cohesive episodes with time spent', async () => {
  const ctx = await setupAll();
  try {
    const t0 = new Date(Date.now() - 300_000);
    const t1 = new Date(t0.getTime() + 45_000);
    const t2 = new Date(t0.getTime() + 90_000);
    const t3 = new Date(t0.getTime() + 135_000);
    const t4 = new Date(t0.getTime() + 200_000);
    const t5 = new Date(t0.getTime() + 250_000);

    // Episode 1: VS Code + ChatGPT switching to fix a bug
    const s1 = await ctx.activityRepo.openWindowSession({ at: t0, appName: 'code', windowTitle: 'auth.js - bugfix - Visual Studio Code', processId: 1 });
    await ctx.activityRepo.closeWindowSession(s1, t1);
    const s2 = await ctx.activityRepo.openWindowSession({ at: t1, appName: 'firefox', windowTitle: 'ChatGPT - Fix JWT Error - Mozilla Firefox', processId: 2 });
    await ctx.activityRepo.closeWindowSession(s2, t2);
    const s3 = await ctx.activityRepo.openWindowSession({ at: t2, appName: 'code', windowTitle: 'auth.js - bugfix - Visual Studio Code', processId: 1 });
    await ctx.activityRepo.closeWindowSession(s3, t3);

    await ctx.activityRepo.recordEvent({
      occurredAt: new Date(t0.getTime() + 20_000),
      type: 'file_modified',
      data: { path: '/project/src/auth.js', extension: '.js' },
    });
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date(t2.getTime() + 10_000),
      type: 'input_batch',
      data: Array.from({ length: 45 }, () => ({ type: 'keydown', keycode: 20, time: t2.getTime() })),
    });

    // Episode 2: Idle break -> YouTube tutorial + VS Code practice
    await ctx.activityRepo.recordEvent({
      occurredAt: new Date(t3.getTime() + 5_000),
      type: 'idle_started',
      data: { idleMs: 65_000 },
    });
    const s4 = await ctx.activityRepo.openWindowSession({ at: t4, appName: 'firefox', windowTitle: 'Node.js Streams Crash Course - YouTube', processId: 2 });
    await ctx.activityRepo.closeWindowSession(s4, new Date(t4.getTime() + 25_000));
    const s5 = await ctx.activityRepo.openWindowSession({ at: new Date(t4.getTime() + 25_000), appName: 'code', windowTitle: 'streams.js - Visual Studio Code', processId: 1 });
    await ctx.activityRepo.closeWindowSession(s5, t5);

    const windowData = await ctx.activityRepo.getActivityWindow({ from: t0, to: t5 });
    const episodes = segmentActivityIntoEpisodes(windowData, t0, t5);
    assert.equal(episodes.length, 2);

    // Inspect Episode 1: VS Code + ChatGPT
    const ep1Data = await ctx.activityRepo.getActivityWindow({ from: new Date(episodes[0].startMs), to: new Date(episodes[0].endMs) });
    const ep1Summary = summarizeActivityWindow(ep1Data, new Date(episodes[0].startMs), new Date(episodes[0].endMs));
    const ep1Beh = buildHeuristicBehaviour(ep1Summary);
    assert.equal(ep1Beh.category, 'debugging');
    assert.match(ep1Beh.activitySummary, /ChatGPT/i);
    assert.match(ep1Beh.detailedDescription, /Time spent breakdown:/i);
    assert.ok(ep1Summary.appTimeBreakdown.some((a) => a.appName === 'vscode' && a.durationMs === 90_000));
    assert.ok(ep1Summary.appTimeBreakdown.some((a) => a.appName === 'firefox' && a.durationMs === 45_000));

    // Inspect Episode 2: YouTube tutorial + VS Code practice
    const ep2Data = await ctx.activityRepo.getActivityWindow({ from: new Date(episodes[1].startMs), to: new Date(episodes[1].endMs) });
    const ep2Summary = summarizeActivityWindow(ep2Data, new Date(episodes[1].startMs), new Date(episodes[1].endMs));
    const ep2Beh = buildHeuristicBehaviour(ep2Summary);
    assert.equal(ep2Beh.category, 'coding');
    assert.match(ep2Beh.activitySummary, /Following tutorial/i);
    assert.match(ep2Beh.activitySummary, /Node\.js Streams Crash Course/i);
  } finally {
    await ctx.cleanup();
  }
});

test('Brain Map exposes all user knowledge headings and Exact Recall answers "last task in kitty" without unnecessary data', async () => {
  const ctx = await setupAll();
  let server;
  try {
    // Older kitty task
    await ctx.behaviourRepo.recordBehaviour({
      startedAt: new Date('2026-11-27T08:00:00.000Z'),
      endedAt: new Date('2026-11-27T08:04:00.000Z'),
      durationMs: 240_000,
      primaryApp: 'kitty',
      appsUsed: ['kitty'],
      category: 'system_admin',
      activitySummary: 'Checked git status in kitty',
      detailedDescription: 'Ran git status and git log in kitty terminal.',
      intentOrTask: 'Check git repository history',
      focusLevel: 'active',
      tags: ['git', 'kitty'],
      analysisSource: 'heuristic',
    });

    // Unrelated VS Code task in between
    await ctx.behaviourRepo.recordBehaviour({
      startedAt: new Date('2026-11-27T09:00:00.000Z'),
      endedAt: new Date('2026-11-27T09:15:00.000Z'),
      durationMs: 900_000,
      primaryApp: 'code',
      appsUsed: ['code', 'firefox'],
      category: 'debugging',
      activitySummary: 'Debugging CSS layout in code with ChatGPT',
      detailedDescription: 'Fixed flexbox layout issues in styles.css.',
      intentOrTask: 'Fix CSS flexbox layout',
      focusLevel: 'deep_work',
      tags: ['css', 'code', 'chatgpt'],
      analysisSource: 'heuristic',
    });

    // Latest kitty task
    await ctx.behaviourRepo.recordBehaviour({
      startedAt: new Date('2026-11-27T10:30:00.000Z'),
      endedAt: new Date('2026-11-27T10:33:00.000Z'),
      durationMs: 180_000,
      primaryApp: 'kitty',
      appsUsed: ['kitty'],
      category: 'debugging',
      activitySummary: 'Ran Docker compose database migration in kitty',
      detailedDescription: 'Executed docker compose up and verified SQLite migrations in kitty.',
      intentOrTask: 'Run database migration check in kitty',
      focusLevel: 'active',
      tags: ['docker', 'sqlite', 'kitty'],
      analysisSource: 'heuristic',
    });

    await ctx.activityRepo.recordEvent({
      occurredAt: new Date('2026-11-27T09:10:00.000Z'),
      type: 'file_modified',
      data: { path: '/project/src/public/styles.css', extension: '.css' },
    });

    const consolidator = new MemoryConsolidator({
      behaviourRepository: ctx.behaviourRepo,
      memoryRepository: ctx.memoryRepo,
    });
    await consolidator.consolidate();

    const retriever = createMemoryRetriever({ memoryRepository: ctx.memoryRepo, activityRepository: ctx.activityRepo });
    const recallService = createPersonalRecallService({
      activityRepository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      memoryRepository: ctx.memoryRepo,
      predictionRepository: ctx.predictionRepo,
    });

    server = createServer({
      db: ctx.activityDb,
      behaviourDb: ctx.behaviourDb,
      memoryDb: ctx.memoryDb,
      config: { geminiApiKey: null },
      repository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      memoryRepository: ctx.memoryRepo,
      predictionRepository: ctx.predictionRepo,
      memoryRetriever: retriever,
      personalRecallService: recallService,
      trackerStatus: () => ({ running: true }),
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    // 1. Verify Brain Map API
    const brainRes = await fetch(`http://127.0.0.1:${port}/api/brain`).then((r) => r.json());
    assert.equal(brainRes.lobes.length, 6);
    assert.ok(brainRes.lobes.some((l) => l.heading === 'Tasks & Experience Memories' && l.count === 3));
    assert.ok(brainRes.lobes.some((l) => l.heading === 'Behavioural Episodes' && l.count === 3));

    // 2. Verify Exact Personal Recall for "what last task i did in kitty"
    const recallRes = await fetch(`http://127.0.0.1:${port}/api/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'what last task i did in kitty' }),
    }).then((r) => r.json());

    assert.equal(recallRes.records.length, 1);
    assert.match(recallRes.answer, /migration/i);
    assert.doesNotMatch(recallRes.answer, /flexbox|styles\.css|git status/i);

    // 3. Verify Ask CEREBRO (/api/ask) also uses exact recall without unnecessary data
    const askRes = await fetch(`http://127.0.0.1:${port}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'what last task i did in kitty' }),
    }).then((r) => r.json());
    assert.match(askRes.answer, /migration/i);
    assert.doesNotMatch(askRes.answer, /flexbox|styles\.css/i);

    // 4. Verify Exact Recall for recently modified files
    const fileRes = await fetch(`http://127.0.0.1:${port}/api/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'what files did I modify recently?' }),
    }).then((r) => r.json());
    assert.match(fileRes.answer, /styles\.css/i);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await ctx.cleanup();
  }
});
