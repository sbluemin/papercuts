import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { ageGroups, openStore, reportSorts } from '../src/store.ts';

const report = { tool: 'cli', kind: 'missing', summary: 'flag %_ missing' } as const;
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-analysis-'));
  const store = openStore(dir);
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, db };
}

test('age groups include open reports at UTC calendar boundaries and drill down consistently', t => {
  const { db, store } = setup(t);
  const date = db.prepare("UPDATE reports SET created_at = date('now', ?) || 'T23:59:59.999Z' WHERE id = ?");
  const ids = [0, 6, 7, 29, 30, 89, 90, 365].map(days => {
    const { id } = store.create(report);
    date.run('-' + days + ' days', id);
    return id;
  });
  store.setStatus(ids[1], 'reviewing');
  store.setStatus(store.create(report).id, 'resolved');
  assert.deepEqual(store.insights().ages, { '0-6': 2, '7-29': 2, '30-89': 2, '90+': 2 });
  for (const [index, age] of ageGroups.entries()) {
    const filters = { age, q: '%_' };
    assert.deepEqual(store.list(10, 0, undefined, undefined, filters).map(r => r.id), ids.slice(index * 2, index * 2 + 2));
    assert.equal(store.aggregate(filters).total, 2);
    assert.equal(store.impactSummary(undefined, filters).resolvedTotal, 0);
    assert.equal(store.insights(filters).repeatGroups, 1);
  }
});

test('repeat groups count all exact matches before limiting, and exclude singletons after filters', t => {
  const { store } = setup(t);
  for (let i = 0; i < 12; i++) {
    for (let j = 0; j < 2; j++) store.create({ ...report, summary: String(i) });
  }
  for (let i = 0; i < 3; i++) store.create(report);
  store.create({ ...report, kind: 'other' });
  store.create({ ...report, tool: 'CLI' });
  store.create({ ...report, summary: report.summary + '!' });
  const { repeats, repeatGroups } = store.insights();
  assert.equal(repeatGroups, 13);
  assert.equal(repeats.length, 10);
  assert.deepEqual(repeats[0], { ...report, total: 3 });
  assert.equal(store.aggregate(report).total, 3);
  assert.equal(store.insights({ tool: 'CLI' }).repeatGroups, 0);
});

test('resolved outcomes, mixed metric directions, retained fixes, invalid legacy data and reopened cases', t => {
  const { store, db } = setup(t);
  const fix = { completion_comment: 'done', cause: 'cause', resolution: 'fixed', prevention: 'tested' };
  const { id } = store.create(report);
  store.resolve(id, { ...fix, impact: { status: 'measured', condition: 'same', evidence: 'suite', metrics: [
    { metric: 'tool_calls', unit: 'calls/run', before: 4, after: 1 },
    { metric: 'task_success_rate', unit: '%', before: 92, after: 85 },
    { metric: 'tokens', unit: 'tokens/run', before: 200, after: 300 },
  ] } });
  store.resolve(id, { completion_comment: 'no more changes' });
  const legacy = store.create(report);
  store.setStatus(legacy.id, 'resolved');
  db.prepare("UPDATE reports SET impact_json = 'invalid' WHERE id = ?").run(legacy.id);
  store.resolve(store.create(report).id, { ...fix, impact: { status: 'not_measured', reason: 'no baseline' } });
  store.create(report);
  const { outcomes, measured, worsened } = store.insights();
  assert.deepEqual(outcomes, { improved: 1, no_change: 1, unknown: 1 });
  assert.equal(measured, 1);
  assert.equal(worsened, 1);
  assert.equal(store.aggregate({ measurement: 'measured', outcome: 'no_change' }).total, 1);
  assert.equal(store.aggregate({ measurement: 'unmeasured' }).total, 2);
  assert.equal(store.aggregate({ outcome: 'unknown' }).total, 1);
  assert.equal(store.impactSummary(undefined, { measurement: 'worsened' }).measuredTokens, 1);
  store.setStatus(id, 'reviewing');
  assert.equal(store.insights().measured, 0);
  assert.equal(store.aggregate({ measurement: 'worsened' }).total, 0);
});

test('neighbors follow each filtered ordering including ties, both endpoints and out-of-scope IDs', t => {
  const { store, db } = setup(t);
  const hidden = store.create(report);
  store.setHumanNote(hidden.id, 'private');
  for (let i = 0; i < 5; i++) store.create(report);
  db.exec("UPDATE reports SET created_at = '2022-01-01T00:00:00.000Z'");
  for (const sort of reportSorts) {
    const filters = { sort, note: 'without' } as const;
    const ids = store.list(10, 0, undefined, undefined, filters).map(r => r.id);
    assert.equal(ids.length, 5);
    assert.equal(store.neighbors(hidden.id, filters), undefined);
    ids.forEach((id, i) => assert.deepEqual(store.neighbors(id, filters), {
      previous: ids[i - 1] ?? null, next: ids[i + 1] ?? null, position: i + 1, total: 5,
    }));
  }
});

test('tool and priority sorts retain filtered order across pages and neighbors', t => {
  const { store, db } = setup(t);
  const date = db.prepare('UPDATE reports SET created_at = ? WHERE id = ?');
  const ids = ['Zulu', 'alpha', 'Beta', 'alpha', 'Charlie'].map((tool, i) => {
    const { id } = store.create({ ...report, tool });
    date.run(`2025-01-0${i + 1}T00:00:00.000Z`, id);
    store.setHumanNote(id, i === 4 ? '검토 100XX' : '검토 100%_');
    return id;
  });
  store.setStatus(ids[0], 'resolved');
  store.setStatus(ids[1], 'reviewing');
  store.setStatus(ids[3], 'resolved');
  const q = '검토 100%_';
  assert.equal(store.aggregate({ q }).total, 4);
  for (const [sort, indices] of [['tool', [3, 1, 2, 0]], ['priority', [1, 2, 0, 3]]] as const) {
    const filters = { sort, q };
    const ordered = indices.map(i => ids[i]);
    const pages = [0, 2].flatMap(offset => store.list(2, offset, undefined, undefined, filters));
    assert.deepEqual(pages.map(row => row.id), ordered);
    assert.equal(store.neighbors(ordered[1], filters)?.next, ordered[2]);
  }
});
