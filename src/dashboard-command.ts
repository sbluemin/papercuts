// The private control socket belongs to a data directory, independent of the
// plugin version and the HTTP port. Never send signals to a saved PID.
import { execFile, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parsePort, startDashboard } from './dashboard.ts';
import { openStore } from './store.ts';

const dir = process.env.PAPERCUTS_DATA_DIR ?? join(homedir(), '.papercuts');
const windows = process.platform === 'win32';
// Unix socket names are relative to dir so even long macOS paths fit sockaddr_un.
function controlPath() {
  return windows
    ? '\\\\.\\pipe\\papercuts-' + createHash('sha256').update(realpathSync.native(dir)).digest('hex')
    : 'dashboard.sock';
}

async function serve(port: number) {
  process.umask(0o077);
  const store = openStore(dir);
  const dashboard = await startDashboard({ store, port, dataLabel: join(dir, 'reports.sqlite') });
  let stopping: Promise<void> | undefined;
  function stop() {
    return stopping ??= (async () => {
      control.close();
      await dashboard.close();
      store.close();
    })();
  }
  const control = createServer({ allowHalfOpen: true }, client => {
    client.on('error', () => client.destroy());
    client.setTimeout(2000, () => client.destroy());
    let command = '';
    client.on('data', chunk => {
      command += chunk;
      if (command.length > 4) client.destroy();
    });
    client.once('end', async () => {
      if (command === 'stop') {
        await stop();
        client.end('stopped');
      } else {
        client.end(String(dashboard.port));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    control.once('error', reject);
    control.listen(controlPath(), resolve);
  });
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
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

function request(stop: boolean): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const client = connect(controlPath());
    let response = '';
    client.setTimeout(3000, () => client.destroy(new Error('Dashboard did not respond.')));
    client.on('connect', () => client.end(stop ? 'stop' : 'port'));
    client.on('data', data => { response += data; });
    client.on('end', () => resolve(response));
    client.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') resolve(undefined);
      else reject(error);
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
  try {
    lock.exec('PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE');
    const entry = windows ? undefined : lstatSync(socket, { throwIfNoEntry: false });
    if (entry && !entry.isSocket()) throw new Error('dashboard.sock is not a socket.');
    const reply = windows || entry ? await request(stop) : undefined;
    if (reply === undefined) {
      if (entry && existsSync(socket)) unlinkSync(socket);
      if (stop) return console.log(idle);
      actual = await launch(port);
    } else if (stop && reply === 'stopped') {
      return console.log('Papercuts dashboard stopped.');
    } else {
      if (stop || !/^[1-9]\d{0,4}$/.test(reply) || Number(reply) > 65535) throw new Error('Unexpected dashboard response.');
      actual = Number(reply);
      reused = true;
      if (port && port !== actual) throw new Error(`Dashboard already running on port ${actual}. Run /papercuts:dashboard-stop before changing ports.`);
    }
  } finally {
    lock.close();
    process.chdir(cwd);
  }
  const url = `http://127.0.0.1:${actual}/`;
  console.log(`Papercuts dashboard ${reused ? 'already running' : 'started'}: ${url}`);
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
    const message = (error as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? `Port ${port} is already in use. Set PAPERCUTS_PORT to another port or 0.`
      : 'Could not start the dashboard. Check PAPERCUTS_DATA_DIR and PAPERCUTS_PORT.';
    process.send({ error: message }, () => process.exit(1));
  }
} else {
  try {
    if (process.argv.length > 4 || (action !== undefined && action !== 'stop')) throw new Error('Usage: dashboard-command.ts [stop]');
    await run(action === 'stop');
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
