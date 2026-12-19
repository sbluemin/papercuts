import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isReportId, openStore } from '../src/store.ts';

void test('separate connections share reports and persisted review status', t => {
  const dir = mkdtempSync(join(tmpdir(), 'papercuts-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writer = openStore(dir);
  try {
    const reader = openStore(dir);
    try {
      const report = writer.create({ tool: 'synthetic tool', kind: 'missing', summary: 'Synthetic input', details: 'Synthetic detail' });
      ok(isReportId(report.id));
      equal(report.status, 'new');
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

for (const version of [1, 2]) {
  void test(`v${version} migration preserves every report field and allows resolution after reopening`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'papercuts-migration-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'reports.sqlite');
    const db = new DatabaseSync(path);
    // Build the old schema independently of openStore so this exercises a real upgrade.
    db.exec(`CREATE TABLE reports (
      id TEXT PRIMARY KEY, tool TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL, details TEXT,
      status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX reports_recent ON reports(created_at DESC, id DESC);
    PRAGMA user_version = ${version};`);
    if (version === 2) db.exec('CREATE INDEX reports_by_status ON reports(status, created_at DESC, id DESC)');
    const insert = db.prepare('INSERT INTO reports VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insert.run('one', 'fixture', 'other', 'Original', '세부 사항', 'reviewing', '2026-01-01', '2026-02-02');
    insert.run('two', 'fixture', 'missing', 'Second', null, 'resolved', '2026-01-03', '2026-02-03');
    const original = db.prepare('SELECT * FROM reports').all();
    db.close();

    const upgraded = openStore(dir);
    try {
      for (const row of original) {
        deepEqual({ ...upgraded.get(String(row.id)) }, { ...row, human_note: null, cause: null, resolution: null, prevention: null });
      }
      equal(upgraded.list(1, 0, 'reviewing')[0].id, 'one');
      equal(upgraded.setHumanNote('one', '한 줄 의견'), true);
      equal(upgraded.resolve('one', { cause: 'Timeout', resolution: 'Retried', prevention: 'Bound retries' }), true);
    } finally { upgraded.close(); }
    const reopened = openStore(dir);
    try {
      equal(reopened.get('one')?.status, 'resolved');
      equal(reopened.get('one')?.human_note, '한 줄 의견');
      equal(reopened.get('one')?.prevention, 'Bound retries');
      equal(reopened.get('two')?.prevention, null);
    } finally { reopened.close(); }
  });
}

void test('relative data directories are rejected', () => {
  throws(() => openStore('relative'), /absolute path/);
});
