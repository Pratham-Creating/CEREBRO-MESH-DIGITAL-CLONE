import { config } from './config.js';
import { createDatabase } from './db/database.js';
import { createRepository } from './db/repository.js';
import { createBehaviourRepository } from './db/behaviour-repository.js';
import { createMemoryRepository } from './db/memory-repository.js';
import { createPredictionRepository } from './db/prediction-repository.js';
import { BehaviourAnalyzer } from './behaviour/behaviour-analyzer.js';
import { MemoryConsolidator } from './memory/memory-pipeline.js';
import { createMemoryRetriever } from './memory/memory-retriever.js';
import { createPersonalRecallService } from './memory/personal-recall.js';
import { BehaviourPredictor } from './prediction/behaviour-predictor.js';
import { createServer } from './server.js';
import { ActivityTracker } from './tracker/activity-tracker.js';
import { createFileTracker } from './tracker/file-tracker.js';
import { createSystemSampler } from './tracker/system-sampler.js';
import { InputTracker } from './tracker/input-tracker.js';
import { ScreenshotTracker } from './tracker/screenshot-tracker.js';
import path from 'node:path';

const db = createDatabase({
  dbPath: config.activityDbPath,
  schemaUrl: new URL('./db/schema.sql', import.meta.url),
});
const repository = createRepository(db);
await db.migrate();

const behaviourDb = createDatabase({
  dbPath: config.behaviouralDbPath,
  schemaUrl: new URL('./db/behaviour-schema.sql', import.meta.url),
});
const behaviourRepository = createBehaviourRepository(behaviourDb);
await behaviourDb.migrate();

const memoryDb = createDatabase({
  dbPath: config.memoryDbPath,
  schemaUrl: new URL('./db/memory-schema.sql', import.meta.url),
});
const memoryRepository = createMemoryRepository(memoryDb);
const predictionRepository = createPredictionRepository(memoryDb);
await memoryDb.migrate();

const memoryRetriever = createMemoryRetriever({
  memoryRepository,
  activityRepository: repository,
});
const personalRecallService = createPersonalRecallService({
  activityRepository: repository,
  behaviourRepository,
  memoryRepository,
  predictionRepository,
});
const behaviourPredictor = new BehaviourPredictor({
  activityRepository: repository,
  behaviourRepository,
  memoryRetriever,
  predictionRepository,
  apiKey: config.geminiApiKey,
  model: config.geminiModel,
  cooldownMs: config.predictionCooldownMs,
  evaluationWindowMs: config.predictionEvalWindowMs,
});

const tracker = new ActivityTracker({
  repository,
  sampler: createSystemSampler(),
  pollIntervalMs: config.pollIntervalMs,
  clipboardCapture: config.clipboardCapture,
  excludedProcessNames: config.excludedProcessNames,
  onWindowChange: (snapshot, meta) => behaviourPredictor.onWindowOpened(snapshot, meta),
  onActivityTick: (snapshot, meta) => behaviourPredictor.onActivityTick(snapshot, meta),
});
const fileTracker = createFileTracker({ paths: config.watchPaths, repository });
const inputTracker = new InputTracker({ repository });
const screenshotTracker = new ScreenshotTracker({ 
  repository, 
  intervalMs: 10000, 
  outDir: path.resolve(process.cwd(), 'screenshots'),
  shouldSkip: () => tracker.isSensitiveOrIdle(),
});
const behaviourAnalyzer = new BehaviourAnalyzer({
  activityRepository: repository,
  behaviourRepository,
  apiKey: config.geminiApiKey,
  intervalMs: config.behaviourIntervalMs,
  model: config.geminiModel,
});
const memoryConsolidator = new MemoryConsolidator({
  behaviourRepository,
  memoryRepository,
  apiKey: config.geminiApiKey,
  model: config.geminiModel,
  intervalMs: config.memoryIntervalMs,
});

await tracker.start();
await fileTracker.start();
await inputTracker.start();
await screenshotTracker.start();
await behaviourAnalyzer.start();
await memoryConsolidator.start();
await behaviourPredictor.start();

const server = createServer({
  db,
  behaviourDb,
  config,
  repository,
  behaviourRepository,
  memoryRepository,
  predictionRepository,
  behaviourAnalyzer,
  memoryConsolidator,
  memoryRetriever,
  personalRecallService,
  behaviourPredictor,
  trackerStatus: () => ({
    running: tracker.running,
    pollIntervalMs: config.pollIntervalMs,
    clipboardCapture: config.clipboardCapture,
    watchedPaths: config.watchPaths.length,
    behaviourAnalyzerRunning: behaviourAnalyzer.running,
    behaviourIntervalMs: config.behaviourIntervalMs,
    behaviouralDbPath: behaviourDb.path,
    memoryConsolidatorRunning: memoryConsolidator.running,
    memoryDbPath: memoryDb.path,
    predictorRunning: behaviourPredictor.running,
    geminiConfigured: Boolean(config.geminiApiKey?.trim()),
  }),
});
server.listen(config.port, '127.0.0.1', () => {
  console.log(`Activity Tracker running at http://127.0.0.1:${config.port}`);
  console.log(`Raw Activity DB: ${db.path}`);
  console.log(`Behavioural DB:  ${behaviourDb.path}`);
  console.log(`Memory DB:       ${memoryDb.path}`);
});

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal}: stopping activity tracker`);
  server.close();
  await Promise.allSettled([
    tracker.stop(),
    fileTracker.stop(),
    inputTracker.stop(),
    screenshotTracker.stop(),
    behaviourAnalyzer.stop(),
    memoryConsolidator.stop(),
    behaviourPredictor.stop(),
  ]);
  await Promise.allSettled([db.close(), behaviourDb.close(), memoryDb.close()]);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

