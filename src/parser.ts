// Pure logic for parsing task lines and mutating them in-place. No Obsidian
// API dependencies — runnable under plain Node so it can be exercised by the
// dependency-free test (test/parser.test.ts).
//
// The Obsidian plugin (`main.ts`) imports the constants and functions here;
// the test file imports them directly and runs a fixture-driven check against
// parseTasksFromText, rewriteQuadrantInLine, and rewriteCheckboxInLine.
//
// This module is the SINGLE SOURCE OF TRUTH for parse/mutate logic.

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';
export type Quadrant = 'q1' | 'q2' | 'q3' | 'q4';
// 'tag'  — only checkbox lines carrying #task count as tasks (default).
// 'open' — every checkbox line counts, with or without #task.
export type DetectionMode = 'tag' | 'open';

export const STATUS_TO_CHAR: Record<TaskStatus, string> = {
  pending: ' ',
  in_progress: '/',
  completed: 'x',
  cancelled: '-',
};
export const CHAR_TO_STATUS: Record<string, TaskStatus> = {
  ' ': 'pending',
  '/': 'in_progress',
  'x': 'completed',
  'X': 'completed',
  '-': 'cancelled',
};
export const STATUS_CYCLE: Record<TaskStatus, TaskStatus> = {
  pending: 'in_progress',
  in_progress: 'completed',
  completed: 'pending',
  cancelled: 'pending',
};

export const QUADRANTS: Quadrant[] = ['q1', 'q2', 'q3', 'q4'];
export const QUAD_TAG_RE = /^tm\/(q[1-4])$/;
// Match a `#tm/qN` tag in a line (with leading whitespace) so we can strip it
// when reassigning. The negative lookahead prevents matching `#tm/q1foo` etc.
export const QUAD_TAG_INLINE_RE = /\s*#tm\/q[1-4](?![\p{L}\p{M}\p{N}_/-])/gu;
// Same idea for the `#tm/archived` tag — lookahead-only (mobile-safe).
export const ARCHIVED_TAG_INLINE_RE = /\s*#tm\/archived(?![\p{L}\p{M}\p{N}_/-])/gu;

const TASK_LINE_RE = /^(\s*)([-*+])\s+\[([ xX/-])\]\s+(.+?)\s*$/;
// Obsidian accepts block IDs with letters/digits/dash/underscore, after any
// run of whitespace. (Reviewer L1: previous regex required exactly one space
// and rejected underscores.)
const BLOCK_ID_RE = /\s+\^([a-zA-Z0-9_-]+)$/;
const BLOCK_ID_TRAILING_RE = /^(.*?)(\s+\^[a-zA-Z0-9_-]+)\s*$/;

export interface Task {
  id: string;
  file: string;
  lineNumber: number;
  text: string;
  status: TaskStatus;
  tags: string[];
  quadrant: Quadrant | null;
  blockId: string | null;
  checkChar: string;
  // Identity fingerprint: the full raw line as parsed. Writers verify
  // lines[task.lineNumber] === task.rawLine before mutating, so a stale
  // line number (from inserts/deletes elsewhere in the file) cannot
  // accidentally rewrite a different task line. (Reviewer H1.)
  rawLine: string;
  sectionLineNumber: number;
  parentLineNumber: number | null;
  indent: number;
  blockEndLine: number;
  rawBlock: string;
}

export interface MutationResult {
  line: string | null | undefined;
  conflict: boolean;
}

// Cards hide all tags in their body; editors hide only internal metadata.
// Use the same Unicode-aware tokens for extraction and display, keeping links,
// code, URLs and escaped hashes intact rather than turning their text into tags.
function splitTaskText(raw: string, hideBusinessTags = false): { text: string; tags: string[]; internalTags: string[] } {
  const tags: string[] = [];
  const internalTags: string[] = [];
  const text = raw.replace(
    /\[\[[^\r\n]*?\]\]|(`+)[^\r\n]*?\1|\[[^\]\r\n]*\]\([^\)\r\n]*\)|(?:https?|obsidian):\/\/[^\s<>]+|\\.|[ \t]*#([\p{L}\p{N}_-][\p{L}\p{M}\p{N}_/-]*)/gu,
    (token: string, _ticks: string | undefined, tag: string | undefined) => {
      // Pure numbers such as #123 are ordinary text in Obsidian.
      if (tag === undefined || !/[\p{L}_-]/u.test(tag)) return token;
      tags.push(tag);
      const internal = tag === 'task' || QUAD_TAG_RE.test(tag);
      if (internal) internalTags.push('#' + tag);
      return internal || hideBusinessTags ? '' : token;
    },
  ).trim();
  return { text, tags, internalTags };
}

export function getTaskDisplayText(raw: string, hideBusinessTags = false): string {
  return splitTaskText(raw, hideBusinessTags).text;
}

function indentation(line: string): number {
  let width = 0;
  for (const char of line.match(/^[ \t]*/)?.[0] ?? '') {
    width += char === '\t' ? 4 - width % 4 : 1;
  }
  return width;
}

function taskBlockEnd(lines: string[], start: number, indent: number): number {
  let end = start + 1;
  for (let i = start + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    if (indentation(lines[i]) <= indent) break;
    end = i + 1;
  }
  return end;
}

// ── parseTasksFromText ─────────────────────────────────────────────────────
// Skips frontmatter and fenced code blocks; tag extraction also skips links
// and inline code. %%comments%% and indented code blocks remain known gaps.
export function parseTasksFromText(
  filePath: string,
  text: string,
  detectionMode: DetectionMode = 'tag',
): Task[] {
  const tasks: Task[] = [];
  const lines = text.split('\n');
  let inFrontmatter = false;
  let inCodeFence = false;
  let fenceMarker = '';
  let sectionLineNumber = -1;
  const listParents: Array<{ lineNumber: number; indent: number }> = [];
  const nestedSections = new Map<number, number>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (i === 0 && trimmed === '---') {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === '---' || trimmed === '...') inFrontmatter = false;
      continue;
    }

    if (!inCodeFence && /^(```|~~~)/.test(trimmed)) {
      inCodeFence = true;
      fenceMarker = trimmed.startsWith('```') ? '```' : '~~~';
      continue;
    }
    if (inCodeFence) {
      if (trimmed.startsWith(fenceMarker)) {
        inCodeFence = false;
        fenceMarker = '';
      }
      continue;
    }

    if (!trimmed) continue;
    const indent = indentation(line);
    while (listParents.length && listParents[listParents.length - 1].indent >= indent) listParents.pop();
    const parentLineNumber = listParents.length ? listParents[listParents.length - 1].lineNumber : null;
    const previous = lines[i - 1] ?? '';
    const setext = /^ {0,3}(?:=+|-+)\s*$/.test(line)
      && previous.trim() !== '' && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(previous);
    if (/^ {0,3}#{1,6}(?:\s|$)/.test(line) || setext) {
      const headingLine = setext ? i - 1 : i;
      if (parentLineNumber === null) {
        sectionLineNumber = headingLine;
        nestedSections.clear();
      } else {
        nestedSections.set(parentLineNumber, headingLine);
      }
      continue;
    }
    if (/^[ \t]*(?:[-*+]|\d+[.)])\s+/.test(line)) listParents.push({ lineNumber: i, indent });

    const match = line.match(TASK_LINE_RE);
    if (!match) continue;
    const checkChar = match[3];
    const body = match[4];

    const blockMatch = body.match(BLOCK_ID_RE);
    const blockId = blockMatch ? blockMatch[1] : null;
    const textBody = blockMatch ? body.slice(0, body.length - blockMatch[0].length) : body;

    const status: TaskStatus = CHAR_TO_STATUS[checkChar] || 'pending';

    const { tags } = splitTaskText(textBody);
    // In open mode any checkbox qualifies; otherwise require a real #task tag.
    if (detectionMode !== 'open' && !tags.some((tag) => tag === 'task' || tag.startsWith('task/'))) continue;

    // Archive opt-out: lines tagged #tm/archived stay in the markdown but
    // drop out of the matrix and backlog. Bring one back by deleting the
    // tag in Obsidian — the next parse re-includes it.
    if (tags.includes('tm/archived')) continue;

    let quadrant: Quadrant | null = null;
    for (const t of tags) {
      const qm = t.match(QUAD_TAG_RE);
      if (qm) { quadrant = qm[1] as Quadrant; break; }
    }

    const id = blockId ? `b:${blockId}` : `l:${filePath}:${i}`;
    const blockEndLine = taskBlockEnd(lines, i, indent);

    tasks.push({
      id,
      file: filePath,
      lineNumber: i,
      text: textBody.trim(),
      status,
      tags,
      quadrant,
      blockId,
      checkChar,
      rawLine: line,
      sectionLineNumber: parentLineNumber === null ? sectionLineNumber : nestedSections.get(parentLineNumber) ?? sectionLineNumber,
      parentLineNumber,
      indent,
      blockEndLine,
      rawBlock: lines.slice(i, blockEndLine).join('\n'),
    });
  }
  return tasks;
}

export function canReorderTasks(source: Task, target: Task): boolean {
  return source.file === target.file && source.quadrant === target.quadrant
    && source.lineNumber !== target.lineNumber && source.indent === target.indent
    && source.sectionLineNumber === target.sectionLineNumber
    && source.parentLineNumber === target.parentLineNumber;
}

export interface TaskOrderResult {
  text: string;
  conflict: boolean;
  invalid: boolean;
}

// Reorder only sibling slots in this area. The text between them, tasks in
// other quadrants, blank separators and final newline stay where they were.
// Each slot carries a complete task block, including nested items and notes.
export function reorderTaskBlock(
  text: string,
  source: Task,
  target: Task,
  position: 'before' | 'after',
  detectionMode: DetectionMode = 'tag',
): TaskOrderResult {
  if (!canReorderTasks(source, target) || !['before', 'after'].includes(position)) {
    return { text, conflict: false, invalid: true };
  }
  const tasks = parseTasksFromText(source.file, text, detectionMode);
  const currentSource = tasks.find(t => t.lineNumber === source.lineNumber);
  const currentTarget = tasks.find(t => t.lineNumber === target.lineNumber);
  if (!currentSource || !currentTarget || currentSource.rawBlock !== source.rawBlock
    || currentTarget.rawBlock !== target.rawBlock || !canReorderTasks(currentSource, currentTarget)) {
    return { text, conflict: true, invalid: false };
  }
  const first = Math.min(source.lineNumber, target.lineNumber);
  const last = Math.max(source.lineNumber, target.lineNumber);
  const slots = tasks.filter(t => t.lineNumber >= first && t.lineNumber <= last
    && t.quadrant === source.quadrant && t.indent === source.indent
    && t.sectionLineNumber === currentSource.sectionLineNumber
    && t.parentLineNumber === currentSource.parentLineNumber);
  const ordered = slots.filter(t => t.lineNumber !== source.lineNumber);
  const anchor = ordered.findIndex(t => t.lineNumber === target.lineNumber);
  ordered.splice(anchor + (position === 'after' ? 1 : 0), 0, currentSource);

  const lines = text.split('\n');
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) { offsets.push(offset); offset += line.length + 1; }
  let cursor = 0;
  let updated = '';
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const lastLine = slot.blockEndLine - 1;
    const end = offsets[lastLine] + lines[lastLine].replace(/\r$/, '').length;
    updated += text.slice(cursor, offsets[slot.lineNumber]) + ordered[i].rawBlock.replace(/\r$/, '');
    cursor = end;
  }
  return { text: updated + text.slice(cursor), conflict: false, invalid: false };
}

// ── rewriteQuadrantInLine ──────────────────────────────────────────────────
// Strip any existing #tm/qN tag, then insert the new one (if any) before the
// trailing block ID. Returns { line, conflict }: conflict=true means the
// caller should bail out (line shape changed or content drifted — never write).
//
// `expectedRawLine` is the line content captured at parse time. Identity
// check: if the actual line bytes don't match, a different task is now at
// this index and we MUST NOT mutate it. (Reviewer H1.)
export function rewriteQuadrantInLine(
  line: string | null | undefined,
  expectedRawLine: string,
  quadrant: Quadrant | null,
): MutationResult {
  if (line === undefined || line === null) return { line, conflict: true };
  if (quadrant !== null && !QUADRANTS.includes(quadrant)) return { line, conflict: true };
  if (line !== expectedRawLine) return { line, conflict: true };

  if (!/^\s*[-*+]\s+\[[ xX/-]\]\s+/.test(line)) return { line, conflict: true };
  if (!splitTaskText(line).tags.some((tag) => tag === 'task' || tag.startsWith('task/'))) return { line, conflict: true };

  let updated = line.replace(QUAD_TAG_INLINE_RE, '');

  if (quadrant !== null) {
    const blockIdMatch = updated.match(BLOCK_ID_TRAILING_RE);
    if (blockIdMatch) {
      updated = blockIdMatch[1].replace(/\s+$/, '') + ' #tm/' + quadrant + blockIdMatch[2];
    } else {
      updated = updated.replace(/\s+$/, '') + ' #tm/' + quadrant;
    }
  }

  return { line: updated, conflict: false };
}

// ── rewriteCheckboxInLine ──────────────────────────────────────────────────
// Replace exactly the checkbox character. Verifies (a) the line content matches
// what we parsed (identity), and (b) the current checkbox char matches what
// we last saw (state). Either mismatch → conflict, do not write. (Reviewer H1.)
export function rewriteCheckboxInLine(
  line: string | null | undefined,
  expectedRawLine: string,
  expectedChar: string,
  newChar: string | undefined,
): MutationResult {
  if (line === undefined || line === null) return { line, conflict: true };
  if (newChar === undefined) return { line, conflict: true };
  if (line !== expectedRawLine) return { line, conflict: true };

  const m = line.match(/^(\s*[-*+]\s+\[)([ xX/-])(\].*)$/);
  if (!m) return { line, conflict: true };
  if (m[2] !== expectedChar) return { line, conflict: true };

  return { line: m[1] + newChar + m[3], conflict: false };
}

// ── mutateArchive ──────────────────────────────────────────────────────────
// Strip any quadrant tag and any existing #tm/archived (so re-archiving is
// idempotent), then insert #tm/archived before the trailing block ID (or at
// end of line). The line stays in the markdown; it's the parser's
// `tm/archived` check that drops it from the matrix. Conflict-checked like
// the other mutators: identity must match and the line must still be a
// checkbox before we touch it. (Reviewer H1.)
export function mutateArchive(
  line: string | null | undefined,
  expectedRawLine: string,
): MutationResult {
  if (line === undefined || line === null) return { line, conflict: true };
  if (line !== expectedRawLine) return { line, conflict: true };
  if (!/^\s*[-*+]\s+\[[ xX/-]\]\s+/.test(line)) return { line, conflict: true };

  const stripped = line
    .replace(QUAD_TAG_INLINE_RE, '')
    .replace(ARCHIVED_TAG_INLINE_RE, '');

  const m = stripped.match(BLOCK_ID_TRAILING_RE);
  const updated = m
    ? m[1].replace(/\s+$/, '') + ' #tm/archived' + m[2]
    : stripped.replace(/\s+$/, '') + ' #tm/archived';

  return { line: updated, conflict: false };
}

// ── mutateTaskText ─────────────────────────────────────────────────────────
// Rewrite a task's human-readable body while preserving the list-marker +
// checkbox prefix and the trailing block ID. Any block ID the user typed into
// the new text is stripped (the source owns `^task-…`); newlines collapse to
// spaces; empty text is rejected (returns line=null, conflict=false — nothing
// to write, but not a conflict). Hidden #task / #tm/qN tags are preserved from
// the source, so editing visible text cannot remove detection or placement.
// Other tags remain editable. Conflict-checked like the other mutators.
export function mutateTaskText(
  line: string | null | undefined,
  expectedRawLine: string,
  newText: string,
): MutationResult {
  if (line === undefined || line === null) return { line, conflict: true };
  if (line !== expectedRawLine) return { line, conflict: true };

  const cleaned = String(newText).replace(/\r\n|\r|\n/g, ' ').trim();
  if (!cleaned) return { line: null, conflict: false };
  const userStripped = getTaskDisplayText(cleaned.replace(/\s+\^[a-zA-Z0-9_-]+\s*$/, ''));
  if (!userStripped) return { line: null, conflict: false };

  let prefix: string;
  let rest: string;
  const checkMatch = line.match(/^(\s*[-*+]\s+\[[ xX/-]\]\s+)([\s\S]*)$/);
  if (checkMatch) {
    prefix = checkMatch[1];
    rest = checkMatch[2];
  } else {
    const listMatch = line.match(/^(\s*[-*+]\s+)([\s\S]*)$/);
    if (listMatch) {
      prefix = listMatch[1];
      rest = listMatch[2];
    } else {
      const lead = line.match(/^(\s*)([\s\S]*)$/);
      prefix = lead ? lead[1] : '';
      rest = lead ? lead[2] : line;
    }
  }
  const tail = rest.match(/(\s+\^[a-zA-Z0-9_-]+)\s*$/);
  const blockSuffix = tail ? tail[1] : '';
  const { internalTags } = splitTaskText(tail ? rest.slice(0, -tail[0].length) : rest);
  const tagSuffix = internalTags.length ? ' ' + internalTags.join(' ') : '';
  return { line: prefix + userStripped + tagSuffix + blockSuffix, conflict: false };
}
