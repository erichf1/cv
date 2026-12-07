// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LorebookAttachmentProvider, LorebookAttachmentButton } from '../../../src/components/editor/CharacterLorebookAttachments';
import { registerLorebookDraftFlush } from '../../../src/components/editor/lorebook/draftFlush';

const fixture = vi.hoisted(() => ({
  current: 'original',
  pendingDraft: false,
  synchronizedTo: [] as string[],
  books: ['original', 'replacement'].map((id) => ({
    id, name: id, book: { name: id, entries: [], extensions: {} }, entryCount: 0,
  })),
}));

vi.mock('../../../src/context', () => ({
  useCharacterEditorContext: () => ({
    currentCharacter: { id: 'card', createdAt: 'created' },
    flushPendingSaves: async () => {
      await Promise.resolve();
      if (fixture.pendingDraft) fixture.synchronizedTo.push(fixture.current);
      fixture.pendingDraft = false;
    },
  }),
  useLorebookContext: () => ({ lorebookListItems: fixture.books, openLorebook: vi.fn(), refreshLorebooks: vi.fn() }),
}));

vi.mock('../../../src/services/LorebookAttachmentService', async importOriginal => ({
  ...(await importOriginal()),
  lorebookAttachmentService: {
    resumeVaultCopyToCard: async () => false,
    resolve: async () => [{
      lorebookId: fixture.current, lorebook: fixture.books.find((book) => book.id === fixture.current), missing: false,
      attachment: { lorebookId: fixture.current, updatedAt: 'attached' },
    }],
    attach: async (characterId: string, id: string) => {
      fixture.current = id;
      return { characterId, lorebookIds: [id], updatedAt: 'attached' };
    },
    prepareLinkedDecision: async (_characterId: string, selected: { lorebookId: string }, target: string) => ({
      name: 'Card', book: fixture.books[0].book,
      source: fixture.books.find((book) => book.id === target),
      decision: { characterId: 'card', createdAt: 'created', attachment: selected }, conflicts: new Set(),
    }),
  },
}));

afterEach(cleanup);

it('flushes and synchronizes the pending editor draft before replacing the attachment', async () => {
  const copy = vi.fn();
  render(
    <LorebookAttachmentProvider characterId="card" embeddedBook={undefined} onCopyIntoEmbedded={copy}>
      <LorebookAttachmentButton />
    </LorebookAttachmentProvider>,
  );
  const trigger = await screen.findByRole('button', { name: 'Attached: original' });
  fireEvent.click(trigger);
  expect(screen.getAllByTitle('Open the attached vault lorebook')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
  let dirty = true;
  const unregister = registerLorebookDraftFlush(() => {
    if (!dirty) return;
    dirty = false;
    fixture.pendingDraft = true;
  });
  try {
    fireEvent.click(screen.getByRole('button', { name: /replacement\s*0 entries/ }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Replace attached lorebook?' });
    expect(fixture.synchronizedTo).toEqual(['original']);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Replace' }));
    const copyPrompt = await screen.findByRole('alertdialog', { name: 'Copy 0 entries?' });
    fireEvent.click(within(copyPrompt).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(fixture.current).toBe('replacement'));
    expect(fixture.synchronizedTo).toEqual(['original']);
    expect(copy).not.toHaveBeenCalled();
  } finally {
    unregister();
  }
});
