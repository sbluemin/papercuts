import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const root = join(import.meta.dirname, '..');
function command(stop: boolean) {
  const skill = stop ? 'dashboard-stop' : 'dashboard';
  const md = readFileSync(join(root, 'skills', skill, 'SKILL.md'), 'utf8');
  const cmd = 'node "${CLAUDE_PLUGIN_ROOT}/src/dashboard-command.ts"' + (stop ? ' stop' : '');
  if (stop) assert.match(md, /^disable-model-invocation: true$/m);
  else assert.doesNotMatch(md, /^disable-model-invocation:/m);
  assert.deepEqual(md.split('\n').filter(line => line.startsWith('allowed-tools:')), [`allowed-tools: Bash(${cmd})`]);
  assert.deepEqual([...md.matchAll(/!`([^`]+)`/g)].map(m => m[1]), [cmd]);
  assert.ok(!md.includes('$ARGUMENTS'));
  return cmd;
}

function installCopy(target: string, version: string, name = 'papercuts') {
  mkdirSync(target, { recursive: true });
  cpSync(join(root, 'src'), join(target, 'src'), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  pkg.name = name;
  pkg.version = version;
  writeFileSync(join(target, 'package.json'), JSON.stringify(pkg, null, 2));
  mkdirSync(join(target, '.claude-plugin'), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  manifest.name = name;
  manifest.version = version;
  writeFileSync(join(target, '.claude-plugin', 'plugin.json'), JSON.stringify(manifest, null, 2));
}

function queryControl(dir: string, cmd: 'info' | 'port' | 'stop'): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const client = connect(join(dir, 'dashboard.sock'));
    let out = '';
    client.on('connect', () => client.end(cmd));
    client.on('data', chunk => { out += chunk; });
    client.on('end', () => resolve(out === '' ? undefined : out));
    client.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
        || ((error.code === 'ECONNRESET' || error.code === 'EPIPE') && out === '')) {
        resolve(undefined);
      } else {
        reject(error);
      }
    });
  });
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for condition');
}

// Keep temp base short so direct Unix socket paths stay well under macOS's 104-byte sockaddr_un limit.
const shortTmp = process.platform !== 'win32' && tmpdir().length > 50 ? '/tmp' : tmpdir();

// Execute the exact embedded shell command from outside a copy of the plugin.
// Only the stub opener and Node are on PATH, even when the opener fails.
function fixture(t: TestContext) {
  const home = mkdtempSync(join(shortTmp, 'pc-cmd-'));
  const plugin = join(home, 'installed plugin');
  cpSync(join(root, 'src'), join(plugin, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(plugin, 'package.json'));
  symlinkSync(process.execPath, join(home, 'node'));
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(join(home, name), '#!/bin/sh\necho "$1" >> "$HOME/opened"\nexit "$FAIL"\n', { mode: 0o700 });
  }
  const dirs = new Set<string>();
  async function run(data: string, stop = false, port = '0', fail = false, pluginDir = plugin) {
    const dir = join(home, data);
    dirs.add(dir);
    const env = { HOME: home, PATH: home, CLAUDE_PLUGIN_ROOT: pluginDir, PAPERCUTS_DATA_DIR: dir,
      PAPERCUTS_PORT: port, FAIL: fail ? '1' : '0' };
    return (await exec('/bin/sh', ['-c', command(stop)], { env, cwd: home, timeout: 15000 })).stdout;
  }
  t.after(async () => {
    for (const dir of dirs) {
      await exec(process.execPath, [join(plugin, 'src/dashboard-command.ts'), 'stop'], {
        env: { HOME: home, PAPERCUTS_DATA_DIR: dir }, timeout: 5000,
      }).catch(() => {});
    }
    rmSync(home, { recursive: true, force: true });
  });
  return { home, run, opened: () => readFileSync(join(home, 'opened'), 'utf8').trim().split('\n') };
}

const urlOf = (output: string) => {
  assert.match(output, /\/papercuts:dashboard-stop/);
  const url = output.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
  assert.ok(url);
  return url;
};

it('concurrent launches reuse the same dashboard, isolated by data directory', { skip: process.platform === 'win32' }, async t => {
  const { home, run, opened } = fixture(t);
  const results = await Promise.all([run('data one'), run('data one')]);
  const url = urlOf(results[0]);
  assert.equal(urlOf(results[1]), url);
  assert.equal(results.filter(s => s.includes('already running')).length, 1);
  assert.deepEqual(opened(), [url, url]);
  assert.match(await (await fetch(url)).text(), /data one\/reports.sqlite/);
  const other = await run('other', false, '0', true);
  assert.match(other, /manually/);
  const otherUrl = urlOf(other);
  assert.notEqual(otherUrl, url);
  await assert.rejects(run('data one', false, new URL(otherUrl).port), /already running/);
  await assert.rejects(exec(process.execPath, [join(root, 'src/dashboard-command.ts'), 'stop', 'extra'], {
    env: { PAPERCUTS_DATA_DIR: join(home, 'data one') },
  }), /Usage:/);
  assert.equal((await fetch(url)).status, 200);
  assert.match(await run('data one', true, 'invalid'), /stopped/);
  await assert.rejects(fetch(url));
  assert.match(await run('data one', true), /No managed/);
  assert.equal((await fetch(otherUrl)).status, 200);
});

it('never opens or stops an unrelated service on a conflicting port', { skip: process.platform === 'win32' }, async t => {
  const { home, run } = fixture(t);
  const server = createServer((_, res) => res.end('unrelated'));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); });
  const port = String((server.address() as AddressInfo).port);
  await assert.rejects(run('data', false, port), /already in use/);
  assert.equal(existsSync(join(home, 'opened')), false);
  assert.match(await run('data', true, port), /No managed/);
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'unrelated');
});

it('recovers a stale control socket after an unclean exit', { skip: process.platform === 'win32' }, async t => {
  const { home, run } = fixture(t);
  const cwd = join(home, 'data');
  mkdirSync(cwd);
  await exec(process.execPath, ['-e', "require('node:net').createServer().listen('dashboard.sock', () => process.exit())"], { cwd });
  assert.ok(existsSync(join(cwd, 'dashboard.sock')));
  const url = urlOf(await run('data'));
  assert.equal((await fetch(url)).status, 200);
  assert.match(await run('data', true), /stopped/);
});

it('replaces an older dashboard on launch, while reusing same or newer versions', { skip: process.platform === 'win32' }, async t => {
  const { home, run } = fixture(t);
  const vOld = join(home, 'standalone-old');
  const vNew = join(home, 'standalone-new');
  installCopy(vOld, '0.4.0');
  installCopy(vNew, '0.5.0');

  const dataDir = join(home, 'upgrade-data');
  const started = await run('upgrade-data', false, '0', false, vOld);
  const oldUrl = urlOf(started);
  const port = new URL(oldUrl).port;
  assert.deepEqual(JSON.parse((await queryControl(dataDir, 'info'))!), { port: Number(port), version: '0.4.0' });

  // Launching a newer version on the same port stops 0.4.0 and starts 0.5.0.
  const upgraded = await run('upgrade-data', false, port, false, vNew);
  assert.equal(urlOf(upgraded), oldUrl);
  assert.match(upgraded, /updated to 0\.5\.0 \(replaced 0\.4\.0\)/);
  assert.deepEqual(JSON.parse((await queryControl(dataDir, 'info'))!), { port: Number(port), version: '0.5.0' });
  assert.equal((await fetch(oldUrl)).status, 200);

  // Re-launching the same version reuses the running server without restarting.
  const same = await run('upgrade-data', false, port, false, vNew);
  assert.match(same, /already running/);
  assert.deepEqual(JSON.parse((await queryControl(dataDir, 'info'))!), { port: Number(port), version: '0.5.0' });

  // Launching an older version while a newer one is running never downgrades or stops it.
  const older = await run('upgrade-data', false, port, false, vOld);
  assert.match(older, /already running/);
  assert.deepEqual(JSON.parse((await queryControl(dataDir, 'info'))!), { port: Number(port), version: '0.5.0' });
  assert.equal(await queryControl(dataDir, 'port'), port);
});

it('replaces a legacy pre-0.5.0 dashboard over the control socket without touching PIDs', { skip: process.platform === 'win32' }, async t => {
  const { home, run } = fixture(t);
  const vNew = join(home, 'plugin-new');
  installCopy(vNew, '0.5.0');
  const dataDir = join(home, 'legacy-data');
  mkdirSync(dataDir, { recursive: true });

  // Simulate a 0.2.1–0.4.0 server: plain port response to non-stop commands, 'stopped' to 'stop'.
  let legacyStopped = false;
  const legacyHttp = createServer((_, res) => res.end('legacy dashboard'));
  await new Promise<void>(resolve => legacyHttp.listen(0, '127.0.0.1', resolve));
  const port = (legacyHttp.address() as AddressInfo).port;
  const legacyControl = createNetServer({ allowHalfOpen: true }, client => {
    let cmd = '';
    client.on('data', chunk => { cmd += chunk; });
    client.once('end', async () => {
      if (cmd === 'stop') {
        legacyStopped = true;
        legacyControl.close();
        await new Promise<void>(resolve => legacyHttp.close(() => resolve()));
        client.end('stopped');
      } else {
        client.end(String(port));
      }
    });
  });
  await new Promise<void>(resolve => legacyControl.listen(join(dataDir, 'dashboard.sock'), resolve));
  t.after(() => {
    legacyControl.close();
    legacyHttp.close();
  });

  const output = await run('legacy-data', false, String(port), false, vNew);
  assert.equal(legacyStopped, true);
  assert.equal(urlOf(output), `http://127.0.0.1:${port}/`);
  assert.match(output, /updated to 0\.5\.0 \(replaced older version\)/);
  assert.deepEqual(JSON.parse((await queryControl(dataDir, 'info'))!), { port, version: '0.5.0' });
  assert.match(await (await fetch(`http://127.0.0.1:${port}/`)).text(), /Papercuts/);
});

it('auto-exits when a newer plugin version is installed side-by-side, ignoring unrelated or incomplete folders', { skip: process.platform === 'win32' }, async t => {
  const { home, run } = fixture(t);
  const cache = join(home, 'plugins', 'cache', 'papercuts', 'papercuts');
  const vOld = join(cache, '0.4.0');
  installCopy(vOld, '0.4.0');

  // Keep an unrelated server running alongside to confirm it is never affected.
  const unrelated = createServer((_, res) => res.end('other app'));
  await new Promise<void>(resolve => unrelated.listen(0, '127.0.0.1', resolve));
  t.after(() => { unrelated.close(); });
  const unrelatedPort = (unrelated.address() as AddressInfo).port;

  const dataDir = join(home, 'watch-data');
  const url = urlOf(await run('watch-data', false, '0', false, vOld));
  const port = new URL(url).port;
  assert.equal((await fetch(url)).status, 200);

  // Older version, unrelated project with higher semver, and incomplete newer dir must NOT stop 0.4.0.
  installCopy(join(cache, '0.2.1'), '0.2.1');
  installCopy(join(cache, '9.9.9'), '9.9.9', 'other-plugin');
  mkdirSync(join(cache, '0.5.0'), { recursive: true });
  writeFileSync(join(cache, '0.5.0', 'package.json'), JSON.stringify({ name: 'papercuts', version: '0.5.0' }));
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal((await fetch(url)).status, 200);
  assert.deepEqual(JSON.parse((await queryControl(dataDir, 'info'))!), { port: Number(port), version: '0.4.0' });

  // Completing installation of 0.5.0 side-by-side triggers clean self-exit of 0.4.0.
  installCopy(join(cache, '0.5.0'), '0.5.0');
  await waitFor(async () => (await queryControl(dataDir, 'info')) === undefined);
  await assert.rejects(fetch(url));
  assert.equal(existsSync(join(dataDir, 'dashboard.sock')), false);

  // Unrelated server stayed completely intact, and 0.5.0 can bind the freed port cleanly.
  assert.equal(await (await fetch(`http://127.0.0.1:${unrelatedPort}/`)).text(), 'other app');
  const relaunched = await run('watch-data', false, port, false, join(cache, '0.5.0'));
  assert.equal(urlOf(relaunched), url);
  assert.match(relaunched, /started:/);
  assert.deepEqual(JSON.parse((await queryControl(dataDir, 'info'))!), { port: Number(port), version: '0.5.0' });
});

it('launches cleanly when the running dashboard is already mid-shutdown ("stopping")', { skip: process.platform === 'win32' }, async t => {
  const { home, run } = fixture(t);
  const vNew = join(home, 'plugin-next');
  installCopy(vNew, '0.5.0');
  const dataDir = join(home, 'stop-race');
  mkdirSync(dataDir, { recursive: true });

  const sockPath = join(dataDir, 'dashboard.sock');
  const stoppingControl = createNetServer({ allowHalfOpen: true }, client => {
    client.resume();
    client.once('end', () => {
      stoppingControl.close();
      client.end('stopping');
    });
  });
  await new Promise<void>(resolve => stoppingControl.listen(sockPath, resolve));
  t.after(() => stoppingControl.close());

  const output = await run('stop-race', false, '0', false, vNew);
  const url = urlOf(output);
  assert.match(output, /started:/);
  assert.equal((await fetch(url)).status, 200);
  assert.deepEqual(JSON.parse((await queryControl(dataDir, 'info'))!), { port: Number(new URL(url).port), version: '0.5.0' });
});
