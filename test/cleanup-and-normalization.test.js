import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeAppName } from '../src/tracker/app-normalizer.js';
import { ActivityTracker } from '../src/tracker/activity-tracker.js';
import { ScreenshotTracker } from '../src/tracker/screenshot-tracker.js';
import { createDatabase } from '../src/db/database.js';
import { createRepository, sqlDate } from '../src/db/repository.js';

test('normalizes reverse-DNS and executable app names to clean names', () => {
  assert.equal(normalizeAppName('com.microsoft.VSCode'), 'vscode');
  assert.equal(normalizeAppName('Code.exe'), 'vscode');
  assert.equal(normalizeAppName('org.mozilla.firefox'), 'firefox');
  assert.equal(normalizeAppName('org.gnome.Nautilus'), 'nautilus');
  assert.equal(normalizeAppName('org.keepassxc.KeePassXC'), 'keepassxc');
  assert.equal(normalizeAppName('Chatgpt'), 'chatgpt');
  assert.equal(normalizeAppName('kitty'), 'kitty');
});

test('sqlDate parses SQL UTC strings without local timezone shift', () => {
  const input = '2026-11-27 05:45:48.337';
  assert.equal(sqlDate(input), '2026-11-27 05:45:48.337');
});

test('ActivityTracker skips network_activity when user is idle or connections are loopback-only', async () => {
  const events = [];
  const sessions = [];
  const repository = {
    async recordEvent(e) { events.push(e); },
    async openWindowSession(s) { sessions.push({ ...s, id: sessions.length + 1 }); return sessions.length; },
    async closeWindowSession() {},
  };

  let tickIdx = 0;
  const snapshots = [
    // Idle user with external connection -> must NOT log network_activity
    {
      appName: 'vscode',
      processId: 1,
      windowTitle: 'index.js',
      idleMs: 30_000,
      clipboard: { kind: 'empty' },
      network: [{ localAddress: '192.168.1.5', localPort: 50000, remoteAddress: '1.1.1.1', remotePort: 443 }],
    },
    // Active user with loopback-only connections -> must NOT log network_activity
    {
      appName: 'vscode',
      processId: 1,
      windowTitle: 'index.js',
      idleMs: 0,
      clipboard: { kind: 'empty' },
      network: [{ localAddress: '127.0.0.1', localPort: 41000, remoteAddress: '127.0.0.1', remotePort: 42000 }],
    },
    // Active user with real external connection -> SHOULD log deduplicated remote endpoint
    {
      appName: 'vscode',
      processId: 1,
      windowTitle: 'index.js',
      idleMs: 0,
      clipboard: { kind: 'empty' },
      network: [
        { localAddress: '192.168.1.5', localPort: 50001, remoteAddress: '140.82.121.4', remotePort: 443 },
        { localAddress: '192.168.1.5', localPort: 50002, remoteAddress: '140.82.121.4', remotePort: 443 },
      ],
    },
  ];

  const tracker = new ActivityTracker({
    repository,
    sampler: async () => snapshots[tickIdx++],
    pollIntervalMs: 1000,
    clipboardCapture: 'none',
    excludedProcessNames: new Set(),
  });
  tracker.running = true;

  await tracker.tick();
  await tracker.tick();
  await tracker.tick();

  const netEvents = events.filter((e) => e.type === 'network_activity');
  assert.equal(netEvents.length, 1);
  assert.deepEqual(netEvents[0].data.connections, [{ remoteAddress: '140.82.121.4', remotePort: 443 }]);
});

test('repository date filters normalize ISO strings so same-day queries match SQL timestamps', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cerebro-repo-date-'));
  const db = createDatabase({
    dbPath: path.join(tmpDir, 'activity.db'),
    schemaUrl: new URL('../src/db/schema.sql', import.meta.url),
  });
  await db.migrate();
  const repo = createRepository(db);
  try {
    const eventTime = new Date('2026-11-28T05:55:40.400Z');
    await repo.openWindowSession({ at: eventTime, appName: 'vscode', windowTitle: 'index.js', processId: 1 });
    await repo.recordEvent({ occurredAt: eventTime, type: 'window_focus', appName: 'vscode', windowTitle: 'index.js', processId: 1 });

    // Query with same-day ISO timestamp (which previously failed ASCII comparison ' ' vs 'T')
    const isoFrom = '2026-11-28T00:00:00.000Z';
    const events = await repo.listEvents({ from: isoFrom });
    const dash = await repo.dashboard({ from: isoFrom });
    assert.equal(events.length, 1);
    assert.equal(dash.apps.length, 1);
  } finally {
    await db.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ScreenshotTracker respects shouldSkip guard for idle or excluded apps', async () => {
  let recorded = 0;
  const tracker = new ScreenshotTracker({
    repository: { async recordEvent() { recorded++; } },
    outDir: os.tmpdir(),
    shouldSkip: () => true,
  });
  await tracker.capture();
  assert.equal(recorded, 0);
});
