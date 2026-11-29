import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase } from '../src/db/database.js';
import { createRepository } from '../src/db/repository.js';
import { createBehaviourRepository } from '../src/db/behaviour-repository.js';
import { createMemoryRepository } from '../src/db/memory-repository.js';
import {
  extractImportantActivities,
  detectPatterns,
  extractPreferences,
  buildExperienceMemories,
  mapMemoryRelationships,
  MemoryConsolidator,
} from '../src/memory/memory-pipeline.js';
import { createMemoryRetriever } from '../src/memory/memory-retriever.js';
import { askAgent } from '../src/agent.js';
import { createServer } from '../src/server.js';

async function setupAllDbs() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cerebro-memory-test-'));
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
    async cleanup() {
      await Promise.all([activityDb.close(), behaviourDb.close(), memoryDb.close()]);
      await fs.rm(tmpDir, { recursive: true, force: true });
    },
  };
}

test('runs 6-stage memory pipeline in order and maps cross-timeline relationships', async () => {
  const ctx = await setupAllDbs();
  try {
    // Seed behavioural logs across two separate timelines (yesterday morning and today morning)
    await ctx.behaviourRepo.recordBehaviour({
      startedAt: new Date('2026-11-26T09:00:00.000Z'),
      endedAt: new Date('2026-11-26T09:05:00.000Z'),
      durationMs: 300_000,
      primaryApp: 'code',
      appsUsed: ['code'],
      category: 'coding',
      activitySummary: 'Working in code on sqlite schema',
      detailedDescription: 'Edited schema.sql and database.js to configure WAL mode for SQLite.',
      intentOrTask: 'Design SQLite schema for cerebro',
      focusLevel: 'deep_work',
      tags: ['sqlite', 'cerebro', 'schema'],
      evidence: {
        filesTouched: [{ action: 'modified', path: '/repo/src/db/schema.sql' }],
        windowTitles: [{ app: 'code', title: 'schema.sql - CEREBRO', durationMs: 300_000 }],
        inputStats: { keydowns: 180, clicks: 15, mouseMoves: 40 },
      },
      analysisSource: 'heuristic',
    });

    // Idle noise log that Stage 1 should filter out
    await ctx.behaviourRepo.recordBehaviour({
      startedAt: new Date('2026-11-26T09:06:00.000Z'),
      endedAt: new Date('2026-11-26T09:10:00.000Z'),
      durationMs: 240_000,
      primaryApp: null,
      appsUsed: [],
      category: 'idle',
      activitySummary: 'User was idle for 4m',
      detailedDescription: 'No input recorded.',
      intentOrTask: 'Away',
      focusLevel: 'idle',
      tags: ['idle'],
      evidence: { inputStats: { keydowns: 0, clicks: 0, mouseMoves: 0 } },
      analysisSource: 'heuristic',
    });

    // Research session immediately after yesterday's coding
    await ctx.behaviourRepo.recordBehaviour({
      startedAt: new Date('2026-11-26T09:11:00.000Z'),
      endedAt: new Date('2026-11-26T09:16:00.000Z'),
      durationMs: 300_000,
      primaryApp: 'firefox',
      appsUsed: ['firefox'],
      category: 'browsing_research',
      activitySummary: 'Researching SQLite indexes in Firefox',
      detailedDescription: 'Read SQLite documentation on indexing and query performance.',
      intentOrTask: 'SQLite indexing research',
      focusLevel: 'active',
      tags: ['sqlite', 'docs', 'indexing'],
      evidence: {
        windowTitles: [{ app: 'firefox', title: 'SQLite Query Planner - Mozilla Firefox', durationMs: 300_000 }],
        inputStats: { keydowns: 12, clicks: 18, mouseMoves: 90 },
      },
      analysisSource: 'heuristic',
    });

    // Today: continuing SQLite + CEREBRO work in code, then researching in firefox
    await ctx.behaviourRepo.recordBehaviour({
      startedAt: new Date('2026-11-27T09:00:00.000Z'),
      endedAt: new Date('2026-11-27T09:08:00.000Z'),
      durationMs: 480_000,
      primaryApp: 'code',
      appsUsed: ['code'],
      category: 'coding',
      activitySummary: 'Implementing memory pipeline in code',
      detailedDescription: 'Built cerebro memory schema and repository in SQLite.',
      intentOrTask: 'Implement memory pipeline for cerebro sqlite',
      focusLevel: 'deep_work',
      tags: ['sqlite', 'cerebro', 'memory'],
      evidence: {
        filesTouched: [{ action: 'created', path: '/repo/src/db/memory-schema.sql' }],
        windowTitles: [{ app: 'code', title: 'memory-schema.sql - CEREBRO', durationMs: 480_000 }],
        inputStats: { keydowns: 240, clicks: 22, mouseMoves: 60 },
      },
      analysisSource: 'heuristic',
    });

    await ctx.behaviourRepo.recordBehaviour({
      startedAt: new Date('2026-11-27T09:10:00.000Z'),
      endedAt: new Date('2026-11-27T09:15:00.000Z'),
      durationMs: 300_000,
      primaryApp: 'firefox',
      appsUsed: ['firefox'],
      category: 'browsing_research',
      activitySummary: 'Reading Node test runner docs in Firefox',
      detailedDescription: 'Checked Node built-in test runner assertions.',
      intentOrTask: 'Node test assertions docs',
      focusLevel: 'active',
      tags: ['node', 'docs', 'testing'],
      evidence: {
        windowTitles: [{ app: 'firefox', title: 'Node.js Test Runner - Firefox', durationMs: 300_000 }],
        inputStats: { keydowns: 8, clicks: 14, mouseMoves: 70 },
      },
      analysisSource: 'heuristic',
    });

    // Verify individual pure stage helpers first
    const allLogs = await ctx.behaviourRepo.listBehavioursAfterId(0, 100);
    const extracted = extractImportantActivities(allLogs);
    assert.equal(extracted.length, 4); // idle log filtered out
    assert.ok(extracted[0].importanceScore >= 0.6);

    const patterns = detectPatterns(extracted);
    assert.ok(patterns.some((p) => p.patternType === 'workflow' && p.patternKey === 'workflow:coding->browsing_research'));
    assert.ok(patterns.some((p) => p.patternType === 'recurring_activity' && p.topics.includes('sqlite')));

    const prefs = extractPreferences(extracted);
    assert.ok(prefs.some((p) => p.dimension === 'tool_preference' && p.preferredValue === 'vscode'));
    assert.ok(prefs.some((p) => p.dimension === 'work_style' && p.preferredValue === 'deep_work'));

    // Run full consolidator end-to-end
    const consolidator = new MemoryConsolidator({
      behaviourRepository: ctx.behaviourRepo,
      memoryRepository: ctx.memoryRepo,
    });
    const result = await consolidator.consolidate();
    assert.equal(result.processedBehaviours, 5);
    assert.equal(result.extractedActivities, 4);
    assert.ok(result.patternsUpserted >= 2);
    assert.ok(result.preferencesUpserted >= 2);
    assert.equal(result.experiencesCreated, 4);
    assert.ok(result.relationshipsMapped >= 4);

    // Re-running consolidate immediately should be a no-op
    const secondResult = await consolidator.consolidate();
    assert.equal(secondResult.processedBehaviours, 0);

    // Stage 6: Memory Retrieval + Branch Tree Connections
    const retriever = createMemoryRetriever({
      memoryRepository: ctx.memoryRepo,
      activityRepository: ctx.activityRepo,
    });
    const tree = await retriever.retrieve({ query: 'sqlite memory pipeline' });
    assert.ok(tree.branches.length >= 1);
    const topBranch = tree.branches[0];
    assert.match(topBranch.taskTitle, /memory pipeline/i);
    assert.ok(topBranch.connectedExperiences.some((c) => c.relationType === 'continues_task'));
    assert.ok(topBranch.linkedPatterns.length >= 1);
    assert.ok(topBranch.linkedPreferences.length >= 1);

    // Memory-first Ask CEREBRO works offline from accumulated memories without touching raw screenshots
    const answer = await askAgent(ctx.activityDb, 'What did I work on with SQLite?', null, ctx.behaviourDb, retriever);
    assert.match(answer, /Recalled Task Memories/i);
    assert.match(answer, /SQLite|memory pipeline/i);
  } finally {
    await ctx.cleanup();
  }
});

test('supports Gemini enrichment in Experience Memory and exposes Memory Tree HTTP endpoints', async () => {
  const ctx = await setupAllDbs();
  let server;
  try {
    await ctx.activityRepo.openWindowSession({
      at: new Date(),
      appName: 'code',
      windowTitle: 'agent.js - CEREBRO',
      processId: 42,
    });

    await ctx.behaviourRepo.recordBehaviour({
      startedAt: new Date(Date.now() - 120_000),
      endedAt: new Date(Date.now() - 60_000),
      durationMs: 60_000,
      primaryApp: 'code',
      appsUsed: ['code'],
      category: 'coding',
      activitySummary: 'Updating agent.js to query memories first',
      detailedDescription: 'Refactored askAgent in VS Code to prioritize accumulated memory retrieval.',
      intentOrTask: 'Memory-first agent refactor',
      focusLevel: 'deep_work',
      tags: ['agent', 'memory', 'cerebro'],
      evidence: {
        filesTouched: [{ action: 'modified', path: '/repo/src/agent.js' }],
        inputStats: { keydowns: 95, clicks: 10, mouseMoves: 20 },
      },
      analysisSource: 'heuristic',
    });

    // Test Stage 4 Gemini enrichment directly
    const logs = await ctx.behaviourRepo.listBehavioursAfterId(0, 10);
    const extracted = extractImportantActivities(logs);
    const sourceMap = new Map(logs.map((l) => [l.id, l]));
    const geminiExps = await buildExperienceMemories(extracted, sourceMap, {
      apiKey: 'fake-key',
      generateFn: async () => JSON.stringify({
        taskTitle: 'Refactored CEREBRO Agent for Memory-First Retrieval',
        contextSummary: 'Updated agent.js in VS Code to use accumulated memories.',
        approach: 'Integrated memoryRetriever before SQL query generation.',
        outcome: 'Agent now answers past activity questions directly from memory.',
        status: 'completed',
        lessonsOrNotes: 'Prioritizes experiences, patterns, and preferences.',
      }),
    });
    assert.equal(geminiExps[0].analysisSource, 'gemini');
    assert.match(geminiExps[0].taskTitle, /Memory-First Retrieval/);

    // Verify mapMemoryRelationships pure output
    const rels = mapMemoryRelationships([{ id: 1, ...geminiExps[0] }], [{ id: 1, ...geminiExps[0] }], [], []);
    assert.equal(rels.length, 0);

    const consolidator = new MemoryConsolidator({
      behaviourRepository: ctx.behaviourRepo,
      memoryRepository: ctx.memoryRepo,
    });
    const retriever = createMemoryRetriever({
      memoryRepository: ctx.memoryRepo,
      activityRepository: ctx.activityRepo,
    });

    server = createServer({
      db: ctx.activityDb,
      behaviourDb: ctx.behaviourDb,
      memoryDb: ctx.memoryDb,
      config: { geminiApiKey: null },
      repository: ctx.activityRepo,
      behaviourRepository: ctx.behaviourRepo,
      memoryRepository: ctx.memoryRepo,
      memoryConsolidator: consolidator,
      memoryRetriever: retriever,
      trackerStatus: () => ({ running: true }),
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const consolidateRes = await fetch(`http://127.0.0.1:${port}/api/memory/consolidate`, { method: 'POST' }).then((r) => r.json());
    assert.equal(consolidateRes.result.experiencesCreated, 1);
    assert.equal(consolidateRes.stats.experiences, 1);

    const treeRes = await fetch(`http://127.0.0.1:${port}/api/memory/tree?q=agent`).then((r) => r.json());
    assert.equal(treeRes.branches.length, 1);

    const situationRes = await fetch(`http://127.0.0.1:${port}/api/memory/situation`).then((r) => r.json());
    assert.equal(situationRes.situation.appName, 'code');
    assert.ok(situationRes.branches.length >= 1);

    const askRes = await fetch(`http://127.0.0.1:${port}/api/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'What did I do in agent.js?' }),
    }).then((r) => r.json());
    assert.match(askRes.answer, /Memory-first agent refactor/i);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await ctx.cleanup();
  }
});
