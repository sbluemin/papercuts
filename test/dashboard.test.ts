import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it, mock } from 'node:test';
import { startDashboard, PAGE_SIZE, type Dashboard } from '../src/dashboard.ts';
import { openStore, type Store } from '../src/store.ts';

// Everything here uses synthetic reports in a throwaway directory. If anything fell back to the
// default store location it would land in this scratch directory, never in ~/.papercuts.
const scratch = mkdtempSync(join(tmpdir(), 'papercuts-dashboard-test-'));
process.env.PAPERCUTS_DATA_DIR = join(scratch, 'env-default');

type Res = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
function raw(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: opts.method ?? 'GET', headers: opts.headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}

function assertOnlyDashboardScript(html: string) {
  const tag = '<script defer src="/assets/dashboard.js"></script>';
  assert.ok(html.includes(tag));
  assert.doesNotMatch(html.replace(tag, ''), /<script|<img/i);
}

const reportHref = (html: string) => /href="(\/reports\/PC-[^"]+)"/.exec(html)?.[1];
const tokenOf = (html: string) => /name="csrf" value="([0-9a-f]+)"/.exec(html)?.[1] ?? '';

describe('dashboard', () => {
  let dir: string;
  let store: Store;
  let dash: Dashboard;
  let base: string;
  let origin: string;
  const ids: Record<string, string> = {};

  before(async () => {
    dir = join(scratch, 'main');
    store = openStore(dir);
    const clock = mock.timers;
    clock.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
    try {
      ids.xss = store.create({ tool: '<img src=x onerror=alert(1)>', kind: 'failure', summary: '<script>alert("s")</script> & "quoted"', details: '</pre><script>alert(2)</script>‮evil\u0001end\nsecond line' }).id;
      clock.tick(1);
      ids.plain = store.create({ tool: 'Computer controls', kind: 'confusing', summary: 'Click result gave no hint', details: undefined }).id;
    } finally {
      clock.reset();
    }
    dash = await startDashboard({ store, port: 0, dataLabel: 'synthetic test data' });
    base = dash.url.replace(/\/$/, '');
    origin = base;
  });

  after(async () => {
    await dash.close();
    store.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    raw(base + path, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(fields).toString(),
    });
  const csrf = async () => tokenOf((await raw(`${base}/reports/${ids.plain}`)).body);

  it('binds loopback only and announces a real URL for port 0', () => {
    const address = dash.server.address() as { address: string; port: number };
    assert.equal(address.address, '127.0.0.1');
    assert.ok(address.port > 0);
    assert.equal(dash.url, `http://127.0.0.1:${address.port}/`);
  });

  it('lists reports newest first with escaped fields and no external assets', async () => {
    const res = await raw(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(String(res.headers['content-type']), /^text\/html; charset=utf-8/);
    assert.ok(res.body.indexOf('Click result gave no hint') < res.body.indexOf('&lt;script&gt;alert(&quot;s&quot;)'));
    assertOnlyDashboardScript(res.body);
    assert.ok(!res.body.includes('<img'));
    assert.ok(res.body.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(res.body.includes('synthetic test data'));
    assert.ok(!/(?:src|href|action)="(?:https?:)?\/\//.test(res.body));
    assert.equal(res.body.match(/https?:\/\//g), null);
  });

  it('sends hardening headers and no CORS headers', async () => {
    const res = await raw(`${base}/`, { headers: { origin: 'https://evil.example' } });
    assert.match(String(res.headers['content-security-policy']), /default-src 'none'/);
    assert.match(String(res.headers['content-security-policy']), /frame-ancestors 'none'/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['referrer-policy'], 'same-origin');
    assert.match(res.body, /<meta name="referrer" content="same-origin">/);
    assert.ok(!Object.keys(res.headers).some(h => h.startsWith('access-control-')));
  });

  it('serves the stylesheet, favicons, and answers HEAD without a body', async () => {
    const script = await raw(`${base}/assets/dashboard.js`);
    assert.equal(script.status, 200);
    assert.match(String(script.headers['content-type']), /^text\/javascript/);
    assert.match(String(script.headers['content-security-policy']), /script-src 'self'; connect-src 'self';/);
    assert.equal((await raw(`${base}/assets/dashboard.js`, { method: 'POST' })).status, 405);
    assert.equal((await raw(`${base}/assets/dashboard.js`, { headers: { host: 'evil.example' } })).status, 403);

    const css = await raw(`${base}/assets/dashboard.css`);
    assert.equal(css.status, 200);
    assert.match(String(css.headers['content-type']), /^text\/css/);
    assert.ok(!/@import|url\(\s*['"]?https?:/.test(css.body));

    const svg = await raw(`${base}/favicon.svg`);
    assert.equal(svg.status, 200);
    assert.match(String(svg.headers['content-type']), /^image\/svg\+xml/);
    assert.equal(svg.headers['cache-control'], 'no-cache');
    assert.match(svg.body, /^<svg\b[^>]*viewBox="0 0 32 32"/);
    assert.equal((await raw(`${base}/favicon.svg`, { method: 'HEAD' })).body, '');
    assert.equal((await raw(`${base}/favicon.svg`, { method: 'POST', headers: { origin } })).status, 405);
    assert.equal((await raw(`${base}/favicon.svg`, { headers: { host: 'evil.example' } })).status, 403);

    const ico = await fetch(`${base}/favicon.ico`);
    assert.equal(ico.status, 200);
    assert.equal(ico.headers.get('content-type'), 'image/x-icon');
    const icoBytes = new Uint8Array(await ico.arrayBuffer());
    assert.deepEqual([...icoBytes.slice(0, 4)], [0, 0, 1, 0]);
    assert.equal((await raw(`${base}/favicon.ico`, { method: 'HEAD' })).body, '');
    assert.equal((await raw(`${base}/favicon.ico`, { method: 'POST', headers: { origin } })).status, 405);
    assert.equal((await raw(`${base}/favicon.ico`, { headers: { host: 'evil.example' } })).status, 403);

    const html = (await raw(`${base}/`)).body;
    assert.match(html, /<link rel="icon" href="\/favicon\.ico" sizes="32x32">/);
    assert.match(html, /<link rel="icon" href="\/favicon\.svg" type="image\/svg\+xml">/);
    assert.ok(!html.includes('href="data:,"'));

    const head = await raw(`${base}/`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
  });

  it('skips unchanged renders and detects both local and external commits', async () => {
    const data = join(scratch, 'revision');
    const local = openStore(data);
    const external = openStore(data);
    const server = await startDashboard({ store: local, port: 0 });
    try {
      const first = await raw(server.url);
      const poll = (res: Res) => {
        const revision = res.headers['papercuts-revision'];
        assert.equal(typeof revision, 'string');
        return raw(server.url, { headers: { 'Papercuts-Revision': String(revision) } });
      };
      assert.equal((await poll(first)).status, 204);
      const { id } = external.create({ tool: 'Search', kind: 'failure', summary: 'New item' });
      const added = await poll(first);
      assert.match(added.body, /New item/);
      assert.equal((await poll(added)).status, 204);
      local.setStatus(id, 'reviewing');
      const changed = await poll(added);
      assert.match(changed.body, /data-status="reviewing"/);
      assert.equal((await poll(changed)).status, 204);
      assert.doesNotMatch((await raw(server.url + 'reports/' + id + '?saved=new')).body, /Status changed/);
    } finally {
      await server.close();
      external.close();
      local.close();
    }
  });

  it('shows details escaped, neutralizing control and bidi characters', async () => {
    const list = await raw(`${base}/`);
    const href = list.body.match(/href="(\/reports\/PC-[^"]+)"[^>]*>&lt;script/)?.[1];
    assert.ok(href);
    const res = await raw(base + href);
    assert.equal(res.status, 200);
    assertOnlyDashboardScript(res.body);
    assert.ok(res.body.includes('&lt;/pre&gt;&lt;script&gt;alert(2)&lt;/script&gt;'));
    assert.ok(!/[‪-‮\u0001]/.test(res.body));
    assert.ok(res.body.includes('second line'));
    assert.match(res.body, /data-status="new"/);
  });

  it('explains a report that has no details', async () => {
    const res = await raw(`${base}/reports/${ids.plain}`);
    assert.match(res.body, /No details were included/);
    assert.match(res.body, /Start reviewing/);
    assert.match(res.body, /Mark resolved/);
  });

  it('rejects bad queries and unknown reports with friendly errors', async () => {
    for (const q of ['?kind=bogus', '?kind=constructor', '?status=bogus', '?page=0', '?page=-1', '?page=abc', '?page=99999', '?page=1001']) {
      assert.equal((await raw(`${base}/${q}`)).status, 400, q);
    }
    for (const path of ['/reports/PC-00000000-0000-0000-0000-000000000000', '/reports/not-an-id', '/reports/..%2f..%2fetc', '/reports/', '/nope', '/assets/../src/store.ts']) {
      const res = await raw(base + path);
      assert.equal(res.status, 404, path);
      assert.ok(!/node:|\.ts:\d+/.test(res.body), 'no stack traces');
    }
  });

  it('rejects untrusted Host headers (DNS rebinding)', async () => {
    for (const host of ['evil.example', `evil.example:${dash.port}`, '127.0.0.1', `127.0.0.1.evil.example:${dash.port}`, `localhost.evil.example:${dash.port}`]) {
      const res = await raw(`${base}/`, { headers: { host } });
      assert.equal(res.status, 403, `host=${host}`);
      assert.ok(!res.body.includes('Click result'));
      assert.ok(!res.body.includes('synthetic test data'));
    }
    assert.equal((await raw(`${base}/`, { headers: { host: `localhost:${dash.port}` } })).status, 200);
  });

  it('rejects a request with no Host header at all', async () => {
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(dash.port, '127.0.0.1', () => socket.write('GET / HTTP/1.0\r\n\r\n'));
      let out = '';
      socket.on('data', c => { out += c; });
      socket.on('end', () => resolve(out));
      socket.on('error', reject);
    });
    assert.match(reply, /^HTTP\/1\.1 403/);
  });

  it('only allows the expected methods and offers no CORS preflight', async () => {
    for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS', 'POST']) {
      const res = await raw(`${base}/`, { method, headers: { origin } });
      assert.equal(res.status, 405, method);
      assert.ok(!('access-control-allow-origin' in res.headers));
    }
    assert.equal((await raw(`${base}/reports/${ids.plain}/status`)).status, 405);
    assert.equal((await post(`/reports/${ids.plain}`, {})).status, 405);
  });

  it('blocks status changes that lack same-origin proof, and leaves data untouched', async () => {
    const token = await csrf();
    assert.match(token, /^[0-9a-f]{64}$/);
    const path = `/reports/${ids.plain}/status`;
    const attempts: Array<[string, Res]> = [
      ['no token', await post(path, { status: 'resolved' })],
      ['wrong token', await post(path, { status: 'resolved', csrf: 'f'.repeat(64) })],
      ['short token', await post(path, { status: 'resolved', csrf: 'f' })],
      ['cross-origin', await post(path, { status: 'resolved', csrf: token }, { origin: 'https://evil.example' })],
      ['null origin', await post(path, { status: 'resolved', csrf: token }, { origin: 'null' })],
      ['lookalike origin', await post(path, { status: 'resolved', csrf: token }, { origin: `${origin}.evil.example` })],
      ['sec-fetch cross-site', await post(path, { status: 'resolved', csrf: token }, { 'sec-fetch-site': 'cross-site' })],
      ['no origin', await raw(base + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `status=resolved&csrf=${token}` })],
      ['json body', await post(path, {}, { 'content-type': 'application/json' })],
      ['text/plain body', await raw(base + path, { method: 'POST', headers: { origin, 'content-type': 'text/plain' }, body: `status=resolved&csrf=${token}` })],
      ['bad host', await post(path, { status: 'resolved', csrf: token }, { host: 'evil.example' })],
    ];
    for (const [name, res] of attempts) assert.ok(res.status >= 400 && res.status < 500, `${name} -> ${res.status}`);
    assert.equal(store.get(ids.plain)?.status, 'new');
  });

  it('validates status values, report ids and body size', async () => {
    const token = await csrf();
    assert.equal((await post(`/reports/${ids.plain}/status`, { status: 'deleted', csrf: token })).status, 400);
    assert.equal((await post(`/reports/${ids.plain}/status`, { csrf: token })).status, 400);
    assert.equal((await post('/reports/PC-00000000-0000-0000-0000-000000000000/status', { status: 'resolved', csrf: token })).status, 404);
    assert.equal((await post('/reports/x%27%3B--/status', { status: 'resolved', csrf: token })).status, 404);
    const big = await post(`/reports/${ids.plain}/status`, { status: 'resolved', csrf: token, pad: 'x'.repeat(5000) });
    assert.equal(big.status, 413);
    assert.equal(store.get(ids.plain)?.status, 'new');
  });

  it('changes status through the form, confirms it, and keeps it across a restart', async () => {
    const token = await csrf();
    const res = await post(`/reports/${ids.plain}/status`, { status: 'reviewing', csrf: token });
    assert.equal(res.status, 303);
    assert.equal(res.headers.location, `/reports/${ids.plain}?saved=reviewing`);
    const after = await raw(base + String(res.headers.location));
    assert.match(after.body, /Status changed to Reviewing\./);
    assert.match(after.body, /data-status="reviewing"/);
    assert.equal(store.get(ids.plain)?.status, 'reviewing');

    // "Restart": a second store + dashboard on the same directory sees the saved state.
    const store2 = openStore(dir);
    const dash2 = await startDashboard({ store: store2, port: 0 });
    try {
      const page = await raw(`${dash2.url}reports/${ids.plain}`);
      assert.match(page.body, /data-status="reviewing"/);
      const list = await raw(`${dash2.url}?status=reviewing`);
      assert.match(list.body, /Click result gave no hint/);
      assert.ok(!list.body.includes('alert(&quot;s&quot;)'));
    } finally {
      await dash2.close();
      store2.close();
    }
    // A page from one run cannot drive another run: tokens are per process.
    const store3 = openStore(dir);
    const dash3 = await startDashboard({ store: store3, port: 0 });
    try {
      const stale = await raw(`${dash3.url}reports/${ids.plain}/status`, { method: 'POST', headers: { origin: dash3.url.slice(0, -1), 'content-type': 'application/x-www-form-urlencoded' }, body: `status=resolved&csrf=${token}` });
      assert.equal(stale.status, 403);
      assert.equal(store.get(ids.plain)?.status, 'reviewing');
    } finally {
      await dash3.close();
      store3.close();
    }
  });

  it('protects human notes and renders both feedback and resolution as text', async () => {
    const token = await csrf();
    const path = `/reports/${ids.xss}/note`;
    const fields = { csrf: token, note: '📎'.repeat(200) };
    assert.equal((await post(path, fields)).status, 303);
    const saved = store.get(ids.xss);
    assert.equal(saved?.human_note, fields.note);
    assert.equal((await post(path, { note: 'missing token' })).status, 403);
    assert.equal((await post(path, fields, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post(path, { csrf: token })).status, 400);
    for (const note of ['a\nb', 'a\rb', 'a\u2028b', '\0', '가'.repeat(201)]) {
      assert.equal((await post(path, { csrf: token, note })).status, 400);
    }
    assert.deepEqual(store.get(ids.xss), saved);
    const note = '"><script>bad</script>';
    const comment = 'Fixed <script>alert(3)</script><img src=x onerror=alert(4)>\u202Espoof\u0001end';
    assert.equal((await post(path, { csrf: token, note })).status, 303);
    store.resolve(ids.xss, { completion_comment: comment, cause: note, resolution: 'A & B', prevention: '<img src=x>' });
    const page = await raw(`${base}/reports/${ids.xss}`);
    assertOnlyDashboardScript(page.body);
    assert.doesNotMatch(page.body, /[\u202A-\u202E\u2066-\u2069\u0001]/);
    assert.match(page.body, /value="&quot;&gt;&lt;script&gt;bad&lt;\/script&gt;"/);
    assert.ok(page.body.includes('Fixed &lt;script&gt;alert(3)&lt;/script&gt;&lt;img src=x onerror=alert(4)&gt;\uFFFDspoof\uFFFDend'));
    assert.match(page.body, /A &amp; B/);
    assert.match(page.body, /&lt;img src=x&gt;/);
    assert.doesNotMatch((await raw(base + '/')).body, /A &amp; B|bad&lt;|AI completion comment|spoof/);
  });

  it('renders improved, no-change, and legacy resolutions distinctly and hides them from the list', async () => {
    const resDir = join(scratch, 'resolutions');
    const resStore = openStore(resDir);
    const unresolved = resStore.create({ tool: 'Search', kind: 'other', summary: 'Still open report' });
    const improved = resStore.create({ tool: 'Parser', kind: 'failure', summary: 'Empty page crashed parser' });
    resStore.resolve(improved.id, {
      completion_comment: 'Handled empty pages and added a CI regression test.',
      cause: 'Parser treated an empty page as an error.',
      resolution: 'Returned an empty result instead of throwing.',
      prevention: 'Added an empty-page regression test to CI.',
    });
    const noChange = resStore.create({ tool: 'CLI', kind: 'confusing', summary: 'Flag help looked unclear' });
    resStore.resolve(noChange.id, {
      completion_comment: 'Behavior already matches documented flag defaults; no code change needed.',
    });
    const reopenedNoChange = resStore.create({ tool: 'Router', kind: 'failure', summary: 'Reopened and closed without changes' });
    resStore.resolve(reopenedNoChange.id, {
      completion_comment: 'Fixed null route match.',
      cause: 'Missing guard on empty route',
      resolution: 'Added guard and fallback',
      prevention: 'Route fuzz test in CI',
    });
    resStore.setStatus(reopenedNoChange.id, 'new');
    resStore.resolve(reopenedNoChange.id, {
      completion_comment: 'Re-checked after reopen; earlier fix still covers the edge case.',
    });
    const legacy = resStore.create({ tool: 'Export', kind: 'inefficiency', summary: 'Legacy resolved report' });
    resStore.resolve(legacy.id, {
      completion_comment: 'Stale v0.6 comment that legacy re-resolve must clear.',
      cause: 'Earlier cause',
      resolution: 'Earlier fix',
      prevention: 'Earlier guard',
    });
    const rawDb = new DatabaseSync(join(resDir, 'reports.sqlite'));
    try {
      rawDb.prepare(
        `UPDATE reports SET status = 'resolved', cause = ?, resolution = ?, prevention = ?, updated_at = ? WHERE id = ?`,
      ).run('Legacy root cause', 'Legacy fix applied', 'Legacy safeguard added', new Date().toISOString(), legacy.id);
    } finally {
      rawDb.close();
    }
    assert.equal(resStore.get(legacy.id)?.completion_comment, null);
    assert.equal(resStore.get(legacy.id)?.completion_outcome, null);

    const resDash = await startDashboard({ store: resStore, port: 0 });
    try {
      const resolutionSection = (html: string) => /<section class="resolution"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';

      // Unresolved report with no resolution fields renders no resolution section.
      assert.equal(resolutionSection((await raw(`${resDash.url}reports/${unresolved.id}`)).body), '');

      // Improvement resolved: completion comment + postmortem <dl>, no no-change note.
      const improvedSection = resolutionSection((await raw(`${resDash.url}reports/${improved.id}`)).body);
      assert.match(improvedSection, /Last recorded resolution/);
      assert.match(improvedSection, /class="completion-comment"/);
      assert.ok(improvedSection.includes('>AI completion comment<'));
      assert.ok(improvedSection.includes('Handled empty pages and added a CI regression test.'));
      assert.ok(improvedSection.includes('<dl>'));
      assert.ok(improvedSection.includes('Parser treated an empty page as an error.'));
      assert.ok(improvedSection.includes('Returned an empty result instead of throwing.'));
      assert.ok(improvedSection.includes('Added an empty-page regression test to CI.'));
      assert.doesNotMatch(improvedSection, /No earlier fix was recorded\.|Earlier fix record preserved below\./);

      // Initial no-change resolved: "(no changes)" label + short note, no <dl> inside .resolution.
      const noChangeSection = resolutionSection((await raw(`${resDash.url}reports/${noChange.id}`)).body);
      assert.ok(noChangeSection.includes('>AI completion comment (no changes)<'));
      assert.ok(noChangeSection.includes('Behavior already matches documented flag defaults; no code change needed.'));
      assert.ok(noChangeSection.includes('No earlier fix was recorded.'));
      assert.ok(!noChangeSection.includes('<dl>'));

      // Previously improved -> reopened -> no-change resolved: distinguishes latest no-change comment from preserved fix record.
      const reopenedSection = resolutionSection((await raw(`${resDash.url}reports/${reopenedNoChange.id}`)).body);
      assert.ok(reopenedSection.includes('>AI completion comment (no changes)<'));
      assert.ok(reopenedSection.includes('Re-checked after reopen; earlier fix still covers the edge case.'));
      const preservedNote = 'Earlier fix record preserved below.';
      assert.ok(reopenedSection.includes(preservedNote));
      assert.ok(reopenedSection.indexOf(preservedNote) < reopenedSection.indexOf('<dl>'));
      assert.ok(reopenedSection.includes('Missing guard on empty route'));
      assert.ok(reopenedSection.includes('Added guard and fallback'));
      assert.ok(reopenedSection.includes('Route fuzz test in CI'));
      assert.ok(!reopenedSection.includes('No earlier fix was recorded.'));

      // Legacy 0.4.0/0.5.0 re-resolve: stale comment cleared by trigger, renders postmortem <dl> only.
      const legacySection = resolutionSection((await raw(`${resDash.url}reports/${legacy.id}`)).body);
      assert.doesNotMatch(legacySection, /AI completion comment|completion-comment|Stale v0\.6 comment|No earlier fix was recorded\.|Earlier fix record preserved below\./);
      assert.ok(legacySection.includes('<dl>'));
      assert.ok(legacySection.includes('Legacy root cause'));
      assert.ok(legacySection.includes('Legacy fix applied'));
      assert.ok(legacySection.includes('Legacy safeguard added'));

      // List view omits all completion comments and postmortem fields.
      const list = await raw(resDash.url);
      assert.ok(list.body.includes('Empty page crashed parser'));
      assert.ok(list.body.includes('Flag help looked unclear'));
      assert.ok(list.body.includes('Reopened and closed without changes'));
      assert.ok(list.body.includes('Legacy resolved report'));
      assert.doesNotMatch(list.body, /Handled empty pages|Behavior already matches|Re-checked after reopen|Parser treated|Missing guard|Legacy root cause|AI completion comment|No earlier fix was recorded\.|Earlier fix record preserved below\./);
    } finally {
      await resDash.close();
      resStore.close();
    }
  });

  it('escapes HTML and neutralizes bidi and control characters in no-change completion comments', async () => {
    const xssDir = join(scratch, 'comment-xss');
    const xssStore = openStore(xssDir);
    const rep = xssStore.create({ tool: 'Viewer', kind: 'other', summary: 'Comment safety check' });
    xssStore.resolve(rep.id, {
      completion_comment: '<script>xss()</script><img src=x onerror=1>\u2066bidi\u2069\u202Ectrl\u0007\u007Fok',
    });
    const xssDash = await startDashboard({ store: xssStore, port: 0 });
    try {
      const page = await raw(`${xssDash.url}reports/${rep.id}`);
      assert.equal(page.status, 200);
      assertOnlyDashboardScript(page.body);
      assert.doesNotMatch(page.body, /[\u202A-\u202E\u2066-\u2069\u0007\u007F]/);
      assert.ok(page.body.includes('AI completion comment (no changes)'));
      assert.ok(page.body.includes('&lt;script&gt;xss()&lt;/script&gt;&lt;img src=x onerror=1&gt;\uFFFDbidi\uFFFD\uFFFDctrl\uFFFD\uFFFDok'));
    } finally {
      await xssDash.close();
      xssStore.close();
    }
  });

  it('preserves completion_comment, postmortem fields, and human_note across manual status changes', async () => {
    const keepDir = join(scratch, 'preserve');
    const keepStore = openStore(keepDir);
    const full = keepStore.create({ tool: 'Builder', kind: 'failure', summary: 'Full resolution preservation' });
    const noChange = keepStore.create({ tool: 'Builder', kind: 'other', summary: 'No-change preservation' });
    const keepDash = await startDashboard({ store: keepStore, port: 0 });
    const keepOrigin = keepDash.url.slice(0, -1);
    const postKeep = (path: string, fields: Record<string, string>) =>
      raw(keepOrigin + path, {
        method: 'POST',
        headers: { origin: keepOrigin, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      });
    try {
      const token = tokenOf((await raw(`${keepDash.url}reports/${full.id}`)).body);
      assert.equal((await postKeep(`/reports/${full.id}/note`, { csrf: token, note: 'Keep this reviewer note' })).status, 303);
      keepStore.resolve(full.id, {
        completion_comment: 'Patched builder cache invalidation.',
        cause: 'Stale cache key',
        resolution: 'Included config hash in key',
        prevention: 'Added cache invalidation test',
      });

      assert.equal((await postKeep(`/reports/${noChange.id}/note`, { csrf: token, note: 'No-change reviewer note' })).status, 303);
      keepStore.resolve(noChange.id, {
        completion_comment: 'Confirmed expected behavior; no code changes required.',
      });

      for (const nextStatus of ['new', 'reviewing', 'resolved'] as const) {
        assert.equal((await postKeep(`/reports/${full.id}/status`, { csrf: token, status: nextStatus })).status, 303);
        const rec = keepStore.get(full.id);
        assert.equal(rec?.status, nextStatus);
        assert.equal(rec?.human_note, 'Keep this reviewer note');
        assert.equal(rec?.completion_comment, 'Patched builder cache invalidation.');
        assert.equal(rec?.completion_outcome, 'improved');
        assert.equal(rec?.cause, 'Stale cache key');
        assert.equal(rec?.resolution, 'Included config hash in key');
        assert.equal(rec?.prevention, 'Added cache invalidation test');
        const html = (await raw(`${keepDash.url}reports/${full.id}`)).body;
        assert.ok(html.includes('Keep this reviewer note'));
        assert.ok(html.includes('Patched builder cache invalidation.'));
        assert.ok(html.includes('Stale cache key'));
        assert.ok(html.includes('Included config hash in key'));
        assert.ok(html.includes('Added cache invalidation test'));

        assert.equal((await postKeep(`/reports/${noChange.id}/status`, { csrf: token, status: nextStatus })).status, 303);
        const nc = keepStore.get(noChange.id);
        assert.equal(nc?.status, nextStatus);
        assert.equal(nc?.human_note, 'No-change reviewer note');
        assert.equal(nc?.completion_comment, 'Confirmed expected behavior; no code changes required.');
        assert.equal(nc?.completion_outcome, 'no_change');
        assert.equal(nc?.cause, null);
        assert.equal(nc?.resolution, null);
        assert.equal(nc?.prevention, null);
        const ncHtml = (await raw(`${keepDash.url}reports/${noChange.id}`)).body;
        assert.ok(ncHtml.includes('No-change reviewer note'));
        assert.ok(ncHtml.includes('AI completion comment (no changes)'));
        assert.ok(ncHtml.includes('Confirmed expected behavior; no code changes required.'));
        assert.ok(ncHtml.includes('No earlier fix was recorded.'));
      }
    } finally {
      await keepDash.close();
      keepStore.close();
    }
  });

  it('shows friendly empty states for an empty database and an empty filter', async () => {
    const emptyStore = openStore(join(scratch, 'empty'));
    const empty = await startDashboard({ store: emptyStore, port: 0 });
    try {
      const res = await raw(empty.url);
      assert.match(res.body, /No reports yet/);
      assert.match(res.body, /report_papercut/);
      assert.match((await raw(`${empty.url}?status=resolved`)).body, /No resolved reports/);
      assert.match((await raw(`${empty.url}?page=3`)).body, /Nothing on this page/);
    } finally {
      await empty.close();
      emptyStore.close();
    }
  });

  it('pages and filters safely at the page-size limit', async () => {
    const bigStore = openStore(join(scratch, 'paging'));
    const total = PAGE_SIZE * 2 + 5;
    const created = Array.from({ length: total }, (_, i) => bigStore.create({ tool: 't', kind: 'other', summary: `synthetic report ${i}` }));
    for (const r of created.slice(0, 7)) bigStore.setStatus(r.id, 'resolved');
    const paged = await startDashboard({ store: bigStore, port: 0 });
    try {
      const count = (html: string) => html.match(/class="report stitched"/g)?.length ?? 0;
      const p1 = await raw(paged.url);
      const p2 = await raw(`${paged.url}?page=2`);
      const p3 = await raw(`${paged.url}?page=3`);
      assert.equal(count(p1.body), PAGE_SIZE);
      assert.equal(count(p2.body), PAGE_SIZE);
      assert.equal(count(p3.body), 5);
      assert.match(p1.body, /rel="next"/);
      assert.ok(!/rel="next"/.test(p3.body));
      assert.match(p3.body, /rel="prev"/);
      const resolved = await raw(`${paged.url}?status=resolved`);
      assert.equal(count(resolved.body), 7);
      assert.ok(!/rel="next"/.test(resolved.body));
      assert.equal(count((await raw(`${paged.url}?status=new`)).body), PAGE_SIZE);
      assert.match((await raw(`${paged.url}?status=new&page=2`)).body, /synthetic report/);
    } finally {
      await paged.close();
      bigStore.close();
    }
  });

  it('combines kind and status before paging and counts matches across pages', async () => {
    const reports = openStore(join(scratch, 'filters'));
    for (let i = 0; i <= PAGE_SIZE; i++) {
      reports.create({ tool: 't', kind: 'failure', summary: 'Matching report' });
    }
    const done = reports.create({ tool: 't', kind: 'failure', summary: 'Already resolved' });
    reports.setStatus(done.id, 'resolved');
    reports.create({ tool: 't', kind: 'other', summary: 'Different kind' });
    const server = await startDashboard({ store: reports, port: 0 });
    try {
      const url = server.url + '?status=new&kind=failure';
      const first = (await raw(url)).body;
      assert.equal(first.match(/Matching report/g)?.length, PAGE_SIZE);
      assert.doesNotMatch(first, /Already resolved|Different kind/);
      assert.ok(first.includes('href="/?status=new&amp;kind=failure&amp;page=2" rel="next"'));
      const second = (await raw(url + '&page=2')).body;
      assert.equal(second.match(/Matching report/g)?.length, 1);
      assert.ok(second.includes('href="/?status=new&amp;kind=failure" rel="prev"'));
      assert.ok(second.includes('href="/?status=new&amp;kind=other"'));
      assert.ok(second.includes('href="/?status=resolved&amp;kind=failure"'));
      assert.ok(second.includes(`New <span class="count">${PAGE_SIZE + 1}</span>`));
      assert.ok(second.includes(`Failure</span> <span class="count">${PAGE_SIZE + 1}</span>`));
      assert.ok(second.includes('Resolved <span class="count">1</span>'));
      assert.ok(second.includes('Other</span> <span class="count">1</span>'));
      assert.match(second, /href="\/reports\/PC-[^"]+\?status=new&amp;kind=failure&amp;page=2"/);
      assert.doesNotMatch(second, /rel="next"/);
    } finally {
      await server.close();
      reports.close();
    }
  });

  it('shows a generic error, not internals, when the store fails', async () => {
    const broken = { list() { throw new Error('SECRET /Users/someone/db failure'); }, get() { throw new Error('SECRET'); }, setStatus() { throw new Error('SECRET'); }, create() { throw new Error('SECRET'); }, close() {} } as unknown as Store;
    const d = await startDashboard({ store: broken, port: 0 });
    const originalError = console.error;
    console.error = () => {};
    try {
      const res = await raw(d.url);
      assert.equal(res.status, 500);
      assert.match(res.body, /Something went wrong/);
      assert.ok(!res.body.includes('SECRET'));
      assert.equal((await raw(`${d.url}reports/PC-00000000-0000-0000-0000-000000000000`)).status, 500);
    } finally {
      console.error = originalError;
      await d.close();
    }
  });

  it('rejects invalid port options', async () => {
    await assert.rejects(startDashboard({ store, port: -1 }), RangeError);
    await assert.rejects(startDashboard({ store, port: 70000 }), RangeError);
  });
});

describe('dashboard command', () => {
  const run = (env: Record<string, string>) => spawn(process.execPath, [join(import.meta.dirname, '..', 'src', 'dashboard.ts')], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  it('announces the bound URL for PAPERCUTS_PORT=0 and reads only the configured data dir', async () => {
    const dir = join(scratch, 'cli');
    const seeded = openStore(dir);
    const seededId = seeded.create({ tool: 'cli-check', kind: 'missing', summary: 'seeded for the command test' }).id;
    seeded.close();
    const child = run({ PAPERCUTS_PORT: '0', PAPERCUTS_DATA_DIR: dir });
    try {
      const line = await new Promise<string>((resolve, reject) => {
        let out = '';
        child.stdout.on('data', c => { out += c; const m = /Papercuts dashboard: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(out); if (m) resolve(m[1]); });
        child.on('exit', code => reject(new Error(`exited ${code}`)));
        setTimeout(() => reject(new Error('no announcement')), 10_000).unref();
      });
      const res = await raw(line);
      assert.equal(res.status, 200);
      assert.match(res.body, /seeded for the command test/);
      assert.ok(res.body.includes(join(dir, 'reports.sqlite')));
      assert.equal((await raw(`${line}reports/${seededId}`)).status, 200);
    } finally {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
  });

  it('refuses an invalid PAPERCUTS_PORT before touching any data', async () => {
    const dir = join(scratch, 'cli-bad-port');
    const child = run({ PAPERCUTS_PORT: 'abc', PAPERCUTS_DATA_DIR: dir });
    let err = '';
    child.stderr.on('data', c => { err += c; });
    const code = await new Promise(resolve => child.once('exit', resolve));
    assert.equal(code, 2);
    assert.match(err, /PAPERCUTS_PORT/);
    assert.throws(() => rmSync(dir, { recursive: false }), /ENOENT/);
  });
});
