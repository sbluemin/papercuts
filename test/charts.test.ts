import assert from 'node:assert/strict';
import { test } from 'node:test';
import { charts, comparison } from '../src/charts.ts';

test('overview shows daily counts, tool links and status shares without inline styles', () => {
  const tool = 'A"><script>&';
  const html = charts({
    total: 4,
    days: [{ day: '2026-01-01', total: 1 }, { day: '2026-01-02', total: 3 }],
    tools: [{ tool, total: 2 }],
    statuses: [{ status: 'new', total: 1 }, { status: 'resolved', total: 3 }],
  }, name => {
    assert.equal(name, tool);
    return '/?kind=other&tool=' + encodeURIComponent(name);
  });
  assert.equal(html.match(/<figure data-picture>/g)?.length, 3);
  assert.ok(html.includes('href="/?kind=other&amp;tool=' + encodeURIComponent(tool) + '"'));
  assert.match(html, /A&quot;&gt;&lt;script&gt;&amp;/);
  assert.match(html, /2026-01-01<\/time>.*width="33\.33[^"]*%".*<span>1<\/span>/);
  assert.match(html, /New<\/span>.*width="25%"/);
  assert.doesNotMatch(html, /<script|style=|NaN|Infinity/);
});

test('empty results and unmeasured impact omit charts', () => {
  assert.equal(charts({ total: 0, days: [], tools: [], statuses: [] }, () => '/'), '');
  assert.equal(comparison({ status: 'not_measured', reason: 'No baseline' }), '');
});

test('before and after share a scale per metric, including zero, percent and ratio', () => {
  const html = comparison({ status: 'measured', condition: 'fixture', evidence: 'sample', metrics: [
    { category: 'efficiency', metric: 'duration', unit: 's', before: 4, after: 2, scope: '<run>' },
    { category: 'accuracy', metric: 'task_success_rate', unit: 'ratio', denominator: 8, before: 2, after: 6 },
    { category: 'accuracy', metric: 'misclassification_rate', unit: '%', before: 1, after: 2 },
    { category: 'cost', metric: 'tokens', unit: 'tokens/run', before: 0, after: 0 },
  ] });
  assert.deepEqual([...html.matchAll(/<rect width="([^"]+)"/g)].map(m => m[1]),
    ['100%', '50%', '25%', '75%', '1%', '2%', '0%', '0%']);
  assert.match(html, /&lt;run&gt;/);
  assert.match(html, /6\/8/);
  assert.match(html, /data-change="regressed"/);
});

test('active dates have direct UTC labels and tool links preserve the original filter', () => {
  const tool = 'abc\u202Edef\u2069';
  const html = charts({
    total: 6,
    days: [{ day: '2025-12-31', total: 4 }, { day: '2026-01-02', total: 2 }],
    tools: [{ tool, total: 6 }], statuses: [{ status: 'new', total: 6 }],
  }, name => '/?tool=' + encodeURIComponent(name));
  assert.match(html, /Active days \(UTC\)/);
  assert.match(html, /2026-01-02<\/time>.*width="50%".*<span>2<\/span>.*2025-12-31<\/time>/);
  assert.doesNotMatch(html, /2026-01-01|\p{Bidi_Control}/u);
  assert.ok(html.includes(encodeURIComponent(tool)));
  assert.match(html, /abc�def�/);
  assert.equal(html.match(/<svg /g)?.length, html.match(/aria-hidden="true" viewBox=/g)?.length);
});

test('comparison isolates scope text and removes bidi controls', () => {
  const html = comparison({ status: 'measured', condition: 'fixture', evidence: 'sample', metrics: [
    { category: 'efficiency', metric: 'duration', unit: 'ms', before: 1, after: 0, scope: 'test\u061c' },
  ] });
  assert.match(html, /<figure data-picture.*<figcaption/s);
  assert.match(html, /<bdi>test�<\/bdi>/);
});
