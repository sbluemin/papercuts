import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  parseStoredImpact,
  summarizeImpact,
  validateImpact,
  type Impact,
  type ImpactInput,
  type ImpactSummary,
} from './impact.ts';

export const kinds = ['failure', 'inefficiency', 'confusing', 'missing', 'other'] as const;
export const statuses = ['new', 'reviewing', 'resolved'] as const;
export const completionOutcomes = ['improved', 'no_change'] as const;
export type Kind = typeof kinds[number];
export type Status = typeof statuses[number];
export type CompletionOutcome = typeof completionOutcomes[number];
export type ReportInput = { tool: string; kind: Kind; summary: string; details?: string };
type ReportSummary = { id: string; tool: string; kind: Kind; summary: string; status: Status; created_at: string; updated_at: string };

export type Resolution =
  | { completion_comment: string; cause: string; resolution: string; prevention: string; impact?: ImpactInput }
  | { completion_comment: string; cause?: undefined; resolution?: undefined; prevention?: undefined; impact?: undefined };
export type Report = ReportSummary & {
  details: string | null;
  human_note: string | null;
  completion_comment: string | null;
  completion_outcome: CompletionOutcome | null;
  cause: string | null;
  resolution: string | null;
  prevention: string | null;
  impact: Impact | null;
};

type RawReportRow = Omit<Report, 'impact'> & { impact_json: string | null };

const uuidPattern = /^PC-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isReportId = (value: string) => uuidPattern.test(value);
export const isStatus = (value: unknown): value is Status => statuses.some(s => s === value);

export function isKind(value: unknown): value is Kind {
  return kinds.some(kind => kind === value);
}

function toReport(row: RawReportRow | undefined): Report | undefined {
  if (!row) return undefined;
  const { impact_json, ...rest } = row;
  return { ...rest, impact: parseStoredImpact(impact_json) };
}

export function openStore(dir = process.env.PAPERCUTS_DATA_DIR ?? join(homedir(), '.papercuts')) {
  if (!isAbsolute(dir)) throw new Error('PAPERCUTS_DATA_DIR must be an absolute path');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (version === 0) {
      db.exec(`CREATE TABLE reports (
        id TEXT PRIMARY KEY, tool TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('failure','inefficiency','confusing','missing','other')),
        summary TEXT NOT NULL, details TEXT, status TEXT NOT NULL CHECK (status IN ('new','reviewing','resolved')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT; CREATE INDEX reports_recent ON reports(created_at DESC, id DESC);`);
    } else if (version !== 1 && version !== 2 && version !== 3) {
      throw new Error('Unsupported Papercuts database version');
    }
    if (version === 0 || version === 1) {
      db.exec('CREATE INDEX reports_by_status ON reports(status, created_at DESC, id DESC);');
    }
    if (version !== 3) {
      db.exec(`ALTER TABLE reports ADD COLUMN cause TEXT;
        ALTER TABLE reports ADD COLUMN human_note TEXT;
        ALTER TABLE reports ADD COLUMN resolution TEXT;
        ALTER TABLE reports ADD COLUMN prevention TEXT;
        PRAGMA user_version = 3;`);
    }
    // Keep version 3 readable by running 0.4.0 through 0.7.0 sessions.
    const columns = db.prepare('PRAGMA table_info(reports)').all().map(column => column.name);
    if (!columns.includes('completion_comment')) {
      db.exec('ALTER TABLE reports ADD COLUMN completion_comment TEXT;');
    }
    if (!columns.includes('completion_outcome')) {
      db.exec("ALTER TABLE reports ADD COLUMN completion_outcome TEXT CHECK (completion_outcome IN ('improved','no_change'));");
    }
    if (!columns.includes('impact_json')) {
      db.exec('ALTER TABLE reports ADD COLUMN impact_json TEXT;');
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS reports_clear_stale_completion
      AFTER UPDATE OF cause, resolution, prevention ON reports
      WHEN NEW.completion_comment IS NOT NULL OR NEW.completion_outcome IS NOT NULL
      BEGIN
        UPDATE reports SET completion_comment = NULL, completion_outcome = NULL WHERE id = NEW.id;
      END;`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS reports_clear_stale_impact
      AFTER UPDATE OF cause, resolution, prevention ON reports
      WHEN NEW.impact_json IS NOT NULL
      BEGIN
        UPDATE reports SET impact_json = NULL WHERE id = NEW.id;
      END;`);
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  const insert = db.prepare('INSERT INTO reports (id, tool, kind, summary, details, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const get = db.prepare(`SELECT id, tool, kind, summary, details, status, created_at, updated_at,
    human_note, completion_comment, completion_outcome, cause, resolution, prevention, impact_json FROM reports WHERE id = ?`);
  const columns = 'id, tool, kind, summary, status, created_at, updated_at';
  const order = 'ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?';
  const list = db.prepare(`SELECT ${columns} FROM reports ${order}`);
  const listByStatus = db.prepare(`SELECT ${columns} FROM reports WHERE status = ? ${order}`);
  const listByKind = db.prepare(`SELECT ${columns} FROM reports WHERE kind = ? ${order}`);
  const listByBoth = db.prepare(`SELECT ${columns} FROM reports WHERE status = ? AND kind = ? ${order}`);
  const counts = db.prepare('SELECT status, kind, count(*) AS total FROM reports GROUP BY status, kind');
  const resolvedImpact = db.prepare("SELECT status, completion_outcome, impact_json FROM reports WHERE status = 'resolved'");
  const resolvedImpactByKind = db.prepare("SELECT status, completion_outcome, impact_json FROM reports WHERE status = 'resolved' AND kind = ?");
  // data_version tracks other connections (including MCP); total_changes tracks this one.
  const revision = db.prepare('SELECT data_version, total_changes() AS local FROM pragma_data_version');
  const update = db.prepare('UPDATE reports SET status = ?, updated_at = ? WHERE id = ?');
  const updateNote = db.prepare('UPDATE reports SET human_note = ?, updated_at = ? WHERE id = ?');
  const resolveWithFix = db.prepare(`UPDATE reports SET status = 'resolved', cause = ?, resolution = ?, prevention = ?,
    updated_at = ? WHERE id = ?`);
  const setImprovement = db.prepare("UPDATE reports SET completion_comment = ?, completion_outcome = 'improved', impact_json = ? WHERE id = ?");
  const resolveWithoutFix = db.prepare(`UPDATE reports SET status = 'resolved', completion_comment = ?,
    completion_outcome = 'no_change', updated_at = ? WHERE id = ?`);
  return {
    revision(): string {
      const row = revision.get()!;
      return `${row.data_version}-${row.local}`;
    },
    create(input: ReportInput): Report {
      const timestamp = new Date().toISOString();
      const report: Report = {
        ...input, details: input.details ?? null, human_note: null, completion_comment: null, completion_outcome: null,
        cause: null, resolution: null, prevention: null, impact: null,
        id: `PC-${randomUUID()}`, status: 'new', created_at: timestamp, updated_at: timestamp,
      };
      insert.run(report.id, report.tool, report.kind, report.summary, report.details, report.status, timestamp, timestamp);
      return report;
    },
    list(limit = 50, offset = 0, status?: Status, kind?: Kind): ReportSummary[] {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) throw new RangeError('Invalid report page');
      if (status !== undefined && !isStatus(status)) throw new TypeError('Invalid report status');
      if (kind !== undefined && !isKind(kind)) throw new TypeError('Invalid report kind');
      if (status && kind) return listByBoth.all(status, kind, limit, offset) as ReportSummary[];
      if (status) return listByStatus.all(status, limit, offset) as ReportSummary[];
      if (kind) return listByKind.all(kind, limit, offset) as ReportSummary[];
      return list.all(limit, offset) as ReportSummary[];
    },
    counts() {
      return counts.all() as { status: Status; kind: Kind; total: number }[];
    },
    impactSummary(kind?: Kind): ImpactSummary {
      if (kind !== undefined && !isKind(kind)) throw new TypeError('Invalid report kind');
      const rows = (kind ? resolvedImpactByKind.all(kind) : resolvedImpact.all()) as Array<{
        status: string;
        completion_outcome: string | null;
        impact_json: string | null;
      }>;
      return summarizeImpact(rows.map(row => ({
        status: row.status,
        completion_outcome: row.completion_outcome,
        impact: parseStoredImpact(row.impact_json),
      })));
    },
    get(id: string): Report | undefined {
      return toReport(get.get(id) as RawReportRow | undefined);
    },
    setStatus(id: string, status: Status): boolean {
      if (!isStatus(status)) throw new TypeError('Invalid report status');
      return update.run(status, new Date().toISOString(), id).changes === 1;
    },
    setHumanNote(id: string, note: string | null): boolean {
      return updateNote.run(note, new Date().toISOString(), id).changes === 1;
    },
    resolve(id: string, record: Resolution): boolean {
      if (record.cause === undefined) {
        return resolveWithoutFix.run(record.completion_comment, new Date().toISOString(), id).changes === 1;
      }
      let impactJson: string | null = null;
      if (record.impact !== undefined) {
        const normalized = validateImpact(record.impact, { allowCategory: true });
        if (!normalized) throw new TypeError('Invalid impact record');
        impactJson = JSON.stringify(normalized);
      }
      // The legacy compatibility triggers clear completion and impact data on every fix update, even for identical text.
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = resolveWithFix.run(record.cause, record.resolution, record.prevention, new Date().toISOString(), id);
        if (result.changes !== 1) {
          db.exec('ROLLBACK');
          return false;
        }
        setImprovement.run(record.completion_comment, impactJson, id);
        db.exec('COMMIT');
        return true;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close(): void { db.close(); },
  };
}

export type Store = ReturnType<typeof openStore>;
