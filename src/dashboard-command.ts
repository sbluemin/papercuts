// The private control socket belongs to a data directory, independent of the
// plugin version and the HTTP port. Never send signals to a saved PID.
import { execFile, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parsePort, startDashboard } from './dashboard.ts';
import { openStore } from './store.ts';
import { compareVersions, readPluginVersion, watchForNewerVersion } from './version.ts';

const dir = process.env.PAPERCUTS_DATA_DIR ?? join(homedir(), '.papercuts');
const windows = process.platform === 'win32';
const pluginRoot = dirname(import.meta.dirname);
const currentVersion = readPluginVersion(pluginRoot);

type ControlCommand = 'info' | 'port' | 'stop';
type ServerInfo =
  | { kind: 'running'; port: number; version: string | null }
  | { kind: 'stopping' };

// Unix socket names are relative to dir so even long macOS paths fit sockaddr_un.
function controlPath() {
  return windows
    ? '\\\\.\\pipe\\papercuts-' + createHash('sha256').update(realpathSync.native(dir)).digest('hex')
    : 'dashboard.sock';
}

function parsePortString(value: string): number | null {
  if (!/^[1-9]\d{0,4}$/.test(value)) return null;
  const port = Number(value);
  return port <= 65535 ? port : null;
}

function parseInfoReply(reply: string): ServerInfo {
  if (reply === 'stopping') return { kind: 'stopping' };
  const legacyPort = parsePortString(reply);
  if (legacyPort !== null) return { kind: 'running', port: legacyPort, version: null };
  if (reply.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(reply);
    } catch {
      throw new Error('Unexpected dashboard response.');
    }
    if (typeof parsed === 'object' && parsed !== null) {
      const { port, version } = parsed as { port?: unknown; version?: unknown };
      if (typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
        && (version === undefined || version === null || typeof version === 'string')) {
        return { kind: 'running', port, version: typeof version === 'string' ? version : null };
      }
    }
  }
  throw new Error('Unexpected dashboard response.');
}

function shouldReplace(runningVersion: string | null, nextVersion: string | null): boolean {
  if (nextVersion === null) return false;
  if (runningVersion === null) return true;
  return compareVersions(runningVersion, nextVersion) === -1;
}

function unlinkIfPresent(path: string) {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function listenControl(control: ReturnType<typeof createServer>, target: string) {
  const attempts = windows ? 10 : 1;
  for (let i = 0; i < attempts; i++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        control.once('error', onError);
        control.listen(target, () => {
          control.off('error', onError);
          resolve();
        });
      });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (i + 1 < attempts && (code === 'EADDRINUSE' || code === 'EACCES')) {
        await new Promise(resolve => setTimeout(resolve, 50));
        continue;
      }
      throw error;
    }
  }
}

async function serve(port: number) {
  process.umask(0o077);
  const store = openStore(dir);
  let dashboard: Awaited<ReturnType<typeof startDashboard>>;
  try {
    dashboard = await startDashboard({ store, port, dataLabel: join(dir, 'reports.sqlite') });
  } catch (error) {
    store.close();
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      const err = new Error(`Port ${port} is already in use. Set PAPERCUTS_PORT to another port or 0.`);
      err.name = 'PortInUseError';
      throw err;
    }
    throw error;
  }
  let stopWatcher = () => {};
  let stopping: Promise<void> | undefined;
  function stop() {
    return stopping ??= (async () => {
      stopWatcher();
      try {
        await dashboard.close();
      } finally {
        try {
          store.close();
        } finally {
          control.close();
        }
      }
    })();
  }
  const stopQuietly = () => { void stop().catch(() => {}); };
  const control = createServer({ allowHalfOpen: true }, client => {
    client.on('error', () => client.destroy());
    client.setTimeout(2000, () => client.destroy());
    let command = '';
    client.on('data', chunk => {
      command += chunk;
      if (command.length > 4) client.destroy();
    });
    client.once('end', () => {
      void (async () => {
        if (command === 'stop') {
          await stop();
          client.end('stopped');
        } else if (command === 'info') {
          if (stopping) {
            await stopping;
            client.end('stopping');
          } else {
            client.end(JSON.stringify({ port: dashboard.port, version: currentVersion }));
          }
        } else if (stopping) {
          await stopping;
          client.end('');
        } else {
          client.end(String(dashboard.port));
        }
      })().catch(() => client.destroy());
    });
  });
  try {
    await listenControl(control, controlPath());
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
  if (currentVersion) {
    // Exit cleanly when a newer plugin version is installed rather than auto-spawning it,
    // avoiding premature SQLite schema upgrades or running a partially copied cache directory.
    stopWatcher = watchForNewerVersion(pluginRoot, currentVersion, stopQuietly);
  }
  process.once('SIGTERM', stopQuietly);
  process.once('SIGINT', stopQuietly);
  process.send!({ port: dashboard.port });
  process.disconnect();
}

function launch(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = fork(import.meta.filename, ['serve', String(port)], {
      detached: true, stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Dashboard exited before startup.')));
    child.once('message', (result: { port: number; error?: string }) => {
      child.unref();
      if (result.error) reject(new Error(result.error));
      else resolve(result.port);
    });
  });
}

function request(command: ControlCommand): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const client = connect(controlPath());
    let response = '';
    let settled = false;
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    client.setTimeout(3000, () => client.destroy(new Error('Dashboard did not respond.')));
    client.on('connect', () => client.end(command));
    client.on('data', data => { response += data; });
    client.on('close', hadError => {
      if (!hadError) finish(response === '' ? undefined : response);
    });
    client.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
        || ((error.code === 'ECONNRESET' || error.code === 'EPIPE') && response === '')) {
        finish(undefined);
      } else if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

async function run(stop: boolean) {
  if (!isAbsolute(dir)) throw new Error('PAPERCUTS_DATA_DIR must be an absolute path');
  const port = stop ? 0 : parsePort(process.env.PAPERCUTS_PORT);
  const idle = 'No managed Papercuts dashboard is running for this data directory.';
  if (stop && !existsSync(dir)) return console.log(idle);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cwd = process.cwd();
  process.chdir(dir);
  // Serialize concurrent invocations (including port 0 and stale socket recovery)
  // without holding any lock on the reports database.
  const socket = controlPath();
  const lock = new DatabaseSync('dashboard.sqlite');
  let actual: number;
  let reused = false;
  let replacedFrom: string | undefined;
  try {
    lock.exec('PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE');
    const entry = windows ? undefined : lstatSync(socket, { throwIfNoEntry: false });
    if (entry && !entry.isSocket()) throw new Error('dashboard.sock is not a socket.');
    const reply = windows || entry ? await request(stop ? 'stop' : 'info') : undefined;
    if (reply === undefined) {
      if (entry) unlinkIfPresent(socket);
      if (stop) return console.log(idle);
      actual = await launch(port);
    } else if (stop) {
      if (reply !== 'stopped') throw new Error('Unexpected dashboard response.');
      return console.log('Papercuts dashboard stopped.');
    } else {
      const info = parseInfoReply(reply);
      if (info.kind === 'stopping') {
        if (!windows) unlinkIfPresent(socket);
        actual = await launch(port);
      } else if (shouldReplace(info.version, currentVersion)) {
        const stopReply = await request('stop');
        if (stopReply !== undefined && stopReply !== 'stopped') {
          throw new Error('Could not stop the older Papercuts dashboard.');
        }
        if (!windows) unlinkIfPresent(socket);
        actual = await launch(port);
        replacedFrom = info.version ?? 'older version';
      } else {
        actual = info.port;
        reused = true;
        if (port && port !== actual) throw new Error(`Dashboard already running on port ${actual}. Run /papercuts:dashboard-stop before changing ports.`);
      }
    }
  } finally {
    lock.close();
    process.chdir(cwd);
  }
  const url = `http://127.0.0.1:${actual}/`;
  if (replacedFrom) {
    console.log(`Papercuts dashboard updated${currentVersion ? ` to ${currentVersion}` : ''} (replaced ${replacedFrom}): ${url}`);
  } else {
    console.log(`Papercuts dashboard ${reused ? 'already running' : 'started'}: ${url}`);
  }
  console.log('Stop with /papercuts:dashboard-stop');
  const opener = windows ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  execFile(opener, windows ? ['url.dll,FileProtocolHandler', url] : [url], { timeout: 5000 }, error => {
    if (error) console.log('Could not open the browser automatically. Open the URL above manually.');
  });
}

const [action, port] = process.argv.slice(2);
if (action === 'serve' && process.send) {
  try {
    await serve(Number(port));
  } catch (error) {
    const err = error as Error;
    const message = err.name === 'PortInUseError'
      ? err.message
      : 'Could not start the dashboard. Check PAPERCUTS_DATA_DIR and PAPERCUTS_PORT.';
    process.send({ error: message }, () => process.exit(1));
  }
} else {
  try {
    if (process.argv.length > 3 || (action !== undefined && action !== 'stop')) throw new Error('Usage: dashboard-command.ts [stop]');
    await run(action === 'stop');
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
