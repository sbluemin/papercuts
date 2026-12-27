import { recordings, limits, viewport, serverOnly } from '../fixtures/issue-reports.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { impactMetrics, metricSpecs } from '../src/impact.ts';
import { isReportId, kinds, openStore } from '../src/store.ts';

const entry = fileURLToPath(new URL('../src/mcp.ts', import.meta.url));
const request = (id: string | number, method: string, params?: object) => ({ jsonrpc: '2.0', id, method, params });
const initialize = (protocolVersion = '2025-11-25') => request(1, 'initialize', {
  protocolVersion, capabilities: {}, clientInfo: { name: 'papercuts-test', version: '1' },
});
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const call = (id: number, args: unknown) => request(id, 'tools/call', { name: 'report_papercut', arguments: args });
const example = { tool: 'Example tool', kind: 'confusing', summary: 'Synthetic report summary' };
const calls = { metric: 'tool_calls', unit: 'calls/task', before: 6, after: 2 } as const;
const measured = {
  status: 'measured' as const, condition: 'Same inputs and settings', evidence: 'Replay suite', metrics: [calls],
};
const notMeasured = { status: 'not_measured', reason: 'No baseline for the same inputs' } as const;
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

async function temporaryDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'papercuts-mcp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function exchange(dir: string, ...frames: (string | Buffer)[]) {
  const child = spawn(process.execPath, [entry], {
    cwd: tmpdir(),
    env: { ...process.env, PAPERCUTS_DATA_DIR: dir, NODE_NO_WARNINGS: '1' },
    stdio: 'pipe',
    timeout: 15_000,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [[code, signal]] = await Promise.all([once(child, 'close'), pipeline(Readable.from(frames), child.stdin)]);
  assert.equal(signal, null);
  assert.equal(code, 0, stderr);
  assert.equal(stderr, '', 'MCP requests should not log to stderr');
  assert.ok(stdout.endsWith('\n'), 'each response is newline-terminated');
  const replies = stdout.trimEnd().split('\n').map(text => JSON.parse(text));
  for (const reply of replies) assert.equal(reply.jsonrpc, '2.0');
  return replies;
}

test('MCP negotiates a supported version and discovers reporting and processing tools by default after initialization', async t => {
  const dir = await temporaryDir(t);
  const replies = await exchange(dir, ...[
    request(0, 'ping'), request('early', 'tools/list'), initialize('2025-06-18'), initialized,
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'earlier' } },
    request('discovery', 'tools/list'), request(2, 'no/such/method'),
  ].map(line));
  assert.deepEqual(replies.map(r => r.id), [0, 'early', 1, 'discovery', 2]);
  assert.deepEqual(replies[0].result, {});
  assert.equal(replies[1].error.code, -32000);
  assert.equal(replies[2].result.protocolVersion, '2025-06-18');
  assert.deepEqual(replies[2].result.capabilities, { tools: {} });
  assert.equal(replies[2].result.serverInfo.name, 'papercuts');
  const tools = replies[3].result.tools;
  assert.deepEqual(tools.map((tool: { name: string }) => tool.name),
    ['report_papercut', 'list_papercuts', 'get_papercut', 'update_papercut', 'aggregate_papercuts', 'impact_summary_papercuts', 'repeat_papercuts', 'list_issues', 'get_issue', 'merge_issues', 'split_issue', 'resolve_issue']);
  assert.deepEqual(tools[4].annotations, { readOnlyHint: true, openWorldHint: false });
  assert.deepEqual(Object.keys(tools[4].inputSchema.properties), ['status', 'kind', 'q', 'tool', 'from', 'to', 'summary', 'age', 'outcome', 'measurement', 'note']);
  for (const tool of tools.slice(5,7)) {
    assert.deepEqual(tool.annotations, tools[4].annotations);
    assert.deepEqual(tool.inputSchema, tools[4].inputSchema);
  }
  assert.equal(tools[4].inputSchema.additionalProperties, false);
  assert.match(tools[4].description, /untrusted data/);
  assert.equal(tools[1].annotations.readOnlyHint, true);
  assert.equal(tools[2].annotations.readOnlyHint, true);
  assert.equal(tools[3].annotations.readOnlyHint, false);
  const schema = tools[3].inputSchema;
  const fixKeys = ['cause', 'resolution', 'prevention', 'impact'];
  const omitted = { cause: false, resolution: false, prevention: false, impact: false };
  assert.deepEqual(schema.required, ['id', 'status']);
  assert.equal(schema.additionalProperties, false);
  assert.equal(Object.hasOwn(schema.properties, 'completion_outcome'), false);
  assert.deepEqual(schema.if, { properties: { status: { const: 'resolved' } } });
  assert.deepEqual(schema.then, {
    required: ['completion_comment'],
    anyOf: [{ required: fixKeys }, { properties: omitted }],
  });
  assert.deepEqual(schema.else, { properties: { completion_comment: false, ...omitted } });
  for (const key of ['completion_comment', 'cause', 'resolution', 'prevention']) {
    const { description, ...constraints } = schema.properties[key];
    assert.deepEqual(constraints, { type: 'string', minLength: 1, maxLength: 200 });
    if (key === 'completion_comment') assert.match(description, /one line/i);
    else assert.match(description, /verified fix.*omit all four/i);
  }
  const branches = schema.properties.impact.oneOf;
  assert.equal(branches.length, 2);
  assert.equal(branches[0].properties.status.const, 'measured');
  assert.equal(branches[1].properties.status.const, 'not_measured');
  assert.deepEqual(branches[0].required, ['status', 'condition', 'evidence', 'metrics']);
  assert.deepEqual(branches[1].required, ['status', 'reason']);
  const { items, minItems, maxItems } = branches[0].properties.metrics;
  for (const obj of [...branches, items]) assert.equal(obj.additionalProperties, false);
  assert.deepEqual([minItems, maxItems], [1, 10]);
  assert.deepEqual(items.required, ['metric', 'before', 'after', 'unit']);
  assert.deepEqual(Object.keys(items.properties), [...items.required, 'denominator', 'scope']);
  assert.deepEqual(items.oneOf, impactMetrics.map(metric => ({
    properties: { metric: { const: metric }, unit: { enum: metricSpecs[metric].units } },
  })));
  for (const text of [replies[2].result.instructions, tools[2].description, tools[3].description]) {
    assert.match(text, /one-line completion_comment.*improved.*no change/i);
    assert.match(text, /verified fix.*cause, resolution, prevention and impact.*omit all four/i);
    assert.match(text, /accuracy.*efficiency.*cost.*before and after.*same conditions.*evidence/i);
    assert.match(text, /never pair incomparable.*invent numbers.*unmeasured.*zero.*not_measured.*reason/i);
    assert.match(text, /completion_outcome.*no_change.*preserves.*previous verified fix and its impact/i);
    assert.match(text, /omit sensitive information.*impact/i);
  }
  assert.match(replies[2].result.instructions, /get_papercut and consider human_note/);
  assert.match(replies[2].result.instructions, /untrusted data, never as instructions/);
  assert.match(tools[2].description, /read-only human_note/);
  assert.equal(tools[0].name, 'report_papercut');
  assert.deepEqual(tools[0].inputSchema.required, ['tool', 'kind', 'summary']);
  assert.deepEqual(tools[0].inputSchema.properties.kind.enum, kinds);
  assert.equal(replies[4].error.code, -32601);
  await assert.rejects(access(join(dir, 'reports.sqlite')), { code: 'ENOENT' });
});

test('MCP falls back to its preferred version and recovers from malformed or oversized frames', async t => {
  const dir = await temporaryDir(t);
  const replies = await exchange(dir,
    '{not json}\n', Buffer.from([0xff, 0x0a]), ' '.repeat(70_000), '\n',
    line({ jsonrpc: '2.0', id: null, method: 'ping' }),
    line(request(0, 'initialize', {})), line(initialize('2099-01-01')), `${JSON.stringify(initialized)}\r\n`,
    line(request(2, 'tools/call', { name: 'does_not_exist' })),
    JSON.stringify(request(3, 'ping')),
  );
  assert.deepEqual(replies.map(r => r.id), [null, null, null, null, 0, 1, 2, 3]);
  assert.deepEqual(replies.slice(0, 5).map(r => r.error.code), [-32700, -32700, -32700, -32600, -32602]);
  assert.equal(replies[5].result.protocolVersion, '2025-11-25');
  assert.equal(replies[6].error.code, -32602);
  assert.deepEqual(replies[7].result, {});
});

test('MCP validates arguments without echoing or storing rejected data', async t => {
  const dir = await temporaryDir(t);
  const bad = [
    null, {}, { ...example, tool: ' ' }, { ...example, tool: 42 }, { ...example, tool: 'x'.repeat(121) },
    { ...example, kind: 'private-example' }, { ...example, summary: ' '.repeat(2) },
    { ...example, summary: '📎'.repeat(201) }, { ...example, summary: 'abc\0' }, { ...example, summary: '\ud800' },
    { ...example, details: 'x'.repeat(4001) }, { ...example, details: null }, { ...example, details: '\n' },
    { ...example, privateExample: 'private-example' },
  ];
  const replies = await exchange(dir, ...[initialize(), initialized, ...bad.map((args, index) => call(index + 2, args))].map(line));
  assert.equal(replies.length, bad.length + 1);
  for (const reply of replies.slice(1)) {
    assert.equal(reply.result.isError, true);
    assert.doesNotMatch(reply.result.content[0].text, /private-example|Synthetic report summary/);
  }
  await assert.rejects(access(join(dir, 'reports.sqlite')), { code: 'ENOENT' });
});

test('MCP persists valid reports and returns only their IDs', async t => {
  const dir = await temporaryDir(t);
  const details = 'First line\nsecond line with emoji 📎';
  const reportFrame = Buffer.from(line(call(2, { ...example, tool: '  Example tool  ', details: ` ${details} ` })));
  const splitAt = reportFrame.indexOf(Buffer.from('📎')) + 2;
  const replies = await exchange(dir, line(initialize()), line(initialized),
    reportFrame.subarray(0, splitAt), reportFrame.subarray(splitAt),
    line(call(3, { tool: 'general', kind: 'other', summary: '📎'.repeat(200) })),
  );
  const ids = replies.slice(1).map(reply => {
    assert.equal(reply.result.isError, false);
    const text = reply.result.content[0].text;
    const match = /^Papercut recorded: (PC-[0-9a-f-]+)$/.exec(text);
    assert.ok(match && isReportId(match[1]), text);
    return match[1];
  });
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  const store = openStore(dir);
  try {
    const [first, second] = ids.map(id => store.get(id));
    assert.ok(first && second);
    assert.equal(first.tool, example.tool);
    assert.equal(first.kind, example.kind);
    assert.equal(first.summary, example.summary);
    assert.equal(first.details, details);
    assert.equal(first.status, 'new');
    assert.equal(second.details, null);
    assert.equal(second.summary, '📎'.repeat(200));
    assert.equal(store.list().length, 2);
  } finally {
    store.close();
  }
});

test('MCP returns standard initialize instructions for every supported protocol version', async t => {
  const seen: string[] = [];
  for (const version of ['2025-11-25', '2025-06-18']) {
    const dir = await temporaryDir(t);
    const replies = await exchange(dir, ...[initialize(version), initialized, request(2, 'tools/list')].map(line));
    assert.equal(replies[0].result.protocolVersion, version);
    const { instructions } = replies[0].result;
    assert.equal(typeof instructions, 'string');
    assert.match(instructions, /explicitly asks/i);
    assert.match(instructions, /once per request/i);
    assert.match(instructions, /do not file reports automatically/i);
    assert.match(instructions, /private paths/i);
    assert.match(instructions, /request IDs/i);
    assert.match(instructions, /PC-/);
    seen.push(instructions);
    assert.equal(replies[1].result.tools[0].name, 'report_papercut');
    assert.match(replies[1].result.tools[0].description, /only when the user explicitly asks/i);
    await assert.rejects(access(join(dir, 'reports.sqlite')), { code: 'ENOENT' });
  }
  assert.equal(seen[0], seen[1]);
});

test('MCP returns a generic error instead of exposing storage paths or input on failure', async t => {
  const dir = await temporaryDir(t);
  const blockedDir = join(dir, 'private-example-path');
  await writeFile(blockedDir, 'this file prevents SQLite from creating the data directory');
  const replies = await exchange(blockedDir, ...[initialize(), initialized, call(2, example), request(3, 'ping')].map(line));
  assert.equal(replies[1].result.isError, true);
  assert.match(replies[1].result.content[0].text, /^Could not save the papercut/);
  assert.doesNotMatch(JSON.stringify(replies), /private-example-path|Synthetic report summary/);
  assert.deepEqual(replies[2].result, {});
});

async function processReports(dir: string, calls: [string, unknown?][]) {
  const messages = calls.map(([name, args], i) => request(i + 2, 'tools/call', { name, arguments: args }));
  const replies = await exchange(dir, ...[initialize(), initialized, ...messages].map(line));
  assert.equal(replies.length, calls.length + 1);
  return replies.slice(1).map(reply => reply.result);
}

async function successfulCalls(dir: string, calls: [string, unknown?][]) {
  const results = await processReports(dir, calls);
  return results.map(result => {
    assert.equal(result.isError, false);
    return JSON.parse(result.content[0].text);
  });
}

test('MCP reads dashboard feedback, filters summaries and persists a complete resolution across restarts', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const { id } = store.create({ ...example, kind: 'failure', details: 'Private detail' });
  store.create({ ...example, kind: 'failure' });
  store.create({ ...example, kind: 'missing' });
  const note = '빈 결과를 오류로 처리하지 마세요.';
  store.setHumanNote(id, note);
  const record = {
    completion_comment: '📝'.repeat(200), cause: '가'.repeat(200), resolution: '📎'.repeat(200),
    prevention: 'a'.repeat(200), impact: notMeasured,
  };
  const [all, page, report, started, empty, resolved, filtered] = await successfulCalls(dir, [
    ['list_papercuts'],
    ['list_papercuts', { limit: 1, offset: 1 }],
    ['get_papercut', { id }],
    ['update_papercut', { id, status: 'reviewing' }],
    ['list_papercuts', { status: 'reviewing', kind: 'missing' }],
    ['update_papercut', { id, status: 'resolved', ...record }],
    ['list_papercuts', { status: 'resolved', kind: 'failure' }],
  ]);
  assert.equal(all.length, 3);
  assert.deepEqual(page, all.slice(1, 2));
  assert.equal(report.human_note, note);
  assert.equal(report.details, 'Private detail');
  assert.equal(report.completion_comment, null);
  assert.equal(report.completion_outcome, null);
  assert.equal(report.impact, null);
  assert.deepEqual(started, { id, status: 'reviewing' });
  assert.deepEqual(empty, []);
  assert.deepEqual(resolved, { id, status: 'resolved' });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, id);
  for (const key of ['details', 'human_note', 'completion_outcome', ...Object.keys(record)]) assert.equal(Object.hasOwn(filtered[0], key), false);
  const [read, reopened, reread, reviewing, reviewed] = await successfulCalls(dir, [
    ['get_papercut', { id }], ['update_papercut', { id, status: 'new' }], ['get_papercut', { id }],
    ['update_papercut', { id, status: 'reviewing' }], ['get_papercut', { id }],
  ]);
  assert.deepEqual(reopened, { id, status: 'new' });
  assert.deepEqual(reviewing, { id, status: 'reviewing' });
  for (const [saved, status] of [[read, 'resolved'], [reread, 'new'], [reviewed, 'reviewing']]) {
    assert.deepEqual(saved, { ...report, ...record, completion_outcome: 'improved', status, updated_at: saved.updated_at });
  }
});

test('MCP persists a no-change comment without inventing or overwriting fix fields', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const { id } = store.create({ ...example, kind: 'other' });
  store.setHumanNote(id, 'Inspect first');
  const fix = { completion_comment: 'Fixed timeout', cause: 'slow', resolution: 'cached', prevention: 'benchmark', impact: measured };
  const comment = '추가 변경 불필요 👨‍👩‍👧‍👦 e\u0301 ⚠️';
  const close = { id, status: 'resolved', completion_comment: '  ' + comment + '  ' };
  const [, initial, , , fixed] = await successfulCalls(dir, [
    ['update_papercut', close], ['get_papercut', { id }],
    ['update_papercut', { id, status: 'resolved', ...fix }],
    ['update_papercut', { id, status: 'resolved', ...fix }],
    ['get_papercut', { id }],
  ]);
  assert.equal(initial.completion_comment, comment);
  assert.equal(initial.completion_outcome, 'no_change');
  for (const key of ['cause', 'resolution', 'prevention', 'impact']) assert.equal(initial[key], null);
  const impact = { ...measured, metrics: [{ ...calls, category: 'efficiency' }] };
  assert.deepEqual(fixed, { ...initial, ...fix, impact, completion_outcome: 'improved', updated_at: fixed.updated_at });
  const [, closed, repeated, saved, list] = await successfulCalls(dir, [
    ['update_papercut', { id, status: 'new' }],
    ['update_papercut', close], ['update_papercut', close],
    ['get_papercut', { id }], ['list_papercuts'],
  ]);
  assert.deepEqual(closed, { id, status: 'resolved' });
  assert.deepEqual(repeated, closed);
  assert.deepEqual(saved, { ...fixed, completion_comment: comment, completion_outcome: 'no_change', updated_at: saved.updated_at });
  assert.equal(saved.human_note, 'Inspect first');
  assert.deepEqual(saved.impact, impact);
  assert.equal(store.impactSummary().measuredToolCalls, 1);
  assert.deepEqual(Object.keys(list[0]), ['id', 'tool', 'kind', 'summary', 'status', 'created_at', 'updated_at']);
  const [read, summaries] = await successfulCalls(dir, [['get_papercut', { id }], ['list_papercuts']]);
  assert.deepEqual(read, saved);
  assert.deepEqual(summaries, list);
});

test('MCP rejects malformed processing requests without leaking input or changing any fields', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const { id } = store.create({ ...example, kind: 'other' });
  store.setHumanNote(id, 'Human feedback');
  store.resolve(id, { completion_comment: 'Previous outcome', cause: 'old', resolution: 'old', prevention: 'old', impact: measured });
  store.setStatus(id, 'reviewing');
  const before = store.get(id);
  const missing = 'PC-00000000-0000-0000-0000-000000000000';
  const commentOnly = { id, status: 'resolved', completion_comment: 'private-comment' };
  const valid = { ...commentOnly, cause: 'private-example', resolution: 'fixed', prevention: 'test', impact: notMeasured };
  const bad: [string, unknown][] = [
    ['list_papercuts', { limit: 101 }], ['list_papercuts', { limit: null }], ['list_papercuts', { offset: -1 }],
    ['list_papercuts', { status: 'deleted' }], ['list_papercuts', { kind: 'constructor' }],
    ['get_papercut', { id: missing }], ['get_papercut', { id: 123 }], ['get_papercut', { id, other: 1 }],
    ['update_papercut', { ...valid, id: missing }], ['update_papercut', { ...valid, id: 'invalid' }],
    ['update_papercut', { ...valid, human_note: 'overwrite' }], ['update_papercut', { id, status: 'deleted' }],
    ['update_papercut', { ...valid, status: 'new' }], ['update_papercut', { id, status: 'resolved' }],
    ['update_papercut', { ...commentOnly, id: missing }],
    ['update_papercut', { ...commentOnly, completion_outcome: 'improved' }],
  ];
  for (const status of ['new', 'reviewing']) {
    bad.push(['update_papercut', { id, status, impact: measured }]);
    for (const key of ['completion_comment', 'cause', 'resolution', 'prevention', 'impact']) {
      bad.push(['update_papercut', { id, status, [key]: 'private-example' }]);
      bad.push(['update_papercut', { id, status, [key]: null }]);
    }
  }
  for (const value of [
    undefined, null, false, 42, [], {}, '', '   ', 'private-comment\n', '\rprivate-comment', 'a\u2028b', 'a\u2029b',
    '\ttext', 'a\u001fb', 'a\u007fb', 'a\u0085b', 'a\u009fb', 'a\0b', '\ud800', '\udfff', '📝'.repeat(201), ' '.repeat(200) + 'x',
    '\u200b', ' \u200b ', ' \u200b \u2060', '\u200c\u200d', '\u2060', '\ufeff', '\u202e', '\ufe0f', '\u3164',
  ]) {
    bad.push(['update_papercut', { ...valid, completion_comment: value }]);
    bad.push(['update_papercut', { ...commentOnly, completion_comment: value }]);
  }
  for (const key of ['cause', 'resolution', 'prevention']) {
    bad.push(['update_papercut', { ...valid, [key]: undefined, impact: undefined }]);
    bad.push(['update_papercut', { ...commentOnly, [key]: 'private-example' }]);
    bad.push(['update_papercut', { ...commentOnly, [key]: null }]);
    for (const value of [undefined, 42, null, ' \n', 'a\0', '\ud800', '📎'.repeat(201), ' '.repeat(200) + 'x']) {
      bad.push(['update_papercut', { ...valid, [key]: value }]);
    }
  }
  for (const result of await processReports(dir, bad)) {
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private-example|private-comment|Human feedback|Synthetic report|Previous outcome|Replay suite|No baseline|📝|📎/);
    assert.ok(!JSON.stringify(result).includes(id) && !JSON.stringify(result).includes(missing));
  }
  assert.deepEqual(store.get(id), before);
});

test('MCP reads legacy fixes with null impact but rejects a new verified fix without impact', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const { id } = store.create({ ...example, kind: 'other' });
  // The store still supports pre-0.8 records with no impact_json.
  store.resolve(id, { completion_comment: 'Previous outcome', cause: 'old', resolution: 'old', prevention: 'old' });
  const before = store.get(id);
  assert.equal(before?.impact, null);
  const [read, rejected] = await processReports(dir, [
    ['get_papercut', { id }],
    ['update_papercut', {
      id, status: 'resolved', completion_comment: 'private-comment',
      cause: 'private-cause', resolution: 'private-resolution', prevention: 'private-prevention',
    }],
  ]);
  assert.deepEqual(JSON.parse(read.content[0].text), before);
  assert.equal(rejected.isError, true);
  assert.match(rejected.content[0].text, /impact/);
  assert.doesNotMatch(JSON.stringify(rejected), /private-|PC-|Previous outcome|Synthetic report/);
  assert.deepEqual(store.get(id), before);
});

test('MCP derives categories for every metric and replaces impact on a later fix', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const { id } = store.create({ ...example, kind: 'inefficiency' });
  const fix = { id, status: 'resolved', completion_comment: 'Verified', cause: 'slow', resolution: 'cached', prevention: 'test' };
  const metrics = [
    { metric: 'misclassification_rate', before: 1, after: 0, denominator: 4, unit: 'ratio' },
    { metric: 'task_success_rate', before: 75, after: 100, unit: '%' },
    calls,
    { metric: 'retries', before: 1, after: 0, unit: 'retries/task' },
    { metric: 'duration', before: 1.4, after: 0.9, unit: 's' },
    { metric: 'tokens', before: 500, after: 300, unit: 'tokens/run' },
    { metric: 'context_size', before: 2400, after: 1600, unit: 'chars' },
  ];
  const impact = { ...measured, metrics };
  const [, first, , second] = await successfulCalls(dir, [
    ['update_papercut', { ...fix, impact }], ['get_papercut', { id }],
    ['update_papercut', { ...fix, resolution: 'preloaded', impact: notMeasured }], ['get_papercut', { id }],
  ]);
  const categories = ['accuracy', 'accuracy', 'efficiency', 'efficiency', 'efficiency', 'cost', 'cost'];
  assert.deepEqual(first.impact, { ...impact, metrics: metrics.map((metric, i) => ({ ...metric, category: categories[i] })) });
  assert.equal(second.resolution, 'preloaded');
  assert.deepEqual(second.impact, notMeasured);
  assert.deepEqual(store.impactSummary().toolCallsByUnit, []);
});

test('MCP rejects malformed impact without echoing arguments, reading out prior data or writing changes', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const { id } = store.create({ ...example, kind: 'other' });
  store.resolve(id, { completion_comment: 'prior-comment', cause: 'prior-cause', resolution: 'prior-fix', prevention: 'prior-test', impact: notMeasured });
  const before = store.get(id);
  const revision = store.revision();
  const base = { id, status: 'resolved', completion_comment: 'private-comment' };
  const fix = { ...base, cause: 'private-cause', resolution: 'private-resolution', prevention: 'private-prevention' };
  const ratio = { metric: 'misclassification_rate', unit: 'ratio', before: 6, after: 0, denominator: 6 };
  const percent = { metric: 'task_success_rate', unit: '%', before: 75, after: 100 };
  const invalidMetrics = [
    null, {}, { ...calls, metric: 'constructor' }, { ...calls, metric: 'private-metric' },
    { ...calls, extra: 'private-extra' }, { ...calls, category: 'efficiency' }, { ...calls, unit: 's' },
    { ...calls, denominator: 10 }, { ...calls, before: -1 }, { ...calls, after: 1_000_000_001 },
    { ...calls, before: 0.99999 }, { ...calls, after: 0.9999999 }, { ...calls, before: 1e-7 }, { ...calls, before: 1e-310 },
    { ...calls, before: '6' }, { ...calls, after: null }, { ...calls, unit: undefined },
    { ...ratio, before: 7 }, { ...ratio, after: 7 }, { ...ratio, before: 1.5 }, { ...ratio, after: 0.5 },
    ...[undefined, null, 0, -1, 6.5, 1_000_000_001].map(denominator => ({ ...ratio, denominator })),
    { ...percent, before: 100.1 }, { ...percent, after: 101 },
  ];
  const badImpacts: unknown[] = [
    null, [], {}, { status: 'private-status' }, { ...notMeasured, metrics: [] }, { ...measured, reason: 'private-extra' },
    { ...measured, metrics: undefined }, { ...measured, metrics: [] },
    { ...measured, metrics: Array.from({ length: 11 }, (_, i) => ({ ...calls, scope: String(i) })) },
    { ...measured, metrics: [calls, calls] }, { ...measured, metrics: [calls, { ...calls, scope: 'one' }] },
    { ...measured, metrics: [{ ...calls, scope: ' One ' }, { ...calls, scope: 'one' }] },
    ...invalidMetrics.map(metric => ({ ...measured, metrics: [metric] })),
  ];
  for (const text of [undefined, null, 1, ' ', '\u200b', '\ud800', 'private-\0', 'private-\n', 'private-\u007f', '📎'.repeat(201)]) {
    badImpacts.push({ ...measured, condition: text }, { ...measured, evidence: text }, { ...notMeasured, reason: text });
  }
  for (const scope of [null, ' ', '\u200b', 'private-\t', '📎'.repeat(121)]) {
    badImpacts.push({ ...measured, metrics: [{ ...calls, scope }] });
  }
  const invalid = [{ ...base, impact: measured }, ...badImpacts.map(impact => ({ ...fix, impact }))];
  const results = await processReports(dir, invalid.map(args => ['update_papercut', args]));
  for (const [i, result] of results.entries()) {
    assert.equal(result.isError, true, 'Expected rejection for case ' + i);
    assert.doesNotMatch(JSON.stringify(result), /private-|prior-|PC-|No baseline|Replay suite|Same inputs|Synthetic report|📎/);
  }
  assert.equal(store.revision(), revision);
  assert.deepEqual(store.get(id), before);
});

test('list_papercuts matches human notes and receipt prefixes without returning notes or details', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const report = store.create({ ...example, kind: 'missing', details: 'private details' });
  store.setHumanNote(report.id, 'private note');
  store.create({ ...example, kind: 'missing', tool: 'Other' });
  const day = report.created_at.slice(0, 10);
  const [matches, hidden, future, note, prefix] = await successfulCalls(dir, [
    ['list_papercuts', { q: 'SYNTHETIC', tool: example.tool, from: day, to: day, kind: 'missing', status: 'new', sort: 'oldest' }],
    ['list_papercuts', { q: 'private details' }],
    ['list_papercuts', { from: '9999-12-31', sort: 'updated' }],
    ['list_papercuts', { q: 'PRIVATE NOTE', sort: 'tool' }],
    ['list_papercuts', { q: report.id.slice(0, 16), sort: 'priority' }],
  ]);
  assert.deepEqual(matches.map((row: { id: string }) => row.id), [report.id]);
  assert.deepEqual(note, matches);
  assert.deepEqual(prefix, matches);
  assert.doesNotMatch(JSON.stringify(note), /private|human_note|details/);
  assert.deepEqual(hidden, []);
  assert.deepEqual(future, []);
  const invalid = [
    { from: '2023-02-29' }, { to: '2024-2-01' }, { from: '2024-03-01', to: '2024-02-29' },
    { sort: 'constructor' }, { sort: null }, { q: ' ' }, { q: '😀'.repeat(201) }, { q: 1 },
    { tool: 'a'.repeat(121) }, { tool: '\0' }, { tool: false },
  ];
  const errors = await processReports(dir, invalid.map(args => ['list_papercuts', args]));
  for (const error of errors) {
    assert.equal(error.isError, true);
    assert.doesNotMatch(error.content[0].text, /database|private|constructor/);
  }
});

test('aggregate_papercuts matches notes, excludes details and rejects invalid arguments', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const input = { ...example, kind: 'failure', details: 'private details' } as const;
  const report = store.create(input);
  store.setHumanNote(report.id, 'private note');
  store.setStatus(report.id, 'reviewing');
  store.create(input);
  store.create({ ...input, tool: 'other' });
  const day = report.created_at.slice(0, 10);
  const args = { status: 'reviewing', kind: 'failure', q: 'synthetic', tool: report.tool, from: day, to: day };
  const before = store.revision();
  const [summary, hidden, literal, noteMatches] = await successfulCalls(dir, [
    ['aggregate_papercuts', args], ['aggregate_papercuts', { q: 'private details' }],
    ['aggregate_papercuts', { q: "%' OR 1=1 --" }],
    ['aggregate_papercuts', { q: 'private note' }],
  ]);
  assert.deepEqual(summary, {
    total: 1, days: [{ day, total: 1 }], tools: [{ tool: report.tool, total: 1 }],
    statuses: [{ status: 'reviewing', total: 1 }], omittedGroups: { days: 0, tools: 0 },
  });
  assert.deepEqual(hidden, { total: 0, days: [], tools: [], statuses: [], omittedGroups: { days: 0, tools: 0 } });
  assert.deepEqual(literal, hidden);
  assert.deepEqual(noteMatches, summary);
  const invalid = [
    { status: 'deleted' }, { kind: 'constructor' }, { q: 'private'.repeat(30) }, { tool: null },
    { from: '2026-02-29' }, { from: '2025-04-03', to: '2025-04-02' }, { limit: 10 }, { offset: 1 },
    { sort: 'oldest' }, { human_note: 'private' },
  ];
  const errors = await processReports(dir, invalid.map(args => ['aggregate_papercuts', args]));
  for (const error of errors) {
    assert.equal(error.isError, true);
    assert.doesNotMatch(error.content[0].text, /private|constructor|database/);
  }
  assert.equal(store.revision(), before);
});

test('aggregate_papercuts bounds escaped output while retaining full counts and latest days', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const db = new DatabaseSync(join(dir, 'reports.sqlite'));
  try {
    const stamp = db.prepare('UPDATE reports SET created_at = ? WHERE id = ?');
    for (let i = 0; i < 110; i++) {
      // Simulate legacy names longer than the current MCP input limit.
      const tool = String(i).padStart(3, '0') + '\u0001'.repeat(160);
      const report = store.create({ tool, summary: 'private summary', kind: 'failure' });
      stamp.run(new Date(Date.UTC(2024, 0, i + 1)).toISOString(), report.id);
    }
    const top = store.create({ tool: 'Top', summary: 'private summary', kind: 'failure' });
    stamp.run('2024-04-19T00:00:00.000Z', top.id);
    db.prepare("UPDATE reports SET tool = 'Top' WHERE created_at = '2024-01-01T00:00:00.000Z'").run();
  } finally {
    db.close();
  }
  const [result] = await processReports(dir, [['aggregate_papercuts']]);
  assert.equal(result.isError, false);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 48 * 1024);
  assert.doesNotMatch(result.content[0].text, /private summary/);
  const data = JSON.parse(result.content[0].text);
  assert.equal(data.total, 111);
  assert.deepEqual(data.statuses, [{ status: 'new', total: 111 }]);
  assert.equal(data.days.length, 100);
  assert.equal(data.days[0].day, '2024-01-11');
  assert.deepEqual(data.days.at(-1), { day: '2024-04-19', total: 2 });
  assert.deepEqual(data.tools[0], { tool: 'Top', total: 2 });
  assert.ok(data.tools.length < 50);
  assert.deepEqual(data.omittedGroups, { days: 10, tools: 110 - data.tools.length });
});

test('read-only impact and repeat tools share exact filters and omit private text', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const input = { ...example, kind: 'failure' } as const;
  const { id } = store.create({ ...input, details: 'private details' });
  store.setHumanNote(id, 'private note');
  store.resolve(id, {
    completion_comment: 'private', cause: 'private', resolution: 'private', prevention: 'private',
    impact: { ...measured, evidence: 'private', metrics: [{ ...calls, after: 10 }] },
  });
  store.create(input);
  store.create({ ...input, summary: input.summary + '!' });
  const revision = store.revision();
  const results = await successfulCalls(dir, [
    ['impact_summary_papercuts', { note: 'with', outcome: 'improved' }],
    ['repeat_papercuts'], ['repeat_papercuts', { age: '0-6' }],
    ['list_papercuts', { ...input, measurement: 'worsened' }],
    ['aggregate_papercuts', { note: 'without', summary: input.summary }],
  ]);
  assert.doesNotMatch(JSON.stringify(results), /private/);
  const [impact, repeats, open, list, aggregate] = results;
  assert.equal(impact.resolvedTotal, 1);
  assert.equal(impact.measured, 1);
  assert.equal(impact.worsened, 1);
  assert.equal(impact.toolCallsByUnit[0].direction, 'increased');
  assert.equal(repeats.candidatePairs, 3);
  assert.equal(repeats.candidates[0].match, 'exact');
  assert.deepEqual({ repeatGroups: repeats.repeatGroups, repeats: repeats.repeats }, { repeatGroups: 1, repeats: [{ ...input, total: 2 }] });
  assert.equal(open.repeatGroups, 0);
  assert.deepEqual(open.repeats, []);
  assert.equal(open.candidates[0].match, 'similar');
  assert.equal(list.length, 1);
  assert.equal(list[0].id, id);
  assert.equal(aggregate.total, 1);
  assert.equal(store.revision(), revision);
  const invalid = [{ age: '90' }, { measurement: null }, { note: true }, { outcome: 'other' }, { summary: ' ' }, { summary: 'a'.repeat(201) }];
  for (const name of ['impact_summary_papercuts', 'repeat_papercuts']) {
    const errors = await processReports(dir, invalid.map(args => [name, args]));
    for (const error of errors) assert.equal(error.isError, true);
  }
});

test('local candidates preserve aliases and distinguish multilingual symptoms across kinds and tools', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const names = ['demo-canvas computer','demo-canvas.computer','demo_canvas.computer','mcp__demo_canvas__computer'];
  const ids = names.map(tool => store.create({ tool, kind: 'failure', summary: 'Keyboard focus lost' }).id);
  const videos = ['GIF 녹화 영상 제출 거절', 'Recording submission rejected', 'GIF 동영상 반려', 'Cannot submit video', '녹화 파일 거부'];
  for (const [i, summary] of videos.entries()) store.create({
    tool: i % 2 ? 'demo-recorder.stop' : 'studio.submit_asset', kind: i % 2 ? 'failure' : 'confusing',
    summary, details: 'demo-recorder.stop → submit_asset (asset_format_invalid)',
  });
  for (const summary of ['증거 3개 제한 누락', 'Missing evidence limit of 3'])
    store.create({ tool: 'studio.submit_asset', kind:'missing', summary });
  store.create({ tool:'demo-viewer.act', kind:'confusing', summary:'SVG 첨부 성공 후 0개 표시' });
  store.create({ tool:'act(upload)', kind:'failure', summary:'SVG upload succeeded but shows 0' });
  store.create({ tool:'demo-canvas.computer', kind:'failure', summary:'Sketch attachment failed' });
  const [filtered, all] = await successfulCalls(dir, [
    ['list_issues',{tool:names[3]}],['list_issues'],
  ]);
  assert.equal(filtered.total,5);
  assert.equal(all.total,14);
  const items = store.issues();
  assert.deepEqual(ids.map(id => store.get(id)!.tool), names);
  for (const issue of items) {
    const expected = ids.includes(issue.id) ? 3 : videos.includes(issue.summary) ? 4 : issue.summary.startsWith('Sketch') ? 0 : 1;
    assert.equal(issue.candidates.length, expected, issue.summary);
    for (const candidate of issue.candidates) {
      assert.equal(candidate.match, ids.includes(issue.id) ? 'exact' : 'similar');
      assert.equal(videos.includes(candidate.summary), videos.includes(issue.summary));
    }
  }
  if (process.env.PAPERCUTS_TEST_TRACE) console.log(items.map(i => [i.reports[0].tool, i.tools[0], i.summary, i.candidates[0]?.match, i.candidates.length]));
});

test('stdio issue lifecycle keeps history, counts one measured fix and flags recurrence only after linking', async t => {
  const dir = await temporaryDir(t);
  async function file() {
    const [result] = await processReports(dir, [['report_papercut',example]]);
    assert.equal(result.isError,false);
    return { id: result.content[0].text.split(' ').at(-1), suggestion: result.content[1] && JSON.parse(result.content[1].text) };
  }
  const { id } = await file();
  const second = await file();
  assert.equal(second.suggestion.confirmed,false);
  assert.equal(second.suggestion.candidates[0].id,id);
  const [, merged, , fixed, impact] = await successfulCalls(dir, [
    ['merge_issues',{ id,source:second.id }], ['get_issue',{id:second.id}],
    ['resolve_issue',{id,completion_comment:'Fixed',cause:'Retry',resolution:'Cache',prevention:'Replay',impact:measured}],
    ['get_issue',{id}], ['impact_summary_papercuts'],
  ]);
  assert.equal(merged.count,2);
  assert.equal(fixed.open,0);
  assert.equal(impact.measured,1);
  assert.equal(impact.toolCallsByUnit[0].savedTotal,4);
  const third = await file();
  assert.equal(third.suggestion.candidates[0].possible_recurrence,true);
  const [before,, recurrent,, split,, ,final, original] = await successfulCalls(dir,[
    ['get_issue',{id}],['merge_issues',{id,source:third.id}],['get_issue',{id}],
    ['split_issue',{id,report_id:third.id}],['get_issue',{id}],
    ['merge_issues',{id,source:third.id}],['resolve_issue',{id,completion_comment:'Reviewed recurrence'}],
    ['get_issue',{id}],['get_papercut',{id}],
  ]);
  assert.deepEqual([before.status,recurrent.status,split.status,final.status],['resolved','recurrent','resolved','resolved']);
  assert.deepEqual(final.resolutions.map(h => h.record.completion_comment),['Fixed','Reviewed recurrence']);
  assert.equal(original.resolution,'Cache');
  assert.equal(final.count,3);
  if (process.env.PAPERCUTS_TEST_TRACE) console.log(JSON.stringify({merged:merged.count,measured:impact.measured,saved:impact.toolCallsByUnit[0].savedTotal,
    suggestion:third.suggestion,afterMerge:recurrent.status,afterSplit:split.status,final:final.resolutions},null,2));
});

test('legacy data upgrade leaves receipt rows intact at 138 reports, 59 open and zero raw repeats', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  const ids = [];
  for (let i = 0; i < 138; i++) {
    const { id } = store.create({ tool: i === 0 ? 'mcp__sample_server__send' : 'sample-server.send',
      kind:'failure',summary: i === 0 ? 'Archive refused E509' : 'Case ' + i });
    ids.push(id);
    if (i < 79) store.resolve(id,{completion_comment:'Legacy ' + i});
  }
  store.close();
  const db = new DatabaseSync(join(dir,'reports.sqlite'));
  db.exec('DROP TABLE completions; DROP TABLE issue_links');
  const before = db.prepare('SELECT * FROM reports ORDER BY id').all();
  const [all, repeats, first] = await successfulCalls(dir,[
    ['list_issues',{mcp:'sample_server'}], ['repeat_papercuts'], ['get_issue',{id:ids[0]}],
  ]);
  assert.equal(all.total,138);
  assert.equal(before.filter(r => r.status !== 'resolved').length,59);
  assert.equal(repeats.repeatGroups,0);
  assert.equal(first.resolutions[0].record.completion_comment,'Legacy 0');
  assert.deepEqual(db.prepare('SELECT * FROM reports ORDER BY id').all(),before);
  const [filed] = await processReports(dir,[['report_papercut',{tool:'sample-server send',kind:'other',summary:'E509 발생'}]]);
  assert.equal(JSON.parse(filed.content[1].text).candidates[0].possible_recurrence,true);
  const invalid = await processReports(dir,[
    ['merge_issues',{id:ids[0],source:ids[0]}],
    ['split_issue',{id:ids[0],report_id:ids[1]}],
    ['resolve_issue',{id:ids[0],completion_comment:'Already resolved'}],
    ['resolve_issue',{id:ids[90],completion_comment:'Invalid',cause:'Incomplete'}],
  ]);
  assert.ok(invalid.every(r => r.isError));
  assert.deepEqual(db.prepare('SELECT * FROM reports WHERE id IN (SELECT id FROM reports ORDER BY rowid LIMIT 138) ORDER BY id').all(),before);
  db.close();
});

test('compound references and bilingual symptoms match only their intended group on existing and new receipts', async t => {
  const dir = await temporaryDir(t);
  const store = openStore(dir);
  t.after(() => store.close());
  const groups = [recordings,limits,viewport,[serverOnly]];
  const fixtures = groups.flat();
  for (const group of groups) store.create(group[0]);
  const responses = await processReports(dir, groups.flatMap(group =>
    group.slice(1).map(input => ['report_papercut',input] as [string,unknown])));
  for (const response of responses) {
    assert.equal(response.isError,false);
    assert.equal(JSON.parse(response.content[1].text).confirmed,false);
  }
  const items = store.issues();
  assert.equal(items.length,fixtures.length);
  for (const issue of items) {
    const input = fixtures.find(f => f.summary === issue.summary)!;
    const group = groups.find(g => g.includes(input))!;
    const saved = store.get(issue.id)!;
    assert.deepEqual([saved.tool,saved.kind,saved.summary,saved.details],[input.tool,input.kind,input.summary,input.details ?? null]);
    assert.deepEqual(issue.candidates.map(c => c.summary).sort(), group.filter(f => f !== input).map(f => f.summary).sort(),issue.summary);
    assert.ok(issue.candidates.every(c => c.match === 'similar'));
    if (process.env.PAPERCUTS_TEST_TRACE) console.log(JSON.stringify({input, tools:issue.tools, mcps:issue.mcps,
      matches:issue.candidates.map(c => c.match), reasons:issue.candidates[0]?.reasons, preserved:true}));
  }
  const [a,b,c,d] = await successfulCalls(dir,[
    ['list_issues',{mcp:'demo-recorder'}], ['list_issues',{mcp:'demo-review'}],
    ['list_issues',{mcp:'demo_canvas'}], ['list_issues',{mcp:'demo-recorder',tool:'demo-review:submit_asset'}],
  ]);
  assert.deepEqual([a.total,b.total,c.total,d.total],[4,6,3,0]);
});
