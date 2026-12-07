import { describe, it, expect } from 'vitest';
import { EditorState, type Transaction } from '@codemirror/state';
import { history, undo } from '@codemirror/commands';
import { changesOverlapRange, editorText, externalSyncSpec, verifiedSnapshotChanges } from '../../src/editor/externalSync';

function run(state: EditorState, command: typeof undo): EditorState {
  let next = state;
  command({ state, dispatch: (tr: Transaction) => { next = tr.state; } });
  return next;
}

describe('externalSyncSpec', () => {
  it('returns null when nothing changed', () => {
    expect(externalSyncSpec(EditorState.create({ doc: 'same' }), 'same')).toBeNull();
  });

  it('replaces only the differing span', () => {
    const state = EditorState.create({ doc: 'She is calm and quiet.' });
    const spec = externalSyncSpec(state, 'She is loud and quiet.')!;
    expect(spec.changes).toEqual({ from: 7, to: 11, insert: 'loud' });
    expect(state.update(spec).state.doc.toString()).toBe('She is loud and quiet.');
  });

  it('handles pure inserts and deletes', () => {
    const state = EditorState.create({ doc: 'abc' });
    expect(state.update(externalSyncSpec(state, 'abXc')!).state.doc.toString()).toBe('abXc');
    expect(state.update(externalSyncSpec(state, 'ac')!).state.doc.toString()).toBe('ac');
    expect(state.update(externalSyncSpec(state, '')!).state.doc.toString()).toBe('');
  });

  it('keeps outside changes out of undo while the user keeps their own steps', () => {
    let state = EditorState.create({ doc: 'Hello', extensions: [history()] });
    state = state.update({ changes: { from: 5, insert: ' there' }, userEvent: 'input.type' }).state;
    state = state.update(externalSyncSpec(state, 'Agent: Hello there')!).state;

    state = run(state, undo);
    expect(state.doc.toString()).toBe('Agent: Hello');
    expect(run(state, undo).doc.toString()).toBe('Agent: Hello');
  });

  it('cannot undo an outside change on its own', () => {
    let state = EditorState.create({ doc: 'Old text', extensions: [history()] });
    state = state.update(externalSyncSpec(state, 'New text')!).state;
    expect(run(state, undo).doc.toString()).toBe('New text');
  });
});

describe('verifiedSnapshotChanges', () => {
  it.each([0, 100])('preserves the selection when an edge shares a character at interior offset %s', offset => {
    const selected = 'original-only text';
    const interior = 'l'.repeat(offset) + 'B' + 'l'.repeat(2_099 - offset) + selected + 'r'.repeat(2_100);
    const before = 'A'.repeat(160) + interior + 'B'.repeat(160);
    const after = 'B' + interior + 'A'.repeat(159);
    const changes = verifiedSnapshotChanges(before, after)!;
    const from = before.indexOf(selected);
    expect(changes.apply(editorText(before)).toString()).toBe(after);
    expect(changesOverlapRange(changes, from, from + selected.length)).toBe(false);
    expect(changes.mapPos(from, 1)).toBe(after.indexOf(selected));
    if (offset === 0) expect(changesOverlapRange(changes, 160, 161)).toBe(true);
  });

  it.each([
    ['a character at offset 100', 'l'.repeat(100) + 'A' + 'l'.repeat(1_999)],
    ['a run of 50 characters', 'B'.repeat(50) + 'l'.repeat(2_050)],
  ])('maps the unique interior selection when swapped edges share %s', (_name, left) => {
    const selected = 'original-only text';
    const interior = left + selected + 'r'.repeat(2_100);
    const before = 'A'.repeat(160) + interior + 'B'.repeat(160);
    const after = 'B'.repeat(161) + interior + 'A'.repeat(159);
    const changes = verifiedSnapshotChanges(before, after);
    expect(changes).not.toBeNull();
    expect(changes!.apply(editorText(before)).toString()).toBe(after);
    expect(changesOverlapRange(changes!, 2_260, 2_278)).toBe(false);
    expect([changes!.mapPos(2_260, 1), changes!.mapPos(2_278, -1)]).toEqual([2_261, 2_279]);
    if (left.startsWith('B')) expect(changesOverlapRange(changes!, 160, 210)).toBe(true);
  });

  it.each([
    [160, 1_000, 1_000],
    [160, 1_000, 0],
    [160, 0, 1_000],
    [330, 50, 50],
    [330, 0, 0],
  ])('certifies both directions with %i swapped characters and shared runs of %i and %i', (edge, leftRun, rightRun) => {
    const selected = 'original-only text';
    const side = 2_260 - edge;
    const interior = 'B'.repeat(leftRun) + 'l'.repeat(side - leftRun) + selected
      + 'r'.repeat(side - rightRun) + 'A'.repeat(rightRun);
    const before = 'A'.repeat(edge) + interior + 'B'.repeat(edge);
    const after = 'B'.repeat(edge + 1) + interior + 'A'.repeat(edge - 1);
    expect(before).toHaveLength(4_538);
    for (const [source, target, from, mapped] of [[before, after, 2_260, 2_261], [after, before, 2_261, 2_260]] as const) {
      const changes = verifiedSnapshotChanges(source, target);
      expect(changes).not.toBeNull();
      expect(changes!.apply(editorText(source)).toString()).toBe(target);
      expect(changesOverlapRange(changes!, from, from + selected.length)).toBe(false);
      expect([changes!.mapPos(from, 1), changes!.mapPos(from + selected.length, -1)]).toEqual([mapped, mapped + selected.length]);
      if (leftRun) expect(changesOverlapRange(changes!, from - side, from - side + leftRun)).toBe(true);
      if (rightRun) expect(changesOverlapRange(changes!, from + selected.length + side - rightRun, from + selected.length + side)).toBe(true);
    }
  });

  const selected = 'original-only text';
  const before = 'A'.repeat(160) + 'l'.repeat(2_100) + selected + 'r'.repeat(2_100) + 'B'.repeat(160);
  const changedPrefix = 'B'.repeat(161) + 'l'.repeat(2_000) + 'r' + 'l'.repeat(99) + selected;
  const after = changedPrefix + 'r'.repeat(2_100) + 'A'.repeat(159);
  const afterTwo = changedPrefix + 'r'.repeat(81) + 'l' + 'r'.repeat(2_018) + 'A'.repeat(159);

  it.each([
    ['forward', 1, before, after, 2_260, 2_261],
    ['backward', 1, after, before, 2_261, 2_260],
    ['forward', 2, before, afterTwo, 2_260, 2_261],
    ['backward', 2, afterTwo, before, 2_261, 2_260],
  ] as const)('certifies the selection %s across swapped edges and %s disjoint substitutions', (_direction, _count, source, target, from, mapped) => {
    const changes = verifiedSnapshotChanges(source, target);
    expect(changes).not.toBeNull();
    expect(changes!.apply(editorText(source)).toString()).toBe(target);
    expect(changesOverlapRange(changes!, from, from + selected.length)).toBe(false);
    expect(changesOverlapRange(changes!, from - 100, from - 99)).toBe(true);
    expect([changes!.mapPos(from, 1), changes!.mapPos(from + selected.length, -1)]).toEqual([mapped, mapped + selected.length]);
  });
});
