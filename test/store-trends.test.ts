import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { ImpactMetricInput } from '../src/impact.ts';
import { isReportFilters, openStore } from '../src/store.ts';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pc-store-trends-'));
  const store = openStore(dir);
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const date = db.prepare('UPDATE reports SET created_at = ? WHERE id = ?');
  function add(day: string, tool: string, metrics?: ImpactMetricInput[]) {
    const { id } = store.create({ tool, kind: 'failure', summary: 'sample' });
    date.run(day.includes('T') ? day : day + 'T00:00:00.000Z', id);
    if (metrics) store.resolve(id, {
      completion_comment: 'done', cause: 'error', resolution: 'fixed', prevention: 'tests',
      impact: { status: 'measured', condition: 'same', evidence: 'replay', metrics },
    });
    return id;
  }
  return { store, db, add };
}

test('trend periods default to 14 UTC days, anchor to either endpoint and enforce range bounds', t => {
  const { store } = setup(t);
  const today = new Date().toISOString().slice(0, 10);
  const { current, previous } = store.trends();
  assert.ok([today, new Date().toISOString().slice(0, 10)].includes(current.to));
  assert.equal(current.days.length, 14);
  assert.equal(previous.days.length, 14);
  assert.deepEqual(store.trends({ from: '2023-12-25' }), store.trends({ to: '2024-01-07' }));
  const ninety = store.trends({ from: '2024-01-01', to: '2024-03-30' });
  assert.equal(ninety.current.days.length, 90);
  assert.equal(ninety.previous.days.length, 90);
  assert.equal(ninety.previous.to, '2023-12-31');
  assert.equal(store.trends({ to: '9999-12-31' }).current.from, '9999-12-18');
  assert.equal(store.trends({ from: '0001-01-02', to: '0001-01-02' }).previous.from, '0001-01-01');
  assert.throws(() => store.trends({ from: '0001-01-01' }), RangeError);
  assert.throws(() => store.trends({ from: '9999-12-31' }), RangeError);
  assert.throws(() => store.trends({ from: '2024-01-01', to: '2024-03-31' }), RangeError);
  assert.throws(() => store.trends({ from: '2024-03-01', to: '2024-02-29' }), TypeError);
});

test('comparison fills leap days, includes both endpoints and previous-only tools, and preserves filters', t => {
  const { store, add } = setup(t);
  add('2024-02-24', 'outside');
  add('2024-02-25', 'former');
  store.setStatus(add('2024-02-27T23:59:59.999Z', 'both'), 'resolved');
  store.setStatus(add('2024-02-28', 'both'), 'reviewing');
  add('2024-03-01', 'both');
  store.setStatus(add('2024-03-01T23:59:59.999Z', 'now'), 'resolved');
  add('2024-03-02', 'outside');
  const range = { from: '2024-02-28', to: '2024-03-01' };
  const { current, previous, tools } = store.trends(range);
  assert.deepEqual(current, { ...range, total: 3, open: 2, resolved: 1, days: [
    { day: '2024-02-28', total: 1 }, { day: '2024-02-29', total: 0 }, { day: '2024-03-01', total: 2 },
  ] });
  assert.deepEqual(previous, { from: '2024-02-25', to: '2024-02-27', total: 2, open: 1, resolved: 1, days: [
    { day: '2024-02-25', total: 1 }, { day: '2024-02-26', total: 0 }, { day: '2024-02-27', total: 1 },
  ] });
  assert.deepEqual(tools, [
    { tool: 'both', total: 2, open: 2, previous: 1, previousOpen: 0 },
    { tool: 'now', total: 1, open: 0, previous: 0, previousOpen: 0 },
    { tool: 'former', total: 0, open: 0, previous: 1, previousOpen: 1 },
  ]);
  const open = { ...range, open: 'yes', q: 'BOTH' } as const;
  assert.equal(store.trends(open).previous.total, 0);
  assert.equal(store.trends(open).current.total, store.aggregate(open).total);
  assert.equal(store.list(10, 0, undefined, undefined, open).length, 2);
  assert.equal(store.aggregate({ ...open, status: 'resolved' }).total, 0);
});

test('effects average only matching resolved samples, normalize ratio denominators and keep units separate', t => {
  const { store, add, db } = setup(t);
  const day = '2025-01-01';
  const range = { from: day, to: day };
  const duration = { metric: 'duration', unit: 's', before: 8, after: 4 } as const;
  const rate = { metric: 'task_success_rate', unit: 'ratio', denominator: 10, before: 5, after: 10 } as const;
  const first = add(day, 'A', [
    { ...duration, scope: 'one' }, { ...duration, scope: 'two', before: 2, after: 6 }, rate,
    { metric: 'misclassification_rate', unit: '%', before: 5, after: 4 },
  ]);
  add(day, 'B', [{ ...duration, before: 2, after: 2 }, { ...rate, denominator: 20, before: 15, after: 10 }]);
  add(day, 'C', [{ ...duration, unit: 'ms' }]);
  add('2024-12-31', 'A', [duration]);
  store.setStatus(add(day, 'reopened', [duration]), 'reviewing');
  db.prepare("UPDATE reports SET impact_json = 'malformed' WHERE id = ?").run(add(day, 'legacy', [duration]));
  const revision = store.revision();
  const { effects } = store.trends(range);
  assert.equal(effects.length, 4);
  assert.deepEqual(effects[0], { metric: 'duration', unit: 's', before: 4, after: 4, count: 3, improved: 1, worsened: 1 });
  assert.deepEqual(effects[1], { metric: 'task_success_rate', unit: 'ratio', before: 0.625, after: 0.75, count: 2, improved: 1, worsened: 1 });
  assert.equal(store.aggregate({ ...range, metric: 'task_success_rate', unit: '%' }).total, 0);
  assert.equal(store.aggregate({ ...range, metric: 'duration' }).total, 3);
  assert.equal(store.aggregate({ ...range, unit: 's' }).total, 2);
  const filters = { ...range, metric: 'duration', unit: 's' };
  assert.deepEqual(store.trends(filters).effects, [effects[0]]);
  assert.equal(store.trends(filters).previous.total, 1);
  assert.equal(store.neighbors(first, filters)?.total, 2);
  assert.equal(store.revision(), revision);
  for (const filter of [{ open: 'no' }, { metric: 'constructor' }, { unit: 'invalid' }, { metric: null }]) {
    assert.equal(isReportFilters(filter), false);
  }
});
