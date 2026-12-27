import { snapshot, issueIndex, type History } from './issues.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  allImpactUnits,
  impactMetrics,
  metricTrend,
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
export const reportSorts = ['newest', 'oldest', 'updated', 'tool', 'priority'] as const;
export const ageGroups = ['0-6', '7-29', '30-89', '90+'] as const;
export const outcomeGroups = [...completionOutcomes, 'unknown'] as const;
export const measurements = ['measured', 'unmeasured', 'worsened'] as const;
export const noteFilters = ['with', 'without'] as const;
export const reviewQueues = ['untriaged', 'followup', 'stale'] as const;
export type ReportFilters = {
  queue?: typeof reviewQueues[number];
  open?: 'yes';
  metric?: string;
  unit?: string;
  age?: typeof ageGroups[number];
  outcome?: typeof outcomeGroups[number];
  measurement?: typeof measurements[number];
  note?: typeof noteFilters[number];
  summary?: string;
  q?: string;
  tool?: string;
  from?: string;
  to?: string;
  sort?: typeof reportSorts[number];
  status?: Status;
  kind?: Kind;
};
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

export function isReportDay(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const isReportSort = (value: unknown): value is typeof reportSorts[number] =>
  reportSorts.some(sort => sort === value);

function validText(value: unknown, max: number) {
  return typeof value === 'string' && value.trim().length > 0 && value.isWellFormed() &&
    !value.includes('\0') && [...value].length <= max;
}

export function isReportFilters(value: Record<string, unknown>): value is ReportFilters {
  const { status, kind, sort, from, to, q, tool } = value;
  const { age, outcome, measurement, note, summary } = value;
  const { open, metric, unit, queue } = value;
  return (queue === undefined || reviewQueues.some(key => key === queue)) &&
    (open === undefined || open === 'yes') &&
    (metric === undefined || impactMetrics.some(key => key === metric)) &&
    (unit === undefined || allImpactUnits.some(key => key === unit)) &&
    (age === undefined || ageGroups.some(key => key === age)) &&
    (outcome === undefined || outcomeGroups.some(key => key === outcome)) &&
    (measurement === undefined || measurements.some(key => key === measurement)) &&
    (note === undefined || noteFilters.some(key => key === note)) &&
    (summary === undefined || validText(summary, 200)) &&
    (status === undefined || isStatus(status)) && (kind === undefined || isKind(kind)) &&
    (sort === undefined || isReportSort(sort)) &&
    (from === undefined || isReportDay(from)) && (to === undefined || isReportDay(to)) &&
    (from === undefined || to === undefined || from <= to) &&
    (q === undefined || validText(q, 200)) && (tool === undefined || validText(tool, 120));
}

// UTC calendar days keep list membership stable until the next midnight.
const ageBucket = `CASE
  WHEN created_at >= date('now', '-6 days') THEN '0-6'
  WHEN created_at >= date('now', '-29 days') THEN '7-29'
  WHEN created_at >= date('now', '-89 days') THEN '30-89'
  ELSE '90+' END`;

const hasNote = "coalesce(trim(human_note), '') <> ''";
const queueConditions = {
  untriaged: `status = 'new' AND NOT (${hasNote})`,
  followup: `status <> 'resolved' AND ${hasNote}`,
  stale: "status <> 'resolved' AND updated_at < date('now', '-6 days')",
};

function reportWhere(filters: ReportFilters, status?: Status, kind?: Kind) {
  if (status !== undefined && !isStatus(status)) throw new TypeError('Invalid report status');
  if (kind !== undefined && !isKind(kind)) throw new TypeError('Invalid report kind');
  if (!isReportFilters(filters)) throw new TypeError('Invalid report filters');
  const clauses: string[] = [];
  const params: string[] = [];
  function add(clause: string, ...values: string[]) {
    clauses.push(clause);
    params.push(...values);
  }
  if (status) add('status = ?', status);
  if (kind) add('kind = ?', kind);
  if (filters.status && filters.status !== status) add('status = ?', filters.status);
  if (filters.kind && filters.kind !== kind) add('kind = ?', filters.kind);
  if (filters.tool) add('tool = ?', filters.tool.trim());
  if (filters.summary) add('summary = ?', filters.summary.trim());
  if (filters.note) add(filters.note === 'with' ? hasNote : `NOT (${hasNote})`);
  if (filters.queue) add(queueConditions[filters.queue]);
  if (filters.open) add("status <> 'resolved'");
  if (filters.metric || filters.unit) {
    add("status = 'resolved' AND has_metric(impact_json, ?, ?)", filters.metric ?? '', filters.unit ?? '');
  }
  if (filters.age) add(`status <> 'resolved' AND ${ageBucket} = ?`, filters.age);
  if (filters.outcome) add("status = 'resolved' AND coalesce(completion_outcome, 'unknown') = ?", filters.outcome);
  if (filters.measurement) {
    // Worsened is a subset of measured, including mixed improvements and regressions.
    add("status = 'resolved'");
    if (filters.measurement === 'measured') add("measurement(impact_json) <> 'unmeasured'");
    else add('measurement(impact_json) = ?', filters.measurement);
  }
  if (filters.from) add('created_at >= ?', filters.from + 'T00:00:00.000Z');
  if (filters.to) add('created_at <= ?', filters.to + 'T23:59:59.999Z');
  if (filters.q) {
    // Literal matching covers receipt prefixes with or without PC- and keeps % and _ literal.
    const q = filters.q.trim();
    add(`(instr(lower(id), lower(?)) OR instr(lower(tool), lower(?))
      OR instr(lower(summary), lower(?)) OR instr(lower(human_note), lower(?)))`, q, q, q, q);
  }
  return { where: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', params };
}

function toReport(row: RawReportRow | undefined): Report | undefined {
  if (!row) return undefined;
  const { impact_json, ...rest } = row;
  return { ...rest, impact: parseStoredImpact(impact_json) };
}

const dayMs = 86_400_000;
export function trendPeriods(filters: ReportFilters) {
  if (!isReportFilters(filters)) throw new TypeError('Invalid report filters');
  const today = new Date().toISOString().slice(0, 10);
  const start = filters.from ? Date.parse(filters.from) : Date.parse(filters.to ?? today) - 13 * dayMs;
  const length = filters.to ? (Date.parse(filters.to) - start) / dayMs + 1 : 14;
  if (length > 90 || start - length * dayMs < Date.parse('0001-01-01') ||
      start + (length - 1) * dayMs > Date.parse('9999-12-31')) {
    throw new RangeError('Invalid trend period');
  }
  function period(first: number) {
    const days = Array.from({ length }, (_, i) => ({
      day: new Date(first + i * dayMs).toISOString().slice(0, 10), total: 0,
    }));
    return { from: days[0].day, to: days[length - 1].day, total: 0, open: 0, resolved: 0, days };
  }
  return { current: period(start), previous: period(start - length * dayMs) };
}

type TrendTool = { tool: string; total: number; open: number; previous: number; previousOpen: number };
type TrendEffect = {
  metric: string; unit: string; before: number; after: number; count: number; improved: number; worsened: number;
};

function collectEffects(effects: Map<string, TrendEffect>, raw: unknown, filters: ReportFilters) {
  const impact = parseStoredImpact(raw);
  if (impact?.status !== 'measured') return;
  for (const item of impact.metrics) {
    const { metric, unit } = item;
    if ((filters.metric && metric !== filters.metric) || (filters.unit && unit !== filters.unit)) continue;
    const key = metric + ':' + unit;
    const group = effects.get(key) ?? { metric, unit, before: 0, after: 0, count: 0, improved: 0, worsened: 0 };
    // A ratio is recorded as a numerator with a per-sample denominator.
    group.before += item.before / (item.denominator ?? 1);
    group.after += item.after / (item.denominator ?? 1);
    group.count++;
    const trend = metricTrend(item);
    if (trend === 'improved') group.improved++;
    if (trend === 'regressed') group.worsened++;
    effects.set(key, group);
  }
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
    // Singleton issues are implicit. Existing receipts remain untouched.
    const initial = !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='completions'").get();
    db.exec(`CREATE TABLE IF NOT EXISTS issue_links (
      receipt TEXT PRIMARY KEY REFERENCES reports(id), anchor TEXT NOT NULL REFERENCES reports(id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS completions (
      report_id TEXT NOT NULL, at TEXT NOT NULL, through INTEGER NOT NULL, record TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS completions_report ON completions(report_id);`);
    if (initial) db.exec(`INSERT INTO completions SELECT id, updated_at,
      coalesce((SELECT max(rowid) FROM reports WHERE created_at <= r.updated_at),0),
      json_object('completion_comment',completion_comment,'completion_outcome',completion_outcome,
        'cause',cause,'resolution',resolution,'prevention',prevention,'impact',json(CASE WHEN json_valid(impact_json) THEN impact_json END))
      FROM reports r WHERE (status='resolved' OR completion_comment IS NOT NULL OR resolution IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM completions WHERE report_id=r.id);`);
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }
  db.function('has_metric', { deterministic: true, directOnly: true }, (raw, metric, unit) => {
    const impact = parseStoredImpact(raw);
    return Number(impact?.status === 'measured' && impact.metrics.some(item =>
      (!metric || item.metric === metric) && (!unit || item.unit === unit)));
  });
  db.function('measurement', { deterministic: true, directOnly: true }, raw => {
    const impact = parseStoredImpact(raw);
    if (impact?.status !== 'measured') return 'unmeasured';
    return impact.metrics.some(metric => metricTrend(metric) === 'regressed') ? 'worsened' : 'measured';
  });
  const insert = db.prepare('INSERT INTO reports (id, tool, kind, summary, details, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const get = db.prepare(`SELECT id, tool, kind, summary, details, status, created_at, updated_at,
    human_note, completion_comment, completion_outcome, cause, resolution, prevention, impact_json FROM reports WHERE id = ?`);
  const columns = 'id, tool, kind, summary, status, created_at, updated_at';
  const orders = {
    newest: 'created_at DESC, id DESC',
    oldest: 'created_at ASC, id ASC',
    updated: 'updated_at DESC, id DESC',
    tool: 'tool COLLATE NOCASE ASC, created_at DESC, id DESC',
    priority: "(status = 'resolved') ASC, created_at ASC, id ASC",
  };
  const tools = db.prepare('SELECT DISTINCT tool FROM reports ORDER BY tool');
  // data_version tracks other connections (including MCP); total_changes tracks this one.
  const revision = db.prepare('SELECT data_version, total_changes() AS local FROM pragma_data_version');
  const update = db.prepare('UPDATE reports SET status = ?, updated_at = ? WHERE id = ?');
  const updateNote = db.prepare('UPDATE reports SET human_note = ?, updated_at = ? WHERE id = ?');
  const saveReview = db.prepare(`UPDATE reports SET status = ?, human_note = ?, updated_at = ?
    WHERE id = ? AND updated_at = ? AND status = ? AND human_note IS ?`);
  const exists = db.prepare('SELECT 1 FROM reports WHERE id = ?');
  const resolveWithFix = db.prepare(`UPDATE reports SET status = 'resolved', cause = ?, resolution = ?, prevention = ?,
    updated_at = ? WHERE id = ?`);
  const setImprovement = db.prepare("UPDATE reports SET completion_comment = ?, completion_outcome = 'improved', impact_json = ? WHERE id = ?");
  const resolveWithoutFix = db.prepare(`UPDATE reports SET status = 'resolved', completion_comment = ?,
    completion_outcome = 'no_change', updated_at = ? WHERE id = ?`);
  function repetitions(filters: ReportFilters = {}) {
    const { where, params } = reportWhere(filters);
    const rows = db.prepare(`SELECT tool, kind, summary, count(*) AS total, count(*) OVER () AS groupsCount
      FROM reports ${where} GROUP BY tool, kind, summary HAVING count(*) > 1
      ORDER BY total DESC, tool, kind, summary LIMIT 10`).all(...params) as Array<{
        tool: string; kind: Kind; summary: string; total: number; groupsCount: number;
      }>;
    return {
      repeats: rows.map(({ tool, kind, summary, total }) => ({ tool, kind, summary, total })),
      repeatGroups: rows[0]?.groupsCount ?? 0,
    };
  }
  function resolutionSummary(filters: ReportFilters = {}) {
    const { where, params } = reportWhere(filters, 'resolved');
    const rows = db.prepare(`WITH matches AS MATERIALIZED (
        SELECT coalesce(completion_outcome, 'unknown') AS outcome, measurement(impact_json) AS result
        FROM reports ${where}
      ) SELECT outcome, result, count(*) AS total FROM matches GROUP BY outcome, result`).all(...params) as Array<{
        outcome: typeof outcomeGroups[number]; result: typeof measurements[number]; total: number;
      }>;
    const outcomes = { improved: 0, no_change: 0, unknown: 0 };
    let measured = 0;
    let worsened = 0;
    for (const row of rows) {
      outcomes[row.outcome] += row.total;
      if (row.result !== 'unmeasured') measured += row.total;
      if (row.result === 'worsened') worsened += row.total;
    }
    return { outcomes, measured, worsened };
  }
  function transaction<T>(operation: () => T, write = true): T {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const value = operation();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function issues(filters: ReportFilters = {}, focus?: string) {
    const { where, params } = reportWhere(filters);
    const [rows, events] = transaction(() => [
      db.prepare(`SELECT reports.*, rowid AS seq,
        coalesce((SELECT anchor FROM issue_links WHERE receipt=id),id) AS anchor
        FROM reports ${where} ORDER BY created_at, rowid`).all(...params),
      db.prepare('SELECT * FROM completions ORDER BY rowid').all(),
    ] as const, false);
    return issueIndex(rows.map(row => ({ ...toReport(row as RawReportRow)!, seq: Number(row.seq), anchor: String(row.anchor) })),
      events.map(row => ({ ...row, record: JSON.parse(String(row.record)) } as History)), focus);
  }
  const members = db.prepare(`SELECT id, status FROM reports WHERE
    coalesce((SELECT anchor FROM issue_links WHERE receipt=id),id)=?`);
  const membership = (id: string) => members.all(id) as { id: string; status: Status }[];
  const link = db.prepare('INSERT OR REPLACE INTO issue_links VALUES (?,?)');
  function remember(id: string, now: string, record: Partial<Resolution>) {
    db.prepare('INSERT INTO completions SELECT ?, ?, max(rowid), ? FROM reports')
      .run(id, now, JSON.stringify(record));
  }
  function resolveOne(id: string, record: Resolution) {
    const now = new Date().toISOString();
    if (record.cause === undefined) {
      if (!resolveWithoutFix.run(record.completion_comment, now, id).changes) return false;
    } else {
      const impact = record.impact && validateImpact(record.impact, { allowCategory: true });
      if (record.impact && !impact) throw new TypeError('Invalid impact record');
      if (!resolveWithFix.run(record.cause, record.resolution, record.prevention, now, id).changes) return false;
      setImprovement.run(record.completion_comment, impact ? JSON.stringify(impact) : null, id);
    }
    remember(id, now, record);
    return true;
  }
  return {
    issues,
    merge(id: string, source: string, expected?: string) {
      return transaction(() => {
        const incoming = membership(source);
        if (expected !== undefined && expected !== snapshot(membership(id)) + '.' + snapshot(incoming)) return false;
        if (id === source || !incoming.length || !members.get(id)) return false;
        for (const row of incoming) link.run(row.id, id);
        return true;
      });
    },
    split(id: string, receipt: string, expected?: string) {
      return transaction(() => {
        const rows = membership(id);
        if (expected !== undefined && expected !== snapshot(rows)) return false;
        if (rows.length < 2 || !rows.some(r => r.id === receipt)) return false;
        const anchor = id === receipt ? rows.find(r => r.id !== receipt)!.id : id;
        for (const row of rows) link.run(row.id, row.id === receipt ? receipt : anchor);
        return true;
      });
    },
    resolveIssue(id: string, record: Resolution, expected?: string) {
      return transaction(() => {
        const rows = membership(id);
        if (expected !== undefined && expected !== snapshot(rows)) return false;
        const open = rows.filter(r => r.status !== 'resolved');
        if (!open.length) return false;
        // Attach the fix to one open occurrence. Leave earlier completions intact.
        const owner = open.find(r => r.id === id) ?? open[0];
        resolveOne(String(owner.id), record);
        for (const row of open) if (row !== owner) update.run('resolved', new Date().toISOString(), row.id);
        return true;
      });
    },
    resolve(id: string, record: Resolution) {
      return transaction(() => resolveOne(id, record));
    },
    repetitions,
    resolutionSummary,
    queues(filters: ReportFilters = {}) {
      const { where, params } = reportWhere({ ...filters, queue: undefined });
      // A stale report can also be untriaged or need follow-up.
      const row = db.prepare(`SELECT
        count(*) FILTER (WHERE ${queueConditions.untriaged}) AS untriaged,
        count(*) FILTER (WHERE ${queueConditions.followup}) AS followup,
        count(*) FILTER (WHERE ${queueConditions.stale}) AS stale
        FROM reports ${where}`).get(...params) as { untriaged: number; followup: number; stale: number };
      return { ...row };
    },
    trends(filters: ReportFilters = {}) {
      const { current, previous } = trendPeriods(filters);
      const days = new Map([...previous.days, ...current.days].map(day => [day.day, day]));
      const byTool = new Map<string, TrendTool>();
      const byMetric = new Map<string, TrendEffect>();
      const { where, params } = reportWhere({ ...filters, from: previous.from, to: current.to });
      // Read both periods from one snapshot without retaining reports or previous-period impact data.
      const rows = db.prepare(`SELECT substr(created_at, 1, 10) AS day, tool, status,
        CASE WHEN created_at >= ? AND status = 'resolved' THEN impact_json END AS impact
        FROM reports ${where} ORDER BY created_at DESC, id DESC`).iterate(current.from, ...params);
      for (const row of rows) {
        const { day, tool, status } = row as { day: string; tool: string; status: Status };
        const bucket = days.get(day);
        if (!bucket) continue;
        bucket.total++;
        const period = day >= current.from ? current : previous;
        const open = status !== 'resolved';
        period.total++;
        period[open ? 'open' : 'resolved']++;
        const group = byTool.get(tool) ?? { tool, total: 0, open: 0, previous: 0, previousOpen: 0 };
        if (period === current) {
          group.total++;
          if (open) group.open++;
          else collectEffects(byMetric, row.impact, filters);
        } else {
          group.previous++;
          if (open) group.previousOpen++;
        }
        byTool.set(tool, group);
      }
      const tools = [...byTool.values()].sort((a, b) => b.total - a.total || b.previous - a.previous || a.tool.localeCompare(b.tool));
      const effects = [...byMetric.values()].map(group => ({
        ...group, before: group.before / group.count, after: group.after / group.count,
      })).sort((a, b) => b.count - a.count || a.metric.localeCompare(b.metric) || a.unit.localeCompare(b.unit));
      return { current, previous, tools, effects };
    },
    insights(filters: ReportFilters = {}) {
      const { where, params } = reportWhere(filters);
      const ages = { '0-6': 0, '7-29': 0, '30-89': 0, '90+': 0 };
      const rows = db.prepare(`SELECT ${ageBucket} AS age, count(*) AS total FROM reports
        ${where} ${where ? 'AND' : 'WHERE'} status <> 'resolved' GROUP BY age`).all(...params) as Array<{
          age: typeof ageGroups[number]; total: number;
        }>;
      for (const row of rows) ages[row.age] = row.total;
      return { ages, ...resolutionSummary(filters), ...repetitions(filters) };
    },
    neighbors(id: string, filters: ReportFilters = {}) {
      const { where, params } = reportWhere(filters);
      const order = orders[filters.sort ?? 'newest'];
      const row = db.prepare(`SELECT previous, next, position, total FROM (
        SELECT id, lag(id) OVER ordered AS previous, lead(id) OVER ordered AS next,
          row_number() OVER ordered AS position, count(*) OVER () AS total
        FROM reports ${where} WINDOW ordered AS (ORDER BY ${order})
      ) WHERE id = ?`).get(...params, id) as {
        previous: string | null; next: string | null; position: number; total: number;
      } | undefined;
      return row && { ...row };
    },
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
    list(limit = 50, offset = 0, status?: Status, kind?: Kind, filters: ReportFilters = {}): ReportSummary[] {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) throw new RangeError('Invalid report page');
      const { where, params } = reportWhere(filters, status, kind);
      const order = orders[filters.sort ?? 'newest'];
      return db.prepare(`SELECT ${columns} FROM reports ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as ReportSummary[];
    },
    tools(): string[] {
      return tools.all().map(row => row.tool as string);
    },
    counts(filters: ReportFilters = {}) {
      const { where, params } = reportWhere(filters);
      return db.prepare(`SELECT status, kind, count(*) AS total FROM reports ${where} GROUP BY status, kind`)
        .all(...params) as { status: Status; kind: Kind; total: number }[];
    },
    aggregate(filters: ReportFilters = {}) {
      const { where, params } = reportWhere(filters);
      // One statement keeps all three distributions on the same SQLite snapshot.
      const rows = db.prepare(`WITH matches AS MATERIALIZED (
          SELECT substr(created_at, 1, 10) AS day, tool, status FROM reports ${where}
        )
        SELECT 'day' AS dimension, day AS value, count(*) AS total FROM matches GROUP BY day
        UNION ALL SELECT 'tool', tool, count(*) FROM matches GROUP BY tool
        UNION ALL SELECT 'status', status, count(*) FROM matches GROUP BY status
        ORDER BY dimension, value`).all(...params) as { dimension: string; value: string; total: number }[];
      const days: { day: string; total: number }[] = [];
      const tools: { tool: string; total: number }[] = [];
      const statuses: { status: Status; total: number }[] = [];
      let total = 0;
      for (const row of rows) {
        if (row.dimension === 'day') {
          days.push({ day: row.value, total: row.total });
          total += row.total;
        } else if (row.dimension === 'tool') tools.push({ tool: row.value, total: row.total });
        else statuses.push({ status: row.value as Status, total: row.total });
      }
      tools.sort((a, b) => b.total - a.total);
      return { total, days, tools, statuses };
    },
    impactSummary(kind?: Kind, filters: ReportFilters = {}): ImpactSummary {
      const { where, params } = reportWhere(filters, 'resolved', kind);
      const rows = db.prepare(`SELECT status, completion_outcome, impact_json FROM reports ${where}`).all(...params) as Array<{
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
    review(id: string, expected: Pick<Report, 'updated_at' | 'status' | 'human_note'>,
      change: Pick<Report, 'status' | 'human_note'>): 'saved' | 'missing' | 'conflict' {
      if (!isStatus(change.status)) throw new TypeError('Invalid report status');
      // Keep a concurrent writer from changing the row between the conditional write and existence check.
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = saveReview.run(change.status, change.human_note, new Date().toISOString(),
          id, expected.updated_at, expected.status, expected.human_note);
        if (result.changes && change.status === 'resolved' && expected.status !== 'resolved')
          remember(id, new Date().toISOString(), {});
        const outcome = result.changes === 1 ? 'saved' : exists.get(id) ? 'conflict' : 'missing';
        db.exec('COMMIT');
        return outcome;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    setStatus(id: string, status: Status): boolean {
      if (!isStatus(status)) throw new TypeError('Invalid report status');
      return transaction(() => {
        const now = new Date().toISOString();
        const previous = get.get(id);
        if (!update.run(status, now, id).changes) return false;
        if (status === 'resolved' && previous?.status !== 'resolved') remember(id, now, {});
        return true;
      });
    },
    setHumanNote(id: string, note: string | null): boolean {
      return updateNote.run(note, new Date().toISOString(), id).changes === 1;
    },
    close(): void { db.close(); },
  };
}

export type Store = ReturnType<typeof openStore>;
