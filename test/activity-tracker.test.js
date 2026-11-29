import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivityTracker } from '../src/tracker/activity-tracker.js';
import { parseEndpoint, parseSsOutput, selectClipboardMime } from '../src/tracker/system-sampler.js';

function createRepository() {
  const events = [];
  const sessions = [];
  return {
    events, sessions,
    async recordEvent(event) { events.push(event); },
    async openWindowSession(snapshot) { sessions.push({ ...snapshot, id: sessions.length + 1 }); return sessions.length; },
    async closeWindowSession(id, endedAt) { sessions.find((session) => session.id === id).endedAt = endedAt; },
  };
}

test('records a window change and does not duplicate an unchanged snapshot', async () => {
  const repository = createRepository();
  const snapshots = [
    { appName: 'Code.exe', processId: 1, windowTitle: 'app.js', idleMs: 0, clipboard: { kind: 'empty' } },
    { appName: 'Code.exe', processId: 1, windowTitle: 'app.js', idleMs: 50, clipboard: { kind: 'empty' } },
    { appName: 'chrome.exe', processId: 2, windowTitle: 'Docs', idleMs: 0, clipboard: { kind: 'empty' } },
  ];
  const tracker = new ActivityTracker({ repository, sampler: async () => snapshots.shift(), pollIntervalMs: 1000, clipboardCapture: 'none', excludedProcessNames: new Set() });
  tracker.running = true;
  await tracker.tick(); await tracker.tick(); await tracker.tick();
  assert.equal(repository.sessions.length, 2);
  assert.equal(repository.sessions[0].endedAt instanceof Date, true);
  assert.deepEqual(repository.events.map((event) => event.type), ['window_focus', 'idle_ended', 'window_focus']);
});

test('stores only clipboard metadata by default', async () => {
  const repository = createRepository();
  const tracker = new ActivityTracker({
    repository,
    sampler: async () => ({ appName: 'Code.exe', processId: 1, windowTitle: 'draft', idleMs: 0, clipboard: { kind: 'text', text: 'do not store my secret' } }),
    pollIntervalMs: 1000, clipboardCapture: 'metadata', excludedProcessNames: new Set(),
  });
  tracker.running = true;
  await tracker.tick();
  const clipboard = repository.events.find((event) => event.type === 'clipboard_changed');
  assert.equal(clipboard.data.text, undefined);
  assert.equal(clipboard.data.length, 22);
  assert.match(clipboard.data.sha256, /^[a-f0-9]{64}$/);
});

test('redacts excluded applications', async () => {
  const repository = createRepository();
  const tracker = new ActivityTracker({
    repository,
    sampler: async () => ({ appName: 'KeePass.exe', processId: 9, windowTitle: 'Passwords', idleMs: 0, clipboard: { kind: 'text', text: 'secret' } }),
    pollIntervalMs: 1000, clipboardCapture: 'text', excludedProcessNames: new Set(['keepass.exe']),
  });
  tracker.running = true;
  await tracker.tick();
  assert.equal(repository.sessions[0].windowTitle, '[excluded application]');
  assert.equal(repository.events.some((event) => event.type === 'clipboard_changed'), false);
});

test('redacts excluded applications matched by Linux processName when window class differs', async () => {
  const repository = createRepository();
  const tracker = new ActivityTracker({
    repository,
    sampler: async () => ({
      appName: 'org.keepassxc.KeePassXC',
      processName: 'keepassxc',
      processId: 42,
      windowTitle: 'Database.kdbx',
      idleMs: 0,
      clipboard: { kind: 'text', text: 'secret' },
      network: [{ localAddress: '127.0.0.1', localPort: 1234, remoteAddress: '1.1.1.1', remotePort: 443 }],
    }),
    pollIntervalMs: 1000,
    clipboardCapture: 'text',
    excludedProcessNames: new Set(['keepassxc']),
  });
  tracker.running = true;
  await tracker.tick();
  assert.equal(repository.sessions[0].windowTitle, '[excluded application]');
  assert.equal(repository.events.some((event) => event.type === 'clipboard_changed'), false);
  assert.equal(repository.events.some((event) => event.type === 'network_activity'), false);
});

test('parses Linux ss output and IPv4/IPv6 endpoints', () => {
  assert.deepEqual(parseEndpoint('192.168.1.9:58838'), { address: '192.168.1.9', port: 58838 });
  assert.deepEqual(parseEndpoint('[2606:4700::1]:443'), { address: '2606:4700::1', port: 443 });

  const ssOut = [
    '0 0 192.168.1.9:58838 34.107.243.93:443 users:(("firefox",pid=178936,fd=134))',
    '0 0 [::1]:53186 [::1]:43347 users:(("antigravity",pid=195272,fd=31))',
    '0 0 127.0.0.1:43807 127.0.0.1:55622 users:(("other",pid=999,fd=10))',
  ].join('\n');

  const result = parseSsOutput(ssOut, new Set([178936, 195272]));
  assert.deepEqual(result, [
    { localAddress: '192.168.1.9', localPort: 58838, remoteAddress: '34.107.243.93', remotePort: 443 },
    { localAddress: '::1', localPort: 53186, remoteAddress: '::1', remotePort: 43347 },
  ]);
});

test('selects Wayland clipboard mime types safely', () => {
  assert.deepEqual(selectClipboardMime('image/png\n'), { kind: 'empty', mime: null });
  assert.deepEqual(selectClipboardMime('text/uri-list\ntext/plain'), { kind: 'files', mime: null });
  assert.deepEqual(selectClipboardMime('STRING\ntext/plain;charset=utf-8\nUTF8_STRING'), {
    kind: 'text',
    mime: 'text/plain;charset=utf-8',
  });
});
