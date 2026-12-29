// Zero-dependency helpers shared by the supervisor (index.js) and the updater (src/updater.js).
// Keeping this file free of third-party imports ensures rollback still works if an update breaks
// node_modules or syntax elsewhere in src/.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RESTART_CODE = 75;
export const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// Plain relative paths listed in a git exclude file (local files kept out of the repository).
// Comments, globs and negations are skipped. A missing file gives no paths.
export function excludedPaths(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  return text.split(/\r?\n/)
    .map((line) => line.trim().replace(/^\/+|\/+$/g, ''))
    .filter((name) => name && !name.startsWith('#') && !/[*?[\]!\\]/.test(name))
    .filter((name) => !name.split('/').some((part) => part === '..'))
    .map((name) => name.split('/').filter((part) => part && part !== '.').join('/'))
    .filter(Boolean);
}

// Top-level names only (used for extraction and entry skipping).
export function excludedNames(file) {
  return excludedPaths(file).filter((name) => !name.includes('/'));
}

// Names listed for local preservation: `.git/info/exclude` (git installs) and `.melon-preserve`
// (one path per line, works for archive installs).
export const PRESERVE_FILE = '.melon-preserve';
export function preservedPathsFor(rootDir = ROOT) {
  return [...new Set([
    ...excludedPaths(join(rootDir, '.git', 'info', 'exclude')),
    ...excludedPaths(join(rootDir, PRESERVE_FILE)),
  ])];
}

const _localPreservedPaths = preservedPathsFor(ROOT);

// Top-level entries untouched when swapping release files or rolling back: config, data,
// dependencies, local branding overrides, and anything the owner lists as preserved.
export const PRESERVE_ENTRIES = new Set([
  '.env',
  '.git',
  'branding',
  'data',
  'node_modules',
  ..._localPreservedPaths.filter((name) => !name.includes('/')),
]);

// Full relative paths (including nested ones) that updates keep untouched.
export const PRESERVED_PATHS = new Set(_localPreservedPaths);

export const pendingFilePath = (dataDir) => join(resolve(dataDir), 'updater-pending.json');
export const rollbackReportPath = (dataDir) => join(resolve(dataDir), 'updater-rollback.json');

export function readJsonFile(path) {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function writeJsonFile(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export function readPendingUpdate(dataDir) {
  return readJsonFile(pendingFilePath(dataDir));
}

export function clearPendingUpdate(dataDir) {
  rmSync(pendingFilePath(dataDir), { force: true });
}

export function readRollbackReport(dataDir) {
  return readJsonFile(rollbackReportPath(dataDir));
}

export function clearRollbackReport(dataDir) {
  rmSync(rollbackReportPath(dataDir), { force: true });
}

export function installDependencies(cwd = ROOT) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(npm, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
    cwd,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) return { ok: false, error: result.error.message };
  if (result.status !== 0) return { ok: false, error: `npm install exited with status ${result.status}` };
  return { ok: true, error: null };
}

// Copies every non-preserved entry from `fromDir` into `toDir`, merging directories file-by-file
// so custom local files inside subdirectories (like src/) survive tarball updates. `preserve` may
// be a Set of relative paths or a predicate; matching files are left untouched.
function shouldPreserve(preserve, rel) {
  if (!preserve) return false;
  return typeof preserve === 'function' ? Boolean(preserve(rel)) : Boolean(preserve.has?.(rel));
}

function mergeCopyEntry(src, dst, { fromRoot, preserve }) {
  const entries = readdirSync(src, { withFileTypes: true });
  mkdirSync(dst, { recursive: true });
  for (const entry of entries) {
    const childSrc = join(src, entry.name);
    const childDst = join(dst, entry.name);
    if (entry.isDirectory()) {
      mergeCopyEntry(childSrc, childDst, { fromRoot, preserve });
    } else if (entry.isFile()) {
      const rel = relative(fromRoot, childSrc).split(sep).join('/');
      if (shouldPreserve(preserve, rel)) continue;
      mkdirSync(dirname(childDst), { recursive: true });
      copyFileSync(childSrc, childDst);
    }
  }
}

export function copyCodeTree(fromDir, toDir, { skipConfig = false, preserve = null } = {}) {
  for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
    if (PRESERVE_ENTRIES.has(entry.name)) continue;
    if (skipConfig && entry.name === 'config.js' && existsSync(join(toDir, 'config.js'))) continue;
    const src = join(fromDir, entry.name);
    const dst = join(toDir, entry.name);
    if (shouldPreserve(preserve, entry.name)) continue;
    if (entry.isDirectory()) {
      mergeCopyEntry(src, dst, { fromRoot: fromDir, preserve });
    } else {
      rmSync(dst, { recursive: true, force: true });
      cpSync(src, dst, { recursive: true });
    }
  }
}

export function rollbackPendingUpdate(pending, { rootDir = ROOT, dataDir, reason = 'Startup failed after update' } = {}) {
  if (!pending) return { ok: false, error: 'No pending update to roll back.' };
  const resolvedDataDir = resolve(dataDir || process.env.DATA_DIR || 'data');
  const errors = [];

  try {
    if (pending.installType === 'git' && pending.fromRef) {
      if (pending.fromBranch && pending.fromBranch !== 'HEAD') {
        execFileSync('git', ['checkout', '-B', pending.fromBranch, pending.fromRef], { cwd: rootDir, stdio: 'pipe' });
      } else {
        execFileSync('git', ['reset', '--hard', pending.fromRef], { cwd: rootDir, stdio: 'pipe' });
      }
    } else if (pending.installType === 'tarball' && pending.codeBackupDir && existsSync(pending.codeBackupDir)) {
      for (const rel of pending.addedFiles ?? []) {
        const target = resolve(rootDir, rel);
        if (target.startsWith(`${resolve(rootDir)}${sep}`)) rmSync(target, { recursive: true, force: true });
      }
      copyCodeTree(pending.codeBackupDir, rootDir, { skipConfig: false });
    }
  } catch (error) {
    errors.push(`code restore failed: ${error.message}`);
  }

  if (pending.configBackup && existsSync(pending.configBackup)) {
    try {
      copyFileSync(pending.configBackup, join(rootDir, 'config.js'));
    } catch (error) {
      errors.push(`config.js restore failed: ${error.message}`);
    }
  }

  if (pending.dbBackup && existsSync(pending.dbBackup)) {
    try {
      const targetDb = pending.dbPath || join(resolvedDataDir, 'melon.db');
      rmSync(`${targetDb}-wal`, { force: true });
      rmSync(`${targetDb}-shm`, { force: true });
      copyFileSync(pending.dbBackup, targetDb);
    } catch (error) {
      errors.push(`database restore failed: ${error.message}`);
    }
  }

  if (pending.depsChanged) {
    const dep = installDependencies(rootDir);
    if (!dep.ok) errors.push(dep.error);
  }

  const report = {
    at: Date.now(),
    fromRef: pending.fromRef ?? null,
    fromLabel: pending.fromLabel ?? pending.fromRef ?? 'previous version',
    toRef: pending.toRef ?? null,
    toLabel: pending.toLabel ?? pending.toRef ?? 'new version',
    reason,
    errors,
  };
  writeJsonFile(rollbackReportPath(resolvedDataDir), report);
  clearPendingUpdate(resolvedDataDir);
  return { ok: errors.length === 0, report, errors };
}
