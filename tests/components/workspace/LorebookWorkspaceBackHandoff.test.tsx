// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Dexie from 'dexie';
import { MemoryRouter } from 'react-router-dom';
import { EditorView } from '@codemirror/view';
import { createBlankLorebookEntry } from '../../../src/components/editor/lorebook/utils';
import { flushLorebookDraft } from '../../../src/components/editor/lorebook/draftFlush';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../../../src/App';
import { lorebookAttachmentService } from '../../../src/services/LorebookAttachmentService';
import { Blob as NodeBlob } from 'node:buffer';
import * as downloads from '../../../src/utils/downloadBlob';
import { customContextService } from '../../../src/services/CustomContextService';
import { emptyCharacterSpec } from '../../../src/agent/hosts/character/fields';
import { CharacterDatabase, characterDb, toLorebookListItem, toCharacterListItem } from '../../../src/db/CharacterDatabase';
import { createEmptyCharacterBook, EMPTY_CUSTOM_CONTEXT_META, DEFAULT_CHARACTER_VAULT_SETTINGS, type Character, type CharacterLorebookAttachments, type VaultLorebook } from '../../../src/db/characterTypes';
import { lorebookSnapshotService } from '../../../src/services/LorebookSnapshotService';

vi.mock('../../../src/agent', () => ({
  agentSessionService: { start: () => () => undefined },
  useAgentActivity: () => false,
  CharacterAgentChat: () => <textarea aria-label="Agent composer" />,
  LorebookAgentChat: () => <textarea aria-label="Lorebook Agent composer" />,
  useChatActivity: () => [],
}));

vi.mock('../../../src/components/ai/AIChatPanel', () => ({ AIChatPanel: () => <textarea aria-label="Orion composer" /> }));
vi.mock('../../../src/components/ai/ContextPanel', () => ({ ContextPanel: () => null }));
vi.mock('../../../src/components/editor/SectionEditor', () => ({ SectionEditor: () => <div data-testid="editor">Card editor</div> }));
vi.mock('../../../src/components/settings/CharacterSettingsPanel', () => ({ CharacterSettingsPanel: () => null }));
vi.mock('../../../src/components/history/CharacterHistoryModal', () => ({ CharacterHistoryModal: () => null }));
vi.mock('../../../src/components/editor/FindReplaceModal', () => ({ FindReplaceModal: () => null }));
vi.mock('../../../src/components/WelcomeTutorial', () => ({
  WelcomeTutorial: Object.assign(() => null, { isCompleted: () => true }),
}));
vi.mock('../../../src/components/StagingTesterNotes', () => ({ StagingTesterNotes: () => null }));
vi.mock('../../../src/pages/ImportPage', () => ({ ImportPage: () => <main>Import route</main> }));
vi.mock('../../../src/pages/ai-creation-studio/AICreationStudio', () => ({ AICreationStudio: () => null }));

const character: Character = {
  id: 'other-card', name: 'Other card', data: { spec: { ...emptyCharacterSpec(), name: 'Other card' } },
  imageData: '', thumbnailData: '', version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01',
};

beforeEach(() => {
  const settings = { ...DEFAULT_CHARACTER_VAULT_SETTINGS, id: 'app-settings' as const };
  vi.spyOn(characterDb, 'getAllCharacterListItems').mockResolvedValue([]);
  vi.spyOn(characterDb, 'getAllLorebookListItems').mockResolvedValue([]);
  vi.spyOn(characterDb, 'getSettings').mockResolvedValue(settings);
  vi.spyOn(characterDb, 'updateSettings').mockResolvedValue(settings);
  vi.spyOn(characterDb, 'updateLastOpened').mockResolvedValue('2026-01-02');
  vi.spyOn(characterDb, 'getCharacter').mockResolvedValue(character);
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

vi.mock('../../../src/components/workspace/LinkedCharactersMenu', () => ({ LinkedCharactersMenu: () => null }));
vi.mock('../../../src/utils/ephemeralToast', () => ({ showEphemeralToast: vi.fn() }));

const sourceRow = {
  ...createBlankLorebookEntry(0), entryIdentity: 'row-original', content: 'Body before edit', comment: 'A first entry',
};
const source: VaultLorebook = {
  id: 'source', name: 'Source book', book: { ...createEmptyCharacterBook('Internal title'), entries: [sourceRow] },
  tags: [], version: 1, createdAt: '2025-01-01', updatedAt: '2026-01-01',
};
const other: VaultLorebook = {
  ...source, id: 'other-book', name: 'Other book', createdAt: '2025-02-01',
  book: { ...source.book, entries: [{ ...sourceRow, entryIdentity: 'other-row', content: 'Different body' }] },
};
const titleInput = () => screen.queryByRole<HTMLInputElement>('textbox', { name: 'Lorebook name' });
let generation = 0;

async function openSource(wire?: (book: VaultLorebook) => void) {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const rect = document.createElement('div').getBoundingClientRect();
  Object.defineProperties(Range.prototype, {
    getBoundingClientRect: { configurable: true, value: () => rect },
    getClientRects: { configurable: true, value: () => [] },
  });
  const prefs = {
    ...DEFAULT_CHARACTER_VAULT_SETTINGS, id: 'app-settings' as const,
    ui: {
      ...DEFAULT_CHARACTER_VAULT_SETTINGS.ui,
      exportChecklist: false,
      spellcheck: { enabled: false, language: 'en', ignoredWords: [], customWords: [] },
    },
  };
  vi.mocked(characterDb.getSettings).mockResolvedValue(prefs);
  vi.spyOn(customContextService, 'getMeta').mockResolvedValue(EMPTY_CUSTOM_CONTEXT_META);
  vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockResolvedValue(undefined);
  vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);

  const createdAt = new Date(Date.UTC(2025, 0, ++generation)).toISOString();
  const records = new Map([{ ...source, createdAt }, other].map(book => [book.id, structuredClone(book)]));
  vi.mocked(characterDb.getAllLorebookListItems).mockImplementation(async () => [...records.values()].map(toLorebookListItem));
  localStorage.setItem('characterVaultActiveTab', 'lorebooks');
  vi.spyOn(characterDb, 'getLorebook').mockImplementation(async id => structuredClone(records.get(id)));
  vi.mocked(characterDb.transaction).mockImplementation((...args: unknown[]) => Dexie.Promise.resolve((async () => {
    const before = structuredClone(records);
    try {
      return await (args.at(-1) as () => Promise<unknown>)();
    } catch (error) {
      records.clear();
      for (const [id, book] of before) records.set(id, book);
      throw error;
    }
  })()));
  const database = Object.assign(Object.create(CharacterDatabase.prototype), {
    transaction: characterDb.transaction.bind(characterDb),
    lorebooks: {
      get: async (id: string) => structuredClone(records.get(id)),
      put: async (book: VaultLorebook) => { records.set(book.id, structuredClone(book)); },
    },
    lorebookListIndex: { put: vi.fn() },
  });
  vi.spyOn(characterDb, 'updateLorebook').mockImplementation(database.updateLorebook.bind(database));
  wire?.(records.get(source.id)!);
  const { container } = render(<MemoryRouter><App /></MemoryRouter>);
  const launch = await screen.findByRole('heading', { name: source.name });
  await clickButton(launch);
  await waitFor(() => expect(titleInput()?.value).toBe(source.name));
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  return { view, read: () => records.get(source.id)! };
}

async function clickButton(control: HTMLElement) {
  await act(async () => {
    fireEvent.mouseDown(control);
    control.focus();
    fireEvent.mouseUp(control);
    fireEvent.click(control);
  });
}

it('locks the standalone editor while Back waits for a linked sync', async () => {
  const { view, read } = await openSource();
  const sync = lorebookAttachmentService.writeDeferredVaultCopy.bind(lorebookAttachmentService);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const started = vi.fn();
  vi.spyOn(lorebookAttachmentService, 'writeDeferredVaultCopy').mockImplementationOnce(async copy => {
    started();
    await gate;
    return sync(copy);
  });
  const first = 'First saved correction';
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: first } });
    flushLorebookDraft();
  });
  await clickButton(screen.getByTitle('Back to vault'));
  await waitFor(() => expect(started).toHaveBeenCalledOnce());
  try {
    expect(view.dom.closest('[inert]')).toBeTruthy();
  } finally {
    await act(async () => resume());
  }
  expect(await screen.findByRole('heading', { name: source.name })).toBeTruthy();
  expect(read().book.entries[0].content).toBe(first);
});

it.each(['clean', 'on Back', 'before Back', 'after reload', 'retry after reload', 'export after reload'] as const)('downloads the linked card from the vault menu after the source edit (%s)', async when => {
  vi.stubGlobal('Blob', NodeBlob);
  let card!: Character;
  let link!: CharacterLorebookAttachments;
  const save = vi.spyOn(characterDb, 'updateCharacterEmbeddedBook').mockImplementation(async (_id, book) => {
    card = {
      ...card, embeddedBookRevision: (card.embeddedBookRevision ?? 0) + 1,
      data: { ...card.data, characterBook: structuredClone(book) },
    };
    return true;
  });
  if (when !== 'clean') save.mockRejectedValueOnce(new DOMException('Temporary failure', 'QuotaExceededError'));
  const { view, read } = await openSource(book => {
    card = {
      ...structuredClone(character), name: 'Linked card', embeddedBookRevision: 1,
      data: { ...character.data, spec: { ...character.data.spec, name: 'Linked card' }, characterBook: structuredClone(book.book) },
    };
    link = { characterId: card.id, lorebookIds: [book.id], attachmentId: 'attachment', updatedAt: 'linked' };
    vi.mocked(characterDb.getAllCharacterListItems).mockImplementation(async () => [toCharacterListItem(card)]);
    vi.mocked(characterDb.getCharacterIdsLinkedToLorebook).mockResolvedValue([card.id]);
    vi.spyOn(characterDb, 'getLinkedCharacterIdsByLorebook').mockResolvedValue({ [book.id]: [card.id] });
    vi.mocked(characterDb.getCharacter).mockImplementation(async () => structuredClone(card));
    vi.mocked(characterDb.getCharacterLorebookAttachments).mockImplementation(async () => structuredClone(link));
    vi.spyOn(characterDb.characterLorebookAttachments, 'put').mockImplementation(row => {
      link = structuredClone(row);
      return Dexie.Promise.resolve(row.characterId);
    });
  });
  const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  const expected = 'Full revised linked-card entry';
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: expected } });
    flushLorebookDraft();
  });
  expect(read().book.entries[0].content).toBe(expected);
  if (when === 'before Back') await waitFor(() => expect(save).toHaveBeenCalledOnce(), { timeout: 2500 });
  if (when === 'on Back') expect(save).not.toHaveBeenCalled();
  await clickButton(screen.getByTitle('Back to vault'));
  if (when !== 'clean') {
    expect(screen.queryByRole('button', { name: /^Characters/ })).toBeNull();
    expect(screen.getByText('Could not update linked characters.')).toBeTruthy();
    const retry = screen.getByRole('button', { name: 'Retry linked sync' });
    expect(card.data.characterBook?.entries[0].content).toBe(sourceRow.content);
    expect(link.pendingVaultSync).toBeTruthy();
    if (when.endsWith('reload')) {
      await act(async () => cleanup());
      localStorage.setItem('characterVaultActiveTab', 'lorebooks');
      if (when === 'retry after reload') save.mockRejectedValueOnce(new Error('Card storage still unavailable'));
      render(<MemoryRouter><App /></MemoryRouter>);
      if (when !== 'export after reload') {
        await clickButton(await screen.findByRole('heading', { name: source.name }));
        if (when === 'retry after reload') {
          const recovery = await screen.findByRole('button', { name: 'Retry linked sync' });
          await clickButton(recovery);
        }
      }
    } else {
      await clickButton(retry);
    }
    if (when !== 'export after reload') {
      expect(card.data.characterBook?.entries[0].content).toBe(expected);
      await clickButton(screen.getByTitle('Back to vault'));
    }
  }
  const characters = await screen.findByRole('button', { name: /^Characters/ });
  await clickButton(characters);
  const menu = await screen.findByRole('button', { name: /^Export Linked card$/i });
  await clickButton(menu);
  await clickButton(screen.getByRole('menuitem', { name: 'Export JSON' }));
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  const payload = JSON.parse(await download.mock.calls[0][0].text());
  const downloaded = payload.data.character_book.entries[0].content;
  expect(downloaded).toBe(expected);
  expect(link.pendingVaultSync).toBeUndefined();
});

it.each((['Scan Depth','Token Budget','Insertion Order','Probability %'] as const).flatMap(field=>[false,true].map(fail=>[field,fail] as const)))('persists or recovers the standalone %s change on Back (failure %s)',async(field,fail)=>{
  const {read}=await openSource();
  const inBook=field==='Token Budget'||field==='Scan Depth';
  await clickButton(screen.getByRole('button',{name:inBook?/Lorebook.*Settings/:/Entry options|^Options/i}));
  const label=screen.getByText(field,{exact:true});
  let el=label.parentElement;
  while(el&&!el.querySelector('input[type=number]')) el=el.parentElement;
  const input=el!.querySelector<HTMLInputElement>('input[type=number]')!;
  if(fail) vi.mocked(characterDb.updateLorebook).mockRejectedValueOnce(new DOMException(field+' unavailable','QuotaExceededError'));
  const desired=42;
  await act(async()=>{input.focus();fireEvent.change(input,{target:{value:String(desired)}});});
  expect(characterDb.updateLorebook).toHaveBeenCalled();
  await clickButton(screen.getByTitle('Back to vault'));
  const retry=screen.queryByRole('button',{name:'Retry lorebook save'});
  if(retry){await clickButton(retry);await clickButton(screen.getByTitle('Back to vault'));}
  const row=await screen.findByRole('heading',{name:source.name});
  await clickButton(row);
  await clickButton(screen.getByRole('button',{name:inBook?/Lorebook.*Settings/:/Entry options|^Options/i}));
  let current=screen.getByText(field,{exact:true}).parentElement;
  while(current&&!current.querySelector('input[type=number]')) current=current.parentElement;
  const reopened=current!.querySelector<HTMLInputElement>('input[type=number]')!.value;
  const saved=field==='Scan Depth'?read().book.scan_depth:field==='Token Budget'?read().book.token_budget:
    field==='Insertion Order'?read().book.entries[0].insertion_order:read().book.entries[0].probability;
  expect.soft(saved).toBe(desired);
  expect(reopened).toBe(String(desired));
});

it.each(['Export SillyTavern JSON', 'Export lorebook to JSON file'] as const)(
  'standalone export and Back proceed after durable delivery recovery (%s)', async exportTitle => {
    vi.stubGlobal('Blob', NodeBlob);
    let card!: Character;
    let link!: CharacterLorebookAttachments;
    const save = vi.spyOn(characterDb, 'updateCharacterEmbeddedBook').mockImplementation(async (_id, book) => {
      card = {
        ...card, embeddedBookRevision: (card.embeddedBookRevision ?? 0) + 1,
        data: { ...card.data, characterBook: structuredClone(book) },
      };
      return true;
    }).mockRejectedValueOnce(new DOMException('Temporary copy failure', 'QuotaExceededError'));
    const { view, read } = await openSource(book => {
      card = {
        ...structuredClone(character), name: 'Linked card', embeddedBookRevision: 1,
        data: { ...character.data, spec: { ...character.data.spec, name: 'Linked card' }, characterBook: structuredClone(book.book) },
      };
      link = { characterId: card.id, lorebookIds: [book.id], attachmentId: 'attachment', updatedAt: 'linked' };
      vi.mocked(characterDb.getAllCharacterListItems).mockImplementation(async () => [toCharacterListItem(card)]);
      vi.mocked(characterDb.getCharacterIdsLinkedToLorebook).mockResolvedValue([card.id]);
      vi.spyOn(characterDb, 'getLinkedCharacterIdsByLorebook').mockResolvedValue({ [book.id]: [card.id] });
      vi.mocked(characterDb.getCharacter).mockImplementation(async () => structuredClone(card));
      vi.mocked(characterDb.getCharacterLorebookAttachments).mockImplementation(async () => structuredClone(link));
      vi.spyOn(characterDb.characterLorebookAttachments, 'put').mockImplementation(row => {
        link = structuredClone(row);
        return Dexie.Promise.resolve(row.characterId);
      });
    });
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
    const body = 'Delivered after the failed first attempt';
    await act(async () => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: body } });
      flushLorebookDraft();
    });
    await clickButton(screen.getByTitle('Back to vault'));
    expect(read().book.entries[0].content).toBe(body);
    expect(card.data.characterBook?.entries[0].content).toBe(sourceRow.content);
    expect(link.pendingVaultSync).toBeTruthy();
    expect(save).toHaveBeenCalledOnce();
    expect(screen.getByRole('button', { name: 'Retry linked sync' })).toBeTruthy();
    await clickButton(screen.getByTitle(exportTitle));
    expect(download).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();

    await act(async () => { await lorebookAttachmentService.prepareVaultSource(source.id); });
    expect(card.data.characterBook?.entries[0].content).toBe(body);
    expect(link.pendingVaultSync).toBeUndefined();
    expect(save).toHaveBeenCalledTimes(2);
    await clickButton(screen.getByTitle(exportTitle));
    expect(download).toHaveBeenCalledOnce();
    expect(JSON.parse(await download.mock.lastCall![0].text()).entries['0'].content).toBe(body);
    expect(screen.queryByRole('button', { name: 'Retry linked sync' })).toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
    await clickButton(screen.getByTitle('Back to vault'));
    expect(await screen.findByRole('heading', { name: source.name })).toBeTruthy();
  },
);
