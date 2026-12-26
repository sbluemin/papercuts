import { metricSpecs, type ImpactMetricName } from './impact.ts';
import type { Store, ReportFilters } from './store.ts';

type Trends = ReturnType<Store['trends']>;
type Drill = (patch: ReportFilters) => string;
const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (text: string) => text.replace(/[\p{Bidi_Control}\p{Cc}]/gu, '�').replace(/[&<>"']/g, c => entities[c]);
const change = (delta: number) => delta > 0 ? '+' + delta : String(delta);
const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const small = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 });
const mean = (value: number) => (value > 0 && value < 0.1 ? small : decimal).format(value);

function daily({ current, previous }: Trends, drill: Drill) {
  const peak = Math.max(1, ...current.days.map(d => d.total), ...previous.days.map(d => d.total));
  function column({ day, total }: Trends['current']['days'][number], period: string) {
    const label = `${period} · ${day} UTC · ${total} report${total === 1 ? '' : 's'}`;
    const attrs = `class="${period}-day" title="${esc(label)}"`;
    const bar = `<b>${total}</b><svg aria-hidden="true" width="20" height="108"><rect width="20" height="${total / peak * 100}%" rx="2"/></svg><time datetime="${esc(day)}">${esc(day.slice(5).replace('-', '/'))}</time>`;
    return total ? `<a ${attrs} aria-label="${esc(label)}" href="${esc(drill({ from: day, to: day }))}">${bar}</a>` : `<span ${attrs}>${bar}</span>`;
  }
  const pairs = current.days.map((day, i) =>
    `<div class="trend-day" data-day="${esc(day.day)}">${column(day, 'current')}${column(previous.days[i], 'previous')}</div>`
  ).join('');
  return `<section class="trend-daily"><h2>Daily reports</h2>
<p>Dates in UTC (MM/DD). Select a bar to see that day’s reports.</p>
<div class="trend-key"><span>Current</span><span>Previous</span></div>
<div class="trend-scroll" tabindex="0" role="region" aria-label="Daily report counts by period">${pairs}</div></section>`;
}

function toolRows({ current, previous, tools }: Trends, drill: Drill) {
  if (!tools.length) return '<p>No tools match either period.</p>';
  const rows = tools.toSorted((a, b) => b.open - a.open || b.total - a.total || b.previous - a.previous).map(
    ({ tool, total, open, previous: prior, previousOpen }) => {
      const share = current.open ? open / current.open * 100 : 0;
      const percent = !current.open ? '—' : share > 0 && share < .1 ? '&lt;0.1%' :
        share > 99.9 && share < 100 ? '&gt;99.9%' : Math.round(share * 10) / 10 + '%';
      const count = (n: number, cls: string, patch: ReportFilters, label: string) => n
        ? `<a class="${cls}" href="${esc(drill({ tool, ...patch }))}" aria-label="${esc(tool)} · ${n} ${label}">${n}</a>`
        : `<span class="${cls}">0</span>`;
      const priorDates = { from: previous.from, to: previous.to };
      return `<tr class="trend-tool"><th scope="row"><bdi>${esc(tool)}</bdi></th>
<td><span class="trend-share"><span class="mobile-label">Open share </span>${percent}<svg aria-hidden="true" width="100%" height="6"><rect width="${share}%" height="6" rx="2"/></svg></span></td>
<td><span class="mobile-label">Open </span>${count(open, 'tool-open', { open: 'yes' }, 'open reports')}</td>
<td><span class="mobile-label">Previous </span>${count(previousOpen, 'prior-open', { ...priorDates, open: 'yes' }, 'previous open reports')}</td>
<td><span class="mobile-label">Change </span>${change(open - previousOpen)}</td>
<td><span class="mobile-label">All </span>${count(total, 'tool-total', {}, 'reports')}</td>
<td><span class="mobile-label">Previous </span>${count(prior, 'prior-total', priorDates, 'previous reports')}</td>
<td><span class="mobile-label">Change </span>${change(total - prior)}</td></tr>`;
    });
  return `<p>Share of all open reports in the current period. Changes are counts compared with the previous period.</p>
<div class="trend-table" tabindex="0" role="region" aria-label="Report counts by tool">
<table><thead><tr><th rowspan="2" scope="col">Tool</th><th rowspan="2" scope="col">Open share</th>
<th colspan="3" scope="colgroup">Open</th><th colspan="3" scope="colgroup">All reports</th></tr>
<tr>${'<th scope="col">Current</th><th scope="col">Previous</th><th scope="col">Change</th>'.repeat(2)}</tr></thead>
<tbody>${rows.join('')}</tbody></table></div>`;
}

function effectRows({ effects }: Trends, drill: Drill) {
  if (!effects.length) return '<p>No measured metrics for resolved reports in the current period.</p>';
  return `<p>Mean before and after for each metric and unit. A report can contribute multiple samples.</p>` +
    effects.map(({ metric, unit, before, after, count, improved, worsened }) => {
      const label = metricSpecs[metric as ImpactMetricName]?.label ?? metric;
      const value = (n: number) => unit === 'ratio' ? mean(n * 100) + '%' :
        mean(n) + (unit === '%' ? '%' : ' ' + esc(unit));
      const better = 100 * improved / count;
      const worse = 100 * worsened / count;
      return `<div class="trend-effect" data-metric="${esc(metric)}" data-unit="${esc(unit)}">
<div><a class="effect-link" href="${esc(drill({ metric, unit }))}">${esc(label)} · ${esc(unit)}</a>
<div>${count} sample${count === 1 ? '' : 's'}</div></div>
<div class="trend-means"><span>Before <b>${value(before)}</b></span><span>After <b>${value(after)}</b></span></div>
<div class="trend-outcomes"><svg width="100%" height="9" aria-hidden="true"><rect width="${better}%" height="9"/><rect x="${100 - worse}%" width="${worse}%" height="9"/></svg>
<span>${improved} improved</span><span>${count - improved - worsened} unchanged</span><span>${worsened} worsened</span></div></div>`;
    }).join('');
}

export function trends(data: Trends, drill: Drill): string {
  return `${daily(data, drill)}
<section class="trend-tools"><h2>Reports by tool</h2>${toolRows(data, drill)}</section>
<section class="trend-effects"><h2>Measured impact</h2>${effectRows(data, drill)}</section>`;
}

export const trendCss = `
.trends :is(.trend-daily,.trend-tools,.trend-effects){
  margin-top:1.6rem;font-size:.86rem;font-variant-numeric:tabular-nums;min-width:0
}
.trends :is(.trend-daily,.trend-tools,.trend-effects) h2{font-size:1.1rem;letter-spacing:-.02em}
.trends :is(.trend-daily,.trend-tools,.trend-effects) p{margin:.15rem 0 .85rem;color:var(--muted)}
.trends .trend-key{display:flex;gap:1.25rem;font-size:.8rem}
.trends .trend-key span{display:inline-flex;align-items:center;gap:.4rem}
.trends .trend-key span::before{content:"";width:.75rem;height:.75rem;background:var(--accent);border-radius:2px}
.trends .trend-key span+span::before{background:var(--muted)}
.trends .trend-scroll,.trends .trend-table{overflow:auto;background:var(--paper);border:1px solid var(--line);border-radius:.6rem}
.trends .trend-scroll{display:flex;margin-top:.5rem;padding:.65rem .25rem}
.trends .trend-day{display:flex;flex:1 0 auto;justify-content:center;gap:.1rem;padding-inline:.04rem}
.trends .trend-day>*{display:grid;justify-items:center;min-width:2.5rem;gap:.25rem;font-size:.75rem;text-decoration:none;padding-block:.2rem}
.trends .trend-day+.trend-day{border-left:1px solid var(--line)}
.trends .trend-day a:hover,.trends .trend-day a:focus-visible{background:var(--wash);outline-offset:-1px}
.trends .trend-day b{font-size:.84rem}
.trends .trend-day svg{transform:rotate(180deg);fill:currentColor}
.trends .current-day{color:var(--accent)}
.trends .previous-day{color:var(--muted)}
.trends .trend-table{max-height:26rem;scroll-padding:5rem 0 0 23%}
.trends .mobile-label{display:none}
.trends .trend-table table{width:100%;border-spacing:0;text-align:right}
.trends .trend-table :is(th,td){padding:.45rem .8rem;border-bottom:1px solid var(--line)}
.trends .trend-table thead{position:sticky;top:0;z-index:1;background:var(--surface);font-size:.8rem}
.trends .trend-table [colspan]{text-align:center}
.trends .trend-table th:first-child[rowspan],.trends .trend-tool th{text-align:left;position:sticky;left:0;background:var(--paper);width:22%;min-width:7rem;overflow-wrap:anywhere}
.trends .trend-tool th bdi{display:block;max-width:32vw}
.trends .trend-tool a{display:inline-block;min-width:2rem;padding:.25rem;color:var(--accent);font-weight:600}
.trends .trend-table :is([colspan],td:nth-child(3),td:nth-child(6)){border-left:1px solid var(--line)}
.trends .trend-share{display:grid;gap:.2rem;min-width:6rem}
.trends .trend-share svg{background:var(--line);fill:var(--accent);border-radius:2px}
.trends .trend-effect{display:grid;grid-template-columns:1fr 1fr 1.35fr;align-items:center;gap:1rem;padding:1rem 0;border-top:1px solid var(--line);color:var(--muted);overflow-wrap:anywhere}
.trends .effect-link{font-size:.94rem;color:var(--accent);font-weight:600}
.trends .trend-means{display:grid}
.trends .trend-means b{color:var(--ink);font-weight:500}
.trends .trend-outcomes{display:flex;flex-wrap:wrap;gap:.3rem .8rem;font-size:.8rem}
.trends .trend-outcomes svg{background:var(--hairline-strong);fill:var(--status-resolved);border-radius:2px}
.trends .trend-outcomes rect:last-child{fill:var(--regressed)}
.trends .trend-outcomes span:first-of-type{color:var(--status-resolved)}
.trends .trend-outcomes span:last-child{color:var(--regressed)}
@media(max-width:75rem){.trends .trend-day>*{min-width:2.65rem}}
@media(max-width:52rem){
  .trends .trend-effect{grid-template-columns:1fr 1fr;gap:.6rem}
  .trends .trend-outcomes{grid-column:1/-1}
  .trends .trend-table :is(th,td){padding:.45rem}
}
@media(max-width:43rem){
  .trends .trend-table{scroll-padding:0;max-height:30rem}
  .trends .trend-table thead{position:absolute;clip-path:inset(100%);width:1px;height:1px;overflow:hidden}
  .trends .trend-table :is(table,tbody){display:block}
  .trends .trend-tool{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:.75rem;border-bottom:1px solid var(--line);gap:.3rem;text-align:left}
  .trends .trend-table .trend-tool :is(th,td){border:none;padding:0;overflow-wrap:anywhere}
  .trends .trend-tool th,.trends .trend-tool td:nth-child(2){grid-column:1/-1;width:auto;position:static}
  .trends .trend-tool th bdi{max-width:none}
  .trends .trend-share{display:flex;align-items:center;gap:.45rem}
  .trends .trend-share svg{flex:1}
  .trends .mobile-label{display:block;color:var(--muted);font-size:.76rem;white-space:nowrap}
  .trends .trend-tool a{padding:0}
}
@media(max-width:26rem){
  .trends .trend-effect{grid-template-columns:minmax(0,1fr)}
  .trends .trend-means{display:flex;flex-wrap:wrap;gap:.15rem 1rem}
}
`;
