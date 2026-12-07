// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { CharacterDatabase } from '../../../src/db/CharacterDatabase';
import Dexie from 'dexie';
import { LorebookWorkspace } from '../../../src/components/workspace/LorebookWorkspace';
import { createBlankLorebookEntry } from '../../../src/components/editor/lorebook/utils';
import { flushLorebookDraft } from '../../../src/components/editor/lorebook/draftFlush';
import { createEmptyCharacterBook, DEFAULT_CHARACTER_VAULT_SETTINGS, EMPTY_CUSTOM_CONTEXT_META, type Character, type CharacterLorebookAttachments, type VaultLorebook } from '../../../src/db/characterTypes';
import { characterDb } from '../../../src/db';
import { characterSettingsService } from '../../../src/services/CharacterSettingsService';
import { customContextService } from '../../../src/services/CustomContextService';
import type { VaultBookReplacementDecision } from '../../../src/services/LorebookSnapshotService';
import { lorebookAttachmentService } from '../../../src/services/LorebookAttachmentService';
import { flushChatOwner } from '../../../src/utils/chatSessionFlush';
import { Blob as NodeBlob } from 'node:buffer';
import * as downloads from '../../../src/utils/downloadBlob';
import { lorebookService } from '../../../src/services/LorebookService';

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
const exportLorebook = async (id: string) => {
  const book = await characterDb.getLorebook(id);
  if (book) lorebookService.downloadExport(book);
};

vi.mock('../../../src/context', () => ({
  useCharacterContext: () => ({}),
  useLorebookContext: () => {
    const [pendingReplacement, setPendingReplacement] = useState(replacement);
    return { currentLorebook: displayed, pendingReplacement, dismissReplacement: () => setPendingReplacement(null), updateLorebook, closeLorebook, exportLorebook };
  },
}));
vi.mock('../../../src/agent', () => ({ useAgentActivity: () => false }));
vi.mock('../../../src/components/editor/FindReplaceModal', () => ({ FindReplaceModal: () => null }));
vi.mock('../../../src/components/settings/CharacterSettingsPanel', () => ({ CharacterSettingsPanel: () => null }));
vi.mock('../../../src/components/workspace/LinkedCharactersMenu', () => ({ LinkedCharactersMenu: () => null }));
vi.mock('../../../src/utils/ephemeralToast', () => ({ showEphemeralToast: vi.fn() }));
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
}


beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const emptyRect = document.createElement('div').getBoundingClientRect();
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => emptyRect },
  });
});

function bindVault(initial: VaultLorebook) {
  let durable = initial;
  displayed = initial;
  replacement = null;
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => structuredClone(durable));
  vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
  const database = Object.assign(Object.create(CharacterDatabase.prototype) as CharacterDatabase, {
    transaction: characterDb.transaction.bind(characterDb),
    lorebooks: {
      get: async () => structuredClone(durable),
      put: async (saved: VaultLorebook) => { durable = structuredClone(saved); },
    },
    lorebookListIndex: { put: vi.fn() },
  });
  vi.spyOn(characterDb, 'updateLorebook').mockImplementation(database.updateLorebook.bind(database));
  return () => durable;
}

it.each(['Internal setting title', 'New vault label'])('can rename the vault label to %s', async name => {
  mockWorkspaceSettings();
  const internal = 'Internal setting title';
  const saved = bindVault({ ...vault, name: 'Vault shelf label', book: createEmptyCharacterBook(internal) });
  await act(async () => { render(<LorebookWorkspace />); });
  const title = screen.getByRole('textbox', { name: 'Lorebook name' });
  act(() => title.focus());
  fireEvent.change(title, { target: { value: name } });
  await act(async () => fireEvent.blur(title));
  expect.soft(saved().name).toBe(name);
  expect((title as HTMLInputElement).value).toBe(name);
});

it.each(['clean', 'during close', 'before close'] as const)('retains a manual conflict on Back to vault (%s)', async ordering => {
  const remote = ordering !== 'clean';
  mockWorkspaceSettings();
  const row = { ...createBlankLorebookEntry(0), entryIdentity: 'original', content: 'Original body' };
  const saved = bindVault({ ...vault, updatedAt: '2026-01-01T00:00:00.000Z', book: { ...vault.book, entries: [row] } });
  const { container } = render(<LorebookWorkspace />);
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => view.dispatch({ changes: { from: row.content.length, insert: ' plus manual draft' } }));
  if (remote) await characterDb.updateLorebook(vault.id, {
    book: { ...saved().book, entries: [{ ...row, content: 'Remote body' }] },
  });
  if (ordering === 'before close') await act(async () => flushLorebookDraft());
  await act(async () => fireEvent.click(screen.getByTitle('Back to vault')));
  if (remote) {
    expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Unsaved lorebook body' })).value).toBe('Original body plus manual draft');
    expect.soft(saved().book.entries[0].content).toBe('Remote body');
    expect(closeLorebook).not.toHaveBeenCalled();
  } else {
    expect(saved().book.entries[0].content).toBe('Original body plus manual draft');
    expect(closeLorebook).toHaveBeenCalledOnce();
  }
});

it('preserves a competing vault label while the header rename is pending', async () => {
  mockWorkspaceSettings();
  const saved = bindVault({ ...vault, name: 'Vault shelf label', book: createEmptyCharacterBook('Internal setting title') });
  await act(async () => { render(<LorebookWorkspace />); });
  const title = screen.getByRole('textbox', { name: 'Lorebook name' });
  act(() => title.focus());
  fireEvent.change(title, { target: { value: 'Internal setting title' } });
  await characterDb.updateLorebook(vault.id, { name: 'Concurrent label' });
  await act(async () => fireEvent.blur(title));
  expect(saved().name).toBe('Concurrent label');
  expect(title).toHaveProperty('value', 'Concurrent label');
});

it.each([false, true])('delivers the body already queued before a label-only rename (%s)', async rename => {
  vi.useFakeTimers();
  try {
    mockWorkspaceSettings();
    const row = { ...createBlankLorebookEntry(0), entryIdentity: 'source-row', content: 'Original body' };
    const internal = 'Internal setting title';
    const saved = bindVault({ ...vault, name: 'Vault shelf label', updatedAt: '2026-01-01T00:00:00.000Z',
      book: { ...createEmptyCharacterBook(internal), entries: [row] } });
    let card = { id: 'linked-card', createdAt: 'created', embeddedBookRevision: 1,
      data: { characterBook: saved().book } } as Character;
    let attachment: CharacterLorebookAttachments = { characterId: card.id, lorebookIds: [vault.id], attachmentId: 'link', updatedAt: 'linked' };
    vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([card.id]);
    vi.spyOn(characterDb, 'getCharacter').mockImplementation(async () => card);
    vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockImplementation(async () => attachment);
    vi.spyOn(characterDb.characterLorebookAttachments, 'put').mockImplementation(record => {
      attachment = record;
      return Dexie.Promise.resolve(record.characterId);
    });
    vi.spyOn(characterDb, 'updateCharacterEmbeddedBook').mockImplementation(async (_id, book) => {
      card = { ...card, embeddedBookRevision: (card.embeddedBookRevision ?? 0) + 1, data: { ...card.data, characterBook: book } };
      return true;
    });
    const { container } = render(<LorebookWorkspace />);
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
    const suffix = ' + manual';
    act(() => view.dispatch({ changes: { from: row.content.length, insert: suffix } }));
    await act(async () => flushLorebookDraft());
    expect(saved().book.entries[0].content).toBe(row.content + suffix);
    expect(card.data.characterBook?.entries[0].content).toBe(row.content);
    if (rename) {
      const title = screen.getByRole('textbox', { name: 'Lorebook name' });
      act(() => title.focus());
      fireEvent.change(title, { target: { value: internal } });
      await act(async () => fireEvent.blur(title));
      expect(saved().name).toBe(internal);
      expect(saved().book.name).toBe(internal);
    }
    await act(async () => fireEvent.click(screen.getByTitle('Back to vault')));
    expect(closeLorebook).toHaveBeenCalledOnce();
    expect(attachment.synchronization?.conflict).toBe(false);
    expect(card.data.characterBook?.entries[0].content).toBe(row.content + suffix);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['Back', 'Send'] as const)('keeps a failed body draft and saves it on retry from %s', async action => {
  vi.useFakeTimers();
  try {
    mockWorkspaceSettings();
    const row = { ...createBlankLorebookEntry(0), entryIdentity: 'saved-row', content: 'Original body' };
    const saved = bindVault({ ...vault, book: { ...vault.book, entries: [row] } });
    const { container } = render(<LorebookWorkspace />);
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
    const suffix = ' with a local correction';
    act(() => view.dispatch({ changes: { from: row.content.length, insert: suffix } }));
    vi.mocked(characterDb.updateLorebook).mockRejectedValueOnce(new DOMException('Storage is full', 'QuotaExceededError'));
    if (action === 'Back') {
      await act(async () => fireEvent.click(screen.getByTitle('Back to vault')));
    } else {
      await act(async () => { await expect(flushChatOwner('lorebook', vault.id)).rejects.toThrow('Storage is full'); });
    }
    expect(closeLorebook).not.toHaveBeenCalled();
    expect(saved().book.entries[0].content).toBe(row.content);
    expect(view.state.doc.toString()).toBe(row.content + suffix);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry lorebook save' })));
    expect(saved().book.entries[0].content).toBe(row.content + suffix);
    expect(screen.queryByRole('button', { name: 'Retry lorebook save' })).toBeNull();
    await act(async () => flushChatOwner('lorebook', vault.id));
    await act(async () => fireEvent.click(screen.getByTitle('Back to vault')));
    expect(closeLorebook).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['title', 'description', 'book name', 'entry title', 'internal notes'] as const)('preserves an unsaved %s when Back encounters a write failure', async field => {
  mockWorkspaceSettings();
  const initial = { ...vault, book: { ...vault.book, entries: [createBlankLorebookEntry(0)] } };
  const saved = bindVault(initial);
  render(<LorebookWorkspace />);
  if (field === 'description' || field === 'book name') {
    fireEvent.click(screen.getByRole('button', { name: /Lorebook.*Settings/ }));
  }
  if (field === 'internal notes') fireEvent.click(screen.getByRole('button', { name: /Entry options|^Options/i }));
  const input = field === 'title' ? screen.getByRole('textbox', { name: 'Lorebook name' })
    : field === 'book name' ? screen.getByPlaceholderText('Character Lorebook')
    : field === 'entry title' ? screen.getByLabelText('Entry title')
    : field === 'internal notes' ? screen.getByPlaceholderText(/Optional notes/)
    : screen.getByPlaceholderText('Brief description');
  act(() => input.focus());
  const draft = 'Unsaved metadata edit';
  vi.mocked(characterDb.updateLorebook).mockRejectedValueOnce(new DOMException('Storage is full', 'QuotaExceededError'));
  await act(async () => fireEvent.change(input, { target: { value: draft } }));
  await act(async () => fireEvent.click(screen.getByTitle('Back to vault')));
  expect(closeLorebook).not.toHaveBeenCalled();
  expect((input as HTMLInputElement | HTMLTextAreaElement).value).toBe(draft);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry lorebook save' })));
  const record = saved();
  expect(field === 'title' ? record.name
    : field === 'book name' ? record.book.name
    : field === 'entry title' ? record.book.entries[0].comment
    : field === 'internal notes' ? record.book.entries[0].name
    : record.book.description).toBe(draft);
  expect(screen.queryByRole('button', { name: 'Retry lorebook save' })).toBeNull();
  await act(async () => fireEvent.click(screen.getByTitle('Back to vault')));
  expect(closeLorebook).toHaveBeenCalledOnce();
});

it('explains the export behavior of internal notes alongside the field', () => {
  mockWorkspaceSettings();
  bindVault({ ...vault, book: { ...vault.book, entries: [createBlankLorebookEntry(0)] } });
  render(<LorebookWorkspace />);
  fireEvent.click(screen.getByRole('button', { name: /Entry options|^Options/i }));
  expect(screen.getByPlaceholderText(/Optional notes.*export/i)).toBeTruthy();
});

it.each((['Export SillyTavern JSON', 'Export lorebook to JSON file'] as const).flatMap(title =>
  [false, true].map(failed => [title, failed] as const),
))('exports only after the visible text is saved using %s (write fails: %s)', async (title, failed) => {
  vi.useFakeTimers();
  try {
    mockWorkspaceSettings();
    vi.stubGlobal('Blob', NodeBlob);
    const row = { ...createBlankLorebookEntry(0), entryIdentity: 'source-row', content: 'Original body' };
    bindVault({ ...vault, book: { ...vault.book, entries: [row] } });
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
    const { container } = render(<LorebookWorkspace />);
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
    const suffix = ' and the correction';
    act(() => view.dispatch({ changes: { from: row.content.length, insert: suffix } }));
    if (failed) vi.mocked(characterDb.updateLorebook).mockRejectedValueOnce(new DOMException('Storage is full', 'QuotaExceededError'));
    const exportButton = screen.getByTitle(title);
    await act(async () => {
      if (failed) await flushLorebookDraft();
    });
    await act(async () => fireEvent.click(exportButton));
    if (failed) {
      expect(download).not.toHaveBeenCalled();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry lorebook save' })));
      await act(async () => fireEvent.click(exportButton));
    }
    expect(download).toHaveBeenCalledOnce();
    const payload = JSON.parse(await download.mock.lastCall![0].text());
    expect(payload.entries['0'].content).toBe(row.content + suffix);
  } finally {
    vi.useRealTimers();
  }
});
