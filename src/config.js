import 'dotenv/config';
import os from 'node:os';
import path from 'node:path';

function list(value = '') {
  return value.split(';').map((item) => item.trim()).filter(Boolean);
}

function expandHome(target) {
  if (target === '~') return os.homedir();
  if (target.startsWith('~/')) return path.join(os.homedir(), target.slice(2));
  return target;
}

const clipboardCapture = process.env.CLIPBOARD_CAPTURE || 'metadata';
if (!['none', 'metadata', 'text'].includes(clipboardCapture)) {
  throw new Error('CLIPBOARD_CAPTURE must be none, metadata, or text');
}

export const config = {
  port: Number(process.env.PORT || 3210),
  pollIntervalMs: Math.max(Number(process.env.POLL_INTERVAL_MS || 2000), 500),
  watchPaths: list(process.env.WATCH_PATHS).map(expandHome),
  clipboardCapture,
  excludedProcessNames: new Set(list(process.env.EXCLUDED_PROCESS_NAMES).map((name) => name.toLowerCase())),
  activityDbPath: expandHome(process.env.ACTIVITY_DB_PATH || path.resolve(process.cwd(), 'activity_tracker.db')),
  behaviouralDbPath: expandHome(process.env.BEHAVIOURAL_DB_PATH || path.resolve(process.cwd(), 'behavioural_tracker.db')),
  memoryDbPath: expandHome(process.env.MEMORY_DB_PATH || path.resolve(process.cwd(), 'cerebro_memory.db')),
  behaviourIntervalMs: Math.max(Number(process.env.BEHAVIOUR_INTERVAL_MS || 60000), 10000),
  memoryIntervalMs: Math.max(Number(process.env.MEMORY_INTERVAL_MS || 120000), 15000),
  predictionCooldownMs: Math.max(Number(process.env.PREDICTION_COOLDOWN_MS || 15000), 1000),
  predictionEvalWindowMs: Math.max(Number(process.env.PREDICTION_EVAL_WINDOW_MS || 60000), 5000),
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.5-flash',
  geminiApiKey: process.env.GEMINI_API_KEY,
};
