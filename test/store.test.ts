import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { isReportId, openStore } from '../src/store.ts';

const fix = { completion_comment: '재시도 제한 추가', cause: 'Timeout', resolution: 'Retried', prevention: 'Bound retries' };

function temporaryDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test('separate connections share reports and persisted review status', t => {
  const dir = temporaryDir(t);
  const writer = openStore(dir);
  try {
    const reader = openStore(dir);
    try {
      const report = writer.create({ tool: 'synthetic tool', kind: 'missing', summary: 'Synthetic input', details: 'Synthetic detail' });
      ok(isReportId(report.id));
      equal(report.status, 'new');
      equal(report.completion_comment, null);
      equal(report.completion_outcome, null);
      equal(reader.list()[0].id, report.id);
      equal(Object.hasOwn(reader.list()[0], 'details'), false);
      equal(reader.get(report.id)?.details, 'Synthetic detail');
      equal(reader.setStatus(report.id, 'resolved'), true);
      equal(writer.get(report.id)?.status, 'resolved');
      deepEqual(reader.list(1, 0, 'new'), []);
      equal(reader.list(1, 0, 'resolved')[0].id, report.id);
      deepEqual(reader.list(1, 1), []);
      throws(() => reader.list(101), RangeError);
    } finally {
      reader.close();
    }
  } finally {
    writer.close();
  }
  const reopened = openStore(dir);
  try { equal(reopened.list()[0].status, 'resolved'); } finally { reopened.close(); }
});

// Build the old schema independently of openStore so this exercises a real upgrade.
function legacyDatabase(dir: string, version: number) {
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  db.exec(`CREATE TABLE reports (
    id TEXT PRIMARY KEY, tool TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, details TEXT,
    status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX reports_recent ON reports(created_at DESC, id DESC);
  PRAGMA user_version = ${version};`);
  if (version >= 2) db.exec('CREATE INDEX reports_by_status ON reports(status, created_at DESC, id DESC)');
  if (version === 3) {
    db.exec(`ALTER TABLE reports ADD COLUMN cause TEXT;
      ALTER TABLE reports ADD COLUMN human_note TEXT;
      ALTER TABLE reports ADD COLUMN resolution TEXT;
      ALTER TABLE reports ADD COLUMN prevention TEXT;`);
  }
  return db;
}

const legacyInsert = 'INSERT INTO reports (id, tool, kind, summary, details, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';

for (const version of [1, 2, 3]) {
  void test(`v${version} migration preserves every report field and allows resolution after reopening`, t => {
    const dir = temporaryDir(t);
    const db = legacyDatabase(dir, version);
    t.after(() => db.close());
    const insert = db.prepare(legacyInsert);
    insert.run('one', 'fixture', 'other', 'Original', '세부 사항', 'reviewing', '2026-01-01', '2026-02-02');
    insert.run('two', 'fixture', 'missing', 'Second', null, 'resolved', '2026-01-03', '2026-02-03');
    if (version === 3) {
      db.exec("UPDATE reports SET human_note = '의견', cause = 'slow', resolution = 'cached', prevention = 'benchmark' WHERE id = 'two'");
    }
    const original = db.prepare('SELECT * FROM reports').all();

    const upgraded = openStore(dir);
    try {
      equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
      for (const row of original) {
        deepEqual({ ...upgraded.get(String(row.id)) }, {
          human_note: null, cause: null, resolution: null, prevention: null, ...row,
          completion_comment: null, completion_outcome: null,
        });
      }
      equal(upgraded.list(1, 0, 'reviewing')[0].id, 'one');
      equal(upgraded.setHumanNote('one', '한 줄 의견'), true);
      equal(upgraded.resolve('one', fix), true);
    } finally { upgraded.close(); }
    const reopened = openStore(dir);
    try {
      equal(reopened.get('one')?.status, 'resolved');
      equal(reopened.get('one')?.human_note, '한 줄 의견');
      equal(reopened.get('one')?.prevention, 'Bound retries');
      equal(reopened.get('one')?.completion_comment, fix.completion_comment);
      equal(reopened.get('one')?.completion_outcome, 'improved');
      equal(reopened.get('two')?.prevention, version === 3 ? 'benchmark' : null);
      equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
    } finally { reopened.close(); }
  });
}

void test('v3 with a comment column gains an outcome without inferring one from existing text', t => {
  const dir = temporaryDir(t);
  const db = legacyDatabase(dir, 3);
  t.after(() => db.close());
  db.exec('ALTER TABLE reports ADD COLUMN completion_comment TEXT');
  db.prepare(legacyInsert).run('one', 'fixture', 'other', 'Original', null, 'resolved', 'created', 'updated');
  db.exec("UPDATE reports SET completion_comment = 'Existing comment'");
  const store = openStore(dir);
  t.after(() => store.close());
  equal(store.get('one')?.completion_comment, 'Existing comment');
  equal(store.get('one')?.completion_outcome, null);
  equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
  throws(() => db.exec("UPDATE reports SET completion_outcome = 'unknown'"), /CHECK constraint failed/);
});

void test('repeated completions preserve human feedback and the last verified fix across status changes', t => {
  const store = openStore(temporaryDir(t));
  t.after(() => store.close());
  const report = store.create({ tool: 'fixture', kind: 'failure', summary: 'Timeout' });
  const { id } = report;
  const noChange = { completion_comment: '추가 조치가 필요하지 않음' };
  equal(store.resolve(id, noChange), true);
  equal(store.get(id)?.cause, null);
  for (const record of [fix, fix, noChange, noChange]) {
    equal(store.setStatus(id, 'reviewing'), true);
    equal(store.resolve(id, record), true);
    equal(store.setHumanNote(id, '의견'), true);
    const saved = store.get(id);
    deepEqual({ ...saved }, {
      ...report, ...fix, ...record, status: 'resolved', updated_at: saved?.updated_at, human_note: '의견',
      completion_outcome: record === fix ? 'improved' : 'no_change',
    });
    deepEqual(Object.keys(store.list()[0]), ['id', 'tool', 'kind', 'summary', 'status', 'created_at', 'updated_at']);
  }
});

void test('failed completion rolls back both updates and releases the transaction', t => {
  const dir = temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  t.after(() => db.close());
  const { id } = store.create({ tool: 'fixture', kind: 'other', summary: 'Original' });
  store.resolve(id, { completion_comment: 'Original comment' });
  store.setStatus(id, 'reviewing');
  const before = store.get(id);
  db.exec(`CREATE TRIGGER reject_improvement BEFORE UPDATE OF completion_outcome ON reports
    WHEN NEW.completion_outcome = 'improved'
    BEGIN SELECT RAISE(ABORT, 'test failure'); END;`);
  throws(() => store.resolve(id, fix), /test failure/);
  deepEqual(store.get(id), before);
  db.exec('DROP TRIGGER reject_improvement');
  equal(store.resolve('missing', fix), false);
  equal(store.resolve('missing', { completion_comment: 'None' }), false);
  equal(store.resolve(id, fix), true);
});

void test('running 0.4.0/0.5.0 statements work after upgrade and clear stale completion data only on resolution', t => {
  const dir = temporaryDir(t);
  const legacy = legacyDatabase(dir, 3);
  t.after(() => legacy.close());
  const insert = legacy.prepare(legacyInsert);
  const get = legacy.prepare('SELECT * FROM reports WHERE id = ?');
  const setStatus = legacy.prepare('UPDATE reports SET status = ?, updated_at = ? WHERE id = ?');
  const setNote = legacy.prepare('UPDATE reports SET human_note = ?, updated_at = ? WHERE id = ?');
  const resolve = legacy.prepare(`UPDATE reports SET status = 'resolved', cause = ?, resolution = ?, prevention = ?,
    updated_at = ? WHERE id = ?`);
  const store = openStore(dir);
  t.after(() => store.close());
  equal(legacy.prepare('PRAGMA user_version').get()?.user_version, 3);
  insert.run('one', 'fixture', 'other', 'Original', null, 'new', 'created', 'updated');
  equal(store.get('one')?.completion_comment, null);
  equal(store.get('one')?.completion_outcome, null);
  for (const sameFix of [false, true]) {
    store.resolve('one', fix);
    if (sameFix) store.resolve('one', { completion_comment: 'No further changes' });
    const before = store.get('one');
    setNote.run('Old client feedback', 'noted', 'one');
    setStatus.run('reviewing', 'reopened', 'one');
    deepEqual({ ...get.get('one') }, { ...before, human_note: 'Old client feedback', status: 'reviewing', updated_at: 'reopened' });
    const fields = sameFix ? fix : { cause: 'other', resolution: 'changed', prevention: 'new test' };
    equal(resolve.run(fields.cause, fields.resolution, fields.prevention, 'closed', 'one').changes, 1);
    deepEqual({ ...store.get('one') }, {
      ...before, ...fields, human_note: 'Old client feedback', status: 'resolved', updated_at: 'closed',
      completion_comment: null, completion_outcome: null,
    });
  }
});

void test('relative data directories are rejected', () => {
  throws(() => openStore('relative'), /absolute path/);
});
