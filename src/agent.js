import { GoogleGenAI } from '@google/genai';
import fs from 'node:fs/promises';

function formatMemoryAnswerOffline(query, retrieved) {
  const { branches = [], patterns = [], preferences = [] } = retrieved;
  const sections = [];

  if (branches.length > 0) {
    sections.push('**Recalled Task Memories:**');
    for (const b of branches.slice(0, 4)) {
      const relatedNote = b.connectedExperiences?.length
        ? ` (connected to ${b.connectedExperiences.length} related timeline ${b.connectedExperiences.length === 1 ? 'memory' : 'memories'})`
        : '';
      sections.push(`• **${b.taskTitle}** [${b.category.replace(/_/g, ' ')}] — ${b.approach} Outcome: ${b.outcome}${relatedNote}`);
    }
  }
  if (patterns.length > 0) {
    sections.push('\n**Observed Patterns & Routines:**');
    for (const p of patterns.slice(0, 3)) {
      sections.push(`• ${p.title}: ${p.description}`);
    }
  }
  if (preferences.length > 0) {
    sections.push('\n**Demonstrated Preferences:**');
    for (const pref of preferences.slice(0, 3)) {
      sections.push(`• ${pref.statement}`);
    }
  }

  if (!sections.length) {
    return `I checked my accumulated memories for "${query}", but haven't consolidated matching memories yet. Try running Memory Consolidation or ask after more activity is recorded.`;
  }
  return sections.join('\n');
}

export async function askAgent(db, userQuery, apiKey, behaviourDb = null, memoryRetriever = null, personalRecallService = null) {
  if (personalRecallService) {
    try {
      const recallResult = await personalRecallService.recall(userQuery, { apiKey });
      if (recallResult?.records?.length > 0) {
        return recallResult.answer;
      }
    } catch (err) {
      console.error('Personal recall failed:', err.message);
    }
  }

  // Memory-first retrieval: answer from accumulated memories without scanning raw screenshots/logs
  let retrievedMemories = null;
  if (memoryRetriever) {
    try {
      retrievedMemories = await memoryRetriever.retrieve({ query: userQuery, limit: 8 });
    } catch (err) {
      console.error('Memory retrieval failed:', err.message);
    }
  }

  const hasMemories = Boolean(
    retrievedMemories &&
    (retrievedMemories.branches.length > 0 ||
      retrievedMemories.patterns.length > 0 ||
      retrievedMemories.preferences.length > 0),
  );

  if (!apiKey) {
    if (hasMemories) {
      return formatMemoryAnswerOffline(userQuery, retrievedMemories);
    }
    return "Error: GEMINI_API_KEY is not set in your .env file. Please add it to use the CEREBRO Digital Clone AI (or consolidate memories to query offline).";
  }

  const ai = new GoogleGenAI({ apiKey: apiKey.trim() });
  const modelsToTry = ['gemini-2.5-flash', 'gemini-2.0-flash'];
  
  async function safeGenerate(promptText, images = []) {
    const parts = [{ text: promptText }];
    for (const imgBuffer of images) {
      parts.push({
        inlineData: {
          data: imgBuffer.toString('base64'),
          mimeType: "image/png"
        }
      });
    }

    for (const model of modelsToTry) {
      try {
        const res = await ai.models.generateContent({ model, contents: parts });
        return res.text;
      } catch (e) {
        // Log locally, but continue trying next model
        console.error(`Model ${model} failed:`, e.message);
      }
    }
    throw new Error('All available models failed or rejected the request (Check quota or API key).');
  }

  if (hasMemories) {
    const memoryContext = {
      experienceMemories: retrievedMemories.branches.map((b) => ({
        taskTitle: b.taskTitle,
        category: b.category,
        occurredAt: b.occurredAt,
        endedAt: b.endedAt,
        contextSummary: b.contextSummary,
        approach: b.approach,
        outcome: b.outcome,
        status: b.status,
        connectedTimelines: (b.connectedExperiences || []).map((c) => ({
          taskTitle: c.taskTitle,
          relationType: c.relationType,
          reason: c.reason,
          occurredAt: c.occurredAt,
        })),
      })),
      patterns: retrievedMemories.patterns.map((p) => ({
        type: p.patternType,
        title: p.title,
        description: p.description,
        frequencyCount: p.frequencyCount,
      })),
      preferences: retrievedMemories.preferences.map((p) => ({
        dimension: p.dimension,
        statement: p.statement,
        confidence: p.confidence,
      })),
    };

    const memoryPrompt = `You are CEREBRO, the user's minimalist and stylish digital clone assistant.
Answer the user's question using ONLY their accumulated long-term memories below (task experiences, connected timelines, recurring patterns, and preferences) — do NOT claim to inspect raw screenshots.
User question: "${userQuery}"

Accumulated Memories:
${JSON.stringify(memoryContext, null, 2)}

Provide a helpful, friendly, and concise answer speaking as CEREBRO. Highlight relevant past tasks, approaches, outcomes, routines, or preferences where helpful.`;

    try {
      return await safeGenerate(memoryPrompt);
    } catch (e) {
      return formatMemoryAnswerOffline(userQuery, retrievedMemories);
    }
  }
  
  const activitySchema = `
Database: "activity" (raw activity_tracker.db)
CREATE TABLE activity_events (
  id INTEGER PRIMARY KEY,
  occurred_at TEXT, -- format 'YYYY-MM-DD HH:MM:SS'
  event_type TEXT, -- window_focus, input_batch, screenshot, file_modified, network_activity, etc.
  app_name TEXT, -- e.g. 'vscode', 'firefox', 'kitty', 'antigravity', 'chatgpt'
  window_title TEXT, -- e.g. 'index.js - project - Visual Studio Code'
  data TEXT -- JSON string
);
CREATE TABLE window_sessions (
  id INTEGER PRIMARY KEY,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  app_name TEXT,
  window_title TEXT
);`;

  const behaviourSchema = behaviourDb ? `
Database: "behavioural" (separate behavioural_tracker.db — stores semantic descriptions of what the user was actually doing)
CREATE TABLE behaviour_logs (
  id INTEGER PRIMARY KEY,
  started_at TEXT,
  ended_at TEXT,
  duration_ms INTEGER,
  primary_app TEXT,
  apps_used TEXT, -- JSON array
  category TEXT, -- coding, debugging, browsing_research, writing_docs, communication, design, media_entertainment, system_admin, idle, other
  activity_summary TEXT, -- concise summary of what user was doing
  detailed_description TEXT, -- detailed description of user behaviour in this time period
  intent_or_task TEXT,
  focus_level TEXT, -- deep_work, active, light_browsing, fragmented, idle
  tags TEXT, -- JSON array
  evidence TEXT, -- JSON metadata
  analysis_source TEXT -- 'gemini' or 'heuristic'
);` : '';

  const prompt1 = `You are a data assistant for CEREBRO Digital Clone. You have access to local SQLite databases tracking the user's computer activity.
${activitySchema}
${behaviourSchema}

User question: "${userQuery}"

${behaviourDb
  ? `Return ONLY valid JSON with two keys: {"database": "behavioural" | "activity", "sql": "SELECT ... LIMIT 50"}.
Choose "behavioural" when the user asks what they were doing, their behaviour, habits, focus, tasks, or summaries over time. Choose "activity" when they ask about raw events, exact app durations, files modified, screenshots, or window titles.`
  : `Write ONLY a raw SQLite SELECT query to fetch the necessary data to answer this question. Do not include markdown formatting, backticks, or explanations.`}
If you need today's date in UTC (since timestamps are stored in UTC), use date('now'). Limit the query to 50 rows.
IMPORTANT: 'screenshot' events in activity_events have NULL app_name and window_title. If querying activity_events for visual context of a specific app or task, JOIN screenshot events with window_sessions:
SELECT s.data, s.occurred_at, w.window_title FROM activity_events s JOIN window_sessions w ON s.occurred_at BETWEEN w.started_at AND w.ended_at WHERE s.event_type = 'screenshot' AND w.window_title LIKE '%keyword%';`;

  let sql;
  let targetDb = 'activity';
  try {
    const rawResponse = await safeGenerate(prompt1);
    const cleaned = rawResponse.replace(/```json|```sql|```/gi, '').trim();
    if (behaviourDb && cleaned.startsWith('{')) {
      try {
        const parsed = JSON.parse(cleaned);
        targetDb = parsed.database === 'behavioural' ? 'behavioural' : 'activity';
        sql = String(parsed.sql || '').trim();
      } catch {
        sql = cleaned;
      }
    } else {
      sql = cleaned;
    }
  } catch(e) {
    return 'Error generating query: ' + e.message;
  }

  let dbResult;
  let imagesToPass = [];
  try {
    if (!sql.toUpperCase().startsWith('SELECT')) return "Refusing to run non-SELECT query: " + sql;
    const activeConnection = targetDb === 'behavioural' && behaviourDb ? behaviourDb : db;
    const [rows] = await activeConnection.query(sql);
    
    // Extract screenshots if present in rows
    if (rows && rows.length > 0) {
      for (const row of rows) {
        if (row.data) {
          try {
            const dataObj = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
            if (dataObj && dataObj.path && dataObj.path.toLowerCase().endsWith('.png')) {
              const imgBuffer = await fs.readFile(dataObj.path);
              imagesToPass.push(imgBuffer);
            }
          } catch(err) {
            // ignore JSON parse errors or file read errors
          }
        }
      }
    }
    
    // limit images to 3 to avoid payload too large
    if (imagesToPass.length > 3) {
      imagesToPass = imagesToPass.slice(0, 3);
    }

    dbResult = JSON.stringify(rows).substring(0, 10000); 
  } catch (e) {
    dbResult = "Error executing query: " + e.message;
  }
  
  const prompt2 = `You are CEREBRO, the user's minimalist and stylish digital clone assistant.
User question: "${userQuery}"

Database queried: ${targetDb}
SQL Query executed: ${sql}
Query Result: ${dbResult}

Provide a helpful, friendly, and concise answer to the user based on the database results. If screenshots were attached, use them to provide a detailed and exact answer to the user's question. Speak as CEREBRO. Keep the answer stylish and clear.`;

  try {
    const finalRes = await safeGenerate(prompt2, imagesToPass);
    return finalRes;
  } catch (e) {
    return "Error generating answer: " + e.message;
  }
}
