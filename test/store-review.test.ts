import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { isReportFilters, openStore, reviewQueues, type Status } from '../src/store.ts';

const sample = { tool: 'Editor', summary: 'Skipped input', kind: 'failure' } as const;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'pc-review-'));
  const store = openStore(dir);
  const other = openStore(dir);
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  t.after(() => {
    db.close();
    other.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, other, db };
}

test('review updates state and note together while retaining the completion and measured fix', t => {
  const { store, other } = setup(t);
  const { id } = store.create(sample);
  store.resolve(id, {
    completion_comment: 'done', cause: 'timeout', resolution: 'retry', prevention: 'test',
    impact: { status: 'measured', condition: 'same', evidence: 'replay',
      metrics: [{ metric: 'duration', unit: 's', before: 3, after: 1 }] },
  });
  const before = other.get(id)!;
  const change = { status: 'reviewing', human_note: '검토 필요' } as const;
  assert.equal(store.review(id, before, change), 'saved');
  const after = other.get(id)!;
  assert.deepEqual(after, { ...before, ...change, updated_at: after.updated_at });
  assert.equal(other.review(id, before, { status: 'new', human_note: 'stale' }), 'conflict');
  assert.deepEqual(store.get(id), after);
  assert.equal(other.review(id, after, { status: 'resolved', human_note: null }), 'saved');
  assert.deepEqual(store.get(id), { ...before, updated_at: store.get(id)!.updated_at });
  assert.equal(store.impactSummary().measuredToolCalls, 0);
  assert.equal(store.insights().measured, 1);
});

test('review detects each stale field independently, distinguishes missing and leaves failed writes untouched', t => {
  const { store, db, other } = setup(t);
  const before = store.create(sample);
  const change = { status: 'reviewing', human_note: 'follow up' } as const;
  const revision = store.revision();
  for (const patch of [{ updated_at: '2001-01-01T00:00:00.000Z' }, { status: 'resolved' }, { human_note: '' }] as const) {
    assert.equal(store.review(before.id, { ...before, ...patch }, change), 'conflict');
  }
  assert.equal(store.review('absent', before, change), 'missing');
  assert.equal(store.revision(), revision);
  db.exec("CREATE TRIGGER reject_review BEFORE UPDATE OF human_note ON reports BEGIN SELECT RAISE(ABORT, 'rejected'); END");
  assert.throws(() => store.review(before.id, before, change), /rejected/);
  assert.deepEqual(other.get(before.id), before);
  db.exec('DROP TRIGGER reject_review');
  assert.equal(other.review(before.id, before, change), 'saved');
});

test('queues count overlapping open reports at UTC day seven and ignore only the selected queue', t => {
  const { store, db } = setup(t);
  assert.deepEqual(store.queues(), { untriaged: 0, followup: 0, stale: 0 });
  const stamp = db.prepare(`UPDATE reports SET status = ?, human_note = ?,
    updated_at = date('now', ?) || 'T23:59:59.999Z' WHERE id = ?`);
  function add(status: Status, note: string | null, days: number, tool = 'Editor') {
    const { id } = store.create({ ...sample, tool });
    stamp.run(status, note, '-' + days + ' days', id);
    return id;
  }
  const old = add('new', null, 7);
  add('new', '   ', 6);
  add('reviewing', null, 6);
  add('reviewing', 'check', 7);
  add('new', 'check', 6);
  add('resolved', 'check', 8);
  add('new', null, 8, 'other');
  const counts = { untriaged: 2, followup: 2, stale: 2 };
  for (const queue of reviewQueues) {
    const filters = { tool: 'Editor', queue };
    assert.deepEqual(store.queues(filters), counts);
    assert.equal(store.aggregate(filters).total, counts[queue]);
    assert.equal(store.list(10, 0, undefined, undefined, filters).length, counts[queue]);
  }
  assert.deepEqual(store.queues({ q: 'check', queue: 'untriaged' }), { untriaged: 0, followup: 2, stale: 1 });
  assert.deepEqual(store.queues({ status: 'new', note: 'without' }), { untriaged: 3, followup: 0, stale: 2 });
  assert.equal(isReportFilters({ queue: 'constructor' }), false);
  assert.equal(store.review(old, store.get(old)!, { status: 'reviewing', human_note: 'check' }), 'saved');
  assert.deepEqual(store.queues({ tool: 'Editor' }), { untriaged: 1, followup: 3, stale: 1 });
});
