import type { Issue } from './issues.ts';
import { matchesIssue, references, snapshot } from './issues.ts';

export function issueView(all: Issue[], query: URLSearchParams, csrf: string,
  text: (s: unknown) => string, when: (s: string) => string) {
  const mcp = query.get('mcp');
  const tool = query.get('tool');
  const selected = query.get('id');
  const review = query.get('review') === '1';
  const filtered = all.filter(i => matchesIssue(i, mcp, tool));
  const pending = filtered.filter(i => i.candidates.length);
  const matching = review ? pending : filtered;
  const current = matching.find(i => i.reports.some(r => r.id === selected)) ?? matching[0];
  const href = (params: Record<string, string>) => '/issues?' + text(new URLSearchParams(params));
  const options = (values: string[], value: string | null) => [...new Set(values)].sort()
    .map(v => `<option${v === value ? ' selected' : ''}>${text(v)}</option>`).join('');
  const state = (i: Issue) => `<strong class="is-${i.status}">${i.status === 'recurrent' ? 'Recurrent' : i.open ? 'Open' : 'Resolved'}</strong>`;
  const count = (i: Issue) => `${i.count} report${i.count === 1 ? '' : 's'}`;
  const scope = { mcp:mcp || '', tool:tool || '' };
  const queue = review ? '1' : '';
  const servers = new Map<string, { issues: number; reports: number }>();
  for (const item of all) {
    for (const server of item.mcps) {
      const total = servers.get(server) ?? { issues: 0, reports: 0 };
      total.issues++;
      total.reports += item.reports.filter(r => references(r.tool).some(ref => ref.mcp === server)).length;
      servers.set(server, total);
    }
  }
  const counts = [...servers].sort((a,b) => b[1].reports - a[1].reports).map(([name, total]) =>
    `<a href="${href({mcp:name, review:queue})}"${name === mcp ? ' aria-current="true"' : ''}>
    <b>${text(name)}</b><small>${total.issues} issue${total.issues === 1 ? '' : 's'} · ${total.reports} report${total.reports === 1 ? '' : 's'}</small></a>`).join('');
  const head = `<div class="issues"><div class="issue-head"><h1>Issues</h1>
    <form action="/issues"><input type="hidden" name="review" value="${queue}"><label>MCP <select name="mcp"><option value="">All servers</option>${options(all.flatMap(i => i.mcps), mcp)}</select></label>
    <label>Tool <select name="tool"><option value="">All tools</option>${options(all.flatMap(i => i.tools), tool)}</select></label>
    <button>Filter</button> <a href="/issues">Reset</a></form></div>
    <nav class="server-counts" aria-label="All reports by MCP">${counts}</nav>
    <nav class="issue-tabs" aria-label="Issue queues">
    <a href="${href(scope)}"${!review ? ' aria-current="page"' : ''}>All issues (${filtered.length})</a>
    <a href="${href({...scope,review:'1'})}"${review ? ' aria-current="page"' : ''}>Duplicate inbox (${pending.length})</a></nav>`;
  if (!current) return head + '<p>No matching issues. Reset the filters to see all reports.</p></div>';
  const list = matching.map(i => `<a href="${href({ id:i.id, ...scope, review:queue })}#issue"${i === current ? ' aria-current="page"' : ''}>
    <small>${state(i)} · ${count(i)}${i.candidates.length ? ' · ' + i.candidates.length + ' to review' : ''}</small>
    ${text(i.summary)}<small>${text(i.tools.join(', '))}</small></a>`).join('');
  const version = snapshot(current.reports);
  const action = (op: string, label: string, other = '', source?: Issue) =>
    `<form method="post" action="/reports/${text(current.id)}/issue">
    <input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="op" value="${op}">
    <input type="hidden" name="expected" value="${version}${source ? '.' + snapshot(source.reports) : ''}">
    <input type="hidden" name="other" value="${text(other)}">${op === 'resolve' ?
      '<input name="comment" aria-label="Completion comment" maxlength="200" required placeholder="Completion comment">' : ''}
    <button>${label}</button></form>`;
  const candidates = current.candidates.map(c => {
    const target = all.find(i => i.id === c.id)!;
    return `<div class="occurrence"><div><small><b>${c.match === 'exact' ? 'Exact match' : 'Similar'}</b> · ${count(target)} · ${state(target)}${c.possible_recurrence ? ' · Possible recurrence' : ''}</small>
      <a href="${href({id:c.id})}#issue">${text(c.summary)}</a>
      <small>${text(target.tools.join(', '))} · ${text(c.reasons.join(', '))}</small></div>
      ${action('merge','Merge into this issue',c.id,target)}</div>`;
  }).join('');
  const reports = current.reports.map(r => `<div class="occurrence"><div>
    <small>${when(r.created_at)} · ${text(r.tool)} · ${text(r.kind)} · ${text(r.status)}</small>
    <a href="/reports/${text(r.id)}">${text(r.summary)}</a>${r.details ? `<details><summary>Conditions</summary>${text(r.details)}</details>` : ''}
    </div>${current.count > 1 ? action('split','Split',r.id) : ''}</div>`).join('');
  const history = current.resolutions.map(h => `<div class="occurrence"><div><small>${when(h.at)}</small>
    <a href="/reports/${text(h.report_id)}">${text(h.record.completion_comment || h.record.resolution || 'Marked resolved')}</a></div></div>`).join('');
  return head + `<div class="issue-grid"><nav aria-label="Issues"><h2>${matching.length} issue${matching.length === 1 ? '' : 's'}</h2>${list}</nav>
    <article id="issue"><small>${state(current)} · ${text(current.tools.join(', '))}</small>
    <h2>${text(current.summary)}</h2>
    <small>First ${when(current.first)} · Latest ${when(current.latest)}</small>
    <h3>Duplicate review (${current.candidates.length})</h3>
    ${candidates ? '<small>Unconfirmed. Merging links all reports in the selected issue.</small>' + candidates : '<small>No candidates.</small>'}
    <h3>Linked reports (${current.count})</h3>${reports}
    <h3>Resolution history</h3>${history || '<small>No previous resolutions.</small>'}
    ${current.open ? `<details class="finish"><summary>Resolve ${current.open} open report${current.open === 1 ? '' : 's'}</summary>
    <p>Record a no-change completion. For a measured fix use resolve_issue.</p>${action('resolve','Resolve issue')}</details>` : ''}
    </article></div></div>`;
}

export const issueCss = `
.wrap:has(.issues){max-width:78rem}
.issues{overflow-wrap:anywhere;--wash:color-mix(in srgb,var(--focus) 8%,var(--bg))}
.issues form,.issue-head,.occurrence{display:flex;flex-wrap:wrap;align-items:center;gap:.75rem}
.issue-head,.occurrence{justify-content:space-between}
.issues input,.issues button,.issues select{font:inherit;border:1px solid var(--hairline-strong);background:var(--bg);color:inherit;padding:.42rem .65rem;border-radius:6px;max-width:100%}
.issues label{max-width:100%}
.issues select{max-width:min(16rem,100%)}
.issues form,.issues details{font-size:.875rem}
.issues button,.issues summary{cursor:pointer;color:var(--focus);font-weight:550}
.issues button:hover,.issue-grid nav a:hover{background:var(--wash)}
.server-counts,.issue-tabs{display:flex;align-items:center;gap:.5rem 1.5rem;font-size:.9rem}
.server-counts{overflow:auto;padding:1rem .25rem;white-space:nowrap}
.server-counts a,.issue-tabs a{text-decoration:none}
.server-counts a:hover,.issue-tabs a:hover,.server-counts a[aria-current]{color:var(--focus)}
.issue-tabs{flex-wrap:wrap}
.issue-tabs a{padding:.55rem 0}
.issue-tabs a[aria-current]{color:var(--focus);font-weight:600;box-shadow:inset 0 -3px currentColor}
.issue-grid{display:grid;grid-template-columns:minmax(16rem,32%) 1fr;gap:3rem;margin-top:0;border-top:1px solid var(--hairline-strong)}
.issue-grid nav{max-height:80vh;overflow:auto}
.issue-grid nav h2,.issue-grid nav a{padding:.8rem 1rem;font-size:1rem;display:block;border-bottom:1px solid var(--hairline);text-decoration:none}
.issue-grid nav a[aria-current]{background:var(--wash);box-shadow:inset 3px 0 var(--focus)}
.issues small{display:block;font-size:.82rem;color:var(--muted);line-height:1.75}
.issues article{padding-top:1rem;min-width:0}
.issues article h2{font-size:1.45rem;line-height:1.3;margin:.35rem 0}
.issues h3{font-size:1rem;margin:1.5rem 0 .2rem}
.occurrence{border-bottom:1px solid var(--hairline);padding:.65rem 0}
.occurrence>div{flex:1 1 15rem}
.occurrence a{text-decoration-color:var(--hairline-strong)}
.occurrence a:hover{color:var(--focus)}
.is-recurrent{color:var(--regressed)}.is-resolved{color:var(--status-resolved)}.is-open{color:var(--status-reviewing)}
.finish{margin-top:1.5rem}
@media(max-width:48rem){.issue-grid{display:block}.issue-grid nav{max-height:16rem}.issues form{width:100%}.occurrence form{width:auto}}
`;
