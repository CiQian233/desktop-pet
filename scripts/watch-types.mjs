import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixEsmImports } from './fix-esm-imports.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

const mainWatcher = spawn(process.execPath, [tsc, '-p', 'tsconfig.main.json', '--watch', '--preserveWatchOutput'], {
  cwd: root,
  stdio: 'inherit',
});
const rendererWatcher = spawn(
  process.execPath,
  [tsc, '-p', 'tsconfig.renderer.json', '--watch', '--preserveWatchOutput'],
  {
    cwd: root,
    stdio: ['inherit', 'pipe', 'inherit'],
  },
);

// Re-apply explicit .js extensions after each incremental renderer build so
// Chromium ES modules keep resolving while watching.
let pendingFix = false;
let runningFix = false;
async function runFix() {
  if (runningFix) {
    pendingFix = true;
    return;
  }
  runningFix = true;
  try {
    const { files, rewrites } = await fixEsmImports();
    if (rewrites > 0) console.log(`[watch] fix-esm-imports: ${rewrites} specifiers in ${files} files`);
  } catch (err) {
    console.error('[watch] fix-esm-imports failed:', err);
  } finally {
    runningFix = false;
    if (pendingFix) {
      pendingFix = false;
      void runFix();
    }
  }
}

rendererWatcher.stdout.on('data', (chunk) => {
  process.stdout.write(chunk);
  if (/Watching for file changes/i.test(chunk.toString('utf8'))) {
    void runFix();
  }
});

const children = [mainWatcher, rendererWatcher];

function stop() {
  for (const child of children) child.kill();
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const child of children) {
  child.on('exit', (code) => {
    if (code && code !== 0) process.exitCode = code;
  });
}
