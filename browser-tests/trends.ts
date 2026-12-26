import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { startDashboard } from '../src/dashboard.ts';
import { openStore } from '../src/store.ts';

test('compare adjacent periods, daily counts, open tools and measured units', { timeout: 60000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pc-trends-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  t.after(() => store.close());
  const dashboard = await startDashboard({ store, port: 0, dataLabel: 'Synthetic sample' });
  t.after(() => dashboard.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());

  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  const date = db.prepare('UPDATE reports SET created_at = ? WHERE id = ?');
  const tools = ['Search', 'Export', 'Browser', 'Indexer', '긴도구명'.repeat(23)];
  const series = [3,4,0,6,8,5,2,4,9,2,7,3,5,6,1,2,3,0,2,3,2,5,3,5,6,1,4,3];
  for (const [i,n] of series.entries()) {
    for (let j=0;j<n;j++) {
      const tool = tools[j === 8 ? 4 : (j+i)%4];
      const { id } = store.create({ tool, summary: 'Retry after timeout ' + (j+1), kind: 'failure' });
      date.run(new Date(Date.UTC(2026, 2, 28-i)).toISOString(), id);
      if ((i+j)%3 === 1) store.setStatus(id, 'reviewing');
      if ((i+j)%3 === 2) store.resolve(id, {
        completion_comment:'Handled timeout.', cause:'Reset', resolution:'Retry once', prevention:'Replay',
        impact:{status:'measured',condition:'Same inputs', evidence:'Synthetic replay',metrics:[
          { metric:'tool_calls', before:6, after: j===0?8:3, unit:'calls/task' },
          { metric:'tokens', before:1200, after: j===2?1550:910, unit:'tokens/run' },
          { metric:'duration', before:30, after:32, unit:'s' },
        ]},
      });
    }
  }
  db.close();
  const query = '?mode=trends&from=2026-03-15&to=2026-03-28';
  const url = dashboard.url + query;
  const total = series.slice(0,14).reduce((a,b)=>a+b,0);
  for (const width of [1440,390,320]) {
    const page = await browser.newPage({ viewport:{width,height:960},colorScheme:width===1440?'light':'dark',javaScriptEnabled:width!==320 });
    page.setDefaultTimeout(5000);
    await page.goto(url);
    assert.equal(await page.locator('.trend-day').count(),14);
    assert.equal(await page.locator('.currentCount').first().textContent(),String(total));
    assert.equal(await page.locator('.trend-effect').count(),3);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if (width === 390) {
      const strip = page.locator('.trend-scroll');
      assert.ok(await strip.evaluate(el => el.scrollLeft > 0));
      await strip.evaluate(el => { el.scrollLeft = 110; });
      store.create({tool:'Probe',kind:'missing',summary:'Outside the selected range'});
      await page.locator('[name=tool] option[value=Probe]').waitFor({state:'attached'});
      assert.equal(await strip.evaluate(el => el.scrollLeft),110);
      await strip.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    }
    if (process.env.PAPERCUTS_SCREENSHOTS && width!==320) await page.screenshot({fullPage:true,path:join(process.env.PAPERCUTS_SCREENSHOTS,'trends-'+width+'.png')});
    for (const selector of ['[data-day="2026-03-28"] .current-day','[data-day="2026-03-28"] .previous-day','a.tool-open','.trend-effect[data-metric=duration] a']) {
      const anchor = page.locator(selector).first();
      const expected = selector.includes('duration') ? store.trends({from:'2026-03-15',to:'2026-03-28'}).current.resolved :
        selector.includes('day') ? (selector.includes('current') ? 3 : 1) : Number(await anchor.textContent());
      await anchor.click();
      assert.equal(await page.locator('.report').count(), Math.min(expected,25),selector);
      if (selector==='a.tool-open') assert.equal(await page.locator('.report[data-status=resolved]').count(),0);
      await page.goto(url);
    }
    await page.getByText('← Earlier').click();
    assert.equal(new URL(page.url()).searchParams.get('from'),'2026-03-01');
    await page.getByText('Later →').click();
    assert.equal(new URL(page.url()).searchParams.get('to'),'2026-03-28');
    await page.close();
  }
  const json = await (await fetch(dashboard.url+'summary.json'+query)).json();
  assert.equal(json.trends.current.total,total);
  assert.equal(json.trends.previous.days.length,14);
  for (const q of ['from=0001-01-01','from=2025-01-01&to=2026-01-01','metric=bogus','unit=unknown','open=no']) {
    assert.equal((await fetch(dashboard.url+'?mode=trends&'+q)).status,400);
  }
});
