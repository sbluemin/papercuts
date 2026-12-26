import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analysis } from '../src/analysis.ts';
import type { ReportFilters } from '../src/store.ts';

const empty = {
  ages: { '0-6': 0, '7-29': 0, '30-89': 0, '90+': 0 },
  outcomes: { improved: 0, no_change: 0, unknown: 0 },
  measured: 0, worsened: 0, repeats: [], repeatGroups: 0,
};

test('age and outcome bars share their own denominator and open exact subsets', () => {
  const links: ReportFilters[] = [];
  const html = analysis({
    ...empty, ages: { '0-6': 2, '7-29': 1, '30-89': 1, '90+': 4 },
    outcomes: { improved: 2, no_change: 1, unknown: 1 }, measured: 3, worsened: 1,
  }, patch => { links.push(patch); return '/?q=a&x=1'; });
  assert.deepEqual(links, [
    { age: '0-6' }, { age: '7-29' }, { age: '30-89' }, { age: '90+' },
    { outcome: 'improved' }, { outcome: 'no_change' }, { outcome: 'unknown' },
    { measurement: 'measured' }, { measurement: 'unmeasured' }, { measurement: 'worsened' },
  ]);
  assert.deepEqual([...html.matchAll(/<rect width="([^"]+)"/g)].map(m => m[1]),
    ['25%', '12.5%', '12.5%', '50%', '50%', '25%', '25%']);
  assert.match(html, /stroke-dasharray="75 100".*75%/);
  assert.match(html, /href="\/\?q=a&amp;x=1"/);
  assert.doesNotMatch(html, /style=|<script/);
});

test('repeat groups use original values for filtering and display safe labels', () => {
  const group = { tool: 'A&"B', summary: '<script>\u202e', kind: 'failure' as const };
  const html = analysis({ ...empty, repeats: [{ ...group, total: 3 }], repeatGroups: 11 }, patch => {
    assert.deepEqual(patch, group);
    return '/?summary=' + encodeURIComponent(group.summary);
  });
  assert.match(html, /A&amp;&quot;B/);
  assert.match(html, /&lt;script&gt;�/);
  assert.match(html, /3 reports/);
  assert.match(html, /Repeated issues \(11\)/);
  assert.doesNotMatch(html, /<script>|\p{Bidi_Control}/u);
});

test('zero matches, no measurements and near-complete coverage remain distinct', () => {
  const html = analysis(empty, () => assert.fail('no links for empty subsets'));
  assert.match(html, /No resolved reports/);
  assert.match(html, /No measurements to compare/);
  assert.doesNotMatch(html, /NaN|Infinity|<a |<strong>0%/);
  for (const [measured, label] of [[0, '0%'], [1, '&lt;0.1%'], [9999, '&gt;99.9%'], [10000, '100%']] as const) {
    const result = analysis({ ...empty, outcomes: { ...empty.outcomes, improved: 10000 }, measured }, () => '/');
    assert.ok(result.includes('<strong>' + label + '</strong>'));
  }
});
