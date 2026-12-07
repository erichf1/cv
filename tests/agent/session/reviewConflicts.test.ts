import { describe, expect, it } from 'vitest';
import { createEmptyCharacterBook } from '../../../src/db/characterTypes';
import type { CharacterSpec, LorebookEntry } from '../../../src/db/characterTypes';
import type { ChatReview } from '../../../src/db/chatRunTypes';
import { applyBookDecisions, applySpecDecisions, defaultDecisions, formatReviewOutcome } from '../../../src/agent/review/diff';
import { conflictingReviewChanges, reviewAgainstLatest } from '../../../src/agent/session/reviewConflicts';

const book = createEmptyCharacterBook('Test');
const spec: CharacterSpec = {
  name: 'Card', description: 'Original', personality: '', scenario: '', first_mes: '',
  mes_example: '', system_prompt: '', post_history_instructions: '', alternate_greetings: ['One', 'Two'],
  physical_description: '',
};
const entry: LorebookEntry = {
  id: 8, name: 'Harbor', keys: ['harbor'], content: 'Old harbor', enabled: true, insertion_order: 0, extensions: {},
};

describe('concurrent review changes', () => {
  it.each([
    ['missing', [entry], []],
    ['duplicate current ID', [entry], [entry, { ...entry, content: 'Another row' }]],
    ['duplicate original ID', [{ ...entry, content: 'Another row' }, entry], [entry]],
    ['replacement of an untagged row', [entry], [{ ...entry, entryIdentity: 'replacement' }]],
  ] as const)('expires deletes when the original entry cannot be matched (%s)', (_reason, original, current) => {
    const review: ChatReview = { kind: 'lorebook', payload: { originalBook: { ...book, entries: [...original] }, proposedBook: book } };
    const latest = { ...book, entries: [...current] };
    const changes = reviewAgainstLatest(review, latest);
    expect(changes).toEqual([expect.objectContaining({ id: 'entry-deleted:8', unresolved: true })]);
    expect(defaultDecisions(changes)).toEqual({ 'entry-deleted:8': { approved: false } });
    expect(applyBookDecisions(latest, book, changes, { 'entry-deleted:8': { approved: true } })).toBeUndefined();
  });

  it('applies deletion to the original untagged entry or its verified remap', () => {
    const review: ChatReview = { kind: 'lorebook', payload: { originalBook: { ...book, entries: [entry] }, proposedBook: book } };
    for (const row of [entry, { ...entry, entryIdentity: 'aligned' }]) {
      const latest = { ...book, entries: [row] };
      const changes = reviewAgainstLatest(review, latest, undefined, row.entryIdentity
        ? [{ id: entry.id, from: undefined, to: row.entryIdentity }] : []);
      expect(applyBookDecisions(latest, book, changes, defaultDecisions(changes))?.entries).toEqual([]);
    }
  });

  it('moves only overlapping spec and greeting changes to review', () => {
    const review: ChatReview = {
      kind: 'character',
      payload: {
        originalBook: book, originalSpec: spec,
        proposedSpec: { ...spec, description: 'Agent', alternate_greetings: ['Agent greeting', 'Two'] },
      },
    };
    const latest = { ...spec, description: 'Editor', scenario: 'Other edit', alternate_greetings: ['One', 'Two', 'Three'] };
    expect(conflictingReviewChanges(review, book, latest)).toEqual(new Set(['field:description', 'greeting:0']));
    expect(reviewAgainstLatest(review, book, latest)[0]).toMatchObject({ before: 'Editor', after: 'Agent' });
  });

  it('rebases an indexed greeting update onto the uniquely retained greeting after a deletion', () => {
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book, originalSpec: spec, proposedSpec: { ...spec, alternate_greetings: ['One', 'Revised'] },
    } };
    const latest = { ...spec, alternate_greetings: ['Two'] };
    const changes = reviewAgainstLatest(review, book, latest);
    expect(changes).toEqual([{ id: 'greeting:1', kind: 'greeting', index: 0, before: 'Two', after: 'Revised', added: false }]);
    const committed = new Set<string>();
    const decisions = defaultDecisions(changes);
    expect(applySpecDecisions(latest, changes, decisions, committed)?.alternate_greetings).toEqual(['Revised']);
    expect(committed).toEqual(new Set(['greeting:1']));
  });

  it('requires replacement approval when a legacy tail update would now edit an earlier greeting', () => {
    const proposed = { ...spec, alternate_greetings: ['One', 'Revised'] };
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book, originalSpec: spec, proposedSpec: proposed,
    } };
    const latest = { ...spec, alternate_greetings: ['Two', 'One'] };
    const changes = reviewAgainstLatest(review, book, latest);
    expect(changes).toEqual([{
      id: 'greetings', kind: 'greetings', before: latest.alternate_greetings, after: proposed.alternate_greetings,
      requiresApproval: true,
    }]);
    expect(defaultDecisions(changes)).toEqual({ greetings: { approved: false } });
  });

  it('rebases independent removals when the latest and proposed lists have the same length', () => {
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book,
      originalSpec: { ...spec, alternate_greetings: ['First', 'Second', 'Third'] },
      proposedSpec: { ...spec, alternate_greetings: ['First', 'Third'] },
    } };
    const latest = { ...spec, alternate_greetings: ['Second', 'Third'] };
    const changes = reviewAgainstLatest(review, book, latest);
    expect(changes).toEqual([{ id: 'greetings', kind: 'greetings', before: ['Second', 'Third'], after: ['Third'] }]);
    expect(applySpecDecisions(latest, changes, defaultDecisions(changes))?.alternate_greetings).toEqual(['Third']);
  });

  it('presents the actual current list and requires approval for ambiguous removals and full replacements', () => {
    for (const [original, proposed, current] of [
      [['First', 'First', 'Third'], ['First', 'Third'], ['First', 'Third', 'Fourth']],
      [['First', 'Second', 'Third'], ['Replacement'], ['Second', 'Third']],
      [['First', 'Second', 'Third'], ['First', 'Third', 'Fourth'], ['First', 'Third']],
    ]) {
      const review: ChatReview = { kind: 'character', payload: {
        originalBook: book, originalSpec: { ...spec, alternate_greetings: original },
        proposedSpec: { ...spec, alternate_greetings: proposed },
      } };
      const latest = { ...spec, alternate_greetings: current };
      const changes = reviewAgainstLatest(review, book, latest);
      expect(changes[0]).toMatchObject({ kind: 'greetings', before: current, after: proposed });
      expect(defaultDecisions(changes).greetings.approved).toBe(false);
      expect(applySpecDecisions(latest, changes, defaultDecisions(changes))).toBeUndefined();
      expect(applySpecDecisions(latest, changes, { greetings: { approved: true } })?.alternate_greetings).toEqual(proposed);
    }
  });

  it('rebases a staged move and append around an independently added greeting', () => {
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book, originalSpec: spec,
      proposedSpec: { ...spec, alternate_greetings: ['Two', 'One', 'Appended'] },
      greetingOrigins: [1, 0, null],
    } };
    const latest = { ...spec, alternate_greetings: ['One', 'Concurrent', 'Two'] };
    const changes = reviewAgainstLatest(review, book, latest);
    expect(applySpecDecisions(latest, changes, defaultDecisions(changes))?.alternate_greetings)
      .toEqual(['Two', 'Concurrent', 'One', 'Appended']);
  });

  it.each([{ greetingOrigins: undefined }, { greetingOrigins: [0, 1, null] }])('skips an already-applied indexed append with origins $greetingOrigins', ({ greetingOrigins }) => {
    const proposed = { ...spec, alternate_greetings: ['One', 'Two', 'Appended'] };
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book, originalSpec: spec, proposedSpec: proposed, greetingOrigins,
    } };
    expect(reviewAgainstLatest(review, book, proposed)).toEqual([]);
  });

  it.each([false, true])('requires approval for a possible duplicate append (structural: %s)', (structural) => {
    const proposed = { ...spec, alternate_greetings: structural ? ['Two', 'Appended'] : ['One', 'Two', 'Appended'] };
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book, originalSpec: spec, proposedSpec: proposed, greetingOrigins: structural ? [1, null] : [0, 1, null],
    } };
    const latest = { ...spec, alternate_greetings: ['One', 'Two', 'Appended', 'Concurrent'] };
    const changes = reviewAgainstLatest(review, book, latest);
    const after = [...latest.alternate_greetings.slice(structural ? 1 : 0), 'Appended'];
    expect(changes).toEqual([{
      id: 'greetings', kind: 'greetings', before: latest.alternate_greetings, after, requiresApproval: true,
    }]);
    expect(applySpecDecisions(latest, changes, defaultDecisions(changes))).toBeUndefined();
    expect(applySpecDecisions(latest, changes, { greetings: { approved: true } })?.alternate_greetings).toEqual(after);
  });

  it('requires approval for a matching greeting beyond a changed prefix even at its original index', () => {
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book, originalSpec: spec,
      proposedSpec: { ...spec, alternate_greetings: ['One', 'Two', 'Two'] },
    } };
    const latest = { ...spec, alternate_greetings: ['Revised', 'Two'] };
    expect(reviewAgainstLatest(review, book, latest)).toEqual([{
      id: 'greetings', kind: 'greetings',
      before: ['Revised', 'Two'], after: ['Revised', 'Two', 'Two'], requiresApproval: true,
    }]);
  });

  it('keeps an intentional repeat approved when the durable greeting list is unchanged', () => {
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book, originalSpec: spec,
      proposedSpec: { ...spec, alternate_greetings: ['One', 'Two', 'One'] },
      greetingOrigins: [0, 1, null],
    } };
    const latest = { ...spec, description: 'Concurrent spec edit' };
    const changes = reviewAgainstLatest(review, book, latest);
    expect(applySpecDecisions(latest, changes, defaultDecisions(changes))?.alternate_greetings)
      .toEqual(['One', 'Two', 'One']);
  });

  it('requires approval when a matching greeting stays at the same index in a changed list', () => {
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book, originalSpec: spec,
      proposedSpec: { ...spec, alternate_greetings: ['One', 'Two', 'One'] },
      greetingOrigins: [0, 1, null],
    } };
    const latest = { ...spec, alternate_greetings: ['One', 'Revised'] };
    expect(reviewAgainstLatest(review, book, latest)).toEqual([{
      id: 'greetings', kind: 'greetings',
      before: ['One', 'Revised'], after: ['One', 'Revised', 'One'], requiresApproval: true,
    }]);
  });

  it('leaves missing or ambiguous greeting updates with known origins unresolved and out of the applied outcome', () => {
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: book, originalSpec: spec, proposedSpec: { ...spec, alternate_greetings: ['One', 'Revised'] },
      greetingOrigins: [0, 1],
    } };
    for (const alternate_greetings of [['One'], ['Two', 'Two']]) {
      const latest = { ...spec, alternate_greetings };
      const changes = reviewAgainstLatest(review, book, latest);
      expect(changes[0]).toMatchObject({ kind: 'greeting', added: false, unresolved: true });
      expect(defaultDecisions(changes)['greeting:1'].approved).toBe(false);
      const decisions = { 'greeting:1': { approved: true } };
      const committed = new Set<string>();
      expect(applySpecDecisions(latest, changes, decisions, committed)).toBeUndefined();
      expect(formatReviewOutcome(changes, decisions, undefined, committed)).toBe('Unapplied: greeting 2.');
    }
  });

  it('flags an overwritten or deleted entry while allowing rebasing a newly allocated ID', () => {
    const review: ChatReview = {
      kind: 'lorebook',
      payload: {
        originalBook: { ...book, entries: [entry] },
        proposedBook: { ...book, entries: [{ ...entry, content: 'Agent' }, { ...entry, id: 9 }] },
      },
    };
    const latest = { ...book, entries: [{ ...entry, id: 9, content: 'Editor addition' }] };
    expect(conflictingReviewChanges(review, latest)).toEqual(new Set(['entry-updated:8']));
  });

  it('ignores unrelated card and book changes', () => {
    const review: ChatReview = {
      kind: 'character',
      payload: { originalBook: book, originalSpec: spec, proposedSpec: { ...spec, description: 'Agent' } },
    };
    expect(conflictingReviewChanges(review, { ...book, entries: [entry] }, { ...spec, personality: 'Editor' }).size).toBe(0);
  });
});
