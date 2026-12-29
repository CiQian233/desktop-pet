import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('..', import.meta.url)));
const PROBE_EXE = join(ROOT, 'dist', 'probes', 'fullscreen-probe.exe');

function startProbe() {
  assert.equal(existsSync(PROBE_EXE), true, `missing compiled probe: ${PROBE_EXE}`);
  const child = spawn(PROBE_EXE, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8');
  let buffer = '';
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const waiter = waiters.shift();
      if (waiter) waiter.resolve(line);
    }
  });
  const readLine = (timeoutMs = 2000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`probe timed out after ${timeoutMs}ms`)), timeoutMs);
    waiters.push({
      resolve: (line) => {
        clearTimeout(timer);
        resolve(line);
      },
    });
  });
  const exitPromise = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, readLine, exitPromise };
}

test('compiled fullscreen-probe.exe answers queries, rejects bad input, and exits cleanly on EOF', async (t) => {
  const probe = startProbe();
  t.after(() => {
    if (probe.child.exitCode === null && probe.child.signalCode === null) probe.child.kill();
  });

  probe.child.stdin.write(`q 0 ${process.pid}\n`);
  const firstRaw = await probe.readLine(2000);
  const first = JSON.parse(firstRaw);
  assert.equal(first.ok, true);
  for (const key of ['foreground', 'own', 'shell', 'visible', 'minimized', 'noActivate', 'clickThrough', 'sameMonitor', 'coversMonitor']) {
    assert.equal(typeof first[key], 'boolean', `${key} must be boolean`);
  }
  for (const key of ['state', 'pid', 'left', 'top', 'width', 'height']) {
    assert.equal(typeof first[key], 'number', `${key} must be number`);
  }

  probe.child.stdin.write('bad\n');
  const badRaw = await probe.readLine(2000);
  assert.deepEqual(JSON.parse(badRaw), { ok: false });

  probe.child.stdin.end();
  const exited = await Promise.race([
    probe.exitPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('probe did not exit on stdin EOF')), 2000)),
  ]);
  assert.equal(exited.code, 0);
});
