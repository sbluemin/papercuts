import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { references, snapshot } from '../src/issues.ts';
import { openStore } from '../src/store.ts';

test('compound tool names parse independently of service and order', () => {
  const expected = [{mcp:'a',tool:'a.tool'}, {mcp:'b',tool:'b.tool'}];
  assert.deepEqual(references('A:tool / B:tool'), expected);
  assert.deepEqual(references('A/tool + B/tool'), expected);
  assert.deepEqual(references('B.tool(x) + mcp__A__tool'), expected.toReversed());
});

test('same-size membership replacement, source growth and status changes invalidate old confirmations', t => {
  const dir = mkdtempSync(join(tmpdir(),'issue-confirm-'));
  const store = openStore(dir);
  t.after(() => { store.close(); rmSync(dir,{recursive:true,force:true}); });
  const [a,b,c,d] = ['a','b','c','d'].map(summary => store.create({tool:'test.send',kind:'failure',summary}).id);
  const token = (id: string) => snapshot(store.issues().find(i => i.id === id)!.reports);
  const mergeVersion = token(a) + '.' + token(b);
  assert.ok(store.merge(b,c));
  assert.equal(store.merge(a,b,mergeVersion),false);
  const pair = token(b);
  assert.ok(store.split(b,c));
  assert.ok(store.merge(b,d));
  assert.equal(store.resolveIssue(b,{completion_comment:'Stale'},pair),false);
  const replaced = token(b);
  store.setStatus(d,'reviewing');
  assert.equal(store.split(b,d,replaced),false);
  assert.equal(store.resolveIssue(b,{completion_comment:'Stale'},replaced),false);
  assert.deepEqual([a,b,c,d].map(id => store.get(id)!.status),['new','new','new','reviewing']);
  assert.ok(store.resolveIssue(b,{completion_comment:'Reviewed'},token(b)));
});
