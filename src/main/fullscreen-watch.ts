import { type ChildProcess, spawn } from 'node:child_process';
import type { BrowserWindow } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  BLIND_REPORT,
  FullscreenDebouncer,
  isFullscreenOnPetDisplay,
  type ForegroundReport,
} from './fullscreen-policy';

/**
 * Asks "is a full-screen app in front on the pet's display?" a couple of times
 * a second-less often, and reports when the answer changes.
 *
 * The looking itself is done by ONE hidden, long-lived helper
 * (scripts/fullscreen-probe.ps1). Spawning a process per poll costs a CPU
 * spike and a console flicker every time; instead the helper is started once,
 * main writes a request line to its stdin and reads one JSON line back, and
 * the helper does nothing at all between questions. It is started when the
 * pet needs watching and closed when it does not (switch off, pet hidden,
 * screen locked, machine suspended), and it exits by itself when main goes
 * away, because its stdin closes.
 *
 * Everything that can fail is made harmless: a helper that cannot be started,
 * that crashes, or that stops answering only costs a sample. The pet stays
 * visible, which is the safe direction.
 */

export interface FullscreenWatchOptions {
  /** the pet window; its native handle tells the helper which display to watch */
  petWindow: () => BrowserWindow | null;
  /** this app's pid, so the helper ignores the pet's own windows */
  appPid: number;
  /** the helper script, as shipped with the app */
  probeScript: string;
  /** Windows PowerShell 5.1, which every Windows has */
  powershellPath: string;
  /** how long to wait between two questions */
  intervalMs?: number;
  /** a helper that has answered before gets this long to answer again */
  answerTimeoutMs?: number;
  /** the first answer also waits for the helper to compile its Win32 calls */
  bootTimeoutMs?: number;
  /** after this many unanswered questions in a row, ask this rarely instead */
  failureRetryMs?: number;
  /** every answer, right or wrong (diagnostics) */
  onSample?: (report: ForegroundReport) => void;
  /** the pet's display became covered / is no longer covered */
  onChange?: (covering: boolean) => void;
  log?: (message: string) => void;
}

export const FULLSCREEN_WATCH_DEFAULTS = {
  intervalMs: 1800,
  answerTimeoutMs: 2500,
  bootTimeoutMs: 20000,
  failureRetryMs: 60000,
} as const;

/** one request / one answer at a time */
interface Waiter {
  /** `failed` is false when the question was withdrawn because the watch was stopped */
  settle: (report: ForegroundReport, failed: boolean) => void;
  timer: NodeJS.Timeout;
}

export class FullscreenWatch {
  private child: ChildProcess | null = null;
  /** helpers whose stdin is closed and that have not reported their exit yet */
  private readonly retiring = new Set<ChildProcess>();
  private gone: Array<() => void> = [];
  private wanted = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private busy = false;
  private stdoutBuffer = '';
  private stderrTail = '';
  private waiter: Waiter | null = null;
  /** the current helper has answered at least once */
  private answered = false;
  private failures = 0;
  private warned = false;
  private scriptMissingWarned = false;
  private readonly debouncer = new FullscreenDebouncer();
  private covering = false;
  private lastHelperPid: number | null = null;
  /** test-only: a probe is feeding samples (see simulate) */
  private feeding = false;

  constructor(private readonly options: FullscreenWatchOptions) {}

  /** begin asking; a no-op while already asking */
  start(): void {
    if (this.wanted) return;
    this.wanted = true;
    // The helper was closed on purpose last time, so it has not failed: hiding
    // and showing the pet, or locking and unlocking, a few times in a row must
    // not leave the detector backing off for a minute.
    this.failures = 0;
    this.schedule(0);
  }

  /**
   * Stop asking and close the helper. What was last seen is kept: the pet that
   * was hidden by a full-screen app does not flash over it when the screen is
   * unlocked or the pet is shown again, the next sample decides.
   */
  stop(): void {
    this.wanted = false;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.closeChild();
  }

  /** the switch was turned off: forget what was seen, nothing is covering any more */
  forget(): void {
    this.debouncer.reset();
    this.apply(false);
  }

  get polling(): boolean {
    return this.wanted;
  }

  get isCovering(): boolean {
    return this.covering;
  }

  /** pid of the helper answering right now, if there is one */
  get helperPid(): number | null {
    return this.child?.pid ?? null;
  }

  /** the most recent helper's pid; it may already have exited */
  get lastHelper(): number | null {
    return this.child?.pid ?? this.lastHelperPid;
  }

  /** true while a helper process of this watch is still alive */
  helperAlive(): boolean {
    return this.child !== null || this.retiring.size > 0;
  }

  /** resolves once no helper process is alive any more */
  whenHelperGone(): Promise<void> {
    if (!this.helperAlive()) return Promise.resolve();
    return new Promise((resolve) => this.gone.push(resolve));
  }

  /**
   * Test-only: feed a sample as if the helper had reported it. From here on the
   * real helper's answers are still recorded but do not decide, so a probe can
   * act out a full-screen app without the desktop underneath interfering.
   */
  simulate(hit: boolean): void {
    this.feeding = true;
    this.apply(hit);
  }

  /** test-only: the probe is done; the helper's answers decide again */
  unsimulate(): void {
    this.feeding = false;
  }

  // -- internals --------------------------------------------------------------

  private schedule(delayMs: number): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.poll();
    }, Math.max(0, delayMs));
  }

  private async poll(): Promise<void> {
    if (!this.wanted || this.busy) return;
    this.busy = true;
    let report: ForegroundReport = BLIND_REPORT;
    let failed = true;
    try {
      const answer = await this.query();
      report = answer.report;
      failed = answer.failed;
    } catch (err) {
      this.log(`question could not be sent: ${String(err)}`);
    } finally {
      this.busy = false;
    }
    this.ingest(report, failed);
    if (this.wanted) this.schedule(this.failures >= 3 ? this.failureRetryMs : this.intervalMs);
  }

  private ingest(report: ForegroundReport, failed: boolean): void {
    if (report.ok) {
      this.answered = true;
      this.failures = 0;
      this.warned = false;
      // while a probe feeds samples, the real answer is recorded but does not decide
      if (!this.feeding) this.apply(isFullscreenOnPetDisplay(report));
    } else if (failed) {
      this.failures++;
      if (this.failures === 3 && !this.warned) {
        this.warned = true;
        this.log('full-screen detector is not answering; the pet stays visible and the detector retries rarely');
      }
    }
    // a question withdrawn because the watch was stopped on purpose is neither
    this.options.onSample?.(report);
  }

  private apply(hit: boolean): void {
    const covering = this.debouncer.sample(hit);
    if (covering === this.covering) return;
    this.covering = covering;
    this.options.onChange?.(covering);
  }

  private async query(): Promise<{ report: ForegroundReport; failed: boolean }> {
    const child = this.ensureChild();
    const stdin = child?.stdin;
    const hwnd = this.petHandle();
    if (!child || !stdin?.writable || hwnd === null) return { report: BLIND_REPORT, failed: true };
    return new Promise((resolve) => {
      // A helper that goes silent is not coming back: drop it and start a
      // fresh one on the next question.
      const timer = setTimeout(() => {
        this.waiter = null;
        resolve({ report: BLIND_REPORT, failed: true });
        this.closeChild();
      }, this.answered ? this.answerTimeoutMs : this.bootTimeoutMs);
      this.waiter = {
        settle: (report, failed) => {
          clearTimeout(timer);
          this.waiter = null;
          resolve({ report, failed });
        },
        timer,
      };
      try {
        stdin.write(`q ${hwnd} ${this.options.appPid}\n`);
      } catch (err) {
        // nobody will answer now; the next question starts a fresh helper
        this.waiter = null;
        clearTimeout(timer);
        resolve({ report: BLIND_REPORT, failed: true });
        throw err;
      }
    });
  }

  /** the pet window's native handle as a decimal string, or null without a window */
  private petHandle(): string | null {
    const win = this.options.petWindow();
    if (!win || win.isDestroyed()) return null;
    try {
      const handle = win.getNativeWindowHandle();
      if (handle.length >= 8) return handle.readBigUInt64LE(0).toString();
      if (handle.length >= 4) return String(handle.readUInt32LE(0));
    } catch {
      /* the window went away between the check and the call */
    }
    return null;
  }

  private ensureChild(): ChildProcess | null {
    const current = this.child;
    if (current && current.exitCode === null && current.signalCode === null && !this.retiring.has(current)) return current;
    this.closeChild();
    if (!existsSync(this.options.probeScript)) {
      if (!this.scriptMissingWarned) {
        this.scriptMissingWarned = true;
        this.log(`full-screen probe script missing at ${this.options.probeScript}; auto-hide stays off`);
      }
      return null;
    }
    const child = spawn(
      this.options.powershellPath,
      ['-NoProfile', '-NonInteractive', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', this.options.probeScript],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    this.child = child;
    this.answered = false;
    this.stderrTail = '';
    this.lastHelperPid = child.pid ?? null;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    child.on('error', (err) => {
      this.log(`full-screen helper could not be started: ${err.message}`);
      this.loseChild(child);
    });
    child.on('exit', (code, signal) => {
      if (!this.retiring.delete(child)) {
        const detail = this.stderrTail.replace(/#< CLIXML\s*/g, '').trim().slice(-400);
        this.log(`full-screen helper exited on its own (code ${code}, signal ${signal})${detail ? `: ${detail}` : ''}`);
      }
      this.loseChild(child);
    });
    return child;
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > 16384) this.stdoutBuffer = this.stdoutBuffer.slice(-16384);
    let newline: number;
    while ((newline = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line || !this.waiter) continue;
      let report: ForegroundReport = BLIND_REPORT;
      try {
        const parsed = JSON.parse(line) as Partial<ForegroundReport>;
        if (parsed.ok === true && typeof parsed.foreground === 'boolean') report = { ...BLIND_REPORT, ...parsed, ok: true };
      } catch {
        /* not JSON: counted as no answer */
      }
      this.settle(report);
    }
  }

  /** answer the waiting question; `failed` is false when this side withdrew it */
  private settle(report: ForegroundReport, failed = true): void {
    const waiter = this.waiter;
    if (!waiter) return;
    this.waiter = null;
    clearTimeout(waiter.timer);
    waiter.settle(report, failed);
  }

  private loseChild(child: ChildProcess): void {
    if (this.child === child) this.child = null;
    this.retiring.delete(child);
    // the helper went away while a question was open: that one is lost
    this.settle(BLIND_REPORT, true);
    this.notifyGone();
  }

  /** closing stdin is what the helper waits for; killing it is only the backstop */
  private closeChild(): void {
    const child = this.child;
    if (!child) return;
    this.child = null;
    // withdrawn, not lost: the watch is being stopped on purpose
    this.settle(BLIND_REPORT, false);
    this.retiring.add(child);
    try {
      child.stdin?.end();
    } catch {
      /* already gone */
    }
    const killer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }, 1500);
    // must not keep the app alive on its own while it is quitting
    killer.unref();
  }

  private notifyGone(): void {
    if (this.helperAlive()) return;
    for (const resolve of this.gone.splice(0)) resolve();
  }

  private get intervalMs(): number {
    return this.options.intervalMs ?? FULLSCREEN_WATCH_DEFAULTS.intervalMs;
  }

  private get answerTimeoutMs(): number {
    return this.options.answerTimeoutMs ?? FULLSCREEN_WATCH_DEFAULTS.answerTimeoutMs;
  }

  private get bootTimeoutMs(): number {
    return this.options.bootTimeoutMs ?? FULLSCREEN_WATCH_DEFAULTS.bootTimeoutMs;
  }

  private get failureRetryMs(): number {
    return this.options.failureRetryMs ?? FULLSCREEN_WATCH_DEFAULTS.failureRetryMs;
  }

  private log(message: string): void {
    this.options.log?.(message);
  }
}

/** Windows PowerShell 5.1: present on every Windows, unlike the newer pwsh */
export function windowsPowerShellPath(systemRoot = process.env.SystemRoot): string {
  return join(systemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}
