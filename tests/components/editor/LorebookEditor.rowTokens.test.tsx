// @vitest-environment jsdom
import { ChangeSet } from '@codemirror/state';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import Dexie from 'dexie';
import { useLiveQuery } from 'dexie-react-hooks';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LorebookEditor } from '../../../src/components/editor/lorebook/LorebookEditor';
import { SectionEditor } from '../../../src/components/editor/SectionEditor';
import { createBlankLorebookEntry } from '../../../src/components/editor/lorebook/utils';
import { DEFAULT_CHARACTER_VAULT_SETTINGS, EMPTY_CUSTOM_CONTEXT_META, lorebookAttachmentIdentity } from '../../../src/db/characterTypes';
import type {
  AIConfig,
  Character,
  CharacterBook,
  CharacterLorebookAttachments,
  PromptSettings,
  UpdateCharacterInput,
  SamplerSettings,
  VaultLorebook,
} from '../../../src/db/characterTypes';
import { characterDb, CharacterDatabase } from '../../../src/db/CharacterDatabase';
import { AIService, estimateTokens } from '../../../src/services/AIService';
import type { UseAIEditorOptions } from '../../../src/hooks/useAIEditor';
import { flushLorebookDraft } from '../../../src/components/editor/lorebook/draftFlush';
import { captureEmbeddedDraftBase, cloneBookForEmbed, lorebookAttachmentService, type EmbeddedDraftBase } from '../../../src/services/LorebookAttachmentService';
import { diffEmbeddedBook } from '../../../src/services/embeddedBookEdits';
import { chatRunRepository } from '../../../src/services/ChatRunRepository';
import CharacterEditorProvider from '../../../src/context/CharacterEditorContext';
import { useCharacterEditorContext } from '../../../src/context';
import { useCharacterContext } from '../../../src/context/useCharacterContext';
import { customContextService } from '../../../src/services/CustomContextService';

vi.mock('../../../src/context/useCharacterContext', () => ({ useCharacterContext: vi.fn() }));
vi.mock('../../../src/context/useLorebookContext', () => ({ useLorebookContext: () => ({ lorebookListItems: [] }) }));
vi.mock('dexie-react-hooks', () => ({ useLiveQuery: vi.fn() }));

let editorOptions: UseAIEditorOptions;

vi.mock('../../../src/hooks', async () => {
  const react = await import('react');
  return {
    defaultToolbarActions: [],
    useAIEditor: (options: UseAIEditorOptions) => {
      editorOptions = options;
      return { editorRef: react.useRef(null), payloadPreviewModal: null, flushPendingPersist: vi.fn() };
    },
  };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.mocked(useLiveQuery).mockReset();
});

const contents = ['Short.', 'A much longer entry body that should estimate to more tokens than the first.', ''];

function book(): CharacterBook {
  return {
    name: 'Test book',
    description: '',
    extensions: {},
    entries: contents.map((content, id) => ({
      ...createBlankLorebookEntry(id),
      comment: `Entry ${'ABC'[id]}`,
      content,
    })),
  };
}

let nextOwner = 0;

function renderEmbeddedEditor(initialBook: CharacterBook | undefined, beforeWrite?: () => Promise<void>, vaultBook?: CharacterBook) {
  const owner = ++nextOwner;
  let durable: Character = {
    id: `card-${owner}`, name: 'Card', createdAt: 'created', updatedAt: 'first', version: 1,
    embeddedBookRevision: 1, imageData: '', thumbnailData: '',
    data: { spec: {} as Character['data']['spec'], characterBook: initialBook, extensions: {} },
  };
  let displayed = durable;
  const settings = { id: 'app-settings' as const, ...DEFAULT_CHARACTER_VAULT_SETTINGS };
  vi.spyOn(characterDb, 'getSettings').mockResolvedValue(settings);
  vi.spyOn(customContextService, 'getMeta').mockResolvedValue(EMPTY_CUSTOM_CONTEXT_META);
  vi.spyOn(customContextService, 'getEnabledContent').mockResolvedValue(null);
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  vi.spyOn(characterDb, 'getCharacter').mockImplementation(async () => durable);
  let vault: VaultLorebook | undefined = vaultBook && {
    id: `vault-${owner}`, name: vaultBook.name!, book: vaultBook, tags: [], version: 1, createdAt: 'created', updatedAt: 'first',
  };
  let link: CharacterLorebookAttachments | undefined = vault && {
    characterId: durable.id, lorebookIds: [vault.id], updatedAt: 'linked',
  };
  vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockImplementation(async () => link);
  const write = vi.spyOn(characterDb, 'updateCharacter').mockImplementation(async (_id, input) => {
    await beforeWrite?.();
    durable = { ...durable, embeddedBookRevision: durable.embeddedBookRevision! + 1, data: { ...durable.data, ...input.data } };
    return durable;
  });
  if (vault && link) {
    vi.mocked(useLiveQuery).mockReturnValue({ characterId: durable.id, identity: lorebookAttachmentIdentity(link) });
    vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => vault);
    vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([durable.id]);
    vi.spyOn(characterDb.characterLorebookAttachments, 'put').mockImplementation(row => {
      link = row;
      return Dexie.Promise.resolve(row.characterId);
    });
    vi.spyOn(chatRunRepository, 'invalidateOwnerInTransaction').mockResolvedValue(undefined);
    const database = Object.assign(Object.create(CharacterDatabase.prototype) as CharacterDatabase, {
      transaction: characterDb.transaction.bind(characterDb),
      characters: {
        get: async () => structuredClone(durable),
        put: async (saved: Character) => { durable = structuredClone(saved); },
      },
      characterListIndex: { put: vi.fn() },
      lorebooks: {
        get: async () => structuredClone(vault),
        put: async (saved: VaultLorebook) => { vault = structuredClone(saved); },
      },
      lorebookListIndex: { put: vi.fn() },
    });
    write.mockImplementation(database.updateCharacter.bind(database));
    vi.spyOn(characterDb, 'updateLorebook').mockImplementation(database.updateLorebook.bind(database));
    vi.spyOn(characterDb, 'updateCharacterEmbeddedBook').mockImplementation(database.updateCharacterEmbeddedBook.bind(database));
  }
  const updateCharacter: ReturnType<typeof useCharacterContext>['updateCharacter'] = async (id, input, _replace, _sync, base) => {
    const { saved, sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(id, input, base);
    if (vault) await lorebookAttachmentService.syncSavedEmbedded(sync);
    return saved;
  };
  vi.mocked(useCharacterContext).mockImplementation(() => ({
    currentCharacter: displayed, settings, updateCharacter,
  }) as ReturnType<typeof useCharacterContext>);
  let flush!: ReturnType<typeof useCharacterEditorContext>['flushPendingSaves'];
  let update!: ReturnType<typeof useCharacterEditorContext>['updateCharacter'];
  function EmbeddedSection() {
    const { flushPendingSaves, updateCharacter } = useCharacterEditorContext();
    useEffect(() => { flush = flushPendingSaves; update = updateCharacter; }, [flushPendingSaves, updateCharacter]);
    return <SectionEditor section="lorebook" />;
  }
  const editor = () => <CharacterEditorProvider><EmbeddedSection /></CharacterEditorProvider>;
  const { rerender } = render(editor());
  const saveRemotely = (updated: CharacterBook | undefined) => {
    durable = {
      ...durable, embeddedBookRevision: durable.embeddedBookRevision! + 1,
      data: { ...durable.data, characterBook: updated },
    };
  };
  return {
    write,
    flush: () => flush(),
    editFields: (input: UpdateCharacterInput) => update(input),
    savedCharacter: () => durable,
    savedBook: () => durable.data.characterBook,
    vaultBook: () => vault?.book,
    copyFromVault: async () => {
      const { decision } = await lorebookAttachmentService.getEmbeddedBookReplacementTarget(durable.id);
      await lorebookAttachmentService.replaceEmbeddedBook(decision, cloneBookForEmbed(vault!));
    },
    copyVaultEdit: async (book: CharacterBook) => {
      const copy = await lorebookAttachmentService.stageVaultCopy(vault!.id, { book });
      return lorebookAttachmentService.writeDeferredVaultCopy(copy);
    },
    saveRemotely,
    replaceOwnerRemotely: () => { durable = { ...durable, createdAt: 'replaced owner' }; },
    refresh: (updated?: CharacterBook, remaps?: Character['entryIdentityRemaps']) => {
      if (updated) saveRemotely(updated);
      if (remaps) durable = { ...durable, entryIdentityRemaps: remaps };
      displayed = { ...structuredClone(durable), imageData: 'new avatar' };
      rerender(editor());
    },
  };
}

describe('LorebookEditor rows', () => {
  it('shows a content token count on every row, not only the selected one', () => {
    render(
      <LorebookEditor
        lorebook={book()}
        onChange={() => undefined}
        setSelectedText={() => undefined}
        contextSectionIds={[]}
        aiConfig={{} as AIConfig}
        samplerSettings={{} as SamplerSettings}
        promptSettings={{} as PromptSettings}
        getContextContent={() => []}
        activeSection="lorebook"
      />,
    );

    contents.forEach((content, index) => {
      const row = screen.getAllByText(`Entry ${'ABC'[index]}`)[0].closest('.rounded-xl') as HTMLElement;
      expect(row.textContent).toContain(`${estimateTokens(content)} tokens`);
    });
  });

  it('keeps the attachment accepted by the entry editor through its debounce', () => {
    const onChange = vi.fn();
    const original = { lorebookId: 'original', attachmentId: 'first-link', updatedAt: 'first' };
    const replacement = { lorebookId: 'replacement', attachmentId: 'second-link', updatedAt: 'second' };
    const initialBook = book();
    const editor = (attachment: typeof original) => (
      <LorebookEditor
        lorebook={initialBook}
        onChange={onChange}
        draftBase={{ attachment }}
        setSelectedText={() => undefined}
        contextSectionIds={[]}
        aiConfig={{} as AIConfig}
        samplerSettings={{} as SamplerSettings}
        promptSettings={{} as PromptSettings}
        getContextContent={() => []}
        activeSection="lorebook"
      />
    );
    const { rerender } = render(editor(original));
    act(() => editorOptions.onImmediateChange?.('Pending entry edit', 'local'));
    rerender(editor(replacement));
    act(() => { void editorOptions.onPersistChange?.('Pending entry edit'); });

    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      entries: expect.arrayContaining([expect.objectContaining({ id: 0, content: 'Pending entry edit' })]),
    }), { attachment: original });

    act(() => editorOptions.onImmediateChange?.('Refreshed content', 'external'));
    act(() => editorOptions.onImmediateChange?.('New entry edit', 'local'));
    act(() => { void editorOptions.onPersistChange?.('New entry edit'); });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      entries: expect.arrayContaining([expect.objectContaining({ id: 0, content: 'New entry edit' })]),
    }), { attachment: replacement });
  });

  it.each([
    { interveningDepth: 2, choice: undefined, expectedDepth: 1 },
    { interveningDepth: 4, choice: 'Keep saved values', expectedDepth: 4 },
    { interveningDepth: 4, choice: 'Keep draft values', expectedDepth: 1 },
  ])('fences the debounced scan depth edit across a card refresh ($choice)', async ({ interveningDepth, choice, expectedDepth }) => {
    vi.useFakeTimers();
    const initialBook = { ...book(), scan_depth: 2, entries: [] };
    let durable: Character = {
      id: 'card', name: 'Card', createdAt: 'created', updatedAt: 'first', version: 1,
      embeddedBookRevision: 1, imageData: '', thumbnailData: '',
      data: { spec: {} as Character['data']['spec'], characterBook: initialBook, extensions: {} },
    };
    let displayed = durable;
    const settings = { id: 'app-settings' as const, ...DEFAULT_CHARACTER_VAULT_SETTINGS };
    vi.spyOn(characterDb, 'getSettings').mockResolvedValue(settings);
    vi.spyOn(customContextService, 'getMeta').mockResolvedValue(EMPTY_CUSTOM_CONTEXT_META);
    vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
      Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
    vi.spyOn(characterDb, 'getCharacter').mockImplementation(async () => durable);
    vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockResolvedValue(undefined);
    const write = vi.spyOn(characterDb, 'updateCharacter').mockImplementation(async (_id, update) => {
      durable = { ...durable, data: { ...durable.data, ...update.data } };
      return durable;
    });
    const updateCharacter: ReturnType<typeof useCharacterContext>['updateCharacter'] = async (id, input, _replace, _sync, base) =>
      (await lorebookAttachmentService.saveCharacterForLinkedSync(id, input, base)).saved;
    vi.mocked(useCharacterContext).mockImplementation(() => ({
      currentCharacter: displayed, settings, updateCharacter,
    }) as ReturnType<typeof useCharacterContext>);
    const editor = () => <CharacterEditorProvider><SectionEditor section="lorebook" /></CharacterEditorProvider>;
    const { rerender } = render(editor());
    fireEvent.click(screen.getByRole('button', { name: /Lorebook.*Settings/ }));
    const [depth, budget] = screen.getAllByRole('spinbutton');
    fireEvent.change(depth, { target: { value: '1' } });
    fireEvent.change(budget, { target: { value: '128' } });
    expect(write).not.toHaveBeenCalled();
    durable = {
      ...durable, embeddedBookRevision: 2,
      data: { ...durable.data, characterBook: { ...initialBook, scan_depth: interveningDepth, description: 'Vault description' } },
    };
    displayed = durable;
    rerender(editor());
    await act(() => vi.advanceTimersByTimeAsync(500));

    if (choice) {
      expect(write).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toContain('Scan Depth');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: choice })); });
      expect(screen.queryByRole('alert')).toBeNull();
    }
    expect(durable.data.characterBook).toMatchObject({ description: 'Vault description', scan_depth: expectedDepth, token_budget: 128 });
  });

  it.each([
    'same revision', 'in-flight save',
  ])('keeps ordered setting edits across a %s refresh', async (ordering) => {
    vi.useFakeTimers();
    let release!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const harness = renderEmbeddedEditor({ ...book(), scan_depth: 2 }, () => paused);
    fireEvent.click(screen.getByRole('button', { name: /Lorebook.*Settings/ }));
    const [depth, budget] = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    fireEvent.change(depth, { target: { value: '1' } });
    if (ordering === 'same revision') {
      harness.refresh();
      expect(depth.value).toBe('1');
      fireEvent.change(budget, { target: { value: '128' } });
      release();
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(harness.savedBook()).toMatchObject({ scan_depth: 1, token_budget: 128 });
    } else {
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(harness.write).toHaveBeenCalledTimes(1);
      fireEvent.change(depth, { target: { value: '2' } });
      await act(async () => release());
      harness.refresh();
      expect(depth.value).toBe('2');
      await act(() => vi.advanceTimersByTimeAsync(500));
      expect(harness.savedBook()?.scan_depth).toBe(2);
      expect(harness.write).toHaveBeenCalledTimes(2);
    }
    expect(depth.value).toBe(String(harness.savedBook()?.scan_depth));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    { field: 'keys', overlap: false, flush: false },
    { field: 'secondary_keys', overlap: false, flush: true },
    { field: 'keys', overlap: true, flush: true },
    { field: 'secondary_keys', overlap: true, flush: false },
  ] as const)('checks a focused $field draft after refresh (overlap: $overlap, flush: $flush)', async ({ field, overlap, flush }) => {
    vi.useFakeTimers();
    const initialBook = book();
    Object.assign(initialBook.entries[0], { keys: ['primary'], secondary_keys: ['secondary'], selective: true });
    const harness = renderEmbeddedEditor(initialBook);
    fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
    const input = (field === 'keys' ? screen.getByRole('textbox', { name: 'Primary keys' })
      : screen.getByPlaceholderText('optional filter keys')) as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'new,  key ' } });
    const remote = structuredClone(initialBook);
    remote.description = 'Remote description';
    const cleanField = field === 'keys' ? 'secondary_keys' : 'keys';
    if (overlap) {
      remote.entries[0].content = 'Remote content';
      remote.entries[0][field] = ['remote key'];
      remote.entries[0][cleanField] = ['clean key'];
    }
    harness.refresh(remote);
    expect(input.value).toBe('new,  key ');
    const clean = cleanField === 'keys' ? screen.getByRole('textbox', { name: 'Primary keys' })
      : screen.getByPlaceholderText('optional filter keys');
    expect((clean as HTMLInputElement).value).toBe(remote.entries[0][cleanField]?.join(', '));
    expect(harness.write).not.toHaveBeenCalled();
    if (flush) act(flushLorebookDraft);
    else fireEvent.blur(input);
    await act(() => vi.advanceTimersByTimeAsync(500));
    if (overlap) {
      expect(harness.write).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toContain(field === 'keys' ? 'Primary keys' : 'Secondary keys');
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep draft values' })); });
    }
    expect(harness.savedBook()?.description).toBe(remote.description);
    expect(harness.savedBook()?.entries[0]).toEqual({ ...remote.entries[0], [field]: ['new', 'key'] });
  });

  it('waits for a later batch whose debounce expired during the earlier write when flushing', async () => {
    vi.useFakeTimers();
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const first = new Promise<void>(resolve => { releaseFirst = resolve; });
    const second = new Promise<void>(resolve => { releaseSecond = resolve; });
    const harness = renderEmbeddedEditor({ ...book(), scan_depth: 2 }, vi.fn(() => second).mockReturnValueOnce(first));
    fireEvent.click(screen.getByRole('button', { name: /Lorebook.*Settings/ }));
    const [depth] = screen.getAllByRole('spinbutton');
    fireEvent.change(depth, { target: { value: '1' } });
    await act(() => vi.advanceTimersByTimeAsync(500));
    fireEvent.change(depth, { target: { value: '2' } });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(harness.write).toHaveBeenCalledTimes(1);

    const onFlushed = vi.fn();
    const flush = harness.flush().then(onFlushed);
    await act(async () => releaseFirst());
    expect(harness.write).toHaveBeenCalledTimes(2);
    expect(onFlushed).not.toHaveBeenCalled();
    await act(async () => { releaseSecond(); await flush; });
    expect(onFlushed).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ characterBook: expect.objectContaining({ scan_depth: 2 }) }),
    }));
  });

  it.each([
    ['keys', 'saved'], ['keys', 'draft'], ['secondary_keys', 'saved'], ['secondary_keys', 'draft'],
  ] as const)('flushes a focused %s draft after deletion and can keep the %s values', async (field, choice) => {
    vi.useFakeTimers();
    const initial = book();
    const original = initial.entries[0];
    Object.assign(original, { keys: ['primary'], secondary_keys: ['secondary'], selective: true });
    const harness = renderEmbeddedEditor(initial);
    fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
    const input = field === 'keys' ? screen.getByRole('textbox', { name: 'Primary keys' })
      : screen.getByPlaceholderText('optional filter keys');
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'draft,  key ' } });
    expect(document.activeElement).toBe(input);
    const remote = { ...initial, description: 'Vault description', entries: initial.entries.slice(1) };
    harness.refresh(remote);
    expect(input.isConnected).toBe(false);
    expect(harness.write).not.toHaveBeenCalled();

    await act(async () => {
      flushLorebookDraft();
      await expect(harness.flush()).rejects.toMatchObject({ name: 'EmbeddedDraftConflict', fields: ['entries.0'] });
    });
    expect(harness.write).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Entry #0');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(harness.savedBook()).toEqual(choice === 'saved' ? remote : {
      ...remote, entries: [{ ...original, [field]: ['draft', 'key'] }, ...remote.entries],
    });
  });

  it.each([
    ['keys', 'saved'], ['keys', 'draft'], ['secondary_keys', 'saved'], ['secondary_keys', 'draft'],
  ] as const)('keeps a buffered %s draft separate from a reused ID when choosing %s', async (field, choice) => {
    vi.useFakeTimers();
    const initial = book();
    const [original, ...otherEntries] = initial.entries;
    Object.assign(original, { keys: ['primary'], secondary_keys: ['secondary'], selective: true });
    const harness = renderEmbeddedEditor(initial);
    const keyInput = () => (field === 'keys' ? screen.getByRole('textbox', { name: 'Primary keys' })
      : screen.getByPlaceholderText('optional filter keys')) as HTMLInputElement;
    fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
    const input = keyInput();
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'draft,  key ' } });
    harness.refresh({ ...initial, entries: otherEntries });
    expect(input.isConnected).toBe(false);

    const replacement = { ...original, comment: 'Replacement entry', content: 'Replacement content' };
    const remote = { ...initial, entries: [replacement, ...otherEntries] };
    harness.refresh(remote);
    fireEvent.click(screen.getByText(replacement.comment));
    fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
    expect.soft(keyInput().value).toBe(replacement[field]!.join(', '));

    await act(async () => {
      flushLorebookDraft();
      await expect(harness.flush()).rejects.toMatchObject({ name: 'EmbeddedDraftConflict', fields: ['entries.0'] });
    });
    expect(harness.write).not.toHaveBeenCalled();
    expect(harness.savedBook()).toEqual(remote);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(harness.savedBook()).toEqual(choice === 'saved' ? remote : {
      ...remote, entries: [{ ...original, [field]: ['draft', 'key'] }, ...otherEntries],
    });
  });

  it.each([
    ['keys', 'blur', 'saved'], ['secondary_keys', 'blur', 'draft'],
    ['keys', 'flush', 'draft'], ['secondary_keys', 'flush', 'saved'],
  ] as const)('checks a %s draft against a replacement on %s and keeps the %s choice', async (field, action, choice) => {
    vi.useFakeTimers();
    const original = { ...book().entries[0], keys: ['primary'], secondary_keys: ['secondary'], selective: true, entryIdentity: 'original' };
    const initial = { ...book(), entries: [original, ...book().entries.slice(1)] };
    const harness = renderEmbeddedEditor(initial);
    fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
    const input = (field === 'keys' ? screen.getByRole('textbox', { name: 'Primary keys' })
      : screen.getByPlaceholderText('optional filter keys')) as HTMLInputElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'draft,  key ' } });
    const replacement = { ...original, content: 'Replacement content', entryIdentity: 'replacement' };
    const current = { ...initial, entries: [replacement, ...initial.entries.slice(1)] };
    harness.saveRemotely(current);
    if (action === 'blur') {
      harness.refresh();
      expect.soft(input.value).toBe(replacement[field].join(', '));
      fireEvent.blur(input);
      await act(() => vi.advanceTimersByTimeAsync(500));
    } else {
      await act(async () => {
        flushLorebookDraft();
        await expect(harness.flush()).rejects.toMatchObject({ name: 'EmbeddedDraftConflict', fields: ['entries.0'] });
      });
    }
    expect(harness.write).not.toHaveBeenCalled();
    expect(harness.savedBook()).toEqual(current);
    expect(screen.getByRole('alert').textContent).toContain('Entry #0');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })); });
    expect(harness.savedBook()).toEqual(choice === 'saved' ? current : {
      ...current, entries: [{ ...original, [field]: ['draft', 'key'] }, ...current.entries.slice(1)],
    });
  });

  it.each([
    ['blur', 'saved'], ['blur', 'draft'], ['flush', 'saved'], ['flush', 'draft'],
  ] as const)('reviews an explicit legacy vault copy on %s and preserves both owners when keeping %s', async (action, choice) => {
    vi.useFakeTimers();
    const original = { ...book().entries[0], keys: ['same saved key'] };
    const replacement = { ...original, content: 'Replacement content' };
    const initial = { ...book(), entries: [original] };
    const harness = renderEmbeddedEditor(initial, undefined, { ...initial, entries: [replacement] });
    fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Primary keys' });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'draft,  key ' } });
    await harness.copyFromVault();
    harness.write.mockClear();
    const copied = harness.savedBook();
    const savedVault = harness.vaultBook();
    expect(copied?.entries[0]).toMatchObject({ ...replacement, entryIdentity: expect.any(String) });
    expect(copied).toEqual(savedVault);
    if (action === 'blur') {
      harness.refresh();
      expect.soft(input.value).toBe('same saved key');
      fireEvent.blur(input);
      await act(() => vi.advanceTimersByTimeAsync(500));
    } else {
      await act(async () => {
        flushLorebookDraft();
        await expect(harness.flush()).rejects.toMatchObject({ name: 'EmbeddedDraftConflict', fields: ['entries.0'] });
      });
    }
    expect(harness.write).not.toHaveBeenCalled();
    expect(harness.savedBook()).toEqual(copied);
    expect(harness.vaultBook()).toEqual(savedVault);
    expect(screen.getByRole('alert').textContent).toContain('Entry #0');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })); });
    expect(screen.queryByRole('alert')).toBeNull();
    const expected = choice === 'saved' ? replacement : { ...original, keys: ['draft', 'key'] };
    expect(harness.savedBook()?.entries).toEqual([expect.objectContaining(expected)]);
    expect(harness.vaultBook()).toEqual(harness.savedBook());
  });

  it.each([
    ['buffered', 'draft'], ['buffered', 'saved'], ['queued', 'draft'], ['queued', 'saved'],
    ['detached', 'draft'], ['detached', 'saved'],
  ] as const)('renews a whole-book deletion prompt with %s keys and keeps the %s choice', async (stage, choice) => {
    vi.useFakeTimers();
    const initial = book();
    const harness = renderEmbeddedEditor(initial);
    fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
    const input = screen.getByRole('textbox', { name: 'Primary keys' });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'draft key, another key' } });
    const savedEntry = { ...createBlankLorebookEntry(3), content: 'Saved entry' };
    harness.refresh({ ...initial, entries: [...initial.entries, savedEntry] });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(screen.getByRole('alert').textContent).toContain('Entry #3');
    if (stage === 'queued') fireEvent.blur(input);

    const choose = async (values: 'saved' | 'draft') =>
      act(async () => { fireEvent.click(screen.getByRole('button', { name: `Keep ${values} values` })); });
    harness.saveRemotely(undefined);
    if (stage === 'detached') {
      harness.refresh();
      expect(input.isConnected).toBe(false);
    }
    await choose('draft');
    expect(harness.write).not.toHaveBeenCalled();
    expect(harness.savedBook()).toBeUndefined();
    expect(screen.getByRole('alert')).toBeTruthy();
    const intervening = { ...initial, description: 'Intervening book' };
    harness.saveRemotely(intervening);
    await choose('saved');
    expect(harness.write).not.toHaveBeenCalled();
    expect(harness.savedBook()).toEqual(intervening);
    expect(screen.getByRole('alert')).toBeTruthy();
    harness.saveRemotely(undefined);
    await choose('draft');
    expect(harness.write).not.toHaveBeenCalled();
    expect(harness.savedBook()).toBeUndefined();
    expect(screen.getByRole('alert')).toBeTruthy();
    await choose(choice);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(harness.savedBook()).toEqual(choice === 'saved' ? undefined : {
      ...initial, entries: [...initial.entries, {
        ...createBlankLorebookEntry(3), keys: ['draft key', 'another key'], entryIdentity: expect.any(String),
      }],
    });
    harness.refresh();
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('expires Delete after a deferred vault copy replaces a coincident untagged row', async () => {
    vi.useFakeTimers();
    const original = book().entries[0];
    const initial = { ...book(), entries: [original] };
    const harness = renderEmbeddedEditor(initial, undefined, initial);
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete entry' })[0]);
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    const replacement = { ...original, content: 'Replacement with the same title' };
    expect(await harness.copyVaultEdit({ ...initial, entries: [replacement] })).toEqual({ copied: 1, conflicts: [] });
    harness.refresh();
    const dialog = screen.queryByRole('alertdialog');
    if (dialog) fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(harness.savedBook()?.entries).toEqual([expect.objectContaining(replacement)]);
    expect(harness.vaultBook()).toEqual(harness.savedBook());
    expect(dialog).toBeNull();
    expect(screen.getByText('The lorebook entry changed. Open the action again to confirm.')).toBeTruthy();
  });

  it.each(['before refresh', 'after refresh', 'after response', 'proven remap', 'same row before refresh', 'owner replacement'] as const)(
    'checks delayed AI trigger keys against the live row (%s)', async change => {
      vi.useFakeTimers();
      const original = { ...book().entries[0], entryIdentity: 'original', keys: ['original key'] };
      const initial = { ...book(), entries: [original] };
      const harness = renderEmbeddedEditor(initial);
      let resolve!: (result: { content: string }) => void;
      const inference = vi.spyOn(AIService.prototype, 'instructText')
        .mockReturnValue(new Promise(done => { resolve = done; }));
      fireEvent.click(screen.getByTitle('Generate trigger keys with AI'));
      await act(async () => { await Promise.resolve(); });
      expect(inference).toHaveBeenCalledWith(original.content, expect.any(String), expect.any(Array));

      const continuous = change === 'proven remap' || change === 'same row before refresh';
      const live = change === 'owner replacement' ? original : {
        ...original, entryIdentity: change === 'same row before refresh' ? original.entryIdentity : 'current',
        keys: ['latest key'], content: continuous ? original.content : 'Replacement entry',
      };
      const updated = { ...initial, entries: [live] };
      if (change === 'proven remap') {
        harness.refresh(updated, [{ id: original.id, from: original.entryIdentity, to: live.entryIdentity }]);
      } else if (change === 'after refresh') {
        harness.refresh(updated);
      } else if (change === 'owner replacement') {
        harness.replaceOwnerRemotely();
      } else if (change !== 'after response') {
        harness.saveRemotely(updated);
      }

      await act(async () => resolve({ content: 'generated from original, LATEST KEY' }));
      if (change === 'after response') harness.saveRemotely(updated);
      await act(() => vi.advanceTimersByTimeAsync(500));
      harness.refresh();

      expect(harness.savedBook()?.entries).toEqual([continuous ? { ...live, keys: ['latest key', 'generated from original'] } : live]);
      expect(screen.queryByRole('alert')).toBeNull();
      if (!continuous) expect(harness.write).not.toHaveBeenCalled();
    },
  );

  it.each(['before body flush', 'after body flush'] as const)(
    'generates from the replacement body and reviews the detached draft (%s)', async order => {
      vi.useFakeTimers();
      const original = { ...book().entries[0], entryIdentity: 'original' };
      const initial = { ...book(), entries: [original] };
      const harness = renderEmbeddedEditor(initial);
      const inference = vi.spyOn(AIService.prototype, 'instructText')
        .mockImplementation(async content => ({ content: `Generated from ${content}` }));
      const detachedBody = 'Detached body';
      act(() => editorOptions.onImmediateChange?.(detachedBody, 'local'));
      const replacement = { ...original, entryIdentity: 'replacement', keys: ['replacement key'], content: 'Replacement body' };
      harness.refresh({ ...initial, entries: [replacement] });

      const flush = () => act(() => { void editorOptions.onPersistChange?.(detachedBody); });
      if (order === 'after body flush') flush();
      expect.soft(editorOptions.value).toBe(replacement.content);
      await act(async () => { fireEvent.click(screen.getByTitle('Generate trigger keys with AI')); });
      if (order === 'before body flush') flush();
      await act(() => vi.advanceTimersByTimeAsync(500));

      expect.soft(inference).toHaveBeenCalledWith(replacement.content, expect.any(String), expect.any(Array));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep saved values' })); });
      expect(harness.savedBook()?.entries).toEqual([{ ...replacement, keys: ['replacement key', 'Generated from Replacement body'] }]);
    },
  );

  it.each([
    ['same row', 'before body flush'], ['same row', 'after body flush'],
    ['proven remap', 'before body flush'], ['proven remap', 'after body flush'],
  ] as const)(
    'generates from the pending body of a refreshed %s (%s)', async (continuity, order) => {
      vi.useFakeTimers();
      const original = { ...book().entries[0], entryIdentity: 'original' };
      const initial = { ...book(), entries: [original] };
      const harness = renderEmbeddedEditor(initial);
      const inference = vi.spyOn(AIService.prototype, 'instructText').mockResolvedValue({ content: 'generated key' });
      const pendingBody = 'Pending body';
      act(() => editorOptions.onImmediateChange?.(pendingBody, 'local'));
      const current = { ...original, keys: ['current key'], entryIdentity: continuity === 'proven remap' ? 'aligned' : original.entryIdentity };
      harness.refresh({ ...initial, entries: [current] }, continuity === 'proven remap'
        ? [{ id: original.id, from: original.entryIdentity, to: current.entryIdentity }]
        : undefined);

      const flush = () => act(() => { void editorOptions.onPersistChange?.(pendingBody); });
      if (order === 'after body flush') flush();
      await act(async () => { fireEvent.click(screen.getByTitle('Generate trigger keys with AI')); });
      if (order === 'before body flush') flush();
      expect(editorOptions.value).toBe(pendingBody);
      await act(() => vi.advanceTimersByTimeAsync(500));

      expect(inference).toHaveBeenCalledWith(pendingBody, expect.any(String), expect.any(Array));
      expect(harness.savedBook()?.entries).toEqual([{ ...current, content: pendingBody, keys: ['current key', 'generated key'] }]);
      expect(screen.queryByRole('alert')).toBeNull();
    },
  );

  it.each([
    ['Delete', 'proven'], ['Duplicate', 'proven'],
    ['Delete', 'ambiguous'], ['Duplicate', 'ambiguous'],
    ['Delete', 'replaced'], ['Duplicate', 'replaced'],
  ] as const)('checks a captured %s against the refreshed %s row', async (action, continuity) => {
    vi.useFakeTimers();
    const original = { ...book().entries[0], entryIdentity: 'original' };
    const initial = { ...book(), entries: [original] };
    const harness = renderEmbeddedEditor(initial);
    fireEvent.click(screen.getAllByRole('button', { name: `${action} entry` })[0]);
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    const current = { ...original, entryIdentity: 'aligned',
      ...(continuity === 'replaced' && { entryIdentity: 'replacement', content: 'Replacement' }) };
    const refreshed = { ...initial, entries: [current] };
    harness.refresh(refreshed, continuity === 'ambiguous' ? undefined : [{ id: 0, from: 'original', to: 'aligned' }]);
    const expired = () => screen.queryByText('The lorebook entry changed. Open the action again to confirm.');
    if (continuity !== 'proven') {
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(expired()).toBeTruthy();
      expect(harness.savedBook()).toEqual(refreshed);
      expect(harness.write).not.toHaveBeenCalled();
      return;
    }
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: action }));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(harness.savedBook()?.entries).toEqual(action === 'Delete' ? [] : [
      current, { ...current, id: 1, entryIdentity: expect.any(String) },
    ]);
    expect(expired()).toBeNull();
  });

  it.each([
    ['saved', false], ['draft', false], ['saved', true], ['draft', true],
  ] as const)('recovers an expired duplicate during the %s review choice (surviving conflict: %s)', async (choice, overlap) => {
    vi.useFakeTimers();
    const original = { ...book().entries[0], entryIdentity: 'source' };
    const initial = { ...book(), entries: [original], token_budget: 64 };
    const harness = renderEmbeddedEditor(initial);
    const openDuplicate = () => fireEvent.click(screen.getAllByRole('button', { name: 'Duplicate entry' })[0]);
    const confirm = () => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Duplicate' }));
    const choose = async () => act(async () => { fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })); });
    openDuplicate();
    confirm();
    fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
    const key = screen.getByRole('textbox', { name: 'Primary keys' });
    act(() => key.focus());
    fireEvent.change(key, { target: { value: 'expired duplicate key' } });
    fireEvent.blur(key);
    fireEvent.click(screen.getByRole('button', { name: /Lorebook.*Settings/ }));
    const [, budget] = screen.getAllByRole('spinbutton');
    fireEvent.change(budget, { target: { value: '128' } });
    const collision = { ...createBlankLorebookEntry(1), entryIdentity: 'collision', content: 'Competing entry' };
    harness.saveRemotely({ ...initial, entries: [original, collision] });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(screen.getByRole('alert').textContent).toContain('Entry #1');
    expect(harness.write).not.toHaveBeenCalled();

    const replacement = { ...original, entryIdentity: 'replacement', content: 'Replacement source' };
    const changedCollision = { ...collision, content: 'Changed competing entry' };
    const current = { ...initial, token_budget: overlap ? 96 : 64, entries: [replacement, changedCollision] };
    harness.saveRemotely(current);
    await choose();
    if (overlap) {
      expect(harness.savedBook()).toEqual(current);
      expect(screen.getByRole('alert').textContent).toContain('Token Budget');
      expect(screen.getByRole('alert').textContent).not.toContain('Entry #1');
      await choose();
    }
    expect(screen.queryByRole('button', { name: 'Keep saved values' })).toBeNull();
    const expected = { ...current, token_budget: overlap && choice === 'saved' ? 96 : 128 };
    expect(harness.savedBook()).toEqual(expected);
    harness.refresh();
    openDuplicate();
    confirm();
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(harness.savedBook()?.entries).toEqual(expect.arrayContaining([
      replacement, changedCollision, expect.objectContaining({ id: 2, content: replacement.content, entryIdentity: expect.any(String) }),
    ]));
  });

  it.each([
    ['saved', 'modified'], ['draft', 'modified'], ['saved', 'deleted'], ['draft', 'deleted'],
    ['draft', 'previously matching'],
  ])('renews a colliding add prompt before accepting the %s choice for a %s entry', async (choice, change) => {
    vi.useFakeTimers();
    const initial = book();
    const harness = renderEmbeddedEditor(initial);
    fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
    const input = screen.getByRole('textbox', { name: 'Primary keys' });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'draft key' } });
    const savedEntry = { ...createBlankLorebookEntry(3), ...(change === 'previously matching'
      ? { keys: ['draft key'] } : { content: 'Saved entry' }) };
    const remote = { ...initial, entries: [...initial.entries, savedEntry] };
    harness.refresh(remote);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(screen.getByRole('alert').textContent).toContain('Entry #3');
    expect(harness.write).not.toHaveBeenCalled();

    const changedEntry = { ...savedEntry, comment: 'New saved title' };
    const current = { ...remote, entries: change === 'deleted' ? initial.entries : [...initial.entries, changedEntry] };
    harness.saveRemotely(current);
    const choose = async () => act(async () => { fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })); });
    await choose();
    expect(harness.write).not.toHaveBeenCalled();
    expect(harness.savedBook()).toEqual(current);
    expect(screen.getByRole('alert').textContent).toContain('Entry #3');

    const disjoint = { ...current, token_budget: 128, entries: [{ ...initial.entries[0], content: 'Disjoint edit' }, ...current.entries.slice(1)] };
    harness.refresh(disjoint);
    await choose();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(harness.savedBook()).toEqual(choice === 'saved' ? disjoint : {
      ...disjoint, entries: [...disjoint.entries.filter(entry => entry.id !== 3), {
        ...createBlankLorebookEntry(3), keys: ['draft key'], entryIdentity: expect.any(String),
      }],
    });
  });

  it.each([
    ['saved', 'debouncing'], ['draft', 'debouncing'], ['saved', 'claimed'], ['draft', 'claimed'],
    ['saved', 'buffered'], ['draft', 'buffered'],
  ] as const)('keeps the %s entry when a key edit follows the colliding add (%s)', async (choice, stage) => {
    vi.useFakeTimers();
    const initial = book();
    let releaseAdd!: () => void;
    const add = new Promise<void>(resolve => { releaseAdd = resolve; });
    const harness = renderEmbeddedEditor(initial);
    const read = vi.mocked(characterDb.getCharacter);
    const readCard = read.getMockImplementation()!;
    read.mockImplementationOnce(async id => {
      await add;
      return readCard(id);
    });
    fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
    await act(() => vi.advanceTimersByTimeAsync(500));
    const input = screen.getByRole('textbox', { name: 'Primary keys' });
    act(() => input.focus());
    fireEvent.change(input, { target: { value: 'draft key' } });
    if (stage !== 'buffered') fireEvent.blur(input);
    fireEvent.click(screen.getByRole('button', { name: /Lorebook.*Settings/ }));
    const [, budget] = screen.getAllByRole('spinbutton');
    fireEvent.change(budget, { target: { value: '128' } });
    const savedEntry = { ...createBlankLorebookEntry(3), content: 'Saved entry' };
    harness.refresh({ ...initial, entries: [...initial.entries, savedEntry] });
    const flush = stage === 'claimed' ? expect(harness.flush()).rejects.toMatchObject({ name: 'EmbeddedDraftConflict' }) : undefined;
    await act(async () => { releaseAdd(); await flush; });

    expect(harness.write).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Entry #3');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })); });
    const expected = choice === 'saved' ? savedEntry : {
      ...createBlankLorebookEntry(3), keys: ['draft key'], entryIdentity: expect.any(String),
    };
    expect(harness.savedBook()?.entries[3]).toEqual(expected);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(harness.savedBook()?.entries[3]).toEqual(expected);
    expect(harness.savedBook()?.token_budget).toBe(128);
    if (stage === 'buffered') {
      await act(async () => { flushLorebookDraft(); await harness.flush(); });
      expect(harness.savedBook()?.entries[3]).toEqual(expected);
    }
  });

  it('flushes the edits it claimed while a later edit restarts the debounce', async () => {
    vi.useFakeTimers();
    let releaseFirst!: () => void;
    const first = new Promise<void>(resolve => { releaseFirst = resolve; });
    const harness = renderEmbeddedEditor({ ...book(), scan_depth: 2 }, vi.fn().mockReturnValueOnce(first));
    fireEvent.click(screen.getByRole('button', { name: /Lorebook.*Settings/ }));
    const [depth, budget] = screen.getAllByRole('spinbutton');
    fireEvent.change(depth, { target: { value: '1' } });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(harness.write).toHaveBeenCalledTimes(1);
    fireEvent.change(depth, { target: { value: '2' } });

    const flush = harness.flush();
    fireEvent.change(budget, { target: { value: '128' } });
    await act(async () => releaseFirst());
    const flushed = (await flush)?.data.characterBook;
    expect(flushed?.scan_depth).toBe(2);
    expect(flushed?.token_budget).toBeUndefined();
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(harness.savedBook()).toMatchObject({ scan_depth: 2, token_budget: 128 });
  });

  it.each([
    { field: 'probability', index: 2, input: '150', expected: 100, flush: false },
    { field: 'depth', index: 1, input: '-8', expected: 0, flush: true },
    { field: 'insertion_order', index: 0, input: '', expected: 0, flush: true },
  ] as const)('keeps a buffered $field edit on the card after a remote relink', async ({ field, index, input, expected, flush }) => {
    const initialBook = book();
    Object.assign(initialBook.entries[0], { probability: 50, position: 'at_depth', depth: 4, insertion_order: 10 });
    const card: Character = {
      id: 'card', name: 'Card', createdAt: 'created', updatedAt: 'created', version: 1,
      imageData: '', thumbnailData: '',
      data: { spec: {} as Character['data']['spec'], characterBook: initialBook, extensions: {} },
    };
    const original: VaultLorebook = {
      id: 'original', name: initialBook.name!, description: '', book: initialBook,
      tags: [], createdAt: 'created', updatedAt: 'created', version: 1,
    };
    const replacement = { ...original, id: 'replacement' };
    const peer = { ...card, id: 'peer' };
    const cards = new Map([[card.id, card], [peer.id, peer]]);
    const vaults = new Map([[original.id, original], [replacement.id, replacement]]);
    const links = new Map<string, CharacterLorebookAttachments>([
      [card.id, { characterId: card.id, lorebookIds: [original.id], attachmentId: 'first', updatedAt: 'first' }],
      [peer.id, { characterId: peer.id, lorebookIds: [replacement.id], attachmentId: 'peer', updatedAt: 'first' }],
    ]);
    vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
      Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
    vi.spyOn(characterDb, 'getCharacter').mockImplementation(async id => cards.get(id));
    vi.spyOn(characterDb, 'getLorebook').mockImplementation(async id => vaults.get(id));
    vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockImplementation(async id => links.get(id));
    vi.spyOn(characterDb.characterLorebookAttachments, 'put').mockImplementation(link => {
      links.set(link.characterId, link);
      return Dexie.Promise.resolve(link.characterId);
    });
    vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockImplementation(async id =>
      [...links.values()].filter(link => link.lorebookIds.includes(id)).map(link => link.characterId));
    vi.spyOn(characterDb, 'updateCharacter').mockImplementation(async (id, update) => {
      const previous = cards.get(id)!;
      const next = { ...previous, data: { ...previous.data, ...update.data }, embeddedBookRevision: (previous.embeddedBookRevision ?? 0) + 1 };
      cards.set(id, next);
      return next;
    });
    vi.spyOn(characterDb, 'updateLorebook').mockImplementation(async (id, update) => {
      const next = { ...vaults.get(id)!, ...update, updatedAt: 'saved' };
      vaults.set(id, next);
      return next;
    });
    vi.spyOn(characterDb, 'updateCharacterEmbeddedBook').mockImplementation(async (id, updated) => {
      await characterDb.updateCharacter(id, { data: { characterBook: updated } });
      return true;
    });

    const currentDraftBase = (): EmbeddedDraftBase => ({ attachment: lorebookAttachmentIdentity(links.get(card.id)) });
    let pending: Promise<unknown> | undefined;
    const onChange = (updated: CharacterBook, base = currentDraftBase()) => {
      pending = lorebookAttachmentService.saveCharacterForLinkedSync(card.id, { data: { characterBook: updated } }, base)
        .then(({ sync }) => lorebookAttachmentService.syncSavedEmbedded(sync));
    };
    const editor = () => (
      <LorebookEditor
        lorebook={initialBook}
        onChange={onChange}
        draftBase={currentDraftBase()}
        setSelectedText={() => undefined}
        contextSectionIds={[]}
        aiConfig={{} as AIConfig}
        samplerSettings={{} as SamplerSettings}
        promptSettings={{} as PromptSettings}
        getContextContent={() => []}
        activeSection="lorebook"
      />
    );
    const { rerender } = render(editor());
    fireEvent.click(screen.getByRole('button', { name: 'Entry options' }));
    const number = screen.getAllByRole('spinbutton')[index];
    fireEvent.focus(number);
    fireEvent.change(number, { target: { value: input } });
    expect(pending).toBeUndefined();

    links.set(card.id, { characterId: card.id, lorebookIds: [replacement.id], attachmentId: 'second', updatedAt: 'second' });
    rerender(editor());
    if (flush) act(flushLorebookDraft);
    else {
      fireEvent.change(number, { target: { value: '200' } });
      fireEvent.blur(number);
    }
    await pending;

    expect(cards.get(card.id)?.data.characterBook?.entries[0][field]).toBe(expected);
    expect(vaults.get(original.id)?.book).toEqual(initialBook);
    expect(vaults.get(replacement.id)?.book).toEqual(initialBook);
    expect(cards.get(peer.id)?.data.characterBook).toEqual(initialBook);
  });
});

it.each([
  ['Keep saved values', false], ['Keep draft values', false],
  ['Keep saved values', true], ['Keep draft values', true],
] as const)('resolves an embedded manual body conflict with %s (expired AI Accept: %s)', async (choice, accept) => {
  const initial = book();
  const row = initial.entries[0];
  const harness = renderEmbeddedEditor(initial, undefined, initial);
  const suffix = ' plus manual draft';
  const local = row.content + suffix;
  const changes = ChangeSet.of({ from: row.content.length, insert: suffix }, row.content.length);
  act(() => editorOptions.onImmediateChange?.(local, 'local', undefined, changes));
  const remoteBody = 'Independent prefix. ' + row.content;
  const owner = vi.mocked(useCharacterContext)().currentCharacter!;
  await characterDb.updateCharacter(owner.id, { data: { characterBook: {
    ...initial, entries: [{ ...row, content: remoteBody }, ...initial.entries.slice(1)],
  } } });
  if (!accept && choice === 'Keep draft values') harness.refresh();
  let edited = local;
  if (accept) {
    const selection = { from: 0, to: row.content.length, text: row.content, insert: 'AI replacement' };
    edited = selection.insert + suffix;
    act(() => editorOptions.onImmediateChange?.(edited, 'local', undefined, ChangeSet.of(selection, local.length), selection));
  }
  await act(async () => {
    void harness.editFields({ data: { spec: { ...owner.data.spec, description: 'Other queued edit' } } }).catch(() => undefined);
    void editorOptions.onPersistChange?.(edited);
    await harness.flush().catch(() => undefined);
  });

  expect(harness.savedBook()?.entries[0].content).toBe(remoteBody);
  expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Unsaved lorebook body' })).value).toBe(local);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: choice })));
  await act(async () => { await harness.flush(); });
  expect(harness.savedBook()?.entries[0].content).toBe(choice === 'Keep draft values' ? local : remoteBody);
  expect(harness.savedCharacter().data.spec.description).toBe('Other queued edit');
});

it.each(['Keep saved values', 'Keep draft values'] as const)('keeps the expired proposal out of replacement-row recovery (%s)', async choice => {
  vi.useFakeTimers();
  const source = book();
  const row = { ...source.entries[0], entryIdentity: 'original' };
  const initial = { ...source, entries: [row, ...source.entries.slice(1)] };
  const replacementRow = { ...row, entryIdentity: 'replaced', content: 'New row content' };
  const harness = renderEmbeddedEditor(initial, undefined, initial);
  const suffix = ' plus manual draft';
  const local = row.content + suffix;
  const bodyChange = ChangeSet.of({ from: row.content.length, insert: suffix }, row.content.length);
  act(() => editorOptions.onImmediateChange?.(local, 'local', undefined, bodyChange));
  const owner = vi.mocked(useCharacterContext)().currentCharacter!;
  await characterDb.updateCharacter(owner.id, { data: { characterBook: {
    ...initial, entries: [replacementRow, ...initial.entries.slice(1)],
  } } });
  const selection = { from: 0, to: row.content.length, text: row.content, insert: 'Expired AI replacement' };
  const edited = selection.insert + suffix;
  act(() => editorOptions.onImmediateChange?.(edited, 'local', undefined, ChangeSet.of(selection, local.length), selection));
  await act(async () => {
    void editorOptions.onPersistChange?.(edited);
    await harness.flush().catch(() => undefined);
  });
  expect(harness.savedBook()?.entries[0].content).toBe(replacementRow.content);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Unsaved lorebook body' }).value).toBe(local);
  const restore = choice === 'Keep draft values' && screen.queryByRole('button', { name: 'Restore draft as new entry' });
  await act(async () => fireEvent.click(restore || screen.getByRole('button', { name: choice })));
  await act(async () => { await harness.flush(); });
  const entries = harness.savedBook()!.entries;
  expect(entries.find(entry => entry.id === row.id)).toEqual(replacementRow);
  expect(entries.some(entry => entry.content.includes(selection.insert))).toBe(false);
  const recovered = entries.find(entry => entry.content === local);
  if (choice === 'Keep draft values') {
    expect(recovered?.id).not.toBe(row.id);
    expect(recovered?.entryIdentity).toEqual(expect.any(String));
    expect(recovered?.entryIdentity).not.toBe(row.entryIdentity);
  } else {
    expect(recovered).toBeUndefined();
  }
});

it.each([
  ['missing', 'draft', false, 0], ['missing', 'draft', true, 0], ['missing', 'draft', false, 7],
  ['missing', 'saved', false, 0], ['missing', 'saved', true, 0],
  ['missing', 'no collision', false, 0], ['missing', 'no collision', true, 0],
  ['empty', 'draft', false, 0], ['empty', 'draft', true, 0], ['empty', 'saved', true, 0],
] as const)('keeps the first book and its confirmed copy (%s book, %s, in-flight: %s, competing ID: %i)', async (start, choice, split, remoteId) => {
  vi.useFakeTimers();
  const empty = { ...book(), entries: [] };
  const harness = renderEmbeddedEditor(start === 'missing' ? undefined : empty);
  const owner = harness.savedCharacter();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = vi.fn();
  if (split) {
    const save = lorebookAttachmentService.saveCharacterForLinkedSync.bind(lorebookAttachmentService);
    vi.spyOn(lorebookAttachmentService, 'saveCharacterForLinkedSync').mockImplementationOnce(async (...args) => {
      started();
      await gate;
      return save(...args);
    });
  }
  fireEvent.click(screen.getByText('New Entry').closest('button')!);
  if (split) {
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(started).toHaveBeenCalledOnce();
  }
  const append = (before: string, insert: string) => act(async () => {
    editorOptions.onImmediateChange?.(before + insert, 'local', undefined, ChangeSet.of({ from: before.length, insert }, before.length));
    void editorOptions.onPersistChange?.(before + insert);
  });
  const original = 'Local source';
  await append('', original);
  fireEvent.click(screen.getAllByRole('button', { name: 'Duplicate entry' }).at(-1)!);
  await act(async () => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Duplicate' })));
  expect(screen.getByTitle('#1')).toBeTruthy();
  await append(original, ' edited copy');

  const remote = { ...createBlankLorebookEntry(remoteId), entryIdentity: 'remote-first-row', content: 'Competing first entry' };
  if (choice !== 'no collision') {
    const competing = { ...empty, entries: [remote] };
    const base = captureEmbeddedDraftBase(owner, undefined);
    await lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, { data: { characterBook: competing } },
      { ...base, edits: [diffEmbeddedBook(base.book, competing)!] });
  }
  if (split) await act(async () => release());
  else await act(async () => { await harness.flush().catch(() => undefined); });
  if (choice !== 'no collision') {
    await act(async () => fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })));
  }
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { await harness.flush(); });
  expect(harness.savedBook()?.entries.map(row => [row.id, row.content])).toEqual(choice === 'saved'
    ? [[remoteId, remote.content]] : [[0, original], [1, original + ' edited copy']]);
});

it.each(['no conflict', 'keep saved keys', 'keep draft keys', 'body changes during review'] as const)('keeps an accepted edit while reviewing unrelated keys (%s)', async choice => {
  vi.useFakeTimers();
  const initial = book();
  const [first, second] = initial.entries;
  const harness = renderEmbeddedEditor(initial, undefined, initial);
  const owner = harness.savedCharacter();
  fireEvent.click(screen.getByText('Entry B'));
  const keyInput = screen.getByRole('textbox', { name: 'Primary keys' });
  fireEvent.focus(keyInput);
  fireEvent.change(keyInput, { target: { value: 'local key' } });
  fireEvent.blur(keyInput);
  fireEvent.click(screen.getByText('Entry A'));

  if (choice !== 'no conflict') {
    await lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, {
      data: { characterBook: { ...initial, entries: [first, { ...second, keys: ['remote key'] }, ...initial.entries.slice(2)] } },
    });
  }

  const suffix = ' + manual';
  const buffered = ChangeSet.of({ from: first.content.length, insert: suffix }, first.content.length);
  const local = first.content + suffix;
  act(() => editorOptions.onImmediateChange?.(local, 'local', undefined, buffered));
  const selection = { from: 0, to: first.content.length, text: first.content, insert: 'Accepted AI body' };
  const accepted = selection.insert + suffix;
  act(() => editorOptions.onImmediateChange?.(accepted, 'local', undefined, ChangeSet.of(selection, local.length), selection));
  await act(async () => {
    void editorOptions.onPersistChange?.(accepted);
    await harness.flush().catch(() => undefined);
  });

  if (choice !== 'no conflict') {
    expect(harness.savedBook()?.entries[1].keys).toEqual(['remote key']);
    if (choice === 'body changes during review') {
      const current = harness.savedBook()!;
      await lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, {
        data: { characterBook: { ...current, entries: [{ ...current.entries[0], content: 'Competing body.' }, ...current.entries.slice(1)] } },
      });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Keep saved values' })));
      expect(harness.savedBook()?.entries[0].content).toBe('Competing body.');
      expect(screen.getByRole('button', { name: 'Keep saved values' })).toBeTruthy();
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Keep saved values' })));
      await act(async () => { await harness.flush(); });
      expect(harness.savedBook()?.entries[0].content).toBe('Competing body.');
      expect(harness.savedBook()?.entries[1].keys).toEqual(['remote key']);
      return;
    }
    await act(async () => fireEvent.click(screen.getByRole('button', {
      name: choice === 'keep saved keys' ? 'Keep saved values' : 'Keep draft values',
    })));
    await act(async () => { await harness.flush(); });
  }

  expect(harness.savedBook()?.entries[1].keys).toEqual([choice === 'keep saved keys' ? 'remote key' : 'local key']);
  expect(harness.savedBook()?.entries[0].content).toBe(accepted);
});

it.each([
  ['Keep saved values', true], ['Keep draft values', true],
  ['Keep saved values', false], ['Keep draft values', false],
] as const)('resolves embedded manual review while another row is duplicated (%s, %s)', async (choice, copyRow) => {
  vi.useFakeTimers();
  const initial = { ...book(), entries: book().entries.map(row => ({ ...row, entryIdentity: `original-${row.id}` })) };
  const [first, second] = initial.entries;
  const harness = renderEmbeddedEditor(initial, undefined, initial);
  const local = first.content + ' + local body';
  const remote = 'Independent body from another editor';
  const change = ChangeSet.of({ from: first.content.length, insert: ' + local body' }, first.content.length);
  act(() => editorOptions.onImmediateChange?.(local, 'local', undefined, change));
  act(() => { void editorOptions.onPersistChange?.(local); });

  fireEvent.click(screen.getByText('Entry B'));
  if (copyRow) {
    const duplicate = screen.getAllByRole('button', { name: 'Duplicate entry' }).at(-1)!;
    fireEvent.click(duplicate);
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Duplicate' }));
  }

  await characterDb.updateCharacter(harness.savedCharacter().id, {
    data: { characterBook: { ...initial, entries: [{ ...first, content: remote }, ...initial.entries.slice(1)] } },
  });
  await act(async () => { await harness.flush().catch(() => undefined); });
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Unsaved lorebook body' }).value).toBe(local);
  expect(harness.savedBook()!.entries).toHaveLength(initial.entries.length);

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: choice })); });
  expect(screen.queryByRole('button', { name: choice })).toBeNull();
  await act(async () => { await harness.flush(); });
  const durable = harness.savedBook()!.entries;
  expect(durable[0].content).toBe(choice === 'Keep draft values' ? local : remote);
  const added = durable.find(row => row.id === 3);
  if (copyRow) expect(added).toMatchObject({ content: second.content, comment: second.comment });
  else expect(added).toBeUndefined();
});

it.each([
  ['Keep saved values', 'keys'], ['Keep draft values', 'keys'],
  ['Keep saved values', 'none'], ['Keep draft values', 'none'],
  ['Keep saved values', 'body then keys'], ['Keep draft values', 'body then keys'],
  ['Keep saved values', 'keys then body'], ['Keep draft values', 'keys then body'],
] as const)('preserves a verified AI merge when resolving a colliding add (%s, follow-up: %s)', async (choice, followup) => {
  vi.useFakeTimers();
  const initial = { ...book(), entries: book().entries.map(row => ({ ...row, entryIdentity: `stable-${row.id}` })) };
  const [first] = initial.entries;
  const harness = renderEmbeddedEditor(initial, undefined, initial);
  const owner = harness.savedCharacter();
  const remotePrefix = 'Exact prefix. ';
  const savedRow = { ...createBlankLorebookEntry(3), entryIdentity: 'competing-row', content: 'Competing entry' };
  const selection = { from: 0, to: 'Short'.length, text: 'Short', insert: 'Expanded' };
  const local = 'Expanded.';

  act(() => editorOptions.onImmediateChange?.(local, 'local', undefined, ChangeSet.of(selection, first.content.length), selection));
  act(() => { void editorOptions.onPersistChange?.(local); });
  fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));

  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const read = vi.mocked(characterDb.getCharacter);
  const get = read.getMockImplementation()!;
  const blocked = vi.fn();
  read.mockImplementationOnce(async id => {
    blocked();
    await gate;
    return get(id);
  });
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(blocked).toHaveBeenCalledOnce();

  const queuedBody = 'queued new entry body';
  const stageBody = async () => {
    act(() => editorOptions.onImmediateChange?.(queuedBody, 'local', undefined, ChangeSet.of({ from: 0, insert: queuedBody }, 0)));
    await act(() => vi.advanceTimersByTimeAsync(250));
    act(() => { void editorOptions.onPersistChange?.(queuedBody); });
  };
  if (followup === 'body then keys') await stageBody();
  if (followup !== 'none') {
    const keys = screen.getByRole('textbox', { name: 'Primary keys' });
    act(() => keys.focus());
    fireEvent.change(keys, { target: { value: 'queued draft key' } });
    fireEvent.blur(keys);
  }
  if (followup === 'keys then body') await stageBody();

  const remote = { ...initial, entries: [{ ...first, content: remotePrefix + first.content }, ...initial.entries.slice(1), savedRow] };
  const range = ChangeSet.of({ from: 0, insert: remotePrefix }, first.content.length);
  const remoteEdit = diffEmbeddedBook(initial, remote, new Map([[first.id, range]]))!;
  const base = captureEmbeddedDraftBase(owner, lorebookAttachmentIdentity(await characterDb.getCharacterLorebookAttachments(owner.id)));
  await lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, { data: { characterBook: remote } }, { ...base, edits: [remoteEdit] });
  await act(async () => release());
  expect(screen.getByRole('alert').textContent).toContain('Entry #3');
  expect(screen.getByRole('alert').textContent).not.toContain('Entry #0');

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: choice })); });
  expect(harness.savedBook()?.entries[0].content).toBe(remotePrefix + local);
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { await harness.flush(); });
  expect(harness.savedBook()?.entries).toHaveLength(initial.entries.length + 1);
  const added = harness.savedBook()?.entries.find(row => row.id === 3);
  if (choice === 'Keep saved values') expect(added).toEqual(savedRow);
  else {
    if (followup !== 'none') expect(added?.keys).toEqual(['queued draft key']);
    expect(added?.content).toBe(followup.includes('body') ? queuedBody : '');
  }
});

it.each([
  ['Keep saved values', 1, false], ['Keep draft values', 1, false],
  ['Keep saved values', 2, false], ['Keep draft values', 2, false],
  ['Keep saved values', 2, true], ['Keep draft values', 2, true],
] as const)('resolves %s after %i staged body edits (new write during review: %s)', async (choice, count, changedDuringReview) => {
  vi.useFakeTimers();
  const initial = { ...book(), entries: book().entries.map(row => ({ ...row, entryIdentity: `stable-${row.id}` })) };
  const [first] = initial.entries;
  const harness = renderEmbeddedEditor(initial, undefined, initial);
  let local = first.content;
  for (let edit = 1; edit <= count; edit++) {
    const insert = ` + edit ${edit}`;
    const change = ChangeSet.of({ from: local.length, insert }, local.length);
    local += insert;
    act(() => editorOptions.onImmediateChange?.(local, 'local', undefined, change));
    await act(() => vi.advanceTimersByTimeAsync(250));
    act(() => { void editorOptions.onPersistChange?.(local); });
  }
  let remote = 'Body from another editor';
  const saveRemote = () => characterDb.updateCharacter(harness.savedCharacter().id, {
    data: { characterBook: { ...initial, entries: [{ ...first, content: remote }, ...initial.entries.slice(1)] } },
  });
  await saveRemote();
  await act(async () => { await harness.flush().catch(() => undefined); });
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Unsaved lorebook body' }).value).toBe(local);
  const choose = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: choice })); });
  if (changedDuringReview) {
    remote = 'Newer body from another editor';
    await saveRemote();
    await choose();
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Saved lorebook body' }).value).toBe(remote);
    expect(harness.savedBook()?.entries[0].content).toBe(remote);
  }
  await choose();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { await harness.flush(); });
  expect(harness.savedBook()?.entries[0].content).toBe(choice === 'Keep draft values' ? local : remote);
});

it('recovers keys and body from a draft when the saved row was deleted', async () => {
  vi.useFakeTimers();
  const source = book();
  const first = { ...source.entries[0], entryIdentity: 'deleted-row' };
  const initial = { ...source, entries: [first, ...source.entries.slice(1)] };
  const harness = renderEmbeddedEditor(initial, undefined, initial);
  const suffix = ' plus local edit';
  const body = first.content + suffix;
  act(() => editorOptions.onImmediateChange?.(body, 'local', undefined, ChangeSet.of({ from: first.content.length, insert: suffix }, first.content.length)));
  act(() => { void editorOptions.onPersistChange?.(body); });
  const keys = screen.getByRole('textbox', { name: 'Primary keys' });
  act(() => keys.focus());
  fireEvent.change(keys, { target: { value: 'restored key' } });
  fireEvent.blur(keys);
  await characterDb.updateCharacter(harness.savedCharacter().id, {
    data: { characterBook: { ...initial, entries: initial.entries.slice(1) } },
  });
  await act(async () => { await harness.flush().catch(() => undefined); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Restore draft as new entry' })); });
  await act(async () => { await harness.flush(); });
  const recovered = harness.savedBook()!.entries.find(entry => entry.content === body);
  expect(recovered).toMatchObject({ keys: ['restored key'] });
  expect(recovered?.entryIdentity).not.toBe(first.entryIdentity);
});

it.each([
  ['draft', true, 'keys'], ['saved', true, 'keys'], ['draft', false, 'keys'],
  ['draft', true, 'body'], ['saved', true, 'body'], ['draft', false, 'body'],
] as const)('applies a %s choice with generated keys (collision: %s, follow-up: %s)', async (choice, collision, followup) => {
  vi.useFakeTimers();
  const source = book();
  const initial = { ...source, entries: source.entries.map(row => ({ ...row, entryIdentity: `row-${row.id}` })) };
  const harness = renderEmbeddedEditor(initial, undefined, initial);
  const inference = vi.spyOn(AIService.prototype, 'instructText').mockResolvedValue({ content: 'generated-key' });
  const competing = { ...createBlankLorebookEntry(3), entryIdentity: 'competing-new', content: 'Saved body', keys: ['saved-key'] };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
  if (followup === 'keys') {
    const read = vi.mocked(characterDb.getCharacter);
    const get = read.getMockImplementation()!;
    const waiting = vi.fn();
    read.mockImplementationOnce(async id => { waiting(); await gate; return get(id); });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(waiting).toHaveBeenCalledOnce();
  }

  let local = '';
  const typeBody = async (insert: string) => {
    const change = ChangeSet.of({ from: local.length, insert }, local.length);
    local += insert;
    act(() => editorOptions.onImmediateChange?.(local, 'local', undefined, change));
    await act(() => vi.advanceTimersByTimeAsync(250));
    act(() => { void editorOptions.onPersistChange?.(local); });
  };
  await typeBody('Initial draft');
  await act(async () => fireEvent.click(screen.getByTitle('Generate trigger keys with AI')));
  expect(inference).toHaveBeenCalledOnce();
  const keys = screen.getByRole<HTMLInputElement>('textbox', { name: 'Primary keys' });
  expect(keys.value).toBe('generated-key');
  if (followup === 'keys') {
    act(() => keys.focus());
    fireEvent.change(keys, { target: { value: 'manual-key' } });
    fireEvent.blur(keys);
  } else {
    await typeBody(' + follow-up');
  }

  if (collision) {
    await characterDb.updateCharacter(harness.savedCharacter().id, {
      data: { characterBook: { ...initial, entries: [...initial.entries, competing] } },
    });
  }
  if (followup === 'keys') await act(async () => release());
  else await act(async () => { await harness.flush().catch(() => undefined); });
  if (collision) {
    expect(screen.getByRole('alert').textContent).toContain('Entry #3');
    expect(screen.queryByRole('button', { name: 'Restore draft as new entry' })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })));
  }
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { await harness.flush(); });
  const rows = harness.savedBook()!.entries;
  expect(rows).toHaveLength(4);
  expect(rows.find(row => row.id === 3)).toMatchObject(choice === 'saved' ? competing : {
    content: local, keys: [followup === 'keys' ? 'manual-key' : 'generated-key'],
  });
});

it.each([
  ['draft', true, true, 'copy'], ['draft', true, false, 'copy'],
  ['saved', true, true, 'copy'], ['saved', true, false, 'copy'],
  ['draft', false, true, 'copy'], ['draft', false, false, 'copy'],
  ['draft', true, true, 'source'], ['draft', true, false, 'source'],
  ['draft', false, true, 'source'],
] as const)('keeps confirmation order with %s values (collision: %s, in-flight save: %s, later edit: %s)',
async (choice, collision, split, target) => {
  vi.useFakeTimers();
  const source = book();
  const initial = { ...source, entries: source.entries.map(row => ({ ...row, entryIdentity: `stable-${row.id}` })) };
  const harness = renderEmbeddedEditor(initial, undefined, initial);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  if (split) {
    const read = vi.mocked(characterDb.getCharacter);
    const get = read.getMockImplementation()!;
    const waiting = vi.fn();
    read.mockImplementationOnce(async id => { waiting(); await gate; return get(id); });
    fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(waiting).toHaveBeenCalledOnce();
  } else {
    fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
  }

  const typeBody = async (before: string, insert: string) => {
    const change = ChangeSet.of({ from: before.length, insert }, before.length);
    act(() => editorOptions.onImmediateChange?.(before + insert, 'local', undefined, change));
    await act(() => vi.advanceTimersByTimeAsync(250));
    act(() => { void editorOptions.onPersistChange?.(before + insert); });
  };
  const confirmedBody = target === 'copy' ? 'Body at confirmation' : '';
  if (confirmedBody) await typeBody('', confirmedBody);
  fireEvent.click(screen.getAllByRole('button', { name: 'Duplicate entry' }).at(-1)!);
  await act(async () => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Duplicate' })));
  expect(screen.getByTitle('#4')).toBeTruthy();
  if (target === 'source') fireEvent.click(screen.getByTitle('#3'));
  const suffix = ` Later edit to the ${target}`;
  await typeBody(confirmedBody, suffix);

  const remote = { ...createBlankLorebookEntry(3), entryIdentity: 'competing-row', content: 'Competing body' };
  if (collision) {
    await characterDb.updateCharacter(harness.savedCharacter().id, {
      data: { characterBook: { ...initial, entries: [...initial.entries, remote] } },
    });
  }
  if (split) await act(async () => release());
  else await act(async () => { await harness.flush().catch(() => undefined); });
  if (collision) {
    expect(screen.getByRole('alert').textContent).toContain('Entry #3');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: `Keep ${choice} values` })));
  }
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { await harness.flush(); });
  const rows = harness.savedBook()!.entries;
  if (choice === 'saved') {
    expect(rows.slice(initial.entries.length)).toEqual([remote]);
  } else {
    expect(rows.slice(initial.entries.length).map(row => [row.id, row.content])).toEqual([
      [3, confirmedBody + (target === 'source' ? suffix : '')],
      [4, confirmedBody + (target === 'copy' ? suffix : '')],
    ]);
  }
});
