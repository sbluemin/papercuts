import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { compareVersions, findNewerInstalledVersion, parseSemver, readPluginVersion, watchForNewerVersion } from '../src/version.ts';

function writePlugin(dir: string, opts: { name?: string; version: string; withDashboard?: boolean; manifest?: 'plugin' | 'package' | 'both' }) {
  mkdirSync(dir, { recursive: true });
  const pkg = JSON.stringify({ name: opts.name ?? 'papercuts', version: opts.version });
  const manifest = opts.manifest ?? 'both';
  if (manifest === 'package' || manifest === 'both') {
    writeFileSync(join(dir, 'package.json'), pkg);
  }
  if (manifest === 'plugin' || manifest === 'both') {
    mkdirSync(join(dir, '.claude-plugin'), { recursive: true });
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), pkg);
  }
  if (opts.withDashboard !== false) {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'dashboard-command.ts'), '// stub\n');
    writeFileSync(join(dir, 'src', 'dashboard.ts'), '// stub\n');
  }
}

describe('version helpers', () => {
  it('compares semver versions numerically including prereleases', () => {
    assert.equal(compareVersions('0.2.1', '0.4.0'), -1);
    assert.equal(compareVersions('0.4.0', '0.10.0'), -1);
    assert.equal(compareVersions('0.5.0', '0.5.0'), 0);
    assert.equal(compareVersions('0.5.0+build.1', '0.5.0+build.2'), 0);
    assert.equal(compareVersions('0.5.0-rc.1', '0.5.0'), -1);
    assert.equal(compareVersions('0.5.0-alpha.2', '0.5.0-alpha.10'), -1);
    assert.equal(compareVersions('0.5.0-1', '0.5.0-alpha'), -1);
    assert.equal(compareVersions('1.0.0', '0.99.99'), 1);
    assert.equal(parseSemver('v0.5.0'), null);
    assert.equal(parseSemver('0.5'), null);
    assert.equal(compareVersions('invalid', '0.5.0'), null);
  });

  it('reads plugin version from .claude-plugin/plugin.json or package.json and rejects other projects', t => {
    const root = mkdtempSync(join(tmpdir(), 'papercuts-ver-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const fromPlugin = join(root, 'a');
    writePlugin(fromPlugin, { version: '0.5.0', manifest: 'plugin' });
    assert.equal(readPluginVersion(fromPlugin), '0.5.0');

    const fromPkg = join(root, 'b');
    writePlugin(fromPkg, { version: '0.4.0', manifest: 'package' });
    assert.equal(readPluginVersion(fromPkg), '0.4.0');

    const unrelated = join(root, 'c');
    writePlugin(unrelated, { name: 'other-plugin', version: '9.9.9' });
    assert.equal(readPluginVersion(unrelated), null);

    const broken = join(root, 'd');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'package.json'), '{not json');
    assert.equal(readPluginVersion(broken), null);
  });

  it('finds newer versions in side-by-side plugin cache while ignoring unrelated, older, incomplete, or symlinked dirs', t => {
    const root = mkdtempSync(join(tmpdir(), 'papercuts-cache-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cache = join(root, 'plugins', 'cache', 'papercuts', 'papercuts');

    const current = join(cache, '0.4.0');
    writePlugin(current, { version: '0.4.0' });
    writePlugin(join(cache, '0.2.1'), { version: '0.2.1' });
    writePlugin(join(cache, '9.9.9'), { name: 'unrelated-project', version: '9.9.9' });
    writePlugin(join(cache, '0.5.0'), { version: '0.5.0', withDashboard: false }); // incomplete copy
    writePlugin(join(cache, '0.8.0'), { version: '0.7.0' }); // mismatched folder vs manifest

    const external = join(root, 'external-9.0.0');
    writePlugin(external, { version: '9.0.0' });
    if (process.platform !== 'win32') {
      symlinkSync(external, join(cache, '9.0.0'));
    }

    assert.equal(findNewerInstalledVersion(current, '0.4.0'), null);

    writePlugin(join(cache, '0.5.0'), { version: '0.5.0', withDashboard: true });
    assert.equal(findNewerInstalledVersion(current, '0.4.0'), '0.5.0');

    writePlugin(join(cache, '0.10.0'), { version: '0.10.0', withDashboard: true });
    assert.equal(findNewerInstalledVersion(current, '0.4.0'), '0.10.0');
  });

  it('never scans sibling directories for non-versioned checkouts, but still detects in-place version bumps', t => {
    const root = mkdtempSync(join(tmpdir(), 'papercuts-dev-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const checkout = join(root, 'papercuts');
    writePlugin(checkout, { version: '0.4.0' });
    writePlugin(join(root, '9.9.9'), { version: '9.9.9' });
    assert.equal(findNewerInstalledVersion(checkout, '0.4.0'), null);

    writePlugin(checkout, { version: '0.5.0' });
    assert.equal(findNewerInstalledVersion(checkout, '0.4.0'), '0.5.0');
  });

  it('watchForNewerVersion notifies once on side-by-side or in-place update and stops after dispose', async t => {
    const root = mkdtempSync(join(tmpdir(), 'papercuts-watch-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    // Invalid currentVersion is a safe no-op.
    let called = 0;
    const noopDispose = watchForNewerVersion(root, 'not-semver', () => { called++; }, 20);
    await new Promise(resolve => setTimeout(resolve, 60));
    noopDispose();
    assert.equal(called, 0);

    // Side-by-side cache update fires once with the newer version.
    const cache = join(root, 'plugins', 'cache', 'papercuts', 'papercuts');
    const vOld = join(cache, '0.4.0');
    writePlugin(vOld, { version: '0.4.0' });
    const detected: string[] = [];
    const dispose1 = watchForNewerVersion(vOld, '0.4.0', v => detected.push(v), 40);
    t.after(dispose1);
    writePlugin(join(cache, '0.5.0'), { version: '0.5.0' });
    const deadline = Date.now() + 3000;
    while (detected.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.deepEqual(detected, ['0.5.0']);

    // Disposed watcher does not fire on subsequent updates.
    const dev = join(root, 'dev');
    writePlugin(dev, { version: '0.5.0' });
    let afterDispose = 0;
    const dispose2 = watchForNewerVersion(dev, '0.5.0', () => { afterDispose++; }, 30);
    dispose2();
    writePlugin(dev, { version: '0.6.0' });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(afterDispose, 0);
  });
});
