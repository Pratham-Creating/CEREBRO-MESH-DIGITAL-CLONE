import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { normalizeAppName } from './app-normalizer.js';

const execFileAsync = promisify(execFile);

const TEXT_MIME_PRIORITY = [
  'text/plain;charset=utf-8',
  'text/plain',
  'UTF8_STRING',
  'TEXT',
  'STRING',
];

export function parseEndpoint(endpoint) {
  if (!endpoint) return { address: null, port: null };
  const idx = endpoint.lastIndexOf(':');
  if (idx <= 0) return { address: endpoint, port: null };
  const address = endpoint.slice(0, idx).replace(/^\[|\]$/g, '');
  const portNum = Number(endpoint.slice(idx + 1));
  return {
    address,
    port: Number.isFinite(portNum) ? portNum : endpoint.slice(idx + 1),
  };
}

export function parseSsOutput(stdout, targetPids) {
  if (!stdout || !targetPids || targetPids.size === 0) return [];
  const connections = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;

    const procInfo = parts.slice(4).join(' ');
    let matched = false;
    for (const match of procInfo.matchAll(/pid=(\d+)/g)) {
      if (targetPids.has(Number(match[1]))) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;

    const local = parseEndpoint(parts[2]);
    const remote = parseEndpoint(parts[3]);
    connections.push({
      localAddress: local.address,
      localPort: local.port,
      remoteAddress: remote.address,
      remotePort: remote.port,
    });
  }
  return connections;
}

export function selectClipboardMime(rawTypes) {
  const types = rawTypes
    .split('\n')
    .map((t) => t.trim())
    .filter(Boolean);
  if (types.includes('text/uri-list')) {
    return { kind: 'files', mime: null };
  }
  for (const candidate of TEXT_MIME_PRIORITY) {
    if (types.includes(candidate)) {
      return { kind: 'text', mime: candidate };
    }
  }
  return { kind: 'empty', mime: null };
}

async function readProcComm(pid) {
  if (!pid || pid <= 0) return null;
  try {
    const comm = await fs.readFile(`/proc/${pid}/comm`, 'utf8');
    return comm.trim() || null;
  } catch {
    return null;
  }
}

async function collectDescendantPids(rootPid) {
  const pids = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const current = queue.shift();
    try {
      const tasks = await fs.readdir(`/proc/${current}/task`);
      for (const tid of tasks) {
        try {
          const children = await fs.readFile(`/proc/${current}/task/${tid}/children`, 'utf8');
          for (const token of children.trim().split(/\s+/)) {
            const childPid = Number(token);
            if (childPid > 0 && !pids.has(childPid)) {
              pids.add(childPid);
              queue.push(childPid);
            }
          }
        } catch {
          // Task exited between readdir and readFile
        }
      }
    } catch {
      // Process exited or /proc/<pid>/task unavailable
    }
  }
  return pids;
}

function findFocusedSwayNode(node) {
  if (!node) return null;
  if (node.focused) return node;
  for (const list of [node.nodes || [], node.floating_nodes || []]) {
    for (const child of list) {
      const found = findFocusedSwayNode(child);
      if (found) return found;
    }
  }
  return null;
}

async function getActiveWindowLinux() {
  if (process.env.HYPRLAND_INSTANCE_SIGNATURE) {
    try {
      const { stdout } = await execFileAsync('hyprctl', ['-j', 'activewindow'], { timeout: 2000 });
      const win = JSON.parse(stdout || '{}');
      const processId = Number(win.pid) > 0 ? Number(win.pid) : null;
      const processName = await readProcComm(processId);
      const rawAppName = win.class || win.initialClass || processName || null;
      const appName = normalizeAppName(rawAppName, processName);
      const windowTitle = win.title ?? null;
      return { appName, rawAppName, processName, processId, windowTitle };
    } catch {
      return { appName: null, processName: null, processId: null, windowTitle: null };
    }
  }

  if (process.env.SWAYSOCK) {
    try {
      const { stdout } = await execFileAsync('swaymsg', ['-t', 'get_tree'], { timeout: 2000 });
      const focused = findFocusedSwayNode(JSON.parse(stdout || '{}'));
      const processId = Number(focused?.pid) > 0 ? Number(focused.pid) : null;
      const processName = await readProcComm(processId);
      const rawAppName = focused?.app_id || focused?.window_properties?.class || processName || null;
      const appName = normalizeAppName(rawAppName, processName);
      const windowTitle = focused?.name ?? null;
      return { appName, rawAppName, processName, processId, windowTitle };
    } catch {
      return { appName: null, processName: null, processId: null, windowTitle: null };
    }
  }

  if (process.env.DISPLAY) {
    try {
      const { stdout: winIdRaw } = await execFileAsync('xdotool', ['getactivewindow'], { timeout: 2000 });
      const winId = winIdRaw.trim();
      if (!winId) return { appName: null, processName: null, processId: null, windowTitle: null };
      const [pidRes, titleRes] = await Promise.allSettled([
        execFileAsync('xdotool', ['getwindowpid', winId], { timeout: 1500 }),
        execFileAsync('xdotool', ['getwindowname', winId], { timeout: 1500 }),
      ]);
      const processId = pidRes.status === 'fulfilled' ? (Number(pidRes.value.stdout.trim()) || null) : null;
      const processName = await readProcComm(processId);
      const appName = normalizeAppName(processName);
      const windowTitle = titleRes.status === 'fulfilled' ? (titleRes.value.stdout.replace(/\n$/, '') || null) : null;
      return { appName, rawAppName: processName, processName, processId, windowTitle };
    } catch {
      return { appName: null, processName: null, processId: null, windowTitle: null };
    }
  }

  return { appName: null, processName: null, processId: null, windowTitle: null };
}

async function getClipboardLinux() {
  if (process.env.WAYLAND_DISPLAY) {
    try {
      const { stdout: rawTypes } = await execFileAsync('wl-paste', ['--list-types'], { timeout: 1500 });
      const choice = selectClipboardMime(rawTypes);
      if (choice.kind !== 'text') {
        return { kind: choice.kind, text: null };
      }
      const { stdout: text } = await execFileAsync(
        'wl-paste',
        ['--no-newline', '--type', choice.mime],
        { timeout: 1500, maxBuffer: 1024 * 1024 },
      );
      if (!text) return { kind: 'empty', text: null };
      return { kind: 'text', text };
    } catch {
      return { kind: 'empty', text: null };
    }
  }

  if (process.env.DISPLAY) {
    try {
      const { stdout: text } = await execFileAsync('xclip', ['-o', '-selection', 'clipboard'], {
        timeout: 1500,
        maxBuffer: 1024 * 1024,
      });
      return text ? { kind: 'text', text } : { kind: 'empty', text: null };
    } catch {
      try {
        const { stdout: text } = await execFileAsync('xsel', ['-ob'], {
          timeout: 1500,
          maxBuffer: 1024 * 1024,
        });
        return text ? { kind: 'text', text } : { kind: 'empty', text: null };
      } catch {
        return { kind: 'empty', text: null };
      }
    }
  }

  return { kind: 'empty', text: null };
}

async function getNetworkLinux(processId) {
  if (!processId || processId <= 0) return [];
  try {
    const [targetPids, { stdout }] = await Promise.all([
      collectDescendantPids(processId),
      execFileAsync('ss', ['-Htnp', 'state', 'established'], { timeout: 2000, maxBuffer: 1024 * 1024 }),
    ]);
    return parseSsOutput(stdout, targetPids);
  } catch {
    return [];
  }
}

async function ensureWaylandIdleBinary(logger) {
  const binaryPath = fileURLToPath(new URL('../../scripts/.wayland-idle', import.meta.url));
  if (existsSync(binaryPath)) return binaryPath;

  const sourcePath = fileURLToPath(new URL('../../scripts/wayland-idle.c', import.meta.url));
  const protocolXml = '/usr/share/wayland-protocols/staging/ext-idle-notify/ext-idle-notify-v1.xml';
  if (!existsSync(sourcePath) || !existsSync(protocolXml)) return null;

  const buildDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cerebro-wayland-idle-'));
  try {
    const headerPath = path.join(buildDir, 'ext-idle-notify-v1-client-protocol.h');
    const codePath = path.join(buildDir, 'ext-idle-notify-v1-protocol.c');
    await execFileAsync('wayland-scanner', ['client-header', protocolXml, headerPath], { timeout: 5000 });
    await execFileAsync('wayland-scanner', ['private-code', protocolXml, codePath], { timeout: 5000 });
    await execFileAsync(
      'gcc',
      ['-O2', `-I${buildDir}`, sourcePath, codePath, '-lwayland-client', '-o', binaryPath],
      { timeout: 10_000 },
    );
    return binaryPath;
  } catch (err) {
    logger.warn?.('Could not compile wayland-idle helper:', err.message);
    return null;
  } finally {
    await fs.rm(buildDir, { recursive: true, force: true });
  }
}

function createWaylandIdleMonitor(logger) {
  let child = null;
  let idleStartedAt = null;
  let ready = false;
  let started = false;
  let stdoutBuf = '';
  const thresholdMs = 1000;

  async function init() {
    if (started) return;
    started = true;
    const bin = await ensureWaylandIdleBinary(logger);
    if (!bin) return;

    child = spawn(bin, [String(thresholdMs)], { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line === 'ready' || line === 'resumed') {
          ready = true;
          idleStartedAt = null;
        } else if (line === 'idled') {
          ready = true;
          idleStartedAt = Date.now() - thresholdMs;
        }
      }
    });
    child.on('error', () => {
      ready = false;
      child = null;
    });
    child.on('exit', () => {
      ready = false;
      child = null;
    });
  }

  return {
    async getIdleMs() {
      if (!started) await init();
      if (!ready) return null;
      return idleStartedAt !== null ? Math.max(0, Date.now() - idleStartedAt) : 0;
    },
    async stop() {
      if (child) {
        child.kill('SIGTERM');
        child = null;
      }
    },
  };
}

function createLinuxSampler(logger = console) {
  const waylandIdle = process.env.WAYLAND_DISPLAY ? createWaylandIdleMonitor(logger) : null;
  let lastActivitySignature = null;
  let lastActivityAt = Date.now();

  async function getIdleMs(windowInfo, clipboard) {
    if (waylandIdle) {
      const idleMs = await waylandIdle.getIdleMs();
      if (idleMs !== null) return idleMs;
    }

    if (process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      try {
        const { stdout } = await execFileAsync('xprintidle', [], { timeout: 1000 });
        const ms = Number(stdout.trim());
        if (Number.isFinite(ms) && ms >= 0) return ms;
      } catch {
        // Fall through to fallback
      }
    }

    // Fallback: track changes in window/clipboard/cursor position if native idle is unavailable
    let cursor = '';
    if (process.env.HYPRLAND_INSTANCE_SIGNATURE) {
      try {
        const { stdout } = await execFileAsync('hyprctl', ['cursorpos'], { timeout: 1000 });
        cursor = stdout.trim();
      } catch {
        // ignore
      }
    }
    const sig = `${windowInfo.appName || ''}|${windowInfo.processId || ''}|${windowInfo.windowTitle || ''}|${clipboard.text || ''}|${cursor}`;
    if (sig !== lastActivitySignature) {
      lastActivitySignature = sig;
      lastActivityAt = Date.now();
    }
    return Date.now() - lastActivityAt;
  }

  const sample = async () => {
    const [windowInfo, clipboard] = await Promise.all([
      getActiveWindowLinux(),
      getClipboardLinux(),
    ]);
    const [idleMs, network] = await Promise.all([
      getIdleMs(windowInfo, clipboard),
      getNetworkLinux(windowInfo.processId),
    ]);
    return {
      appName: windowInfo.appName,
      rawAppName: windowInfo.rawAppName || windowInfo.appName,
      processName: windowInfo.processName,
      processId: windowInfo.processId,
      windowTitle: windowInfo.windowTitle,
      idleMs,
      clipboard,
      network,
    };
  };

  sample.stop = async () => {
    if (waylandIdle) await waylandIdle.stop();
  };

  return sample;
}

export function createSystemSampler({ logger = console } = {}) {
  if (process.platform === 'linux') {
    return createLinuxSampler(logger);
  }

  const scriptPath = fileURLToPath(new URL('../../scripts/system-snapshot.ps1', import.meta.url));
  return async () => {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath,
    ], { windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 });

    // Remove unescaped control characters which occasionally corrupt PowerShell's ConvertTo-Json output
    const cleanStdout = stdout.trim().replace(/[\x00-\x1F\x7F-\x9F]/g, '');
    const parsed = JSON.parse(cleanStdout);
    if (parsed && parsed.appName) {
      parsed.rawAppName = parsed.appName;
      parsed.appName = normalizeAppName(parsed.appName, parsed.processName);
    }
    return parsed;
  };
}
