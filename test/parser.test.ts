// Dependency-free self-test for src/parser.ts. Run with:
//   node --experimental-strip-types --test test/
// (npm test). Covers task detection (frontmatter / fence skipping, tags,
// block IDs, quadrant extraction) and the two line-mutation helpers
// (rewriteCheckboxInLine, rewriteQuadrantInLine) including the H1 identity
// check that prevents writing through a stale lineNumber.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getTaskDisplayText,
  parseTasksFromText,
  rewriteCheckboxInLine,
  rewriteQuadrantInLine,
  mutateArchive,
  mutateTaskText,
} from '../src/parser.ts';

test('parseTasksFromText: detects a basic #task line', () => {
  const tasks = parseTasksFromText('a.md', '- [ ] Buy milk #task');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].text, 'Buy milk #task');
  assert.equal(tasks[0].status, 'pending');
  assert.equal(tasks[0].quadrant, null);
  assert.equal(tasks[0].file, 'a.md');
  assert.equal(tasks[0].lineNumber, 0);
  assert.equal(tasks[0].rawLine, '- [ ] Buy milk #task');
  assert.deepEqual(tasks[0].tags, ['task']);
});

test('parseTasksFromText: detects every status character', () => {
  const text = [
    '- [ ] pending #task',
    '- [/] in progress #task',
    '- [x] done #task',
    '- [-] cancelled #task',
  ].join('\n');
  const tasks = parseTasksFromText('a.md', text);
  assert.deepEqual(tasks.map((t) => t.status), ['pending', 'in_progress', 'completed', 'cancelled']);
});

test('parseTasksFromText: extracts quadrant from #tm/qN tag', () => {
  const text = [
    '- [ ] one #task #tm/q1',
    '- [ ] two #task #tm/q2 ^task-abc',
    '- [ ] three #task',
  ].join('\n');
  const tasks = parseTasksFromText('a.md', text);
  assert.equal(tasks[0].quadrant, 'q1');
  assert.equal(tasks[1].quadrant, 'q2');
  assert.equal(tasks[1].blockId, 'task-abc');
  assert.equal(tasks[2].quadrant, null);
});

test('parseTasksFromText: skips frontmatter', () => {
  const text = [
    '---',
    'tags: [#task]',
    '- [ ] not a task #task',
    '---',
    '- [ ] real task #task',
  ].join('\n');
  const tasks = parseTasksFromText('a.md', text);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].text, 'real task #task');
});

test('parseTasksFromText: skips fenced code blocks (```)', () => {
  const text = [
    'prose',
    '```',
    '- [ ] code task #task',
    '```',
    '- [ ] real task #task',
  ].join('\n');
  const tasks = parseTasksFromText('a.md', text);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].text, 'real task #task');
});

test('parseTasksFromText: skips fenced code blocks (~~~)', () => {
  const text = '~~~\n- [ ] code task #task\n~~~\n- [ ] real task #task';
  const tasks = parseTasksFromText('a.md', text);
  assert.equal(tasks.length, 1);
});

test('parseTasksFromText: rejects #tasks (non-whole tag)', () => {
  const tasks = parseTasksFromText('a.md', '- [ ] not detected #tasks');
  assert.equal(tasks.length, 0);
});

test('parseTasksFromText: accepts #task subtag like #task/work', () => {
  const tasks = parseTasksFromText('a.md', '- [ ] work item #task/work');
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].tags, ['task/work']);
});

test('parseTasksFromText: block ID becomes stable id; line-based id otherwise', () => {
  const tasks = parseTasksFromText('a.md', '- [ ] one #task ^task-aaa\n- [ ] two #task');
  assert.equal(tasks[0].id, 'b:task-aaa');
  assert.equal(tasks[1].id, 'l:a.md:1');
});

test('parseTasksFromText: block ID accepts underscores (reviewer L1)', () => {
  const tasks = parseTasksFromText('a.md', '- [ ] one #task ^my_block_id');
  assert.equal(tasks[0].blockId, 'my_block_id');
});

test('parseTasksFromText: first #tm/qN wins when multiple are present', () => {
  const tasks = parseTasksFromText('a.md', '- [ ] confused #task #tm/q3 #tm/q1');
  assert.equal(tasks[0].quadrant, 'q3');
});

test('parseTasksFromText: ignores list items without checkboxes', () => {
  const tasks = parseTasksFromText('a.md', '- bullet with #task but no checkbox');
  assert.equal(tasks.length, 0);
});

test('parseTasksFromText: handles indented checkbox tasks', () => {
  const tasks = parseTasksFromText('a.md', '  - [ ] nested task #task');
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].rawLine, '  - [ ] nested task #task');
});

test('rewriteCheckboxInLine: toggles pending → completed when state matches', () => {
  const r = rewriteCheckboxInLine('- [ ] x #task', '- [ ] x #task', ' ', 'x');
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [x] x #task');
});

test('rewriteCheckboxInLine: conflict if line content drifted (H1)', () => {
  // Same line index in the file now contains a different task — even with
  // matching shape and state, identity check must fail.
  const r = rewriteCheckboxInLine('- [ ] OTHER task #task', '- [ ] x #task', ' ', 'x');
  assert.equal(r.conflict, true);
});

test('rewriteCheckboxInLine: conflict if checkbox char drifted', () => {
  const r = rewriteCheckboxInLine('- [/] x #task', '- [ ] x #task', ' ', 'x');
  assert.equal(r.conflict, true);
});

test('rewriteCheckboxInLine: conflict if line is no longer a checkbox', () => {
  const r = rewriteCheckboxInLine('plain text', 'plain text', ' ', 'x');
  assert.equal(r.conflict, true);
});

test('rewriteCheckboxInLine: conflict on null/undefined line', () => {
  assert.equal(rewriteCheckboxInLine(undefined, '- [ ] x #task', ' ', 'x').conflict, true);
  assert.equal(rewriteCheckboxInLine(null, '- [ ] x #task', ' ', 'x').conflict, true);
});

test('rewriteQuadrantInLine: inserts #tm/q1 on a backlog task', () => {
  const line = '- [ ] do thing #task';
  const r = rewriteQuadrantInLine(line, line, 'q1');
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [ ] do thing #task #tm/q1');
});

test('rewriteQuadrantInLine: inserts before trailing block ID', () => {
  const line = '- [ ] do thing #task ^task-abc';
  const r = rewriteQuadrantInLine(line, line, 'q1');
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [ ] do thing #task #tm/q1 ^task-abc');
});

test('rewriteQuadrantInLine: replaces existing #tm/qN', () => {
  const line = '- [ ] do thing #task #tm/q2 ^task-abc';
  const r = rewriteQuadrantInLine(line, line, 'q1');
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [ ] do thing #task #tm/q1 ^task-abc');
});

test('rewriteQuadrantInLine: clears quadrant tag when null', () => {
  const line = '- [ ] do thing #task #tm/q3 ^task-abc';
  const r = rewriteQuadrantInLine(line, line, null);
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [ ] do thing #task ^task-abc');
});

test('rewriteQuadrantInLine: clears quadrant tag with no block ID', () => {
  const line = '- [ ] do thing #task #tm/q3';
  const r = rewriteQuadrantInLine(line, line, null);
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [ ] do thing #task');
});

test('rewriteQuadrantInLine: conflict if line content drifted (H1)', () => {
  const r = rewriteQuadrantInLine('- [ ] OTHER #task', '- [ ] do thing #task', 'q1');
  assert.equal(r.conflict, true);
});

test('rewriteQuadrantInLine: conflict if line lost its #task tag', () => {
  const line = '- [ ] no longer a task';
  const r = rewriteQuadrantInLine(line, line, 'q1');
  assert.equal(r.conflict, true);
});

test('rewriteQuadrantInLine: conflict on invalid quadrant', () => {
  const line = '- [ ] x #task';
  // @ts-expect-error — exercising an invalid quadrant value at runtime.
  const r = rewriteQuadrantInLine(line, line, 'q5');
  assert.equal(r.conflict, true);
});

test('rewriteQuadrantInLine: does not consume leading indent when stripping #tm/qN', () => {
  // The QUAD_TAG_INLINE_RE consumes leading whitespace. Make sure the indent
  // before the list marker survives. (Sanity check on reviewer L3.)
  const line = '  - [ ] indented #task #tm/q2';
  const r = rewriteQuadrantInLine(line, line, null);
  assert.equal(r.conflict, false);
  assert.equal(r.line, '  - [ ] indented #task');
});

test('round-trip: parses #tm/qN added by external tool (Claude flow)', () => {
  // External write adds #tm/q1 → re-parse picks it up.
  const before = '- [ ] thing #task';
  const after = rewriteQuadrantInLine(before, before, 'q1').line as string;
  const tasks = parseTasksFromText('a.md', after);
  assert.equal(tasks[0].quadrant, 'q1');
});

test('parser: skips lines tagged #tm/archived', () => {
  const text = [
    '- [ ] visible #task',
    '- [x] hidden #task #tm/archived',
    '- [ ] also hidden #task #tm/archived ^task-z',
  ].join('\n');
  const tasks = parseTasksFromText('a.md', text);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].text, 'visible #task');
});

test('mutateArchive: adds #tm/archived and strips the quadrant tag', () => {
  const line = '- [x] done thing #task #tm/q1';
  const r = mutateArchive(line, line);
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [x] done thing #task #tm/archived');
});

test('mutateArchive: inserts #tm/archived before a trailing block ID', () => {
  const line = '- [x] done thing #task #tm/q2 ^task-abc';
  const r = mutateArchive(line, line);
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [x] done thing #task #tm/archived ^task-abc');
});

test('mutateArchive: is idempotent (re-archiving keeps a single tag)', () => {
  const line = '- [x] done #task #tm/archived';
  const r = mutateArchive(line, line);
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [x] done #task #tm/archived');
});

test('mutateArchive: conflict when the line drifted (H1)', () => {
  const r = mutateArchive('- [x] OTHER #task', '- [x] done #task');
  assert.equal(r.conflict, true);
});

test('mutateArchive: conflict on a non-checkbox line', () => {
  const line = 'plain prose #task';
  const r = mutateArchive(line, line);
  assert.equal(r.conflict, true);
});

test('round-trip: an archived line is dropped on the next parse', () => {
  const before = '- [x] done #task #tm/q4 ^task-k';
  const after = mutateArchive(before, before).line as string;
  assert.equal(after, '- [x] done #task #tm/archived ^task-k');
  assert.equal(parseTasksFromText('a.md', after).length, 0);
});

test('detection mode: bare checkbox lines parse only in open mode', () => {
  const text = '- [ ] no tag here\n- [ ] tagged #task';
  const tagged = parseTasksFromText('a.md', text); // default 'tag'
  assert.equal(tagged.length, 1);
  assert.equal(tagged[0].text, 'tagged #task');

  const open = parseTasksFromText('a.md', text, 'open');
  assert.equal(open.length, 2);
  assert.equal(open[0].text, 'no tag here');
});

test('detection mode: open mode still honors quadrant and archived skip', () => {
  const text = [
    '- [ ] placed #tm/q2',
    '- [ ] gone #tm/archived',
  ].join('\n');
  const open = parseTasksFromText('a.md', text, 'open');
  assert.equal(open.length, 1);
  assert.equal(open[0].quadrant, 'q2');
});

test('mutateTaskText: rewrites the body, keeps checkbox prefix + block id', () => {
  const line = '- [/] old text #task #tm/q1 ^task-abc';
  const r = mutateTaskText(line, line, 'new text #task #tm/q1');
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [/] new text #task #tm/q1 ^task-abc');
});

test('mutateTaskText: strips a block id the user typed into the new text', () => {
  const line = '- [ ] thing #task ^task-keep';
  const r = mutateTaskText(line, line, 'renamed #task ^task-typed');
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [ ] renamed #task ^task-keep');
});

test('mutateTaskText: collapses newlines to spaces', () => {
  const line = '- [ ] one #task';
  const r = mutateTaskText(line, line, 'multi\nline\r\ntext #task');
  assert.equal(r.conflict, false);
  assert.equal(r.line, '- [ ] multi line text #task');
});

test('mutateTaskText: empty / whitespace text is rejected (no write, no conflict)', () => {
  const line = '- [ ] thing #task';
  const r = mutateTaskText(line, line, '   ');
  assert.equal(r.conflict, false);
  assert.equal(r.line, null);
});

test('mutateTaskText: conflict when expectedRawLine drifted (H1)', () => {
  const r = mutateTaskText('- [ ] OTHER #task', '- [ ] thing #task', 'new');
  assert.equal(r.conflict, true);
});

test('mutateTaskText: preserves leading indentation', () => {
  const line = '  - [x] nested #task';
  const r = mutateTaskText(line, line, 'edited #task');
  assert.equal(r.conflict, false);
  assert.equal(r.line, '  - [x] edited #task');
});

test('task display: hides only exact internal tags without joining words', () => {
  const cases = [
    ['整理简历 #task #tm/q1', '整理简历'],
    ['#task Plan #tm/q2 the next step #work', 'Plan the next step #work'],
    ['Done #tm/q3 #task', 'Done'],
    ['Delete #task #tm/q4', 'Delete'],
    ['Keep #tasks #task/work #tm/q1-extra #tm/q2/sub #tm/q10 #tm/q5 #工作',
      'Keep #tasks #task/work #tm/q1-extra #tm/q2/sub #tm/q10 #tm/q5 #工作'],
    ['Keep  spacing #task #tm/q1', 'Keep  spacing'],
    ['#task #tm/q1', ''],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(getTaskDisplayText(raw), expected);
  }
});

test('task display: keeps internal-tag text inside links and inline code', () => {
  const raw = 'Read [[Guide#task|#tm/q1]] and `#task` or ``#tm/q2`` #task #tm/q3';
  assert.equal(getTaskDisplayText(raw),
    'Read [[Guide#task|#tm/q1]] and `#task` or ``#tm/q2``');
});

test('mutateTaskText: editing visible text keeps task identity, status and placement', () => {
  const line = '  - [/] old text #task #tm/q2 ^task-keep';
  const r = mutateTaskText(line, line, '新任务 #work');
  assert.equal(r.conflict, false);
  assert.equal(r.line, '  - [/] 新任务 #work #task #tm/q2 ^task-keep');
  const [task] = parseTasksFromText('a.md', r.line as string);
  assert.equal(task.id, 'b:task-keep');
  assert.equal(task.status, 'in_progress');
  assert.equal(task.quadrant, 'q2');
});

test('mutateTaskText: editing a backlog task does not add a quadrant', () => {
  const line = '- [ ] old #task ^task-backlog';
  const r = mutateTaskText(line, line, 'new #personal');
  assert.equal(r.line, '- [ ] new #personal #task ^task-backlog');
  assert.equal(parseTasksFromText('a.md', r.line as string)[0].quadrant, null);
});

test('mutateTaskText: open-mode tasks keep their placement without gaining #task', () => {
  const line = '- [x] old #tm/q3';
  const r = mutateTaskText(line, line, 'new');
  assert.equal(r.line, '- [x] new #tm/q3');
  const [task] = parseTasksFromText('a.md', r.line as string, 'open');
  assert.equal(task.quadrant, 'q3');
  assert.deepEqual(task.tags, ['tm/q3']);
});

test('mutateTaskText: typing hidden tags cannot override the source placement', () => {
  const line = '- [ ] old #task #tm/q1';
  const r = mutateTaskText(line, line, 'new #task #tm/q4');
  assert.equal(r.line, '- [ ] new #task #tm/q1');
});

test('mutateTaskText: preserves task subtags as ordinary editable text', () => {
  const line = '- [ ] old #task/work #tm/q4';
  const r = mutateTaskText(line, line, 'new #task/work');
  assert.equal(r.line, '- [ ] new #task/work #tm/q4');
  assert.equal(parseTasksFromText('a.md', r.line as string)[0].quadrant, 'q4');
});

test('mutateTaskText: rejects edits containing only hidden tags', () => {
  const line = '- [ ] old #task #tm/q1';
  const r = mutateTaskText(line, line, '#task #tm/q4');
  assert.equal(r.conflict, false);
  assert.equal(r.line, null);
});

test('card text: removes English and Chinese tags while keeping words separated', () => {
  const raw = '#task 整理 #工作 简历 #project/job #项目/求职 #tm/q1';
  assert.equal(getTaskDisplayText(raw, true), '整理 简历');
});

test('parser: extracts whole Unicode tags for card badges', () => {
  const [task] = parseTasksFromText('a.md', '- [ ] 整理 #task #work #工作 #项目/求职 #work项目 #2026计划 #tm/q2');
  assert.deepEqual(task.tags, ['task', 'work', '工作', '项目/求职', 'work项目', '2026计划', 'tm/q2']);
  assert.equal(task.quadrant, 'q2');
});

test('card text: keeps code, links, URLs, escaped hashes and numeric text intact', () => {
  const raw = 'Read [[Guide#工作|说明]] [guide](https://example.com/#work) https://example.com/#工作 `#work #工作` \\#工作 #123 #work #工作 #task';
  assert.equal(getTaskDisplayText(raw, true),
    'Read [[Guide#工作|说明]] [guide](https://example.com/#work) https://example.com/#工作 `#work #工作` \\#工作 #123');
  const [task] = parseTasksFromText('a.md', '- [ ] ' + raw);
  assert.deepEqual(task.tags, ['work', '工作', 'task']);
});

test('inline edit: keeps business tags editable and preserves internal metadata', () => {
  const original = '- [/] 整理 #work #工作 #task #tm/q2 ^task-tags';
  const [task] = parseTasksFromText('a.md', original);
  assert.equal(getTaskDisplayText(task.text), '整理 #work #工作');
  const result = mutateTaskText(original, original, '整理简历 #career #求职/简历');
  assert.equal(result.line, '- [/] 整理简历 #career #求职/简历 #task #tm/q2 ^task-tags');
  const [updated] = parseTasksFromText('a.md', result.line as string);
  assert.deepEqual(updated.tags, ['career', '求职/简历', 'task', 'tm/q2']);
  assert.equal(getTaskDisplayText(updated.text, true), '整理简历');
  assert.equal(updated.quadrant, 'q2');
  assert.equal(updated.id, 'b:task-tags');
});

test('Unicode tag boundaries: internal-looking business tags stay intact', () => {
  const raw = '整理 #task项目 #tm/q1项目 #task';
  assert.equal(getTaskDisplayText(raw), '整理 #task项目 #tm/q1项目');
  const [task] = parseTasksFromText('a.md', '- [ ] ' + raw);
  assert.equal(task.quadrant, null);
  assert.equal(parseTasksFromText('a.md', '- [ ] 整理 #task项目').length, 0);
  assert.equal(parseTasksFromText('a.md', '- [ ] 整理 #task/工作').length, 1);
  const line = '- [ ] ' + raw + ' #tm/q2';
  assert.equal(rewriteQuadrantInLine(line, line, 'q3').line,
    '- [ ] 整理 #task项目 #tm/q1项目 #task #tm/q3');
  assert.equal(mutateArchive(line, line).line,
    '- [ ] 整理 #task项目 #tm/q1项目 #task #tm/archived');
});
