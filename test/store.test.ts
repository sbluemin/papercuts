import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { ImpactMetricInput, TokenUnit, ToolCallUnit } from '../src/impact.ts';
import { summarizeImpact, validateImpact } from '../src/impact.ts';
import { isReportId, openStore } from '../src/store.ts';

function calls(before: number, after: number, unit: ToolCallUnit = 'calls/task'): ImpactMetricInput {
  return { category: 'efficiency', metric: 'tool_calls', before, after, unit };
}

function tokens(before: number, after: number, unit: TokenUnit = 'tokens/run'): ImpactMetricInput {
  return { category: 'cost', metric: 'tokens', before, after, unit };
}

function measured(...metrics: ImpactMetricInput[]) {
  return { status: 'measured' as const, condition: 'Same inputs and settings', evidence: 'Regression suite', metrics };
}

const fix = {
  completion_comment: '재시도 제한 추가', cause: 'Timeout', resolution: 'Retried', prevention: 'Bound retries',
  impact: measured(calls(8, 2)),
};
const notMeasured = { status: 'not_measured', reason: 'Baseline unavailable' } as const;
const fixture = { tool: 'fixture', kind: 'failure', summary: 'Timeout' } as const;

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
      equal(report.impact, null);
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
function legacyDatabase(dir: string, version: number, extra?: 'comment' | '0.7') {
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
  if (extra) db.exec('ALTER TABLE reports ADD COLUMN completion_comment TEXT');
  if (extra === '0.7') {
    db.exec(`ALTER TABLE reports ADD COLUMN completion_outcome TEXT CHECK (completion_outcome IN ('improved','no_change'));
      CREATE TRIGGER reports_clear_stale_completion AFTER UPDATE OF cause, resolution, prevention ON reports
      WHEN NEW.completion_comment IS NOT NULL OR NEW.completion_outcome IS NOT NULL
      BEGIN
        UPDATE reports SET completion_comment = NULL, completion_outcome = NULL WHERE id = NEW.id;
      END;`);
  }
  return db;
}

const legacyInsert = 'INSERT INTO reports (id, tool, kind, summary, details, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';

for (const [version, extra] of [[1], [2], [3], [3, 'comment'], [3, '0.7']] as const) {
  void test(`v${version}${extra ? ' with ' + extra : ''} migration preserves every field without inferring impact`, t => {
    const dir = temporaryDir(t);
    const db = legacyDatabase(dir, version, extra);
    t.after(() => db.close());
    const insert = db.prepare(legacyInsert);
    insert.run('one', 'fixture', 'other', 'Original', '세부 사항', 'reviewing', '2026-01-01', '2026-02-02');
    insert.run('two', 'fixture', 'missing', 'Second', null, 'resolved', '2026-01-03', '2026-02-03');
    if (version === 3) {
      db.exec("UPDATE reports SET human_note = '의견', cause = 'slow', resolution = 'cached', prevention = 'benchmark' WHERE id = 'two'");
    }
    if (extra) db.exec("UPDATE reports SET completion_comment = 'Calls dropped from 8 to 2' WHERE id = 'two'");
    if (extra === '0.7') {
      db.exec("UPDATE reports SET completion_outcome = 'improved' WHERE id = 'two'");
      db.exec("UPDATE reports SET completion_comment = 'No further changes', completion_outcome = 'no_change' WHERE id = 'one'");
    }
    const original = db.prepare('SELECT * FROM reports').all();

    const upgraded = openStore(dir);
    try {
      equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
      for (const row of original) {
        deepEqual({ ...upgraded.get(String(row.id)) }, {
          human_note: null, cause: null, resolution: null, prevention: null,
          completion_comment: null, completion_outcome: null, impact: null, ...row,
        });
      }
      equal(upgraded.impactSummary().unrecorded, 1);
      deepEqual(upgraded.impactSummary().toolCallsByUnit, []);
      deepEqual(upgraded.impactSummary().tokensByUnit, []);
      throws(() => db.exec("UPDATE reports SET completion_outcome = 'unknown'"), /CHECK constraint failed/);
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
      deepEqual(reopened.get('one')?.impact, fix.impact);
      equal(reopened.get('two')?.prevention, version === 3 ? 'benchmark' : null);
      equal(reopened.get('two')?.impact, null);
      equal(db.prepare('PRAGMA user_version').get()?.user_version, 3);
    } finally { reopened.close(); }
  });
}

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
  store.resolve(id, { ...fix, completion_comment: 'Original comment', cause: 'Original cause', impact: measured(calls(5, 3)) });
  store.setStatus(id, 'reviewing');
  const before = store.get(id);
  deepEqual(before?.impact, measured(calls(5, 3)));
  db.exec(`CREATE TRIGGER reject_improvement BEFORE UPDATE OF completion_outcome ON reports
    WHEN NEW.completion_outcome = 'improved'
    BEGIN SELECT RAISE(ABORT, 'test failure'); END;`);
  throws(() => store.resolve(id, fix), /test failure/);
  deepEqual(store.get(id), before);
  db.exec('DROP TRIGGER reject_improvement');
  equal(store.resolve('missing', fix), false);
  equal(store.resolve('missing', { completion_comment: 'None' }), false);
  equal(store.resolve(id, fix), true);
  deepEqual(store.get(id)?.impact, fix.impact);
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
    const { impact, ...before } = store.get('one')!;
    deepEqual(impact, fix.impact);
    setNote.run('Old client feedback', 'noted', 'one');
    setStatus.run('reviewing', 'reopened', 'one');
    deepEqual({ ...get.get('one') }, {
      ...before, impact_json: JSON.stringify(impact), human_note: 'Old client feedback', status: 'reviewing', updated_at: 'reopened',
    });
    const fields = sameFix ? fix : { cause: 'other', resolution: 'changed', prevention: 'new test' };
    equal(resolve.run(fields.cause, fields.resolution, fields.prevention, 'closed', 'one').changes, 1);
    deepEqual({ ...store.get('one') }, {
      ...before, ...fields, human_note: 'Old client feedback', status: 'resolved', updated_at: 'closed',
      completion_comment: null, completion_outcome: null, impact: null,
    });
    equal(get.get('one')?.impact_json, null);
  }
});

void test('relative data directories are rejected', () => {
  throws(() => openStore('relative'), /absolute path/);
});

void test('running 0.6/0.7 statements retain impact on no_change and clear it on every replacement fix', t => {
  const dir = temporaryDir(t);
  const legacy = legacyDatabase(dir, 3, '0.7');
  t.after(() => legacy.close());
  const noChange = legacy.prepare(`UPDATE reports SET status = 'resolved', completion_comment = ?,
    completion_outcome = 'no_change', updated_at = ? WHERE id = ?`);
  const resolve = legacy.prepare(`UPDATE reports SET status = 'resolved', cause = ?, resolution = ?, prevention = ?,
    updated_at = ? WHERE id = ?`);
  const setImprovement = legacy.prepare("UPDATE reports SET completion_comment = ?, completion_outcome = 'improved' WHERE id = ?");
  const store = openStore(dir);
  t.after(() => store.close());
  const { id } = store.create(fixture);
  for (const cause of ['Different cause', fix.cause]) {
    store.resolve(id, fix);
    store.setStatus(id, 'reviewing');
    noChange.run('Rechecked', 'closed', id);
    deepEqual(store.get(id)?.impact, fix.impact);
    equal(store.get(id)?.completion_outcome, 'no_change');
    legacy.exec('BEGIN IMMEDIATE');
    resolve.run(cause, fix.resolution, fix.prevention, 'updated', id);
    setImprovement.run('Fixed again', id);
    legacy.exec('COMMIT');
    equal(legacy.prepare('SELECT impact_json FROM reports WHERE id = ?').get(id)?.impact_json, null);
    const saved = store.get(id)!;
    equal(saved.cause, cause);
    equal(saved.completion_comment, 'Fixed again');
    equal(saved.completion_outcome, 'improved');
    equal(saved.impact, null);
    equal(store.impactSummary().unrecorded, 1);
  }
});

void test('malformed impact_json reads as null and does not affect valid measurements', t => {
  const dir = temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  t.after(() => db.close());
  store.resolve(store.create(fixture).id, fix);
  const valid = store.impactSummary();
  const { id } = store.create(fixture);
  store.resolve(id, fix);
  const corrupt = db.prepare('UPDATE reports SET impact_json = ? WHERE id = ?');
  for (const value of [
    '{', 'null', '[]', '{}', '{"status":"not_measured"}', JSON.stringify(measured()),
    JSON.stringify(measured({ ...calls(2, 1), category: 'cost' })),
    JSON.stringify(measured({ ...calls(2, 1), unit: 'ms' })),
    JSON.stringify(measured(calls(-1, 2))),
  ]) {
    corrupt.run(value, id);
    equal(store.get(id)?.impact, null);
    deepEqual(store.impactSummary(), { ...valid, resolvedTotal: 2, unrecorded: 1 });
  }
});

void test('store rejects invalid numeric measurements before touching a previous fix', t => {
  const store = openStore(temporaryDir(t));
  t.after(() => store.close());
  const { id } = store.create(fixture);
  store.resolve(id, fix);
  const before = store.get(id);
  const revision = store.revision();
  for (const value of [NaN, Infinity, -Infinity, -0.01, 1_000_000_001]) {
    for (const metric of [calls(value, 2), calls(1, value)]) {
      throws(() => store.resolve(id, { ...fix, impact: measured(metric) }), /^TypeError: Invalid impact record$/);
    }
  }
  equal(store.revision(), revision);
  deepEqual(store.get(id), before);
});

void test('legacy, unmeasured, scoped accuracy and no-change reports contribute no tool-call measurements', t => {
  const store = openStore(temporaryDir(t));
  t.after(() => store.close());
  const rate = { metric: 'misclassification_rate', category: 'accuracy', unit: 'ratio', after: 0 } as const;
  const accuracy = measured(
    { ...rate, scope: 'Busy tab switch classified as loading', before: 6, denominator: 6 },
    { ...rate, scope: 'Normal HTTP tab creation classified as restricted', before: 0, denominator: 16 },
  );
  const { id } = store.create(fixture);
  store.resolve(id, { ...fix, impact: accuracy });
  deepEqual(store.get(id)?.impact, accuracy);
  store.resolve(store.create(fixture).id, { ...fix, impact: undefined });
  store.resolve(store.create(fixture).id, { ...fix, impact: notMeasured });
  store.resolve(store.create(fixture).id, { completion_comment: 'Already working' });
  deepEqual(store.impactSummary(), {
    resolvedTotal: 4, measuredToolCalls: 0, measuredTokens: 0, measuredOtherOnly: 1, notMeasured: 1,
    noChangeOnly: 1, unrecorded: 1, toolCallsByUnit: [], tokensByUnit: [],
  });
});

for (const [before, after, direction, percentChange] of [
  [8, 2, 'reduced', -75],
  [4, 4, 'unchanged', 0],
  [2, 5, 'increased', 150],
  [0, 5, 'increased', null],
  [0, 0, 'unchanged', null],
  [10_000, 9_999, 'reduced', -0.01],
  [1_000_000_000, 999_999_999, 'reduced', -1e-7],
  [12, 5, 'reduced', -58.3333333333],
] as const) {
  void test(`tool calls ${before} to ${after} are ${direction} with percent change ${percentChange}`, t => {
    const store = openStore(temporaryDir(t));
    t.after(() => store.close());
    store.resolve(store.create(fixture).id, { ...fix, impact: measured(calls(before, after)) });
    deepEqual(store.impactSummary(), {
      resolvedTotal: 1, measuredToolCalls: 1, measuredTokens: 0, measuredOtherOnly: 0, notMeasured: 0, noChangeOnly: 0, unrecorded: 0,
      toolCallsByUnit: [{
        unit: 'calls/task', reportCount: 1, measurementCount: 1,
        beforeTotal: before, afterTotal: after, netDelta: after - before, savedTotal: before - after,
        direction, percentChange, reducedMeasurements: Number(after < before),
        unchangedMeasurements: Number(after === before), increasedMeasurements: Number(after > before),
      }],
      tokensByUnit: [],
    });
  });
}

void test('summaries separate units, count distinct reports and retain opposing changes when totals cancel', t => {
  const store = openStore(temporaryDir(t));
  t.after(() => store.close());
  store.resolve(store.create(fixture).id, { ...fix, impact: measured(calls(6, 2)) });
  const { id } = store.create({ ...fixture, kind: 'other' });
  store.resolve(id, { ...fix, impact: measured(
    { ...calls(1, 5), scope: 'Task' },
    { ...calls(30, 20, 'calls/run'), scope: 'Cold run' },
    { ...calls(10, 10, 'calls/run'), scope: 'Warm run' },
    { metric: 'retries', before: 1, after: 0, unit: 'retries/run' },
  ) });
  const summary = store.impactSummary();
  equal(summary.resolvedTotal, 2);
  equal(summary.measuredToolCalls, 2);
  deepEqual(summary.toolCallsByUnit, [
    {
      unit: 'calls/task', reportCount: 2, measurementCount: 2, beforeTotal: 7, afterTotal: 7,
      netDelta: 0, savedTotal: 0, direction: 'unchanged', percentChange: 0,
      reducedMeasurements: 1, unchangedMeasurements: 0, increasedMeasurements: 1,
    },
    {
      unit: 'calls/run', reportCount: 1, measurementCount: 2, beforeTotal: 40, afterTotal: 30,
      netDelta: -10, savedTotal: 10, direction: 'reduced', percentChange: -25,
      reducedMeasurements: 1, unchangedMeasurements: 1, increasedMeasurements: 0,
    },
  ]);
  equal(store.impactSummary('failure').toolCallsByUnit.length, 1);
  equal(store.impactSummary('failure').toolCallsByUnit[0].savedTotal, 4);
  equal(store.impactSummary('other').toolCallsByUnit[0].savedTotal, -4);
  equal(store.impactSummary('missing').resolvedTotal, 0);
});

void test('reopening excludes prior impact until reclosed, then a new fix replaces it', t => {
  const store = openStore(temporaryDir(t));
  t.after(() => store.close());
  const { id } = store.create(fixture);
  const empty = store.impactSummary();
  store.resolve(id, fix);
  const previous = store.impactSummary();
  equal(previous.measuredToolCalls, 1);
  for (const status of ['new', 'reviewing'] as const) {
    store.setStatus(id, status);
    store.setHumanNote(id, 'Check again');
    deepEqual(store.get(id)?.impact, fix.impact);
    deepEqual(store.impactSummary(), empty);
    store.resolve(id, { completion_comment: 'No further changes' });
    equal(store.get(id)?.completion_outcome, 'no_change');
    deepEqual(store.get(id)?.impact, fix.impact);
    deepEqual(store.impactSummary(), previous);
  }
  store.resolve(id, { ...fix, resolution: 'Different fix', impact: notMeasured });
  deepEqual(store.get(id)?.impact, notMeasured);
  deepEqual(store.impactSummary(), { ...empty, resolvedTotal: 1, notMeasured: 1 });
});

void test('fractional precision keeps valid 4-decimal deltas exact, rejects >4 decimals, and guards extreme ratio overflow', () => {
  const valid = validateImpact({
    status: 'measured',
    condition: 'Same fixture',
    evidence: 'Replay log',
    metrics: [{ metric: 'tool_calls', before: 1, after: 0.999, unit: 'calls/task' }],
  });
  ok(valid && valid.status === 'measured');
  const summary = summarizeImpact([{ status: 'resolved', completion_outcome: 'improved', impact: valid }]);
  equal(summary.toolCallsByUnit[0].direction, 'reduced');
  equal(summary.toolCallsByUnit[0].savedTotal, 0.001);
  equal(summary.toolCallsByUnit[0].percentChange, -0.1);

  for (const bad of [0.99999, 0.9999999, 1e-7, 1e-310]) {
    equal(validateImpact({
      status: 'measured',
      condition: 'Same fixture',
      evidence: 'Replay log',
      metrics: [{ metric: 'tool_calls', before: 1, after: bad, unit: 'calls/task' }],
    }), undefined);
  }

  // Defensive guard even if summarizeImpact is called directly with subnormal values.
  const overflow = summarizeImpact([{
    status: 'resolved',
    completion_outcome: 'improved',
    impact: {
      status: 'measured',
      condition: 'Direct call',
      evidence: 'Unit test',
      metrics: [{ category: 'efficiency', metric: 'tool_calls', before: 1e-310, after: 1, unit: 'calls/task' }],
    },
  }]);
  equal(overflow.toolCallsByUnit[0].percentChange, null);
});

void test('token summaries keep units separate, exclude context_size tokens, and report increases honestly', t => {
  const store = openStore(temporaryDir(t));
  t.after(() => store.close());

  // Hand-off regression: output tokens increased while tool calls dropped.
  store.resolve(store.create({ ...fixture, kind: 'confusing' }).id, {
    ...fix,
    impact: measured(calls(2, 1, 'calls/run'), tokens(2267.33, 3182.67, 'tokens/run')),
  });
  // Plan error feedback: output tokens dropped while tool calls stayed equal.
  store.resolve(store.create({ ...fixture, kind: 'inefficiency' }).id, {
    ...fix,
    impact: measured(tokens(11245.67, 6279.33, 'tokens/run'), calls(2, 2, 'calls/run')),
  });
  // Tokens only (plus context_size bytes): counted in measuredTokens, not measuredOtherOnly.
  store.resolve(store.create({ ...fixture, kind: 'confusing' }).id, {
    ...fix,
    impact: measured(
      { category: 'cost', metric: 'context_size', before: 3716, after: 3452, unit: 'bytes' },
      tokens(16619, 16173, 'tokens/run'),
    ),
  });
  // Separate tokens/task unit with two scopes on one report.
  store.resolve(store.create({ ...fixture, kind: 'inefficiency' }).id, {
    ...fix,
    impact: measured(
      { ...tokens(5000, 3500, 'tokens/task'), scope: 'planning' },
      { ...tokens(1000, 1500, 'tokens/task'), scope: 'verification' },
    ),
  });
  // context_size measured in 'tokens' must never mix into tokensByUnit.
  store.resolve(store.create({ ...fixture, kind: 'other' }).id, {
    ...fix,
    impact: measured({ category: 'cost', metric: 'context_size', before: 10000, after: 4000, unit: 'tokens' }),
  });
  // Zero-baseline tokens increase on missing kind.
  const zeroBaseline = store.create({ ...fixture, kind: 'missing' });
  store.resolve(zeroBaseline.id, { ...fix, impact: measured(tokens(0, 500, 'tokens/task')) });
  // Not measured report must never contribute 0.
  store.resolve(store.create({ ...fixture, kind: 'failure' }).id, { ...fix, impact: notMeasured });

  const all = store.impactSummary();
  equal(all.resolvedTotal, 7);
  equal(all.measuredToolCalls, 2);
  equal(all.measuredTokens, 5);
  equal(all.measuredOtherOnly, 1);
  equal(all.notMeasured, 1);
  deepEqual(all.tokensByUnit, [
    {
      unit: 'tokens/task', reportCount: 2, measurementCount: 3,
      beforeTotal: 6000, afterTotal: 5500, netDelta: -500, savedTotal: 500,
      direction: 'reduced', percentChange: -8.33333333333,
      reducedMeasurements: 1, unchangedMeasurements: 0, increasedMeasurements: 2,
    },
    {
      unit: 'tokens/run', reportCount: 3, measurementCount: 3,
      beforeTotal: 30132, afterTotal: 25635, netDelta: -4497, savedTotal: 4497,
      direction: 'reduced', percentChange: -14.9243329351,
      reducedMeasurements: 2, unchangedMeasurements: 0, increasedMeasurements: 1,
    },
  ]);

  // Filtering to confusing reveals the honest net increase (+469.34 tokens/run).
  const confusing = store.impactSummary('confusing');
  equal(confusing.measuredTokens, 2);
  equal(confusing.measuredToolCalls, 1);
  deepEqual(confusing.tokensByUnit, [{
    unit: 'tokens/run', reportCount: 2, measurementCount: 2,
    beforeTotal: 18886.33, afterTotal: 19355.67, netDelta: 469.34, savedTotal: -469.34,
    direction: 'increased', percentChange: 2.48507783143,
    reducedMeasurements: 1, unchangedMeasurements: 0, increasedMeasurements: 1,
  }]);

  // Zero-baseline keeps percentChange null rather than Infinity/NaN.
  const missing = store.impactSummary('missing');
  equal(missing.tokensByUnit[0].direction, 'increased');
  equal(missing.tokensByUnit[0].percentChange, null);

  // context_size(tokens) alone produces empty tokensByUnit (unmeasured, not 0).
  const other = store.impactSummary('other');
  equal(other.measuredTokens, 0);
  equal(other.measuredOtherOnly, 1);
  deepEqual(other.tokensByUnit, []);

  // Reopening excludes its token measurements until resolved again.
  store.setStatus(zeroBaseline.id, 'reviewing');
  equal(store.impactSummary('missing').resolvedTotal, 0);
  deepEqual(store.impactSummary('missing').tokensByUnit, []);
});

void test('explorer filters share inclusive UTC bounds, stable pages and unpaginated distributions', t => {
  const dir = temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const first = store.create({ ...fixture, summary: '한글 50%_done', details: 'Private details' });
  const last = store.create({ ...fixture, summary: '한글' });
  const after = store.create({ ...fixture, tool: 'another', summary: '한글' });
  store.setHumanNote(first.id, 'Private note');
  store.resolve(first.id, fix);
  store.resolve(after.id, fix);
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  try {
    const date = db.prepare('UPDATE reports SET created_at = ?, updated_at = ? WHERE id = ?');
    date.run('2024-02-29T00:00:00.000Z', '2024-03-02T00:00:00.000Z', first.id);
    date.run('2024-02-29T23:59:59.999Z', '2024-02-29T23:59:59.999Z', last.id);
    date.run('2024-03-01T00:00:00.000Z', '2024-03-01T00:00:00.000Z', after.id);
  } finally {
    db.close();
  }
  const day = { from: '2024-02-29', to: '2024-02-29', q: '한글' };
  deepEqual(store.tools(), ['another', 'fixture']);
  deepEqual(store.list(10, 0, undefined, undefined, day).map(r => r.id), [last.id, first.id]);
  equal(store.list(1, 1, undefined, undefined, { ...day, sort: 'oldest' })[0].id, last.id);
  equal(store.list(1, 0, undefined, undefined, { sort: 'updated' })[0].id, first.id);
  equal(store.list(1, 0, 'resolved', 'failure', { ...day, tool: 'fixture' })[0].id, first.id);
  deepEqual(store.aggregate(day), {
    total: 2, days: [{ day: day.from, total: 2 }], tools: [{ tool: 'fixture', total: 2 }],
    statuses: [{ status: 'new', total: 1 }, { status: 'resolved', total: 1 }],
  });
  deepEqual(store.aggregate().tools, [{ tool: 'fixture', total: 2 }, { tool: 'another', total: 1 }]);
  deepEqual(store.aggregate({ from: '2024-03-01' }).days, [{ day: '2024-03-01', total: 1 }]);
  deepEqual(store.counts({ ...day, status: 'new', kind: 'failure' }).map(row => ({ ...row })), [{ status: 'new', kind: 'failure', total: 1 }]);
  equal(store.impactSummary('failure', day).measuredToolCalls, 1);
  equal(store.impactSummary(undefined, { status: 'new' }).resolvedTotal, 0);
  equal(store.aggregate({ q: '%_DONE' }).total, 1);
  equal(store.aggregate({ q: first.id.toUpperCase() }).total, 1);
  equal(store.aggregate({ q: ' FIXT ' }).total, 2);
  equal(store.aggregate({ tool: 'FIXTURE' }).total, 0);
  for (const q of ['private NOTE', first.id.slice(0, 16).toLowerCase(), first.id.slice(3, 16).toUpperCase()]) {
    deepEqual(store.list(10, 0, undefined, undefined, { q }).map(r => r.id), [first.id]);
    equal(store.impactSummary(undefined, { q }).resolvedTotal, 1);
  }
  for (const q of ['Private details', fix.cause, fix.resolution, fix.prevention, fix.completion_comment, "' OR 1=1 --"]) {
    deepEqual(store.aggregate({ q }), { total: 0, days: [], tools: [], statuses: [] });
  }
  throws(() => store.counts({ from: '2023-02-29' }), TypeError);
  throws(() => store.list(1, 0, undefined, undefined, { sort: 'constructor' as never }), TypeError);
});
