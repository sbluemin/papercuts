import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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

// Execute the exact embedded shell command from outside a copy of the plugin.
// Only the stub opener and Node are on PATH, even when the opener fails.
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'papercuts-command-'));
  const plugin = join(home, 'installed plugin');
  cpSync(join(root, 'src'), join(plugin, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(plugin, 'package.json'));
  symlinkSync(process.execPath, join(home, 'node'));
  for (const name of ['open', 'xdg-open']) {
    writeFileSync(join(home, name), '#!/bin/sh\necho "$1" >> "$HOME/opened"\nexit "$FAIL"\n', { mode: 0o700 });
  }
  const dirs = new Set<string>();
  async function run(data: string, stop = false, port = '0', fail = false) {
    const dir = join(home, data);
    dirs.add(dir);
    const env = { HOME: home, PATH: home, CLAUDE_PLUGIN_ROOT: plugin, PAPERCUTS_DATA_DIR: dir,
      PAPERCUTS_PORT: port, FAIL: fail ? '1' : '0' };
    return (await exec('/bin/sh', ['-c', command(stop)], { env, cwd: home, timeout: 15000 })).stdout;
  }
  t.after(async () => {
    for (const dir of dirs) {
      await exec(process.execPath, [join(plugin, 'src/dashboard-command.ts'), 'stop'], {
        env: { HOME: home, PAPERCUTS_DATA_DIR: dir }, timeout: 5000,
      });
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
