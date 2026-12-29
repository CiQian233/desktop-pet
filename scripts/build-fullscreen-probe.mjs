/**
 * Compiles scripts/fullscreen-probe.cs into dist/probes/fullscreen-probe.exe
 * using Windows' built-in .NET Framework csc.exe compiler.
 *
 * Uses an mtime check so incremental builds skip recompilation when the C#
 * source has not changed.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'scripts', 'fullscreen-probe.cs');
const OUT = join(ROOT, 'dist', 'probes', 'fullscreen-probe.exe');

function findCsc() {
  const windir = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

if (!existsSync(SRC)) {
  console.error(`build-fullscreen-probe: missing source ${SRC}`);
  process.exit(1);
}

if (existsSync(OUT) && statSync(OUT).mtimeMs >= statSync(SRC).mtimeMs) {
  console.log('build-fullscreen-probe: up to date');
  process.exit(0);
}

const csc = findCsc();
if (!csc) {
  console.error('build-fullscreen-probe: Windows .NET Framework csc.exe not found');
  process.exit(1);
}

mkdirSync(dirname(OUT), { recursive: true });
const result = spawnSync(csc, ['/nologo', '/target:exe', '/optimize+', `/out:${OUT}`, SRC], {
  stdio: 'inherit',
});
if (result.error) {
  console.error(`build-fullscreen-probe: failed to run csc.exe: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  process.exit(result.status ?? 1);
}
console.log(`build-fullscreen-probe: compiled ${OUT}`);
