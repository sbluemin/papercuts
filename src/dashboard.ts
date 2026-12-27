import { issueView, issueCss } from './issue-view.ts';
import { reviewCss } from './review.ts';
import { trends, trendCss } from './trends.ts';
import { inboxCss } from './inbox.ts';
// Papercuts local dashboard: a loopback-only web UI over the shared report store.
//
//   POST /reports/<id>/note     edit the human note (same protections as status)
//   GET  /                      list (?status=…, ?kind=…, ?page=N)
//   GET  /reports/<id>          detail + manual status change
//   POST /reports/<id>/status   change status (same-origin form, CSRF token required)
//   GET  /assets/dashboard.js   optional in-place updates, save feedback and report ID copying
//   GET  /assets/dashboard.css  stylesheet; nothing is loaded from other origins
//   GET  /favicon.svg           vector tab icon (and /favicon.ico fallback)
//
// Run: `node src/dashboard.ts` (PAPERCUTS_PORT, default 4317, 0 = any free port;
// PAPERCUTS_DATA_DIR selects the report database, default ~/.papercuts).
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { IMPACT_MAX_DECIMALS, metricSpecs, metricTrend, roundMetric, type ImpactCategory, type ImpactMetric, type ImpactSummary, type MetricTrend, type UnitReductionSummary } from './impact.ts';
import { analysis, analysisStyles } from './analysis.ts';
import { chartStyles, charts, comparison } from './charts.ts';
import { trendPeriods, isReportFilters, type ReportFilters, isKind, isReportId, isStatus, kinds, openStore, statuses, type Kind, type Report, type Status, type Store } from './store.ts';

export const DEFAULT_PORT = 4317;
export const PAGE_SIZE = 25;
const MAX_PAGE = 1000;
const MAX_BODY = 1024;
const MAX_NOTE = 200;
const MAX_DETAILS_SHOWN = 20_000;
const client = ['review-client.js', 'dashboard-client.js']
  .map(file => readFileSync(new URL(file, import.meta.url), 'utf8')).join('\n');
const HOST = '127.0.0.1';

export type DashboardOptions = {
  store: Store;
  /** TCP port on 127.0.0.1. 0 picks a free port; the real one is on the returned handle. */
  port?: number;
  /** Shown in the page footer so people can see which database they are looking at. */
  dataLabel?: string;
};
export type Dashboard = { url: string; port: number; server: Server; close(): Promise<void> };

const kindLabel: Record<Kind, string> = { failure: 'Failure', inefficiency: 'Inefficiency', confusing: 'Confusing', missing: 'Missing', other: 'Other' };
const statusLabel: Record<Status, string> = { new: 'New', reviewing: 'Reviewing', resolved: 'Resolved' };

// ---------- text safety ----------

const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value: unknown) => String(value).replace(/[&<>"']/g, c => escapes[c]);
// Control characters and bidi overrides in reports are shown as U+FFFD so they cannot spoof the page.
const clean = (value: unknown) => String(value).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F‪-‮⁦-⁩]/g, '�');
const text = (value: unknown) => esc(clean(value));
const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? text(iso) : `<time datetime="${esc(d.toISOString())}">${esc(d.toISOString().slice(0, 16).replace('T', ' '))} UTC</time>`;
};

// ---------- views ----------

type ListView = ReportFilters & { page: number; mode?: 'analysis' | 'trends' };

function listQuery(view: ListView): string {
  const { status, kind, page } = view;
  const q = new URLSearchParams();
  if (status) q.set('status', status);
  if (kind) q.set('kind', kind);
  for (const key of ['q', 'tool', 'from', 'to', 'sort', 'mode', 'age', 'measurement', 'outcome', 'note', 'summary', 'open', 'metric', 'unit', 'queue'] as const) {
    if (view[key]) q.set(key, view[key]);
  }
  if (page > 1) q.set('page', String(page));
  return q.size ? `?${q}` : '';
}

const kindPaths: Record<Kind, string> = {
  failure: 'M8 3h8l5 5v8l-5 5H8l-5-5V8z M9 9l6 6m0-6-6 6',
  inefficiency: 'M5 3h14M5 21h14M7 3v3c0 3 3 4 5 6-2 2-5 3-5 6v3M17 3v3c0 3-3 4-5 6 2 2 5 3 5 6v3',
  confusing: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M9.5 9a2.5 2.5 0 1 1 4 2c-1 .75-1.5 1-1.5 2.25 M12 16.5v.1',
  missing: 'M9 4H6a2 2 0 0 0-2 2v3m0 6v3a2 2 0 0 0 2 2h3m6 0h3a2 2 0 0 0 2-2v-3m0-6V6a2 2 0 0 0-2-2h-3 M9 12h6',
  other: 'M5 11h1v1H5z M11.5 11h1v1h-1z M18 11h1v1h-1z',
};

function kindMark(kind: Kind): string {
  if (!isKind(kind)) return text(kind);
  return `<span class="kind" data-kind="${kind}"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24"><path d="${kindPaths[kind]}"/></svg>${kindLabel[kind]}</span>`;
}

function controls(view: ListView) {
  const href = (patch: Partial<ListView>) => '/' + esc(listQuery({ ...view, ...patch, page: 1 }));
  const labels = { status: 'Status', kind: 'Kind', q: 'Search', tool: 'Tool', from: 'From', to: 'Through',
    age: 'Open days', outcome: 'Outcome', measurement: 'Impact', note: 'Note', summary: 'Exact summary', open: 'Open', metric: 'Metric', unit: 'Unit', queue: 'Queue' };
  const active = (Object.keys(labels) as (keyof typeof labels)[]).map(key => {
    const value = view[key];
    if (!value || (view.mode === 'trends' && (key === 'from' || key === 'to'))) return '';
    const label = labels[key] + ' · ' + (key === 'outcome' ? value.replace('_', ' ') : value);
    return `<a href="${href({ [key]: undefined })}" aria-label="Remove ${text(label)}">${text(label)} <span aria-hidden="true">×</span></a>`;
  }).join('');
  const now = Date.now();
  const day = (offset: number) => new Date(now - offset * 86400000).toISOString().slice(0, 10);
  const ranges = [1, 7, 30].map(n =>
    `<a href="${href({ from: day(n - 1), to: day(0) })}">${n === 1 ? 'Today' : 'Last ' + n + ' days'}</a>`).join('');
  return `<div class="workbench">
<nav class="modes" aria-label="Report view"><a href="${href({ mode: undefined })}"${!view.mode ? ' aria-current="page"' : ''}>Explore</a><a href="${href({ mode: 'analysis' })}"${view.mode === 'analysis' ? ' aria-current="page"' : ''}>Analysis</a><a href="${href({ mode: 'trends' })}"${view.mode === 'trends' ? ' aria-current="page"' : ''}>Trends</a></nav>
<nav class="ranges" aria-label="Quick dates in UTC">${ranges}</nav>
<a class="export" download href="/summary.json${esc(listQuery({ ...view, mode: view.mode === 'trends' ? 'trends' : undefined, page: 1 }))}">Download JSON ↓</a>
</div>${active ? `<nav class="applied" aria-label="Active filters">${active}</nav>` : ''}`;
}

function explorer(view: ListView, tools: string[]) {
  const option = (value: string, label: string, selected?: string) =>
    `<option value="${text(value)}"${selected === value ? ' selected' : ''}>${text(label)}</option>`;
  if (view.tool && !tools.includes(view.tool)) tools.unshift(view.tool);
  return `<form class="explorer" action="/" method="get" role="search">
${['mode', 'age', 'measurement', 'outcome', 'summary', 'open', 'metric', 'unit', 'queue'].map(key => {
  const value = view[key as keyof ListView];
  return value ? `<input type="hidden" name="${key}" value="${esc(value)}">` : '';
}).join('')}
${view.status ? `<input type="hidden" name="status" value="${view.status}">` : ''}
${view.kind ? `<input type="hidden" name="kind" value="${view.kind}">` : ''}
<label>Search<input type="search" name="q" placeholder="Summary, tool, note or ID" value="${text(view.q ?? '')}" pattern=".{0,200}"></label>
<label>Tool<select name="tool"><option value="">All tools</option>${tools.map(t => option(t, t, view.tool)).join('')}</select></label>
<label>Human note<select name="note"><option value="">Any</option>${option('with','With note',view.note)}${option('without','No note',view.note)}</select></label>
<label>Sort by<select name="sort"><option value="">Newest first</option>${option('oldest','Oldest first',view.sort)}${option('updated','Recently updated',view.sort)}${option('priority','Oldest open first',view.sort)}${option('tool','Tool name',view.sort)}</select></label>
<label>From (UTC)<input type="date" name="from" value="${view.from ?? ''}"></label>
<label>Through (UTC)<input type="date" name="to" value="${view.to ?? ''}"></label>
<button type="submit">Apply</button><a href="/">Reset</a>
</form>`;
}

function age(created: string, status: Status) {
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(created)) / 60000));
  if (status === 'resolved' || !Number.isFinite(mins)) return '';
  const elapsed = mins < 1 ? 'just now' : mins < 60 ? mins + 'm ago' :
    mins < 1440 ? Math.floor(mins / 60) + 'h ago' : Math.floor(mins / 1440) + 'd ago';
  return `<span class="age" data-created="${esc(created)}">Filed ${elapsed}</span>`;
}

function filters(view: ListView, counts: ReturnType<Store['counts']>): string {
  const { status, kind } = view;
  // Each link counts all pages matching the other filter plus the proposed choice.
  const choice = (s: Status | undefined, k: Kind | undefined, title: string) => {
    const current = s === status && k === kind;
    const total = counts.reduce((sum, row) =>
      (!s || row.status === s) && (!k || row.kind === k) ? sum + row.total : sum, 0);
    return `<li><a href="/${esc(listQuery({ ...view, status: s, kind: k, page: 1 }))}"${current ? ' aria-current="page"' : ''}>${title} <span class="count">${total}</span></a></li>`;
  };
  const byStatus = [undefined, ...statuses].map(s => choice(s, kind, s ? statusLabel[s] : 'All')).join('');
  const byKind = [undefined, ...kinds].map(k => choice(status, k, k ? kindMark(k) : 'All kinds')).join('');
  return `<div class="list-head"><span class="page-title">Status</span>
<nav class="filter" aria-label="Filter by status"><ul>${byStatus}</ul></nav></div>
<nav class="filter kinds" aria-label="Filter by kind"><ul>${byKind}</ul></nav>`;
}

function shell(title: string, body: string, dataLabel: string, live = true): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${text(title)}</title>
<link rel="icon" href="/favicon.ico" sizes="32x32">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/dashboard.css">
${live ? '<script defer src="/assets/dashboard.js"></script>' : ''}
</head>
<body>
<div class="wrap">
<header class="top">
<div class="brand-nav"><a class="mark" href="/">Papercuts</a>
<a href="/issues">Issues</a></div>
<p class="tag">Friction your tools ran into, saved on this machine.</p>
</header>
<div id="connection" class="feedback" role="alert"></div>
<main>
${body}
</main>
<footer class="foot">
<p>Local only. Reading <span class="path">${text(dataLabel)}</span></p>
</footer>
</div>
</body>
</html>`;
}

function notice(title: string, message: string, dataLabel: string, action = '<a class="button" href="/">All reports</a>') {
  return shell(title, `<section class="notice"><h1>${text(title)}</h1><p>${text(message)}</p><p>${action}</p></section>`, dataLabel, false);
}

// ---------- quantitative impact ----------

const categoryLabel: Record<ImpactCategory, string> = { accuracy: 'Accuracy', efficiency: 'Efficiency', cost: 'Cost' };
const trendLabel: Record<MetricTrend, string> = { improved: 'Improved', unchanged: 'No change', regressed: 'Regressed' };
const MINUS = '\u2212';

// Valid values have at most IMPACT_MAX_DECIMALS decimal places, so formatting with
// that precision preserves distinct before/after values (e.g. 1 → 0.999).
function num(value: number): string {
  const shown = value.toLocaleString('en-US', { maximumFractionDigits: IMPACT_MAX_DECIMALS });
  return shown === '0' && value !== 0 ? value.toLocaleString('en-US', { maximumSignificantDigits: 2 }) : shown;
}
// Adaptive precision for computed percentages: never round a non-zero value to 0% or a sub-100% ratio to 100%.
function pctNumber(value: number): string {
  if (value === 0) return '0';
  if (value < 0.001) return '&lt;0.001'; // HTML-escaped: these fragments go straight into markup
  if (value > 99.999 && value < 100) return '&gt;99.999';
  const distance = value > 99 && value < 100 ? 100 - value : value;
  return value.toLocaleString('en-US', { maximumFractionDigits: distance >= 0.1 ? 1 : distance >= 0.01 ? 2 : 3 });
}
const percent = (value: number) => pctNumber(value) + '%';
const signed = (value: number, format: (n: number) => string = num) =>
  value < 0 ? MINUS + format(-value) : value > 0 ? '+' + format(value) : format(0);
const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

function reductionRow(metric: 'tool_calls' | 'tokens', u: UnitReductionSummary): string {
  const unit = esc(u.unit);
  // Derived from the exact totals so a tiny non-zero change cannot round to 0% or overflow.
  const rawPct = u.beforeTotal > 0 ? (u.netDelta / u.beforeTotal) * 100 : Number.NaN;
  const change = u.beforeTotal > 0 && (u.direction === 'unchanged' || Number.isFinite(rawPct))
    ? ` (${u.direction === 'unchanged' ? '0%' : signed(rawPct, percent)})`
    : '';
  const figure = u.direction === 'reduced'
    ? `<strong class="tc-value">${num(u.savedTotal)}</strong> <span class="tc-label">${unit} saved</span>`
    : u.direction === 'increased'
      ? `<strong class="tc-value">+${num(u.netDelta)}</strong> <span class="tc-label">${unit} more</span>`
      : `<strong class="tc-value">0</strong> <span class="tc-label">${unit} net change</span>`;
  const badge = u.direction === 'reduced' ? 'Reduced' : u.direction === 'increased' ? 'Increased' : 'No net change';
  const scope = plural(u.reportCount, 'fix', 'fixes') + (u.measurementCount === u.reportCount ? '' : ` · ${plural(u.measurementCount, 'measurement', 'measurements')}`);
  const parts = ([[u.reducedMeasurements, 'reduced'], [u.unchangedMeasurements, 'unchanged'], [u.increasedMeasurements, 'increased']] as const)
    .filter(([n]) => n > 0);
  const mixed = parts.length > 1 ? `<p class="tc-mix">Mixed: ${parts.map(([n, label]) => `${n} ${label}`).join(' · ')}</p>` : '';
  return `<li class="tc-row" data-metric="${metric}" data-direction="${u.direction}" data-unit="${unit}"><p class="tc-figure">${figure}<span class="trend" data-direction="${u.direction}">${badge}</span></p>
<p class="tc-detail"><span class="tc-range">${num(u.beforeTotal)} → ${num(u.afterTotal)}${change}</span><span class="tc-count">${scope}</span></p>${mixed}</li>`;
}

function impactGroup(
  metric: 'tool_calls' | 'tokens',
  title: string,
  emptyNote: string,
  units: ReadonlyArray<UnitReductionSummary>,
): string {
  const state = units.length ? 'measured' : 'none';
  const body = units.length === 0
    ? `<p class="tc-empty"><span class="tc-unmeasured">Not measured</span> <span class="tc-empty-note">${emptyNote}</span></p>`
    : `<ul class="tc-units">${units.map(u => reductionRow(metric, u)).join('')}</ul>`;
  return `<div class="impact-group" data-metric="${metric}" data-state="${state}"><h3>${title}</h3>${body}</div>`;
}

function impactSummary(summary: ImpactSummary, kind: Kind | undefined, status: Status | undefined, narrowed: boolean): string {
  const scope = kind ? `Resolved ${kindLabel[kind].toLowerCase()} reports` : 'All resolved reports';
  const statusNote = status && status !== 'resolved' ? ' · not affected by the status filter' : '';
  const hasMeasured = summary.toolCallsByUnit.length > 0 || summary.tokensByUnit.length > 0;
  const groups = [
    impactGroup('tool_calls', 'Tool-call reduction', 'No comparable tool-call measurements yet', summary.toolCallsByUnit),
    impactGroup('tokens', 'Token reduction', 'No comparable token measurements yet', summary.tokensByUnit),
  ].join('\n');
  const coverage = summary.resolvedTotal === 0
    ? `<li>No ${kind ? kindLabel[kind].toLowerCase() + ' ' : ''}reports resolved yet</li>`
    : [
      `<li class="coverage-main">Measured tool calls: <strong>${summary.measuredToolCalls}</strong> of ${plural(summary.resolvedTotal, 'resolved report', 'resolved reports')}</li>`,
      `<li class="coverage-main">Measured tokens: <strong>${summary.measuredTokens}</strong> of ${plural(summary.resolvedTotal, 'resolved report', 'resolved reports')}</li>`,
      ...([[summary.measuredOtherOnly, 'Other metrics only'], [summary.notMeasured, 'Not measured'], [summary.noChangeOnly, 'Closed without changes'], [summary.unrecorded, 'Not recorded']] as const)
        .filter(([n]) => n > 0).map(([n, label]) => `<li>${label} <strong>${n}</strong></li>`),
    ].join('');
  return `<section class="impact-summary" aria-labelledby="impact-summary-h" data-state="${hasMeasured ? 'measured' : 'none'}">
<header class="impact-summary-head"><h2 id="impact-summary-h">Impact summary</h2><p class="impact-scope">${scope}${narrowed ? ' matching search, tool and dates' : ''}${statusNote}</p></header>
<div class="impact-groups">
${groups}
</div>
<ul class="coverage">${coverage}</ul>
<p class="impact-fine">Assuming one run of each measured scenario (not cumulative usage). Adds up only same-condition before → after tool-call and token measurements on resolved reports, kept separate per unit.</p>
</section>`;
}

function metricValues(m: ImpactMetric): string {
  if (m.unit === 'ratio') {
    const den = m.denominator ?? 1;
    const share = (n: number) => percent((n / den) * 100);
    return `${num(m.before)}/${num(den)} → ${num(m.after)}/${num(den)} (${share(m.before)} → ${share(m.after)})`;
  }
  if (m.unit === '%') return `${num(m.before)}% → ${num(m.after)}%`;
  return `${num(m.before)} → ${num(m.after)} ${esc(m.unit)}`;
}

function metricDelta(m: ImpactMetric): string {
  if (m.before === m.after) return '';
  const diff = m.after - m.before;
  if (m.unit === '%') {
    return `${signed(roundMetric(diff, IMPACT_MAX_DECIMALS), num)} pts`;
  }
  if (m.unit === 'ratio') {
    const points = (diff / (m.denominator ?? 1)) * 100;
    return `${signed(points, pctNumber)} pts`;
  }
  const rawPct = m.before > 0 ? (diff / m.before) * 100 : Number.NaN;
  const relative = Number.isFinite(rawPct) ? ` (${signed(rawPct, percent)})` : '';
  return `${signed(roundMetric(diff, IMPACT_MAX_DECIMALS))} ${esc(m.unit)}${relative}`;
}

function impactBlock(r: Report, hasPostmortem: boolean, earlier: boolean): string {
  const title = earlier ? 'Quantitative impact (earlier fix)' : 'Quantitative impact';
  const head = (state: string, badge: string) =>
    `<p class="impact-head"><span class="impact-title">${title}</span> <span class="impact-badge" data-impact="${state}">${badge}</span></p>`;
  const field = (label: string, value: string) =>
    `<p class="impact-field"><span class="impact-label">${label}</span><span class="impact-text">${text(value)}</span></p>`;
  const impact = r.impact;
  if (impact === null) {
    if (!hasPostmortem) return '';
    return `\n<div class="impact" data-impact="unrecorded"${earlier ? ' data-earlier=""' : ''}>${head('unrecorded', 'Not recorded')}
<p class="impact-text impact-muted">No before/after measurement was saved with this fix. It may predate impact tracking.</p></div>`;
  }
  if (impact.status === 'not_measured') {
    return `\n<div class="impact" data-impact="not_measured"${earlier ? ' data-earlier=""' : ''}>${head('not_measured', 'Not measured')}
${field('Reason', impact.reason)}</div>`;
  }
  const metrics = impact.metrics.map(m => {
    const trend = metricTrend(m);
    const delta = metricDelta(m);
    return `<li class="metric" data-metric="${esc(m.metric)}" data-trend="${trend}"><p class="metric-head"><span class="impact-cat" data-category="${esc(m.category)}">${categoryLabel[m.category] ?? text(m.category)}</span><span class="metric-name">${esc(metricSpecs[m.metric]?.label ?? m.metric)}</span>${m.scope ? `<span class="metric-scope">${text(m.scope)}</span>` : ''}</p>
<p class="metric-values"><span class="metric-change">${metricValues(m)}</span>${delta ? `<span class="metric-delta">${delta}</span>` : ''}<span class="trend" data-trend="${trend}">${trendLabel[trend]}</span></p></li>`;
  }).join('');
  return `\n<div class="impact" data-impact="measured"${earlier ? ' data-earlier=""' : ''}>${head('measured', 'Measured')}
<ul class="impact-metrics">${metrics}</ul>
${field('Condition', impact.condition)}
${field('Evidence', impact.evidence)}</div>${comparison(impact)}`;
}

// The live client turns a marked ID into a copy button; without JavaScript it stays plain, selectable text.
function idMark(id: string, shown: string, tag: 'span' | 'dd'): string {
  const copy = isReportId(id) ? ` data-copy-id="${esc(id)}" title="${esc(id)}"` : '';
  return `<${tag} class="id"${copy}>${text(shown)}</${tag}>`;
}

function periodComparison(store: Store, view: ListView) {
  const data = store.trends(view);
  const { current, previous } = data;
  const link = (patch: ReportFilters) => '/' + listQuery({ ...view, ...patch, mode: undefined, page: 1 });
  const move = (direction: number, label: string) => {
    const shift = (day: string) => new Date(Date.parse(day) + direction * current.days.length * 86400000).toISOString().split('T')[0];
    const target = { ...view, from: shift(current.from), to: shift(current.to) };
    try { trendPeriods(target); } catch { return ''; }
    return `<a href="/${esc(listQuery(target))}">${label}</a>`;
  };
  function measure(key: 'total' | 'open' | 'resolved', label: string, filter: ReportFilters) {
    // A narrower status selection must never be widened by a zero-count link.
    if (key === 'resolved' && view.status && view.status !== 'resolved') {
      return '<div data-series="resolved"><h2>Resolved</h2><span>Outside status filter</span></div>';
    }
    const diff = current[key] - previous[key];
    const delta = (diff > 0 ? '+' : '') + diff;
    const rate = previous[key] ? ' (' + (diff > 0 ? '+' : '') + Number((100 * diff / previous[key]).toFixed(1)) + '%)' : '';
    const prior = { ...filter, from: previous.from, to: previous.to };
    return `<div data-series="${key}"><h2>${label}</h2>
      <a class="currentCount" href="${esc(link(filter))}">${current[key]}</a>
      <span>${delta}${rate}</span>
      <a class="priorCount" href="${esc(link(prior))}">Previous ${previous[key]}</a></div>`;
  }
  const window = (period: typeof current) => `${period.from} – ${period.to}`;
  return `<div class="trends">
    <div class="periodHead"><h1>${current.days.length}-day comparison</h1>
    <nav aria-label="Change period">${move(-1, '← Earlier')}${move(1, 'Later →')}</nav></div>
    <p class="periodRange"><strong>${window(current)}</strong> vs ${window(previous)} · UTC</p>
    <div class="periodTotals">${measure('total','Filed',{})}${measure('open','Still open',{open:'yes'})}${measure('resolved','Resolved',{status:'resolved'})}</div>
    <p class="periodNote">Grouped by filing date. Status reflects today, including changes made after each period.</p>
    ${trends(data, link)}</div>`;
}

function renderList(store: Store, view: ListView, dataLabel: string): string {
  const { status, kind, page, mode, ...criteria } = view;
  const narrowed = !!(criteria.q || criteria.tool || criteria.from || criteria.to || criteria.note || criteria.age || criteria.outcome || criteria.measurement || criteria.summary || criteria.metric || criteria.unit || criteria.open || criteria.queue);
  const counts = store.counts(criteria);
  const header = `<details class="refine" open><summary>Search &amp; filters</summary><div id="facets">${filters(view, counts)}</div>${explorer(view, store.tools())}</details>`;
  if (mode === 'trends') {
    return shell('Papercuts trends', `${header}<div id="results">${controls(view)}${periodComparison(store, view)}</div>`, dataLabel);
  }
  if (mode) {
    const panel = analysis(store.insights(view), patch => {
      // Measured includes regressions. Keep the narrower scope when drilling into its count.
      const measurement = view.measurement === 'worsened' ? 'worsened' : patch.measurement ?? view.measurement;
      return '/' + listQuery({ ...view, ...patch, measurement, mode: undefined, page: 1 });
    });
    return shell('Papercuts analysis', `${header}<div id="results">${controls(view)}${panel}</div>`, dataLabel);
  }
  const rows = store.list(PAGE_SIZE + 1, (page - 1) * PAGE_SIZE, status, kind, criteria);
  const hasMore = rows.length > PAGE_SIZE && page < MAX_PAGE;
  const query = esc(listQuery(view));
  let content: string;
  if (rows.length === 0) {
    if (page === 1 && !status && !kind && !narrowed) {
      content = `<div class="empty"><h2>No reports yet</h2><p>Reports show up here after a tool call to <code>report_papercut</code>. In Claude Code, ask Claude to report a papercut when a tool gets in your way.</p></div>`;
    } else {
      const title = page > 1 ? 'Nothing on this page' : status && !kind ? `No ${statusLabel[status].toLowerCase()} reports` : 'No matching reports';
      const hint = page > 1 ? 'This page is past the last report.' : 'Change your search or reset the filters.';
      content = `<div class="empty"><h2>${title}</h2><p>${hint}</p><p class="actions"><a class="button" href="/">Show all reports</a></p></div>`;
    }
  } else {
    content = `<ol class="reports">${rows.slice(0, PAGE_SIZE).map(r => {
      const st: Status = isStatus(r.status) ? r.status : 'new';
      const summary = text(r.summary);
      const head = isReportId(r.id) ? `<a href="/reports/${esc(encodeURIComponent(r.id))}${query}">${summary}</a>` : summary;
      return `<li class="report stitched" data-status="${st}"><h2 class="summary">${head}</h2><p class="state badge" data-status="${st}">${esc(statusLabel[st])}</p><p class="meta">${kindMark(r.kind)}<span class="tool">${text(r.tool)}</span>${when(r.created_at)}${age(r.created_at, st)}</p>${idMark(r.id, r.id.slice(0, 11), 'span')}<button class="peek" hidden aria-controls="preview">Preview</button></li>`;
    }).join('')}</ol>`;
  }
  const pageHref = (n: number) => '/' + esc(listQuery({ ...view, page: n }));
  const pager = page > 1 || hasMore
    ? `<nav class="pager" aria-label="Pages">${page > 1 ? `<a href="${pageHref(page - 1)}" rel="prev">${view.sort ? 'Previous' : 'Newer'}</a>` : '<span></span>'}<span class="page-num">Page ${page}</span>${hasMore ? `<a href="${pageHref(page + 1)}" rel="next">${view.sort ? 'Next' : 'Older'}</a>` : '<span></span>'}</nav>`
    : '';
  // The tool-call summary stays off the brand-new empty screen and later pages.
  const summary = page === 1 && counts.some(row => row.total > 0) ? impactSummary(store.impactSummary(kind, criteria), kind, status, narrowed) : '';
  const overview = page === 1 ? charts(store.aggregate(view), tool => '/' + listQuery({ ...view, page: 1, tool })) : '';
  const total = counts.reduce((n, row) => (!status || row.status === status) && (!kind || row.kind === kind) ? n + row.total : n, 0);
  const queues = store.queues(view);
  const names = { untriaged: 'New without notes', followup: 'Open with notes', stale: 'Idle for 7+ days' };
  const links = (Object.keys(names) as (keyof typeof names)[]).map(queue => {
    const target = listQuery({ ...view, page: 1, queue });
    return `<a href="/${esc(target)}"${view.queue === queue ? ' aria-current="page"' : ''}><strong>${queues[queue]}</strong> ${names[queue]}</a>`;
  }).join('');
  const start = (page - 1) * PAGE_SIZE;
  const body = `${header}<div id="results">${controls(view)}
<details class="reviewQueues"${view.queue ? " open" : ""}><summary>Review queues</summary>
<nav aria-label="Review queues">${links}</nav>
<div class="savedViews" hidden><button class="saveView">Save this view</button></div><p class="viewHint"></p></details>
<div class="queueBar"><h1>Reports <small>${rows.length && total > PAGE_SIZE ? (start+1)+'–'+Math.min(start+PAGE_SIZE,total)+' of ' : ''}${total}</small></h1>
<button class="density" hidden aria-pressed="false">Compact</button>
${overview ? '<a href="#overview">Overview ↓</a>' : ''}</div>
<p class="reviewReceipt" role="status"></p>
<div class="desk"><div class="queue">${content}${pager}</div>
<aside id="preview" aria-label="Report preview" class="inspector" hidden>
<div class="previewNav"><button class="prevPeek" aria-label="Previous preview">↑</button><span></span><button class="nextPeek" aria-label="Next preview">↓</button><button class="closePeek">Close</button></div>
<div class="previewBody" aria-live="polite"></div></aside></div>
<section id="overview">${overview}${summary ? '<a class="jump" href="#impact-summary-h">View impact summary ↓</a>' : ''}${summary}</section></div>`;
  return shell('Papercuts reports', body, dataLabel);
}

function adjacent(store: Store, id: string, view: ListView) {
  const row = store.neighbors(id, view);
  const link = (target: string | null, position: number, label: string) => {
    const page = Math.ceil(position / PAGE_SIZE);
    return target && isReportId(target) && page <= MAX_PAGE
      ? `<a href="/reports/${target}${esc(listQuery({ ...view, page }))}">${label}</a>` : '';
  };
  return `<nav class="adjacent" aria-label="Matching reports">${row && row.total > 1 ?
    `${link(row.previous, row.position - 1, 'Previous report')}<span>${row.position} of ${row.total}</span>${link(row.next, row.position + 1, 'Next report')}` : ''}</nav>`;
}

function renderDetail(r: Report, csrf: string, saved: Status | 'note' | null, dataLabel: string, query: string, navigation: string): string {
  const suffix = esc(query);
  const st: Status = isStatus(r.status) ? r.status : 'new';
  const shown = r.details === null ? null : clean(r.details);
  const details = shown === null || shown.trim() === ''
    ? '<p class="none">No details were included with this report.</p>'
    : `<pre class="details">${esc(shown.slice(0, MAX_DETAILS_SHOWN))}</pre>${shown.length > MAX_DETAILS_SHOWN ? `<p class="note">Showing the first ${MAX_DETAILS_SHOWN.toLocaleString('en-US')} of ${shown.length.toLocaleString('en-US')} characters.</p>` : ''}`;
  const hasPostmortem = r.cause !== null || r.resolution !== null || r.prevention !== null;
  const noChange = r.completion_comment !== null && r.completion_outcome === 'no_change';
  const commentBlock = r.completion_comment === null ? '' : `
<p class="completion-comment"><span class="field-label">${noChange ? 'AI completion comment (no changes)' : 'AI completion comment'}</span><span class="details">${text(r.completion_comment)}</span></p>`;
  const outcomeNote = r.completion_comment === null ? ''
    : !hasPostmortem ? '\n<p class="note">No earlier fix was recorded.</p>'
    : noChange ? '\n<p class="note">Earlier fix record preserved below.</p>'
    : '';
  const postmortemBlock = !hasPostmortem ? '' : `
<dl>
<dt>Cause</dt><dd class="details">${text(r.cause ?? '')}</dd>
<dt>Corrective action</dt><dd class="details">${text(r.resolution ?? '')}</dd>
<dt>Recurrence prevention</dt><dd class="details">${text(r.prevention ?? '')}</dd>
</dl>`;
  const record = r.completion_comment === null && !hasPostmortem ? '' : `<section class="resolution" aria-labelledby="resolution-h">
<h2 id="resolution-h">Last recorded resolution</h2>${commentBlock}${outcomeNote}${impactBlock(r, hasPostmortem, noChange && hasPostmortem)}${postmortemBlock}
</section>`;
  const buttons = statuses.map(s => s === st
    ? `<button type="button" disabled aria-current="true" class="status-current" data-status="${s}">${esc(statusLabel[s])}</button>`
    : `<button type="submit" name="status" value="${s}" data-status="${s}">${s === 'resolved' ? 'Mark resolved' : s === 'reviewing' ? 'Start reviewing' : 'Reopen as new'}</button>`).join('');
  const body = `<div class="detail-nav"><nav class="back" aria-label="Back"><a href="/${suffix}">${query ? 'Back to reports' : 'All reports'}</a></nav>${navigation}</div><a href="/issues?id=${r.id}#issue">View issue</a>
${saved === 'note' ? `<p class="banner" role="status">${r.human_note ? 'Note saved.' : 'Note cleared.'}</p>` : saved === st ? `<p class="banner" role="status" data-status="${saved}">Status changed to ${esc(statusLabel[saved])}.</p>` : ''}
<article>
<header class="detail-head">
<h1>${text(r.summary)}</h1>
<p class="meta"><span class="sr-only">Kind </span>${kindMark(r.kind)}<span class="tool"><span class="sr-only">Tool </span>${text(r.tool)}</span><span><span class="sr-only">Reported </span>${when(r.created_at)}</span>${age(r.created_at, st)}<a href="/${esc(listQuery({ tool: r.tool, page: 1 }))}">All reports for this tool</a></p>
</header>
<section class="status-bar" aria-labelledby="status-h">
<h2 id="status-h" class="bar-label">Status</h2>
<form method="post" action="/reports/${esc(encodeURIComponent(r.id))}/status${suffix}" class="statuses"><input type="hidden" name="csrf" value="${esc(csrf)}">${buttons}</form>
</section>
<section class="detail-body" aria-labelledby="details-h">
<h2 id="details-h" class="sr-only">Details</h2>
${details}
</section>
<section class="human-note" aria-labelledby="note-h">
<h2 id="note-h">Human note</h2>
<p class="details"${r.human_note ? '' : ' hidden'}>${text(r.human_note ?? '')}</p>
<details${r.human_note ? '' : ' open'}><summary${r.human_note ? '' : ' hidden'}>Edit note</summary>
<form method="post" action="/reports/${esc(encodeURIComponent(r.id))}/note${suffix}">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<label for="note">Feedback for the AI reviewer</label>
<div><input id="note" type="text" name="note" autocomplete="off" aria-describedby="note-help" pattern=".{0,${MAX_NOTE}}" value="${text(r.human_note ?? '')}"><button type="submit">Save note</button></div>
<p id="note-help">One line, up to ${MAX_NOTE} characters. Omit sensitive data.${r.human_note ? ' Save an empty note to clear it.' : ''}</p>
</form>
</details>
</section>
${record}
<footer class="detail-foot" aria-labelledby="facts-h">
<h2 id="facts-h" class="sr-only">About this report</h2>
<dl class="facts"><div class="fact"><dt>Updated</dt><dd>${when(r.updated_at)}</dd></div><div class="fact"><dt>Report ID</dt>${idMark(r.id, r.id, 'dd')}</div></dl>
</footer>
</article>`;
  return shell(`${clean(r.summary).slice(0, 80)} (Papercuts)`, body, dataLabel);
}

const css = issueCss + `:root{color-scheme:light dark;--bg:#fafaf9;--surface:#f2f2ef;--ink:#18181b;--muted:#5c5c66;--hairline:#e6e6e2;--hairline-strong:#c9c9c2;--status-new:var(--muted);--status-reviewing:#9a5b00;--status-resolved:#18634b;--regressed:#b42331;--focus:#1d4ed8;
--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:root{--bg:#131315;--surface:#1c1c20;--ink:#ececef;--muted:#9898a3;--hairline:#27272c;--hairline-strong:#3d3d45;--status-new:var(--muted);--status-reviewing:#eab308;--status-resolved:#34d399;--regressed:#ff928e;--focus:#7aa2ff}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.6 var(--sans);-webkit-font-smoothing:antialiased}
a{color:inherit;text-underline-offset:.22em}
:focus-visible{outline:2px solid var(--focus);outline-offset:3px;border-radius:3px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.wrap{max-width:48rem;margin:0 auto;padding:0 clamp(1.25rem,4vw,2.25rem)}
.top{padding:clamp(1.5rem,3.5vw,2.25rem) 0 1.25rem;display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.2rem 1.25rem}
.mark{font:italic 700 1.4rem/1.15 "Iowan Old Style",Palatino,Georgia,serif;letter-spacing:-.015em;text-decoration:none}
.brand-nav{display:flex;align-items:center;gap:1.4rem}
.mark:hover{opacity:.72}
.tag{margin:0;color:var(--muted);font-size:.85rem}
main{padding:1.25rem 0 3.5rem;min-height:66vh}
h1,h2{margin:0;text-wrap:balance;font-weight:600;color:var(--ink)}
time{font-variant-numeric:tabular-nums}
.id,.path,code{font-family:var(--mono);font-size:.82em}
code{background:var(--surface);padding:.1em .35em;border-radius:4px}
[data-status=new]{--tone:var(--status-new)}
[data-status=reviewing]{--tone:var(--status-reviewing)}
[data-status=resolved]{--tone:var(--status-resolved)}
.badge,.status-current,.banner{display:inline-flex;align-items:center;gap:.45rem}
.badge::before,.status-current::before,.banner::before{content:"";flex:none;display:inline-block}
:is(.badge,.status-current,.banner)[data-status=new]::before{width:7px;height:7px;border-radius:999px;background:var(--tone)}
:is(.badge,.status-current,.banner)[data-status=reviewing]::before{width:7px;height:7px;border-radius:999px;border:1.75px solid var(--tone);background:transparent}
:is(.badge,.status-current,.banner)[data-status=resolved]::before{width:8px;height:2px;border-radius:1px;background:var(--tone)}
.list-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.75rem 1.5rem;padding-bottom:.25rem;border-bottom:1px solid var(--hairline)}
.page-title{font-size:clamp(1.5rem,3vw,1.75rem);line-height:1.2;letter-spacing:-.028em;padding-bottom:.6rem}
.kind{display:inline-flex;align-items:center;gap:.3rem;font-weight:600;color:var(--muted)}
.kind svg{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
[data-kind=failure]{color:#b42331}
[data-kind=inefficiency]{color:#915608}
[data-kind=confusing]{color:#6446ad}
[data-kind=missing]{color:#126789}
@media (prefers-color-scheme:dark){
[data-kind=failure]{color:#ff928e}
[data-kind=inefficiency]{color:#f1be73}
[data-kind=confusing]{color:#bda5ff}
[data-kind=missing]{color:#7cccf2}
}
.filter ul{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:0 1.25rem}
.filter a{position:relative;gap:.35rem;display:inline-flex;align-items:center;min-height:2.75rem;padding:.5rem 0;font-size:.9rem;color:var(--muted);text-decoration:none;transition:color .12s ease}
.filter a:hover{color:var(--ink)}
.filter a[aria-current]{color:var(--ink);font-weight:600}
.filter a[aria-current]::after{content:"";position:absolute;left:0;right:0;bottom:-.25rem;height:2px;background:var(--ink)}
.count{font-size:.9em;font-weight:500;color:var(--muted);font-variant-numeric:tabular-nums}
.kinds{border-bottom:1px solid var(--hairline);padding:.25rem 0}
.kinds ul{justify-content:space-between;gap:0 .75rem}
.kinds a{font-size:.85rem}
.kinds a:hover .kind{text-decoration:underline;text-underline-offset:.22em}
.reports{list-style:none;margin:0;padding:0}
.report{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:.3rem 1.25rem;padding:1.1rem 0}
.report .id{justify-self:end;font-size:.75rem;color:var(--muted)}
button.copy-id{display:inline;user-select:text;-webkit-user-select:text;min-height:0;gap:0;font:inherit;font-weight:inherit;color:inherit;background:none;border:0;margin:-.3rem -.35rem;padding:.3rem .35rem;border-radius:4px;cursor:pointer;text-align:inherit;overflow-wrap:anywhere;text-decoration:underline dotted transparent;text-underline-offset:.2em;transition:color .12s ease,text-decoration-color .12s ease}
button.copy-id:hover:not(:disabled){background:none;border:0;color:var(--ink);text-decoration-color:currentColor}
button.copy-id:active:not(:disabled){background:var(--surface)}
#copy-toast{position:absolute;left:0;top:0;z-index:10;box-sizing:border-box;width:max-content;max-width:min(24rem,calc(100vw - 1rem));padding:.5rem .8rem;border-radius:6px;background:var(--ink);color:var(--bg);font-size:.84rem;line-height:1.45;overflow-wrap:anywhere;box-shadow:0 4px 16px rgb(0 0 0/.18);opacity:0;visibility:hidden;pointer-events:none;transition:opacity .15s ease,visibility .15s}
#copy-toast[data-state]{opacity:1;visibility:visible}
#copy-toast[data-state=error]{background:var(--regressed);color:var(--bg)}
#copy-toast .id{display:block;font-size:.92em}
.summary{font-size:1.05rem;font-weight:500;line-height:1.42;letter-spacing:-.012em;overflow-wrap:anywhere}
.summary a{display:block;padding:.5rem 0 .2rem;margin:-.5rem 0 -.2rem;text-decoration:none}
.summary a:hover{text-decoration:underline}
.state{justify-self:end;margin:0;font-size:.82rem;font-weight:500;color:var(--tone);white-space:nowrap}
.meta{margin:0;display:flex;flex-wrap:wrap;align-items:center;gap:.2rem 1.1rem;color:var(--muted);font-size:.84rem;line-height:1.45}
.tool{color:var(--ink);font-weight:500;overflow-wrap:anywhere}
.pager{display:flex;justify-content:space-between;align-items:center;gap:1rem;margin-top:1.75rem;font-size:.88rem;color:var(--muted)}
.pager a{display:inline-flex;align-items:center;min-height:2.75rem;padding:.4rem .25rem;color:var(--ink);font-weight:500;text-decoration:none}
.pager a:hover{text-decoration:underline}
.page-num{font-variant-numeric:tabular-nums}
.empty,.notice{max-width:34rem;padding:2.5rem 0}
.empty h2,.notice h1{font-size:1.35rem;line-height:1.3;letter-spacing:-.02em;margin-bottom:.6rem}
.empty p,.notice p{margin:.5rem 0;color:var(--muted)}
.empty .actions{margin-top:1.25rem}
.button,button{font:inherit;font-size:.875rem;font-weight:500;display:inline-flex;align-items:center;justify-content:center;gap:.45rem;min-height:2.75rem;padding:.5rem .95rem;border:1px solid var(--hairline-strong);border-radius:6px;background:transparent;color:var(--ink);text-decoration:none;cursor:pointer;transition:background-color .12s ease,border-color .12s ease,color .12s ease}
.button:hover,button:hover:not(:disabled){background:var(--ink);border-color:var(--ink);color:var(--bg)}
.back{margin:0 0 1.5rem}
.back a{display:inline-flex;align-items:center;gap:.35rem;min-height:2.75rem;margin:-.5rem 0;font-size:.88rem;color:var(--muted);text-decoration:none;transition:color .12s ease}
.back a::before{content:"\\2039";font-size:1.1em;line-height:1}
.back a:hover{color:var(--ink)}
.banner{display:flex;margin:0 0 1.5rem;padding:.65rem .95rem;border-radius:6px;background:var(--surface);font-size:.88rem;font-weight:500;color:var(--ink)}
.feedback{font-size:.88rem;line-height:1.5;font-weight:500;color:var(--muted)}
.feedback:not(:empty){margin-top:.6rem}
.status-bar .feedback{flex-basis:100%;margin:0}
.feedback[data-state=saved]{color:var(--status-resolved)}
.feedback[data-state=saving]{color:var(--status-reviewing)}
.feedback[data-state=error],#connection{color:#b42331}
@media (prefers-color-scheme:dark){.feedback[data-state=error],#connection{color:#ff928e}}
button:disabled:not(.status-current){opacity:.6;cursor:wait}
.detail-head h1{font-size:clamp(1.45rem,3.4vw,2rem);line-height:1.24;letter-spacing:-.028em;overflow-wrap:anywhere}
.detail-head .meta{margin-top:.65rem;font-size:.88rem}
.status-bar{display:flex;flex-wrap:wrap;align-items:center;gap:.6rem 1.15rem;margin:1.5rem 0 2rem}
.bar-label{font-size:.82rem;font-weight:500;color:var(--muted)}
.statuses{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem}
.status-current:disabled{cursor:default;background:var(--surface);border-color:transparent;color:var(--tone);font-weight:600;padding:.5rem .85rem}
.detail-body{margin:0 0 2.5rem}
.details{margin:0;padding:0;background:transparent;border:0;font:1rem/1.65 var(--sans);color:var(--ink);white-space:pre-wrap;overflow-wrap:anywhere;max-width:66ch}
.note,.none{margin:0;color:var(--muted);font-size:.92rem;line-height:1.6}
.note{margin-top:1.25rem}
.human-note summary{cursor:pointer;color:var(--muted);font-size:.9rem;margin-top:.5rem}
.human-note form,.human-note h2{margin-bottom:.6rem}
.human-note form{margin-top:.65rem}
.human-note label,#note-help{font-size:.85rem;color:var(--muted)}
.human-note form div{display:flex;gap:.5rem;margin:.35rem 0}
#note{flex:1;min-width:0;background:var(--bg);color:var(--ink);border:1px solid var(--hairline-strong);border-radius:6px;font:inherit;padding:.4rem .65rem}
#note-help{margin:0}
.human-note,.resolution{padding:1.25rem 0 2rem;border-top:1px solid var(--hairline)}
.human-note h2,.resolution h2{font-size:1.12rem;letter-spacing:-.01em}
.resolution dl{margin:0}
.resolution dt{margin:1rem 0 .2rem;font-size:.85rem;font-weight:600;color:var(--muted)}
.completion-comment{margin:1rem 0 0;padding:.75rem .95rem;border-radius:6px;background:var(--surface)}
.completion-comment .field-label{display:block;margin:0 0 .2rem;font-size:.85rem;font-weight:600;color:var(--muted)}
.completion-comment .details{display:block}
.detail-foot{padding-top:1.25rem;border-top:1px solid var(--hairline)}
.facts{margin:0;display:flex;flex-wrap:wrap;gap:.85rem 2.25rem;font-size:.84rem}
.fact{display:flex;flex-direction:column;gap:.15rem;min-width:0}
.facts dt{color:var(--muted);font-size:.78rem}
.facts dd{margin:0;color:var(--ink);overflow-wrap:anywhere}
.foot{border-top:1px solid var(--hairline);padding:1.25rem 0 2.5rem;color:var(--muted);font-size:.78rem}
.foot p{margin:0;overflow-wrap:anywhere}
.impact-summary{margin:1.25rem 0 .5rem;padding:1rem 1.1rem 1.05rem;border-radius:8px;background:var(--surface)}
.impact-summary-head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.1rem 1rem}
.impact-summary h2{font-size:.95rem;letter-spacing:-.005em}
.impact-scope{margin:0;font-size:.8rem;color:var(--muted)}
.impact-groups{margin-top:.7rem;display:grid;gap:.75rem}
.impact-group{min-width:0}
.impact-group+.impact-group{padding-top:.75rem;border-top:1px solid var(--hairline)}
.impact-group h3{margin:0;font-size:.82rem;font-weight:600;color:var(--muted)}
.tc-units{list-style:none;margin:.4rem 0 0;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr));gap:.75rem 1.5rem}
.tc-row{min-width:0}
.tc-figure{margin:0;display:flex;flex-wrap:wrap;align-items:baseline;gap:.15rem .5rem}
.tc-value{font-size:1.65rem;line-height:1.15;font-weight:650;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.tc-row[data-direction=reduced] .tc-value{color:var(--status-resolved)}
.tc-row[data-direction=increased] .tc-value{color:var(--regressed)}
.tc-label{font-size:.9rem;font-weight:500}
.tc-detail{margin:.15rem 0 0;display:flex;flex-wrap:wrap;gap:0 .9rem;font-size:.84rem;color:var(--muted);font-variant-numeric:tabular-nums}
.tc-range{color:var(--ink)}
.tc-mix{margin:.1rem 0 0;font-size:.8rem;color:var(--muted)}
.tc-empty{margin:.35rem 0 0;display:flex;flex-wrap:wrap;align-items:baseline;gap:.2rem .6rem}
.tc-unmeasured{font-size:1rem;font-weight:600;color:var(--ink)}
.tc-empty-note{font-size:.84rem;font-weight:400;color:var(--muted)}
.coverage{list-style:none;margin:.75rem 0 0;padding:.65rem 0 0;border-top:1px solid var(--hairline-strong);display:flex;flex-wrap:wrap;gap:.15rem 1.1rem;font-size:.82rem;color:var(--muted);font-variant-numeric:tabular-nums}
.coverage strong{color:var(--ink);font-weight:600}
.coverage-main{color:var(--ink)}
.impact-fine{margin:.4rem 0 0;font-size:.76rem;line-height:1.5;color:var(--muted)}
.trend{display:inline-flex;align-items:center;gap:.35rem;font-size:.75rem;font-weight:600;white-space:nowrap;color:var(--muted)}
.trend::before{content:"";width:6px;height:6px;border-radius:999px;background:currentColor}
.trend:is([data-trend=improved],[data-direction=reduced]){color:var(--status-resolved)}
.trend:is([data-trend=regressed],[data-direction=increased]){color:var(--regressed)}
.impact{margin:1.25rem 0 0;padding:.8rem .95rem .9rem;border:1px solid var(--hairline-strong);border-radius:6px}
.impact-head{margin:0;display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.2rem .75rem}
.impact-title,.impact-label{font-size:.85rem;font-weight:600;color:var(--muted)}
.impact-badge{font-size:.75rem;font-weight:600;padding:.05rem .5rem;border-radius:999px;background:var(--surface);color:var(--muted);white-space:nowrap}
.impact-badge[data-impact=measured]{color:var(--ink)}
.impact-metrics{list-style:none;margin:.35rem 0 0;padding:0}
.metric{padding:.6rem 0;border-bottom:1px solid var(--hairline);min-width:0}
.metric-head{margin:0;display:flex;flex-wrap:wrap;align-items:baseline;gap:.1rem .6rem;font-size:.9rem}
.impact-cat{font-size:.7rem;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.metric-name{font-weight:600}
.metric-scope{color:var(--muted);overflow-wrap:anywhere;min-width:0}
.metric-values{margin:.15rem 0 0;display:flex;flex-wrap:wrap;align-items:baseline;gap:.1rem .85rem;font-size:.92rem;font-variant-numeric:tabular-nums}
.metric-change{overflow-wrap:anywhere}
.metric-delta{color:var(--muted);font-size:.85rem}
.impact-field{margin:.6rem 0 0}
.impact-label{display:block;margin:0 0 .1rem}
.impact-text{display:block;white-space:pre-wrap;overflow-wrap:anywhere;max-width:66ch}
.impact-muted{margin:.35rem 0 0;color:var(--muted);font-size:.9rem}
@media (max-width:43rem){
.kinds ul{display:grid;grid-template-columns:repeat(3,auto)}
.kinds a{flex-wrap:wrap;row-gap:0}
}
@media (max-width:34rem){
.top{flex-direction:column;gap:.2rem;padding-bottom:.9rem}
main{padding-top:.9rem;padding-bottom:2.5rem}
.list-head{flex-direction:column;align-items:stretch;gap:.25rem}
.page-title{padding-bottom:.25rem}
.filter ul{justify-content:space-between;gap:0 .65rem}
.filter a{font-size:.82rem}
.report{padding:1rem 0}
.report .state{grid-area:1/1;justify-self:start}
.report .id{grid-area:1/2}
.report .summary,.report .meta{grid-column:1/-1}
.status-bar{flex-direction:column;align-items:stretch;gap:.6rem;margin:1.25rem 0 1.75rem}
.statuses{gap:.45rem}
.statuses button{flex:1 1 auto}
.facts{flex-direction:column;gap:.75rem}
}
@media (max-width:23rem){
.kinds ul{grid-template-columns:repeat(2,auto);justify-content:start;column-gap:2rem}
}
${chartStyles}
${analysisStyles}
.workbench,.modes,.ranges,.applied,.detail-nav,.adjacent{display:flex;align-items:center;flex-wrap:wrap;gap:.35rem 1rem;font-size:.85rem}
.workbench,.detail-nav{justify-content:space-between;padding:.75rem 0}
.detail-nav .back{margin:0}
.adjacent span,.ranges{color:var(--muted);font-variant-numeric:tabular-nums}
.workbench a,.applied a,.adjacent a{display:inline-flex;align-items:center;min-height:2rem;text-decoration:none}
.workbench a:hover,.adjacent a:hover{text-decoration:underline}
.modes{gap:0;background:var(--surface);border-radius:6px}
.modes a{padding:0 .9rem;border-radius:6px;font-weight:600}
.modes [aria-current]{background:var(--ink);color:var(--bg)}
.export{font-weight:500}
.applied{gap:.4rem;padding-bottom:.75rem}
.applied a{display:block;padding:.28rem .65rem;background:var(--surface);border:1px solid var(--hairline);border-radius:1rem;overflow-wrap:anywhere;max-width:100%}
.applied a:hover{border-color:var(--muted)}
@media(max-width:43rem){.ranges{order:3;width:100%}.workbench{column-gap:.35rem}.modes a{padding:0 .55rem}}
.wrap:has(.explorer){max-width:72rem}
.wrap:has(.explorer) main{padding-top:.5rem}
.explorer{display:grid;grid-template-columns:minmax(10rem,2fr) minmax(7rem,1.2fr) 7rem 9rem repeat(2,9rem) auto auto;gap:.7rem;align-items:end;padding:1rem 0;border-bottom:1px solid var(--hairline);font-size:.83rem}
.explorer label{min-width:0;font-weight:500;color:var(--muted)}
.explorer input,.explorer select{display:block;width:100%;min-width:0;height:2.6rem;margin-top:.2rem;background:var(--bg);color:var(--ink);border:1px solid var(--hairline-strong);border-radius:5px;padding:0 .5rem;font:400 .9rem var(--sans)}
.explorer a,.explorer button{display:grid;place-items:center;min-height:2.6rem}
.explorer button{background:var(--ink);color:var(--bg)}
.explorer button:hover{opacity:.82}
.jump{display:block;width:fit-content;margin:.65rem 0 0 auto;font-size:.8rem;color:var(--muted)}
#impact-summary-h{scroll-margin:1rem}
.age{font-variant-numeric:tabular-nums}
@media(max-width:67rem){.explorer{grid-template-columns:repeat(5,minmax(0,1fr))}.explorer label:first-of-type{grid-column:span 2}.explorer button{grid-column:span 2}}
@media(max-width:43rem){.explorer{grid-template-columns:repeat(2,minmax(0,1fr))}.explorer label:nth-of-type(4){grid-column:span 2}.explorer button{grid-column:auto}.explorer input,.explorer select{font-size:1rem;padding:0 .25rem}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
[hidden]{display:none!important}
${inboxCss}
${trendCss}
${reviewCss}
.periodHead,.periodHead nav{display:flex;align-items:center;justify-content:space-between;gap:.5rem 1rem;flex-wrap:wrap}
.periodHead{margin-top:.6rem}
.periodHead h1{font-size:clamp(1.5rem,3vw,2rem);letter-spacing:-.03em}
.periodHead a,.periodRange,.periodNote,.periodTotals{font-size:.875rem;font-variant-numeric:tabular-nums}
.periodHead a{padding:.6rem 0;color:var(--accent)}
.periodRange,.periodNote,.periodTotals .priorCount{color:var(--muted)}
.periodRange strong{color:var(--accent)}
.periodTotals{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-block:1px solid var(--line);margin:1.1rem 0 .65rem;padding:1rem 0}
.periodTotals div+div{border-left:1px solid var(--line);padding-left:clamp(.4rem,3vw,3rem)}
.periodTotals h2{font-size:.95rem}
.periodTotals .currentCount{font-size:clamp(1.6rem,3vw,2.25rem);font-weight:650;color:var(--accent);text-decoration:none;margin-right:.5rem}
.periodTotals .priorCount{display:block;width:fit-content}
.periodTotals a:hover{text-decoration:underline}
@media(max-width:38rem){.periodTotals span{display:block}.periodTotals,.periodTotals h2,.periodRange,.periodNote{font-size:.78rem}.periodHead nav{width:100%}.periodRange strong{display:block}}
`;

// ---------- HTTP plumbing ----------

const faviconSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M7 3h12l7 7v17a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" fill="#fafaf9" stroke="#18181b" stroke-width="2.2" stroke-linejoin="round"/><path d="M19 3v6a1 1 0 0 0 1 1h6" fill="#e6e6e2" stroke="#18181b" stroke-width="2" stroke-linejoin="round"/><path d="M10 13h6M10 18h4" stroke="#5c5c66" stroke-width="2" stroke-linecap="round"/><path d="M11 25L27 14" stroke="#c42836" stroke-width="3.2" stroke-linecap="round"/></svg>\n';
// 32x32 PNG-encoded ICO fallback matching faviconSvg for clients requesting /favicon.ico.
const faviconIco = Buffer.from(
  'AAABAAEAICAAAAEAIABmAwAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAAgAAAAIAgGAAAAc3p69AAAAxtJREFUeJzEl19IU1Ecx793y3DlCpdrc1tTpwshSPTB6B8+iCKmIEUEEhSpTTAqMaQiJUKylj5kGCZYEPhQvfgYVJChUPZgmobgvzKd21zLUkudu7ez4dbudW73bg4/cLnn/s65v9/3nvP7Hc4VYZMRYZPZwjXEx8cn0DRlpChkA9QuCIBhMEBRzkKz2fyV7zsU16BUqt4R81GECBExRUQc4SuCI0AjUSjoBYrQ2tqCvLxc8EWr1bnvBkMJWlraphjGkWW1WkeDvcfKgbi4xVhXcFc7PT0NoWAwlKK8vERNUVGdruUMNj4iSegRQdOi7mAiIlYFfEVEtAz5iOCWIeNprKYCb/T6FAwPjyAj4+CaPuJKzTCiLtJMJteyb5+IPZBiECKVlZeRmBhwuTVyuVzGNbJmgCEyfdoQQkFBvvviQvYDZGYe8vikAgpYD6OxCUNDw377UlP1qK6+GPB9MfmW/OjtOC5V3FaJVRfSLP0LggQEQiQKnMeO8W8wSuVI2LLV9Xh2LlY8CAsaBAkI9oV+oWmYHrdjurnNE9wNWVmH77CwZ8Afi9+nMHa9DvN9Az6BGcyurDQVjvbej6gA6/MOTDQ2g/676LWZnQ48+PMTg0vzd7jjQ05CbvI5Zn5grLYev7o/sMbFHMtFVfsTLK3jO+Sd0Df57K860V90mhU8Kk6GvQ/vQXapbN3gLsJKQufvOYzXNcL+8g3LLsvLRtKNKoh3SN37AMIV4I/ZrvcYJ1PusNm9NrE0Bkk3r0KWk8Xbj2ABruSaaGiG9UUHy77z8AHobl1DlFzQKU6YgPlPnzFKymtp0uS1iSTR0F6pwO6TRQgFfgJIDU82PYKprZ1ljtm/D7r6GkTvUSNUeAmYfvqMHVwshqaiFKpzxa5yQDjwEsA4VrxtSYoOKXdrIdEnYyPgJUBZfALL0xZEazVQkDYVtXEbKGv+bDabnVk9CPT29v0ftE2CxJoqKM+cEhy8p+ej+07c0sT/DLffz4+J+i258S9knhABry0WUw7XviaDnE6qjMzBCDY2/Bfi+by/HmEnzwiw6X/H/wAAAP//Tk0J0QAAAAZJREFUAwBvbBMdlgOTNAAAAABJRU5ErkJggg==',
  'base64',
);

const securityHeaders = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // same-origin (not no-referrer): browsers send `Origin: null` on form POSTs under no-referrer, which the strict Origin check must refuse.
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};

function send(req: IncomingMessage, res: ServerResponse, status: number, body: string | Buffer, type = 'text/html; charset=utf-8', extra: Record<string, string> = {}) {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, { ...securityHeaders, 'Content-Type': type, 'Content-Length': buf.length, ...extra });
  res.end(req.method === 'HEAD' ? undefined : buf);
}

function readBody(req: IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > max) { settled = true; req.pause(); resolve(null); return; }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', error => { if (!settled) { settled = true; reject(error); } });
  });
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export async function startDashboard(options: DashboardOptions): Promise<Dashboard> {
  const { store } = options;
  const port = options.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid dashboard port');
  const dataLabel = options.dataLabel ?? 'the local Papercuts database';
  const csrf = randomBytes(32).toString('hex'); // per process; only ever embedded in pages served to an allowed Host
  const instance = randomBytes(12).toString('hex');
  let boundPort = 0;

  const fail = (req: IncomingMessage, res: ServerResponse, status: number, title: string, message: string, extra: Record<string, string> = {}) =>
    send(req, res, status, notice(title, message, dataLabel), undefined, extra);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // DNS-rebinding guard: only our own loopback names on our own port.
    const host = (req.headers.host ?? '').toLowerCase();
    const localNames = ['127.0.0.1', 'localhost'];
    if (!localNames.some(name => host === `${name}:${boundPort}` || (boundPort === 80 && host === name))) {
      return send(req, res, 403, 'Open the dashboard using its local loopback URL.', 'text/plain; charset=utf-8');
    }
    const ownOrigin = new URL(`http://${host}`).origin;
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${host}`);
    const path = url.pathname;
    const reportMatch = /^\/reports\/([^/]+)(\/status|\/note|\/review|\/issue)?$/.exec(path);

    if (path === '/issues') {
      if (method !== 'GET' && method !== 'HEAD') return fail(req, res, 405, 'Method not allowed', 'Use GET.');
      return send(req, res, 200, shell('Issues · Papercuts', issueView(store.issues(), url.searchParams, csrf, text, when), dataLabel, false));
    }
    if (path === '/assets/dashboard.js') {
      if (method !== 'GET' && method !== 'HEAD') return fail(req, res, 405, 'Method not allowed', 'This address only supports reading.', { Allow: 'GET, HEAD' });
      return send(req, res, 200, client, 'text/javascript; charset=utf-8');
    }
    if (path === '/assets/dashboard.css') {
      if (method !== 'GET' && method !== 'HEAD') return fail(req, res, 405, 'Method not allowed', 'This address only supports reading.', { Allow: 'GET, HEAD' });
      return send(req, res, 200, css, 'text/css; charset=utf-8', { 'Cache-Control': 'no-cache' });
    }
    if (path === '/favicon.svg') {
      if (method !== 'GET' && method !== 'HEAD') return fail(req, res, 405, 'Method not allowed', 'This address only supports reading.', { Allow: 'GET, HEAD' });
      return send(req, res, 200, faviconSvg, 'image/svg+xml; charset=utf-8', { 'Cache-Control': 'no-cache' });
    }
    if (path === '/favicon.ico') {
      if (method !== 'GET' && method !== 'HEAD') return fail(req, res, 405, 'Method not allowed', 'This address only supports reading.', { Allow: 'GET, HEAD' });
      return send(req, res, 200, faviconIco, 'image/x-icon', { 'Cache-Control': 'no-cache' });
    }

    if ((path === '/' || path === '/summary.json') && method !== 'GET' && method !== 'HEAD') {
      return fail(req, res, 405, 'Method not allowed', 'This address only supports reading.', { Allow: 'GET, HEAD' });
    }

    const status = url.searchParams.get('status') || undefined;
    const kind = url.searchParams.get('kind') || undefined;
    const pageParam = url.searchParams.get('page');
    if (status !== undefined && !isStatus(status)) return fail(req, res, 400, 'Unknown status', 'Filter by new, reviewing or resolved.');
    if (kind !== undefined && !isKind(kind)) return fail(req, res, 400, 'Unknown kind', `Filter by ${kinds.join(', ')}.`);
    if (pageParam !== null && !/^[1-9][0-9]{0,3}$/.test(pageParam)) return fail(req, res, 400, 'Unknown page', 'Page numbers start at 1.');
    const page = pageParam ? Number(pageParam) : 1;
    if (page > MAX_PAGE) return fail(req, res, 400, 'Unknown page', 'That page is out of range.');
    const param = (key: string) => url.searchParams.get(key)?.trim() || undefined;
    const criteria = { q: param('q'), tool: param('tool'), from: param('from'), to: param('to'), sort: param('sort'),
      age: param('age'), outcome: param('outcome'), measurement: param('measurement'), note: param('note'), summary: param('summary'),
      open: param('open'), metric: param('metric'), unit: param('unit'), queue: param('queue') };
    if (!isReportFilters(criteria)) return fail(req, res, 400, 'Invalid filters', 'Check the search length, tool, sort order and UTC date range.');
    const filters = { status, kind, ...criteria };
    const mode = param('mode');
    const view: ListView = { ...filters, page, mode: mode === 'trends' || mode === 'analysis' ? mode : undefined };
    if (mode === 'trends' && (path === '/' || path === '/summary.json')) {
      try {
        const { from, to } = trendPeriods(filters).current;
        Object.assign(filters, { from, to });
        Object.assign(view, { from, to });
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return send(req, res, 400, notice('Choose a shorter comparison', 'Select 1–90 days with room for an equal previous period.', dataLabel,
          `<a class="button" href="/${esc(listQuery({ ...view, from: undefined, to: undefined }))}">Compare the last 14 days</a>`));
      }
    }
    if (path === '/summary.json') {
      const payload = { filters, trends: mode === 'trends' ? store.trends(filters) : undefined, aggregate: store.aggregate(filters), insights: store.insights(filters), impact: store.impactSummary(undefined, filters) };
      return send(req, res, 200, JSON.stringify(payload, null, 2), 'application/json; charset=utf-8',
        { 'Content-Disposition': 'attachment; filename="papercuts-summary.json"' });
    }
    // Sample before rendering so a concurrent commit can never be missed by the next poll.
    if (method === 'GET' && (path === '/' || (reportMatch && !reportMatch[2] && isReportId(reportMatch[1])))) {
      const revision = `${instance}-${store.revision()}-${Math.floor(Date.now() / 86400000)}`;
      res.setHeader('Papercuts-Revision', revision);
      if (req.headers['papercuts-revision'] === revision) {
        res.writeHead(204, securityHeaders);
        return void res.end();
      }
    }
    if (path === '/') return send(req, res, 200, renderList(store, view, dataLabel));

    if (reportMatch) {
      const [, id, action] = reportMatch;
      if (!isReportId(id)) return fail(req, res, 404, 'Report not found', 'No report has that ID.');
      if (!action) {
        if (method !== 'GET' && method !== 'HEAD') return fail(req, res, 405, 'Method not allowed', 'This address only supports reading.', { Allow: 'GET, HEAD' });
        const report = store.get(id);
        if (!report) return fail(req, res, 404, 'Report not found', 'No report has that ID. It may belong to a different database.');
        const savedParam = url.searchParams.get('saved');
        return send(req, res, 200, renderDetail(report, csrf, savedParam === 'note' || isStatus(savedParam) ? savedParam : null, dataLabel, listQuery(view), adjacent(store, id, view)));
      }
      if (method !== 'POST') return fail(req, res, 405, 'Method not allowed', 'Use the form on the report page.', { Allow: 'POST' });
      // Cross-site state change protection: same-origin Origin, Fetch Metadata, form content type, token.
      const origin = req.headers.origin;
      const site = req.headers['sec-fetch-site'];
      const refuse = (why: string) => fail(req, res, 403, 'Request refused', `${why} Reload the report from the dashboard and try again.`);
      if (origin !== ownOrigin) return refuse('The request did not come from this dashboard.');
      if (site !== undefined && site !== 'same-origin') return refuse('The request came from another site.');
      if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return fail(req, res, 415, 'Unsupported request', 'Use the form on the report page.');
      const declared = Number(req.headers['content-length'] ?? 0);
      // A form-encoded Unicode code point can take up to 12 bytes, plus the token and keys.
      const maxBody = action === '/review' ? MAX_NOTE * 24 + 512 : (action === '/note' || action === '/issue') ? MAX_NOTE * 12 + 128 : MAX_BODY;
      const raw = Number.isFinite(declared) && declared <= maxBody ? await readBody(req, maxBody) : null;
      if (raw === null) return fail(req, res, 413, 'Request too large', 'Use the form on the report page.', { Connection: 'close' });
      const form = new URLSearchParams(raw);
      const token = form.get('csrf');
      if (token === null || !sameToken(token, csrf)) return refuse('The page was out of date.');
      if (action === '/issue') {
        const expected = form.get('expected') ?? '';
        const op = form.get('op');
        const other = form.get('other') ?? '';
        const comment = form.get('comment')?.trim();
        const saved = op === 'resolve'
          ? comment && [...comment].length <= 200 && !/[\p{Cc}\u2028\u2029]/u.test(comment) &&
            store.resolveIssue(id, { completion_comment: comment }, expected)
          : isReportId(other) && (op === 'merge' ? store.merge(id, other, expected) : op === 'split' && store.split(id, other, expected));
        if (!saved) return send(req, res, 409, notice('Issue unchanged',
          'The reports or their status may have changed. Review the current list and completion comment before confirming again.',
          dataLabel, `<a class="button" href="/issues?id=${id}#issue">Review current reports</a>`));
        res.writeHead(303, { ...securityHeaders, Location: `/issues?id=${id}#issue`, 'Content-Length': 0 });
        return void res.end();
      }
      if (action === '/review') {
        const status = form.get('status');
        const priorStatus = form.get('priorStatus');
        const updated_at = form.get('updated');
        const note = form.get('note');
        const priorNote = form.get('priorNote');
        if (!isStatus(status) || !isStatus(priorStatus) || !updated_at || priorNote === null || note === null ||
            form.getAll('note').length !== 1 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(note) || [...note].length > MAX_NOTE) {
          return fail(req, res, 400, 'Invalid review', 'Check the status and use one line of up to 200 characters.');
        }
        const result = store.review(id, { updated_at, status: priorStatus, human_note: priorNote || null },
          { status, human_note: note.trim() || null });
        if (result === 'conflict') return fail(req, res, 409, 'Review changed', 'Reload before saving.');
        if (result === 'missing') return fail(req, res, 404, 'Report not found', 'No review was saved.');
        res.writeHead(204, securityHeaders);
        return void res.end();
      }
      const query = new URLSearchParams(listQuery(view));
      let changed: boolean;
      if (action === '/note') {
        const notes = form.getAll('note');
        if (notes.length !== 1 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(notes[0]) || [...notes[0]].length > MAX_NOTE) {
          return fail(req, res, 400, 'Invalid note', `Use a single line of up to ${MAX_NOTE} characters.`);
        }
        changed = store.setHumanNote(id, notes[0].trim() || null);
        query.set('saved', 'note');
      } else {
        const next = form.get('status');
        if (!isStatus(next)) return fail(req, res, 400, 'Unknown status', 'Choose new, reviewing or resolved.');
        changed = store.setStatus(id, next);
        query.set('saved', next);
      }
      if (!changed) return fail(req, res, 404, 'Report not found', 'No report has that ID, so nothing was changed.');
      // Acknowledge the write independently of any subsequent read.
      if (req.headers['papercuts-save'] === 'inline') {
        res.writeHead(204, securityHeaders);
        return void res.end();
      }
      res.writeHead(303, { ...securityHeaders, Location: `/reports/${encodeURIComponent(id)}?${query}`, 'Content-Length': 0 });
      return void res.end();
    }

    return fail(req, res, 404, 'Page not found', 'There is nothing at this address.');
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    handle(req, res).catch(error => {
      console.error('dashboard: request failed while reading or updating the report database');
      if (res.headersSent) return void res.destroy();
      fail(req, res, 500, 'Something went wrong', 'The dashboard could not read the report database. Make sure nothing else has it locked, then reload.');
    });
  });
  server.on('clientError', (_error, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: HOST }, () => { server.off('error', reject); resolve(); });
  });
  boundPort = (server.address() as AddressInfo).port;
  return {
    url: `http://${HOST}:${boundPort}/`,
    port: boundPort,
    server,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    }),
  };
}

// ---------- CLI ----------

export function parsePort(value: string | undefined): number {
  if (value === undefined || value === '') return DEFAULT_PORT;
  if (!/^[0-9]{1,5}$/.test(value) || Number(value) > 65535) throw new Error(`PAPERCUTS_PORT must be a port number from 0 to 65535, got "${value}"`);
  return Number(value);
}

async function main(): Promise<void> {
  let port: number;
  try { port = parsePort(process.env.PAPERCUTS_PORT); } catch (error) {
    console.error((error as Error).message);
    process.exit(2);
  }
  const dir = process.env.PAPERCUTS_DATA_DIR ?? join(homedir(), '.papercuts');
  const store = openStore(process.env.PAPERCUTS_DATA_DIR);
  let dashboard: Dashboard;
  try {
    dashboard = await startDashboard({ store, port, dataLabel: join(dir, 'reports.sqlite') });
  } catch (error) {
    store.close();
    const code = (error as NodeJS.ErrnoException).code;
    console.error(code === 'EADDRINUSE' ? `Port ${port} is already in use. Set PAPERCUTS_PORT to another port, or 0 for any free one.` : 'Could not start the dashboard. Check PAPERCUTS_PORT and PAPERCUTS_DATA_DIR.');
    process.exit(1);
  }
  console.log(`Papercuts dashboard: ${dashboard.url}`);
  const stop = () => { dashboard.close().finally(() => { store.close(); process.exit(0); }); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (import.meta.main) await main();
