import crypto from 'node:crypto';
import { normalizeAppName } from './app-normalizer.js';

function fingerprint(snapshot) {
  return [snapshot.appName || '', snapshot.processId || '', snapshot.windowTitle || ''].join('|');
}

function hash(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isLoopbackAddress(addr = '') {
  const clean = String(addr).trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === 'localhost' || clean === '0.0.0.0' || clean === '::' || clean.startsWith('127.');
}

export class ActivityTracker {
  constructor({ repository, sampler, pollIntervalMs, clipboardCapture, excludedProcessNames, onWindowChange = null, onActivityTick = null, logger = console }) {
    this.repository = repository;
    this.sampler = sampler;
    this.pollIntervalMs = pollIntervalMs;
    this.clipboardCapture = clipboardCapture;
    this.excludedProcessNames = excludedProcessNames;
    this.onWindowChange = onWindowChange;
    this.onActivityTick = onActivityTick;
    this.logger = logger;
    this.timer = null;
    this.running = false;
    this.lastWindowFingerprint = null;
    this.lastWindowSnapshot = null;
    this.currentSessionId = null;
    this.lastClipboardHash = null;
    this.lastNetworkHash = null;
    this.lastNetworkAt = 0;
    this.lastIdle = null;
    this.lastWindowPrivate = false;
  }

  isSensitiveOrIdle() {
    return Boolean(this.lastWindowPrivate || this.lastIdle);
  }

  async start() {
    if (this.running) return;
    this.running = true;
    await this.tick();
    this.timer = setInterval(() => this.tick().catch((error) => this.logger.error('tracker tick failed', error)), this.pollIntervalMs);
  }

  async stop() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.currentSessionId) {
      await this.repository.closeWindowSession(this.currentSessionId, new Date());
      this.currentSessionId = null;
    }
    await this.sampler?.stop?.();
  }

  async tick() {
    if (!this.running) return;
    const raw = await this.sampler();
    const at = new Date();
    const snapshot = { ...raw, at };
    const normalizedApp = normalizeAppName(raw.rawAppName || raw.appName, raw.processName);
    const privateApp = Boolean(
      (raw.rawAppName && this.excludedProcessNames.has(raw.rawAppName.toLowerCase())) ||
      (raw.appName && this.excludedProcessNames.has(raw.appName.toLowerCase())) ||
      (normalizedApp && this.excludedProcessNames.has(normalizedApp.toLowerCase())) ||
      (raw.processName && this.excludedProcessNames.has(raw.processName.toLowerCase())),
    );
    this.lastWindowPrivate = privateApp;
    await this.captureWindow(snapshot, privateApp);
    await this.captureIdle(snapshot, privateApp);
    await this.captureClipboard(snapshot, privateApp);
    await this.captureNetwork(snapshot, privateApp);
    if (this.onActivityTick) {
      Promise.resolve(this.onActivityTick(snapshot, { privateApp })).catch((err) => {
        this.logger.error('onActivityTick hook failed', err);
      });
    }
  }

  async captureWindow(snapshot, privateApp) {
    if (!snapshot.appName) return;
    const key = fingerprint(snapshot);
    if (key === this.lastWindowFingerprint) return;
    if (this.currentSessionId) await this.repository.closeWindowSession(this.currentSessionId, snapshot.at);
    const previousSnapshot = this.lastWindowSnapshot;
    const safeTitle = privateApp ? '[excluded application]' : snapshot.windowTitle;
    this.lastWindowFingerprint = key;
    this.lastWindowSnapshot = {
      appName: snapshot.appName,
      windowTitle: safeTitle,
      processId: snapshot.processId,
      at: snapshot.at,
    };
    this.currentSessionId = await this.repository.openWindowSession({
      ...snapshot,
      windowTitle: safeTitle,
    });
    await this.repository.recordEvent({
      occurredAt: snapshot.at,
      type: 'window_focus',
      appName: snapshot.appName,
      windowTitle: safeTitle,
      processId: snapshot.processId,
      data: { source: 'foreground-window', excluded: Boolean(privateApp) },
    });
    if (this.onWindowChange) {
      Promise.resolve(this.onWindowChange(snapshot, { privateApp, previousSnapshot })).catch((err) => {
        this.logger.error('onWindowChange hook failed', err);
      });
    }
  }

  async captureIdle(snapshot, privateApp) {
    const isIdle = Number(snapshot.idleMs || 0) >= 60_000;
    if (isIdle === this.lastIdle) return;
    this.lastIdle = isIdle;
    await this.repository.recordEvent({
      occurredAt: snapshot.at,
      type: isIdle ? 'idle_started' : 'idle_ended',
      appName: snapshot.appName || null,
      windowTitle: privateApp ? '[excluded application]' : snapshot.windowTitle || null,
      processId: snapshot.processId || null,
      data: { idleMs: Number(snapshot.idleMs || 0) },
    });
  }

  async captureNetwork(snapshot, privateApp) {
    if (privateApp || !snapshot.network || snapshot.network.length === 0) return;
    // Do not log background sockets when the user is idle/inactive in the window
    if (Number(snapshot.idleMs || 0) >= 15_000) return;

    // Ignore loopback/local IPC sockets (e.g. 127.0.0.1 / ::1) and deduplicate by remote endpoint
    const uniqueRemote = new Map();
    for (const conn of snapshot.network) {
      if (!conn?.remoteAddress || isLoopbackAddress(conn.remoteAddress)) continue;
      const key = `${conn.remoteAddress}:${conn.remotePort || ''}`;
      if (!uniqueRemote.has(key)) {
        uniqueRemote.set(key, {
          remoteAddress: conn.remoteAddress,
          remotePort: conn.remotePort ?? null,
        });
      }
    }
    if (uniqueRemote.size === 0) return;

    const endpoints = [...uniqueRemote.values()].sort((a, b) =>
      `${a.remoteAddress}:${a.remotePort}`.localeCompare(`${b.remoteAddress}:${b.remotePort}`),
    );
    const netHash = hash(`${snapshot.appName || ''}|${JSON.stringify(endpoints)}`);
    if (netHash === this.lastNetworkHash) return;

    const nowMs = snapshot.at instanceof Date ? snapshot.at.getTime() : Date.now();
    if (nowMs - this.lastNetworkAt < 60_000) return;

    this.lastNetworkHash = netHash;
    this.lastNetworkAt = nowMs;

    await this.repository.recordEvent({
      occurredAt: snapshot.at,
      type: 'network_activity',
      appName: snapshot.appName || null,
      windowTitle: snapshot.windowTitle || null,
      processId: snapshot.processId || null,
      data: { connections: endpoints },
    });
  }

  async captureClipboard(snapshot, privateApp) {
    if (this.clipboardCapture === 'none' || privateApp || !snapshot.clipboard || snapshot.clipboard.kind !== 'text') return;
    const text = String(snapshot.clipboard.text || '');
    const contentHash = hash(text);
    if (contentHash === this.lastClipboardHash) return;
    this.lastClipboardHash = contentHash;
    const data = { kind: 'text', length: text.length, sha256: contentHash };
    if (this.clipboardCapture === 'text') data.text = text.slice(0, 10_000);
    await this.repository.recordEvent({
      occurredAt: snapshot.at,
      type: 'clipboard_changed',
      appName: snapshot.appName || null,
      windowTitle: snapshot.windowTitle || null,
      processId: snapshot.processId || null,
      data,
    });
  }
}
