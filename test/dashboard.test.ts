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
import type { ImpactInput, ImpactMetricInput, ToolCallUnit } from '../src/impact.ts';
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

  it('marks full report IDs for copying in the list and detail views', async () => {
    const list = (await raw(`${base}/`)).body;
    assert.ok(list.includes(`<span class="id" data-copy-id="${ids.plain}" title="${ids.plain}">${ids.plain.slice(0, 11)}</span>`));
    const detail = (await raw(`${base}/reports/${ids.plain}`)).body;
    assert.ok(detail.includes(`<dt>Report ID</dt><dd class="id" data-copy-id="${ids.plain}" title="${ids.plain}">${ids.plain}</dd>`));
    // The ID is never inside the report link, so copying cannot open the report.
    assert.doesNotMatch(list, /<a [^>]*>[^<]*<span class="id"/);
    const script = (await raw(`${base}/assets/dashboard.js`)).body;
    assert.match(script, /navigator\.clipboard\.writeText/);
    const css = (await raw(`${base}/assets/dashboard.css`)).body;
    // Global button styles (filled hover, touch height) are reset for the inline ID.
    assert.match(css, /button\.copy-id\{display:inline;[^}]*min-height:0/);
    assert.match(css, /button\.copy-id:hover:not\(:disabled\)\{background:none/);
    assert.match(css, /#copy-toast\[data-state=error\]\{background:var\(--regressed\);color:var\(--bg\)\}/);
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

  it('validates exploration filters and carries escaped search context through detail and back', async () => {
    for (const query of ['sort=unknown', 'from=2026-02-29', 'to=2026-01-01&from=2026-01-02', 'q=%00', 'tool=' + 'a'.repeat(121), 'q=' + 'a'.repeat(201)]) {
      assert.equal((await raw(base + '/?' + query)).status, 400);
    }
    const query = '?q=%3Cscript%3E&from=2026-01-01&to=2026-01-01&sort=oldest';
    const list = (await raw(base + '/' + query)).body;
    const escaped = query.replaceAll('&', '&amp;');
    assert.equal(reportHref(list), '/reports/' + ids.xss + escaped);
    assert.ok(list.includes('value="&lt;script&gt;"'));
    assert.doesNotMatch(list, /<script>/);
    const detail = (await raw(base + '/reports/' + ids.xss + query)).body;
    assert.ok(detail.includes('href="/' + escaped + '"'));
    assert.ok(detail.includes('/note' + escaped + '"'));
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
    const broken = { list() { throw new Error('SECRET /Users/someone/db failure'); }, counts() { throw new Error('SECRET'); }, impactSummary() { throw new Error('SECRET'); }, get() { throw new Error('SECRET'); }, setStatus() { throw new Error('SECRET'); }, create() { throw new Error('SECRET'); }, close() {} } as unknown as Store;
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

  it('requires dashboard authorization and rejects stale or invalid combined reviews', async () => {
    const item = store.create({tool:'Review',kind:'other',summary:'Check one report'});
    const path = '/reports/' + item.id + '/review';
    const fields = { csrf:await csrf(), updated:item.updated_at, priorStatus:'new', priorNote:'', status:'reviewing', note:'Ready' };
    assert.equal((await post(path, {...fields, csrf:''})).status,403);
    assert.equal((await post(path, fields, {origin:'https://example.com'})).status,403);
    assert.equal((await post(path, {...fields, note:'a'.repeat(201)})).status,400);
    assert.equal((await post(path, {...fields, status:'unknown'})).status,400);
    assert.equal((await post(path, fields)).status,204);
    assert.equal((await post(path, {...fields,note:'Outdated'})).status,409);
    assert.equal(store.get(item.id)?.human_note,'Ready');
    assert.equal((await raw(base + '/?queue=unknown')).status,400);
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

describe('quantitative impact', () => {
  const root = mkdtempSync(join(tmpdir(), 'papercuts-impact-test-'));
  let n = 0;
  const open: Array<{ dash: Dashboard; store: Store }> = [];
  after(async () => {
    for (const { dash, store } of open) {
      await dash.close();
      store.close();
    }
    rmSync(root, { recursive: true, force: true });
  });

  const tc = (before: number, after: number, unit: ToolCallUnit = 'calls/task', scope?: string): ImpactMetricInput =>
    ({ metric: 'tool_calls', before, after, unit, ...(scope ? { scope } : {}) });
  const measured = (...metrics: ImpactMetricInput[]): ImpactInput =>
    ({ status: 'measured', condition: 'Same synthetic task and model', evidence: 'Replayed the fixture before and after', metrics });
  const notMeasured = (reason: string): ImpactInput => ({ status: 'not_measured', reason });

  async function fresh() {
    const dir = join(root, `case-${n++}`);
    const store = openStore(dir);
    const dash = await startDashboard({ store, port: 0, dataLabel: 'synthetic impact data' });
    open.push({ dash, store });
    const fix = (summary: string, impact?: ImpactInput, kind: 'failure' | 'inefficiency' | 'confusing' | 'missing' | 'other' = 'inefficiency') => {
      const r = store.create({ tool: 'Fixture', kind, summary });
      store.resolve(r.id, { completion_comment: `Fixed: ${summary}`, cause: `Cause of ${summary}`, resolution: `Fix for ${summary}`, prevention: `Guard for ${summary}`, ...(impact ? { impact } : {}) });
      return r;
    };
    const legacy = (summary: string) => {
      const r = store.create({ tool: 'Fixture', kind: 'other', summary });
      const db = new DatabaseSync(join(dir, 'reports.sqlite'));
      try {
        db.prepare("UPDATE reports SET status = 'resolved', cause = ?, resolution = ?, prevention = ?, updated_at = ? WHERE id = ?")
          .run('Legacy cause', 'Legacy fix', 'Legacy guard', new Date().toISOString(), r.id);
      } finally {
        db.close();
      }
      return r;
    };
    const html = async (path = '') => (await raw(dash.url + path)).body;
    return { store, dash, dir, fix, legacy, html };
  }

  const section = (html: string, cls: string) => new RegExp(`<section class="${cls}"[\\s\\S]*?</section>`).exec(html)?.[0] ?? '';
  const groupHtml = (html: string, metric: 'tool_calls' | 'tokens') =>
    new RegExp(`<div class="impact-group" data-metric="${metric}"[\\s\\S]*?</div>`).exec(section(html, 'impact-summary'))?.[0] ?? '';
  const plain = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  const summaryText = async (html: Promise<string>) => plain(section(await html, 'impact-summary'));
  const groupText = async (html: Promise<string>, metric: 'tool_calls' | 'tokens') => plain(groupHtml(await html, metric));
  const impactOf = (html: string) => /<div class="impact"[\s\S]*?<\/div>/.exec(section(html, 'resolution'))?.[0] ?? '';
  const SCOPE_NOTE = 'Assuming one run of each measured scenario (not cumulative usage).';
  const tok = (before: number, after: number, unit: 'tokens/task' | 'tokens/run' = 'tokens/run', scope?: string): ImpactMetricInput =>
    ({ metric: 'tokens', before, after, unit, ...(scope ? { scope } : {}) });

  it('omits the summary on an empty database and shows coverage without inventing "0 saved"', async () => {
    const empty = await fresh();
    const home = await empty.html();
    assert.match(home, /No reports yet/);
    assert.doesNotMatch(home, /impact-summary|Tool-call reduction|Token reduction/);

    const c = await fresh();
    c.store.create({ tool: 'Fixture', kind: 'other', summary: 'Still open' });
    let text = await summaryText(c.html());
    assert.match(text, /Impact summary All resolved reports/);
    assert.match(text, /Tool-call reduction Not measured No comparable tool-call measurements yet/);
    assert.match(text, /Token reduction Not measured No comparable token measurements yet/);
    assert.match(text, /No reports resolved yet/);

    c.fix('Accuracy only', measured({ metric: 'misclassification_rate', before: 6, after: 0, unit: 'ratio', denominator: 6 }));
    c.fix('Skipped measuring', notMeasured('No stable replay harness yet'));
    const nc = c.store.create({ tool: 'Fixture', kind: 'other', summary: 'Closed as expected' });
    c.store.resolve(nc.id, { completion_comment: 'Already works as documented.' });
    c.legacy('Old fix');
    text = await summaryText(c.html());
    assert.match(text, /Tool-call reduction Not measured No comparable tool-call measurements yet/);
    assert.match(text, /Token reduction Not measured No comparable token measurements yet/);
    assert.match(text, /Measured tool calls: 0 of 4 resolved reports/);
    assert.match(text, /Measured tokens: 0 of 4 resolved reports/);
    assert.match(text, /Other metrics only 1/);
    assert.match(text, /Not measured 1/);
    assert.match(text, /Closed without changes 1/);
    assert.match(text, /Not recorded 1/);
    assert.ok(text.includes(SCOPE_NOTE));
    assert.doesNotMatch(text, /saved|\b0 calls|\b0 tokens|net change/);
    assert.match(section(await c.html(), 'impact-summary'), /data-state="none"/);
  });

  it('sums reduced, equal, increased, mixed and zero-baseline tool calls honestly per unit', async () => {
    const reduced = await fresh();
    reduced.fix('A', measured(tc(5, 1)));
    reduced.fix('B', measured(tc(3, 1)));
    let text = await summaryText(reduced.html());
    assert.match(text, /6 calls\/task saved Reduced 8 → 2 \(−75%\) 2 fixes/);
    assert.match(text, /Token reduction Not measured No comparable token measurements yet/);
    assert.match(text, /Measured tool calls: 2 of 2 resolved reports/);
    assert.match(text, /Measured tokens: 0 of 2 resolved reports/);
    assert.ok(text.includes(SCOPE_NOTE));
    assert.doesNotMatch(text, /Mixed/);

    const equal = await fresh();
    equal.fix('Equal', measured(tc(4, 4)));
    equal.fix('Unmeasured', notMeasured('Not reproducible locally'));
    text = await summaryText(equal.html());
    assert.match(text, /0 calls\/task net change No net change 4 → 4 \(0%\) 1 fix/);
    assert.match(text, /Measured tool calls: 1 of 2 resolved reports/);
    assert.doesNotMatch(await groupText(equal.html(), 'tool_calls'), /saved|Not measured|No comparable/);
    assert.match(await groupText(equal.html(), 'tokens'), /Token reduction Not measured No comparable token measurements yet/);

    const increased = await fresh();
    increased.fix('Worse', measured(tc(2, 5)));
    text = await summaryText(increased.html());
    assert.match(text, /\+3 calls\/task more Increased 2 → 5 \(\+150%\) 1 fix/);
    assert.doesNotMatch(text, /saved|Reduced/);

    const mixed = await fresh();
    mixed.fix('Better', measured(tc(5, 2)));
    mixed.fix('Worse', measured(tc(1, 4)));
    text = await summaryText(mixed.html());
    assert.match(text, /0 calls\/task net change No net change 6 → 6 \(0%\) 2 fixes Mixed: 1 reduced · 1 increased/);
    assert.doesNotMatch(text, /saved/);

    const multi = await fresh();
    multi.fix('Two scopes', measured(tc(6, 2, 'calls/task', 'search'), tc(4, 4, 'calls/task', 'open file')));
    multi.fix('One more', measured(tc(3, 4)));
    text = await summaryText(multi.html());
    assert.match(text, /3 calls\/task saved Reduced 13 → 10 \(−23\.1%\) 2 fixes · 3 measurements Mixed: 1 reduced · 1 unchanged · 1 increased/);

    const zero = await fresh();
    zero.fix('New calls', measured(tc(0, 3, 'calls/run')));
    text = await summaryText(zero.html());
    assert.match(text, /\+3 calls\/run more Increased 0 → 3 1 fix/);
    assert.doesNotMatch(text, /%\)|Infinity|NaN/);
  });

  it('shows token reduction alongside tool-call reduction, separates units, reports increases honestly, and marks unmeasured metrics', async () => {
    const c = await fresh();
    // Mirror the 5 recent resolved reports (3 with tokens/run, 2 without tokens).
    const handoff = c.fix('Hand-off limit hint', measured(tc(2, 1, 'calls/run'), tok(2267.33, 3182.67, 'tokens/run')), 'confusing');
    c.fix('Plan length error', measured(tok(11245.67, 6279.33, 'tokens/run'), tc(2, 2, 'calls/run')), 'inefficiency');
    c.fix('Direct search source', measured({ metric: 'context_size', before: 3716, after: 3452, unit: 'bytes' }, tok(16619, 16173, 'tokens/run')), 'confusing');
    c.fix('Linked retrospective', measured(tc(2, 1, 'calls/task')), 'inefficiency');
    c.fix('PNG capture format', measured(tc(12, 9, 'calls/task', 'file'), tc(11, 10, 'calls/task', 'inline')), 'missing');
    // context_size in 'tokens' must not mix into Token reduction.
    c.fix('Context shrink only', measured({ metric: 'context_size', before: 8000, after: 5000, unit: 'tokens' }), 'other');

    let html = await c.html();
    assert.match(groupHtml(html, 'tool_calls'), /data-state="measured"/);
    assert.match(groupHtml(html, 'tokens'), /data-state="measured"/);
    let text = plain(section(html, 'impact-summary'));
    assert.match(text, /5 calls\/task saved Reduced 25 → 20 \(−20%\) 2 fixes · 3 measurements/);
    assert.match(text, /1 calls\/run saved Reduced 4 → 3 \(−25%\) 2 fixes Mixed: 1 reduced · 1 unchanged/);
    assert.match(text, /4,497 tokens\/run saved Reduced 30,132 → 25,635 \(−14\.9%\) 3 fixes Mixed: 2 reduced · 1 increased/);
    assert.match(text, /Measured tool calls: 4 of 6 resolved reports/);
    assert.match(text, /Measured tokens: 3 of 6 resolved reports/);
    assert.match(text, /Other metrics only 1/);
    assert.doesNotMatch(plain(groupHtml(html, 'tokens')), /8,000|5,000|3,000/);

    // Under confusing filter, net tokens increased (+469.34 tokens/run) and must be shown honestly as Increased.
    const confusingTokens = await groupText(c.html('?kind=confusing'), 'tokens');
    assert.match(confusingTokens, /\+469\.34 tokens\/run more Increased 18,886\.33 → 19,355\.67 \(\+2\.5%\) 2 fixes Mixed: 1 reduced · 1 increased/);
    assert.doesNotMatch(confusingTokens, /saved|Reduced/);

    // Under missing filter, tool calls are measured while tokens are Not measured (never 0).
    const missingHtml = await c.html('?kind=missing');
    assert.match(plain(groupHtml(missingHtml, 'tool_calls')), /4 calls\/task saved Reduced 23 → 19/);
    assert.match(plain(groupHtml(missingHtml, 'tokens')), /Token reduction Not measured No comparable token measurements yet/);
    assert.doesNotMatch(plain(groupHtml(missingHtml, 'tokens')), /\b0\b|saved|net change/);

    // Under other filter (context_size in tokens only), both groups stay Not measured.
    const otherHtml = await c.html('?kind=other');
    assert.match(section(otherHtml, 'impact-summary'), /data-state="none"/);
    assert.match(plain(groupHtml(otherHtml, 'tokens')), /Token reduction Not measured No comparable token measurements yet/);

    // Adding a tokens/task measurement renders a separate row and never mixes with tokens/run.
    const perTask = c.fix('Per-task tokens', measured(tok(10000, 4000, 'tokens/task')), 'inefficiency');
    html = await c.html();
    const tokenGroup = groupHtml(html, 'tokens');
    assert.equal(tokenGroup.match(/class="tc-row"/g)?.length, 2);
    assert.ok(tokenGroup.indexOf('tokens/task') < tokenGroup.indexOf('tokens/run'));
    assert.match(plain(tokenGroup), /6,000 tokens\/task saved Reduced 10,000 → 4,000 \(−60%\) 1 fix/);
    assert.match(plain(tokenGroup), /4,497 tokens\/run saved Reduced 30,132 → 25,635 \(−14\.9%\) 3 fixes/);
    assert.doesNotMatch(plain(tokenGroup), /40,132|29,635|10,497/);

    // Reopening drops the reopened report's token measurement; zero-baseline omits percent cleanly.
    c.store.setStatus(handoff.id, 'new');
    c.store.setStatus(perTask.id, 'reviewing');
    const reopenedTokens = await groupText(c.html(), 'tokens');
    assert.doesNotMatch(reopenedTokens, /tokens\/task/);
    assert.match(reopenedTokens, /5,412\.34 tokens\/run saved Reduced 27,864\.67 → 22,452\.33 \(−19\.4%\) 2 fixes/);
    assert.doesNotMatch(reopenedTokens, /Mixed/);

    const zero = await fresh();
    zero.fix('Zero-baseline tokens', measured(tok(0, 750, 'tokens/task')));
    const zeroText = await groupText(zero.html(), 'tokens');
    assert.match(zeroText, /\+750 tokens\/task more Increased 0 → 750 1 fix/);
    assert.doesNotMatch(zeroText, /%\)|Infinity|NaN/);
    assert.match(await groupText(zero.html(), 'tool_calls'), /Tool-call reduction Not measured No comparable tool-call measurements yet/);
  });

  it('never adds calls/task and calls/run together and drops reopened reports', async () => {
    const c = await fresh();
    c.fix('Per task', measured(tc(10, 4)));
    const perRun = c.fix('Per run', measured(tc(20, 5, 'calls/run')));
    let html = await c.html();
    let text = await summaryText(Promise.resolve(html));
    assert.match(text, /6 calls\/task saved Reduced 10 → 4 \(−60%\) 1 fix/);
    assert.match(text, /15 calls\/run saved Reduced 20 → 5 \(−75%\) 1 fix/);
    assert.doesNotMatch(text, /\b21\b|\b30\b|\b9\b/);
    assert.equal(section(html, 'impact-summary').match(/class="tc-row"/g)?.length, 2);
    assert.ok(section(html, 'impact-summary').indexOf('calls/task') < section(html, 'impact-summary').indexOf('calls/run'));

    c.store.setStatus(perRun.id, 'new');
    text = await summaryText(c.html());
    assert.doesNotMatch(text, /calls\/run/);
    assert.match(text, /Measured tool calls: 1 of 1 resolved report\b/);
    c.store.setStatus(perRun.id, 'resolved');
    assert.match(await summaryText(c.html()), /15 calls\/run saved/);
  });

  it('labels the summary scope explicitly under kind and status filters', async () => {
    const c = await fresh();
    c.fix('Failure fix', measured(tc(9, 3)), 'failure');
    c.fix('Other fix', measured(tc(4, 2)), 'other');
    c.store.create({ tool: 'Fixture', kind: 'failure', summary: 'Open failure' });
    assert.match(await summaryText(c.html()), /All resolved reports Tool-call reduction 8 calls\/task saved/);
    assert.match(await summaryText(c.html('?kind=failure')), /Resolved failure reports Tool-call reduction 6 calls\/task saved/);
    assert.match(await summaryText(c.html('?kind=missing')), /Resolved missing reports Tool-call reduction Not measured No comparable tool-call measurements yet Token reduction Not measured No comparable token measurements yet No missing reports resolved yet/);
    assert.match(await summaryText(c.html('?status=new&kind=failure')), /Resolved failure reports · not affected by the status filter Tool-call reduction 6 calls\/task saved/);
    assert.doesNotMatch(await summaryText(c.html('?status=resolved')), /not affected/);
    for (let i = 0; i < PAGE_SIZE; i++) c.store.create({ tool: 'Fixture', kind: 'other', summary: `filler ${i}` });
    assert.doesNotMatch(await c.html('?page=2'), /impact-summary/);
    // List rows stay free of verbose impact text.
    const list = await c.html();
    assert.doesNotMatch(list, /Quantitative impact|Same synthetic task|Replayed the fixture|class="impact"/);
  });

  it('renders accuracy ratios, every metric kind and honest trends on the detail page', async () => {
    const c = await fresh();
    const pr = c.fix('Misclassification', measured(
      { metric: 'misclassification_rate', before: 6, after: 0, unit: 'ratio', denominator: 6, scope: 'shell commands' },
      { metric: 'misclassification_rate', before: 0, after: 0, unit: 'ratio', denominator: 16, scope: 'read-only commands' },
    ));
    let html = await c.html(`reports/${pr.id}`);
    let block = impactOf(html);
    let text = plain(block);
    assert.match(block, /data-impact="measured"/);
    assert.match(text, /^Quantitative impact Measured Accuracy Misclassification rate shell commands 6\/6 → 0\/6 \(100% → 0%\) −100 pts Improved Accuracy Misclassification rate read-only commands 0\/16 → 0\/16 \(0% → 0%\) No change Condition Same synthetic task and model Evidence Replayed the fixture before and after$/);
    const res = section(html, 'resolution');
    assert.deepEqual(res.match(/<dd\b/g)?.length, 3);
    assert.doesNotMatch(res, /class="note"/);
    assert.ok(res.indexOf('class="completion-comment"') < res.indexOf('class="impact"'));
    assert.ok(res.indexOf('class="impact"') < res.indexOf('<dl>'));

    const all = c.fix('Everything', measured(
      tc(12, 4),
      { metric: 'retries', before: 3, after: 0, unit: 'retries/task' },
      { metric: 'duration', before: 1200, after: 300, unit: 'ms' },
      { metric: 'tokens', before: 12000, after: 4500, unit: 'tokens/task' },
      { metric: 'context_size', before: 80000, after: 96000, unit: 'chars' },
      { metric: 'task_success_rate', before: 40, after: 90, unit: '%', scope: 'all cases' },
      { metric: 'task_success_rate', before: 2, after: 1, unit: 'ratio', denominator: 4, scope: 'hard cases' },
    ));
    text = plain(impactOf(await c.html(`reports/${all.id}`)));
    for (const expected of [
      'Efficiency Tool calls 12 → 4 calls/task −8 calls/task (−66.7%) Improved',
      'Efficiency Retries 3 → 0 retries/task −3 retries/task (−100%) Improved',
      'Efficiency Duration 1,200 → 300 ms −900 ms (−75%) Improved',
      'Cost Token usage 12,000 → 4,500 tokens/task −7,500 tokens/task (−62.5%) Improved',
      'Cost Context consumption 80,000 → 96,000 chars +16,000 chars (+20%) Regressed',
      'Accuracy Task success rate all cases 40% → 90% +50 pts Improved',
      'Accuracy Task success rate hard cases 2/4 → 1/4 (50% → 25%) −25 pts Regressed',
    ]) assert.ok(text.includes(expected), `${expected}\n in ${text}`);
  });

  it('shows not-measured, unrecorded and earlier-fix impact without looking like a new result', async () => {
    const c = await fresh();
    const nm = c.fix('Not measured', notMeasured('No replay harness for this tool yet'));
    let html = await c.html(`reports/${nm.id}`);
    assert.equal(plain(impactOf(html)), 'Quantitative impact Not measured Reason No replay harness for this tool yet');
    assert.match(impactOf(html), /data-impact="not_measured"/);

    const old = c.legacy('Legacy fix');
    html = await c.html(`reports/${old.id}`);
    const legacyBlock = impactOf(html);
    assert.match(legacyBlock, /data-impact="unrecorded"/);
    assert.match(plain(legacyBlock), /^Quantitative impact Not recorded No before\/after measurement/);
    assert.doesNotMatch(plain(legacyBlock), /\b0\b/);
    assert.doesNotMatch(section(html, 'resolution'), /class="note"/);
    assert.equal(section(html, 'resolution').match(/<dd\b/g)?.length, 3);

    const nc = c.store.create({ tool: 'Fixture', kind: 'other', summary: 'No change only' });
    c.store.resolve(nc.id, { completion_comment: 'Works as designed.' });
    html = await c.html(`reports/${nc.id}`);
    assert.match(section(html, 'resolution'), /AI completion comment \(no changes\)[\s\S]*No earlier fix was recorded\./);
    assert.equal(impactOf(html), '');

    const earlier = c.fix('Earlier measured', measured(tc(7, 2)));
    c.store.setStatus(earlier.id, 'new');
    c.store.resolve(earlier.id, { completion_comment: 'Re-checked; earlier fix holds.' });
    assert.equal(c.store.get(earlier.id)?.completion_outcome, 'no_change');
    html = await c.html(`reports/${earlier.id}`);
    let res = section(html, 'resolution');
    const preserved = 'Earlier fix record preserved below.';
    assert.ok(res.includes('AI completion comment (no changes)'));
    assert.ok(res.indexOf(preserved) > 0 && res.indexOf(preserved) < res.indexOf('class="impact"'));
    assert.ok(res.indexOf('class="impact"') < res.indexOf('<dl>'));
    assert.match(impactOf(html), /data-earlier=""/);
    assert.match(plain(impactOf(html)), /^Quantitative impact \(earlier fix\) Measured Efficiency Tool calls 7 → 2 calls\/task −5 calls\/task \(−71\.4%\) Improved/);
    // A fresh improved record is labeled as the current result.
    assert.match(plain(impactOf(await c.html(`reports/${nm.id}`))), /^Quantitative impact Not measured/);
    assert.doesNotMatch(await c.html(`reports/${nm.id}`), /earlier fix\)|data-earlier/);
    // The preserved measurement still counts once in the summary, as the earlier fix's result.
    assert.match(await summaryText(c.html()), /5 calls\/task saved Reduced 7 → 2/);

    const earlierLegacy = c.legacy('Earlier legacy');
    c.store.resolve(earlierLegacy.id, { completion_comment: 'Still fine.' });
    html = await c.html(`reports/${earlierLegacy.id}`);
    res = section(html, 'resolution');
    assert.ok(res.indexOf(preserved) < res.indexOf('class="impact"'));
    assert.match(plain(impactOf(html)), /^Quantitative impact \(earlier fix\) Not recorded/);
  });

  it('never shows a tiny non-zero percentage or point change as 0', async () => {
    const c = await fresh();
    const ratio = c.fix('Tiny ratio', measured(
      { metric: 'misclassification_rate', before: 1, after: 0, unit: 'ratio', denominator: 10000, scope: 'large corpus' },
      { metric: 'misclassification_rate', before: 1, after: 0, unit: 'ratio', denominator: 1000000, scope: 'huge corpus' },
      { metric: 'misclassification_rate', before: 1, after: 0, unit: 'ratio', denominator: 200, scope: 'small corpus' },
    ));
    let text = plain(impactOf(await c.html(`reports/${ratio.id}`)));
    assert.ok(text.includes('1/10,000 → 0/10,000 (0.01% → 0%) −0.01 pts Improved'), text);
    assert.ok(text.includes('1/1,000,000 → 0/1,000,000 (<0.001% → 0%) −<0.001 pts Improved'), text);
    assert.ok(text.includes('1/200 → 0/200 (0.5% → 0%) −0.5 pts Improved'), text);
    assert.doesNotMatch(text, /\(0% → 0%\)|[−+]0 pts/);

    const calls = c.fix('Tiny calls', measured(tc(10000, 9999), { metric: 'tokens', before: 100000, after: 99999, unit: 'tokens/run' }, { metric: 'duration', before: 1000, after: 995, unit: 'ms' }));
    text = plain(impactOf(await c.html(`reports/${calls.id}`)));
    assert.ok(text.includes('10,000 → 9,999 calls/task −1 calls/task (−0.01%) Improved'), text);
    assert.ok(text.includes('100,000 → 99,999 tokens/run −1 tokens/run (−0.001%) Improved'), text);
    assert.ok(text.includes('1,000 → 995 ms −5 ms (−0.5%) Improved'), text);
    assert.doesNotMatch(text, /[−+]0%/);
    const summary = await summaryText(c.html());
    assert.match(summary, /1 calls\/task saved Reduced 10,000 → 9,999 \(−0\.01%\) 1 fix/);
    assert.match(summary, /1 tokens\/run saved Reduced 100,000 → 99,999 \(−0\.001%\) 1 fix/);
    assert.doesNotMatch(summary, /\(0%\)|[−+]0%/);

    const huge = await fresh();
    huge.fix('Ultra small', measured(tc(1000000, 999999, 'calls/run')));
    assert.match(await summaryText(huge.html()), /1 calls\/run saved Reduced 1,000,000 → 999,999 \(−<0\.001%\)/);

    const fractional = await fresh();
    const fracReport = fractional.fix('Fractional delta', measured(
      tc(1, 0.999),
      { metric: 'misclassification_rate', before: 0.0001, after: 0, unit: '%', scope: 'near zero' },
      { metric: 'misclassification_rate', before: 0.25, after: 0.35, unit: '%', scope: 'two decimals' },
      { metric: 'task_success_rate', before: 99.99, after: 100, unit: '%', scope: 'direct percent' },
      { metric: 'task_success_rate', before: 9999, after: 10000, unit: 'ratio', denominator: 10000, scope: 'high ratio' },
      { metric: 'duration', before: 0.0001, after: 1_000_000_000, unit: 'ms' },
    ));
    const fracDetail = plain(impactOf(await fractional.html(`reports/${fracReport.id}`)));
    assert.ok(fracDetail.includes('1 → 0.999 calls/task −0.001 calls/task (−0.1%) Improved'), fracDetail);
    assert.ok(fracDetail.includes('0.0001% → 0% −0.0001 pts Improved'), fracDetail);
    assert.ok(fracDetail.includes('0.25% → 0.35% +0.1 pts Regressed'), fracDetail);
    assert.ok(fracDetail.includes('99.99% → 100% +0.01 pts Improved'), fracDetail);
    assert.ok(fracDetail.includes('9,999/10,000 → 10,000/10,000 (99.99% → 100%) +0.01 pts Improved'), fracDetail);
    assert.doesNotMatch(fracDetail, /\b1 → 1\b|100% → 100%|0\.3% → 0\.4%|(?<![\d.])0 pts|∞/);
    assert.match(await summaryText(fractional.html()), /0\.001 calls\/task saved Reduced 1 → 0\.999 \(−0\.1%\) 1 fix/);
  });

  it('escapes HTML and neutralizes bidi characters in impact text, and never shows a rejected stored record', async () => {
    const c = await fresh();
    const evil = '<script>alert(1)</script><img src=x onerror=1>\u202Espoof\u2066x\u2069';
    const m = c.fix('Measured xss', {
      status: 'measured', condition: evil + ' condition', evidence: evil + ' evidence',
      metrics: [tc(3, 1, 'calls/task', evil)],
    });
    const nm = c.fix('Reason xss', notMeasured(evil + ' reason'));
    const escaped = '&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=1&gt;\uFFFDspoof\uFFFDx\uFFFD';
    for (const id of [m.id, nm.id]) {
      const html = await raw(`${c.dash.url}reports/${id}`);
      assertOnlyDashboardScript(html.body);
      assert.doesNotMatch(html.body, /[\u202A-\u202E\u2066-\u2069]/);
      assert.ok(impactOf(html.body).includes(escaped));
    }
    const block = impactOf((await raw(`${c.dash.url}reports/${m.id}`)).body);
    for (const suffix of [' condition', ' evidence']) assert.ok(block.includes(escaped + suffix));
    assert.ok(block.includes(`<span class="metric-scope">${escaped}</span>`));
    assert.doesNotMatch(await c.html(), /&lt;script&gt;alert\(1\)|spoof/);

    // Control characters written straight into the database are rejected on read: shown as not recorded.
    const db = new DatabaseSync(join(c.dir, 'reports.sqlite'));
    try {
      db.prepare('UPDATE reports SET impact_json = ? WHERE id = ?').run(JSON.stringify({ status: 'not_measured', reason: 'bell\u0007<b>x</b>' }), nm.id);
    } finally {
      db.close();
    }
    const tampered = await c.html(`reports/${nm.id}`);
    assert.doesNotMatch(tampered, /\u0007|<b>x/);
    assert.match(impactOf(tampered), /data-impact="unrecorded"/);
  });

  it('keeps impact through manual status changes and live revisions', async () => {
    const c = await fresh();
    const r = c.fix('Kept', measured(tc(8, 3)));
    const saved = c.store.get(r.id)?.impact;
    const page = await raw(`${c.dash.url}reports/${r.id}`);
    const token = tokenOf(page.body);
    const o = c.dash.url.slice(0, -1);
    for (const status of ['new', 'reviewing', 'resolved'] as const) {
      const res = await raw(`${o}/reports/${r.id}/status`, {
        method: 'POST', headers: { origin: o, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrf: token, status }).toString(),
      });
      assert.equal(res.status, 303);
      assert.deepEqual(c.store.get(r.id)?.impact, saved);
      assert.match(plain(impactOf(await c.html(`reports/${r.id}`))), /8 → 3 calls\/task −5 calls\/task/);
      const summary = await summaryText(c.html());
      if (status === 'resolved') assert.match(summary, /5 calls\/task saved/);
      else assert.match(summary, /No comparable tool-call measurements yet/);
    }
    // A write from another connection changes the revision the live client polls.
    const first = await raw(c.dash.url);
    const writer = openStore(join(root, `case-${n - 1}`));
    try {
      c.fix('Another', measured(tc(2, 1)));
      writer.setStatus(r.id, 'new');
      const next = await raw(c.dash.url, { headers: { 'Papercuts-Revision': String(first.headers['papercuts-revision']) } });
      assert.equal(next.status, 200);
      assert.match(plain(section(next.body, 'impact-summary')), /1 calls\/task saved Reduced 2 → 1/);
    } finally {
      writer.close();
    }
  });
});
