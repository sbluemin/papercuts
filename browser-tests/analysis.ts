import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startDashboard } from '../src/dashboard.ts';
import { openStore } from '../src/store.ts';

test('analysis links open the matching reports on desktop and mobile', { timeout: 60000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pc-analysis-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  t.after(() => store.close());
  const dashboard = await startDashboard({ store, port: 0, dataLabel: 'Synthetic sample' });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  const date = db.prepare('UPDATE reports SET created_at = ? WHERE id = ?');
  const examples = [
    ['Search', 'Retry drops the date range'],
    ['Export', 'Column names disappear on download'],
    ['Browser', 'Back navigation loses the active tab'],
  ];
  for (const [i, days] of [0, 1, 2, 3, 8, 15, 19, 46, 52, 110, 5, 9, 35, 8, 14].entries()) {
    const [tool, summary] = examples[i % examples.length];
    const { id } = store.create({ tool, summary, kind: 'failure' });
    date.run(new Date(Date.now() - days * 86400000).toISOString(), id);
    if (i === 10) store.setStatus(id, 'resolved');
    if (i === 11) store.resolve(id, { completion_comment: 'Could not reproduce.' });
    if (i >= 12) store.resolve(id, {
      completion_comment: 'State now persists.', cause: 'Early reset.', resolution: 'Keep state.', prevention: 'Replay the workflow.',
      impact: { status: 'measured', condition: 'Same inputs', evidence: 'Synthetic replay', metrics: [
        { metric: 'tool_calls', before: 5, after: 2, unit: 'calls/task' },
        { metric: 'tokens', before: 900, after: i === 12 ? 950 : 800, unit: 'tokens/run' },
      ] },
    });
  }
  db.close();
  for (const width of [1280, 390, 320]) {
    const page = await browser.newPage({
      viewport: { width, height: 844 }, colorScheme: width === 1280 ? 'light' : 'dark', javaScriptEnabled: width !== 320,
    });
    page.setDefaultTimeout(5000);
    const url = new URL('/?mode=analysis', dashboard.url).href;
    await page.goto(url);
    assert.equal(await page.locator('.analysis-ring').innerText(), '60%');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.PAPERCUTS_SCREENSHOTS && width !== 320) {
      await page.screenshot({ path: join(process.env.PAPERCUTS_SCREENSHOTS, width === 1280 ? 'analysis-desktop.png' : 'analysis-mobile.png'), fullPage: true });
    }
    for (const [selector, count] of [
      ['[data-bin="90+"]', 1], ['[data-bin=improved]', 3], ['.analysis-coverage a', 3],
      ['.analysis-worse a', 1], ['.analysis-group', 5],
    ] as const) {
      await page.locator(selector).first().click();
      assert.equal(await page.locator('.report').count(), count, selector);
      await page.goto(url);
    }
    await page.close();
  }
});
