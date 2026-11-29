import { uIOhook } from 'uiohook-napi';
import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const EV_KEY = 1;
const EV_REL = 2;
const EV_ABS = 3;
const INPUT_EVENT_SIZE = 24; // 64-bit Linux struct input_event
const MOUSE_BUTTONS = new Map([
  [0x110, 1], // BTN_LEFT
  [0x111, 2], // BTN_RIGHT
  [0x112, 3], // BTN_MIDDLE
]);

async function listEvdevInputPaths() {
  try {
    const entries = await fs.readdir('/sys/class/input');
    const paths = [];
    for (const entry of entries) {
      if (!/^event\d+$/.test(entry)) continue;
      try {
        const capHex = (await fs.readFile(`/sys/class/input/${entry}/device/capabilities/ev`, 'utf8')).trim();
        const cap = BigInt(`0x${capHex}`);
        const hasKey = (cap & (1n << BigInt(EV_KEY))) !== 0n;
        const hasRel = (cap & (1n << BigInt(EV_REL))) !== 0n;
        const hasAbs = (cap & (1n << BigInt(EV_ABS))) !== 0n;
        if (hasKey || hasRel || hasAbs) {
          paths.push(path.join('/dev/input', entry));
        }
      } catch {
        // Ignore devices without capabilities
      }
    }
    return paths;
  } catch {
    return [];
  }
}

export class InputTracker {
  constructor({ repository, logger = console }) {
    this.repository = repository;
    this.logger = logger;
    this.eventsBuffer = [];
    this.flushInterval = null;
    this.lastMouseMove = 0;
    this.mode = null;
    this.evdevStreams = [];
    this.cursorPollTimer = null;
    this.lastCursor = { x: null, y: null };
  }

  async start() {
    this.flushInterval = setInterval(() => this.flush(), 5000);

    if (process.platform === 'linux' && process.env.WAYLAND_DISPLAY) {
      const startedEvdev = await this.startEvdev();
      if (!startedEvdev) {
        this.startHyprlandCursorFallback();
      }
      return;
    }

    try {
      uIOhook.on('keydown', (e) => this.bufferEvent({ type: 'keydown', keycode: e.keycode, time: Date.now() }));
      uIOhook.on('keyup', (e) => this.bufferEvent({ type: 'keyup', keycode: e.keycode, time: Date.now() }));
      uIOhook.on('mousedown', (e) => this.bufferEvent({ type: 'mousedown', button: e.button, x: e.x, y: e.y, time: Date.now() }));
      uIOhook.on('mouseup', (e) => this.bufferEvent({ type: 'mouseup', button: e.button, x: e.x, y: e.y, time: Date.now() }));
      uIOhook.on('mousemove', (e) => this.recordMouseMove(e.x, e.y));

      uIOhook.start();
      this.mode = 'uiohook';
    } catch (e) {
      this.logger.warn('InputTracker failed to start uIOhook:', e.message);
    }
  }

  recordMouseMove(x, y) {
    const now = Date.now();
    if (!this.lastMouseMove || now - this.lastMouseMove > 100) {
      this.bufferEvent({ type: 'mousemove', x, y, time: now });
      this.lastMouseMove = now;
    }
  }

  async startEvdev() {
    const devicePaths = await listEvdevInputPaths();
    if (devicePaths.length === 0) return false;

    let opened = 0;
    let denied = 0;
    for (const devPath of devicePaths) {
      try {
        const fd = fsSync.openSync(devPath, 'r');
        fsSync.closeSync(fd);
        const stream = fsSync.createReadStream(devPath, { highWaterMark: INPUT_EVENT_SIZE * 16 });
        let leftover = Buffer.alloc(0);

        stream.on('data', (chunk) => {
          const buf = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
          let offset = 0;
          while (offset + INPUT_EVENT_SIZE <= buf.length) {
            const type = buf.readUInt16LE(offset + 16);
            const code = buf.readUInt16LE(offset + 18);
            const value = buf.readInt32LE(offset + 20);
            offset += INPUT_EVENT_SIZE;

            if (type === EV_KEY) {
              const mouseBtn = MOUSE_BUTTONS.get(code);
              if (mouseBtn !== undefined) {
                if (value === 1 || value === 0) {
                  this.bufferEvent({
                    type: value === 1 ? 'mousedown' : 'mouseup',
                    button: mouseBtn,
                    x: this.lastCursor.x ?? 0,
                    y: this.lastCursor.y ?? 0,
                    time: Date.now(),
                  });
                }
              } else if (value === 1 || value === 0) {
                this.bufferEvent({
                  type: value === 1 ? 'keydown' : 'keyup',
                  keycode: code,
                  time: Date.now(),
                });
              }
            } else if (type === EV_REL || type === EV_ABS) {
              if (code === 0) this.lastCursor.x = (this.lastCursor.x ?? 0) + (type === EV_REL ? value : 0);
              if (code === 1) this.lastCursor.y = (this.lastCursor.y ?? 0) + (type === EV_REL ? value : 0);
              this.recordMouseMove(this.lastCursor.x ?? 0, this.lastCursor.y ?? 0);
            }
          }
          leftover = buf.subarray(offset);
        });

        stream.on('error', () => {});
        this.evdevStreams.push(stream);
        opened++;
      } catch (e) {
        if (e.code === 'EACCES' || e.code === 'EPERM') denied++;
      }
    }

    if (opened > 0) {
      this.mode = 'evdev';
      return true;
    }

    if (denied > 0) {
      this.logger.warn(
        'InputTracker: /dev/input/event* permission denied. Run "sudo usermod -aG input $USER" and re-login for full Wayland keystroke/click tracking. Using Hyprland cursor fallback.',
      );
    }
    return false;
  }

  startHyprlandCursorFallback() {
    if (!process.env.HYPRLAND_INSTANCE_SIGNATURE) return;
    this.mode = 'hyprland-cursor';
    let polling = false;
    this.cursorPollTimer = setInterval(async () => {
      if (polling) return;
      polling = true;
      try {
        const { stdout } = await execFileAsync('hyprctl', ['cursorpos'], { timeout: 500 });
        const [xStr, yStr] = stdout.trim().split(',');
        const x = Number(xStr);
        const y = Number(yStr);
        if (Number.isFinite(x) && Number.isFinite(y) && (x !== this.lastCursor.x || y !== this.lastCursor.y)) {
          this.lastCursor = { x, y };
          this.recordMouseMove(x, y);
        }
      } catch {
        // Ignore transient hyprctl errors
      } finally {
        polling = false;
      }
    }, 150);
  }

  bufferEvent(evt) {
    this.eventsBuffer.push(evt);
  }

  async flush() {
    if (this.eventsBuffer.length === 0) return;
    const batch = [...this.eventsBuffer];
    this.eventsBuffer = [];
    try {
      await this.repository.recordEvent({
        occurredAt: new Date(),
        type: 'input_batch',
        data: batch,
      });
    } catch (e) {
      this.logger.error('Failed to save input batch', e);
    }
  }

  async stop() {
    if (this.flushInterval) clearInterval(this.flushInterval);
    this.flushInterval = null;
    if (this.cursorPollTimer) clearInterval(this.cursorPollTimer);
    this.cursorPollTimer = null;
    for (const stream of this.evdevStreams) {
      stream.destroy();
    }
    this.evdevStreams = [];
    if (this.mode === 'uiohook') {
      try {
        uIOhook.stop();
      } catch {
        // ignore if hook wasn't active
      }
    }
    await this.flush();
  }
}
