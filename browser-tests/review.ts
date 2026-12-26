import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startDashboard } from '../src/dashboard.ts';
import { openStore } from '../src/store.ts';

test('review queues, saved views, conflict recovery and mobile save', { timeout: 60000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pc-review-'));
  const store = openStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const dashboard = await startDashboard({ store, port: 0, dataLabel: 'Synthetic sample' });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport:{width:1440,height:900} });
  page.setDefaultTimeout(6000);
  const cases = [
    ['Search','Retry ignores the selected folder'],
    ['Browser','Back opens the previous workspace'],
    ['Export','CSV loses its column headings'],
    ['Search','Empty queries keep the previous results'],
    ['Indexer','Rebuild scans unchanged files'],
    ['Preview','긴 파일 이름을 쓸 때 미리보기가 비어 있습니다'],
    ['Browser','Pinned tabs disappear on reload'],
    ['Files','Rename closes the open document'],
  ];
  const items = [];
  for (const [tool,summary] of cases) {
    items.push(store.create({tool,summary,kind:'failure', details:'Select a folder, then repeat the request after a timeout. The second request searches the entire workspace.'}));
    await new Promise(resolve=>setTimeout(resolve,3));
  }
  const first = items[0].id;
  store.setHumanNote(items[2].id,'Check the export settings.');
  store.setStatus(items[2].id,'reviewing');
  store.setStatus(items[4].id,'resolved');
  const url = dashboard.url + '?sort=oldest';
  const capture = async (name:string) => {
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if (process.env.PAPERCUTS_SCREENSHOTS) await page.screenshot({animations:'disabled',path:join(process.env.PAPERCUTS_SCREENSHOTS,name+'.png')});
  };
  await page.goto(url);
  await page.locator('.reviewQueues summary').click();
  await page.locator('a[href*="queue=untriaged"]').first().click();
  assert.equal(await page.locator('.report').count(),6);
  await page.locator('.saveView').click();
  await page.goto(url);
  await page.locator('.reviewQueues summary').click();
  await page.locator('.savedViews a').first().click();
  assert.equal(await page.locator('.report').count(),6);
  const draft = page.locator('.quickReview input');
  const status = page.locator('.quickReview select');
  await draft.fill('가'.repeat(201));
  assert.ok(await page.locator('.saveReview').isDisabled());
  await draft.fill('Keep the selected folder on retries.');
  await status.selectOption('reviewing');
  await capture('review-desktop');
  await page.locator('.nextPeek').click();
  assert.equal(await draft.inputValue(),'Keep the selected folder on retries.');
  await page.locator('.advance').click();
  await page.locator('.previewBody h2').getByText(cases[1][1]).waitFor();
  assert.equal(store.get(first)?.status,'reviewing');
  assert.equal(store.get(first)?.human_note,'Keep the selected folder on retries.');
  assert.equal(await page.locator('.report').count(),5);
  await draft.fill('Draft in this tab');
  store.setHumanNote(items[1].id,'Another reviewer saved this.');
  await page.locator('.saveReview').click();
  await page.locator('.reviewMessage[data-state=conflict]').waitFor();
  assert.equal(await draft.inputValue(),'Draft in this tab');
  assert.equal(store.get(items[1].id)?.human_note,'Another reviewer saved this.');
  await page.locator('.discard').click();
  await page.setViewportSize({width:390,height:844});
  await page.emulateMedia({colorScheme:'dark'});
  await page.goto(url);
  await page.locator('.peek').first().click();
  await draft.fill('Verify both folder and date filters.');
  await capture('review-mobile');
  await page.locator('.saveReview').click();
  await page.locator('.reviewReceipt').waitFor();
  assert.equal(store.get(first)?.human_note,'Verify both folder and date filters.');
  await page.setViewportSize({width:320,height:700});
  await capture('review-saved');
  await page.goto(url+'&queue=untriaged&q=Empty');
  assert.equal(await page.locator('.report').count(),1);
  await page.locator('.peek').click();
  await draft.fill('Final item');
  await draft.press('Control+Enter');
  await page.locator('.empty').waitFor();
  assert.ok(await page.locator('.inspector').isHidden());
  assert.equal(store.get(items[3].id)?.human_note,'Final item');
  await page.locator('.removeView').first().click();
  assert.equal(await page.locator('.savedViews a').count(),0);
});
