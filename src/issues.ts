import { createHash } from 'node:crypto';
import type { Report } from './store.ts';

// A slash between identifiers qualifies an action. A spaced slash separates
// two references, as does a slash followed by another qualified name.
export function references(raw: string) {
  const parts = raw.normalize('NFKC').replace(/\s*\([^()]*\)/g, '')
    .split(/\s*(?:[+,;&|→]|->)\s*|\s+\/\s+|\/(?=[\w-]+[:.])/);
  return parts.filter(part => part.trim()).map(part => {
    const name = part.trim().toLowerCase();
    const match = /^(?:mcp__)?([\w-]+?)(?:__|\s*[:./]\s*|\s+)([\w-]+)$/.exec(name);
    if (match) {
      const mcp = match[1].replaceAll('_', '-');
      return { mcp, tool: mcp + '.' + match[2] };
    }
    if (/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(name) && name.includes('-')) {
      return { mcp: name, tool: name };
    }
    return { mcp: 'Other', tool: name };
  });
}

// Compare the exact membership and statuses shown at confirmation time.
export function snapshot(rows: { id: string; status: string }[]) {
  const pairs = rows.map(r => [r.id, r.status]).sort(([a],[b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(pairs)).digest('hex');
}

// Small local vocabulary for common symptoms. Structured identifiers can
// bridge languages and different tools involved in one failing operation.
const concepts: [RegExp, string][] = [
  [/탭|\btabs?\b/g, ' tab '],
  [/전환|왕복|바꾸|switch\w*|toggle\w*/g, ' switch '],
  [/화면\s*크기|창\s*크기|뷰포트|viewport|window size/g, ' viewport '],
  [/초기화|사라|풀리|풀림|잃|\b(?:drops?|dropped|lost|loses?|resets?|disappears?)\b/g, ' reset '],
  [/표시되지|안\s*보이|누락|빠졌|빠져|없음|missing|omitted|absent/g, ' missing '],
  [/최대|제한|한도|limit|max(?:imum)?/g, ' limit '],
  [/거절|거부|반려|reject\w*|denied/g, ' rejected '],
  [/스키마/g, ' schema '],
  [/파일/g, ' file '],
  [/버튼/g, ' button '],
  [/첨부|업로드|attach\w*|upload\w*/g, ' upload '],
  [/성공|success\w*|succeed\w*/g, ' success '],
  [/표시|보이|보여|show\w*|display\w*/g, ' display '],
  [/오류|에러|error/g, ' error '],
  [/실패|fail\w*/g, ' failure '],
  [/근거|증거|증빙/g, ' evidence '],
  [/녹화|recording/g, ' recording '],
  [/영상|동영상/g, ' video '],
  [/제출|submit\w*|submission/g, ' submit '],
];
const stop = new Set('the and for with after when this that from are was but not tool mcp error 합니다 않습니다 않아'.split(' '));
const vocabulary = new Set(concepts.map(([, token]) => token.trim()));

function terms(raw: string) {
  let body = raw.normalize('NFKC').toLowerCase();
  body = body.replace(/mcp__[a-z0-9_-]+|[a-z0-9_-]+(?:[./][a-z0-9_-]+)+/g, ' ');
  const codes = new Set(body.match(/[a-z][a-z0-9]*(?:_[a-z0-9]+){2,}|\b[a-z]+\d{3,}\b/g));
  body = body.replace(/[a-z]+(?:_[a-z0-9]+)+/g, ' ');
  // Strip common inflections only when at least two syllables remain.
  body = body.replace(/(?<![가-힣])([가-힣]{2,}?)(?:에서는|으로는|으로|에서|에게|까지|에도|하지|했을|하고|하며|하면|합니다|됩니다|했다|했다가|됨|함|은|는|이|가|을|를|의|에|와|과|도)(?![가-힣])/g, '$1');
  for (const [pattern, word] of concepts) body = body.replace(pattern, word);
  const tokens = body.match(/[a-z]{2,}|\d+|[가-힣]{2,}/g) ?? [];
  const words = new Set(tokens.filter(w => !stop.has(w)));
  const signals = new Set([...words].filter(w => vocabulary.has(w) || /^\d+$/.test(w)));
  return { codes, words, signals };
}

function fingerprint(report: Report) {
  const refs = references(report.tool);
  const key = JSON.stringify([...new Set(refs.map(r => r.tool))].sort());
  const summary = terms(report.summary);
  const details = terms(report.details ?? '');
  return { report, refs, key, summary, details, codes: new Set([...summary.codes, ...details.codes]) };
}

type Terms = ReturnType<typeof terms>;
function similarity(a: Terms, b: Terms, detail = false) {
  const common = [...a.words].filter(word => b.words.has(word));
  if (common.length < 2) return;
  const overlap = 2 * common.length / (a.words.size + b.words.size);
  const signals = common.filter(w => a.signals.has(w));
  const agreement = 2 * signals.length / (a.signals.size + b.signals.size || 1);
  // Details can contain shared boilerplate. Require stronger support there.
  if (detail && (common.length < 4 || overlap < .65)) return;
  const translated = signals.length >= 3 && agreement >= .7;
  const lexical = overlap >= .5;
  if (!translated && !lexical) return;
  return { score: Math.min(detail ? .75 : .9, +Math.max(overlap, translated ? agreement : 0).toFixed(2)),
    reasons: common.slice(0, 6) };
}

type Print = ReturnType<typeof fingerprint>;
function compare(a: Print, b: Print) {
  if (a.key === b.key && a.report.kind === b.report.kind && a.report.summary === b.report.summary)
    return { match: 'exact', score: 1, reasons: ['Same normalized tool, kind and summary'] };
  const codes = [...a.codes].filter(code => b.codes.has(code));
  if (codes.length) return { match: 'similar', score: .95, reasons: codes.slice(0,6) };
  const sameAction = a.refs.some(x => b.refs.some(y => x.tool === y.tool ||
    ((x.mcp === 'Other' || y.mcp === 'Other') && x.tool.split('.').at(-1) === y.tool.split('.').at(-1))));
  if (!sameAction) return;
  const headline = similarity(a.summary, b.summary);
  const context = similarity(a.details, b.details, true);
  const best = headline && (!context || headline.score >= context.score) ? headline : context;
  if (best) return { match: 'similar', ...best };
}

export type History = { report_id: string; at: string; through: number; record: Partial<Report> };
type Member = Report & { anchor: string; seq: number };
export function issueIndex(rows: Member[], history: History[], focus?: string) {
  const groups = new Map<string, Member[]>();
  const byReport = new Map<string, string>();
  for (const row of rows) {
    if (!groups.has(row.anchor)) groups.set(row.anchor, []);
    groups.get(row.anchor)!.push(row);
    byReport.set(row.id, row.anchor);
  }
  const prints = rows.map(fingerprint);
  type Candidate = NonNullable<ReturnType<typeof compare>> & { id: string; summary: string; possible_recurrence: boolean };
  const links = new Map<string, Map<string, Candidate>>();
  const issues = [...groups].map(([id, reports]) => {
    links.set(id, new Map());
    const resolutions = history.filter(h => byReport.get(h.report_id) === id);
    const open = reports.filter(r => r.status !== 'resolved');
    const last = resolutions.at(-1);
    const recurrent = !!last && open.some(r => r.seq > last.through);
    const refs = reports.flatMap(r => references(r.tool));
    const tools = [...new Set(refs.map(r => r.tool))];
    const mcps = [...new Set(refs.map(r => r.mcp))];
    return { id, summary: (reports.find(r => r.id === id) ?? reports[0]).summary, tools, mcps,
      count: reports.length, open: open.length, first: reports[0].created_at, latest: reports.at(-1)!.created_at,
      status: !open.length ? 'resolved' : recurrent ? 'recurrent' : 'open',
      reports, resolutions, candidates: [] as Candidate[] };
  });
  const index = new Map(issues.map(i => [i.id, i]));
  function suggest(a: Member, b: Member, result: NonNullable<ReturnType<typeof compare>>) {
    const choices = links.get(a.anchor)!;
    if ((choices.get(b.anchor)?.score ?? 0) >= result.score) return;
    const target = index.get(b.anchor)!;
    const last = target.resolutions.at(-1);
    choices.set(b.anchor, { ...result, id: b.anchor, summary: target.summary,
      possible_recurrence: !!last && a.seq > last.through && a.status !== 'resolved' });
  }
  for (let i = 0; i < prints.length; i++) {
    const a = prints[i];
    if (focus && a.report.anchor !== focus) continue;
    for (let j = focus ? 0 : i + 1; j < prints.length; j++) {
      const b = prints[j];
      if (a.report.anchor === b.report.anchor) continue;
      const result = compare(a, b);
      if (result) {
        suggest(a.report, b.report, result);
        suggest(b.report, a.report, result);
      }
    }
  }
  for (const issue of issues) issue.candidates = [...links.get(issue.id)!.values()].sort((a,b) => b.score - a.score);
  return issues.sort((a,b) => b.latest.localeCompare(a.latest));
}

export type Issue = ReturnType<typeof issueIndex>[number];
export function overview({ reports, resolutions, candidates, ...info }: Issue) {
  return { ...info, resolutions: resolutions.length, candidates: candidates.length };
}

export function matchesIssue(issue: Issue, mcp?: string | null, tool?: string | null) {
  const server = mcp?.trim().replaceAll('_','-').toLowerCase();
  const tools = tool && references(tool);
  return issue.reports.some(r => references(r.tool).some(key =>
    (!server || key.mcp.toLowerCase() === server) &&
    (!tools || tools.some(t => t.tool === key.tool))));
}
