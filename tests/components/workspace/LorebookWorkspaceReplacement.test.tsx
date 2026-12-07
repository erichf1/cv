// @vitest-environment jsdom
import { useRef, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Dexie from 'dexie';
import { LorebookWorkspace } from '../../../src/components/workspace/LorebookWorkspace';
import { createBlankLorebookEntry } from '../../../src/components/editor/lorebook/utils';
import { flushLorebookDraft } from '../../../src/components/editor/lorebook/draftFlush';
import { createEmptyCharacterBook, DEFAULT_CHARACTER_VAULT_SETTINGS, EMPTY_CUSTOM_CONTEXT_META, type UpdateVaultLorebookInput, type VaultLorebook } from '../../../src/db/characterTypes';
import { characterDb } from '../../../src/db';
import { characterSettingsService } from '../../../src/services/CharacterSettingsService';
import { customContextService } from '../../../src/services/CustomContextService';
import { AIService } from '../../../src/services/AIService';
import { lorebookSnapshotService, type VaultBookReplacementDecision } from '../../../src/services/LorebookSnapshotService';
import { lorebookAttachmentService } from '../../../src/services/LorebookAttachmentService';
import * as ephemeralToast from '../../../src/utils/ephemeralToast';

const vault: VaultLorebook = {
  id: 'vault', name: 'Standalone book', book: createEmptyCharacterBook('Standalone book'),
  tags: [], version: 1, createdAt: 'created', updatedAt: 'saved',
};
const decision: VaultBookReplacementDecision = {
  vault: { id: vault.id, createdAt: vault.createdAt, updatedAt: vault.updatedAt },
  card: { id: 'card', createdAt: 'created', updatedAt: 'saved', embeddedBookRevision: 4 },
  attachment: { attachmentId: 'link', updatedAt: 'attached' },
};
let displayed = vault;
let replacement: VaultBookReplacementDecision | null = decision;
const updateLorebook = vi.fn(lorebookAttachmentService.stageVaultCopy.bind(lorebookAttachmentService));
const closeLorebook = vi.fn();

vi.mock('../../../src/context', () => ({
  useCharacterContext: () => ({}),
  useLorebookContext: () => {
    const [pendingReplacement, setPendingReplacement] = useState(replacement);
    return { currentLorebook: displayed, pendingReplacement, dismissReplacement: () => setPendingReplacement(null), updateLorebook, closeLorebook };
  },
}));
vi.mock('../../../src/agent', () => ({ useAgentActivity: () => false }));
vi.mock('../../../src/components/editor/FindReplaceModal', () => ({ FindReplaceModal: () => null }));
vi.mock('../../../src/components/settings/CharacterSettingsPanel', () => ({ CharacterSettingsPanel: () => null }));
vi.mock('../../../src/components/workspace/LinkedCharactersMenu', () => ({ LinkedCharactersMenu: () => null }));
vi.mock('../../../src/hooks/useAIEditor', () => ({
  defaultToolbarActions: [],
  useAIEditor: () => ({ editorRef: useRef(null), payloadPreviewModal: null, flushPendingPersist: vi.fn() }),
}));

afterEach(async () => {
  await act(async () => cleanup());
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  displayed = vault;
  replacement = decision;
});

function mockWorkspaceSettings() {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  vi.spyOn(characterSettingsService, 'getSettings').mockResolvedValue({ ...DEFAULT_CHARACTER_VAULT_SETTINGS, id: 'app-settings' });
  vi.spyOn(customContextService, 'getMeta').mockResolvedValue(EMPTY_CUSTOM_CONTEXT_META);
  vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
}

it.each(['Keep vault book', 'Replace vault book'])('opens the standalone editor and only replaces after choosing Replace vault book (%s)', async (choice) => {
  mockWorkspaceSettings();
  const readLatest = vi.spyOn(characterDb, 'getLorebook').mockResolvedValue(vault);
  const replace = vi.spyOn(lorebookSnapshotService, 'replaceEmbeddedInVault').mockImplementation(async () => {
    expect(readLatest).not.toHaveBeenCalled();
    return { ...vault, conflicts: [] };
  });
  await act(async () => { render(<LorebookWorkspace />); });

  expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', vault.name);
  expect(replace).not.toHaveBeenCalled();
  readLatest.mockClear();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: choice })));
  expect(screen.queryByRole('button', { name: 'Replace vault book' })).toBeNull();

  if (choice === 'Replace vault book') {
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(decision));
  } else {
    expect(replace).not.toHaveBeenCalled();
  }
});

it.each([
  ['replacement', 'blur', false, 'keys'], ['replacement', 'blur', true, 'secondary_keys'],
  ['replacement', 'flush', false, 'secondary_keys'], ['replacement', 'flush', true, 'keys'],
  ['changed key', 'flush', false, 'keys'], ['disjoint edit', 'blur', false, 'keys'],
] as const)('reviews or merges a standalone %s on %s (refreshed: %s, field: %s)', async (change, action, refreshed, field) => {
  mockWorkspaceSettings();
  replacement = null;
  const original = {
    ...createBlankLorebookEntry(0), entryIdentity: 'original', content: 'Original',
    keys: ['saved key'], secondary_keys: ['saved filter'], selective: true,
  };
  let durable: VaultLorebook = { ...vault, updatedAt: '2026-01-01T00:00:00.000Z', book: { ...vault.book, entries: [original] } };
  displayed = durable;
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => durable);
  vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
  const write = vi.spyOn(characterDb, 'updateLorebook').mockImplementation(async (_id, input: UpdateVaultLorebookInput) => {
    durable = { ...durable, book: input.book!, updatedAt: 'committed' };
    return durable;
  });
  const { rerender } = render(<LorebookWorkspace />);
  fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
  const input = field === 'keys' ? screen.getByRole<HTMLInputElement>('textbox', { name: 'Primary keys' })
    : screen.getByPlaceholderText<HTMLInputElement>('optional filter keys');
  act(() => input.focus());
  fireEvent.change(input, { target: { value: 'draft,  key ' } });

  const live = {
    ...original, content: 'Remote content',
    entryIdentity: change === 'replacement' ? 'replacement' : original.entryIdentity,
    [field]: change === 'changed key' ? ['remote key'] : original[field],
  };
  durable = { ...durable, book: { ...durable.book, entries: [live] }, updatedAt: '2026-01-01T00:00:01.000Z' };
  if (refreshed) {
    displayed = durable;
    rerender(<LorebookWorkspace />);
    expect(input.value).toBe(live[field].join(', '));
  }
  await act(async () => {
    if (action === 'blur') fireEvent.blur(input);
    else flushLorebookDraft();
  });

  if (change === 'disjoint edit') {
    expect(write).toHaveBeenCalledOnce();
    expect(durable.book.entries).toEqual([{ ...live, [field]: ['draft', 'key'] }]);
    expect(screen.queryByRole('alert')).toBeNull();
  } else {
    expect(write).not.toHaveBeenCalled();
    expect(durable.book.entries).toEqual([live]);
    expect(screen.getByRole('alert').textContent).toContain('draft,  key');
    await act(async () => flushLorebookDraft());
    expect(write).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('draft,  key');
    await act(async () => fireEvent.click(screen.getByTitle('Back to vault')));
    expect(closeLorebook).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep saved values' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(write).not.toHaveBeenCalled();
  }
});

it.each([
  ['Delete', 'after refresh'], ['Duplicate', 'after refresh'],
  ['Delete', 'after confirmation'], ['Duplicate', 'after confirmation'],
] as const)('guards a standalone %s confirmation against replacement %s', async (action, timing) => {
  mockWorkspaceSettings();
  replacement = null;
  const original = { ...createBlankLorebookEntry(0), comment: 'Same title', content: 'Original', entryIdentity: 'original' };
  const live = { ...original, content: 'Replacement', entryIdentity: 'replacement' };
  let durable: VaultLorebook = {
    ...vault, updatedAt: '2026-01-01T00:00:00.000Z', book: { ...vault.book, entries: [original] },
  };
  displayed = durable;
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => durable);
  vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
  const write = vi.spyOn(characterDb, 'updateLorebook').mockImplementation(async (_id, input) => {
    durable = { ...durable, book: input.book!, updatedAt: '2026-01-01T00:00:02.000Z' };
    return durable;
  });
  const { container, rerender } = render(<LorebookWorkspace />);
  const open = () => fireEvent.click(screen.getAllByRole('button', { name: `${action} entry` })[0]);
  const confirm = () => fireEvent.click(screen.getByRole('button', { name: action }));
  open();
  expect(screen.getByText(`${action} lorebook entry?`)).toBeTruthy();

  await act(async () => {
    if (timing === 'after confirmation') confirm();
    durable = { ...durable, book: { ...durable.book, entries: [live] }, updatedAt: '2026-01-01T00:00:01.000Z' };
    if (timing === 'after refresh') {
      displayed = durable;
      rerender(<LorebookWorkspace />);
    }
  });
  if (timing === 'after refresh') {
    const staleConfirm = screen.queryByRole('button', { name: action });
    if (staleConfirm) await act(async () => fireEvent.click(staleConfirm));
  }
  expect(write).not.toHaveBeenCalled();
  expect(durable.book.entries).toEqual([live]);
  expect(screen.queryByText(`${action} lorebook entry?`)).toBeNull();
  const message = 'The lorebook entry changed. Open the action again to confirm.';
  if (timing === 'after refresh') {
    expect(updateLorebook).not.toHaveBeenCalled();
    expect(within(container).getByText(message)).toBeTruthy();
  } else {
    expect(updateLorebook).toHaveBeenCalledOnce();
    expect(screen.getAllByText(message).length).toBeGreaterThan(0);
  }

  displayed = durable;
  rerender(<LorebookWorkspace />);
  open();
  await act(async () => confirm());
  expect(write).toHaveBeenCalledOnce();
  if (action === 'Delete') expect(durable.book.entries).toEqual([]);
  else expect(durable.book.entries).toEqual([live, { ...live, id: 1, entryIdentity: expect.any(String) }]);
});

it.each(['before refresh', 'after refresh', 'proven remap', 'owner replacement'] as const)(
  'guards delayed standalone AI trigger keys (%s)', async change => {
    mockWorkspaceSettings();
    replacement = null;
    const toast = vi.spyOn(ephemeralToast, 'showEphemeralToast');
    const original = { ...createBlankLorebookEntry(0), entryIdentity: 'original', content: 'Original', keys: ['original key'] };
    let durable: VaultLorebook = { ...vault, updatedAt: '2026-01-01T00:00:00.000Z', book: { ...vault.book, entries: [original] } };
    displayed = durable;
    vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
      Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
    vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => durable);
    vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
    const write = vi.spyOn(characterDb, 'updateLorebook').mockImplementation(async (_id, input) => {
      durable = { ...durable, book: input.book!, updatedAt: '2026-01-01T00:00:02.000Z' };
      return durable;
    });
    let resolve!: (result: { content: string }) => void;
    const inference = vi.spyOn(AIService.prototype, 'instructText')
      .mockReturnValue(new Promise(done => { resolve = done; }));
    const { rerender } = render(<LorebookWorkspace />);
    await act(async () => fireEvent.click(screen.getByTitle('Generate trigger keys with AI')));
    expect(inference).toHaveBeenCalledWith(original.content, expect.any(String), expect.any(Array));

    const continuous = change === 'proven remap';
    const live = change === 'owner replacement' ? original : { ...original, entryIdentity: 'current', keys: ['latest key'] };
    durable = {
      ...durable, book: { ...durable.book, entries: [live] }, updatedAt: '2026-01-01T00:00:01.000Z',
      ...(continuous && { entryIdentityRemaps: [{ id: original.id, from: original.entryIdentity, to: live.entryIdentity }] }),
      ...(change === 'owner replacement' && { createdAt: 'replaced owner' }),
    };
    if (continuous || change === 'after refresh') {
      displayed = durable;
      rerender(<LorebookWorkspace />);
    }
    await act(async () => resolve({ content: 'generated key, LATEST KEY' }));

    expect(durable.book.entries).toEqual([continuous ? { ...live, keys: ['latest key', 'generated key'] } : live]);
    expect(write).toHaveBeenCalledTimes(continuous ? 1 : 0);
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not save lorebook' }));
  },
);

it.each(['add', 'edit'] as const)('preserves a pending standalone key when the next action is %s', async action => {
  mockWorkspaceSettings();
  replacement = null;
  const original = { ...createBlankLorebookEntry(0), entryIdentity: 'original', keys: ['saved key'] };
  let durable: VaultLorebook = { ...vault, updatedAt: '2026-01-01T00:00:00.000Z', book: { ...vault.book, entries: [original] } };
  displayed = durable;
  let finishFirstSave!: () => void;
  const firstSave = new Promise<void>(resolve => { finishFirstSave = resolve; });
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => durable);
  vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
  const write = vi.spyOn(characterDb, 'updateLorebook').mockImplementation(async (_id, input) => {
    if (!input.book) throw new Error('Expected a book edit');
    if (write.mock.calls.length === 1) await firstSave;
    durable = { ...durable, book: input.book, updatedAt: `2026-01-01T00:00:0${write.mock.calls.length}.000Z` };
    return durable;
  });
  render(<LorebookWorkspace />);
  fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Primary keys' });
  act(() => input.focus());
  fireEvent.change(input, { target: { value: 'draft key' } });
  act(() => {
    fireEvent.blur(input);
    if (action === 'edit') {
      fireEvent.change(screen.getByPlaceholderText('Optional notes (included in JSON exports)'), { target: { value: 'Draft notes' } });
    }
  });
  await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  expect.soft(input.value).toBe('draft key');
  expect(durable.book.entries[0].keys).toEqual(['saved key']);

  if (action === 'add') fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));

  await act(async () => finishFirstSave());
  await waitFor(() => expect(write).toHaveBeenCalledTimes(2));
  expect(durable.book.entries[0].keys).toEqual(['draft key']);
  if (action === 'add') expect(durable.book.entries.map(entry => entry.id)).toEqual([0, 1]);
  else {
    expect(durable.book.entries[0].name).toBe('Draft notes');
    expect(input.value).toBe('draft key');
  }
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['replacement', 'same field'] as const)('rejects a standalone field edit after a concurrent %s', async change => {
  mockWorkspaceSettings();
  replacement = null;
  const original = { ...createBlankLorebookEntry(0), entryIdentity: 'original', comment: 'Saved title' };
  displayed = { ...vault, book: { ...vault.book, entries: [original] } };
  const live = change === 'replacement' ? { ...original, entryIdentity: 'replacement' } : { ...original, comment: 'Concurrent title' };
  const durable = { ...displayed, book: { ...displayed.book, entries: [live] } };
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  vi.spyOn(characterDb, 'getLorebook').mockResolvedValue(durable);
  vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
  const write = vi.spyOn(characterDb, 'updateLorebook').mockResolvedValue(durable);
  render(<LorebookWorkspace />);

  await act(async () => fireEvent.change(screen.getByRole('textbox', { name: 'Entry title' }), { target: { value: 'Draft title' } }));

  expect(updateLorebook).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});
