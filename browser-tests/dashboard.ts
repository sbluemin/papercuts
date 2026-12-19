import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startDashboard } from '../src/dashboard.ts';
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
        if (await page.locator('.human-note summary').count() > 0) {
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
