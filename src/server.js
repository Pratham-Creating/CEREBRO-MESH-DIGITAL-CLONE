import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { askAgent } from './agent.js';

const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

function sendJson(response, status, payload) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(payload));
}

function readJsonBody(request, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large'));
        request.destroy();
        return;
      }
      body += chunk.toString();
    });
    request.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    request.on('error', reject);
  });
}

export function createServer({
  db,
  behaviourDb = null,
  config,
  repository,
  behaviourRepository = null,
  memoryRepository = null,
  predictionRepository = null,
  behaviourAnalyzer = null,
  memoryConsolidator = null,
  memoryRetriever = null,
  personalRecallService = null,
  behaviourPredictor = null,
  trackerStatus,
}) {
  return http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      
      if (request.method === 'POST' && url.pathname === '/api/ask') {
        const { query } = await readJsonBody(request);
        if (!query || !String(query).trim()) {
          return sendJson(response, 400, { error: 'Missing query parameter' });
        }
        const cleanQuery = String(query).trim();
        if (personalRecallService) {
          const recallResult = await personalRecallService.recall(cleanQuery, {
            apiKey: config.geminiApiKey,
            model: config.geminiModel,
          }).catch(() => null);
          if (recallResult?.records?.length > 0) {
            return sendJson(response, 200, {
              answer: recallResult.answer,
              records: recallResult.records,
              databasesSearched: recallResult.databasesSearched,
            });
          }
        }
        const answer = await askAgent(db, cleanQuery, config.geminiApiKey, behaviourDb, memoryRetriever, personalRecallService);
        return sendJson(response, 200, { answer });
      }

      if (url.pathname === '/api/brain') {
        if (!personalRecallService) return sendJson(response, 200, { centerNode: { stats: {} }, lobes: [] });
        const brain = await personalRecallService.getBrainMap();
        return sendJson(response, 200, brain);
      }

      if (request.method === 'POST' && url.pathname === '/api/recall') {
        if (!personalRecallService) return sendJson(response, 503, { error: 'Personal recall service unavailable' });
        const { query } = await readJsonBody(request);
        if (!query || !String(query).trim()) {
          return sendJson(response, 400, { error: 'Missing query parameter' });
        }
        const result = await personalRecallService.recall(String(query).trim(), {
          apiKey: config.geminiApiKey,
          model: config.geminiModel,
        });
        return sendJson(response, 200, result);
      }

      if (request.method === 'POST' && url.pathname === '/api/memory/consolidate') {
        if (!memoryConsolidator) return sendJson(response, 503, { error: 'Memory consolidator unavailable' });
        if (behaviourAnalyzer) {
          await behaviourAnalyzer.analyzeNow({ minDurationMs: 1000 }).catch(() => null);
        }
        const result = await memoryConsolidator.consolidate();
        const stats = memoryRepository ? await memoryRepository.getMemoryStats() : null;
        return sendJson(response, 200, { result, stats });
      }

      if (url.pathname === '/api/memory/tree') {
        if (!memoryRetriever) {
          return sendJson(response, 200, { query: '', branches: [], patterns: [], preferences: [], stats: {} });
        }
        const tree = await memoryRetriever.retrieve({
          query: url.searchParams.get('q') || '',
          limit: url.searchParams.get('limit') || 20,
        });
        return sendJson(response, 200, tree);
      }

      if (url.pathname === '/api/memory/situation') {
        if (!memoryRetriever) {
          return sendJson(response, 200, { situation: null, query: '', branches: [], patterns: [], preferences: [], stats: {} });
        }
        const tree = await memoryRetriever.retrieveForCurrentSituation({
          limit: url.searchParams.get('limit') || 12,
        });
        return sendJson(response, 200, tree);
      }

      if (url.pathname === '/api/memory/stats') {
        if (!memoryRepository) {
          return sendJson(response, 200, { extractedActivities: 0, patterns: 0, preferences: 0, experiences: 0, relationships: 0 });
        }
        const stats = await memoryRepository.getMemoryStats();
        return sendJson(response, 200, stats);
      }

      if (url.pathname === '/api/predictions') {
        if (!predictionRepository) {
          return sendJson(response, 200, { predictions: [], stats: { totalPredictions: 0 } });
        }
        const [predictions, stats] = await Promise.all([
          predictionRepository.listPredictions({
            limit: url.searchParams.get('limit') || 50,
            outcome: url.searchParams.get('outcome') || undefined,
            app: url.searchParams.get('app') || undefined,
          }),
          predictionRepository.getPredictionStats(),
        ]);
        return sendJson(response, 200, { predictions, stats });
      }

      if (request.method === 'POST' && url.pathname === '/api/predictions/predict-now') {
        if (!behaviourPredictor) return sendJson(response, 503, { error: 'Behaviour predictor unavailable' });
        const sessions = await repository.listSessions({ limit: 2 });
        const current = sessions[0];
        if (!current) return sendJson(response, 200, { predicted: false, message: 'No active window session recorded yet' });
        const prediction = await behaviourPredictor.onWindowOpened(
          {
            appName: current.appName,
            windowTitle: current.windowTitle,
            processId: current.processId,
            at: new Date(),
          },
          {
            privateApp: current.windowTitle === '[excluded application]',
            previousSnapshot: sessions[1] || null,
            force: true,
          },
        );
        return sendJson(response, 200, { predicted: Boolean(prediction), prediction });
      }

      if (request.method === 'POST' && url.pathname === '/api/predictions/evaluate') {
        if (!behaviourPredictor) return sendJson(response, 503, { error: 'Behaviour predictor unavailable' });
        const evaluated = await behaviourPredictor.evaluatePendingPredictions();
        const stats = predictionRepository ? await predictionRepository.getPredictionStats() : null;
        return sendJson(response, 200, { evaluatedCount: evaluated.length, evaluated, stats });
      }

      const feedbackMatch = url.pathname.match(/^\/api\/predictions\/(\d+)\/feedback$/);
      if (request.method === 'POST' && feedbackMatch) {
        if (!predictionRepository) return sendJson(response, 503, { error: 'Prediction repository unavailable' });
        const payload = await readJsonBody(request);
        const updated = await predictionRepository.saveFeedback(Number(feedbackMatch[1]), {
          rating: payload.rating,
          label: payload.label,
          note: payload.note,
        });
        if (!updated) return sendJson(response, 404, { error: 'Prediction not found' });
        return sendJson(response, 200, { prediction: updated });
      }

      if (url.pathname === '/api/predictions/dataset') {
        if (!predictionRepository) return sendJson(response, 200, { count: 0, rows: [] });
        const rows = await predictionRepository.exportDataset({
          limit: url.searchParams.get('limit') || 1000,
        });
        const format = url.searchParams.get('format') || 'json';
        if (format === 'jsonl') {
          const ndjson = rows.map((r) => JSON.stringify(r)).join('\n');
          response.writeHead(200, {
            'content-type': 'application/x-ndjson; charset=utf-8',
            'content-disposition': 'attachment; filename="cerebro_behaviour_dataset.jsonl"',
            'cache-control': 'no-store',
          });
          return response.end(ndjson);
        }
        return sendJson(response, 200, { count: rows.length, rows });
      }

      if (request.method === 'POST' && url.pathname === '/api/behaviours/analyze') {
        if (!behaviourAnalyzer) return sendJson(response, 503, { error: 'Behaviour analyzer unavailable' });
        const entry = await behaviourAnalyzer.analyzeNow({ minDurationMs: 1000 });
        return sendJson(response, 200, { analyzed: Boolean(entry), entry });
      }

      if (url.pathname === '/api/behaviours') {
        if (!behaviourRepository) return sendJson(response, 200, { behaviours: [] });
        const behaviours = await behaviourRepository.listBehaviours({
          limit: url.searchParams.get('limit'),
          category: url.searchParams.get('category'),
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          search: url.searchParams.get('q'),
        });
        return sendJson(response, 200, { behaviours });
      }

      if (url.pathname === '/api/behaviours/summary') {
        if (!behaviourRepository) {
          return sendJson(response, 200, { totalEntries: 0, totalDurationMs: 0, byCategory: [], byFocusLevel: [], byApp: [] });
        }
        const summary = await behaviourRepository.getBehaviourSummary({
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
        });
        return sendJson(response, 200, summary);
      }

      if (url.pathname === '/api/health') return sendJson(response, 200, { ok: true, tracker: trackerStatus() });
      if (url.pathname === '/api/events') {
        const events = await repository.listEvents({ limit: url.searchParams.get('limit'), type: url.searchParams.get('type'), from: url.searchParams.get('from'), to: url.searchParams.get('to') });
        return sendJson(response, 200, { events });
      }
      if (url.pathname === '/api/sessions') {
        const sessions = await repository.listSessions({ limit: url.searchParams.get('limit'), from: url.searchParams.get('from'), to: url.searchParams.get('to') });
        return sendJson(response, 200, { sessions });
      }
      if (url.pathname === '/api/dashboard') {
        const dashboard = await repository.dashboard({ from: url.searchParams.get('from'), to: url.searchParams.get('to') });
        return sendJson(response, 200, dashboard);
      }
      const requested = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const target = path.resolve(publicDir, requested);
      if (!target.startsWith(publicDir) || !contentTypes[path.extname(target)]) return sendJson(response, 404, { error: 'Not found' });
      const content = await fs.readFile(target);
      response.writeHead(200, { 'content-type': contentTypes[path.extname(target)], 'cache-control': 'no-store' });
      response.end(content);
    } catch (error) {
      if (error.code === 'ENOENT') return sendJson(response, 404, { error: 'Not found' });
      console.error('request failed', error);
      return sendJson(response, 500, { error: 'Unexpected server error' });
    }
  });
}
