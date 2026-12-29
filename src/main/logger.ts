import { app } from 'electron';
import { appendFileSync, existsSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';

const LOG_PROBE_BYTES = 64 * 1024;
let logSinceProbe = LOG_PROBE_BYTES;
let runtimeLogFile = '';

export function initLogFile(overridePath: string): void {
  runtimeLogFile = overridePath;
}

function resolveRuntimeLogFile(): string {
  if (runtimeLogFile) return runtimeLogFile;
  try {
    // app.getPath('userData') is not reliable before app.whenReady on every
    // Electron/Windows combination, so resolve the default lazily on first use.
    runtimeLogFile = join(app.getPath('userData'), 'pet.log');
  } catch {
    // Logging must never prevent startup; a later write can retry.
  }
  return runtimeLogFile;
}

function formatLogArg(arg: unknown): string {
  if (arg instanceof Error) return arg.stack ?? arg.message;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return inspect(arg, { depth: 3, breakLength: Infinity });
  }
}

export function writeLog(level: string, args: unknown[]): void {
  const file = resolveRuntimeLogFile();
  if (!file) return;
  try {
    const line = `${new Date().toISOString()} [${level}] ${args.map(formatLogArg).join(' ')}\n`;
    // Keep the diagnostic log bounded; losing old log history is preferable to
    // filling the user's disk over long idle periods. The size is only probed
    // once a meaningful amount has been written since the last probe, instead
    // of two synchronous stat calls for every single line.
    logSinceProbe += line.length;
    if (logSinceProbe > LOG_PROBE_BYTES) {
      logSinceProbe = 0;
      if (existsSync(file) && statSync(file).size > 1_000_000) truncateSync(file, 0);
    }
    appendFileSync(file, line, 'utf8');
  } catch {
    /* logging must never break the app */
  }
}

export function installConsoleFileLogging(): void {
  for (const level of ['log', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      writeLog(level, args);
      original(...args);
    };
  }
}

// A stray exception must not make the pet vanish without a trace. Log it, mark
// the tray so the user can tell something is wrong, and carry on: the pet's
// jobs (window, tray, config) all re-read their state on every call. Only a
// storm -- this many within a minute -- ends the app, since that state is not
// recoverable and would otherwise spin silently.
const MAX_UNCAUGHT_PER_MINUTE = 6;

export function installUncaughtHandlers(setTrayNotice: (text: string | null) => void): void {
  const uncaught = { windowStart: 0, count: 0, quietTimer: null as NodeJS.Timeout | null };
  process.on('uncaughtException', (err) => {
    const now = Date.now();
    if (now - uncaught.windowStart > 60_000) {
      uncaught.windowStart = now;
      uncaught.count = 0;
    }
    uncaught.count++;
    if (uncaught.count >= MAX_UNCAUGHT_PER_MINUTE) {
      writeLog('fatal', [`${uncaught.count} uncaught exceptions within a minute; giving up`, err]);
      app.exit(1);
      return;
    }
    writeLog('uncaught', [err]);
    setTrayNotice('CalicoPet 发生错误，详情见用户目录中的 pet.log');
    if (uncaught.quietTimer) clearTimeout(uncaught.quietTimer);
    uncaught.quietTimer = setTimeout(() => {
      uncaught.quietTimer = null;
      setTrayNotice(null);
    }, 60_000);
  });
  process.on('unhandledRejection', (reason) => {
    writeLog('fatal', [reason]);
  });
}
