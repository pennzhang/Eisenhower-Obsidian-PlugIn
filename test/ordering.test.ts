import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as parser from '../src/parser.ts';

function reorder(text: string, from: string, to: string, position: 'before' | 'after') {
  const tasks = parser.parseTasksFromText('tasks.md', text);
  const source = tasks.find(t => t.text.startsWith(from))!;
  const target = tasks.find(t => t.text.startsWith(to))!;
  const result = parser.reorderTaskBlock(text, source, target, position);
  assert.ok(result, 'task block reordering is available');
  return result;
}

test('ordering: moves a task before and after sibling tasks without metadata', () => {
  const text = '- [ ] A #task #tm/q1\n- [ ] B #task #tm/q1\n- [ ] C #task #tm/q1\n';
  const up = reorder(text, 'C ', 'A ', 'before');
  assert.equal(up.conflict, false);
  assert.equal(up.invalid, false);
  assert.equal(up.text, '- [ ] C #task #tm/q1\n- [ ] A #task #tm/q1\n- [ ] B #task #tm/q1\n');
  assert.equal(reorder(up.text, 'C ', 'B ', 'after').text, text);
});

test('ordering: backlog order survives a new parse', () => {
  const text = '# Backlog\n- [ ] A #task\n- [ ] B #task\n';
  const result = reorder(text, 'B ', 'A ', 'before');
  const tasks = parser.parseTasksFromText('tasks.md', result.text);
  assert.deepEqual(tasks.map(t => t.text), ['B #task', 'A #task']);
  assert.deepEqual(tasks.map(t => t.quadrant), [null, null]);
});

test('ordering: carries children, indented notes and block IDs with their task', () => {
  const text = '# Tasks\n- [/] A #task #tm/q1 ^task-a\n  detail\n\n  - [ ] child #task #tm/q2\n- [ ] B #task #tm/q1 ^task-b\n';
  const result = reorder(text, 'A ', 'B ', 'after');
  assert.equal(result.text, '# Tasks\n- [ ] B #task #tm/q1 ^task-b\n- [/] A #task #tm/q1 ^task-a\n  detail\n\n  - [ ] child #task #tm/q2\n');
  const tasks = parser.parseTasksFromText('tasks.md', result.text);
  assert.equal(tasks.find(t => t.blockId === 'task-a')?.status, 'in_progress');
  assert.equal(tasks.find(t => t.text.startsWith('child '))?.parentLineNumber, 2);
});

test('ordering: keeps other quadrant tasks and intervening prose in place', () => {
  const text = '- [ ] A #task #tm/q1\n\nUnrelated paragraph\n\n- [ ] X #task #tm/q2\n- [ ] B #task #tm/q1\n- [ ] C #task #tm/q1\n';
  const result = reorder(text, 'A ', 'C ', 'after');
  assert.equal(result.text, '- [ ] B #task #tm/q1\n\nUnrelated paragraph\n\n- [ ] X #task #tm/q2\n- [ ] C #task #tm/q1\n- [ ] A #task #tm/q1\n');
});

test('ordering: filtered-out siblings keep their relative order', () => {
  const text = '- [ ] A #task\n- [x] hidden-1 #task\n- [x] hidden-2 #task\n- [ ] B #task\n';
  const result = reorder(text, 'B ', 'A ', 'before');
  assert.equal(result.text, '- [ ] B #task\n- [ ] A #task\n- [x] hidden-1 #task\n- [x] hidden-2 #task\n');
});

test('ordering: tag mode keeps ignored checkbox items in their original slots', () => {
  const text = '- [ ] A #task\n- [ ] Ignored checkbox\n- [ ] B #task\n';
  assert.equal(reorder(text, 'B ', 'A ', 'before').text,
    '- [ ] B #task\n- [ ] Ignored checkbox\n- [ ] A #task\n');
});

test('ordering: open mode can reorder untagged checkbox tasks', () => {
  const text = '- [ ] A\n- [ ] B\n';
  const [source, target] = parser.parseTasksFromText('tasks.md', text, 'open');
  const result = parser.reorderTaskBlock(text, source, target, 'after', 'open');
  assert.equal(result.text, '- [ ] B\n- [ ] A\n');
});

test('ordering: preserves blank separators, CRLF and final newline presence', () => {
  for (const eol of ['\n', '\r\n']) {
    for (const trailing of ['', eol]) {
      const text = ['- [ ] A #task', '', '- [ ] B #task'].join(eol) + trailing;
      assert.equal(reorder(text, 'B ', 'A ', 'before').text,
        ['- [ ] B #task', '', '- [ ] A #task'].join(eol) + trailing);
    }
  }
});

test('ordering: does not cross ATX or Setext heading boundaries', () => {
  for (const text of [
    '# One\n- [ ] A #task\n# Two\n- [ ] B #task\n',
    'One\n===\n- [ ] A #task\nTwo\n---\n- [ ] B #task\n',
  ]) {
    const result = reorder(text, 'A ', 'B ', 'after');
    assert.equal(result.invalid, true);
    assert.equal(result.text, text);
  }
});

test('ordering: does not move children between list parents or levels', () => {
  for (const text of [
    '- Parent one\n  - [ ] A #task\n- Parent two\n  - [ ] B #task\n',
    '- [ ] A #task\n  - [ ] B #task\n',
    '1. Parent one\n   - [ ] A #task\n2. Parent two\n   - [ ] B #task\n',
  ]) {
    const result = reorder(text, 'A ', 'B ', 'after');
    assert.equal(result.invalid, true);
    assert.equal(result.text, text);
  }
});

test('ordering: permits nested siblings under the same list parent', () => {
  const text = '- Parent\n  - [ ] A #task\n  - [ ] B #task\n';
  assert.equal(reorder(text, 'B ', 'A ', 'before').text,
    '- Parent\n  - [ ] B #task\n  - [ ] A #task\n');
});

test('ordering: nested heading boundaries protect children without separating root siblings', () => {
  const text = '- [ ] Parent #task\n  ## One\n  - [ ] A #task\n  ## Two\n  - [ ] B #task\n- [ ] Other #task\n';
  assert.equal(reorder(text, 'A ', 'B ', 'after').invalid, true);
  assert.equal(reorder(text, 'Other ', 'Parent ', 'before').text,
    '- [ ] Other #task\n- [ ] Parent #task\n  ## One\n  - [ ] A #task\n  ## Two\n  - [ ] B #task\n');
});

test('ordering: ignores apparent headings inside fenced notes', () => {
  const text = '- [ ] A #task\n  ```md\n  # example\n  ```\n- [ ] B #task\n';
  assert.equal(reorder(text, 'B ', 'A ', 'before').text,
    '- [ ] B #task\n- [ ] A #task\n  ```md\n  # example\n  ```\n');
});

test('ordering: refuses cross-file or cross-quadrant reordering', () => {
  const text = '- [ ] A #task #tm/q1\n- [ ] B #task #tm/q2\n';
  const [source, target] = parser.parseTasksFromText('tasks.md', text);
  assert.equal(parser.canReorderTasks(source, target), false);
  assert.equal(parser.canReorderTasks(source, { ...source, file: 'other.md', lineNumber: 4 }), false);
});

test('ordering: changed lines, shifted line numbers or edited child notes cause a conflict', () => {
  const text = '- [ ] A #task\n  note\n- [ ] B #task\n';
  const [source, target] = parser.parseTasksFromText('tasks.md', text);
  for (const changed of [text.replace('A #task', 'OTHER #task'), text.replace('B #task', 'OTHER #task'), '# Heading\n' + text, text.replace('note', 'edited note')]) {
    const result = parser.reorderTaskBlock(changed, source, target, 'after');
    assert.ok(result);
    assert.equal(result.conflict, true);
    assert.equal(result.text, changed);
  }
});

test('ordering: adjacent no-op drops leave the file byte-for-byte unchanged', () => {
  const text = '- [ ] A #task\n\n- [ ] B #task\n';
  assert.equal(reorder(text, 'A ', 'B ', 'before').text, text);
  assert.equal(reorder(text, 'B ', 'A ', 'after').text, text);
});
