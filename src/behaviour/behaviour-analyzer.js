import { GoogleGenAI } from '@google/genai';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sqlDate } from '../db/repository.js';
import { normalizeAppName } from '../tracker/app-normalizer.js';

const CHECKPOINT_KEY = 'last_analyzed_at';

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

const ALLOWED_FOCUS_LEVELS = new Set([
  'deep_work',
  'active',
  'light_browsing',
  'fragmented',
  'idle',
]);

export function parseSqlDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  const iso = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatDurationHuman(ms) {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min}m ${remSec}s` : `${min}m`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hrs}h ${remMin}m` : `${hrs}h`;
}

function isExcludedTitle(title) {
  return title === '[excluded application]';
}

const EDITOR_APPS = /vscode|code|cursor|antigravity|windsurf|idea|pycharm|webstorm|clion|nvim|vim|zed|sublime|eclipse|kitty|alacritty|wezterm|ghostty|konsole|gnome-terminal|terminator|foot|powershell|terminal|bash|zsh/;
const BROWSER_APPS = /firefox|chrome|chromium|brave|edge|zen|safari|opera|vivaldi/;
const AI_STANDALONE_APPS = /chatgpt|claude|perplexity|copilot/;
const AI_ASSISTANT_TITLES = /chatgpt|openai|claude|gemini|copilot|perplexity|deepseek|poe|phind/;
const TUTORIAL_TITLES = /youtube|udemy|coursera|pluralsight|egghead|freecodecamp|tutorial|walkthrough|crash course|lecture/;
const DEV_DOCS_TITLES = /github|gitlab|stackoverflow|mdn|localhost|127\.0\.0\.1|docs\.|documentation|api reference|sqlite|npm|pypi|react|node/;

export function classifyWindowRole(appName = '', windowTitle = '') {
  if (isExcludedTitle(windowTitle)) return 'excluded';
  const app = String(normalizeAppName(appName) || appName || '').toLowerCase();
  const title = String(windowTitle || '').toLowerCase();

  if (AI_STANDALONE_APPS.test(app)) return 'ai_assistant';
  if (EDITOR_APPS.test(app)) return 'editor';
  if (/slack|discord|teams|telegram|signal|whatsapp|gmail|outlook|thunderbird|zoom|meet/.test(app) || /slack|discord|gmail|inbox|whatsapp|telegram|microsoft teams|google meet/.test(title)) {
    return 'communication';
  }
  if (/figma|gimp|inkscape|blender|krita|canva|photoshop/.test(app) || /figma|canva/.test(title)) {
    return 'design';
  }
  if (/obsidian|notion|libreoffice|winword|word|typora|zathura|okular|evince/.test(app) || /google docs|notion|confluence|readme|\.md|\.docx|\.pdf/.test(title)) {
    return 'writing';
  }
  if (BROWSER_APPS.test(app) || /vlc|mpv/.test(app)) {
    if (AI_ASSISTANT_TITLES.test(title)) return 'ai_assistant';
    if (TUTORIAL_TITLES.test(title)) return 'tutorial_video';
    if (DEV_DOCS_TITLES.test(title)) return 'dev_docs';
    if (/netflix|twitch|spotify|prime video|reddit|instagram|tiktok/.test(title) || /spotify|vlc|mpv/.test(app)) {
      return 'media';
    }
    return BROWSER_APPS.test(app) ? 'browser_other' : 'media';
  }
  return 'other';
}

function areRolesCompatibleWorkflow(rolesSet) {
  const hasEditor = rolesSet.has('editor');
  const hasDesign = rolesSet.has('design');
  const hasWriting = rolesSet.has('writing');
  const hasWorkApp = hasEditor || hasDesign || hasWriting;

  if (hasWorkApp && (rolesSet.has('ai_assistant') || rolesSet.has('tutorial_video') || rolesSet.has('dev_docs'))) {
    return true;
  }
  // Single role or editor+editor (e.g. code + kitty)
  const nonWorkRoles = [...rolesSet].filter((r) => !['editor', 'design', 'writing'].includes(r));
  return nonWorkRoles.length === 0 || (rolesSet.size === 1);
}

/**
 * Segment raw activity into cohesive cross-app behavioural episodes instead of fixed 1-minute slices.
 */
export function segmentActivityIntoEpisodes(windowData, fromDate, toDate, { maxEpisodeMs = 15 * 60_000, mergeGapMs = 90_000 } = {}) {
  const fromMs = fromDate.getTime();
  const toMs = toDate.getTime();
  const sessions = (windowData?.sessions || [])
    .map((s) => {
      const startMs = Math.max(fromMs, parseSqlDate(s.startedAt)?.getTime() ?? fromMs);
      const endMs = Math.min(toMs, parseSqlDate(s.endedAt)?.getTime() ?? toMs);
      return {
        ...s,
        startMs,
        endMs: Math.max(startMs, endMs),
        role: classifyWindowRole(s.appName, s.windowTitle),
      };
    })
    .filter((s) => s.endMs >= s.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  const events = windowData?.events || [];
  if (sessions.length === 0) {
    return events.length > 0 ? [{ startMs: fromMs, endMs: toMs }] : [];
  }

  const idleBreaks = events
    .filter((e) => e.type === 'idle_started')
    .map((e) => parseSqlDate(e.occurredAt)?.getTime())
    .filter((t) => t != null);

  const episodes = [];
  let current = {
    startMs: sessions[0].startMs,
    endMs: sessions[0].endMs,
    roles: new Set([sessions[0].role]),
    apps: new Set([sessions[0].appName]),
  };

  for (let i = 1; i < sessions.length; i++) {
    const seg = sessions[i];
    const gap = seg.startMs - current.endMs;
    const spanIfMerged = seg.endMs - current.startMs;
    const hasIdleBetween = idleBreaks.some((t) => t >= current.endMs && t <= seg.startMs);

    const candidateRoles = new Set([...current.roles, seg.role]);
    const sameApp = current.apps.has(seg.appName);
    const compatible = sameApp || areRolesCompatibleWorkflow(candidateRoles);

    // Check if there is a brief transient lookup (< 20s) before returning to an earlier role
    const nextSeg = sessions[i + 1];
    const quickBounceBack = nextSeg && (seg.endMs - seg.startMs <= 20_000) && current.roles.has(nextSeg.role);

    if (!hasIdleBetween && gap <= mergeGapMs && spanIfMerged <= maxEpisodeMs && (compatible || quickBounceBack)) {
      current.endMs = Math.max(current.endMs, seg.endMs);
      current.roles.add(seg.role);
      if (seg.appName) current.apps.add(seg.appName);
    } else {
      episodes.push({ startMs: current.startMs, endMs: current.endMs });
      current = {
        startMs: seg.startMs,
        endMs: seg.endMs,
        roles: new Set([seg.role]),
        apps: new Set([seg.appName]),
      };
    }
  }
  episodes.push({ startMs: current.startMs, endMs: current.endMs });
  return episodes;
}

/**
 * Aggregate raw activity events and window sessions into a structured summary for [fromDate, toDate].
 */
export function summarizeActivityWindow(windowData, fromDate, toDate) {
  const fromMs = fromDate.getTime();
  const toMs = toDate.getTime();
  const events = windowData?.events || [];
  const sessions = windowData?.sessions || [];

  const appDurations = new Map();
  const titleDurations = new Map();
  const excludedIntervals = [];
  let hasExcluded = false;

  for (const session of sessions) {
    const startMs = Math.max(fromMs, parseSqlDate(session.startedAt)?.getTime() ?? fromMs);
    const endMs = Math.min(toMs, parseSqlDate(session.endedAt)?.getTime() ?? toMs);
    const overlapMs = Math.max(0, endMs - startMs);
    const appName = normalizeAppName(session.appName) || 'Desktop';
    const title = session.windowTitle || '';

    if (isExcludedTitle(title)) {
      hasExcluded = true;
      excludedIntervals.push([startMs, endMs]);
    }

    appDurations.set(appName, (appDurations.get(appName) || 0) + overlapMs);
    const titleKey = `${appName}|||${title}`;
    titleDurations.set(titleKey, (titleDurations.get(titleKey) || 0) + overlapMs);
  }

  let keydowns = 0;
  let clicks = 0;
  let mouseMoves = 0;
  let idleEvents = 0;
  let clipboardEvents = 0;
  const clipboardSnippets = [];
  const networkTargets = new Set();
  const filesTouched = new Map();
  const screenshotCandidates = [];

  for (const evt of events) {
    if (evt.windowTitle && isExcludedTitle(evt.windowTitle)) {
      hasExcluded = true;
    }

    if (evt.type === 'window_focus' && evt.appName) {
      const cleanEvtApp = normalizeAppName(evt.appName) || evt.appName;
      if (!appDurations.has(cleanEvtApp)) {
        appDurations.set(cleanEvtApp, 0);
        const titleKey = `${cleanEvtApp}|||${evt.windowTitle || ''}`;
        if (!titleDurations.has(titleKey)) titleDurations.set(titleKey, 0);
      }
    } else if (evt.type === 'input_batch' && Array.isArray(evt.data)) {
      for (const item of evt.data) {
        if (item.type === 'keydown') keydowns++;
        else if (item.type === 'mousedown') clicks++;
        else if (item.type === 'mousemove') mouseMoves++;
      }
    } else if (evt.type === 'file_created' || evt.type === 'file_modified' || evt.type === 'file_deleted') {
      const filePath = evt.data?.path;
      if (filePath) {
        filesTouched.set(filePath, {
          action: evt.type.replace('file_', ''),
          path: filePath,
          name: path.basename(filePath),
          extension: evt.data?.extension || path.extname(filePath).toLowerCase() || null,
        });
      }
    } else if (evt.type === 'screenshot' && evt.data?.path) {
      const shotMs = parseSqlDate(evt.occurredAt)?.getTime();
      const insideExcluded = shotMs != null && excludedIntervals.some(([s, e]) => shotMs >= s && shotMs <= e);
      if (!insideExcluded) {
        screenshotCandidates.push({ path: evt.data.path, occurredAt: evt.occurredAt });
      }
    } else if (evt.type === 'clipboard_changed') {
      clipboardEvents++;
      if (evt.data?.text && typeof evt.data.text === 'string') {
        clipboardSnippets.push(evt.data.text.slice(0, 120));
      }
    } else if (evt.type === 'network_activity' && Array.isArray(evt.data?.connections)) {
      for (const conn of evt.data.connections.slice(0, 10)) {
        if (conn.remoteAddress) {
          networkTargets.add(`${conn.remoteAddress}:${conn.remotePort || ''}`);
        }
      }
    } else if (evt.type === 'idle_started' || evt.type === 'idle_ended') {
      idleEvents++;
    }
  }

  const sortedApps = [...appDurations.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([appName, durationMs]) => ({ appName, durationMs }));

  const totalAppMs = sortedApps.reduce((sum, a) => sum + a.durationMs, 0);
  const appTimeBreakdown = sortedApps.map((a) => ({
    ...a,
    percent: totalAppMs > 0 ? Math.round((a.durationMs / totalAppMs) * 100) : 0,
  }));

  const sortedTitles = [...titleDurations.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, durationMs]) => {
      const [appName, windowTitle] = key.split('|||');
      return {
        appName,
        windowTitle,
        durationMs,
        role: classifyWindowRole(appName, windowTitle),
      };
    });

  const windowSwitches = Math.max(0, sessions.length - 1);
  const detectedRoles = [...new Set(sortedTitles.map((w) => w.role).filter((r) => r && r !== 'excluded'))];

  const primaryApp = sortedApps[0]?.appName || null;
  const appsUsed = sortedApps.map((a) => a.appName);

  // Pick up to 3 evenly spaced screenshots from the period
  let selectedScreenshots = screenshotCandidates;
  if (screenshotCandidates.length > 3) {
    selectedScreenshots = [
      screenshotCandidates[0],
      screenshotCandidates[Math.floor(screenshotCandidates.length / 2)],
      screenshotCandidates[screenshotCandidates.length - 1],
    ];
  }

  const allIdleOnly =
    sortedApps.length === 0 &&
    keydowns === 0 &&
    clicks === 0 &&
    filesTouched.size === 0 &&
    events.every((e) => e.type === 'idle_started');

  return {
    startedAt: fromDate,
    endedAt: toDate,
    durationMs: Math.max(0, toMs - fromMs),
    hasSignal: events.length > 0 || sessions.length > 0,
    hasExcluded,
    allIdleOnly,
    primaryApp,
    appsUsed,
    appBreakdown: sortedApps,
    appTimeBreakdown,
    windowBreakdown: sortedTitles.slice(0, 12),
    windowSwitches,
    detectedRoles,
    inputStats: { keydowns, clicks, mouseMoves },
    filesTouched: [...filesTouched.values()],
    screenshotPaths: selectedScreenshots.map((s) => s.path),
    totalScreenshots: screenshotCandidates.length,
    clipboardEvents,
    clipboardSnippets: clipboardSnippets.slice(0, 3),
    networkConnectionsCount: networkTargets.size,
    idleEvents,
    eventCount: events.length,
    sessionCount: sessions.length,
  };
}

/**
 * Determine whether the user actually performed meaningful activity during the window,
 * rather than simply leaving a window open with zero interaction.
 */
export function hasMeaningfulActivity(summary) {
  if (!summary || !summary.hasSignal || summary.allIdleOnly) return false;

  const { keydowns = 0, clicks = 0, mouseMoves = 0 } = summary.inputStats || {};
  const hasInput = keydowns >= 1 || clicks >= 1 || mouseMoves >= 5;
  const hasFileWork = (summary.filesTouched?.length || 0) >= 1;
  const hasClipboard = (summary.clipboardEvents || 0) >= 1;
  const hasActiveSwitching = (summary.windowSwitches || 0) >= 1 && (mouseMoves >= 2 || (summary.totalScreenshots || 0) >= 2);

  if (!hasInput && !hasFileWork && !hasClipboard && !hasActiveSwitching) {
    return false;
  }

  if ((summary.durationMs || 0) < 3000 && keydowns === 0 && !hasFileWork && !hasClipboard) {
    return false;
  }

  return true;
}

function classifyAppAndTitle(appName = '', windowTitle = '') {
  const app = appName.toLowerCase();
  const title = windowTitle.toLowerCase();

  if (isExcludedTitle(windowTitle)) return 'other';

  if (/youtube|netflix|twitch|spotify|vlc|mpv|prime video|reddit|instagram|tiktok/.test(title) || /spotify|vlc|mpv/.test(app)) {
    return 'media_entertainment';
  }
  if (/slack|discord|teams|telegram|signal|whatsapp|gmail|outlook|thunderbird|zoom|meet/.test(app) || /slack|discord|gmail|inbox|whatsapp|telegram|microsoft teams|google meet/.test(title)) {
    return 'communication';
  }
  if (/figma|gimp|inkscape|blender|krita|canva|photoshop/.test(app) || /figma|canva/.test(title)) {
    return 'design';
  }
  if (/debug|error|exception|stack trace|traceback|test|jest|vitest|pytest|devtools|inspector/.test(title)) {
    return 'debugging';
  }
  if (/code|cursor|antigravity|windsurf|idea|pycharm|webstorm|clion|nvim|vim|zed|sublime|eclipse/.test(app) || /visual studio code|\.js|\.ts|\.py|\.java|\.go|\.rs|\.cpp/.test(title)) {
    return 'coding';
  }
  if (/kitty|alacritty|wezterm|konsole|gnome-terminal|terminator|foot|powershell|wt\.exe|cmd\.exe|bash|zsh/.test(app)) {
    if (/htop|btop|docker|kubectl|systemctl|pacman|apt|ssh|journalctl/.test(title)) {
      return 'system_admin';
    }
    return 'coding';
  }
  if (/obsidian|notion|libreoffice|winword|word|typora|zathura|okular|evince/.test(app) || /google docs|notion|confluence|readme|\.md|\.docx|\.pdf/.test(title)) {
    return 'writing_docs';
  }
  if (/firefox|chrome|chromium|brave|edge|zen|safari|opera|vivaldi/.test(app)) {
    if (/github|gitlab|stackoverflow|mdn|localhost|127\.0\.0\.1|docs\.|documentation|api reference|gemini|chatgpt|claude/.test(title)) {
      return 'browsing_research';
    }
    return 'browsing_research';
  }
  return 'other';
}

function extractTags(summary) {
  const tags = new Set();
  for (const app of summary.appsUsed.slice(0, 4)) {
    tags.add(app.toLowerCase());
  }
  for (const file of summary.filesTouched.slice(0, 5)) {
    if (file.extension) tags.add(file.extension.replace(/^\./, ''));
  }
  for (const win of summary.windowBreakdown.slice(0, 3)) {
    if (!win.windowTitle || isExcludedTitle(win.windowTitle)) continue;
    const words = win.windowTitle
      .split(/[\s\-–—|:/\\]+/)
      .map((w) => w.trim().toLowerCase())
      .filter((w) => w.length >= 3 && w.length <= 24 && !/^(the|and|for|with|http|https|www|com)$/.test(w));
    for (const w of words.slice(0, 2)) tags.add(w);
  }
  return [...tags].slice(0, 8);
}

function detectCompositeWorkflow(summary) {
  const roles = new Set(summary.detectedRoles || []);
  const wins = summary.windowBreakdown || [];
  const editorWin = wins.find((w) => w.role === 'editor');
  const aiWin = wins.find((w) => w.role === 'ai_assistant');
  const tutorialWin = wins.find((w) => w.role === 'tutorial_video');
  const docsWin = wins.find((w) => w.role === 'dev_docs');
  const designWin = wins.find((w) => w.role === 'design');
  const workWin = editorWin || designWin || wins.find((w) => w.role === 'writing');

  const hasBugKeywords = wins.some((w) => /bug|error|fix|debug|exception|traceback|test|issue/i.test(w.windowTitle || ''))
    || summary.filesTouched.length > 0;

  // 1. Editor + AI Assistant (e.g., VS Code + ChatGPT/Claude/Gemini)
  if (editorWin && aiWin) {
    const aiNameMatch = (aiWin.windowTitle || '').match(/chatgpt|claude|gemini|copilot|perplexity|deepseek/i);
    const aiLabel = aiNameMatch ? aiNameMatch[0] : 'AI assistant';
    const isDebugging = hasBugKeywords || summary.windowSwitches >= 2;
    return {
      workflowType: 'ai_assisted_coding',
      category: isDebugging ? 'debugging' : 'coding',
      activitySummary: `${isDebugging ? 'Debugging & solving code' : 'Developing'} in ${editorWin.appName} with ${aiLabel} assistance`,
      intentOrTask: `Solving a ${isDebugging ? 'bug/coding issue' : 'development task'} using ${editorWin.appName} and ${aiLabel}`,
      extraTags: ['ai-assisted', aiLabel.toLowerCase(), isDebugging ? 'debugging' : 'coding'],
    };
  }

  // 2. Tutorial Video + Practice App (e.g., YouTube + VS Code / Terminal / Figma)
  if (tutorialWin && workWin) {
    const cleanVideoTitle = (tutorialWin.windowTitle || 'video tutorial')
      .replace(/\s*[-–—]\s*(YouTube|Mozilla Firefox|Google Chrome).*$/i, '')
      .slice(0, 70);
    const practiceCategory = designWin ? 'design' : 'coding';
    return {
      workflowType: 'tutorial_follow_along',
      category: practiceCategory,
      activitySummary: `Following tutorial ("${cleanVideoTitle}") while practicing in ${workWin.appName}`,
      intentOrTask: `Learning and applying tutorial "${cleanVideoTitle}" in ${workWin.appName}`,
      extraTags: ['tutorial', 'learning', 'youtube'],
    };
  }

  // 3. Documentation / GitHub / StackOverflow + Editor
  if (editorWin && docsWin) {
    return {
      workflowType: 'docs_implementation',
      category: hasBugKeywords ? 'debugging' : 'coding',
      activitySummary: `Implementing in ${editorWin.appName} while referencing docs (${docsWin.windowTitle?.slice(0, 50) || docsWin.appName})`,
      intentOrTask: `Researching documentation and coding in ${editorWin.appName}`,
      extraTags: ['docs', 'implementation'],
    };
  }

  return null;
}

/**
 * Deterministic heuristic fallback when Gemini API is unavailable or disabled.
 */
export function buildHeuristicBehaviour(summary) {
  const durationLabel = formatDurationHuman(summary.durationMs);
  const { keydowns, clicks, mouseMoves } = summary.inputStats;
  const topWin = summary.windowBreakdown.find((w) => w.windowTitle && !isExcludedTitle(w.windowTitle)) || summary.windowBreakdown[0];
  const primaryApp = summary.primaryApp || 'Desktop';

  if (summary.hasExcluded && summary.windowBreakdown.every((w) => isExcludedTitle(w.windowTitle))) {
    return {
      category: 'other',
      activitySummary: `Used excluded private application (${primaryApp}) for ${durationLabel}`,
      detailedDescription: `The user interacted with ${primaryApp} for ${durationLabel}. Window titles, screenshots, and clipboard content were omitted because the application is on the privacy exclusion list.`,
      intentOrTask: 'Private application usage',
      focusLevel: keydowns > 20 || clicks > 5 ? 'active' : 'light_browsing',
      tags: ['private', primaryApp.toLowerCase()],
      analysisSource: 'heuristic',
    };
  }

  if (summary.allIdleOnly || (summary.appsUsed.length === 0 && keydowns === 0 && clicks === 0 && summary.filesTouched.length === 0)) {
    return {
      category: 'idle',
      activitySummary: `User was idle for ${durationLabel}`,
      detailedDescription: `No active keyboard, mouse, file, or foreground window activity was recorded during this ${durationLabel} period.`,
      intentOrTask: 'Away or idle',
      focusLevel: 'idle',
      tags: ['idle'],
      analysisSource: 'heuristic',
    };
  }

  const composite = detectCompositeWorkflow(summary);
  const category = composite?.category || classifyAppAndTitle(primaryApp, topWin?.windowTitle || '');
  const appSwitches = summary.appBreakdown.length;
  let focusLevel = 'active';
  if (composite || (appSwitches <= 2 && (keydowns >= 40 || summary.filesTouched.length > 0))) {
    focusLevel = (keydowns >= 40 || summary.filesTouched.length > 0 || summary.durationMs >= 60_000) ? 'deep_work' : 'active';
  } else if (appSwitches >= 4 && keydowns < 30) {
    focusLevel = 'fragmented';
  } else if (keydowns < 10 && clicks <= 8) {
    focusLevel = 'light_browsing';
  }

  const titlePart = topWin?.windowTitle ? ` ("${topWin.windowTitle.slice(0, 100)}")` : '';
  const actionVerb =
    category === 'coding' ? 'Working in'
      : category === 'debugging' ? 'Debugging in'
      : category === 'browsing_research' ? 'Browsing / researching in'
      : category === 'communication' ? 'Communicating in'
      : category === 'writing_docs' ? 'Reading or writing in'
      : category === 'design' ? 'Designing in'
      : category === 'media_entertainment' ? 'Viewing media in'
      : category === 'system_admin' ? 'Managing system tasks in'
      : 'Using';

  const activitySummary = composite?.activitySummary || `${actionVerb} ${primaryApp}${titlePart}`;

  const parts = [];
  if (composite) {
    parts.push(`${composite.activitySummary} over ${durationLabel}.`);
  } else {
    parts.push(`During this ${durationLabel} episode, the user primarily spent time in ${primaryApp}${titlePart}.`);
  }

  if (summary.appTimeBreakdown?.length > 0) {
    const timeDetails = summary.appTimeBreakdown
      .slice(0, 4)
      .map((a) => `${a.appName}: ${formatDurationHuman(a.durationMs)} (${a.percent}%)`)
      .join(', ');
    parts.push(`Time spent breakdown: ${timeDetails}${summary.windowSwitches > 0 ? ` across ${summary.windowSwitches} window switch${summary.windowSwitches === 1 ? '' : 'es'}` : ''}.`);
  }

  if (keydowns > 0 || clicks > 0) {
    parts.push(`Input activity included ${keydowns} keystrokes, ${clicks} mouse clicks, and ${mouseMoves} cursor movements.`);
  } else if (mouseMoves > 0) {
    parts.push(`Pointer activity recorded ${mouseMoves} cursor movements.`);
  } else if (category === 'browsing_research' || category === 'writing_docs' || category === 'media_entertainment') {
    parts.push('Minimal keyboard or click input was detected, suggesting passive reading or viewing.');
  }

  if (summary.filesTouched.length > 0) {
    const fileList = summary.filesTouched.slice(0, 4).map((f) => `${f.name} (${f.action})`).join(', ');
    parts.push(`Files affected: ${fileList}.`);
  }

  if (summary.totalScreenshots > 0) {
    parts.push(`${summary.totalScreenshots} visual screen state change${summary.totalScreenshots === 1 ? '' : 's'} captured.`);
  }

  const intentMap = {
    coding: `Software development in ${primaryApp}`,
    debugging: `Troubleshooting and debugging in ${primaryApp}`,
    browsing_research: 'Web browsing and information lookup',
    writing_docs: 'Reading or authoring documentation',
    communication: 'Messaging and collaboration',
    design: 'Visual or UI design work',
    media_entertainment: 'Media consumption or break',
    system_admin: 'Terminal or system administration',
    idle: 'Idle / away from computer',
    other: `Active work in ${primaryApp}`,
  };

  const tags = [...new Set([...(composite?.extraTags || []), ...extractTags(summary)])].slice(0, 10);

  return {
    category,
    activitySummary: activitySummary.slice(0, 240),
    detailedDescription: parts.join(' '),
    intentOrTask: composite?.intentOrTask || (topWin?.windowTitle ? `${intentMap[category]}: ${topWin.windowTitle.slice(0, 80)}` : intentMap[category]),
    focusLevel,
    tags,
    analysisSource: 'heuristic',
  };
}

function parseGeminiJson(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json\s*|```/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  const parsed = JSON.parse(cleaned.slice(start, end + 1));
  if (!parsed || typeof parsed.activitySummary !== 'string' || typeof parsed.detailedDescription !== 'string') {
    return null;
  }
  const category = ALLOWED_CATEGORIES.has(parsed.category) ? parsed.category : 'other';
  const focusLevel = ALLOWED_FOCUS_LEVELS.has(parsed.focusLevel) ? parsed.focusLevel : 'active';
  const tags = Array.isArray(parsed.tags)
    ? parsed.tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 10)
    : [];

  return {
    category,
    activitySummary: parsed.activitySummary.trim().slice(0, 240),
    detailedDescription: parsed.detailedDescription.trim(),
    intentOrTask: parsed.intentOrTask ? String(parsed.intentOrTask).trim().slice(0, 200) : null,
    focusLevel,
    tags,
    analysisSource: 'gemini',
  };
}

export class BehaviourAnalyzer {
  constructor({
    activityRepository,
    behaviourRepository,
    apiKey,
    intervalMs = 60_000,
    model = 'gemini-2.5-flash',
    generateFn = null,
    logger = console,
  }) {
    this.activityRepository = activityRepository;
    this.behaviourRepository = behaviourRepository;
    this.apiKey = apiKey || null;
    this.intervalMs = Math.max(Number(intervalMs) || 60_000, 10_000);
    this.model = model;
    this.generateFn = generateFn;
    this.logger = logger;
    this.timer = null;
    this.running = false;
    this.analyzing = false;
  }

  async start() {
    if (this.running) return;
    this.running = true;
    const existingCheckpoint = await this.behaviourRepository.getCheckpoint(CHECKPOINT_KEY);
    if (!existingCheckpoint) {
      await this.behaviourRepository.setCheckpoint(CHECKPOINT_KEY, sqlDate(new Date()));
    }
    this.timer = setInterval(() => {
      this.analyzePending().catch((err) => this.logger.error('BehaviourAnalyzer tick failed:', err.message));
    }, this.intervalMs);
  }

  async stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    try {
      await this.analyzeNow({ minDurationMs: 5000 });
    } catch (err) {
      this.logger.error('BehaviourAnalyzer final flush failed:', err.message);
    }
  }

  async analyzeWithGemini(summary) {
    if (!this.apiKey && !this.generateFn) return null;

    const imageBuffers = [];
    for (const imgPath of summary.screenshotPaths) {
      try {
        const buf = await fs.readFile(imgPath);
        imageBuffers.push(buf);
      } catch {
        // Ignore missing or unreadable screenshot files
      }
    }

    const prompt = `You are a behavioural activity analyzer for CEREBRO Digital Clone.
Analyze the user's activity during the episode below and describe WHAT THE PERSON WAS ACTUALLY DOING in clear, accurate, human-meaningful terms.
Pay close attention to cross-app workflows and actual time spent per window:
- If the user is switching between an editor/terminal (like VS Code or Kitty) and an AI assistant (like ChatGPT/Claude/Gemini), recognize they are solving a coding/debugging problem together.
- If the user is switching between a YouTube/video tutorial and an editor/tool, recognize they are following a tutorial and practicing.
- Mention exact time spent across apps/windows, files modified, and inferred intent.

Time Window:
- Start: ${sqlDate(summary.startedAt)}
- End: ${sqlDate(summary.endedAt)}
- Total Duration: ${formatDurationHuman(summary.durationMs)}

App Time Spent Breakdown:
${(summary.appTimeBreakdown || summary.appBreakdown).map((a) => `- ${a.appName}: ${formatDurationHuman(a.durationMs)} (${a.percent ?? ''}% )`).join('\n') || '- None'}

Window Titles Observed (${summary.windowSwitches || 0} switches):
${summary.windowBreakdown.map((w) => `- [${w.appName} | ${w.role || 'app'}] ${w.windowTitle || '(no title)'} (${formatDurationHuman(w.durationMs)})`).join('\n') || '- None'}

Input Activity:
- Keystrokes: ${summary.inputStats.keydowns}, Mouse Clicks: ${summary.inputStats.clicks}, Mouse Moves: ${summary.inputStats.mouseMoves}

Files Touched:
${summary.filesTouched.map((f) => `- ${f.action}: ${f.path}`).join('\n') || '- None'}

Other Signals:
- Clipboard changes: ${summary.clipboardEvents}
- Network connections count: ${summary.networkConnectionsCount}
- Screenshots captured in window: ${summary.totalScreenshots} (${imageBuffers.length} attached)

Respond ONLY with valid JSON matching this exact structure:
{
  "category": "coding|debugging|browsing_research|writing_docs|communication|design|media_entertainment|system_admin|idle|other",
  "activitySummary": "Concise 1-sentence headline of what the user was doing",
  "detailedDescription": "2-4 sentences clearly describing what the person was actually doing in this period, referencing specific tasks, files, pages, or visible screen context",
  "intentOrTask": "Short phrase describing the user's inferred goal or task",
  "focusLevel": "deep_work|active|light_browsing|fragmented|idle",
  "tags": ["tag1", "tag2", "tag3"]
}`;

    const parts = [{ text: prompt }];
    for (const buf of imageBuffers) {
      parts.push({
        inlineData: {
          data: buf.toString('base64'),
          mimeType: 'image/png',
        },
      });
    }

    try {
      let responseText;
      if (this.generateFn) {
        responseText = await this.generateFn({ model: this.model, contents: parts, summary });
      } else {
        const ai = new GoogleGenAI({ apiKey: this.apiKey.trim() });
        const modelsToTry = [...new Set([this.model, 'gemini-2.5-flash', 'gemini-2.0-flash'])];
        for (const candidateModel of modelsToTry) {
          try {
            const res = await ai.models.generateContent({ model: candidateModel, contents: parts });
            responseText = res.text;
            break;
          } catch (err) {
            this.logger.warn?.(`BehaviourAnalyzer model ${candidateModel} failed:`, err.message);
          }
        }
      }
      return parseGeminiJson(responseText);
    } catch (err) {
      this.logger.warn?.('BehaviourAnalyzer Gemini analysis failed, falling back to heuristic:', err.message);
      return null;
    }
  }

  /**
   * Analyze a specific [fromDate, toDate] window and persist a behavioural log only if real user activity occurred.
   */
  async analyzeWindow(fromDate, toDate, { requireActivity = true } = {}) {
    const windowData = await this.activityRepository.getActivityWindow({ from: fromDate, to: toDate });
    const summary = summarizeActivityWindow(windowData, fromDate, toDate);
    if (!summary.hasSignal) {
      return null;
    }
    if (requireActivity && !hasMeaningfulActivity(summary)) {
      return null;
    }

    const aiResult = summary.hasExcluded && summary.screenshotPaths.length === 0 && summary.windowBreakdown.every((w) => isExcludedTitle(w.windowTitle))
      ? null
      : await this.analyzeWithGemini(summary);

    const behavioural = aiResult || buildHeuristicBehaviour(summary);

    // Avoid duplicating back-to-back identical passive episodes with no new files
    const latest = await this.behaviourRepository.getLatestBehaviour();
    if (
      latest &&
      latest.activitySummary === behavioural.activitySummary &&
      latest.primaryApp === summary.primaryApp &&
      summary.filesTouched.length === 0
    ) {
      const latestEndMs = parseSqlDate(latest.endedAt)?.getTime() ?? 0;
      if (summary.startedAt.getTime() - latestEndMs <= 120_000) {
        return null;
      }
    }

    const record = {
      startedAt: summary.startedAt,
      endedAt: summary.endedAt,
      durationMs: summary.durationMs,
      primaryApp: summary.primaryApp,
      appsUsed: summary.appsUsed,
      category: behavioural.category,
      activitySummary: behavioural.activitySummary,
      detailedDescription: behavioural.detailedDescription,
      intentOrTask: behavioural.intentOrTask,
      focusLevel: behavioural.focusLevel,
      tags: behavioural.tags,
      analysisSource: behavioural.analysisSource,
      evidence: {
        appTimeBreakdown: summary.appTimeBreakdown,
        windowSwitches: summary.windowSwitches,
        windowTitles: summary.windowBreakdown.slice(0, 8).map((w) => ({
          app: w.appName,
          title: w.windowTitle,
          role: w.role,
          durationMs: w.durationMs,
        })),
        filesTouched: summary.filesTouched.slice(0, 10).map((f) => ({ action: f.action, path: f.path })),
        screenshotPaths: summary.screenshotPaths,
        totalScreenshots: summary.totalScreenshots,
        inputStats: summary.inputStats,
        eventCount: summary.eventCount,
        sessionCount: summary.sessionCount,
      },
    };

    const id = await this.behaviourRepository.recordBehaviour(record);
    return { id, ...record };
  }

  /**
   * Process completed behavioural episodes since last checkpoint (capturing actual cross-app time spent
   * instead of splitting into arbitrary 1-minute slices).
   */
  async analyzePending() {
    if (this.analyzing) return [];
    this.analyzing = true;
    const created = [];

    try {
      const now = new Date();
      let checkpointStr = await this.behaviourRepository.getCheckpoint(CHECKPOINT_KEY);
      if (!checkpointStr) {
        const earliest = await this.activityRepository.getEarliestActivityTime();
        if (!earliest) {
          await this.behaviourRepository.setCheckpoint(CHECKPOINT_KEY, sqlDate(now));
          return [];
        }
        checkpointStr = earliest;
      }

      const cursorMs = parseSqlDate(checkpointStr)?.getTime() ?? (now.getTime() - this.intervalMs);
      const nowMs = now.getTime();
      if (nowMs - cursorMs < 5000) return [];

      const windowData = await this.activityRepository.getActivityWindow({
        from: new Date(cursorMs),
        to: now,
      });

      const episodes = segmentActivityIntoEpisodes(windowData, new Date(cursorMs), now, {
        maxEpisodeMs: Math.max(this.intervalMs * 10, 10 * 60_000),
      });
      if (episodes.length === 0) return [];

      const settleGapMs = Math.max(30_000, this.intervalMs);
      let advancedToMs = cursorMs;

      for (let i = 0; i < episodes.length; i++) {
        const ep = episodes[i];
        const isLast = i === episodes.length - 1;
        const epDuration = ep.endMs - ep.startMs;
        const quietTimeSinceEnd = nowMs - ep.endMs;

        // Leave the active, still-unfolding episode open until the user switches away/settles or hits cap,
        // so cross-app workflows (e.g. VS Code + ChatGPT) are captured together as one complete episode!
        if (isLast && quietTimeSinceEnd < settleGapMs && epDuration < this.intervalMs) {
          break;
        }

        const entry = await this.analyzeWindow(new Date(ep.startMs), new Date(ep.endMs));
        if (entry) created.push(entry);
        advancedToMs = Math.max(advancedToMs, ep.endMs);
      }

      if (advancedToMs > cursorMs) {
        await this.behaviourRepository.setCheckpoint(CHECKPOINT_KEY, sqlDate(new Date(advancedToMs)));
      }
    } finally {
      this.analyzing = false;
    }

    return created;
  }

  /**
   * Immediately analyze unanalyzed recent activity up to right now.
   */
  async analyzeNow({ minDurationMs = 1000 } = {}) {
    if (this.analyzing) return null;
    this.analyzing = true;
    try {
      const now = new Date();
      const nowMs = now.getTime();
      let checkpointStr = await this.behaviourRepository.getCheckpoint(CHECKPOINT_KEY);

      let fromMs;
      if (checkpointStr) {
        fromMs = parseSqlDate(checkpointStr)?.getTime() ?? (nowMs - this.intervalMs);
      } else {
        const earliest = await this.activityRepository.getEarliestActivityTime();
        fromMs = earliest ? (parseSqlDate(earliest)?.getTime() ?? (nowMs - this.intervalMs)) : (nowMs - this.intervalMs);
      }

      if (nowMs - fromMs < minDurationMs) {
        return null;
      }

      // If there's a large unanalyzed backlog (e.g. first run on existing DB), analyze the most recent window
      // or process in up to 5 chunks of intervalMs
      const maxSpanMs = this.intervalMs * 5;
      if (nowMs - fromMs > maxSpanMs) {
        fromMs = nowMs - this.intervalMs;
      }

      const entry = await this.analyzeWindow(new Date(fromMs), now);
      await this.behaviourRepository.setCheckpoint(CHECKPOINT_KEY, sqlDate(now));
      return entry;
    } finally {
      this.analyzing = false;
    }
  }
}
