import { recordings, limits, viewport, serverOnly } from '../fixtures/issue-reports.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { chromium, type Locator } from 'playwright';
import { startDashboard, PAGE_SIZE } from '../src/dashboard.ts';
import type { ImpactInput, ImpactMetricInput } from '../src/impact.ts';
import { openStore } from '../src/store.ts';

test('Chromium opens a report from the list and saves its status through the form', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-browser-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let reportId: string;
  const store = openStore(dir);
  try {
    const report = store.create({ tool: 'Browser fixture', kind: 'other', summary: 'Synthetic report for browser CI' });
    reportId = report.id;
    const dashboard = await startDashboard({ store, port: 0, dataLabel: 'synthetic browser test data' });
    try {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ javaScriptEnabled: false });
        page.setDefaultTimeout(5_000);
        const detailUrl = new URL(`/reports/${report.id}`, dashboard.url).href;

        await page.goto(dashboard.url);
        await page.getByRole('link', { name: report.summary, exact: true }).click();
        await page.waitForURL(detailUrl);
        await page.getByRole('heading', { level: 1, name: report.summary, exact: true }).waitFor();

        // Let Chromium submit the HTML form, including its own Origin and Fetch Metadata headers.
        const [response] = await Promise.all([
          page.waitForResponse(res => res.request().method() === 'POST' && res.url() === `${detailUrl}/status`),
          page.getByRole('button', { name: 'Start reviewing', exact: true }).click(),
        ]);
        assert.equal(response.status(), 303, 'the browser form POST should redirect');
        await page.waitForURL(`${detailUrl}?saved=reviewing`);
        assert.equal(await page.getByRole('status').innerText(), 'Status changed to Reviewing.');
      } finally {
        await browser.close();
      }
    } finally {
      await dashboard.close();
    }
  } finally {
    store.close();
  }

  const persisted = openStore(dir);
  try {
    assert.equal(persisted.get(reportId)?.status, 'reviewing');
  } finally {
    persisted.close();
  }
});

test('kind and status counts follow the other filter through a status change', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-filters-'));
  const store = openStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.create({ tool: 'Search', kind: 'confusing', summary: 'Unclear order' });
  store.create({ tool: 'Export', kind: 'failure', summary: 'Timeout' });
  const done = store.create({ tool: 'Search', kind: 'confusing', summary: 'Unclear label' });
  store.setStatus(done.id, 'resolved');
  const dashboard = await startDashboard({ store, port: 0 });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, colorScheme: 'dark', viewport: { width: 375, height: 800 } });
    page.setDefaultTimeout(5_000);
    const link = (name: string) => page.getByRole('link', { name, exact: true });
    await page.goto(dashboard.url);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
    await link('Confusing 2').click();
    assert.equal(await page.locator('.report').count(), 2);
    await link('New 1').click();
    assert.deepEqual(await page.locator('.summary').allTextContents(), ['Unclear order']);
    assert.equal(await link('Confusing 1').getAttribute('aria-current'), 'page');
    await link('Unclear order').click();
    assert.equal(await page.locator('.detail-head .kind').innerText(), 'Confusing');
    await page.getByRole('button', { name: 'Start reviewing' }).click();
    await page.getByRole('link', { name: /Back to reports/ }).click();
    await page.waitForURL(dashboard.url + '?status=new&kind=confusing');
    await page.getByRole('heading', { name: 'No matching reports' }).waitFor();
    await link('Reviewing 1').click();
    assert.equal(await page.locator('.summary').innerText(), 'Unclear order');
    await link('All kinds 1').click();
    await link('All 3').click();
    await page.waitForURL(dashboard.url);
  } finally {
    await browser.close();
  }
});

test('a human can add, edit and clear feedback independently of the resolution', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-note-'));
  const store = openStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id } = store.create({ tool: 'Search', kind: 'failure', summary: 'Empty search failed' });
  const dashboard = await startDashboard({ store, port: 0 });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ javaScriptEnabled: false, viewport: { width: 375, height: 800 } });
    page.setDefaultTimeout(5_000);
    const detail = dashboard.url + 'reports/' + id + '?kind=failure';
    await page.goto(detail);
    const save = async (value: string) => {
      await page.getByRole('textbox', { name: 'Feedback for the AI reviewer' }).fill(value);
      await page.getByRole('button', { name: 'Save note' }).click();
      await page.waitForURL(detail + '&saved=note');
      assert.equal(await page.getByRole('status').innerText(), value ? 'Note saved.' : 'Note cleared.');
      assert.equal(store.get(id)?.human_note, value || null);
    };
    await save('첫 의견');
    await page.locator('.human-note summary').click();
    const feedback = '빈 목록도 확인해 주세요.';
    await save(feedback);
    assert.equal(store.get(id)?.status, 'new');

    store.resolve(id, {
      completion_comment: 'Handled empty search pages and added a regression test.',
      cause: 'Empty page',
      resolution: 'Allow empty results',
      prevention: 'Add a test',
    });
    await page.goto(detail);
    assert.equal(await page.locator('.human-note .details').innerText(), feedback);
    assert.equal(await page.locator('.resolution .completion-comment .field-label').innerText(), 'AI completion comment');
    assert.equal(await page.locator('.resolution .completion-comment .details').innerText(), 'Handled empty search pages and added a regression test.');
    assert.deepEqual(await page.locator('.resolution dd').allTextContents(), ['Empty page', 'Allow empty results', 'Add a test']);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
    await page.getByRole('button', { name: 'Reopen as new' }).click();
    await page.locator('.human-note summary').click();
    await save('');
    assert.equal(store.get(id)?.completion_comment, 'Handled empty search pages and added a regression test.');
    assert.equal(store.get(id)?.completion_outcome, 'improved');
    assert.equal(store.get(id)?.prevention, 'Add a test');
  } finally {
    await browser.close();
  }
});

test('375px light and dark views render improved, no-change, and reopened-no-change completions without horizontal overflow', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-completion-mobile-'));
  const store = openStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const longToken = 'https://internal.example/' + 'segment-'.repeat(12) + 'end';
  const improved = store.create({ tool: 'Parser', kind: 'failure', summary: 'Improved completion mobile check' });
  store.resolve(improved.id, {
    completion_comment: `Fixed parser edge case (${longToken})`,
    cause: 'Unhandled empty token',
    resolution: 'Added boundary guard',
    prevention: 'Added fuzz regression case',
  });

  const noChange = store.create({ tool: 'CLI', kind: 'confusing', summary: 'Initial no-change mobile check' });
  store.resolve(noChange.id, {
    completion_comment: `Confirmed existing behavior matches spec (${longToken})`,
  });

  const reopened = store.create({ tool: 'Router', kind: 'inefficiency', summary: 'Reopened then closed without changes' });
  store.resolve(reopened.id, {
    completion_comment: 'Cached compiled route patterns.',
    cause: 'Patterns recompiled per request',
    resolution: 'Added route cache map',
    prevention: 'Benchmark guard in CI',
  });
  store.setStatus(reopened.id, 'new');
  store.resolve(reopened.id, {
    completion_comment: 'Re-verified after reopen; cache already covers this path.',
  });

  const dashboard = await startDashboard({ store, port: 0 });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  try {
    for (const colorScheme of ['light', 'dark'] as const) {
      const page = await browser.newPage({ javaScriptEnabled: false, colorScheme, viewport: { width: 375, height: 800 } });
      page.setDefaultTimeout(5_000);
      try {
        // List view stays free of completion comments and horizontal overflow.
        await page.goto(dashboard.url);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
        assert.equal(await page.locator('.completion-comment').count(), 0);

        // 1) Improved completion detail.
        await page.goto(`${dashboard.url}reports/${improved.id}`);
        assert.equal(await page.locator('.completion-comment .field-label').innerText(), 'AI completion comment');
        assert.equal(await page.locator('.completion-comment .details').innerText(), `Fixed parser edge case (${longToken})`);
        assert.deepEqual(await page.locator('.resolution dd').allTextContents(), ['Unhandled empty token', 'Added boundary guard', 'Added fuzz regression case']);
        assert.equal(await page.locator('.resolution .note').count(), 0);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

        // 2) Initial no-change completion detail.
        await page.goto(`${dashboard.url}reports/${noChange.id}`);
        assert.equal(await page.locator('.completion-comment .field-label').innerText(), 'AI completion comment (no changes)');
        assert.equal(await page.locator('.completion-comment .details').innerText(), `Confirmed existing behavior matches spec (${longToken})`);
        assert.equal(await page.locator('.resolution .note').innerText(), 'No earlier fix was recorded.');
        assert.equal(await page.locator('.resolution dl').count(), 0);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

        // 3) Previously improved -> reopened -> no-change completion detail + human note & manual status flow.
        await page.goto(`${dashboard.url}reports/${reopened.id}`);
        assert.equal(await page.locator('.completion-comment .field-label').innerText(), 'AI completion comment (no changes)');
        assert.equal(await page.locator('.completion-comment .details').innerText(), 'Re-verified after reopen; cache already covers this path.');
        assert.equal(await page.locator('.resolution .note').innerText(), 'Earlier fix record preserved below.');
        assert.deepEqual(await page.locator('.resolution dd').allTextContents(), ['Patterns recompiled per request', 'Added route cache map', 'Benchmark guard in CI']);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

        // Add or edit human_note and cycle manual status while verifying preservation & zero horizontal scroll.
        if (await page.locator('.human-note summary').isVisible()) {
          await page.locator('.human-note summary').click();
        }
        const noteText = `Checked in ${colorScheme} mode`;
        await page.getByRole('textbox', { name: 'Feedback for the AI reviewer' }).fill(noteText);
        await page.getByRole('button', { name: 'Save note' }).click();
        assert.equal(await page.locator('.human-note .details').innerText(), noteText);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

        await page.getByRole('button', { name: 'Reopen as new' }).click();
        assert.equal(await page.getByRole('status').innerText(), 'Status changed to New.');
        assert.equal(await page.locator('.completion-comment .field-label').innerText(), 'AI completion comment (no changes)');
        assert.deepEqual(await page.locator('.resolution dd').allTextContents(), ['Patterns recompiled per request', 'Added route cache map', 'Benchmark guard in CI']);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

        await page.getByRole('button', { name: 'Start reviewing' }).click();
        assert.equal(await page.getByRole('status').innerText(), 'Status changed to Reviewing.');
        await page.getByRole('button', { name: 'Mark resolved' }).click();
        assert.equal(await page.getByRole('status').innerText(), 'Status changed to Resolved.');
        assert.equal(await page.locator('.human-note .details').innerText(), noteText);
        assert.equal(await page.locator('.completion-comment .details').innerText(), 'Re-verified after reopen; cache already covers this path.');
        assert.equal(await page.locator('.resolution .note').innerText(), 'Earlier fix record preserved below.');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test('Chromium loads the dashboard favicons cleanly under CSP without external requests', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-favicon-'));
  const store = openStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const dashboard = await startDashboard({ store, port: 0 });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ javaScriptEnabled: false });
    page.setDefaultTimeout(5_000);
    const errors: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', err => errors.push(String(err)));
    const seenUrls: string[] = [];
    page.on('request', req => seenUrls.push(req.url()));

    await page.goto(dashboard.url, { waitUntil: 'networkidle' });
    const icons = await page.locator('link[rel="icon"]').evaluateAll(els =>
      els.map(el => ({ href: el.getAttribute('href'), type: el.getAttribute('type'), sizes: el.getAttribute('sizes') })));
    assert.deepEqual(icons, [
      { href: '/favicon.ico', type: null, sizes: '32x32' },
      { href: '/favicon.svg', type: 'image/svg+xml', sizes: null },
    ]);

    // Verify both icon endpoints decode as real images inside the page's CSP context.
    for (const iconPath of ['/favicon.svg', '/favicon.ico']) {
      const dims = await page.evaluate(async path => {
        const img = new Image();
        img.src = path;
        await img.decode();
        return { w: img.naturalWidth, h: img.naturalHeight };
      }, iconPath);
      assert.ok(dims.w > 0 && dims.h > 0, `${iconPath} should decode with non-zero dimensions`);
    }

    assert.deepEqual(errors, []);
    for (const reqUrl of seenUrls) {
      assert.ok(reqUrl.startsWith(dashboard.url), `unexpected external request: ${reqUrl}`);
    }
  } finally {
    await browser.close();
  }
});

async function liveDashboard(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-live-'));
  const store = openStore(dir);
  const writer = openStore(dir);
  const dashboard = await startDashboard({ store, port: 0, dataLabel: 'synthetic browser test data' });
  const browser = await chromium.launch();
  const errors: string[] = [];
  const navigations: string[] = [];
  t.after(async () => {
    await browser.close();
    await dashboard.close();
    writer.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
    assert.deepEqual(navigations, [], 'updates and saves must stay in the original document');
  });
  async function open(path = '', width = 900) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(dashboard.url + path);
    page.on('request', req => {
      if (req.isNavigationRequest()) navigations.push(req.url());
      if (!req.url().startsWith(dashboard.url)) errors.push(req.url());
    });
    return page;
  }
  return { dir, store, writer, open };
}

function callMcp(dir: string, name: string, args: object) {
  const frames = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'browser-test', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name, arguments: args } },
  ];
  const output = execFileSync(process.execPath, [join(import.meta.dirname, '../src/mcp.ts')], {
    env: { ...process.env, PAPERCUTS_DATA_DIR: dir, NODE_NO_WARNINGS: '1' },
    input: frames.map(frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n').join(''), encoding: 'utf8',
  });
  const result = JSON.parse(output.trim().split('\n').at(-1)!).result;
  assert.equal(result.isError, false);
  return result.content[0].text;
}

test('live lists, filters and a draft follow MCP writes and repeated resolutions', { timeout: 60_000 }, async t => {
  const { dir, store, writer, open } = await liveDashboard(t);
  const list = await open();
  const filtered = await open('?status=new&kind=failure', 375);
  await list.getByText('No reports yet').waitFor();
  const summary = 'Search fails on an empty page';
  callMcp(dir, 'report_papercut', { tool: 'Search', kind: 'failure', summary, details: 'An empty result set returns an error.' });
  await list.locator('.queue').getByText(summary).waitFor();
  await filtered.getByText(summary).waitFor();
  const { id } = store.list()[0];
  const detail = await open('reports/' + id + '?kind=failure&saved=new');
  assert.equal(await detail.locator('.banner').count(), 0);
  assert.ok(detail.url().endsWith('?kind=failure'));
  const note = detail.locator('#note');
  await note.fill('Please check the next page too.');
  const update = (status: string, fields = {}) => callMcp(dir, 'update_papercut', { id, status, ...fields });
  update('reviewing');
  await detail.locator('.status-current[data-status=reviewing]').waitFor();
  await list.locator('.state[data-status=reviewing]').waitFor();
  await filtered.getByText('No matching reports').waitFor();
  await filtered.locator(".refine summary").click();
  await filtered.getByRole('link', { name: 'Reviewing 1' }).waitFor();
  assert.equal(await filtered.getByRole('link', { name: 'Failure 0' }).getAttribute('aria-current'), 'page');
  await list.getByText('No comparable tool-call measurements yet').waitFor();
  update('resolved', {
    completion_comment: 'Empty searches now return an empty list.',
    cause: 'Missing first row', resolution: 'Handle empty results', prevention: 'Test an empty page',
    impact: { status: 'measured', condition: 'Same empty-page search task', evidence: 'Replayed the task before and after', metrics: [{ metric: 'tool_calls', before: 5, after: 2, unit: 'calls/task' }] },
  });
  await detail.getByText('Empty searches now return an empty list.').waitFor();
  await detail.locator('.impact[data-impact=measured]').waitFor();
  await list.locator('.state[data-status=resolved]').waitFor();
  await list.locator('.tc-row[data-direction=reduced]').getByText('calls/task saved').waitFor();
  update('resolved', { completion_comment: 'Verified again. No further changes needed.' });
  await detail.getByText('Verified again. No further changes needed.').waitFor();
  await detail.getByText('AI completion comment (no changes)').waitFor();
  assert.deepEqual(await detail.locator('.resolution dd').allTextContents(), ['Missing first row', 'Handle empty results', 'Test an empty page']);
  assert.equal(await detail.locator('.impact .impact-title').innerText(), 'Quantitative impact (earlier fix)');
  assert.equal(await detail.locator('.fact time').getAttribute('datetime'), store.get(id)?.updated_at);
  assert.equal(await detail.evaluate(() => document.activeElement?.id), 'note');
  writer.setHumanNote(id, '<img src=x onerror=alert(1)>');
  await detail.getByText('<img src=x onerror=alert(1)>').waitFor();
  assert.equal(await detail.locator('img').count(), 0);
  assert.equal(await note.inputValue(), 'Please check the next page too.');
  assert.equal(await filtered.evaluate(() => document.documentElement.scrollWidth), 375);
});

test('live pagination follows inserts and removals from a filtered page', async t => {
  const { writer, open } = await liveDashboard(t);
  for (let i = 0; i < PAGE_SIZE; i++) writer.create({ tool: 'CLI', kind: 'other', summary: 'Example ' + i });
  const first = await open('?kind=other&status=new');
  const second = await open('?kind=other&status=new&page=2');
  await second.getByText('Nothing on this page').waitFor();
  const last = writer.create({ tool: 'CLI', kind: 'other', summary: 'Additional example' });
  await first.getByText('Older').waitFor();
  await second.locator(".refine summary").click();
  await second.getByRole('link', { name: 'New ' + (PAGE_SIZE + 1) }).waitFor();
  assert.equal(await second.locator('.report').count(), 1);
  writer.setStatus(last.id, 'resolved');
  await second.getByText('Nothing on this page').waitFor();
  await first.getByText('Older').waitFor({ state: 'detached' });
  assert.equal(await first.locator('.report').count(), PAGE_SIZE);
});

test('live status and note saves show pending, failure, retry and success in place', { timeout: 60_000 }, async t => {
  const { store, writer, open } = await liveDashboard(t);
  const { id } = writer.create({ tool: 'Search', kind: 'failure', summary: 'Search fails on an empty page' });
  const list = await open();
  const page = await open('reports/' + id + '?kind=failure');
  const note = page.locator('#note');
  const draft = 'Check the next page too.';
  await note.fill(draft);
  for (const field of ['status', 'note']) {
    const status = field === 'status';
    const section = page.locator(status ? '.status-bar' : '.human-note');
    const button = section.getByRole('button', { name: status ? 'Start reviewing' : 'Save note' });
    const gate = Promise.withResolvers<void>();
    await page.route('**/' + field + '?*', async route => {
      await gate.promise;
      await route.fulfill({ status: 500 });
    }, { times: 1 });
    await button.click();
    await section.getByText('Saving ' + field + '…').waitFor();
    assert.ok(await button.isDisabled());
    gate.resolve();
    await section.getByText(/not saved/).waitFor();
    assert.equal(store.get(id)?.[status ? 'status' : 'human_note'], status ? 'new' : null);
    assert.equal(await note.inputValue(), draft);
    assert.ok(await button.isEnabled());
    await button.click();
    await section.getByText(status ? 'Status changed to Reviewing.' : 'Note saved.').waitFor();
    assert.equal(store.get(id)?.[status ? 'status' : 'human_note'], status ? 'reviewing' : draft);
    await list.locator('.state[data-status=reviewing]').waitFor();
    assert.equal(await note.inputValue(), draft);
  }
  writer.setStatus(id, 'resolved');
  await page.locator('.status-current[data-status=resolved]').waitFor();
  assert.equal(await page.locator('.status-bar .feedback').innerText(), '');
  await page.getByText('Edit note').click();
  await note.fill('');
  await page.getByRole('button', { name: 'Save note' }).click();
  await page.getByText('Note cleared.').waitFor();
  assert.equal(store.get(id)?.human_note, null);
});

test('live write acknowledgement survives competing commits and failed reads without losing a newer draft', async t => {
  const { store, writer, open } = await liveDashboard(t);
  const { id } = writer.create({ tool: 'Search', kind: 'failure', summary: 'Search fails on an empty page' });
  const page = await open('reports/' + id, 375);
  const note = page.locator('#note');
  const save = page.getByRole('button', { name: 'Save note' });
  const displayed = page.locator('.human-note .details');
  let offline = false;
  await page.route('**/reports/' + id, route => offline ? route.fulfill({ status: 500 }) : route.continue());
  await page.route('**/note', async route => {
    const response = await route.fetch();
    assert.equal(response.status(), 204);
    assert.equal(store.get(id)?.human_note, 'First note');
    writer.setHumanNote(id, 'Updated in another tab');
    await route.fulfill({ response });
  }, { times: 1 });
  await note.fill('First note');
  await save.click();
  await page.getByText(/Saved, then changed elsewhere/).waitFor();
  assert.equal(await displayed.innerText(), 'Updated in another tab');
  assert.equal(await note.inputValue(), 'First note');

  for (const retry of [false, true]) {
    const value = retry ? 'Another saved note' : 'Saved before disconnection';
    offline = true;
    await note.fill(value);
    await save.click();
    await page.getByText('Saved. Waiting for the latest value…').waitFor();
    assert.equal(store.get(id)?.human_note, value);
    await note.fill('A newer draft');
    if (retry) {
      await page.route('**/note', route => route.fulfill({ status: 500 }), { times: 1 });
      await save.click();
      await page.getByText(/Note not saved/).waitFor();
    }
    offline = false;
    await displayed.getByText(value).waitFor();
    assert.equal(await note.inputValue(), 'A newer draft');
    assert.equal(await page.locator('#connection').textContent(), '');
    assert.equal(await page.getByText('Note saved.').count(), 0);
    if (retry) await page.getByText(/Note not saved/).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  }
});

function seedImpactStates(store: ReturnType<typeof openStore>, dir: string) {
  const fix = (summary: string, impact?: ImpactInput, kind: 'failure' | 'inefficiency' = 'inefficiency') => {
    const r = store.create({ tool: 'Bash tool', kind, summary });
    store.resolve(r.id, { completion_comment: `Fixed: ${summary}`, cause: 'Overbroad pattern', resolution: 'Narrowed matcher', prevention: 'Regression corpus in CI', ...(impact ? { impact } : {}) });
    return r;
  };
  const measured = (...metrics: ImpactMetricInput[]): ImpactInput => ({ status: 'measured', condition: 'Same 22-command corpus and model, five runs each', evidence: 'Replayed the corpus before and after the fix', metrics });
  const long = 'destructive-looking-read-only-commands-' + 'with-a-very-long-scope-'.repeat(3);
  const accuracy = fix('Read-only commands flagged as destructive', measured(
    { metric: 'misclassification_rate', before: 6, after: 0, unit: 'ratio', denominator: 6, scope: long },
    { metric: 'misclassification_rate', before: 0, after: 0, unit: 'ratio', denominator: 16, scope: 'truly destructive commands' },
  ), 'failure');
  const saved = fix('Search needed many tool calls', measured(
    { metric: 'tool_calls', before: 12, after: 4, unit: 'calls/task' },
    { metric: 'duration', before: 14200, after: 5100, unit: 'ms' },
    { metric: 'tokens', before: 48000, after: 51000, unit: 'tokens/task' },
    { metric: 'retries', before: 2, after: 2, unit: 'retries/task' },
  ));
  const equal = fix('Equal tool calls', measured(
    { metric: 'tool_calls', before: 4, after: 4, unit: 'calls/run' },
    { metric: 'tokens', before: 12000, after: 7500, unit: 'tokens/run' },
  ));
  const increased = fix('More tool calls', measured({ metric: 'tool_calls', before: 2, after: 5, unit: 'calls/run' }));
  const notMeasured = fix('Hard to reproduce flake', { status: 'not_measured', reason: 'The flake did not reproduce often enough to compare runs.' });
  const legacy = store.create({ tool: 'Bash tool', kind: 'other', summary: 'Legacy fix' });
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  try {
    db.prepare("UPDATE reports SET status = 'resolved', cause = 'Legacy cause', resolution = 'Legacy fix', prevention = 'Legacy guard' WHERE id = ?").run(legacy.id);
  } finally {
    db.close();
  }
  const earlier = fix('Earlier fix then no change', measured({ metric: 'tool_calls', before: 7, after: 2, unit: 'calls/task' }));
  store.setStatus(earlier.id, 'new');
  store.resolve(earlier.id, { completion_comment: 'Re-checked; the earlier fix still holds.' });
  return { accuracy, saved, equal, increased, notMeasured, legacy, earlier };
}

test('375px light and dark views show the tool-call summary and every impact state without overflow', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-impact-mobile-'));
  const store = openStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const r = seedImpactStates(store, dir);
  const dashboard = await startDashboard({ store, port: 0 });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  try {
    for (const colorScheme of ['light', 'dark'] as const) {
      const page = await browser.newPage({ javaScriptEnabled: false, colorScheme, viewport: { width: 375, height: 800 } });
      page.setDefaultTimeout(5_000);
      const width = () => page.evaluate(() => document.documentElement.scrollWidth);
      const lines = (selector: string) => page.locator(selector).evaluateAll(els => els.map(el => (el as HTMLElement).innerText.replace(/\s+/g, ' ').trim()));
      try {
        await page.goto(dashboard.url);
        const summary = page.locator('.impact-summary');
        assert.equal(await summary.locator('h2').innerText(), 'Impact summary');
        assert.deepEqual(await summary.locator('.impact-group h3').allInnerTexts(), ['Tool-call reduction', 'Token reduction']);
        assert.equal(await summary.locator('.impact-scope').innerText(), 'All resolved reports');
        assert.deepEqual(await lines('.impact-group[data-metric=tool_calls] .tc-row'), [
          '13 calls/task saved Reduced 19 → 6 (−68.4%) 2 fixes',
          '+3 calls/run more Increased 6 → 9 (+50%) 2 fixes Mixed: 1 unchanged · 1 increased',
        ]);
        assert.deepEqual(await lines('.impact-group[data-metric=tokens] .tc-row'), [
          '+3,000 tokens/task more Increased 48,000 → 51,000 (+6.3%) 1 fix',
          '4,500 tokens/run saved Reduced 12,000 → 7,500 (−37.5%) 1 fix',
        ]);
        assert.match(await summary.locator('.coverage').innerText(), /Measured tool calls: 4 of 7 resolved reports\s+Measured tokens: 2 of 7 resolved reports\s+Other metrics only 1\s+Not measured 1\s+Not recorded 1/);
        assert.match(await summary.locator('.impact-fine').innerText(), /^Assuming one run of each measured scenario \(not cumulative usage\)\./);
        assert.equal(await page.locator('.report .impact, .report .completion-comment, .report dd').count(), 0);
        assert.equal(await width(), 375);

        await page.goto(`${dashboard.url}?kind=failure&status=new`);
        assert.equal(await page.locator('.impact-scope').innerText(), 'Resolved failure reports · not affected by the status filter');
        assert.deepEqual(await lines('.tc-empty'), [
          'Not measured No comparable tool-call measurements yet',
          'Not measured No comparable token measurements yet',
        ]);
        assert.equal(await page.locator('.impact-summary').getByText(/saved/).count(), 0);
        assert.equal(await width(), 375);

        await page.goto(`${dashboard.url}reports/${r.accuracy.id}`);
        assert.deepEqual(await lines('.impact .metric-values'), ['6/6 → 0/6 (100% → 0%) −100 pts Improved', '0/16 → 0/16 (0% → 0%) No change']);
        assert.deepEqual(await page.locator('.impact .impact-cat').allInnerTexts(), ['ACCURACY', 'ACCURACY']);
        assert.equal(await page.locator('.impact .impact-title').innerText(), 'Quantitative impact');
        assert.equal(await page.locator('.resolution .note').count(), 0);
        assert.deepEqual(await page.locator('.resolution dd').allTextContents(), ['Overbroad pattern', 'Narrowed matcher', 'Regression corpus in CI']);
        assert.equal(await width(), 375);

        await page.goto(`${dashboard.url}reports/${r.saved.id}`);
        assert.deepEqual(await lines('.impact .metric-values'), [
          '12 → 4 calls/task −8 calls/task (−66.7%) Improved',
          '14,200 → 5,100 ms −9,100 ms (−64.1%) Improved',
          '48,000 → 51,000 tokens/task +3,000 tokens/task (+6.3%) Regressed',
          '2 → 2 retries/task No change',
        ]);
        assert.equal(await width(), 375);

        for (const [report, expectedLines] of [
          [r.equal, ['4 → 4 calls/run No change', '12,000 → 7,500 tokens/run −4,500 tokens/run (−37.5%) Improved']],
          [r.increased, ['2 → 5 calls/run +3 calls/run (+150%) Regressed']],
        ] as const) {
          await page.goto(`${dashboard.url}reports/${report.id}`);
          assert.deepEqual(await lines('.impact .metric-values'), [...expectedLines]);
          assert.equal(await width(), 375);
        }

        await page.goto(`${dashboard.url}reports/${r.notMeasured.id}`);
        assert.equal(await page.locator('.impact').getAttribute('data-impact'), 'not_measured');
        assert.equal(await page.locator('.impact-badge').innerText(), 'Not measured');
        assert.equal(await page.locator('.impact .impact-text').innerText(), 'The flake did not reproduce often enough to compare runs.');
        assert.equal(await width(), 375);

        await page.goto(`${dashboard.url}reports/${r.legacy.id}`);
        assert.equal(await page.locator('.impact').getAttribute('data-impact'), 'unrecorded');
        assert.equal(await page.locator('.impact-badge').innerText(), 'Not recorded');
        assert.equal(await page.locator('.resolution .note').count(), 0);
        assert.deepEqual(await page.locator('.resolution dd').allTextContents(), ['Legacy cause', 'Legacy fix', 'Legacy guard']);
        assert.equal(await width(), 375);

        await page.goto(`${dashboard.url}reports/${r.earlier.id}`);
        assert.equal(await page.locator('.completion-comment .field-label').innerText(), 'AI completion comment (no changes)');
        assert.equal(await page.locator('.impact .impact-title').innerText(), 'Quantitative impact (earlier fix)');
        // The preserved-record note comes before both the earlier impact and the postmortem.
        const order = await page.locator('.resolution').evaluate(el => [...el.children].map(c => c.className || c.tagName));
        assert.deepEqual(order.slice(1), ['completion-comment', 'note', 'impact', 'impact-comparison', 'DL']);
        assert.equal(await width(), 375);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
});

test('live list summary and detail impact follow a separate MCP process without reloading', { timeout: 60_000 }, async t => {
  const { dir, writer, open } = await liveDashboard(t);
  const { id } = writer.create({ tool: 'Search', kind: 'inefficiency', summary: 'Search used too many tool calls' });
  const other = writer.create({ tool: 'Search', kind: 'failure', summary: 'Unrelated open report' });
  const list = await open('', 375);
  const scoped = await open('?kind=inefficiency&status=new');
  const detail = await open('reports/' + id, 375);
  await list.getByText('No comparable tool-call measurements yet').waitFor();
  await list.getByText('No comparable token measurements yet').waitFor();
  assert.equal(await detail.locator('.impact').count(), 0);
  const fix = (before: number, after: number, cause: string, tokBefore?: number, tokAfter?: number) => callMcp(dir, 'update_papercut', {
    id, status: 'resolved', completion_comment: `Cut tool calls (${cause}).`, cause, resolution: 'Batched lookups', prevention: 'Tool-call budget test',
    impact: {
      status: 'measured', condition: 'Same search task and model', evidence: 'Counted calls in replayed transcripts',
      metrics: [
        { metric: 'tool_calls', before, after, unit: 'calls/task' },
        ...(tokBefore !== undefined && tokAfter !== undefined ? [{ metric: 'tokens', before: tokBefore, after: tokAfter, unit: 'tokens/run' }] : []),
      ],
    },
  });

  fix(9, 3, 'Sequential lookups', 10000, 6000);
  await list.locator('.tc-row[data-metric=tool_calls][data-direction=reduced]').waitFor();
  assert.equal(await list.locator('.tc-row[data-metric=tool_calls]').innerText().then(s => s.replace(/\s+/g, ' ')), '6 calls/task saved Reduced 9 → 3 (−66.7%) 1 fix');
  assert.equal(await list.locator('.tc-row[data-metric=tokens]').innerText().then(s => s.replace(/\s+/g, ' ')), '4,000 tokens/run saved Reduced 10,000 → 6,000 (−40%) 1 fix');
  await scoped.locator('.impact-scope').getByText('Resolved inefficiency reports · not affected by the status filter').waitFor();
  await scoped.locator('.tc-row[data-metric=tokens][data-direction=reduced]').waitFor();
  await detail.locator('.impact[data-impact=measured] .metric-values').getByText('9 → 3 calls/task').waitFor();
  assert.equal(await detail.locator('.impact-title').innerText(), 'Quantitative impact');

  // A new verified fix replaces the measurement in both views, including token increases.
  fix(4, 6, 'Second regression', 6000, 8400);
  await list.locator('.tc-row[data-metric=tool_calls][data-direction=increased]').waitFor();
  await list.locator('.tc-row[data-metric=tokens][data-direction=increased]').waitFor();
  assert.match(await list.locator('.tc-row[data-metric=tool_calls]').innerText(), /\+2\s+calls\/task more/);
  assert.match(await list.locator('.tc-row[data-metric=tokens]').innerText(), /\+2,400\s+tokens\/run more/);
  assert.equal(await list.locator('.impact-summary').getByText(/saved/).count(), 0);
  await detail.locator('.metric[data-trend=regressed]').nth(1).waitFor();
  assert.equal(await detail.locator('.metric[data-trend=regressed]').count(), 2);

  // A no-change closure keeps the earlier impact, labeled as such.
  callMcp(dir, 'update_papercut', { id, status: 'resolved', completion_comment: 'Verified again; nothing to change.' });
  await detail.getByText('Quantitative impact (earlier fix)').waitFor();
  await detail.getByText('Earlier fix record preserved below.').waitFor();

  // Reopening drops it from the summary but keeps the record on the detail page.
  callMcp(dir, 'update_papercut', { id, status: 'new' });
  await list.getByText('No comparable tool-call measurements yet').waitFor();
  await list.getByText('No comparable token measurements yet').waitFor();
  await list.getByText('No reports resolved yet').waitFor();
  await detail.locator('.status-current[data-status=new]').waitFor();
  assert.equal(await detail.locator('.impact[data-impact=measured]').count(), 1);

  callMcp(dir, 'update_papercut', { id: other.id, status: 'resolved', completion_comment: 'Could not measure.', cause: 'Race', resolution: 'Lock', prevention: 'Stress test',
    impact: { status: 'not_measured', reason: 'The race is too rare to compare.' } });
  await list.getByText(/Measured tool calls: 0 of 1 resolved report\b/).waitFor();
  await list.getByText(/Measured tokens: 0 of 1 resolved report\b/).waitFor();
  await list.locator('.coverage').getByText('Not measured').waitFor();
  assert.equal(await list.evaluate(() => document.documentElement.scrollWidth), 375);
  assert.equal(await detail.evaluate(() => document.documentElement.scrollWidth), 375);
});

// The copy receipt is visible, inside the viewport, and does not cover the ID it reports on.
async function assertBeside(toast: Locator, button: Locator, width: number) {
  await toast.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  assert.equal(await toast.evaluate(el => getComputedStyle(el).opacity), '1');
  const t = (await toast.boundingBox())!;
  const b = (await button.boundingBox())!;
  assert.ok(t.x >= 0 && t.x + t.width <= width, `toast fits the viewport: ${JSON.stringify(t)}`);
  assert.ok(t.y + t.height <= b.y || t.y >= b.y + b.height, `toast clears the ID: ${JSON.stringify({ t, b })}`);
}

test('report IDs copy the full receipt from the list and detail without opening or leaving the report', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-copy-id-'));
  const store = openStore(dir);
  const writer = openStore(dir);
  const first = writer.create({ tool: 'Search', kind: 'failure', summary: 'Empty search failed' });
  const second = writer.create({ tool: 'Export', kind: 'confusing', summary: 'Export label unclear' });
  const dashboard = await startDashboard({ store, port: 0 });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await dashboard.close();
    writer.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const errors: string[] = [];
  for (const colorScheme of ['light', 'dark'] as const) {
    const context = await browser.newContext({ colorScheme, viewport: { width: 375, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
    const toast = page.locator('#copy-toast');
    const listUrl = dashboard.url + '?kind=failure';
    await page.goto(dashboard.url);
    // Count only navigations after the first load.
    const navigations: string[] = [];
    page.on('request', req => { if (req.isNavigationRequest()) navigations.push(req.url()); });
    await page.evaluate(() => navigator.clipboard.writeText(''));

    // The list shows the short ID; the copy button carries the full receipt.
    const copySecond = page.getByRole('button', { name: 'Copy report ID ' + second.id, exact: true });
    assert.equal(await copySecond.innerText(), second.id.slice(0, 11));
    // Global button styles (filled hover, 2.75rem touch height) must not leak onto the inline ID.
    await copySecond.hover();
    const hovered = await copySecond.evaluate(el => { const c = getComputedStyle(el); return { bg: c.backgroundColor, h: el.getBoundingClientRect().height, color: c.color, ink: getComputedStyle(document.documentElement).getPropertyValue('--ink').trim() }; });
    assert.equal(hovered.bg, 'rgba(0, 0, 0, 0)');
    assert.ok(hovered.h < 30, 'inline ID keeps its text height, got ' + hovered.h);
    await copySecond.click();
    assert.equal(await clipboard(), second.id);
    assert.equal(await toast.getAttribute('role'), 'status');
    await page.locator('#copy-toast[data-state=copied]').waitFor();
    assert.equal(await toast.textContent(), 'Copied ' + second.id);
    await assertBeside(toast, copySecond, 375);
    assert.equal(page.url(), dashboard.url);
    assert.deepEqual(navigations, [], 'copying an ID must not open the report');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
    await toast.and(page.locator('[data-state]')).waitFor({ state: 'detached' });
    assert.equal(await toast.textContent(), '');

    // Keyboard copy, and focus stays on the ID when a live update re-renders the list.
    const copyFirst = page.getByRole('button', { name: 'Copy report ID ' + first.id, exact: true });
    await copyFirst.focus();
    await page.keyboard.press('Enter');
    assert.equal(await clipboard(), first.id);
    const third = writer.create({ tool: 'CLI', kind: 'other', summary: 'Arrived while copying ' + colorScheme });
    await page.getByText(third.summary).waitFor();
    assert.equal(await page.locator('button.copy-id').count(), await page.locator('.report').count());
    assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.copyId), first.id);
    assert.deepEqual(navigations, []);

    // The summary link still opens the report.
    await page.goto(listUrl);
    await page.getByRole('link', { name: first.summary, exact: true }).click();
    await page.waitForURL(dashboard.url + 'reports/' + first.id + '?kind=failure');
    const detailUrl = page.url();
    const before = navigations.length;
    await page.evaluate(() => navigator.clipboard.writeText(''));
    const copyDetail = page.getByRole('button', { name: 'Copy report ID ' + first.id, exact: true });
    assert.equal(await copyDetail.innerText(), first.id);
    await copyDetail.click();
    assert.equal(await clipboard(), first.id);
    await page.locator('#copy-toast[data-state=copied]').waitFor();
    assert.equal(await toast.textContent(), 'Copied ' + first.id);
    await assertBeside(toast, copyDetail, 375);
    assert.equal(page.url(), detailUrl);
    assert.equal(navigations.length, before);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
    await context.close();
  }
  // When both clipboard paths fail, the list points to the report and the detail selects its full ID.
  const failing = await browser.newContext({ colorScheme: 'dark', viewport: { width: 375, height: 800 } });
  await failing.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('denied')) } });
    document.execCommand = () => false;
  });
  const denied = await failing.newPage();
  denied.setDefaultTimeout(6000);
  denied.on('pageerror', error => errors.push(error.message));
  await denied.goto(dashboard.url);
  await denied.getByRole('button', { name: 'Copy report ID ' + first.id, exact: true }).click();
  const deniedToast = denied.locator('#copy-toast');
  await denied.locator('#copy-toast[data-state=error]').waitFor();
  assert.equal(await deniedToast.textContent(), 'Could not copy. Open the report to copy its full ID.');
  assert.equal(denied.url(), dashboard.url);
  await denied.goto(dashboard.url + 'reports/' + first.id);
  await denied.getByRole('button', { name: 'Copy report ID ' + first.id, exact: true }).click();
  await denied.locator('#copy-toast[data-state=error]').waitFor();
  assert.equal(await deniedToast.textContent(), 'Could not copy automatically. The ID is selected: press Ctrl+C or ⌘C.');
  assert.equal(await denied.evaluate(() => getSelection()?.toString()), first.id);
  await assertBeside(deniedToast, denied.locator('button.copy-id'), 375);
  // Readable in dark mode: dark text on the light error tone.
  assert.deepEqual(await deniedToast.evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).color]), ['rgb(255, 146, 142)', 'rgb(19, 19, 21)']);
  // The ID text can also be selected by dragging across it.
  await denied.evaluate(() => getSelection()?.removeAllRanges());
  const box = (await denied.locator('button.copy-id').boundingBox())!;
  await denied.mouse.move(box.x + 2, box.y + box.height / 2);
  await denied.mouse.down();
  await denied.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 5 });
  await denied.mouse.up();
  assert.ok((await denied.evaluate(() => getSelection()?.toString() ?? '')).length > 10, 'dragging selects the ID text');
  await failing.close();
  assert.deepEqual(errors, []);

  // Without JavaScript the IDs stay plain text, with the full receipt in the title.
  const page = await browser.newPage({ javaScriptEnabled: false });
  await page.goto(dashboard.url);
  assert.equal(await page.locator('button.copy-id').count(), 0);
  assert.equal(await page.locator(`.report .id[title="${first.id}"]`).innerText(), first.id.slice(0, 11));
  await page.goto(dashboard.url + 'reports/' + first.id);
  assert.equal(await page.locator('.facts .id').innerText(), first.id);
});

test('explore synthetic reports, keep pending filters during polling and return from detail', { timeout: 60000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pc-explore-'));
  const store = openStore(dir);
  const writer = openStore(dir);
  const dashboard = await startDashboard({ store, port: 0, dataLabel: 'Synthetic sample' });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await dashboard.close();
    writer.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  const date = db.prepare('UPDATE reports SET created_at = ? WHERE id = ?');
  const examples = [
    ['Search', 'Empty queries cause a timeout'],
    ['Browser', 'Retry loses the active tab'],
    ['Search', 'Retry duplicates the first result'],
    ['Export', 'Retry drops the header row'],
    ['Search', 'Retry ignores the date range'],
    ['Browser', 'Retry clears the selected filters'],
    ['Search', 'Retry changes the result order'],
    ['Search', 'Retry requires a second confirmation'],
  ];
  const reports = examples.map(([tool, summary], i) => {
    const report = writer.create({ tool, summary, kind: i === 7 ? 'inefficiency' : i === 6 ? 'confusing' : 'failure' });
    date.run('2026-06-' + (10 + Math.floor(i / 3)) + 'T0' + i + ':30:00.000Z', report.id);
    if (i === 3 || i === 6) writer.setStatus(report.id, 'reviewing');
    return report;
  });
  db.close();
  writer.resolve(reports[2].id, {
    completion_comment: 'Retries now return unique results.',
    cause: 'The first page was appended twice.', resolution: 'Replace duplicate pages.', prevention: 'Replay a two-page search.',
    impact: { status: 'measured', condition: 'Same two-page search', evidence: 'Synthetic replay', metrics: [
      { metric: 'tool_calls', before: 7, after: 2, unit: 'calls/task' },
      { metric: 'tokens', before: 800, after: 920, unit: 'tokens/run' },
    ] },
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1040 } });
  page.setDefaultTimeout(6000);
  await page.goto(dashboard.url);
  await page.locator(".refine summary").click();
  const q = page.locator('[name=q]');
  await q.fill('Retry');
  await q.evaluate((input: HTMLInputElement) => input.setSelectionRange(2, 4));
  writer.create({ tool: 'Indexer', kind: 'missing', summary: 'No progress indicator' });
  await page.locator('.queue').getByText('No progress indicator').waitFor();
  assert.deepEqual(await q.evaluate((el: HTMLInputElement) => [el === document.activeElement, el.value, el.selectionStart, el.selectionEnd]), [true, 'Retry', 2, 4]);
  assert.equal(await page.locator('[name=tool] option').count(), 5);
  await page.selectOption('[name=sort]', 'oldest');
  await page.fill('[name=from]', '2026-06-10');
  await page.fill('[name=to]', '2026-06-12');
  await page.getByRole('button', { name: 'Apply' }).click();
  assert.equal(await page.locator('.report').count(), 7);
  assert.equal(await page.locator('.age').count(), 6);
  assert.deepEqual(await page.locator('.chart-days .chart-row span').allTextContents(), ['2','3','2']);
  assert.deepEqual(await page.locator('.report-charts figure:last-child .chart-row span:last-child').allTextContents(), ['4','2','1']);
  assert.equal(await page.locator('.summary').first().innerText(), examples[1][1]);
  const capture = async (name: string) => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.PAPERCUTS_SCREENSHOTS) await page.screenshot({ path: join(process.env.PAPERCUTS_SCREENSHOTS, name + '.png'), fullPage: true });
  };
  await capture('desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await capture('mobile');
  await page.locator('.chart-tools a').first().click();
  assert.equal(await page.inputValue('[name=tool]'), 'Search');
  assert.equal(await page.locator('.report').count(), 4);
  await page.locator('.summary a').first().click();
  assert.equal(await page.locator('.chart-pair[data-change=improved]').count(), 1);
  assert.equal(await page.locator('.chart-pair[data-change=regressed]').count(), 1);
  await capture('comparison');
  await page.locator('.back a').click();
  assert.equal(await q.inputValue(), 'Retry');
  assert.equal(await page.inputValue('[name=sort]'), 'oldest');
  await q.fill('duplicate');
  await page.locator('.kinds a').nth(1).click();
  assert.equal(await q.inputValue(), 'duplicate');
  assert.equal(await page.locator('.report').count(), 1);
  await page.locator('.summary a').click();
  await page.getByRole('link', { name: 'All reports for this tool' }).click();
  assert.equal(await page.locator('.report').count(), 5);
  await q.fill(reports[2].id);
  await q.press('Enter');
  assert.equal(await page.locator('.report').count(), 1);
  await page.selectOption('[name=tool]', 'Browser');
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.getByText('No matching reports').waitFor();
  await page.getByText('Reset', { exact: true }).click();
  assert.equal(await page.locator('.report').count(), 9);
});

test('issues share confirmed links, splits, resolution and recurrence with stdio MCP', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'issues-'));
  const store = openStore(dir);
  const dashboard = await startDashboard({store,port:0,dataLabel:'Synthetic reports'});
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await dashboard.close();
    store.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const page = await browser.newPage({viewport:{width:1320,height:940}});
  page.setDefaultTimeout(5000);
  const base = {tool:'demo-recorder.stop',kind:'failure',summary:'GIF recording rejected on submission',
    details:'Submission returned asset_format_invalid after recording.'} as const;
  store.create({tool:'demo-viewer.act',kind:'confusing',summary:'SVG upload succeeds but shows zero files'});
  store.create({tool:'demo-canvas.computer',kind:'failure',summary:'Sketch attachment failed'});
  store.create({tool:'studio.submit_asset',kind:'missing',summary:'Missing evidence limit in tool description'});
  const {id} = store.create(base);
  const get = () => JSON.parse(callMcp(dir,'get_issue',{id}));
  callMcp(dir,'resolve_issue',{id,completion_comment:'Updated the submission instructions.'});
  const second = store.create({...base,tool:'studio.submit_asset',summary:'녹화 영상 제출 거절'});
  await page.goto(dashboard.url);
  await page.getByRole('link',{name:'Issues',exact:true}).click();
  await page.selectOption('[name=mcp]','demo-recorder');
  await page.selectOption('[name=tool]',base.tool);
  await page.getByRole('button',{name:'Filter'}).click();
  await page.getByText('1 issue',{exact:true}).waitFor();
  await page.getByText('Merge into this issue').click();
  await page.locator('#issue .is-recurrent').waitFor();
  assert.equal(get().status,'recurrent');
  await page.getByText('Split',{exact:true}).last().click();
  await page.getByText('Linked reports (1)').waitFor();
  assert.equal(get().count,1);
  callMcp(dir,'merge_issues',{id,source:second.id});
  callMcp(dir,'report_papercut',{...base,summary:'GIF video cannot be submitted'});
  await page.reload();
  await page.getByText('Linked reports (2)').waitFor();
  await page.getByText('Duplicate review (1)').waitFor();
  await page.evaluate(() => scrollTo(0,0));
  if (process.env.PAPERCUTS_SCREENSHOTS)
    await page.screenshot({path:join(process.env.PAPERCUTS_SCREENSHOTS,'issues.png'),fullPage:true});
  await page.setViewportSize({width:375,height:812});
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByText('Resolve 1 open report').click();
  await page.fill('[name=comment]','Reviewed independently');
  await page.getByRole('button',{name:'Resolve issue'}).click();
  await page.getByText('Reviewed independently').waitFor();
  assert.equal(get().status,'resolved');
  assert.equal(get().resolutions.length,2);
  await page.locator('#issue a[href^="/reports/"]').first().click();
  await page.getByText('View issue').waitFor();
  assert.equal(JSON.parse(callMcp(dir,'get_papercut',{id})).summary,base.summary);
});

test('compound MCP filters, duplicate inbox and stale issue confirmation agree with stdio', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'issues-confirm-'));
  const store = openStore(dir);
  const dashboard = await startDashboard({store,port:0,dataLabel:'Isolated bilingual reports'});
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    await dashboard.close();
    store.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const ids = [...recordings,...limits,...viewport,serverOnly].map(input => store.create(input).id);
  const page = await browser.newPage({viewport:{width:1340,height:1020}});
  page.setDefaultTimeout(5000);
  const url = dashboard.url + 'issues';
  const take = async (name: string) => {
    if (process.env.PAPERCUTS_SCREENSHOTS) await page.screenshot({
      path:join(process.env.PAPERCUTS_SCREENSHOTS,name+'.png'),fullPage:true,
    });
  };
  const list = page.locator('nav[aria-label="Issues"] a');
  for (const filter of [
    {mcp:'demo-recorder'}, {mcp:'demo-review'}, {mcp:'demo-canvas'},
    {tool:'demo-recorder.stop'}, {tool:'demo-review.submit_asset'},
    {mcp:'demo-recorder',tool:'demo-review.submit_asset'},
  ]) {
    await page.goto(url);
    for (const [name,value] of Object.entries(filter)) await page.selectOption('[name='+name+']',value);
    await page.getByRole('button',{name:'Filter'}).click();
    const actual = await list.evaluateAll(nodes => nodes.map(n => new URL((n as SVGAnchorElement).href).searchParams.get('id')).sort());
    const expected = JSON.parse(callMcp(dir,'list_issues',filter)).issues.map((i:{id:string}) => i.id).sort();
    assert.deepEqual(actual,expected);
    if (filter.mcp && filter.tool) assert.equal(actual.length,0);
    else if (filter.mcp === 'demo-canvas') assert.deepEqual(actual,ids.slice(7).sort());
    else {
      assert.ok(ids.slice(0,4).every(id => actual.includes(id)));
      assert.equal(actual.length,(filter.mcp ?? filter.tool)!.startsWith('demo-recorder') ? 4 : 6);
    }
    if (process.env.PAPERCUTS_TEST_TRACE) console.log({filter, browser:actual.length, mcp:expected.length, identicalIDs:true});
  }
  await page.goto(url);
  await page.getByText('Duplicate inbox (9)').click();
  assert.equal(await list.count(),9);
  assert.equal(await list.filter({hasText:serverOnly.summary}).count(),0);
  await list.filter({hasText:viewport[0].summary}).click();
  await page.getByText('Duplicate review (1)').waitFor();
  await page.evaluate(() => scrollTo(0,0));
  await take('inbox-review');
  const id = ids[7];
  const read = () => JSON.parse(callMcp(dir,'get_issue',{id}));
  await page.getByText('Resolve 1 open report',{exact:true}).click();
  await page.fill('[name=comment]','Only saw one occurrence');
  callMcp(dir,'merge_issues',{id,source:ids[8]});
  const response = page.waitForResponse(r => r.url().endsWith('/issue') && r.request().method() === 'POST');
  await page.getByRole('button',{name:'Resolve issue'}).click();
  assert.equal((await response).status(),409);
  const conflict = read();
  assert.equal(conflict.open,2);
  assert.equal(conflict.resolutions.length,0);
  await page.getByText('Review current reports').click();
  await page.getByText('Resolve 2 open reports').click();
  await page.fill('[name=comment]','Reviewed both occurrences');
  await page.getByRole('button',{name:'Resolve issue'}).click();
  await page.getByText('Reviewed both occurrences').waitFor();
  assert.equal(read().open,0);
  if (process.env.PAPERCUTS_TEST_TRACE) console.log('1 displayed → MCP merged another → HTTP 409, 2 open, 0 completions → refreshed and confirmed 2 → 0 open');
  callMcp(dir,'resolve_issue',{id:ids[0],completion_comment:'Reviewed the recording format and resubmitted.'});
  callMcp(dir,'report_papercut',{...recordings[1],summary:'GIF submission rejected again after retry'});
  const next = store.issues().find(i => i.summary.endsWith('again after retry'))!;
  callMcp(dir,'merge_issues',{id:ids[0],source:next.id});
  await page.goto(url+'?mcp=demo-recorder&review=1&id='+ids[0]);
  await page.locator('#issue .is-recurrent').waitFor();
  await page.getByText('Linked reports (2)').waitFor();
  assert.equal(await list.count(),4);
  await take('compound-review');
});
