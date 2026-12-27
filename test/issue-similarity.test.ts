import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueIndex } from '../src/issues.ts';
import type { ReportInput } from '../src/store.ts';
import { recordings, viewport } from '../fixtures/issue-reports.ts';

const sample = (tool: string, summary: string, kind: ReportInput['kind'] = 'failure', details = '') =>
  ({ tool, summary, kind, details });

const groups = [
  [
    sample('review_desk.accept', '근거 목록은 7개 한도인데 입력 스키마에 표시되지 않음', 'missing'),
    sample('review-desk:accept', '증빙 최대 7건 제한이 스키마에서 누락됨', 'confusing'),
  ],
  [
    sample('viewer.act', 'HTML 첨부를 완료했지만 파일 수가 0으로 표시됩니다'),
    sample('viewer.act(upload)', 'HTML 파일 업로드는 성공했으나 총 0개로 표시됨', 'confusing'),
  ],
  [
    sample('desktop.act', '저장소 MR의 파일 버튼에서 이미지 첨부가 실패함'),
    sample('desktop.act', '저장소 MR에 PNG 파일을 업로드하는 버튼이 실패하고 창이 닫힙니다'),
  ],
  recordings.map(r => ({ ...r, tool: 'review-desk.accept + capture.stop' })),
  viewport,
  [
    sample('console.seed', 'Cannot populate an empty work queue', 'failure', 'setup_stage_aborted'),
    sample('console import', '테스트 환경 초기화가 도중에 멈춤', 'other', 'setup_stage_aborted'),
  ],
];
const unrelated = [
  sample('review-desk.accept', 'Inline previews time out'),
  sample('review-desk.accept', '승인취소 후 이전 기록 사라짐'),
  sample('viewer.act', 'Text selection skips the first line'),
  sample('viewer.act', 'HTML 파일 다운로드 후 줄바꿈 오류'),
  sample('desktop.act', 'Image preview opens blank'),
  sample('desktop.act', 'MR 버튼의 이름이 번역되지 않음'),
  sample('demo-canvas.resize_window', 'Minimum width validation is missing'),
  sample('console.seed', 'Timezone defaults to UTC'),
];

function index(long: boolean) {
  const rows = [...groups.flat(), ...unrelated].map((input, n) => {
    const id = String(n);
    // Disjoint vocabularies make a pooled summary + details score unreliable.
    const noise = Array.from({length:120},(_,k) => String.fromCharCode(97 + n, 97 + Math.floor(k / 26), 97 + k % 26) + 'sample').join(' ');
    return { ...input, id, anchor:id, seq:n, status:'new' as const, created_at:'',updated_at:'',
      details: (input.details ?? '') + (long ? ' ' + noise : ''), human_note:null, completion_comment:null,
      completion_outcome:null, cause:null, resolution:null, prevention:null, impact:null };
  });
  const before = structuredClone(rows);
  const result = issueIndex(rows, []);
  assert.deepEqual(rows,before);
  return result;
}

test('six symptom groups stay separate with short or long unrelated detail on 23 synthetic receipts', () => {
  for (const long of [false,true]) {
    const issues = index(long);
    assert.equal(issues.length,23);
    for (const issue of issues) {
      const group = groups.find(items => items.some(r => r.summary === issue.summary)) ?? [];
      const expected = group.map(r => r.summary).filter(summary => summary !== issue.summary);
      assert.deepEqual(issue.candidates.map(c => c.summary).sort(),expected.sort(),issue.summary);
      assert.ok(issue.candidates.every(c => c.match === 'similar'));
    }
  }
});
