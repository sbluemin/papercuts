import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startDashboard } from '../src/dashboard.ts';
import { openStore } from '../src/store.ts';

test('inbox preview, navigation, density and search across screen sizes', { timeout: 60000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pc-inbox-'));
  const store = openStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const dashboard = await startDashboard({ store, port: 0, dataLabel: 'Synthetic sample' });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  await page.goto(dashboard.url);
  await page.getByText('No reports yet').waitFor();
  const examples = [
    ['Search', 'Retry loses the active date range', 'failure'],
    ['Export', 'Column names disappear in the CSV', 'missing'],
    ['Browser', 'Back opens the wrong tab', 'confusing'],
    ['Indexer', 'Rebuild scans unchanged files', 'inefficiency'],
    ['Files', '파일을 다시 열면 마지막 선택이 사라집니다', 'failure'],
  ] as const;
  for (let i=0; i<80; i++) {
    const [tool, summary, kind] = examples[i % examples.length];
    const { id } = store.create({ tool: i === 14 ? '긴도구명'.repeat(25) : tool, summary, kind,
      details: i === 0 ? 'Choose Last 7 days and run the search. After a timeout, Retry searches all dates. The result includes records outside the selected range.' : 'Observed during a second run with the same input.' });
    if (i === 0) store.setHumanNote(id, 'Check whether the retry request includes both dates.');
    if (i % 4 === 1) store.setStatus(id, 'reviewing');
    if (i % 4 === 2) store.setStatus(id, 'resolved');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  await page.goto(dashboard.url + '?sort=oldest');
  const capture = async (name: string) => {
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.PAPERCUTS_SCREENSHOTS) await page.screenshot({ path: join(process.env.PAPERCUTS_SCREENSHOTS, name + '.png') });
  };
  await page.locator('.previewBody a').waitFor();
  await capture('inbox-desktop');
  await page.keyboard.press('j');
  await page.locator('.previewBody').getByText(examples[1][1]).waitFor();
  await page.keyboard.press('k');
  await page.locator('.previewBody').getByText(examples[0][1]).waitFor();
  await page.locator('.density').click();
  await page.locator('.summary a').nth(12).click();
  await page.locator('.back a').click();
  await page.locator('.compact .selected').waitFor();
  assert.equal(await page.locator('.selected .summary').textContent(), examples[2][1]);
  assert.ok(await page.evaluate(() => scrollY > 0));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(dashboard.url + '?sort=oldest');
  assert.ok((await page.locator('.report').first().boundingBox())!.y < 400);
  await capture('inbox-mobile');
  await page.locator('.peek').first().click();
  await page.locator('.previewBody a').waitFor();
  await capture('inbox-sheet');
  await page.keyboard.press('Escape');
  await page.keyboard.press('/');
  await page.fill('[name=q]', 'both dates');
  await page.selectOption('[name=sort]', 'priority');
  await page.click('.explorer button');
  assert.equal(await page.locator('.report').count(), 1);
  await page.setViewportSize({width:320,height:700});
  await capture('inbox-filter');
});
