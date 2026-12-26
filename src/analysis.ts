import type { ReportFilters, Store } from './store.ts';

type Insights = ReturnType<Store['insights']>;
type ListHref = (patch: ReportFilters) => string;

const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (value: string) => value.replace(/[\p{Bidi_Control}\p{Cc}]/gu, '�').replace(/[&<>"']/g, c => entities[c]);

function distribution<K extends string>(counts: Record<K, number>, labels: Record<K, string>, url: (key: K) => string) {
  const keys = Object.keys(labels) as K[];
  const total = keys.reduce((sum, key) => sum + counts[key], 0);
  const rows = keys.map(key => {
    const label = labels[key];
    const count = counts[key];
    const width = total ? count * 100 / total : 0;
    const row = `<span>${label}</span><svg aria-hidden="true" width="100%" height="8"><rect width="${width}%" height="8" rx="2"/></svg><strong>${count}</strong>`;
    return count
      ? `<a class="analysis-row" data-bin="${key}" href="${escape(url(key))}">${row}</a>`
      : `<div class="analysis-row">${row}</div>`;
  });
  return { total, rows: rows.join('') };
}

function coverage({ measured, worsened }: Insights, resolved: number, href: ListHref) {
  const percent = resolved ? measured * 100 / resolved : 0;
  const rate = !resolved ? '—' : percent > 0 && percent < 0.1 ? '&lt;0.1%' :
    percent < 100 && percent > 99.9 ? '&gt;99.9%' : Math.round(percent * 10) / 10 + '%';
  const subset = (measurement: ReportFilters['measurement'], count: number, label: string) =>
    count ? `<a href="${escape(href({ measurement }))}">${label}</a>` : label;
  return `<section class="analysis-coverage">
<div class="analysis-ring"><svg aria-hidden="true" viewBox="0 0 80 80"><circle cx="40" cy="40" r="36"/><circle cx="40" cy="40" r="36" pathLength="100" stroke-dasharray="${percent} 100" transform="rotate(-90 40 40)"/></svg><strong>${rate}</strong></div>
<div><h2>Impact measurement</h2>
${resolved ? `<p>${subset('measured', measured, measured + ' measured')} of ${resolved} resolved</p><p>${subset('unmeasured', resolved - measured, (resolved - measured) + ' unmeasured')}</p>` : '<p>No resolved reports</p>'}</div>
</section>
<section class="analysis-worse"><h2>Metric regressions</h2>
<p>${subset('worsened', worsened, `<strong>${worsened}</strong> resolved report${worsened === 1 ? '' : 's'}`)}</p>
<p>${worsened ? 'At least one metric got worse.' : measured ? 'No measured metrics got worse.' : 'No measurements to compare.'}</p></section>`;
}

export function analysis(data: Insights, href: ListHref) {
  const ages = distribution(data.ages, {
    '0-6': '0–6 days', '7-29': '7–29 days', '30-89': '30–89 days', '90+': '90+ days',
  }, age => href({ age }));
  const outcomes = distribution(data.outcomes, {
    improved: 'Improved', no_change: 'No change', unknown: 'Unrecorded',
  }, outcome => href({ outcome }));
  const groups = data.repeats.map(({ tool, kind, summary, total }) =>
    `<a class="analysis-group" href="${escape(href({ tool, kind, summary }))}"><span><bdi>${escape(summary)}</bdi><small><bdi>${escape(tool)}</bdi> · ${escape(kind)}</small></span><strong>${total} reports</strong></a>`
  ).join('');
  return `<div class="analysis">
<section><h2>Unresolved by age (${ages.total})</h2><p>Days since reporting, in UTC</p>${ages.rows}</section>
<section><h2>Resolution outcomes (${outcomes.total})</h2><p>All matching resolved reports</p>${outcomes.rows}</section>
${coverage(data, outcomes.total, href)}
<section class="analysis-repeats"><h2>Repeated issues (${data.repeatGroups})</h2>
<p>${data.repeatGroups > data.repeats.length ? `Top ${data.repeats.length} groups by report count` : groups ? 'Reports with the same tool, kind and summary' : 'No matching reports share a tool, kind and summary.'}</p>${groups}</section>
</div>`;
}

export const analysisStyles = `
.analysis{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:2rem;font-size:.85rem;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.analysis section{padding:1.15rem 0;border-bottom:1px solid var(--hairline)}
.analysis h2{font-size:1rem;letter-spacing:-.015em}
.analysis p{margin:0;color:var(--muted)}
.analysis a{color:var(--ink)}
.analysis-row{display:grid;grid-template-columns:6.3rem minmax(0,1fr) auto;gap:.6rem;align-items:center;min-height:2.3rem;color:var(--muted)}
.analysis-row svg{display:block;background:var(--surface);fill:var(--status-reviewing);border-radius:2px}
.analysis-row[data-bin=improved] svg{fill:var(--status-resolved)}
.analysis-row:is([data-bin=no_change],[data-bin=unknown]) svg{fill:var(--muted)}
.analysis-row[data-bin=unknown] svg{fill:var(--hairline-strong)}
.analysis-row,.analysis-group{text-decoration:none}
.analysis-row[href] strong,.analysis-group strong{text-decoration:underline;text-underline-offset:.22em}
.analysis-row strong{min-width:2ch;text-align:right}
.analysis a:hover,.analysis a:focus-visible{color:var(--focus);text-decoration:underline}
.analysis-coverage{display:flex;align-items:center;gap:1rem}
.analysis-ring{display:grid;place-items:center;width:5rem;flex:none;font-size:.94rem}
.analysis-ring>*{grid-area:1/1}
.analysis-ring svg{width:100%;fill:none;stroke:var(--hairline);stroke-width:7}
.analysis-ring circle:last-child{stroke:var(--status-resolved)}
.analysis-worse strong{font-size:1.35rem;line-height:1.4}
.analysis-worse a{color:var(--regressed)}
.analysis-repeats{grid-column:1/-1}
.analysis-group{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:.7rem 0;font-size:.95rem}
.analysis-group+.analysis-group{border-top:1px solid var(--hairline)}
.analysis-group strong{flex:none;font-size:.85rem}
.analysis-group small{display:block;color:var(--muted)}
@media(max-width:42rem){.analysis{grid-template-columns:minmax(0,1fr)}.analysis-row{min-height:2.75rem}}
`;
