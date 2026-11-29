import screenshot from 'screenshot-desktop';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import crypto from 'node:crypto';

const execFileAsync = promisify(execFile);

async function captureLinuxScreenshot() {
  const maxBuffer = 25 * 1024 * 1024;
  if (process.env.WAYLAND_DISPLAY) {
    try {
      const { stdout } = await execFileAsync('grim', ['-t', 'png', '-'], {
        encoding: 'buffer',
        maxBuffer,
        timeout: 5000,
      });
      return stdout;
    } catch {
      const tmpFile = path.join(os.tmpdir(), `cerebro-shot-${Date.now()}.png`);
      try {
        await execFileAsync('gnome-screenshot', ['-f', tmpFile], { timeout: 5000 });
        return await fs.readFile(tmpFile);
      } catch {
        await execFileAsync('spectacle', ['-b', '-n', '-o', tmpFile], { timeout: 5000 });
        return await fs.readFile(tmpFile);
      } finally {
        await fs.rm(tmpFile, { force: true }).catch(() => {});
      }
    }
  }

  try {
    return await screenshot();
  } catch {
    const { stdout } = await execFileAsync('import', ['-window', 'root', 'png:-'], {
      encoding: 'buffer',
      maxBuffer,
      timeout: 5000,
    });
    return stdout;
  }
}

export class ScreenshotTracker {
  constructor({ repository, intervalMs = 10000, outDir, shouldSkip = null, logger = console }) {
    this.repository = repository;
    this.intervalMs = intervalMs;
    this.outDir = outDir;
    this.shouldSkip = shouldSkip;
    this.logger = logger;
    this.timer = null;
    this.lastHash = null;
    this.capturing = false;
    this.stopped = false;
  }

  async start() {
    this.stopped = false;
    await fs.mkdir(this.outDir, { recursive: true });
    this.timer = setInterval(() => this.capture(), this.intervalMs);
  }

  async capture() {
    if (this.capturing || this.stopped) return;
    if (this.shouldSkip && this.shouldSkip()) return;
    this.capturing = true;
    try {
      const imgBuffer = process.platform === 'linux'
        ? await captureLinuxScreenshot()
        : await screenshot();
      if (this.stopped) return;
      const hash = crypto.createHash('sha256').update(imgBuffer).digest('hex');

      if (hash === this.lastHash) {
        return; // Screen hasn't changed
      }
      this.lastHash = hash;

      const timestamp = new Date();
      const filename = `screen_${timestamp.getTime()}.png`;
      const filePath = path.join(this.outDir, filename);

      await fs.writeFile(filePath, imgBuffer);

      await this.repository.recordEvent({
        occurredAt: timestamp,
        type: 'screenshot',
        data: { path: filePath },
      });
    } catch (e) {
      this.logger.error('Screenshot failed', e.message);
    } finally {
      this.capturing = false;
    }
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
