import { metricSpecs, metricTrend, type Impact } from './impact.ts';
import type { Status } from './store.ts';

type Aggregate = {
  total: number;
  days: { day: string; total: number }[];
  tools: { tool: string; total: number }[];
  statuses: { status: Status; total: number }[];
};

const labels: Record<Status, string> = { new: 'New', reviewing: 'Reviewing', resolved: 'Resolved' };
const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value: string) => value.replace(/[\p{Bidi_Control}\p{Cc}]/gu, '�').replace(/[&<>"']/g, c => escapes[c]);

// SVG geometry keeps the charts usable under the dashboard's self-only style policy.
function bar(value: number, max: number) {
  return `<svg class="chart-bar" aria-hidden="true" viewBox="0 0 100 6" preserveAspectRatio="none" width="100%" height="6"><rect width="${max ? value / max * 100 : 0}%" height="6" rx="2"/></svg>`;
}

function daily(days: Aggregate['days']) {
  if (!days.length) return 'No daily data';
  const peak = days.reduce((max, d) => Math.max(max, d.total), 0);
  const rows = days.toReversed().map(({ day, total }) =>
    `<div class="chart-row"${total === peak ? ' data-peak' : ''}><time datetime="${esc(day)}">${esc(day)}</time>${bar(total, peak)}<span>${total}</span></div>`
  ).join('');
  return `<div class="chart-days chart-dates" tabindex="0" role="region" aria-label="Reports by active day in UTC, newest first">${rows}</div>`;
}

export function charts({ total, days, tools, statuses }: Aggregate, toolHref: (tool: string) => string): string {
  if (!total) return '';
  const peak = tools.reduce((max, t) => Math.max(max, t.total), 0);
  const toolRows = tools.map(({ tool, total }) =>
    `<a class="chart-row" href="${esc(toolHref(tool))}" title="${esc(tool)}"><bdi>${esc(tool)}</bdi>${bar(total, peak)}<span>${total}</span></a>`
  ).join('');
  const statusRows = (Object.keys(labels) as Status[]).map(status => {
    const count = statuses.find(row => row.status === status)?.total ?? 0;
    return `<div class="chart-row" data-status="${esc(status)}"><span>${labels[status]}</span>${bar(count, total)}<span>${count}</span></div>`;
  }).join('');
  return `<section class="report-charts" aria-label="Report overview">
<figure data-picture><figcaption>Active days (UTC) · ${days.length}</figcaption>${daily(days)}</figure>
<figure data-picture><figcaption>Top tools (${tools.length})</figcaption><div class="chart-tools">${toolRows}</div></figure>
<figure data-picture><figcaption>Reports by status (${total})</figcaption>${statusRows}</figure>
</section>`;
}

export function comparison(impact: Impact): string {
  if (impact.status !== 'measured' || !impact.metrics.length) return '';
  const rows = impact.metrics.map(m => {
    const max = m.unit === '%' ? 100 : m.unit === 'ratio' ? m.denominator ?? 1 : Math.max(m.before, m.after);
    const value = (n: number) => m.unit === 'ratio' ? `${n}/${max}` : m.unit === '%' ? `${n}%` : `${n} ${esc(m.unit)}`;
    return `<figure data-picture class="chart-pair" data-change="${metricTrend(m)}">
<figcaption class="chart-label">${metricSpecs[m.metric].label}${m.scope ? ' · ' + '<bdi>' + esc(m.scope) + '</bdi>' : ''}</figcaption>
<div class="chart-row">Before${bar(m.before, max)}<span>${value(m.before)}</span></div>
<div class="chart-row">After${bar(m.after, max)}<span>${value(m.after)}</span></div></figure>`;
  }).join('');
  return `<div class="impact-comparison">${rows}</div>`;
}

export const chartStyles = `
.report-charts,.impact-comparison{display:grid;gap:1rem;font-size:.8rem;font-variant-numeric:tabular-nums}
.report-charts{grid-template-columns:1fr 1.2fr 1fr;padding:1rem 0;border-bottom:1px solid var(--hairline)}
.report-charts figure{margin:0;min-width:0}
.report-charts figcaption{font-weight:600;margin-bottom:.45rem}
.chart-days [data-peak]{--tone:var(--focus);font-weight:600}
.chart-dates .chart-row{grid-template-columns:max-content minmax(0,1fr) auto}
.chart-days,.chart-tools{max-height:5.25rem;overflow:auto}
.chart-row{display:grid;grid-template-columns:45% minmax(0,1fr) auto;align-items:center;gap:.5rem;min-height:1.75rem}
.chart-row bdi{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.chart-row:focus-visible bdi{white-space:normal;overflow-wrap:anywhere}
.chart-row:focus-visible{outline-offset:-2px}
.chart-row:hover bdi{color:var(--focus)}
.chart-bar{display:block;background:var(--surface);fill:var(--tone,var(--muted));border-radius:2px}
.impact-comparison{margin:1rem 0;grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr))}
.chart-pair{margin:0;min-width:0;display:grid;grid-template-columns:auto minmax(0,1fr) auto;overflow-wrap:anywhere;align-content:start}
.chart-label{font-weight:600;grid-column:1/-1}
.chart-pair .chart-row{grid-column:1/-1;grid-template-columns:subgrid}
.chart-pair .chart-row span{text-align:right}
.chart-pair[data-change=improved] .chart-row:last-child{--tone:var(--status-resolved)}
.chart-pair[data-change=regressed] .chart-row:last-child{--tone:var(--regressed)}
@media(max-width:43rem){.report-charts{grid-template-columns:1fr 1fr}.report-charts figure:first-child{grid-column:1/-1}}
@media(max-width:28rem){.report-charts{grid-template-columns:1fr}}
`;
