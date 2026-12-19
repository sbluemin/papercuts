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
