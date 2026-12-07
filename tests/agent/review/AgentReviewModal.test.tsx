// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentReviewModal } from '../../../src/agent/review/AgentReviewModal';
import type { AgentReviewChange } from '../../../src/agent/review/types';
import { applyBookDecisions } from '../../../src/agent/review/diff';
import { reviewAgainstLatest } from '../../../src/agent/session/reviewConflicts';
import { emptyCharacterSpec } from '../../../src/agent/hosts/character/fields';
import { createEmptyCharacterBook, type CharacterBook, type LorebookEntry } from '../../../src/db/characterTypes';
import type { ChatReview } from '../../../src/db/chatRunTypes';

beforeAll(() => {
  window.matchMedia = vi.fn(() => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});

afterEach(cleanup);

const changes: AgentReviewChange[] = [
  { id: 'field:description', kind: 'field', fieldId: 'description', label: 'Description', before: 'One two three.', after: 'One two four.' },
  { id: 'field:scenario', kind: 'field', fieldId: 'scenario', label: 'Scenario', before: 'Calm.', after: 'Calm and kind.' },
];

function renderModal(reviewChanges = changes, cardOnly = false, currentBook?: CharacterBook, proposedBook?: CharacterBook) {
  const onApply = vi.fn();
  render(
    <AgentReviewModal
      changes={reviewChanges}
      currentBook={currentBook}
      proposedBook={proposedBook}
      isApplying={false}
      cardOnly={cardOnly}
      onApply={onApply}
      onDiscard={vi.fn()}
      onMinimize={vi.fn()}
    />,
  );
  return onApply;
}

function row(label: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(`(Expand|Collapse) ${label}$`) }).closest('article') as HTMLElement;
}

describe('AgentReviewModal', () => {
  const bookOperations = ['add', 'update', 'delete', 'settings', 'activation', 'body'] as const;
  const ownerTypes = ['character', 'lorebook'] as const;
  it.each(ownerTypes.flatMap(kind => bookOperations.flatMap(operation =>
    [false, true].map(competing => ({ kind, operation, competing })))))(
    'applies the $kind $operation proposal against the saved book (competing: $competing)',
    ({ kind, operation, competing }) => {
      const originalRow: LorebookEntry = {
        id: 1, entryIdentity: 'original', keys: ['harbor'], name: 'Harbor', content: 'Original body', enabled: true,
        constant: operation === 'activation', extensions: {},
      };
      const added: LorebookEntry = { ...originalRow, id: 2, entryIdentity: 'proposal', keys: ['pier'], name: 'Pier' };
      const originalBook = { ...createEmptyCharacterBook('Coast'), entries: [originalRow], scan_depth: 2, token_budget: 100 };
      const proposedBook = {
        ...originalBook,
        scan_depth: operation === 'settings' ? 5 : 2,
        entries: operation === 'add' ? [originalRow, added] : operation === 'delete' ? []
          : [{ ...originalRow, ...(operation === 'update' && { content: 'Agent body' }),
            ...(operation === 'activation' && { constant: false }), ...(operation === 'body' && { enabled: false }) }],
      };
      const payload = { originalBook, proposedBook };
      const review: ChatReview = kind === 'character'
        ? { kind, payload: { ...payload, originalSpec: emptyCharacterSpec() } }
        : { kind, payload };
      const latest = !competing ? originalBook : {
        ...originalBook, token_budget: 240,
        entries: operation === 'add' ? [originalRow, { ...added, id: 4, entryIdentity: 'remote' }]
          : [{ ...originalRow,
            ...(operation === 'update' && { secondary_keys: ['remote'] }),
            ...(operation === 'delete' && { entryIdentity: 'replacement' }),
            ...(operation === 'activation' && { keys: [] }),
            ...(operation === 'body' && { content: '' }),
          }],
      };
      let saved = latest;
      const view = (current: typeof originalBook) => {
        const operations = reviewAgainstLatest(review, current);
        return <AgentReviewModal changes={operations} currentBook={current} proposedBook={proposedBook} isApplying={false}
          onDiscard={() => {}} onMinimize={() => {}}
          onApply={decisions => {
            saved = (applyBookDecisions(current, proposedBook, operations, decisions) ?? current) as typeof originalBook;
          }}
        />;
      };
      const { rerender } = render(view(originalBook));
      rerender(view(latest));
      const blocked = competing && ['add', 'delete', 'activation', 'body'].includes(operation);
      fireEvent.click(screen.getByRole('button', { name: blocked ? 'Done' : 'Apply 1' }));
      if (blocked) expect(saved).toEqual(latest);
      else if (operation === 'add') expect(saved.entries).toEqual([originalRow, added]);
      else if (operation === 'delete') expect(saved.entries).toEqual([]);
      else if (operation === 'settings') expect(saved).toMatchObject({ scan_depth: 5, token_budget: latest.token_budget });
      else if (operation === 'activation') expect(saved.entries[0].constant).toBe(false);
      else if (operation === 'body') expect(saved.entries[0].enabled).toBe(false);
      else expect(saved.entries[0]).toEqual({ ...latest.entries[0], content: 'Agent body' });
    },
  );

  it('offers an explicit card-only Apply when the original attachment cannot be verified', () => {
    const onApply = renderModal([{ id: 'book', kind: 'book-settings', summary: ['Scan depth changed'], fields: [] }], true);
    expect(screen.getByRole('status').textContent).toBe('The original lorebook attachment could not be verified.');
    fireEvent.click(screen.getByRole('button', { name: 'Apply to this card only' }));
    expect(onApply).toHaveBeenCalledWith({ book: { approved: true } });
  });

  it('lets an already-applied review finish without approving any edits', () => {
    const onApply = renderModal([]);

    expect(screen.getByText('No changes left to review.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onApply).toHaveBeenCalledWith({});
  });

  it('explains which entry expired and excludes it from Approve all', () => {
    const onApply = renderModal([
      { id: 'entry-deleted:0', kind: 'entry-deleted', entryId: 0, title: 'Harbor', content: 'Old contents', unresolved: true },
      changes[0],
    ]);

    expect(screen.getByText('Could not match the original lorebook entry.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Approve Harbor' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Approve all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1' }));
    expect(onApply).toHaveBeenCalledWith({ 'entry-deleted:0': { approved: false }, 'field:description': { approved: true } });
  });

  it('lets a review with only expired entries finish', () => {
    const onApply = renderModal([
      { id: 'entry-deleted:0', kind: 'entry-deleted', entryId: 0, title: 'Harbor', content: 'Old contents', unresolved: true },
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onApply).toHaveBeenCalledWith({ 'entry-deleted:0': { approved: false } });
  });

  it.each([false, true])('keeps an independent edit and lets the reviewer repair a missing primary key (%s)', repair => {
    const onApply = renderModal([
      {
        id: 'entry-updated:0', kind: 'entry-updated', entryId: 0, title: 'Harbor', fields: [],
        beforeContent: 'Original', afterContent: 'Original', beforeKeys: [], afterKeys: [], settings: [],
        requiresPrimaryKey: true,
      },
      changes[0],
    ]);
    expect(screen.getByText('Add a primary key before applying this change.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve all' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Approve Harbor' }).disabled).toBe(true);
    if (repair) {
      fireEvent.click(screen.getByRole('button', { name: 'Edit proposed Harbor' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Edited keys for Harbor' }), { target: { value: 'harbor' } });
      expect(screen.queryByText('Add a primary key before applying this change.')).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: repair ? 'Apply 2' : 'Apply 1' }));
    expect(onApply).toHaveBeenCalledWith({
      'entry-updated:0': repair ? { approved: true, editedKeys: ['harbor'] } : { approved: false },
      'field:description': { approved: true },
    });
  });

  it('shows word counts on collapsed rows and the diff only on open ones', () => {
    renderModal();

    expect(within(row('Description')).getByText('Original')).toBeTruthy();
    expect(within(row('Scenario')).getByText('+2')).toBeTruthy();
    expect(within(row('Scenario')).queryByText('Original')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Expand Scenario' }));
    expect(within(row('Scenario')).getByText('Original')).toBeTruthy();
  });

  it('hides the diff while editing or denied, and keeps the counts', () => {
    renderModal();

    fireEvent.click(screen.getByRole('button', { name: 'Edit proposed Description' }));
    expect(within(row('Description')).queryByText('Original')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Edited Description' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Stop editing Description' }));
    fireEvent.click(screen.getByRole('button', { name: 'Deny Description' }));
    expect(within(row('Description')).queryByText('Original')).toBeNull();
    expect(within(row('Description')).getByText('+1')).toBeTruthy();
  });
});

it.each([false, true])('applies a valid two-row rename when an earlier row takes the name the second row frees (dependent: %s)', dependent => {
  const first: LorebookEntry = {
    id: 1, entryIdentity: 'one', keys: ['one'], name: 'Harbor', content: 'Harbor body', enabled: true, extensions: {},
  };
  const second: LorebookEntry = {
    ...first, id: 2, entryIdentity: 'two', keys: ['two'], name: 'Pier', content: 'Pier body',
  };
  const originalBook = { ...createEmptyCharacterBook('Coast'), entries: [first, second] };
  const proposedBook = { ...originalBook, entries: [
    { ...first, name: dependent ? 'Pier' : 'Town' }, { ...second, name: 'Boardwalk' },
  ] };
  const operations = reviewAgainstLatest({ kind: 'lorebook', payload: { originalBook, proposedBook } }, originalBook);
  const onApply = renderModal(operations, false, originalBook, proposedBook);
  fireEvent.click(screen.getByRole('button', { name: /^Apply \d+$/ }));
  const decisions = onApply.mock.lastCall?.[0];
  const saved = applyBookDecisions(originalBook, proposedBook, operations, decisions);
  expect.soft(saved?.entries.map(entry => entry.name)).toEqual([dependent ? 'Pier' : 'Town', 'Boardwalk']);
  const auto = applyBookDecisions(originalBook, proposedBook, operations, {
    'entry-updated:1': { approved: true }, 'entry-updated:2': { approved: true },
  });
  expect(auto?.entries.map(entry => entry.name)).toEqual([dependent ? 'Pier' : 'Town', 'Boardwalk']);
});

it.each(['denied', 'new collision', 'invalid', 'expired'] as const)(
  'keeps a dependent rename pending when its prerequisite is %s', outcome => {
    const first: LorebookEntry = {
      id: 1, entryIdentity: 'one', keys: ['one'], name: 'Harbor', content: 'Harbor body', enabled: true, extensions: {},
    };
    const second = { ...first, id: 2, entryIdentity: 'two', keys: ['two'], name: 'Pier' };
    const third = { ...first, id: 3, entryIdentity: 'three', keys: ['three'], name: 'Reef' };
    const originalBook = { ...createEmptyCharacterBook('Coast'), entries: [first, second, third] };
    const proposedBook = { ...originalBook, entries: [
      { ...first, name: 'Pier' }, { ...second, name: 'Boardwalk' }, { ...third, content: 'New reef details' },
    ] };
    const review: ChatReview = { kind: 'lorebook', payload: { originalBook, proposedBook } };
    const live = { ...originalBook, entries: [first, {
      ...second,
      ...(outcome === 'invalid' && { content: '' }),
      ...(outcome === 'expired' && { entryIdentity: 'replacement' }),
    }, third, ...(outcome === 'new collision' ? [{ ...first, id: 4, entryIdentity: 'remote', name: 'Boardwalk' }] : [])] };
    const onApply = vi.fn();
    const view = (currentBook: CharacterBook) => <AgentReviewModal changes={reviewAgainstLatest(review, currentBook)}
      currentBook={currentBook} proposedBook={proposedBook} isApplying={false} onApply={onApply}
      onDiscard={vi.fn()} onMinimize={vi.fn()} />;
    const { rerender } = render(view(originalBook));
    expect(screen.getByRole('button', { name: 'Apply 3' })).toBeTruthy();
    if (outcome === 'denied') {
      fireEvent.click(screen.getByRole('button', { name: 'Deny Boardwalk' }));
      expect(within(row('Pier')).getByText('Another entry already uses this name.')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Approve Boardwalk' }));
      expect(screen.getByRole('button', { name: 'Apply 3' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Deny Boardwalk' }));
    } else rerender(view(live));
    expect(within(row('Pier')).getByText('Another entry already uses this name.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1' }));
    const applied = applyBookDecisions(live, proposedBook, reviewAgainstLatest(review, live), onApply.mock.lastCall?.[0]);
    expect(applied?.entries).toEqual(live.entries.map(entry => entry.id === third.id ? proposedBook.entries[2] : entry));
    if (outcome === 'new collision') {
      const invalid = new Set<string>();
      const concurrent = applyBookDecisions(live, proposedBook, reviewAgainstLatest(review, live), {
        'entry-updated:1': { approved: true }, 'entry-updated:2': { approved: true }, 'entry-updated:3': { approved: true },
      }, undefined, undefined, invalid);
      expect(concurrent).toEqual(applied);
      expect(invalid).toEqual(new Set(['entry-updated:1', 'entry-updated:2']));
    }
  },
);
