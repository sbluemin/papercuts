// Plugin version comparison and installed-update detection for the managed dashboard.
import { lstatSync, readdirSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const PLUGIN_NAME = 'papercuts';
export const DEFAULT_CHECK_INTERVAL_MS = 5_000;

type Semver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

export function parseSemver(value: string): Semver | null {
  const match = SEMVER_RE.exec(value);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, prerelease: match[4] ? match[4].split('.') : [] };
}

export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return null;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  const lp = left.prerelease;
  const rp = right.prerelease;
  if (lp.length === 0 && rp.length === 0) return 0;
  if (lp.length === 0) return 1;
  if (rp.length === 0) return -1;
  const len = Math.max(lp.length, rp.length);
  for (let i = 0; i < len; i++) {
    if (i >= lp.length) return -1;
    if (i >= rp.length) return 1;
    if (lp[i] === rp[i]) continue;
    const lNum = /^\d+$/.test(lp[i]);
    const rNum = /^\d+$/.test(rp[i]);
    if (lNum && rNum) {
      return BigInt(lp[i]) < BigInt(rp[i]) ? -1 : 1;
    }
    if (lNum !== rNum) return lNum ? -1 : 1;
    return lp[i] < rp[i] ? -1 : 1;
  }
  return 0;
}

function readManifestVersion(path: string): string | null {
  let raw: string;
  try {
    if (!lstatSync(path).isFile()) return null;
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { name, version } = parsed as { name?: unknown; version?: unknown };
    if (name !== PLUGIN_NAME || typeof version !== 'string') return null;
    return parseSemver(version) ? version : null;
  } catch {
    return null;
  }
}

/** Reads the Papercuts plugin version from .claude-plugin/plugin.json or package.json. */
export function readPluginVersion(pluginRoot: string): string | null {
  const pluginDir = join(pluginRoot, '.claude-plugin');
  try {
    if (lstatSync(pluginDir).isDirectory()) {
      const fromPlugin = readManifestVersion(join(pluginDir, 'plugin.json'));
      if (fromPlugin) return fromPlugin;
    }
  } catch {
    // Fall back to package.json when .claude-plugin is absent.
  }
  return readManifestVersion(join(pluginRoot, 'package.json'));
}

function hasDashboardFiles(pluginRoot: string): boolean {
  try {
    return lstatSync(join(pluginRoot, 'src')).isDirectory()
      && lstatSync(join(pluginRoot, 'src', 'dashboard-command.ts')).isFile()
      && lstatSync(join(pluginRoot, 'src', 'dashboard.ts')).isFile();
  } catch {
    return false;
  }
}

/**
 * Returns the highest installed Papercuts version strictly newer than currentVersion, or null.
 * Only scans sibling directories when pluginRoot is itself a versioned cache directory
 * (e.g. .../plugins/cache/papercuts/papercuts/<currentVersion>) so dev checkouts never scan unrelated folders.
 */
export function findNewerInstalledVersion(pluginRoot: string, currentVersion: string): string | null {
  if (!parseSemver(currentVersion)) return null;
  let newest: string | null = null;
  const consider = (version: string | null) => {
    if (!version) return;
    if (compareVersions(version, newest ?? currentVersion) === 1) newest = version;
  };

  // In-place upgrade of the current plugin directory.
  if (hasDashboardFiles(pluginRoot)) {
    consider(readPluginVersion(pluginRoot));
  }

  // Side-by-side plugin cache directory (.../cache/<marketplace>/papercuts/<version>/).
  if (basename(pluginRoot) === currentVersion) {
    const versionsDir = dirname(pluginRoot);
    let entries;
    try {
      entries = readdirSync(versionsDir, { withFileTypes: true });
    } catch {
      return newest;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (compareVersions(entry.name, newest ?? currentVersion) !== 1) continue;
      const candidateRoot = join(versionsDir, entry.name);
      try {
        if (!lstatSync(candidateRoot).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!hasDashboardFiles(candidateRoot)) continue;
      const candidateVersion = readPluginVersion(candidateRoot);
      if (candidateVersion === entry.name) consider(candidateVersion);
    }
  }

  return newest;
}

/**
 * Watches for a newer installed version of Papercuts and invokes onNewerVersion once when found.
 * Combines fs.watch (fast reaction) with a periodic timer (resilience against missed watch events).
 */
export function watchForNewerVersion(
  pluginRoot: string,
  currentVersion: string,
  onNewerVersion: (newerVersion: string) => void,
  intervalMs = DEFAULT_CHECK_INTERVAL_MS,
): () => void {
  if (!parseSemver(currentVersion)) return () => {};
  let disposed = false;
  const watchers: FSWatcher[] = [];
  let shortTimer: ReturnType<typeof setTimeout> | undefined;
  let followUpTimer: ReturnType<typeof setTimeout> | undefined;

  const check = () => {
    if (disposed) return;
    const newer = findNewerInstalledVersion(pluginRoot, currentVersion);
    if (newer) {
      dispose();
      onNewerVersion(newer);
    }
  };

  const scheduleCheck = () => {
    if (disposed) return;
    // Two short staggered checks catch mkdir followed quickly by file copies.
    if (!shortTimer) {
      shortTimer = setTimeout(() => { shortTimer = undefined; check(); }, 150);
      shortTimer.unref();
    }
    if (!followUpTimer) {
      followUpTimer = setTimeout(() => { followUpTimer = undefined; check(); }, 600);
      followUpTimer.unref();
    }
  };

  const watchDir = (target: string) => {
    try {
      const w = watch(target, scheduleCheck);
      w.on('error', () => {});
      w.unref();
      watchers.push(w);
    } catch {
      // Fall back silently to periodic polling.
    }
  };

  watchDir(pluginRoot);
  watchDir(join(pluginRoot, '.claude-plugin'));
  if (basename(pluginRoot) === currentVersion) {
    watchDir(dirname(pluginRoot));
  }

  const timer = setInterval(check, intervalMs);
  timer.unref();

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    if (shortTimer) { clearTimeout(shortTimer); shortTimer = undefined; }
    if (followUpTimer) { clearTimeout(followUpTimer); followUpTimer = undefined; }
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    watchers.length = 0;
  }

  return dispose;
}
