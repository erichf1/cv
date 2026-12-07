// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Dexie, { liveQuery as observeDexie } from 'dexie';
import { StrictMode } from 'react';
import { HashRouter, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../../../src/App';
import { customContextService } from '../../../src/services/CustomContextService';
import { emptyCharacterSpec } from '../../../src/agent/hosts/character/fields';
import { useLiveQuery } from 'dexie-react-hooks';
import { lorebookAttachmentIdentity } from '../../../src/db/characterTypes';
import type { VaultLorebook, CharacterLorebookAttachments, CharacterBook } from '../../../src/db/characterTypes';
import { CharacterDatabase, characterDb, toCharacterListItem, toLorebookListItem } from '../../../src/db/CharacterDatabase';
import { createEmptyCharacterBook, EMPTY_CUSTOM_CONTEXT_META, DEFAULT_CHARACTER_VAULT_SETTINGS, type Character } from '../../../src/db/characterTypes';
import type { ChatRun } from '../../../src/db/chatRunTypes';
import { EditorView } from '@codemirror/view';
import { Blob as NodeBlob } from 'node:buffer';
import { createBlankLorebookEntry } from '../../../src/components/editor/lorebook/utils';
import { lorebookAttachmentService } from '../../../src/services/LorebookAttachmentService';
import * as handoffs from '../../../src/utils/chatSessionFlush';
import { flushChatOwner } from '../../../src/utils/chatSessionFlush';
import { showEphemeralToast } from '../../../src/utils/ephemeralToast';
import * as downloads from '../../../src/utils/downloadBlob';
import { characterExportService } from '../../../src/services/CharacterExportService';
import JSZip from 'jszip';

vi.mock('dexie', async (importOriginal) => {
  const real = await importOriginal<typeof import('dexie')>();
  return { ...real, liveQuery: vi.fn(real.liveQuery) };
});
vi.mock('dexie-react-hooks', () => ({ useLiveQuery: vi.fn() }));
vi.mock('../../../src/utils/ephemeralToast', () => ({ showEphemeralToast: vi.fn() }));
const mocks = vi.hoisted(() => ({
  studio: undefined as typeof import('../../../src/pages/ai-creation-studio/AICreationStudio').AICreationStudio | undefined,
  rows: undefined as ChatRun[] | undefined,
  dismiss: vi.fn<(run: ChatRun) => Promise<void>>().mockResolvedValue(undefined),
  start: vi.fn(() => () => undefined),
  row: {
    id: 'run', fence: 'fence', ownerType: 'character', ownerId: 'other-card',
    ownerName: 'Other card', panel: 'orion', status: 'completed',
    createdAt: 1, updatedAt: 2, attempt: 1, sequence: 1, sourceMessageId: 'source',
  } satisfies ChatRun,
}));

vi.mock('../../../src/agent', () => ({
  agentSessionService: { start: mocks.start, dismiss: mocks.dismiss },
  useAgentActivity: () => false,
  CharacterAgentChat: () => <textarea aria-label="Agent composer" />,
  LorebookAgentChat: () => <textarea aria-label="Lorebook Agent composer" />,
  useChatActivity: () => mocks.rows ?? [],
}));

vi.mock('../../../src/components/ai/AIChatPanel', () => ({ AIChatPanel: () => <textarea aria-label="Orion composer" /> }));
vi.mock('../../../src/components/ai/ContextPanel', () => ({ ContextPanel: () => null }));
vi.mock('../../../src/components/settings/CharacterSettingsPanel', () => ({ CharacterSettingsPanel: () => null }));
vi.mock('../../../src/components/history/CharacterHistoryModal', () => ({ CharacterHistoryModal: () => null }));
vi.mock('../../../src/components/editor/FindReplaceModal', () => ({ FindReplaceModal: () => null }));
vi.mock('../../../src/components/WelcomeTutorial', () => ({
  WelcomeTutorial: Object.assign(() => null, { isCompleted: () => true }),
}));
vi.mock('../../../src/components/StagingTesterNotes', () => ({ StagingTesterNotes: () => null }));
vi.mock('../../../src/pages/ImportPage', () => ({ ImportPage: () => <main>Import route</main> }));
vi.mock('../../../src/pages/ai-creation-studio/AICreationStudio', () => ({
  AICreationStudio: () => {
    const Studio = mocks.studio;
    return Studio ? <Studio /> : <main>Studio route</main>;
  },
}));
vi.mock('../../../src/pages/ai-creation-studio/useAIGeneration', () => ({
  useAIGeneration: () => ({
    state: {
      status: 'complete', currentField: null, completedFields: ['name', 'description', 'first_mes', 'mes_example'],
      generatedData: { name: 'Studio card', description: 'Generated description' },
      generatedReasoning: {}, descriptionBasis: {}, error: null, failedField: null,
    },
    isConfigured: true, isLoading: false, enabledFields: {},
    start: vi.fn(), abort: vi.fn(), retryField: vi.fn(), regenerateField: vi.fn(), continueGeneration: vi.fn(),
    reloadConfig: vi.fn(), updateGeneratedField: vi.fn(), reset: vi.fn(), setCardTargetLanguage: vi.fn(),
  }),
}));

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
  mocks.dismiss.mockClear();
  mocks.rows = undefined;
});

afterEach(() => {
  cleanup();
  mocks.studio = undefined;
  vi.mocked(observeDexie).mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});


function resolveAttachment(link: CharacterLorebookAttachments, lorebook: VaultLorebook) {
  const attachment = lorebookAttachmentIdentity(link);
  return attachment ? [{ lorebookId: attachment.lorebookId, attachment, lorebook: structuredClone(lorebook), missing: false }] : [];
}

async function mountCard(linked = false, includeSecondBook = false, extraCards: Character[] = [], options: { checklist?: boolean; router?: 'hash' } = {}) {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const rect = document.createElement('div').getBoundingClientRect();
  Object.defineProperties(Range.prototype, {
    getBoundingClientRect: { configurable: true, value: () => rect },
    getClientRects: { configurable: true, value: () => [] },
  });
  vi.stubGlobal('Blob', NodeBlob);
  const prefs = {
    ...DEFAULT_CHARACTER_VAULT_SETTINGS, id: 'app-settings' as const,
    hiddenSections: [], ui: {
      ...DEFAULT_CHARACTER_VAULT_SETTINGS.ui, exportChecklist: options.checklist ?? false,
      spellcheck: { enabled: false, language: 'en', customWords: [], ignoredWords: [] },
    },
  };
  vi.mocked(characterDb.getSettings).mockResolvedValue(prefs);
  vi.mocked(characterDb.updateSettings).mockResolvedValue(prefs);
  vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockResolvedValue(undefined);
  vi.spyOn(lorebookAttachmentService, 'resolve').mockResolvedValue([]);
  vi.spyOn(customContextService, 'getMeta').mockResolvedValue(EMPTY_CUSTOM_CONTEXT_META);
  let stored = structuredClone(character);
  stored.imageData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC';
  stored.data.characterBook = {
    ...createEmptyCharacterBook('Embedded'),
    entries: [{ ...createBlankLorebookEntry(0), entryIdentity: 'row', content: 'Original embedded body', comment: 'Entry' }],
  };
  vi.mocked(characterDb.getCharacter).mockImplementation(async () => structuredClone(stored));
  let vault: VaultLorebook = {
    id: 'vault-book', name: 'Embedded', book: structuredClone(stored.data.characterBook),
    tags: [], version: 1, createdAt: '2025-12-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  };
  let link: CharacterLorebookAttachments = {
    characterId: stored.id, lorebookIds: [vault.id], attachmentId: 'attachment', updatedAt: '2026-01-01T00:00:00Z',
  };
  vi.mocked(useLiveQuery).mockReturnValue(linked?{characterId:stored.id,identity:lorebookAttachmentIdentity(link)}:undefined);
  vi.spyOn(characterDb.characters, 'get').mockImplementation((id: unknown) =>
    Dexie.Promise.resolve(id === stored.id ? structuredClone(stored) : undefined));
  vi.spyOn(characterDb.characters, 'put').mockImplementation(row => {
    stored = structuredClone(row);
    return Dexie.Promise.resolve(row.id);
  });
  vi.spyOn(characterDb.characterListIndex, 'put').mockImplementation(row => Dexie.Promise.resolve(row.id));
  vi.spyOn(characterDb,'getLorebook').mockImplementation(async id=>linked&&id===vault.id?structuredClone(vault):undefined);
  vi.spyOn(characterDb.lorebooks, 'get').mockImplementation((id: unknown) =>
    Dexie.Promise.resolve(linked && id === vault.id ? structuredClone(vault) : undefined));
  vi.spyOn(characterDb.lorebooks, 'put').mockImplementation(row => {
    vault = structuredClone(row);
    return Dexie.Promise.resolve(row.id);
  });
  vi.spyOn(characterDb.lorebookListIndex, 'put').mockImplementation(row => Dexie.Promise.resolve(row.id));
  vi.spyOn(characterDb,'getCharacterIdsLinkedToLorebook').mockImplementation(async id=>linked&&id===vault.id?[stored.id]:[]);
  vi.spyOn(characterDb, 'getLinkedCharacterAttachments').mockImplementation(async () => {
    const attachment = lorebookAttachmentIdentity(link);
    return linked && attachment ? [{ characterId: stored.id, attachment }] : [];
  });
  vi.spyOn(characterDb,'getCharacterListItemsLinkedToLorebook').mockImplementation(async ()=>linked?[toCharacterListItem(stored)]:[]);
  vi.mocked(characterDb.getCharacterLorebookAttachments).mockImplementation(async id=>linked&&id===stored.id?structuredClone(link):undefined);
  vi.spyOn(characterDb.characterLorebookAttachments, 'put').mockImplementation(row => {
    link = structuredClone(row);
    return Dexie.Promise.resolve(row.characterId);
  });
  const second = { ...vault, id: 'second-book', name: 'Second book', book: { ...vault.book, name: 'Second book' } };
  const third = { ...vault, id: 'third-book', name: 'Third book', book: { ...vault.book, name: 'Third book' } };
  let secondExists = includeSecondBook;
  if (includeSecondBook) vi.mocked(characterDb.getLorebook).mockImplementation(async id =>
    id === vault.id ? structuredClone(vault) : id === third.id ? structuredClone(third) : secondExists && id === second.id ? structuredClone(second) : undefined);
  vi.mocked(characterDb.getAllLorebookListItems).mockImplementation(async()=>linked
    ? [toLorebookListItem(vault), ...(secondExists ? [toLorebookListItem(second), toLorebookListItem(third)] : [])]
    : []);
  vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () => linked ? resolveAttachment(link, vault) : []);
  vi.mocked(characterDb.transaction).mockImplementation((...args:unknown[])=>Dexie.Promise.resolve((async()=>{
    const initial=structuredClone({stored,vault,link});
    try{return await (args.at(-1) as ()=>Promise<unknown>)();}
    catch(error){stored=initial.stored;vault=initial.vault;link=initial.link;throw error;}
  })()));
  const setSpec=vi.spyOn(characterDb,'updateSpecField');
  const setBook=vi.spyOn(characterDb,'updateCharacter');
  localStorage.setItem('characterVaultActiveTab', 'characters');
  vi.mocked(characterDb.getAllCharacterListItems).mockImplementation(async () => [stored, ...extraCards].map(toCharacterListItem));
  const Router = options.router === 'hash' ? HashRouter : MemoryRouter;
  const { container } = render(<Router><App />{options.router === 'hash' && <TestLocation />}</Router>);
  const open = await screen.findByRole('heading', { name: stored.name });
  await act(async () => fireEvent.click(open));
  return { container, setSpec, setBook, read: () => stored, vault:()=>vault, link:()=>link, second, deleteSecond: () => { secondExists = false; } };
}

async function press(control:HTMLElement) {
  await act(async()=> {fireEvent.mouseDown(control); control.focus(); fireEvent.mouseUp(control); fireEvent.click(control);});
}

it.each(['immediate', 'saved', 'write rejected'] as const)('exports the saved embedded lorebook (%s)', async timing => {
  const { container, setBook, read } = await mountCard();
  const nav = screen.getAllByRole('button', { name: 'Lorebook' })[0];
  await act(async () => fireEvent.click(nav));
  const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  const button = screen.getAllByTitle('Export lorebook to JSON file')[0];
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  if (timing === 'write rejected') setBook.mockRejectedValueOnce(new Error('temporarily unavailable'));
  const typed = 'Edited embedded body on the card';
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: typed } }));
  if (timing === 'saved') await act(async () => flushChatOwner('character', character.id));
  await act(async () => fireEvent.click(button));
  if (timing === 'write rejected') {
    expect(download).not.toHaveBeenCalled();
    expect(read().data.characterBook?.entries[0].content).toBe('Original embedded body');
    expect(view.state.doc.toString()).toBe(typed);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Retry character save' })));
    await act(async () => fireEvent.click(button));
  }
  expect(download).toHaveBeenCalledOnce();
  const payload = JSON.parse(await download.mock.lastCall![0].text());
  expect(payload.entries['0'].content).toBe(typed);
});

it.each(['clean', 'retry', 'discard'] as const)('handles a card name write when returning to the vault (%s)', async action => {
  const { setSpec, read } = await mountCard();
  await act(async () => fireEvent.click(screen.getAllByRole('button', { name: 'Name' })[0]));
  const name = screen.getByPlaceholderText<HTMLInputElement>('Character name');
  const typed = 'Updated card name';
  if (action !== 'clean') setSpec.mockRejectedValueOnce(new Error('temporary write failure'));
  act(() => {
    name.focus();
    fireEvent.change(name, { target: { value: typed } });
  });
  const back = screen.getByTitle('Back to characters');
  await act(async () => fireEvent.click(back));
  if (action !== 'clean') {
    expect(name.value).toBe(typed);
    expect(read().name).toBe(character.name);
    const control = action === 'retry' ? 'Retry character save' : 'Discard unsaved character edits';
    await act(async () => fireEvent.click(screen.getByRole('button', { name: control })));
    expect(name.value).toBe(action === 'retry' ? typed : character.name);
    await act(async () => fireEvent.click(back));
  }
  expect(read().name).toBe(action === 'discard' ? character.name : typed);
  await waitFor(() => expect(screen.queryByPlaceholderText('Character name')).toBeNull());
});

it.each(['clean','rejected'] as const)('downloads the standalone copy after an embedded card edit (%s)',async state=>{
  const {container,read,vault,link}=await mountCard(true);
  await press(screen.getAllByRole('button',{name:'Lorebook'})[0]);
  const view=EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  const save=vi.spyOn(characterDb,'updateLorebook');
  if(state==='rejected') save.mockRejectedValueOnce(new DOMException('Vault destination unavailable','QuotaExceededError'));
  const download=vi.spyOn(downloads,'downloadBlob').mockImplementation(()=>{});
  const text='A correction from the card editor';
  await act(async()=>{view.focus();view.dispatch({changes:{from:0,to:view.state.doc.length,insert:text}});});
  await press(screen.getByTitle('Back to characters'));
  if (state === 'rejected') {
    const retry = screen.getByRole('button', { name: 'Retry linked sync' });
    expect(link().pendingEmbeddedSync).toBeTruthy();
    expect(vault().book.entries[0].content).toBe('Original embedded body');
    expect(read().data.characterBook?.entries[0].content).toBe(text);
    await press(retry);
    expect(link().pendingEmbeddedSync).toBeUndefined();
    await press(screen.getByTitle('Back to characters'));
  }
  expect(read().data.characterBook?.entries[0].content).toBe(text);
  expect(save).toHaveBeenCalled();
  await press(await screen.findByRole('button',{name:/^Lorebooks/}));
  const title=await screen.findByRole('heading',{name:'Embedded'});
  const button=title.closest('.group')?.querySelector<HTMLButtonElement>('button[title="Export"]')??screen.getByTitle('Export');
  await press(button);
  await waitFor(()=>expect(download).toHaveBeenCalledTimes(1));
  const payload=JSON.parse(await download.mock.calls[0][0].text());
  expect(payload.entries['0'].content).toBe(text);
});

it.each(['settled','in flight'] as const)('keeps the latest visible name while an earlier rename commits (%s)',async timing=>{
  const {read,setSpec}=await mountCard();
  await press(screen.getAllByRole('button',{name:'Name'})[0]);
  const name=screen.getByPlaceholderText<HTMLInputElement>('Character name');
  const write=CharacterDatabase.prototype.updateSpecField.bind(characterDb);
  let complete!:()=>void;
  const gate=new Promise<void>(resolve=>{complete=resolve;});
  setSpec.mockImplementationOnce(async(...args)=>{await gate;return write(...args);});
  const type=(value:string)=>act(()=>{name.focus();fireEvent.change(name,{target:{value}});});
  type('A');
  await waitFor(()=>expect(setSpec).toHaveBeenCalledOnce(),{timeout:2500});
  if(timing==='settled') await act(async()=>complete());
  type('AB');
  if(timing==='in flight') await act(async()=>complete());
  const during=name.value;
  type(name.value+'C');
  await press(screen.getByTitle('Back to characters'));
  expect.soft(during).toBe('AB');
  expect(read().name).toBe('ABC');
});

it.each(['clean', 'retry', 'discard'] as const)('keeps valid Extensions JSON through Back and reopening (%s)', async action => {
  const { container, read, setBook } = await mountCard();
  await press(screen.getAllByRole('button', { name: 'Extensions' })[0]);
  const readEditor = () => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  const view = readEditor();
  const draft = '{"storyStyle":"updated"}';
  if (action !== 'clean') setBook.mockRejectedValueOnce(new DOMException('Extensions unavailable', 'QuotaExceededError'));
  await act(async () => {
    view.focus();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: draft } });
  });
  await press(screen.getByTitle('Back to characters'));
  if (action !== 'clean') {
    const label = action === 'retry' ? 'Retry character save' : 'Discard unsaved character edits';
    expect(readEditor().state.doc.toString()).toBe(draft);
    await press(screen.getByRole('button', { name: label }));
    if (action === 'discard') expect(JSON.parse(readEditor().state.doc.toString())).toEqual({});
    await press(screen.getByTitle('Back to characters'));
  }
  const expected = action === 'discard' ? {} : { storyStyle: 'updated' };
  expect(read().data.extensions ?? {}).toEqual(expected);
  await press(await screen.findByRole('heading', { name: character.name }));
  await press(screen.getAllByRole('button', { name: 'Extensions' })[0]);
  expect(JSON.parse(readEditor().state.doc.toString())).toEqual(expected);
});

it.each(['JSON', 'PNG'] as const)('handles a retained save failure at the character export menu (%s)', async format => {
  const { setSpec, read } = await mountCard();
  await press(screen.getAllByRole('button', { name: 'Name' })[0]);
  const name = screen.getByPlaceholderText<HTMLInputElement>('Character name');
  setSpec.mockRejectedValueOnce(new DOMException('Name pending during export', 'QuotaExceededError'));
  const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  const typed = 'Waiting to save';
  act(() => {
    name.focus();
    fireEvent.change(name, { target: { value: typed } });
  });
  const retry = await screen.findByRole('button', { name: 'Retry character save' }, { timeout: 3000 });
  const exportCard = async () => {
    await press(screen.getByTitle('Export character'));
    await press(screen.getByRole('button', { name: 'Export ' + format }));
  };
  await exportCard();
  expect(download).not.toHaveBeenCalled();
  expect(vi.mocked(showEphemeralToast)).toHaveBeenCalledWith(expect.objectContaining({
    type: 'error', title: 'Export failed', message: 'Name pending during export',
  }));
  expect(read().name).toBe(character.name);
  expect(name.value).toBe(typed);
  await press(retry);
  await exportCard();
  expect(download).toHaveBeenCalledOnce();
  const [blob, filename] = download.mock.lastCall!;
  expect(filename).toBe(typed + '.' + format.toLowerCase());
  if (format === 'JSON') expect(JSON.parse(await blob.text()).data.name).toBe(typed);
});

it.each(['clean', 'reopen', 'retry on reopen', 'export directly'] as const)('handles an interrupted reverse copy after a fresh app mount (%s)', async action => {
  const { container, read, vault, link } = await mountCard(true);
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  const write = vi.spyOn(characterDb, 'updateLorebook');
  if (action !== 'clean') write.mockRejectedValueOnce(new Error('Vault storage temporarily unavailable'));
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  const correction = 'The card edit was committed before reload';
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: correction } }));
  await press(screen.getByTitle('Back to characters'));
  expect(read().data.characterBook?.entries[0].content).toBe(correction);
  if (action !== 'clean') {
    expect(screen.getByRole('button', { name: 'Retry linked sync' })).toBeTruthy();
    expect(link().pendingEmbeddedSync).toBeTruthy();
    expect(vault().book.entries[0].content).toBe('Original embedded body');
  }
  await act(async () => { cleanup(); });
  localStorage.setItem('characterVaultActiveTab', 'characters');
  const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  if (action === 'retry on reopen') write.mockRejectedValueOnce(new Error('Vault storage still unavailable'));
  render(<MemoryRouter><App /></MemoryRouter>);
  if (action !== 'export directly') {
    await press(await screen.findByRole('heading', { name: read().name }));
    if (action === 'retry on reopen') {
      expect(link().pendingEmbeddedSync).toBeTruthy();
      expect(screen.queryByTitle('Back to characters')).toBeNull();
      expect(vault().book.entries[0].content).toBe('Original embedded body');
      const notice = vi.mocked(showEphemeralToast).mock.lastCall?.[0];
      expect(notice).toMatchObject({ title: 'Could not open character', action: { label: 'Retry' } });
      await act(async () => { notice?.action?.onClick(); });
      await screen.findByTitle('Back to characters', {}, { timeout: 10000 });
      expect(link().pendingEmbeddedSync).toBeUndefined();
    }
    await press(screen.getByTitle('Back to characters'));
  }
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  const title = await screen.findByRole('heading', { name: 'Embedded' });
  const button = title.closest('.group')?.querySelector<HTMLButtonElement>('button[title="Export"]') ?? screen.getByTitle('Export');
  await press(button);
  await waitFor(() => expect(download).toHaveBeenCalledOnce());
  const payload = JSON.parse(await download.mock.calls[0][0].text());
  expect(payload.entries['0'].content).toBe(correction);
  expect(link().pendingEmbeddedSync).toBeUndefined();
});


it.each([false, true])('keeps a valid Extensions draft visible across section changes (write rejected: %s)', async reject => {
  const { container, setBook, read } = await mountCard();
  const editor = () => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  await press(screen.getAllByRole('button', { name: 'Extensions' })[0]);
  if (reject) setBook.mockRejectedValueOnce(new Error('Extensions could not be saved'));
  const text = '{"mood":"steady"}';
  act(() => editor().dispatch({ changes: { from: 0, to: editor().state.doc.length, insert: text } }));
  if (reject) await screen.findByRole('button', { name: 'Retry character save' }, { timeout: 5000 });
  else await act(async () => flushChatOwner('character', character.id));
  await press(screen.getAllByRole('button', { name: 'Name' })[0]);
  await press(screen.getAllByRole('button', { name: 'Extensions' })[0]);
  const beforeRetry = editor().state.doc.toString();
  const combined = JSON.stringify({ ...JSON.parse(beforeRetry), second: 'kept' });
  act(() => editor().dispatch({ changes: { from: 0, to: editor().state.doc.length, insert: combined } }));
  const retry = screen.queryByRole('button', { name: 'Retry character save' });
  if (retry) {
    await waitFor(() => expect((retry as HTMLButtonElement).disabled).toBe(false), { timeout: 4000 });
    await press(retry);
  }
  await press(screen.getByTitle('Back to characters'));
  expect.soft(JSON.parse(beforeRetry)).toEqual({ mood: 'steady' });
  expect(read().data.extensions).toEqual({ mood: 'steady', second: 'kept' });
});

it.each([false, true])('exports the open standalone book after recovering the incoming copy (held: %s)', async hold => {
  const { container, read, vault, link } = await mountCard(true);
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('Vault storage temporarily unavailable'));
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  const correction = 'Saved on the card before opening the standalone book';
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: correction } }));
  await press(screen.getByTitle('Back to characters'));
  expect(read().data.characterBook?.entries[0].content).toBe(correction);
  expect(link().pendingEmbeddedSync).toBeTruthy();
  const original = vault().book.entries[0].content;
  expect(original).not.toBe(correction);
  await act(async () => cleanup());
  localStorage.setItem('characterVaultActiveTab', 'lorebooks');
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  const recover = lorebookAttachmentService.resumeEmbeddedCopiesToVault.bind(lorebookAttachmentService);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const incoming = vi.spyOn(lorebookAttachmentService, 'resumeEmbeddedCopiesToVault');
  if (hold) incoming.mockImplementationOnce(async id => { await gate; return recover(id); });
  const capture = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  render(<MemoryRouter><App /></MemoryRouter>);
  await press(await screen.findByRole('heading', { name: 'Embedded' }));
  const control = await screen.findByTitle('Export SillyTavern JSON');
  if (hold) {
    try {
      expect(incoming).toHaveBeenCalledWith(vault().id);
      expect(vault().book.entries[0].content).toBe(original);
      await press(control);
      expect(capture).not.toHaveBeenCalled();
    } finally {
      await act(async () => release());
    }
  } else {
    await waitFor(() => expect(vault().book.entries[0].content).toBe(correction));
    await press(control);
  }
  await waitFor(() => expect(capture).toHaveBeenCalledOnce());
  const payload = JSON.parse(await capture.mock.lastCall![0].text());
  expect(link().pendingEmbeddedSync).toBeUndefined();
  expect(vault().book.entries[0].content).toBe(correction);
  expect(payload.entries['0'].content).toBe(correction);
});

it.each([false, true])('reports a write rejection when exporting a pending linked book from the vault list (%s)', async reject => {
  const { container, read, vault, link } = await mountCard(true);
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  const write = vi.spyOn(characterDb, 'updateLorebook');
  write.mockRejectedValueOnce(new Error('Could not store the linked book'));
  const correction = 'The revised contents from the card';
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: correction } }));
  await press(screen.getByTitle('Back to characters'));
  expect(link().pendingEmbeddedSync).toBeTruthy();
  expect(read().data.characterBook?.entries[0].content).toBe(correction);
  await act(async () => cleanup());
  vi.mocked(showEphemeralToast).mockClear();
  localStorage.setItem('characterVaultActiveTab', 'lorebooks');
  const capture = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  render(<MemoryRouter><App /></MemoryRouter>);
  await screen.findByRole('heading', { name: 'Embedded' });
  const control = screen.getByTitle('Export');
  if (reject) {
    write.mockRejectedValueOnce(new Error('Still could not store the linked book'));
    await press(control);
    expect(link().pendingEmbeddedSync).toBeTruthy();
    expect(capture).not.toHaveBeenCalled();
    expect.soft(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error',
      title: 'Could not export lorebook',
      message: expect.stringMatching(/linked.*retry/i),
    }));
  }
  await press(control);
  await waitFor(() => expect(capture).toHaveBeenCalledOnce());
  expect(JSON.parse(await capture.mock.lastCall![0].text()).entries['0'].content).toBe(correction);
  expect(link().pendingEmbeddedSync).toBeUndefined();
  expect(vault().book.entries[0].content).toBe(correction);
});

it.each(['first export', 'later export', 'retry after a linked read fails', 'reattached after export'] as const)(
  'offers conflict review from the vault list and preserves both owners (%s)', async timing => {
    const { container, read, vault, link } = await mountCard(true);
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('Could not store the linked book'));
    const cardBody = 'The revised contents from the card';
    const vaultBody = 'An independently revised vault body';
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: cardBody } }));
    await press(screen.getByTitle('Back to characters'));
    expect(link().pendingEmbeddedSync).toBeTruthy();
    await act(async () => cleanup());
    vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
    const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
    vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    await lorebookAttachmentService.stageVaultCopy(vault().id, { book: {
      ...vault().book, entries: vault().book.entries.map(entry => ({ ...entry, content: vaultBody })),
    } });
    expect(link().pendingEmbeddedSync).toBeTruthy();
    vi.mocked(showEphemeralToast).mockClear();
    localStorage.setItem('characterVaultActiveTab', 'lorebooks');
    const capture = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
    render(<MemoryRouter><App /></MemoryRouter>);
    await screen.findByRole('heading', { name: 'Embedded' });
    if (timing === 'retry after a linked read fails') {
      const secondOwner = 'second-linked-card';
      vi.mocked(characterDb.getCharacterIdsLinkedToLorebook).mockResolvedValue([read().id, secondOwner]);
      const getAttachment = vi.mocked(characterDb.getCharacterLorebookAttachments).getMockImplementation()!;
      let failRead = true;
      vi.mocked(characterDb.getCharacterLorebookAttachments).mockImplementation(async id => {
        if (failRead && id === secondOwner) throw new Error('Could not read the second attachment');
        return getAttachment(id);
      });
      await press(screen.getByTitle('Export'));
      expect(capture).not.toHaveBeenCalled();
      expect(link().synchronization?.conflict).toBe(true);
      expect(link().pendingEmbeddedSync).toBeTruthy();
      expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
      failRead = false;
      vi.mocked(showEphemeralToast).mockClear();
    }
    if (timing === 'later export') {
      await press(screen.getByTitle('Export'));
      await waitFor(() => expect(capture).toHaveBeenCalledOnce());
      expect(link().synchronization?.conflict).toBe(true);
      expect(link().pendingEmbeddedSync).toBeUndefined();
      capture.mockClear();
      vi.mocked(showEphemeralToast).mockClear();
      await act(async () => cleanup());
      render(<MemoryRouter><App /></MemoryRouter>);
      await screen.findByRole('heading', { name: 'Embedded' });
    }
    await press(screen.getByTitle('Export'));
    await waitFor(() => expect(capture).toHaveBeenCalledOnce());
    const exported = JSON.parse(await capture.mock.lastCall![0].text()).entries['0'].content;
    expect(exported).toBe(vaultBody);
    expect(read().data.characterBook?.entries[0].content).toBe(cardBody);
    expect(link().synchronization?.conflict).toBe(true);
    const toast = vi.mocked(showEphemeralToast).mock.calls.find(([options]) => options.type === 'info')?.[0];
    expect(toast?.action?.label).toBe('Review linked copies');
    if (timing === 'reattached after export') {
      await act(async () => characterDb.characterLorebookAttachments.put({ ...link(), attachmentId: 'reattached' }));
    }
    await act(async () => toast?.action?.onClick());
    if (timing === 'reattached after export') {
      expect(screen.queryByRole('button', { name: 'Keep vault book' })).toBeNull();
      expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not open linked lorebook', type: 'error' }));
      expect(link().attachmentId).toBe('reattached');
      return;
    }
    expect(await screen.findByRole('button', { name: 'Keep vault book' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Replace vault book' })).toBeTruthy();
    expect(vault().book.entries[0].content).toBe(vaultBody);
    expect(read().data.characterBook?.entries[0].content).toBe(cardBody);
  },
);

const duplicateStates = ['recovered', 'pending', 'retry', 'pending at write'] as const;

it.each(duplicateStates)('copies the reconciled lorebook from the vault list (%s)', async state => {
  const pending = state !== 'recovered';
  const { container, read, vault, link } = await mountCard(true);
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  const write = vi.spyOn(characterDb, 'updateLorebook');
  if (pending) write.mockRejectedValueOnce(new Error('Could not store the linked book'));
  const correction = 'A changed entry the duplicated book should include';
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: correction } }));
  await press(screen.getByTitle('Back to characters'));
  expect(Boolean(link().pendingEmbeddedSync)).toBe(pending);
  expect(read().data.characterBook?.entries[0].content).toBe(correction);
  await act(async () => cleanup());
  let duplicated: VaultLorebook | undefined;
  vi.spyOn(characterDb.lorebooks, 'add').mockImplementation(book => {
    duplicated = structuredClone(book);
    return Dexie.Promise.resolve(book.id);
  });
  vi.spyOn(characterDb.lorebookCustomContext, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  vi.mocked(characterDb.getAllLorebookListItems).mockImplementation(async () =>
    [vault(), ...(duplicated ? [duplicated] : [])].map(toLorebookListItem));
  localStorage.setItem('characterVaultActiveTab', 'lorebooks');
  render(<MemoryRouter><App /></MemoryRouter>);
  await screen.findByRole('heading', { name: 'Embedded' });
  vi.mocked(showEphemeralToast).mockClear();
  if (state === 'retry' || state === 'pending at write') {
    if (state === 'retry') write.mockRejectedValueOnce(new Error('Could not store the linked book'));
    else vi.spyOn(lorebookAttachmentService, 'resumeEmbeddedCopiesToVault').mockResolvedValueOnce([]);
    await press(screen.getByTitle('Duplicate'));
    expect(duplicated).toBeUndefined();
    expect(link().pendingEmbeddedSync).toBeTruthy();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', title: 'Failed to copy lorebook',
    }));
  }
  await press(screen.getByTitle('Duplicate'));
  await screen.findByRole('heading', { name: 'Embedded (Copy)' });
  const firstCopy = duplicated;
  expect(firstCopy).toBeDefined();
  const capture = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  await press(screen.getAllByTitle('Export')[0]);
  await waitFor(() => expect(capture).toHaveBeenCalledOnce());
  const exportBody = JSON.parse(await capture.mock.lastCall![0].text()).entries['0'].content;
  expect(exportBody).toBe(correction);
  expect(vault().book.entries[0].content).toBe(correction);
  expect(firstCopy?.book.entries[0].content).toBe(correction);
  expect(link().pendingEmbeddedSync).toBeUndefined();
});

it.each(duplicateStates)('copies the reconciled character from the vault list (%s)', async state => {
  const pending = state !== 'recovered';
  const { vault, link } = await mountCard(true);
  await act(async () => cleanup());
  const correction = 'A changed vault entry the duplicated card should include';
  const staged = await lorebookAttachmentService.stageVaultCopy(vault().id, { book: {
    ...vault().book, entries: vault().book.entries.map(entry => ({ ...entry, content: correction })),
  } });
  if (!pending) await lorebookAttachmentService.writeDeferredVaultCopy(staged);
  expect(Boolean(link().pendingVaultSync)).toBe(pending);
  expect(vault().book.entries[0].content).toBe(correction);
  let duplicated: Character | undefined;
  vi.spyOn(characterDb.characters, 'add').mockImplementation(card => {
    duplicated = structuredClone(card);
    return Dexie.Promise.resolve(card.id);
  });
  vi.spyOn(characterDb.characterCustomContext, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  localStorage.setItem('characterVaultActiveTab', 'characters');
  render(<MemoryRouter><App /></MemoryRouter>);
  await screen.findByRole('heading', { name: 'Other card' });
  await press(screen.getByRole('button', { name: 'Duplicate Other card' }));
  await screen.findByRole('button', { name: 'Copy' });
  vi.mocked(showEphemeralToast).mockClear();
  if (state === 'retry' || state === 'pending at write') {
    if (state === 'retry') {
      vi.mocked(characterDb.characters.add).mockRejectedValueOnce(new Error('Could not store the card'));
    } else {
      await act(async () => characterDb.updateCharacter(character.id, {
        data: { characterBook: { ...staged.lorebook.book, description: 'Changed after the copy prompt' } },
      }));
    }
    await press(screen.getByRole('button', { name: 'Copy' }));
    expect(duplicated).toBeUndefined();
    expect(link().pendingVaultSync).toBeUndefined();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', title: 'Failed to copy character',
    }));
    if (state === 'pending at write') {
      await press(screen.getByRole('button', { name: 'Duplicate Other card' }));
      await screen.findByRole('button', { name: 'Copy' });
    }
  }
  await press(screen.getByRole('button', { name: 'Copy' }));
  await screen.findByRole('heading', { name: 'Other card (Copy)' });
  const firstCopy = duplicated;
  expect(firstCopy).toBeDefined();
  expect(firstCopy?.data.characterBook?.entries[0].content).toBe(correction);
  expect(link().pendingVaultSync).toBeUndefined();
});

it.each([false, true])('replaces a linked book from Export review after a card name change (pending: %s)', async pending => {
  const { container, read, vault, link } = await mountCard(true);
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('Could not store the linked book'));
  const cardBody = 'The corrected body chosen for replacement';
  const vaultBody = 'The independently corrected vault body';
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: cardBody } }));
  await press(screen.getByTitle('Back to characters'));
  expect(link().pendingEmbeddedSync).toBeTruthy();
  await act(async () => cleanup());
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  vi.spyOn(lorebookSnapshotService, 'prepareSnapshot').mockImplementation(async book => ({
    lorebookId: book.id, source: 'auto', payload: { name: book.name, book: book.book, tags: book.tags }, payloadHash: 'hash',
  }));
  vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async snapshot => ({ ...snapshot, id: 'snapshot', createdAt: 'now' }));
  vi.spyOn(characterDb.chatRuns, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  await lorebookAttachmentService.stageVaultCopy(vault().id, { book: {
    ...vault().book, entries: vault().book.entries.map(entry => ({ ...entry, content: vaultBody })),
  } });
  vi.mocked(showEphemeralToast).mockClear();
  localStorage.setItem('characterVaultActiveTab', 'lorebooks');
  vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  render(<MemoryRouter><App /></MemoryRouter>);
  await screen.findByRole('heading', { name: 'Embedded' });
  await press(screen.getByTitle('Export'));
  const action = vi.mocked(showEphemeralToast).mock.calls.find(([options]) => options.action?.label === 'Review linked copies')?.[0].action;
  expect(action).toBeDefined();
  await press(screen.getByRole('button', { name: /^Characters/ }));
  await press(await screen.findByRole('heading', { name: read().name }));
  await press(screen.getAllByRole('button', { name: 'Name' })[0]);
  const name = screen.getByPlaceholderText<HTMLInputElement>('Character name');
  if (pending) {
    act(() => {
      name.focus();
      fireEvent.change(name, { target: { value: 'Renamed linked character' } });
    });
    expect(read().name).toBe(character.name);
  }
  await act(async () => action!.onClick());
  await press(await screen.findByRole('button', { name: 'Replace vault book' }));
  if (pending) expect(read().name).toBe('Renamed linked character');
  expect(read().data.characterBook?.entries[0].content).toBe(cardBody);
  const messages = vi.mocked(showEphemeralToast).mock.calls.filter(([options]) => options.type === 'error');
  expect.soft(messages).toEqual([]);
  expect(vault().book.entries[0].content).toBe(cardBody);
});

it.each([false, true])('opens for a replacement from a linked card (edit in flight: %s)', async rename => {
  const { read, vault, link } = await mountCard(true);
  const vaultBody = 'A separately authored vault body';
  const updateVault = async () => {
    await characterDb.lorebooks.put({ ...vault(), updatedAt: '2026-04-01', book: {
      ...vault().book, entries: vault().book.entries.map(entry => ({ ...entry, content: vaultBody })),
    } });
  };
  await updateVault();
  expect(link().synchronization).toBeUndefined();
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  vi.spyOn(lorebookSnapshotService, 'prepareSnapshot').mockImplementation(async book => ({
    lorebookId: book.id, source: 'auto', payload: { name: book.name, book: book.book, tags: book.tags }, payloadHash: 'hash',
  }));
  vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async snapshot => ({ ...snapshot, id: 'snapshot', createdAt: 'now' }));
  vi.spyOn(characterDb.chatRuns, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  let resumeOpen: (stamp: string) => void = () => { throw new Error('Open did not reach the storage gate'); };
  const openGate = new Promise<string>(resolve => { resumeOpen = resolve; });
  const mark = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockReturnValue(openGate);
  vi.mocked(showEphemeralToast).mockClear();
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
  await press(screen.getByRole('button', { name: 'Open in vault' }));
  await waitFor(() => expect(mark).toHaveBeenCalledOnce());
  if (rename) await act(async () => characterDb.updateSpecField(character.id, 'name', 'Latest card name'));
  await act(async () => resumeOpen('opened'));
  await press(await screen.findByRole('button', { name: 'Replace vault book' }));
  if (rename) expect(read().name).toBe('Latest card name');
  expect.soft(vi.mocked(showEphemeralToast).mock.calls.filter(([options]) => options.type === 'error')).toEqual([]);
  expect(vault().book.entries[0].content).toBe('Original embedded body');
});

it.each(['clean', 'discard', 'retry', 'changed source'] as const)('merges and unlinks as one operation (%s)', async action => {
  const { read, vault, link, setBook } = await mountCard(true);
  vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () => resolveAttachment(link(), vault()));
  vi.spyOn(characterDb.characterLorebookAttachments, 'delete').mockImplementation(() => {
    link().lorebookIds = [];
    return Dexie.Promise.resolve();
  });
  const newEntry = { ...createBlankLorebookEntry(1), entryIdentity: 'vault-only', comment: 'Vault addition', content: 'Only in vault' };
  await characterDb.lorebooks.put({ ...vault(), updatedAt: '2026-04-01', book: {
    ...vault().book, entries: [...vault().book.entries, newEntry],
  } });
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
  await press(screen.getByTitle('Copy into embedded character lorebook (replace or merge)'));
  if (action !== 'clean') setBook.mockRejectedValueOnce(new Error('Card storage rejected the merge'));
  vi.mocked(showEphemeralToast).mockClear();
  await press(await screen.findByRole('button', { name: 'Merge' }));
  await waitFor(() => expect(setBook).toHaveBeenCalled());
  if (action !== 'clean') {
    const retry = await screen.findByRole('button', { name: 'Retry character save' });
    expect(link().lorebookIds).toEqual([vault().id]);
    if (action === 'changed source') {
      await characterDb.lorebooks.put({ ...vault(), updatedAt: '2026-04-02', description: 'New vault description' });
    }
    if (action === 'retry' || action === 'changed source') await press(retry);
    if (action === 'changed source') {
      await waitFor(() => expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Could not copy lorebook',
        message: 'The vault lorebook changed. Review the current book before copying again.',
      })));
      expect(screen.queryByRole('button', { name: 'Retry character save' })).toBeNull();
      expect(read().data.characterBook?.entries.map(entry => entry.comment)).toEqual(['Entry']);
      expect(link().lorebookIds).toEqual([vault().id]);
    }
  }
  if (action === 'discard' || action === 'changed source') {
    if (action === 'discard') await press(screen.getByRole('button', { name: 'Discard unsaved character edits' }));
    expect(read().data.characterBook?.entries.map(entry => entry.comment)).toEqual(['Entry']);
    expect(vault().book.entries.map(entry => entry.comment)).toEqual(['Entry', 'Vault addition']);
    expect.soft(link().lorebookIds).toEqual([vault().id]);
    expect(screen.queryAllByRole('button', { name: 'Attached: Embedded' }).length).toBeGreaterThan(0);
  } else {
    await waitFor(() => expect(read().data.characterBook?.entries.some(entry => entry.content === newEntry.content)).toBe(true));
    expect(link().lorebookIds).toEqual([]);
  }
});

it.each(['clean', 'discard', 'retry', 'unlink write failed'] as const)('deletes and unlinks as one operation (%s)', async action => {
  const { read, vault, link, setBook } = await mountCard(true);
  vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () => resolveAttachment(link(), vault()));
  const remove = vi.spyOn(characterDb.characterLorebookAttachments, 'delete').mockImplementation(() => {
    link().lorebookIds = [];
    return Dexie.Promise.resolve();
  });
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await screen.findAllByRole('button', { name: 'Attached: Embedded' });
  await press(screen.getByRole('button', { name: /Lorebook 1 entry.*Settings/ }));
  await press(screen.getByRole('button', { name: 'Delete Lorebook' }));
  await screen.findByRole('alertdialog', { name: 'Delete this lorebook?' });
  if (action === 'discard' || action === 'retry') setBook.mockRejectedValueOnce(new Error('Card storage rejected the deletion'));
  if (action === 'unlink write failed') remove.mockRejectedValueOnce(new Error('Card storage rejected the unlink'));
  await press(screen.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(setBook).toHaveBeenCalled());
  expect(vault().book.entries.map(entry => entry.comment)).toEqual(['Entry']);
  if (action !== 'clean') {
    const retry = await screen.findByRole('button', { name: 'Retry character save' });
    expect(read().data.characterBook?.entries.map(entry => entry.comment)).toEqual(['Entry']);
    expect(link().lorebookIds).toEqual([vault().id]);
    if (action !== 'discard') await press(retry);
  }
  if (action === 'discard') {
    await press(screen.getByRole('button', { name: 'Discard unsaved character edits' }));
    expect(read().data.characterBook?.entries.map(entry => entry.comment)).toEqual(['Entry']);
    expect(link().lorebookIds).toEqual([vault().id]);
  } else {
    await waitFor(() => expect(read().data.characterBook).toBeUndefined());
    expect(link().lorebookIds).toEqual([]);
  }
});

it.each(['Replace','Merge'] as const)('copies after its own linked draft flush (%s)', async choice => {
  const { container, read, vault, link, setBook } = await mountCard(true);
  vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () => resolveAttachment(link(), vault()));
  vi.spyOn(characterDb.characterLorebookAttachments, 'delete').mockImplementation(() => {
    link().lorebookIds = [];
    return Dexie.Promise.resolve();
  });
  vi.spyOn(characterDb.chatRuns, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  const vaultChanged = vi.spyOn(characterDb,'updateLorebook');
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
  const copy = screen.getByTitle('Copy into embedded character lorebook (replace or merge)');
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  const outgoing = 'Unsaved body flushed by the copy command';
  vi.mocked(showEphemeralToast).mockClear();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: outgoing } });
    expect(read().data.characterBook?.entries[0].content).toBe('Original embedded body');
    fireEvent.click(copy);
  });
  const confirm = await screen.findByRole('button', { name: choice });
  expect(vaultChanged).toHaveBeenCalled();
  expect(read().data.characterBook?.entries[0].content).toBe(outgoing);
  expect(vault().book.entries[0].content).toBe(outgoing);
  const before = setBook.mock.calls.length;
  await press(confirm);
  const errors = () => vi.mocked(showEphemeralToast).mock.calls.flatMap(([options]) =>
    options.type === 'error' ? [options.message ?? options.title] : []);
  await waitFor(() => expect(link().lorebookIds).toEqual(choice === 'Merge' ? [] : [vault().id]), { timeout: 5000 });
  await waitFor(() => expect(setBook.mock.calls.length).toBeGreaterThan(before), { timeout: 5000 });
  expect.soft(errors()).toEqual([]);
  expect.soft(screen.queryByRole('button', { name: 'Retry character save' })).toBeNull();
  expect.soft(setBook.mock.calls.length).toBeGreaterThan(before);
  expect(link().lorebookIds).toEqual(choice === 'Merge' ? [] : [vault().id]);
});

it.each(['unchanged', 'other book', 'same book reattached'] as const)(
  'keeps the current attachment if the selected link changes before capture (%s)', async state => {
    const relink = state !== 'unchanged';
    const { read, vault, link } = await mountCard(true);
    const currentVault = vault();
    const otherVault = { ...currentVault, id: 'other-vault', name: 'Other vault',
      book: { ...currentVault.book, name: 'Other vault' } };
    const addition = { ...createBlankLorebookEntry(1), entryIdentity: 'vault-only', comment: 'Old link addition', content: 'Only in old vault' };
    await characterDb.lorebooks.put({ ...currentVault, updatedAt: '2026-04-01',book: {
      ...currentVault.book, entries: [...currentVault.book.entries, addition],
    } });
    vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () =>
      resolveAttachment(link(), link().lorebookIds[0] === otherVault.id ? otherVault : vault()));
    vi.spyOn(characterDb.characterLorebookAttachments, 'delete').mockImplementation(() => {
      link().lorebookIds = [];
      return Dexie.Promise.resolve();
    });
    vi.mocked(characterDb.getLorebook).mockImplementation(async id =>
      id === otherVault.id ? structuredClone(otherVault) : id === currentVault.id ? structuredClone(vault()) : undefined);
    const capture = lorebookAttachmentService.prepareLinkedDecision.bind(lorebookAttachmentService);
    const captureSpy = vi.spyOn(lorebookAttachmentService, 'prepareLinkedDecision');
    const replacementId = state === 'other book' ? otherVault.id : currentVault.id;
    if (relink) captureSpy.mockImplementationOnce(async (...args) => {
      await characterDb.characterLorebookAttachments.put({
        ...link(), lorebookIds: [replacementId], attachmentId: 'other-attachment', updatedAt: '2026-04-02',
      });
      return capture(...args);
    });
    vi.mocked(showEphemeralToast).mockClear();
    const errors = () => vi.mocked(showEphemeralToast).mock.calls.flatMap(([options]) =>
      options.type === 'error' ? [options.message ?? options.title] : []);
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
    await press(screen.getByTitle('Copy into embedded character lorebook (replace or merge)'));
    let merge: HTMLElement | null = null;
    await waitFor(() => {
      merge = screen.queryByRole('button', { name: 'Merge' });
      expect(!!merge || errors().length > 0).toBe(true);
    }, { timeout: 5000 });
    if (relink) expect(merge).toBeNull();
    if (merge) {
      await press(merge);
      await waitFor(() => expect(link().lorebookIds).toEqual([]), { timeout: 5000 });
    }
    expect.soft(read().data.characterBook?.entries.map(row => row.comment)).toEqual(relink ? ['Entry'] : ['Entry', 'Entry', 'Old link addition']);
    expect(link().lorebookIds).toEqual(relink ? [replacementId] : []);
    if (relink) expect(link().attachmentId).toBe('other-attachment');
  },
);

it.each(['unchanged', 'attached elsewhere', 'embedded deleted'] as const)('guards Create and open when the card or link changes (%s)', async (change) => {
  const { read, vault, link } = await mountCard(true);
  await characterDb.characterLorebookAttachments.put({ ...link(), lorebookIds: [] });
  vi.mocked(useLiveQuery).mockReturnValue(undefined);
  vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () => resolveAttachment(link(), vault()));
  vi.spyOn(characterDb.characterLorebookAttachments, 'get').mockImplementation(() => Dexie.Promise.resolve(structuredClone(link())));
  const create = vi.spyOn(characterDb, 'createLorebook').mockImplementation(async input => ({
    ...vault(), id: 'new-vault', name: input.name, description: input.description ?? '', book: input.book ?? createEmptyCharacterBook(input.name),
  }));
  vi.mocked(characterDb.getLorebook).mockImplementation(async id => id === 'new-vault' || id === vault().id ? { ...structuredClone(vault()), id } : undefined);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  vi.mocked(showEphemeralToast).mockClear();
  const errors = () => vi.mocked(showEphemeralToast).mock.calls.flatMap(([options]) =>
    options.type === 'error' ? [options.message ?? options.title] : []);
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: 'Attach lorebook' }))[0]);
  await press(screen.getByRole('button', { name: 'Open in vault' }));
  const confirm = await screen.findByRole('button', { name: 'Create and open' });
  if (change === 'attached elsewhere') {
    await act(async () => lorebookAttachmentService.attach(read().id, vault().id));
    expect(link().lorebookIds).toEqual([vault().id]);
  } else if (change === 'embedded deleted') {
    await act(async () => characterDb.updateCharacter(read().id, { data: { characterBook: undefined } }));
    expect(read().data.characterBook).toBeUndefined();
  }
  await press(confirm);
  if (change === 'unchanged') {
    await waitFor(() => expect(link().lorebookIds).toEqual(['new-vault']));
    expect(create).toHaveBeenCalledOnce();
  } else {
    await waitFor(() => expect(errors().length).toBeGreaterThan(0));
    expect.soft(create).not.toHaveBeenCalled();
    expect(link().lorebookIds).toEqual(change === 'attached elsewhere' ? [vault().id] : []);
  }
});

it.each(['unchanged', 'attached elsewhere', 'selected book deleted', 'selected book edited', 'embedded book edited'] as const)(
  'keeps the attachment safe when Replace is confirmed (%s)', async change => {
    const { read, vault, link, second, deleteSecond } = await mountCard(true, true);
    vi.spyOn(characterDb.characterLorebookAttachments, 'get').mockImplementation(() => Dexie.Promise.resolve(structuredClone(link())));
    vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () => {
      const active = link().lorebookIds.at(-1);
      const book = active && await characterDb.getLorebook(active);
      const attachment = lorebookAttachmentIdentity(link());
      return attachment ? [{ lorebookId: attachment.lorebookId, attachment, lorebook: book || null, missing: !book }] : [];
    });
    const oldLink = structuredClone(link());
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
    await press(screen.getByRole('button', { name: 'Replace' }));
    await press(screen.getByRole('button', { name: /Second book/ }));
    const confirmation = await screen.findByRole('alertdialog', { name: 'Replace attached lorebook?' });
    let expectedId = oldLink.attachmentId;
    if (change === 'attached elsewhere') {
      expect(await characterDb.getLorebook('third-book')).toBeDefined();
      let remote: CharacterLorebookAttachments | undefined;
      await act(async () => { remote = await lorebookAttachmentService.attach(read().id, 'third-book'); });
      expectedId = remote?.attachmentId;
    } else if (change === 'selected book deleted') {
      deleteSecond();
      expect(await characterDb.getLorebook(second.id)).toBeUndefined();
    } else if (change === 'selected book edited') {
      second.updatedAt = '2026-10-05';
    } else if (change === 'embedded book edited') {
      await act(async () => characterDb.updateCharacter(read().id, {
        data: { characterBook: { ...read().data.characterBook!, description: 'Saved in the other workspace' } },
      }));
    }
    vi.mocked(showEphemeralToast).mockClear();
    await press(within(confirmation).getByRole('button', { name: 'Replace' }));
    await waitFor(() => {
      const errors = vi.mocked(showEphemeralToast).mock.calls.some(([options]) => options.type === 'error');
      const copy = screen.queryByRole('alertdialog', { name: 'Copy 1 entry?' });
      expect(errors || !!copy).toBe(true);
    }, { timeout: 5000 });
    const expected = change === 'attached elsewhere' ? ['third-book'] : change === 'unchanged' ? [second.id] : [vault().id];
    expect(link().lorebookIds).toEqual(expected);
    if (change !== 'unchanged') expect(link().attachmentId).toBe(expectedId);
    expect(read().data.characterBook?.entries[0].content).toBe('Original embedded body');
  },
);

it.each([false, true])('attaches to the card selected when opening the picker (competing: %s)', async competing => {
  const { read, vault, link, second } = await mountCard(true, true);
  await act(async () => characterDb.characterLorebookAttachments.put({ ...link(), lorebookIds: [] }));
  vi.spyOn(characterDb.characterLorebookAttachments, 'get').mockImplementation(() => Dexie.Promise.resolve(structuredClone(link())));
  const attach = lorebookAttachmentService.attach.bind(lorebookAttachmentService);
  if (competing) vi.spyOn(lorebookAttachmentService, 'attach').mockImplementationOnce(async (...args) => {
    await attach(read().id, vault().id);
    return attach(...args);
  });
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: 'Attach lorebook' }))[0]);
  await press(screen.getByRole('button', { name: 'Attach' }));
  await press(screen.getByRole('button', { name: /Second book/ }));
  await waitFor(() => expect(link().lorebookIds).toEqual([competing ? vault().id : second.id]));
  if (competing) {
    expect(screen.queryByRole('alertdialog', { name: 'Copy 1 entry?' })).toBeNull();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  } else {
    expect(await screen.findByRole('alertdialog', { name: 'Copy 1 entry?' })).toBeTruthy();
  }
});

it.each([false, true])('opens the selected linked lorebook (competing: %s)', async competing => {
  const { vault } = await mountCard(true);
  const service = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(service.lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  const mark = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  const read = lorebookAttachmentService.readEmbeddedDecision.bind(lorebookAttachmentService);
  if (competing) vi.spyOn(lorebookAttachmentService, 'readEmbeddedDecision').mockImplementationOnce(async decision => {
    await characterDb.lorebooks.put({ ...vault(), updatedAt: '2026-08-01' });
    return read(decision);
  });
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
  await press(screen.getByRole('button', { name: 'Open in vault' }));
  if (competing) {
    expect(mark).not.toHaveBeenCalled();
    expect(screen.getByTitle('Back to characters')).toBeTruthy();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not open vault lorebook', type: 'error' }));
  } else {
    expect(mark).toHaveBeenCalledExactlyOnceWith(vault().id);
    expect(await screen.findByTitle('Back to vault')).toBeTruthy();
  }
});

it.each((['Duplicate', 'Export', 'Delete'] as const).flatMap(action =>
  [false, true].map(competing => ({ action, competing }))))('guards $action from the vault list (competing: $competing)', async ({ action, competing }) => {
  const { vault, link } = await mountCard(true);
  await press(screen.getByTitle('Back to characters'));
  const added = vi.spyOn(characterDb.lorebooks, 'add').mockImplementation(book => Dexie.Promise.resolve(book.id));
  vi.spyOn(characterDb.lorebookCustomContext, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  const deleted = vi.spyOn(characterDb, 'deleteLorebook').mockResolvedValue(undefined);
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  await screen.findByRole('heading', { name: vault().name });
  if (competing && action !== 'Delete') {
    const read = lorebookAttachmentService.readVaultDecision.bind(lorebookAttachmentService);
    vi.spyOn(lorebookAttachmentService, 'readVaultDecision').mockImplementationOnce(async (...args) => {
      const selected = await read(...args);
      await characterDb.lorebooks.put({ ...vault(), updatedAt: '2026-09-01' });
      return selected;
    });
  }
  await press(screen.getByTitle(action));
  if (action === 'Delete') {
    const dialog = await screen.findByRole('alertdialog', { name: /Delete lorebook/ });
    if (competing) await act(async () => characterDb.characterLorebookAttachments.put({ ...link(), attachmentId: 'new-link' }));
    await press(within(dialog).getByRole('button', { name: 'Confirm' }));
  }
  const effect = { Duplicate: added, Export: download, Delete: deleted }[action];
  expect(effect).toHaveBeenCalledTimes(competing ? 0 : 1);
  if (competing) expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
});

it.each([false, true])('exports the vault selected in the backup confirmation (competing: %s)', async competing => {
  const { read, vault, link } = await mountCard(true);
  vi.spyOn(characterDb.characterLorebookAttachments, 'toArray').mockImplementation(() =>
    Dexie.Promise.resolve([structuredClone(link())]));
  vi.spyOn(characterDb, 'iterateAllCharacters').mockImplementation(async function* () { yield read(); });
  vi.spyOn(characterDb, 'iterateAllLorebooks').mockImplementation(async function* () { yield vault(); });
  await press(screen.getByTitle('Back to characters'));
  const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  await press(screen.getByRole('button', { name: 'Backup vault' }));
  const confirm = await screen.findByRole('button', { name: 'Download ZIP' });
  if (competing) {
    await act(async () => characterDb.updateLorebook(vault().id, { description: 'New saved book description' }));
  }
  await press(confirm);
  if (competing) {
    expect(download).not.toHaveBeenCalled();
    expect(await screen.findByText('The vault changed. Open Backup vault again to confirm.')).toBeTruthy();
  } else {
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    const zip = await JSZip.loadAsync(await download.mock.lastCall![0].arrayBuffer());
    expect(JSON.parse(await zip.file('manifest.json')!.async('string')).counts).toEqual({ characters: 1, lorebooks: 1 });
  }
});

it.each(['unchanged', 'same book reattached'] as const)(
  'detaches only the displayed attachment (%s)', async change => {
    const { read, vault, link } = await mountCard(true);
    vi.spyOn(characterDb.characterLorebookAttachments, 'get').mockImplementation(() => Dexie.Promise.resolve(structuredClone(link())));
    vi.spyOn(characterDb.characterLorebookAttachments, 'delete').mockImplementation(() => {
      link().lorebookIds = [];
      return Dexie.Promise.resolve();
    });
    let fresh: CharacterLorebookAttachments | undefined;
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
    const detach = screen.getByTitle('Detach');
    if (change !== 'unchanged') {
      const getCharacter = vi.mocked(characterDb.getCharacter);
      const readCharacter = getCharacter.getMockImplementation()!;
      getCharacter.mockImplementationOnce(async id => {
        fresh = await lorebookAttachmentService.attach(read().id, vault().id);
        return readCharacter(id);
      });
    }
    vi.mocked(showEphemeralToast).mockClear();
    await press(detach);
    await waitFor(() => {
      const errors = vi.mocked(showEphemeralToast).mock.calls.some(([options]) => options.type === 'error');
      expect(errors || link().lorebookIds.length === 0).toBe(true);
    }, { timeout: 5000 });
    if (change === 'unchanged') expect(link().lorebookIds).toEqual([]);
    else {
      expect(fresh?.attachmentId).not.toBe('attachment');
      expect(link().lorebookIds).toEqual([vault().id]);
      expect(link().attachmentId).toBe(fresh?.attachmentId);
    }
  },
);

it.each(['unchanged', 'replaced embedded book', 'changed attachment'] as const)(
  'delete approval stays bound to the original book and link (%s)', async change => {
    const observers = new Set<() => Promise<void>>();
    vi.mocked(observeDexie).mockImplementation((read: () => unknown) => ({
      subscribe(observer: { next: (value: unknown) => void }) {
        const publish = async () => { observer.next(await read()); };
        observers.add(publish);
        return { unsubscribe: () => { observers.delete(publish); } };
      },
    }) as unknown as ReturnType<typeof observeDexie>);
    const { read, vault, link, second } = await mountCard(true, true);
    vi.spyOn(characterDb.characterLorebookAttachments, 'get').mockImplementation(() => Dexie.Promise.resolve(structuredClone(link())));
    vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () => {
      const id = link().lorebookIds.at(-1);
      const book = id && await characterDb.getLorebook(id);
      const attachment = lorebookAttachmentIdentity(link());
      return attachment ? [{ lorebookId: attachment.lorebookId, attachment, lorebook: book || null, missing: !book }] : [];
    });
    vi.spyOn(characterDb.characterLorebookAttachments, 'delete').mockImplementation(() => {
      link().lorebookIds = [];
      return Dexie.Promise.resolve();
    });
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    await screen.findAllByRole('button', { name: 'Attached: Embedded' });
    await press(screen.getByRole('button', { name: /Lorebook 1 entry.*Settings/ }));
    await press(screen.getByRole('button', { name: 'Delete Lorebook' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Delete this lorebook?' });
    const initialPrompt = confirm.textContent;
    if (change !== 'unchanged') {
      await act(async () => {
        if (change === 'changed attachment') {
          await lorebookAttachmentService.attach(read().id, second.id);
          vi.mocked(useLiveQuery).mockReturnValue({ characterId: read().id, identity: lorebookAttachmentIdentity(link()) });
        }
        const embedded = read().data.characterBook!;
        const next = change === 'replaced embedded book'
          ? { ...embedded, name: 'New embedded book', entries: [{
            ...embedded.entries[0], entryIdentity: 'new-row', comment: 'Newly saved entry', content: 'Newly saved body',
          }] }
          : embedded;
        await characterDb.updateCharacter(read().id, { data: { characterBook: next } });
        await Promise.all([...observers].map(publish => publish()));
      });
      if (change === 'replaced embedded book') {
        expect(screen.getByDisplayValue('New embedded book')).toBeTruthy();
        expect(read().data.characterBook?.entries[0].content).toBe('Newly saved body');
      } else {
        await screen.findAllByRole('button', { name: 'Attached: Second book' });
        expect(link().lorebookIds).toEqual([second.id]);
      }
      expect(confirm.textContent).toBe(initialPrompt);
    }
    vi.mocked(showEphemeralToast).mockClear();
    await press(within(confirm).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(
      !read().data.characterBook || vi.mocked(showEphemeralToast).mock.calls.some(([options]) => options.type === 'error'),
    ).toBe(true), { timeout: 5000 });
    if (change === 'unchanged') {
      expect(read().data.characterBook).toBeUndefined();
      expect(link().lorebookIds).toEqual([]);
    } else {
      expect.soft(read().data.characterBook?.entries[0].content).toBe(change === 'replaced embedded book' ? 'Newly saved body' : 'Original embedded body');
      expect(link().lorebookIds).toEqual([change === 'changed attachment' ? second.id : vault().id]);
    }
  },
);

it.each(['success', 'prepare fails', 'write fails', 'refresh fails and discard', 'refresh fails and retry', 'relink before retry'] as const)(
  'separates the replacement attachment from optional copy preparation (%s)', async outcome => {
    const { read, link, second, vault } = await mountCard(true, true);
    vi.spyOn(characterDb.characterLorebookAttachments, 'get').mockImplementation(() => Dexie.Promise.resolve(structuredClone(link())));
    const resolve = vi.mocked(lorebookAttachmentService.resolve);
    resolve.mockImplementation(async () => {
      const active = link().lorebookIds.at(-1);
      const book = active && await characterDb.getLorebook(active);
      const attachment = lorebookAttachmentIdentity(link());
      return attachment ? [{ lorebookId: attachment.lorebookId, attachment, lorebook: book || null, missing: !book }] : [];
    });
    const attach = lorebookAttachmentService.attach.bind(lorebookAttachmentService);
    const attachSpy = vi.spyOn(lorebookAttachmentService, 'attach');
    if (outcome === 'prepare fails') {
      vi.spyOn(lorebookAttachmentService, 'resumeEmbeddedCopiesToVault').mockRejectedValueOnce(new Error('Fixture attachment preparation failed'));
    } else if (outcome === 'write fails') {
      vi.mocked(characterDb.characterLorebookAttachments.put).mockImplementationOnce(() =>
        Dexie.Promise.reject(new Error('Fixture attachment write failed')));
    } else if (outcome !== 'success') {
      attachSpy.mockImplementationOnce(async (...args) => {
        const result = await attach(...args);
        resolve.mockRejectedValueOnce(new Error('Fixture attachment refresh failed'));
        return result;
      });
    }
    const original = structuredClone(link());
    const originalBook = structuredClone(read().data.characterBook);
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
    await press(screen.getByRole('button', { name: 'Replace' }));
    await press(screen.getByRole('button', { name: /Second book/ }));
    if (outcome === 'prepare fails') {
      const failure = await screen.findByRole('alertdialog', { name: 'Could not prepare lorebook attachment' });
      expect(attachSpy).not.toHaveBeenCalled();
      expect(link()).toEqual(original);
      await press(within(failure).getByRole('button', { name: 'Retry' }));
    }
    const confirm = await screen.findByRole('alertdialog', { name: 'Replace attached lorebook?' });
    await press(within(confirm).getByRole('button', { name: 'Replace' }));
    if (outcome === 'write fails') {
      const failure = await screen.findByRole('alertdialog', { name: 'Could not attach lorebook' });
      await press(within(failure).getByRole('button', { name: 'Discard' }));
      expect(link()).toEqual(original);
    } else {
      const applied = structuredClone(link());
      expect(applied.lorebookIds).toEqual([second.id]);
      expect(applied.attachmentId).not.toBe(original.attachmentId);
      if (outcome.startsWith('refresh fails') || outcome === 'relink before retry') {
        const failure = await screen.findByRole('alertdialog', { name: 'Could not prepare lorebook copy' });
        if (outcome === 'relink before retry') {
          const third = await characterDb.getLorebook('third-book');
          expect(third).toBeDefined();
          await characterDb.characterLorebookAttachments.put({
            ...link(), lorebookIds: [third!.id], attachmentId: 'new-attachment', updatedAt: '2026-05-01',
          });
          vi.mocked(showEphemeralToast).mockClear();
        }
        await press(within(failure).getByRole('button', { name: outcome.endsWith('discard') ? 'Discard' : 'Retry' }));
      }
      if (outcome === 'success' || outcome === 'prepare fails' || outcome === 'refresh fails and retry') {
        const copy = await screen.findByRole('alertdialog', { name: 'Copy 1 entry?' });
        await press(within(copy).getByRole('button', { name: 'Cancel' }));
      } else if (outcome === 'relink before retry') {
        await waitFor(() => expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
          type: 'error', message: 'The lorebook attachment changed. Try again.',
        })));
        expect(link()).toMatchObject({ lorebookIds: ['third-book'], attachmentId: 'new-attachment' });
      }
      if (outcome !== 'relink before retry') expect(link()).toEqual(applied);
    }
    expect(screen.queryByRole('alertdialog', { name: /^Copy \d entr/ })).toBeNull();
    expect(read().data.characterBook).toEqual(originalBook);
    expect(vault().book.entries).toEqual(originalBook?.entries);
    expect(attachSpy).toHaveBeenCalledOnce();
  },
);

it.each((['Merge', 'Replace'] as const).flatMap(choice =>
  (['no delivery', 'already delivered', 'pending', 'late delivery', 'recovery fails', 'conflicting delivery'] as const)
    .map(state => ({ choice, state })),
))('$choice uses the actual latest source with another card delivery ($state)', async ({ choice, state }) => {
  const { read, vault, link, setBook } = await mountCard(true);
  vi.spyOn(characterDb.chatRuns, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  const pending = state !== 'no delivery';
  let donor = { ...structuredClone(read()), id: 'donor', name: 'Donor' };
  let donorLink: CharacterLorebookAttachments = { ...structuredClone(link()), characterId: donor.id, attachmentId: 'donor-link' };
  const writeCard = vi.mocked(characterDb.characters.put).getMockImplementation()!;
  const writeLink = vi.mocked(characterDb.characterLorebookAttachments.put).getMockImplementation()!;
  vi.mocked(characterDb.getCharacter).mockImplementation(async id => structuredClone(id === donor.id ? donor : read()));
  vi.mocked(characterDb.characters.get).mockImplementation((id: unknown) => {
    const card = id === donor.id ? donor : read();
    return Dexie.Promise.resolve(card.id === id ? structuredClone(card) : undefined);
  });
  vi.mocked(characterDb.characters.put).mockImplementation(card => {
    if (card.id !== donor.id) return writeCard(card);
    donor = structuredClone(card);
    return Dexie.Promise.resolve(card.id);
  });
  vi.mocked(characterDb.getCharacterLorebookAttachments).mockImplementation(async id =>
    structuredClone(id === donor.id ? donorLink : link()));
  vi.mocked(characterDb.characterLorebookAttachments.put).mockImplementation(row => {
    if (row.characterId !== donor.id) return writeLink(row);
    donorLink = structuredClone(row);
    return Dexie.Promise.resolve(row.characterId);
  });
  vi.spyOn(characterDb.characterLorebookAttachments, 'delete').mockImplementation(() => {
    link().lorebookIds = [];
    return Dexie.Promise.resolve();
  });
  const queueDelivery = async () => {
    const book = donor.data.characterBook!;
    await lorebookAttachmentService.saveCharacterForLinkedSync(donor.id, { data: {
      characterBook: { ...book, entries: [...book.entries, {
        ...createBlankLorebookEntry(1), name: 'Donor entry', content: 'Saved on the linked donor card',
      }] },
    } });
    expect(donorLink.pendingEmbeddedSync).toBeDefined();
  };
  if (pending && state !== 'late delivery') await queueDelivery();
  vi.mocked(characterDb.getCharacterIdsLinkedToLorebook).mockImplementation(async () => [read().id, donor.id]);
  if (state === 'already delivered') {
    await lorebookAttachmentService.resumeEmbeddedCopiesToVault(vault().id);
    expect(vault().book.entries.at(-1)?.content).toBe('Saved on the linked donor card');
    expect(donorLink.pendingEmbeddedSync).toBeUndefined();
  }
  if (state === 'conflicting delivery') {
    const current = vault();
    await characterDb.lorebooks.put({ ...current, updatedAt: '2026-05-01', book: {
      ...current.book, entries: [{ ...current.book.entries[0], content: 'Competing vault body' }],
    } });
  }
  const originalLink = structuredClone(link());
  const originalBook = structuredClone(read().data.characterBook);
  const originalVault = structuredClone(vault());
  if (state === 'recovery fails') {
    const transaction = vi.mocked(characterDb.transaction).getMockImplementation()!;
    vi.mocked(characterDb.transaction).mockImplementation((...args: unknown[]) => {
      const initial = structuredClone({ donor, donorLink });
      return (transaction as (...parts: unknown[]) => Dexie.Promise<unknown>)(...args).catch(error => {
        donor = initial.donor;
        donorLink = initial.donorLink;
        throw error;
      });
    });
    vi.mocked(characterDb.lorebooks.put).mockImplementationOnce(() => Dexie.Promise.reject(new Error('Fixture delivery failed')));
  }
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
  await press(screen.getByTitle('Copy into embedded character lorebook (replace or merge)'));
  if (state === 'recovery fails') {
    const failure = await screen.findByRole('alertdialog', { name: 'Could not prepare lorebook copy' });
    expect(screen.queryByRole('alertdialog', { name: /^Copy \d entr/ })).toBeNull();
    expect(link()).toEqual(originalLink);
    expect(read().data.characterBook).toEqual(originalBook);
    expect(vault()).toEqual(originalVault);
    expect(donorLink.pendingEmbeddedSync).toBeDefined();
    await press(within(failure).getByRole('button', { name: 'Retry' }));
  }
  const sourceCount = pending && state !== 'late delivery' && state !== 'conflicting delivery' ? 2 : 1;
  const confirm = await screen.findByRole('alertdialog', { name: `Copy ${sourceCount} ${sourceCount === 1 ? 'entry' : 'entries'}?` });
  if (state === 'conflicting delivery') {
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'info', title: 'Linked lorebook sync is pending',
    }));
    expect(donorLink.synchronization?.conflict).toBe(true);
    expect(donor.data.characterBook?.entries.at(-1)?.content).toBe('Saved on the linked donor card');
  }
  if (state === 'late delivery') {
    await queueDelivery();
    vi.mocked(showEphemeralToast).mockClear();
    expect(vault()).toEqual(originalVault);
  }
  const writesBeforeApproval = setBook.mock.calls.length;
  await press(within(confirm).getByRole('button', { name: choice }));
  if (state === 'late delivery') {
    await waitFor(() => expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'Linked lorebook changes are pending. Please try again.',
    })), { timeout: 5000 });
    expect(link()).toEqual(originalLink);
    expect(read().data.characterBook).toEqual(originalBook);
    expect(vault()).toEqual(originalVault);
    expect(donorLink.pendingEmbeddedSync).toBeDefined();
    expect(setBook).toHaveBeenCalledTimes(writesBeforeApproval);
    return;
  }
  const expectedBody = state === 'conflicting delivery' ? 'Competing vault body'
    : pending ? 'Saved on the linked donor card' : 'Original embedded body';
  await waitFor(() => {
    expect(setBook.mock.calls.length).toBeGreaterThan(writesBeforeApproval);
    expect(read().data.characterBook?.entries.at(-1)?.content).toBe(expectedBody);
    expect(link().lorebookIds).toEqual(choice === 'Merge' ? [] : [vault().id]);
  }, { timeout: 5000 });
  expect(vault().book.entries.at(-1)?.content).toBe(expectedBody);
  expect(donorLink.pendingEmbeddedSync).toBeUndefined();
});

it.each([
  'no donor edit', 'donor queued before opening', 'donor recovery fails', 'donor queued during review',
  'donor queued during snapshot', 'source relinked during review', 'source deleted during review',
  'vault deleted during review', 'replacement read fails', 'snapshot write fails',
  'donor queued after list export', 'donor queued during list review',
] as const)(
  'guards Replace vault book after %s', async scenario => {
    const { read, vault, link, second } = await mountCard(true, true);
    const vaultBody = 'Fixture independent vault body';
    const revisedBook = { ...vault().book, entries: vault().book.entries.map(entry => ({ ...entry, content: vaultBody })) };
    await characterDb.lorebooks.put({ ...vault(), updatedAt: '2026-04-01', book: revisedBook });
    const donor: Character = { ...structuredClone(read()), id: 'donor', name: 'Donor', data: { ...read().data, characterBook: structuredClone(revisedBook) } };
    let other = donor;
    let sourceDeleted = false;
    let donorLink: CharacterLorebookAttachments = { ...structuredClone(link()), characterId: donor.id, attachmentId: 'donor-link' };
    const writeCard = vi.mocked(characterDb.characters.put).getMockImplementation()!;
    const writeLink = vi.mocked(characterDb.characterLorebookAttachments.put).getMockImplementation()!;
    const getCard = (id: string) => id === donor.id ? other : id === read().id && !sourceDeleted ? read() : undefined;
    vi.mocked(characterDb.getCharacter).mockImplementation(async id => structuredClone(getCard(id)));
    vi.mocked(characterDb.characters.get).mockImplementation((id: unknown) => {
      return Dexie.Promise.resolve(typeof id === 'string' ? structuredClone(getCard(id)) : undefined);
    });
    vi.mocked(characterDb.characters.put).mockImplementation(card => {
      if (card.id !== donor.id) return writeCard(card);
      other = structuredClone(card);
      return Dexie.Promise.resolve(card.id);
    });
    vi.mocked(characterDb.getCharacterLorebookAttachments).mockImplementation(async id =>
      structuredClone(id === donor.id ? donorLink : link()));
    vi.mocked(characterDb.characterLorebookAttachments.put).mockImplementation(row => {
      if (row.characterId !== donor.id) return writeLink(row);
      donorLink = structuredClone(row);
      return Dexie.Promise.resolve(row.characterId);
    });
    vi.mocked(characterDb.getCharacterIdsLinkedToLorebook).mockImplementation(async () => [read().id, donor.id]);
    const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
    vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    const prepareSnapshot = async (book: VaultLorebook) => ({
      lorebookId: book.id, source: 'auto' as const, payload: { name: book.name, book: book.book, tags: book.tags }, payloadHash: 'hash',
    });
    const prepare = vi.spyOn(lorebookSnapshotService, 'prepareSnapshot').mockImplementation(prepareSnapshot);
    vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
    const history: CharacterBook[] = [];
    const snapshot = vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async input => {
      history.push(structuredClone(input.payload.book));
      return { ...input, id: 'history-fixture', createdAt: 'now' };
    });
    vi.spyOn(characterDb.chatRuns, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
    const queueDelivery = async () => {
      const book = other.data.characterBook!;
      await lorebookAttachmentService.saveCharacterForLinkedSync(donor.id, {
        data: { characterBook: { ...book, entries: [...book.entries, {
          ...createBlankLorebookEntry(1), entryIdentity: 'donor-entry', name: 'Donor addition', content: 'Durably saved donor addition',
        }] } },
      });
      expect(donorLink.pendingEmbeddedSync).toBeDefined();
    };
    const contents = (book: CharacterBook | undefined) => book?.entries.map(entry => entry.content);
    const donorBody = 'Durably saved donor addition';
    const originalVault = structuredClone(vault());
    const originalBook = structuredClone(read().data.characterBook);
    const originalLink = structuredClone(link());
    const recoveryFails = scenario === 'donor recovery fails';
    const fromExport = scenario === 'donor queued after list export' || scenario === 'donor queued during list review';
    if (scenario === 'donor queued before opening' || recoveryFails) await queueDelivery();
    if (recoveryFails) {
      const transaction = vi.mocked(characterDb.transaction).getMockImplementation()!;
      vi.mocked(characterDb.transaction).mockImplementation((...args: unknown[]) => {
        const initial = structuredClone({ other, donorLink });
        return (transaction as (...parts: unknown[]) => Dexie.Promise<unknown>)(...args).catch(error => {
          other = initial.other;
          donorLink = initial.donorLink;
          throw error;
        });
      });
      vi.mocked(characterDb.lorebooks.put).mockImplementationOnce(() => Dexie.Promise.reject(new Error('Could not deliver the donor edit')));
    }
    if (fromExport) {
      await characterDb.characterLorebookAttachments.put({
        ...link(), synchronization: { lorebookId: vault().id, conflict: true },
      });
      await press(screen.getByTitle('Back to characters'));
      await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
      const heading = await screen.findByRole('heading', { name: vault().name });
      const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
      vi.mocked(showEphemeralToast).mockClear();
      await press(within(heading.closest('article')!).getByTitle('Export'));
      expect(download).toHaveBeenCalledOnce();
      const action = vi.mocked(showEphemeralToast).mock.calls.find(([toast]) => toast.action?.label === 'Review linked copies')?.[0].action;
      expect(action).toBeDefined();
      if (scenario === 'donor queued after list export') await queueDelivery();
      await act(async () => action!.onClick());
    } else {
      await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
      await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
      await press(screen.getByRole('button', { name: 'Open in vault' }));
      if (recoveryFails) {
        const failure = await screen.findByRole('alertdialog', { name: 'Could not open vault lorebook' }, { timeout: 5000 });
        expect(screen.queryByRole('button', { name: 'Replace vault book' })).toBeNull();
        expect(vault()).toEqual(originalVault);
        expect(snapshot).not.toHaveBeenCalled();
        expect(link()).toEqual(originalLink);
        expect(contents(other.data.characterBook)).toEqual([vaultBody, donorBody]);
        expect(donorLink.pendingEmbeddedSync).toBeDefined();
        await press(within(failure).getByRole('button', { name: 'Retry' }));
      }
    }
    const replace = await screen.findByRole('button', { name: 'Replace vault book' }, { timeout: 5000 });
    const delivered = scenario === 'donor queued before opening' || scenario === 'donor queued after list export' || recoveryFails;
    const late = scenario === 'donor queued during review' || scenario === 'donor queued during list review' || scenario === 'donor queued during snapshot';
    const expired = late || scenario === 'source relinked during review' || scenario === 'source deleted during review'
      || scenario === 'vault deleted during review';
    expect(contents(vault().book)).toEqual(delivered ? [vaultBody, donorBody] : [vaultBody]);
    expect(donorLink.pendingEmbeddedSync).toBeUndefined();
    expect(snapshot).not.toHaveBeenCalled();

    if (scenario === 'donor queued during review' || scenario === 'donor queued during list review') await queueDelivery();
    if (scenario === 'donor queued during snapshot') prepare.mockImplementationOnce(async book => {
      await queueDelivery();
      return prepareSnapshot(book);
    });
    if (scenario === 'source relinked during review') await characterDb.characterLorebookAttachments.put({
      ...link(), lorebookIds: [second.id], attachmentId: 'replacement-link',
    });
    if (scenario === 'source deleted during review') sourceDeleted = true;
    if (scenario === 'vault deleted during review') vi.mocked(characterDb.getLorebook).mockResolvedValue(undefined);
    if (scenario === 'replacement read fails') vi.mocked(characterDb.getCharacter).mockRejectedValueOnce(new Error('Could not read the replacement source'));
    if (scenario === 'snapshot write fails') snapshot.mockRejectedValueOnce(new Error('Could not save the snapshot'));

    vi.mocked(showEphemeralToast).mockClear();
    await press(replace);
    if (scenario === 'replacement read fails' || scenario === 'snapshot write fails') {
      const retry = await screen.findByRole('button', { name: 'Retry' });
      expect(vault()).toEqual(originalVault);
      expect(history).toEqual([]);
      expect(contents(other.data.characterBook)).toEqual([vaultBody]);
      expect(donorLink.pendingEmbeddedSync).toBeUndefined();
      await press(retry);
    }
    if (expired) {
      expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: 'Could not replace vault lorebook' }));
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Replace vault book' })).toBeNull();
      expect(snapshot).not.toHaveBeenCalled();
      expect(vault()).toEqual(originalVault);
      expect(read().data.characterBook).toEqual(originalBook);
      expect(contents(other.data.characterBook)).toEqual(late ? [vaultBody, donorBody] : [vaultBody]);
      expect(!!donorLink.pendingEmbeddedSync).toBe(late);
      if (scenario === 'source relinked during review') expect(link().attachmentId).toBe('replacement-link');
      return;
    }
    expect(history.map(contents)).toEqual([delivered ? [vaultBody, donorBody] : [vaultBody]]);
    expect(contents(vault().book)).toEqual(['Original embedded body']);
    expect(contents(other.data.characterBook)).toEqual(['Original embedded body']);
    expect(donorLink.pendingEmbeddedSync).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Replace vault book' })).toBeNull();
  },
);

it.each(['no pending delivery', 'queued after opening', 'recovery fails'] as const)('exports a vault editor book with a late linked delivery (%s)', async queued => {
  const { read, vault, link } = await mountCard(true);
  await press(screen.getByTitle('Back to characters'));
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  const recover = vi.spyOn(lorebookAttachmentService, 'resumeDeferredVaultCopy');
  const capture = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
  const previous = vault().book.entries[0].content;
  await press(await screen.findByRole('heading', { name: vault().name }));
  const control = await screen.findByTitle('Export SillyTavern JSON');
  await waitFor(() => expect(recover).toHaveBeenCalledWith(vault().id));

  const latest = 'Saved after the vault editor opened';
  if (queued !== 'no pending delivery') {
    const book = read().data.characterBook!;
    await act(async () => {
      await lorebookAttachmentService.saveCharacterForLinkedSync(read().id, {
        data: { characterBook: { ...book, entries: book.entries.map(entry => ({ ...entry, content: latest })) } },
      });
    });
    expect(read().data.characterBook?.entries[0].content).toBe(latest);
    expect(link().pendingEmbeddedSync).toBeDefined();
    expect(vault().book.entries[0].content).toBe(previous);
  }
  if (queued === 'recovery fails') {
    vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('Could not deliver linked edit'));
    await press(control);
    expect(capture).not.toHaveBeenCalled();
    expect(vault().book.entries[0].content).toBe(previous);
    expect(link().pendingEmbeddedSync).toBeDefined();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: 'Could not export lorebook' }));
  }
  await press(control);
  expect(capture).toHaveBeenCalledOnce();
  const payload = JSON.parse(await capture.mock.lastCall![0].text());
  const expected = queued !== 'no pending delivery' ? latest : previous;
  expect.soft(vault().book.entries[0].content).toBe(expected);
  expect.soft(payload.entries['0'].content).toBe(expected);
  expect.soft(link().pendingEmbeddedSync).toBeUndefined();
});

it.each(['clean editor', 'intervening local save', 'retry local save', 'discard local save'] as const)('applies a held vault replacement with %s', async state => {
  const { vault, read, link } = await mountCard(true);
  const original = vault();
  const vaultBody = 'Vault body under review';
  const vaultTitle = 'Vault title under review';
  await characterDb.lorebooks.put({ ...original, name: vaultTitle, updatedAt: '2026-04-01', book: {
    ...original.book, name: vaultTitle, entries: original.book.entries.map(entry => ({ ...entry, content: vaultBody })),
  } });
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  vi.spyOn(characterDb.chatRuns, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  const history: CharacterBook[] = [];
  vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async input => {
    history.push(structuredClone(input.payload.book));
    return { ...input, id: 'history', createdAt: 'now' };
  });
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: /^Attached:/ }))[0]);
  await press(screen.getByRole('button', { name: 'Open in vault' }));
  const replace = await screen.findByRole('button', { name: 'Replace vault book' });
  const primary = read().data.characterBook!.entries[0].content;
  const control = screen.getByRole('textbox', { name: 'Lorebook name' });
  const action = state === 'retry local save' ? 'Retry lorebook save' : 'Discard unsaved edits';
  const fails = state === 'retry local save' || state === 'discard local save';
  const newTitle = 'Pending local title';
  if (state !== 'clean editor') {
    if (fails) vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('Temporary title save failure'));
    await act(async () => {
      control.focus();
      fireEvent.change(control, { target: { value: newTitle } });
      fireEvent.blur(control);
    });
    if (fails) expect(screen.getByRole('button', { name: action })).toBeTruthy();
  }
  await press(replace);
  if (fails) {
    expect(vault().name).toBe(vaultTitle);
    expect(vault().book.entries[0].content).toBe(vaultBody);
    expect(history).toEqual([]);
    expect(link().pendingEmbeddedSync).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Replace vault book' })).toBeTruthy();
    await press(screen.getByRole('button', { name: action }));
    await press(await screen.findByRole('button', { name: 'Replace vault book' }));
  }
  const replaced = state === 'clean editor' || state === 'discard local save';
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Replace vault book' })).toBeNull(), { timeout: 5000 });
  expect(vault().name).toBe(replaced ? 'Embedded' : newTitle);
  expect(vault().book.entries[0].content).toBe(replaced ? primary : vaultBody);
  expect(history.map(book => book.entries[0].content)).toEqual(replaced ? [vaultBody] : []);
  expect(link().pendingEmbeddedSync).toBeUndefined();
  expect(screen.queryByRole('button', { name: 'Replace vault book' })).toBeNull();
});

it.each(['no pending delivery', 'queued after opening', 'recovery fails'] as const)('saves a manual vault snapshot with a late linked delivery (%s)', async queued => {
  const { read, vault, link } = await mountCard(true);
  await press(screen.getByTitle('Back to characters'));
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  vi.spyOn(characterDb, 'getLorebookSnapshotMetadata').mockResolvedValue([]);
  const recover = vi.spyOn(lorebookAttachmentService, 'resumeDeferredVaultCopy');
  const saved: CharacterBook[] = [];
  vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async input => {
    saved.push(structuredClone(input.payload.book));
    return { ...input, id: 'history', createdAt: 'now' };
  });
  const previous = vault().book.entries[0].content;
  await press(await screen.findByRole('heading', { name: vault().name }));
  await waitFor(() => expect(recover).toHaveBeenCalledWith(vault().id));

  const latest = 'Saved after the vault editor opened';
  if (queued !== 'no pending delivery') {
    const book = read().data.characterBook!;
    await act(async () => {
      await lorebookAttachmentService.saveCharacterForLinkedSync(read().id, {
        data: { characterBook: { ...book, entries: book.entries.map(entry => ({ ...entry, content: latest })) } },
      });
    });
    expect(read().data.characterBook?.entries[0].content).toBe(latest);
    expect(link().pendingEmbeddedSync).toBeDefined();
    expect(vault().book.entries[0].content).toBe(previous);
  }
  await press(screen.getByTitle('Open revisions'));
  const snapshot = await screen.findByRole('button', { name: 'Save snapshot' });
  if (queued === 'recovery fails') {
    vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('Could not deliver linked edit'));
    await press(snapshot);
    expect(saved).toEqual([]);
    expect(vault().book.entries[0].content).toBe(previous);
    expect(link().pendingEmbeddedSync).toBeDefined();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', title: 'Save failed' }));
  }
  await press(snapshot);
  await waitFor(() => expect(saved).toHaveLength(1), { timeout: 5000 });
  const expected = queued !== 'no pending delivery' ? latest : previous;
  expect.soft(saved[0].entries[0].content).toBe(expected);
  expect.soft(vault().book.entries[0].content).toBe(expected);
  expect.soft(link().pendingEmbeddedSync).toBeUndefined();
});

it.each(['leave the old review', 'expired with new review', 'successful with new review'] as const)(
  'retains the current vault review after an earlier attempt completes (%s)', async next => {
  const otherCard = { ...structuredClone(character), id: 'other-owner', name: 'Second owner' };
  const { vault, read, link, second } = await mountCard(true, true, next === 'successful with new review' ? [otherCard] : []);
  const first = vault();
  await characterDb.lorebooks.put({ ...first, updatedAt: '2026-04-01', book: {
    ...first.book, entries: first.book.entries.map(entry => ({ ...entry, content: 'First vault copy' })),
  } });
  second.book = { ...second.book, entries: second.book.entries.map(entry => ({ ...entry, content: 'Second vault copy' })) };
  otherCard.data.characterBook = structuredClone(read().data.characterBook);
  const otherLink = { ...structuredClone(link()), characterId: otherCard.id, lorebookIds: [second.id], attachmentId: 'second-owner-link' };
  if (next === 'successful with new review') {
    vi.mocked(characterDb.getCharacter).mockImplementation(async id => structuredClone(id === otherCard.id ? otherCard : read()));
    vi.mocked(characterDb.getCharacterLorebookAttachments).mockImplementation(async id => structuredClone(id === otherCard.id ? otherLink : link()));
    vi.mocked(characterDb.getCharacterIdsLinkedToLorebook).mockImplementation(async id => id === second.id ? [otherCard.id] : [read().id]);
    vi.spyOn(characterDb.chatRuns, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  }
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  const history = vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async input =>
    ({ ...input, id: 'historical', createdAt: 'now' }));
  let release!: () => void;
  const preimage = new Promise<void>(resolve => { release = resolve; });
  const prepare = vi.spyOn(lorebookSnapshotService, 'prepareSnapshot').mockImplementationOnce(async book => {
    await preimage;
    return { lorebookId: book.id, source: 'auto', payload: { name: book.name, book: book.book, tags: [] }, payloadHash: 'hash' };
  });
  const replace = vi.spyOn(lorebookSnapshotService, 'replaceEmbeddedInVault');
  const openReview = async () => {
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    await press((await screen.findAllByRole('button', { name: /^Attached:/ }))[0]);
    await press(screen.getByRole('button', { name: 'Open in vault' }));
    return screen.findByRole('button', { name: 'Replace vault book' });
  };
  await press(await openReview());
  await waitFor(() => expect(prepare).toHaveBeenCalledOnce());
  try {
    await press(screen.getByTitle('Back to vault'));
    expect(screen.queryByRole('button', { name: 'Replace vault book' })).toBeNull();
    if (next === 'successful with new review') {
      vi.mocked(useLiveQuery).mockReturnValue({ characterId: otherCard.id, identity: lorebookAttachmentIdentity(otherLink) });
      vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () => resolveAttachment(otherLink, second));
      await press(await screen.findByRole('heading', { name: otherCard.name }));
      await openReview();
    } else {
      await characterDb.characterLorebookAttachments.put({ ...link(), lorebookIds: [second.id], attachmentId: 'different-attachment' });
      vi.mocked(useLiveQuery).mockReturnValue({ characterId: read().id, identity: lorebookAttachmentIdentity(link()) });
      vi.mocked(lorebookAttachmentService.resolve).mockImplementation(async () => resolveAttachment(link(), second));
      if (next === 'expired with new review') {
        await press(await screen.findByRole('heading', { name: read().name }));
        await openReview();
      }
    }
    if (next !== 'leave the old review') {
      expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
      expect(screen.getByRole('button', { name: 'Replace vault book' })).not.toHaveProperty('disabled', true);
    }
  } finally {
    await act(async () => {
      release();
      await replace.mock.results[0].value.catch(() => undefined);
    });
  }
  const success = next === 'successful with new review';
  expect(vault().book.entries[0].content).toBe(success ? 'Original embedded body' : 'First vault copy');
  expect(second.book.entries[0].content).toBe('Second vault copy');
  expect(history).toHaveBeenCalledTimes(success ? 1 : 0);
  expect(link().attachmentId).toBe(success ? 'attachment' : 'different-attachment');
  expect(Boolean(screen.queryByRole('button', { name: 'Replace vault book' }))).toBe(next !== 'leave the old review');
}, 60000);

it.each(['unchanged', 'queued before approval', 'queued during approval', 'recovery fails'] as const)(
  'updates the selected opened baseline with linked vault state (%s)', async scenario => {
    const { read, vault, link } = await mountCard(true);
    await press(screen.getByTitle('Back to characters'));
    await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
    vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
    const { lorebookSnapshotService, buildLorebookSnapshotPayload } = await import('../../../src/services/LorebookSnapshotService');
    vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    const baseline = {
      id: 'opened-baseline', lorebookId: vault().id, createdAt: '2026-01-01',
      payload: buildLorebookSnapshotPayload(vault()), payloadHash: 'original-hash', source: 'open' as const,
    };
    vi.spyOn(characterDb, 'getLorebookSnapshotMetadata').mockResolvedValue([baseline]);
    vi.spyOn(characterDb, 'getLorebookSnapshotById').mockImplementation(async () => structuredClone(baseline));
    const overwrite = vi.spyOn(characterDb, 'overwriteLorebookSnapshot').mockImplementation(async (_id, payload, payloadHash) => {
      baseline.payload = structuredClone(payload);
      baseline.payloadHash = payloadHash;
    });
    const recover = vi.spyOn(lorebookAttachmentService, 'resumeDeferredVaultCopy');
    await press(await screen.findByRole('heading', { name: vault().name }));
    await waitFor(() => expect(recover).toHaveBeenCalledWith(vault().id));
    await press(screen.getByTitle('Open revisions'));
    await press(await screen.findByRole('button', { name: /Opened/ }));
    const update = await screen.findByRole('button', { name: 'Update baseline' });
    const previous = vault().book.entries[0].content;
    const body = 'Saved linked body for the baseline';
    const queue = async () => {
      const book = read().data.characterBook!;
      await act(async () => lorebookAttachmentService.saveCharacterForLinkedSync(read().id, {
        data: { characterBook: { ...book, entries: book.entries.map(entry => ({ ...entry, content: body })) } },
      }));
      expect(link().pendingEmbeddedSync).toBeDefined();
    };

    if (scenario === 'queued before approval' || scenario === 'recovery fails') await queue();
    if (scenario === 'recovery fails') {
      vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('Failed linked recovery'));
      await press(update);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(overwrite).not.toHaveBeenCalled();
      expect(vault().book.entries[0].content).toBe(previous);
      expect(link().pendingEmbeddedSync).toBeDefined();
    }
    await press(update);
    const confirm = await screen.findByRole('alertdialog');
    if (scenario === 'queued during approval') await queue();
    await press(within(confirm).getByRole('button', { name: 'Replace' }));
    if (scenario === 'queued during approval') {
      expect(overwrite).not.toHaveBeenCalled();
      expect(vault().book.entries[0].content).toBe(previous);
      expect(link().pendingEmbeddedSync).toBeDefined();
      return;
    }
    const expected = scenario === 'unchanged' ? previous : body;
    await waitFor(() => expect(overwrite).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(vault().book.entries[0].content).toBe(expected);
    expect(baseline.payload.book.entries[0].content).toBe(expected);
    expect(link().pendingEmbeddedSync).toBeUndefined();
  },
);

async function openReplacementFixture() {
  const state = await mountCard(true);
  const { vault } = state;
  const original = vault();
  await characterDb.lorebooks.put({
    ...original, name: 'Reviewed vault', updatedAt: '2026-04-01',
    book: { ...original.book, name: 'Reviewed vault', entries: original.book.entries.map(entry => ({
      ...entry, content: 'Reviewed body',
    })) },
  });
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  vi.spyOn(characterDb.chatRuns, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
  const snapshots: CharacterBook[] = [];
  vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async input => {
    snapshots.push(structuredClone(input.payload.book));
    return { ...input, id: 'review-probe-history', createdAt: 'now' };
  });
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: /^Attached:/ }))[0]);
  await press(screen.getByRole('button', { name: 'Open in vault' }));
  return { ...state, lorebookSnapshotService, snapshots, button: await screen.findByRole('button', { name: 'Replace vault book' }) };
}


function addLinkedDonor({ read, vault, link }: Awaited<ReturnType<typeof mountCard>>) {
  const target = read().id;
  let donor: Character = { ...structuredClone(read()), id: 'donor-card', name: 'Donor card' };
  let donorLink: CharacterLorebookAttachments = { ...structuredClone(link()), characterId: donor.id, attachmentId: 'donor-link' };
  const getCard = vi.mocked(characterDb.getCharacter).getMockImplementation()!;
  const readCardRow = vi.mocked(characterDb.characters.get).getMockImplementation()!;
  const writeCard = vi.mocked(characterDb.characters.put).getMockImplementation()!;
  const getLink = vi.mocked(characterDb.getCharacterLorebookAttachments).getMockImplementation()!;
  const writeLink = vi.mocked(characterDb.characterLorebookAttachments.put).getMockImplementation()!;
  vi.mocked(characterDb.getCharacter).mockImplementation(async id => id === donor.id ? structuredClone(donor) : getCard(id));
  vi.mocked(characterDb.characters.get).mockImplementation((id: unknown) =>
    id === donor.id ? Dexie.Promise.resolve(structuredClone(donor)) : (readCardRow as (id: unknown) => Dexie.Promise<Character | undefined>)(id));
  vi.mocked(characterDb.characters.put).mockImplementation(row => {
    if (row.id !== donor.id) return writeCard(row);
    donor = structuredClone(row);
    return Dexie.Promise.resolve(row.id);
  });
  vi.mocked(characterDb.getCharacterLorebookAttachments).mockImplementation(async id => id === donor.id ? structuredClone(donorLink) : getLink(id));
  vi.mocked(characterDb.characterLorebookAttachments.put).mockImplementation(row => {
    if (row.characterId !== donor.id) return writeLink(row);
    donorLink = structuredClone(row);
    return Dexie.Promise.resolve(row.characterId);
  });
  vi.mocked(characterDb.getCharacterIdsLinkedToLorebook).mockResolvedValue([target, donor.id]);
  vi.mocked(characterDb.getCharacterListItemsLinkedToLorebook).mockImplementation(async () => [read(), donor].map(toCharacterListItem));
  const originalBody = vault().book.entries[0].content;
  const donorBody = 'New body saved on a different linked card';
  const queue = async () => {
    const book = donor.data.characterBook!;
    await lorebookAttachmentService.saveCharacterForLinkedSync(donor.id, {
      data: { characterBook: { ...book, entries: book.entries.map(entry => ({ ...entry, content: donorBody })) } },
    });
    expect(donorLink.pendingEmbeddedSync).toBeDefined();
    expect(vault().book.entries[0].content).toBe(originalBody);
  };
  return { originalBody, donorBody, queue, donor: () => donor, donorLink: () => donorLink };
}

const linkedCardConsumers = ['editor menu', 'library shortcut', 'library export', 'card duplication', 'workspace card export'] as const;
const donorTimings = ['unchanged', 'queued before capture', 'queued after capture'] as const;

it.each(linkedCardConsumers.flatMap(consumer => donorTimings.map(timing => [consumer, timing] as const)))(
  'reconciles a donor before using a linked card through %s (%s)', async (consumer, timing) => {
    const state = await mountCard(true);
    const { read, vault, link } = state;
    const { originalBody, donorBody, queue, donor, donorLink } = addLinkedDonor(state);
    const held = timing === 'queued after capture';
    const body = timing === 'queued before capture' ? donorBody : originalBody;
    if (consumer !== 'workspace card export') await press(screen.getByTitle('Back to characters'));
    const isHandoff = consumer === 'editor menu' || consumer === 'library shortcut';

    if (isHandoff) {
      await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
      let control: HTMLElement;
      if (consumer === 'editor menu') {
        const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
        vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
        vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
        const recover = vi.spyOn(lorebookAttachmentService, 'resumeDeferredVaultCopy');
        await press(await screen.findByRole('heading', { name: vault().name }));
        await waitFor(() => expect(recover).toHaveBeenCalledWith(vault().id));
        await press(screen.getByTitle('Characters that attach this lorebook'));
        control = await screen.findByRole('menuitem', { name: 'Other card' });
      } else {
        control = await screen.findByTitle('Open Other card');
      }
      if (timing === 'queued before capture') await act(queue);
      if (held) {
        const prepare = vi.spyOn(lorebookAttachmentService, 'prepareCharacterDecision');
        const complete = handoffs.completeChatEditorHandoff;
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const handoff = vi.spyOn(handoffs, 'completeChatEditorHandoff').mockImplementationOnce(async (action, commit, flush) => {
          await gate;
          return complete(action, commit, flush);
        });
        try {
          await press(control);
          await waitFor(() => expect(handoff).toHaveBeenCalledOnce());
          const capture = await prepare.mock.results[0].value;
          expect(capture.decision.reconciledSource).toBe(true);
          await act(queue);
        } finally {
          await act(async () => release());
        }
        expect(screen.queryByTitle('Back to characters')).toBeNull();
        expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
          type: 'error', message: 'Linked lorebook changes are pending. Please try again.',
        }));
      } else {
        await press(control);
        expect(await screen.findByTitle('Back to characters')).toBeTruthy();
      }
    } else if (consumer === 'card duplication') {
      const duplicate = vi.spyOn(characterDb.characters, 'add').mockImplementation(row => Dexie.Promise.resolve(row.id));
      vi.spyOn(characterDb.characterCustomContext, 'get').mockImplementation(() => Dexie.Promise.resolve(undefined));
      if (timing === 'queued before capture') await act(queue);
      await press(await screen.findByRole('button', { name: 'Duplicate Other card' }));
      const confirm = await screen.findByRole('button', { name: 'Copy' });
      if (held) await act(queue);
      await press(confirm);
      if (held) {
        expect(duplicate).not.toHaveBeenCalled();
        expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
          title: 'Failed to copy character', message: 'Linked lorebook changes are pending. Please try again.',
        }));
      } else {
        expect(duplicate).toHaveBeenCalledOnce();
        expect(duplicate.mock.lastCall![0].data.characterBook!.entries[0].content).toBe(body);
      }
    } else {
      const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => undefined);
      const control = consumer === 'library export'
        ? await screen.findByRole('button', { name: 'Export Other card' })
        : screen.getByTitle('Export character');
      await press(control);
      const exportButton = await screen.findByRole(consumer === 'library export' ? 'menuitem' : 'button', { name: 'Export JSON' });
      if (timing === 'queued before capture') await act(queue);
      if (held) {
        const encode = characterExportService.exportAsJSON.bind(characterExportService);
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const pending = vi.spyOn(characterExportService, 'exportAsJSON').mockImplementationOnce(async card => {
          await gate;
          return encode(card);
        });
        try {
          await press(exportButton);
          await waitFor(() => expect(pending).toHaveBeenCalledOnce());
          await act(queue);
        } finally {
          await act(async () => release());
        }
        expect(download).not.toHaveBeenCalled();
        if (consumer === 'library export') {
          expect(screen.getByText('Linked lorebook changes are pending. Please try again.')).toBeTruthy();
        } else {
          expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
            title: 'Export failed', message: 'Linked lorebook changes are pending. Please try again.',
          }));
        }
      } else {
        await press(exportButton);
        expect(download).toHaveBeenCalledOnce();
        const payload = JSON.parse(await download.mock.lastCall![0].text());
        expect(payload.data.character_book.entries[0].content).toBe(body);
      }
    }

    expect(vault().book.entries[0].content).toBe(body);
    expect(read().data.characterBook!.entries[0].content).toBe(body);
    expect(donor().data.characterBook!.entries[0].content).toBe(timing === 'unchanged' ? originalBody : donorBody);
    expect(!!donorLink().pendingEmbeddedSync).toBe(held);
    expect(donorLink().pendingVaultSync).toBeUndefined();
    expect(link().pendingEmbeddedSync).toBeUndefined();
    expect(link().pendingVaultSync).toBeUndefined();
  },
);

it.each(['export', 'delete'] as const)('reconciles a donor before embedded-book %s', async action => {
  const state = await mountCard(true);
  const { read, vault, link } = state;
  const { originalBody, donorBody, queue, donorLink } = addLinkedDonor(state);
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  if (action === 'export') {
    await act(queue);
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => undefined);
    await press(screen.getByTitle('Export lorebook to JSON file'));
    expect(download).toHaveBeenCalledOnce();
    const payload = JSON.parse(await download.mock.lastCall![0].text());
    expect(payload.entries['0'].content).toBe(donorBody);
    expect(donorLink().pendingEmbeddedSync).toBeUndefined();
    expect(vault().book.entries[0].content).toBe(donorBody);
  } else {
    await press(screen.getByRole('button', { name: /Lorebook 1 entry.*Settings/ }));
    await press(screen.getByRole('button', { name: 'Delete Lorebook' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Delete this lorebook?' });
    const remove = vi.spyOn(characterDb.characterLorebookAttachments, 'delete');
    await act(queue);
    vi.mocked(showEphemeralToast).mockClear();
    await press(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Linked lorebook changes are pending. Please try again.',
    })), { timeout: 5000 });
    expect(remove).not.toHaveBeenCalled();
    expect(vault().book.entries[0].content).toBe(originalBody);
    expect(donorLink().pendingEmbeddedSync).toBeDefined();
  }
  expect(read().data.characterBook!.entries[0].content).toBe(vault().book.entries[0].content);
  expect(link().lorebookIds).toEqual([vault().id]);
});

it.each(['retry original capture', 'retry after a new donor edit'] as const)('guards a linked shortcut on %s', async scenario => {
  const state = await mountCard(true);
  const { read, vault } = state;
  const { originalBody, queue, donorLink } = addLinkedDonor(state);
  await press(screen.getByTitle('Back to characters'));
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  vi.spyOn(characterDb, 'recordLastActiveCharacter').mockRejectedValueOnce(new Error('Temporary handoff rejection'));
  vi.mocked(showEphemeralToast).mockClear();
  await press(await screen.findByTitle('Open Other card'));
  const retry = await screen.findByRole('button', { name: 'Retry' });
  expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
    title: 'Could not open linked character', message: 'Temporary handoff rejection',
  }));
  if (scenario === 'retry after a new donor edit') await act(queue);
  await press(retry);
  expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  if (scenario === 'retry after a new donor edit') {
    expect(screen.queryByTitle('Back to characters')).toBeNull();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Could not open linked character', message: 'Linked lorebook changes are pending. Please try again.',
    }));
    expect(donorLink().pendingEmbeddedSync).toBeDefined();
  } else {
    expect(await screen.findByTitle('Back to characters')).toBeTruthy();
    expect(donorLink().pendingEmbeddedSync).toBeUndefined();
  }
  expect(vault().book.entries[0].content).toBe(originalBody);
  expect(read().data.characterBook!.entries[0].content).toBe(originalBody);
});

it.each(['local editor locked', 'saved elsewhere'] as const)('holds local edits while a vault replacement is committing (%s)', async scenario => {
  const { vault, read, link, button, snapshots, lorebookSnapshotService } = await openReplacementFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = lorebookSnapshotService.prepareSnapshot.bind(lorebookSnapshotService);
  let snapshotReady = false;
  vi.spyOn(lorebookSnapshotService, 'prepareSnapshot').mockImplementationOnce(async (book, source) => {
    const snapshot = await original(book, source);
    snapshotReady = true;
    await gate;
    return snapshot;
  });

  try {
    await press(button);
    await waitFor(() => expect(snapshotReady).toBe(true), { timeout: 10000 });
    const title = screen.getByRole('textbox', { name: 'Lorebook name' });
    const write = vi.spyOn(characterDb, 'updateLorebook');
    expect.soft(title).toHaveProperty('disabled', true);
    expect.soft(screen.getByRole('main').hasAttribute('inert')).toBe(true);
    if (scenario === 'local editor locked') {
      act(() => {
        title.focus();
        fireEvent.change(title, { target: { value: 'Title typed during replacement' } });
        fireEvent.blur(title);
      });
      expect.soft(title).toHaveProperty('value', 'Reviewed vault');
      expect.soft(write).not.toHaveBeenCalled();
    } else {
      await characterDb.updateLorebook(vault().id, { name: 'Title saved elsewhere' });
    }
    expect(screen.getByTitle('Back to vault')).toHaveProperty('disabled', false);
  } finally {
    await act(async () => release());
  }

  await waitFor(() => expect(screen.queryByRole('button', { name: 'Replace vault book' })).toBeNull(), { timeout: 10000 });
  if (scenario === 'local editor locked') {
    expect(vault().name).toBe('Embedded');
    expect(vault().book.entries[0].content).toBe(read().data.characterBook!.entries[0].content);
    expect(snapshots.map(book => [book.name, book.entries[0].content])).toEqual([['Reviewed vault', 'Reviewed body']]);
  } else {
    expect(vault().name).toBe('Title saved elsewhere');
    expect(vault().book.entries[0].content).toBe('Reviewed body');
    expect(snapshots).toHaveLength(0);
  }
  expect(link().pendingEmbeddedSync).toBeUndefined();
  expect(link().pendingVaultSync).toBeUndefined();
  expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('disabled', false);
});

it.each(['Export SillyTavern JSON', 'Export lorebook to JSON file'] as const)(
  'exports an initially empty vault editor after preparing the source (%s)', async label => {
    const { vault, read, link } = await mountCard(true);
    const entry = read().data.characterBook!.entries[0];
    await characterDb.characters.put({ ...read(), data: { ...read().data, characterBook: { ...read().data.characterBook!, entries: [] } } });
    await characterDb.lorebooks.put({ ...vault(), book: { ...vault().book, entries: [] } });
    await press(screen.getByTitle('Back to characters'));
    await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
    const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
    vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
    await press(await screen.findByRole('heading', { name: vault().name }));
    const button = await screen.findByTitle(label);
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
    await press(button);
    expect.soft(download).not.toHaveBeenCalled();
    expect.soft(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Could not export lorebook', message: 'This lorebook has no entries to export.',
    }));
    const body = 'First entry saved on card';
    await act(async () => {
      await lorebookAttachmentService.saveCharacterForLinkedSync(read().id, {
        data: { characterBook: { ...read().data.characterBook!, entries: [{ ...entry, content: body }] } },
      });
    });
    expect(link().pendingEmbeddedSync).toBeDefined();
    await press(button);
    expect(download).toHaveBeenCalledOnce();
    const payload = JSON.parse(await download.mock.lastCall![0].text());
    expect(payload.entries['0'].content).toBe(body);
    expect(vault().book.entries[0].content).toBe(body);
    expect(link().pendingEmbeddedSync).toBeUndefined();
    expect(link().pendingVaultSync).toBeUndefined();
  },
);

it.each(['succeeds', 'retry', 'discard', 'selection expired'] as const)('opens a vault tile with guarded metadata (%s)', async scenario => {
  const { read, vault, link } = await mountCard(true);
  await press(screen.getByTitle('Back to characters'));
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  const old = structuredClone(vault());
  const indexRead = vi.spyOn(characterDb.lorebookListIndex, 'get').mockResolvedValue(toLorebookListItem(old));
  const indexWrite = vi.mocked(characterDb.lorebookListIndex.put);
  vi.spyOn(characterDb.lorebooks, 'update').mockImplementation((_id, patch) => {
    if (typeof patch === 'object' && typeof patch.lastOpenedAt === 'string') {
      void characterDb.lorebooks.put({ ...vault(), lastOpenedAt: patch.lastOpenedAt });
    }
    return Dexie.Promise.resolve(1);
  });
  vi.spyOn(characterDb, 'getLorebookSnapshotMetadata').mockResolvedValue([]);
  const history = vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async input =>
    ({ ...input, id: 'open-history', createdAt: 'now' }));
  const body = 'Pending book edit at open';
  await act(async () => {
    const current = read().data.characterBook!;
    await lorebookAttachmentService.saveCharacterForLinkedSync(read().id, {
      data: { characterBook: { ...current, entries: current.entries.map(entry => ({ ...entry, content: body })) } },
    });
  });
  expect(link().pendingEmbeddedSync).toBeDefined();
  if (scenario !== 'succeeds') {
    vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('Temporary recovery rejection'));
  }
  await press(await screen.findByRole('heading', { name: vault().name }));
  if (scenario !== 'succeeds') {
    expect.soft(vault()).toEqual(old);
    expect.soft(indexRead).not.toHaveBeenCalled();
    expect.soft(indexWrite).not.toHaveBeenCalled();
    expect.soft(history).not.toHaveBeenCalled();
    expect.soft(link().pendingEmbeddedSync).toBeDefined();
    expect.soft(screen.queryByTitle('Back to vault')).toBeNull();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Could not open lorebook', message: 'Temporary recovery rejection',
    }));
    if (scenario === 'selection expired') {
      await characterDb.lorebooks.put({ ...vault(), createdAt: '2026-04-01' });
    }
    await press(screen.getByRole('button', { name: scenario === 'discard' ? 'Discard' : 'Retry' }));
    if (scenario === 'selection expired') {
      expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Could not open lorebook', message: 'The vault lorebook changed. Select the current book and try again.',
      }));
    }
    if (scenario === 'discard' || scenario === 'selection expired') {
      expect(history).not.toHaveBeenCalled();
      expect(link().pendingEmbeddedSync).toBeDefined();
      expect(vault().lastOpenedAt).toBeUndefined();
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      return;
    }
  }

  expect(await screen.findByTitle('Back to vault')).toBeTruthy();
  expect(vault().lastOpenedAt).toBeTruthy();
  expect(indexWrite).toHaveBeenLastCalledWith(expect.objectContaining({ lastOpenedAt: vault().lastOpenedAt }));
  expect(vault().book.entries[0].content).toBe(body);
  expect(history).toHaveBeenCalledOnce();
  expect(history.mock.lastCall![0].payload.book.entries[0].content).toBe(body);
  expect(link().pendingEmbeddedSync).toBeUndefined();
  expect(link().pendingVaultSync).toBeUndefined();
});

it.each(['unchanged', 'late rejected title', 'late saved title'] as const)('protects the outgoing vault draft at linked handoff with %s', async timing => {
  const { vault } = await mountCard(true);
  await press(screen.getByTitle('Back to characters'));
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  await press(await screen.findByRole('heading', { name: vault().name }));
  await press(screen.getByTitle('Characters that attach this lorebook'));
  const control = await screen.findByRole('menuitem', { name: 'Other card' });
  const prepare = lorebookAttachmentService.prepareCharacterDecision.bind(lorebookAttachmentService);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let captureReady = false;
  vi.spyOn(lorebookAttachmentService, 'prepareCharacterDecision').mockImplementationOnce(async (...args) => {
    const captured = await prepare(...args);
    expect(captured.decision.reconciledSource).toBe(true);
    captureReady = true;
    await gate;
    return captured;
  });
  const write = vi.spyOn(characterDb, 'updateLorebook');
  const savedName = vault().name;
  try {
    await press(control);
    await waitFor(() => expect(captureReady).toBe(true), { timeout: 10000 });
    if (timing !== 'unchanged') {
      const title = screen.getByRole('textbox', { name: 'Lorebook name' });
      expect(title.closest('[inert]')).toBeNull();
      if (timing === 'late rejected title') write.mockRejectedValueOnce(new Error('Temporary title-save rejection'));
      act(() => {
        fireEvent.mouseDown(title);
        title.focus();
        fireEvent.change(title, { target: { value: 'Unsaved title during linked open' } });
        fireEvent.blur(title);
      });
      if (timing === 'late rejected title') {
        await screen.findByRole('button', { name: 'Retry lorebook save' }, { timeout: 10000 });
      }
      else await waitFor(() => expect(vault().name).toBe('Unsaved title during linked open'), { timeout: 10000 });
      expect(title).toHaveProperty('value', 'Unsaved title during linked open');
      expect(vault().name).toBe(timing === 'late rejected title' ? savedName : 'Unsaved title during linked open');
    }
  } finally {
    await act(async () => release());
  }
  if (timing === 'late rejected title') {
    expect(screen.queryByTitle('Back to characters')).toBeNull();
    expect(screen.getByTitle('Back to vault')).toBeTruthy();
    const retry = screen.getByRole('button', { name: 'Retry lorebook save' });
    expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', 'Unsaved title during linked open');
    expect(vault().name).toBe(savedName);
    expect(write).toHaveBeenCalledOnce();
    await press(retry);
    expect(vault().name).toBe('Unsaved title during linked open');
  } else if (timing === 'late saved title') {
    expect(screen.queryByTitle('Back to characters')).toBeNull();
    expect(vault().name).toBe('Unsaved title during linked open');
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  } else {
    expect(await screen.findByTitle('Back to characters')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry lorebook save' })).toBeNull();
    expect(vault().name).toBe(savedName);
  }
});

it.each([
  ['tile', 'unchanged'], ['tile', 'donor already queued'],
  ['Continue', 'reverse delivery'], ['Activity', 'donor already queued'],
] as const)('prepares an ordinary character open from %s with %s', async (action, timing) => {
  if (action === 'Activity') mocks.rows = [mocks.row];
  const state = await mountCard(true);
  const { vault, read, container, link } = state;
  const donor = addLinkedDonor(state);
  await press(screen.getByTitle('Back to characters'));
  const history: CharacterBook[] = [];
  vi.spyOn(characterDb, 'getSnapshotMetadataForCharacter').mockResolvedValue([]);
  vi.spyOn(characterDb, 'createSnapshot').mockImplementation(async ({ payload }) => {
    if (payload.data.characterBook) history.push(payload.data.characterBook);
    return null;
  });
  await characterDb.characters.put({
    ...read(), data: { ...read().data, extensions: { character_vault_imported: true } },
  });
  const reverseBody = 'First card receives reverse delivery';
  if (timing === 'donor already queued') await act(donor.queue);
  if (timing === 'reverse delivery') {
    const book = vault().book;
    await act(async () => {
      await lorebookAttachmentService.stageVaultCopy(vault().id, {
        book: { ...book, entries: book.entries.map(entry => ({ ...entry, content: reverseBody })) },
      });
    });
    expect(link().pendingVaultSync).toBeDefined();
  }
  if (action === 'Activity') {
    await press(screen.getByRole('button', { name: 'Chat activity' }));
    await press(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Other card · Orion/ }));
  } else if (action === 'Continue') {
    await press(await screen.findByRole('button', { name: /^Continue/ }));
  } else {
    await press(await screen.findByRole('heading', { name: read().name }));
  }
  await screen.findByTitle('Back to characters', {}, { timeout: 10000 });
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  const expected = timing === 'unchanged' ? donor.originalBody : timing === 'reverse delivery' ? reverseBody : donor.donorBody;
  expect(view.state.doc.toString()).toBe(expected);
  expect(read().data.characterBook!.entries[0].content).toBe(expected);
  expect(vault().book.entries[0].content).toBe(expected);
  expect(donor.donorLink().pendingEmbeddedSync).toBeUndefined();
  expect(donor.donorLink().pendingVaultSync).toBeUndefined();
  expect(link().pendingVaultSync).toBeUndefined();
  expect(link().pendingEmbeddedSync).toBeUndefined();
  expect(history.map(book => book.entries[0].content)).toEqual([expected]);
});

it.each(['unchanged', 'outgoing save queued', 'failed unlink then Retry', 'failed unlink then Discard', 'missing vault'] as const)(
  'preserves committed linked work on detach with %s', async timing => {
    const { vault, read, link } = await mountCard(true);
    const missing = timing === 'missing vault';
    if (missing) {
      vi.mocked(characterDb.getLorebook).mockResolvedValue(undefined);
      vi.mocked(lorebookAttachmentService.resolve).mockResolvedValue([{
        lorebookId: vault().id, attachment: lorebookAttachmentIdentity(link())!, lorebook: null, missing: true,
      }]);
    }
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    await press((await screen.findAllByRole('button', { name: missing ? 'Missing lorebook' : /^Attached:/ }))[0]);
    const original = vault().book.entries[0].content;
    const cardBook = read().data.characterBook!;
    const queued = timing !== 'unchanged' && !missing;
    const failed = timing === 'failed unlink then Retry' || timing === 'failed unlink then Discard';
    if (queued) {
      await act(async () => {
        await lorebookAttachmentService.saveCharacterForLinkedSync(read().id, {
          data: { characterBook: { ...cardBook, entries: cardBook.entries.map(entry => ({ ...entry, content: 'Card edit committed before detach' })) } },
        });
      });
      expect(link().pendingEmbeddedSync).toBeDefined();
    }
    const remove = vi.spyOn(characterDb.characterLorebookAttachments, 'delete').mockImplementation(id => {
      expect(id).toBe(read().id);
      return Dexie.Promise.resolve(characterDb.characterLorebookAttachments.put({
        characterId: read().id, lorebookIds: [], updatedAt: 'detached',
      }).then(() => undefined));
    });
    if (failed) remove.mockRejectedValueOnce(new Error('Transient unlink rejection'));
    await press(screen.getByTitle('Detach'));
    if (failed) {
      expect(vault().book.entries[0].content).toBe(original);
      expect(link().pendingEmbeddedSync).toBeDefined();
      expect(link().lorebookIds).toEqual([vault().id]);
      const discard = timing === 'failed unlink then Discard';
      await press(await screen.findByRole('button', { name: discard ? 'Discard' : 'Retry' }));
      if (discard) {
        expect(vault().book.entries[0].content).toBe(original);
        expect(link().pendingEmbeddedSync).toBeDefined();
        expect(read().data.characterBook!.entries[0].content).toBe('Card edit committed before detach');
        return;
      }
    }
    expect(remove).toHaveBeenCalledTimes(failed ? 2 : 1);
    expect(link().lorebookIds).toEqual([]);
    expect(link().pendingEmbeddedSync).toBeUndefined();
    const expected = queued ? 'Card edit committed before detach' : original;
    expect(vault().book.entries[0].content).toBe(expected);
    expect(read().data.characterBook!.entries[0].content).toBe(expected);
  },
);

it.each(['before replacement', 'while replacement is locked', 'when replacement storage fails'] as const)(
  'guards a generated key response %s', async timing => {
    const { button, vault, lorebookSnapshotService, snapshots } = await openReplacementFixture();
    const { AIService } = await import('../../../src/services/AIService');
    let finishKeys!: () => void;
    const keys = new Promise<{ content: string }>(resolve => {
      finishKeys = () => resolve({ content: 'generated trigger' });
    });
    const request = vi.spyOn(AIService.prototype, 'instructText').mockReturnValueOnce(keys);
    await press(await screen.findByTitle('Generate trigger keys with AI'));
    await waitFor(() => expect(request).toHaveBeenCalledOnce(), { timeout: 10000 });
    const makeSnapshot = lorebookSnapshotService.prepareSnapshot.bind(lorebookSnapshotService);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let snapshotReady = false;
    vi.spyOn(lorebookSnapshotService, 'prepareSnapshot').mockImplementationOnce(async (book, source) => {
      const snapshot = await makeSnapshot(book, source);
      snapshotReady = true;
      await gate;
      return snapshot;
    });
    try {
      if (timing === 'before replacement') {
        await act(async () => finishKeys());
        await waitFor(() => expect(vault().book.entries[0].keys).toContain('generated trigger'), { timeout: 10000 });
        await press(button);
      } else {
        if (timing === 'when replacement storage fails') {
          vi.mocked(characterDb.createLorebookSnapshot).mockRejectedValueOnce(new Error('Temporary snapshot storage failure'));
        }
        await press(button);
        await waitFor(() => expect(snapshotReady).toBe(true), { timeout: 10000 });
        expect(screen.getByRole('main').hasAttribute('inert')).toBe(true);
        await act(async () => finishKeys());
        expect.soft(vault().book.entries[0].keys).not.toContain('generated trigger');
        expect(snapshots).toHaveLength(0);
      }
    } finally {
      await act(async () => release());
    }
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Replace vault book' })).toBeNull(), { timeout: 10000 });
    if (timing !== 'while replacement is locked') {
      expect(vault().book.entries[0].content).toBe('Reviewed body');
      await waitFor(() => expect(vault().book.entries[0].keys).toContain('generated trigger'), { timeout: 10000 });
      expect(snapshots).toHaveLength(0);
      expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not replace vault lorebook' }));
    } else {
      expect(vault().book.entries[0].content).toBe('Original embedded body');
      expect(vault().book.entries[0].keys).not.toContain('generated trigger');
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0].entries[0].content).toBe('Reviewed body');
    }
  },
);

it.each(['tile', 'Activity'] as const)('keeps the later vault-open request from %s when the first tile read is held', async consumer => {
  if (consumer === 'Activity') mocks.rows = [{
    ...mocks.row, ownerType: 'lorebook', ownerId: 'second-book', ownerName: 'Second book',
  }];
  const { vault, second } = await mountCard(true, true);
  await press(screen.getByTitle('Back to characters'));
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  const mark = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  const read = lorebookAttachmentService.readVaultDecision.bind(lorebookAttachmentService);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let firstReadReady = false;
  vi.spyOn(lorebookAttachmentService, 'readVaultDecision').mockImplementationOnce(async (...args) => {
    const selected = await read(...args);
    expect(selected.id).toBe(vault().id);
    firstReadReady = true;
    await gate;
    return selected;
  });
  try {
    await press(await screen.findByRole('heading', { name: vault().name }));
    await waitFor(() => expect(firstReadReady).toBe(true), { timeout: 10000 });
    if (consumer === 'Activity') {
      await press(screen.getByRole('button', { name: 'Chat activity' }));
      await press(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Second book · Orion/ }));
    } else {
      await press(await screen.findByRole('heading', { name: second.name }));
    }
    expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
    expect(mark.mock.calls.map(([id]) => id)).toEqual([second.id]);
  } finally {
    await act(async () => release());
  }
  expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
  expect(mark.mock.calls.map(([id]) => id)).toEqual([second.id]);
});

function TestLocation() {
  const { pathname, search } = useLocation();
  return <output data-testid="test-location">{pathname}{search}</output>;
}

function hold() {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  return { gate, release };
}

it.each(['unchanged', 'updated revision', 'list refresh after replacement'] as const)('Open card from a displayed export checklist (%s)', async scenario => {
  const observe = vi.mocked(observeDexie);
  let publishLists: Array<() => Promise<unknown>> = [];
  observe.mockImplementation((query: () => unknown) => ({
    subscribe: ({ next }: { next: (value: unknown) => void }) => {
      const publish = async () => next(await query());
      publishLists.push(publish);
      return { unsubscribe: () => { publishLists = publishLists.filter(fn => fn !== publish); } };
    },
  }) as ReturnType<typeof observeDexie>);
  const { read } = await mountCard(false, false, [], { checklist: true });
  await press(screen.getByTitle('Back to characters'));
  await press(await screen.findByRole('button', { name: 'Export Other card' }));
  await press(await screen.findByRole('menuitem', { name: 'Export JSON' }));
  const dialog = screen.getByRole('alertdialog', { name: 'Before you export Other card' });
  const mark = vi.mocked(characterDb.updateLastOpened).mockClear();
  if (scenario !== 'unchanged') {
    const previous = read();
    const replaced = scenario === 'list refresh after replacement';
    const name = replaced ? 'Replacement card' : 'Updated card';
    await act(async () => {
      await characterDb.characters.put({
        ...previous, name, createdAt: replaced ? 'new incarnation' : previous.createdAt,
        updatedAt: 'new revision', data: { ...previous.data, spec: { ...previous.data.spec, name } },
      });
      await Promise.all(publishLists.map(publish => publish()));
    });
    expect(screen.getByRole('heading', { name })).toBeTruthy();
    expect(dialog).toBeTruthy();
  }
  await press(within(dialog).getByRole('button', { name: 'Open card' }));
  if (scenario === 'list refresh after replacement') {
    expect(screen.queryByPlaceholderText('Character name')).toBeNull();
    expect(mark).not.toHaveBeenCalled();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      type: 'error', message: 'The linked character changed. Try again.',
    }));
  } else {
    expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', read().name);
    expect(mark).toHaveBeenCalledOnce();
  }
});

it.each(['initial navigation', 'initial navigation in StrictMode', 'same route while open'] as const)(
  'character direct link (%s)', async scenario => {
    const savedURL = window.location.href;
    const target = { ...character, id: 'direct-card', name: 'Direct card', data: { spec: { ...emptyCharacterSpec(), name: 'Direct card' } } };
    window.history.replaceState({}, '', '/#/');
    try {
      await mountCard(false, false, [target], { router: 'hash' });
      await press(screen.getByTitle('Back to characters'));
      const get = vi.mocked(characterDb.getCharacter).getMockImplementation()!;
      vi.mocked(characterDb.getCharacter).mockImplementation(async id => id === target.id ? structuredClone(target) : get(id));
      const mark = vi.mocked(characterDb.updateLastOpened).mockClear();
      const destination = `/?char=${target.id}`;
      if (scenario !== 'same route while open') {
        await act(async () => cleanup());
        window.history.replaceState({}, '', '/#' + destination);
        const app = <HashRouter><App /><TestLocation /></HashRouter>;
        render(scenario === 'initial navigation' ? app : <StrictMode>{app}</StrictMode>);
        expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', target.name);
        expect(mark).toHaveBeenCalledExactlyOnceWith(target.id);
      } else {
        await act(async () => { window.location.hash = '#' + destination; });
        expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', target.name);
        expect(mark).toHaveBeenCalledExactlyOnceWith(target.id);
      }
      await waitFor(() => expect(screen.getByTestId('test-location').textContent).toBe('/'));
    } finally {
      window.history.replaceState({}, '', savedURL);
    }
  },
);

it.each(['unchanged', 'later Activity'] as const)('vault opening metadata when post-commit refresh is held (%s)', async scenario => {
  if (scenario === 'later Activity') mocks.rows = [{
    ...mocks.row, ownerType: 'lorebook', ownerId: 'second-book', ownerName: 'Second book',
  }];
  const { vault, second } = await mountCard(true, true);
  await press(screen.getByTitle('Back to characters'));
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  const history: string[] = [];
  vi.spyOn(characterDb, 'getLorebookSnapshotMetadata').mockResolvedValue([]);
  vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async input => {
    history.push(input.lorebookId);
    return { ...input, id: 'open-snapshot-' + input.lorebookId, createdAt: 'fixture' };
  });
  const baselines = vi.spyOn(lorebookSnapshotService, 'openWithBaseline');
  const opened = new Map<string, string>();
  const stamp = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockImplementation(async id => {
    opened.set(id, 'opened');
    return 'opened';
  });
  const list = vi.mocked(characterDb.getAllLorebookListItems).getMockImplementation()!;
  const holdRefresh = hold();
  const refresh = vi.mocked(characterDb.getAllLorebookListItems).mockImplementationOnce(async () => {
    await holdRefresh.gate;
    return list();
  });
  try {
    await press(await screen.findByRole('heading', { name: vault().name }));
    await waitFor(() => expect(stamp).toHaveBeenCalledWith(vault().id));
    expect(refresh).toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', vault().name);
    if (scenario === 'later Activity') {
      await press(screen.getByRole('button', { name: 'Chat activity' }));
      await press(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Second book · Orion/ }));
    }
  } finally {
    await act(async () => holdRefresh.release());
  }
  const displayed = await screen.findByRole('textbox', { name: 'Lorebook name' });
  expect(displayed).toHaveProperty('value', scenario === 'unchanged' ? vault().name : second.name);
  const expected = scenario === 'unchanged' ? [vault().id] : [vault().id, second.id];
  expect(stamp.mock.calls.map(([id]) => id)).toEqual(expected);
  expect(baselines.mock.calls.map(([book]) => book.id)).toEqual(expected);
  expect(history).toEqual(expected);
  expect([...opened.keys()]).toEqual(expected);
});

it.each(['unchanged', 'later tile'] as const)('character creation while another open is requested (%s)', async scenario => {
  const { read } = await mountCard(false);
  await press(screen.getByTitle('Back to characters'));
  const held = hold();
  const originals = vi.mocked(characterDb.getCharacter).getMockImplementation()!;
  const rows: Character[] = [];
  vi.mocked(characterDb.getCharacter).mockImplementation(async id => rows.find(row => row.id === id) ?? originals(id));
  const create = vi.spyOn(characterDb, 'createCharacter').mockImplementation(async input => {
    if (scenario === 'later tile') await held.gate;
    const row: Character = { ...character, id: 'new-card', name: input.name,
      data: { spec: { ...emptyCharacterSpec(), name: input.name } } };
    rows.push(row);
    return row;
  });
  await press(screen.getAllByRole('button', { name: 'Create' })[0]);
  const title = screen.getByPlaceholderText('Character name...');
  fireEvent.change(title, { target: { value: 'New durable card' } });
  try {
    await act(async () => fireEvent.submit(title.closest('form')!));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    if (scenario === 'later tile') {
      await press(screen.getByRole('heading', { name: 'Other card' }));
      expect(rows).toHaveLength(0);
    }
  } finally {
    await act(async () => held.release());
  }
  expect(rows.map(row => row.name)).toEqual(['New durable card']);
  const name = await screen.findByPlaceholderText('Character name');
  expect(name).toHaveProperty('value', scenario === 'unchanged' ? 'New durable card' : read().name);
  if (scenario === 'later tile') expect(showEphemeralToast).not.toHaveBeenCalledWith(expect.objectContaining({
    type: 'error', title: 'Failed to create character',
  }));
});

it('a vault read finishing after navigation to Studio', async () => {
  const previousURL = window.location.href;
  window.history.replaceState({}, '', '/#/');
  try {
    const { vault } = await mountCard(true, true, [], { router: 'hash' });
    await press(screen.getByTitle('Back to characters'));
    await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
    const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
    vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    const stamp = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
    const realRead = lorebookAttachmentService.readVaultDecision.bind(lorebookAttachmentService);
    const held = hold();
    const lookup = vi.spyOn(lorebookAttachmentService, 'readVaultDecision').mockImplementationOnce(async (...args) => {
      const book = await realRead(...args);
      await held.gate;
      return book;
    });
    try {
      await press(await screen.findByRole('heading', { name: vault().name }));
      await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      const studio = document.querySelector<HTMLAnchorElement>('a[href="#/ai-create"]')!;
      expect(studio).toBeTruthy();
      await act(async () => { window.location.hash = studio.hash; });
      expect(await screen.findByText('Studio route')).toBeTruthy();
      expect(stamp).not.toHaveBeenCalled();
    } finally {
      await act(async () => held.release());
    }
    expect(stamp).not.toHaveBeenCalled();
    expect(screen.getByText('Studio route')).toBeTruthy();
    await act(async () => { window.location.hash = '#/'; });
    expect(await screen.findByRole('heading', { name: vault().name })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Lorebook name' })).toBeNull();
  } finally {
    window.history.replaceState({}, '', previousURL);
  }
});

it.each(['current', 'superseded'] as const)('reports legacy tile lookup errors for a %s request', async timing => {
  const { vault, second } = await mountCard(true, true);
  await press(screen.getByTitle('Back to characters'));
  await act(async () => cleanup());
  localStorage.setItem('characterVaultActiveTab', 'lorebooks');
  const currentList = vi.mocked(characterDb.getAllLorebookListItems).getMockImplementation()!;
  vi.mocked(characterDb.getAllLorebookListItems).mockImplementation(async () => (await currentList()).map(row =>
    row.id === vault().id ? { ...row, createdAt: undefined } : row));
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  const stamp = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  render(<MemoryRouter><App /></MemoryRouter>);
  const held = hold();
  const lookup = vi.spyOn(lorebookAttachmentService, 'readVaultDecision').mockImplementationOnce(async () => {
    await held.gate;
    throw new Error('Old tile read failed');
  });
  vi.mocked(showEphemeralToast).mockClear();
  try {
    await press(await screen.findByRole('heading', { name: vault().name }));
    await waitFor(() => expect(lookup).toHaveBeenCalledWith(vault().id, { updatedAt: vault().updatedAt }));
    if (timing === 'superseded') {
      await press(screen.getByRole('heading', { name: second.name }));
      expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
    }
  } finally {
    await act(async () => held.release());
  }
  const error = expect.objectContaining({
    title: 'Could not open lorebook', message: 'Old tile read failed',
  });
  if (timing === 'superseded') {
    expect(stamp.mock.calls.map(([id]) => id)).toEqual([second.id]);
    expect(showEphemeralToast).not.toHaveBeenCalledWith(error);
  } else {
    expect(stamp).not.toHaveBeenCalled();
    expect(showEphemeralToast).toHaveBeenCalledWith(error);
    await press(await screen.findByRole('button', { name: 'Retry' }));
    expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', vault().name);
    expect(stamp.mock.calls.map(([id]) => id)).toEqual([vault().id]);
  }
});

it.each(['available', 'unavailable in the library', 'temporarily unavailable after leaving the library', 'capture expires before Retry'] as const)(
  'keeps Review linked copies available (%s)', async timing => {
    const { container, read, vault, link, second } = await mountCard(true, true);
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('Temporary vault write failure'));
    const cardBody = 'An independent card body';
    const vaultBody = 'An independent vault body';
    const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: cardBody } }));
    await press(screen.getByTitle('Back to characters'));
    expect(link().pendingEmbeddedSync).toBeDefined();
    await act(async () => cleanup());
    vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
    const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
    vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    await lorebookAttachmentService.stageVaultCopy(vault().id, { book: {
      ...vault().book, entries: vault().book.entries.map(entry => ({ ...entry, content: vaultBody })),
    } });
    vi.mocked(showEphemeralToast).mockClear();
    localStorage.setItem('characterVaultActiveTab', 'lorebooks');
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
    render(<MemoryRouter><App /></MemoryRouter>);
    await screen.findByRole('heading', { name: vault().name });
    await press(screen.getAllByTitle('Export')[0]);
    await waitFor(() => expect(download).toHaveBeenCalledOnce());
    const review = vi.mocked(showEphemeralToast).mock.calls.find(([details]) =>
      details.action?.label === 'Review linked copies')?.[0].action;
    expect(review).toBeDefined();
    if (timing !== 'unavailable in the library') {
      await press(screen.getByRole('heading', { name: second.name }));
      expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
    }
    vi.mocked(showEphemeralToast).mockClear();
    if (timing !== 'available') {
      vi.spyOn(lorebookAttachmentService, 'readEmbeddedDecision').mockRejectedValueOnce(new Error('Temporary review read failure'));
    }
    await act(async () => review!.onClick());
    if (timing === 'available') {
      expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', vault().name);
      expect(screen.getByRole('button', { name: 'Replace vault book' })).toBeTruthy();
    } else {
      if (timing === 'unavailable in the library') {
        expect(screen.queryByRole('textbox', { name: 'Lorebook name' })).toBeNull();
      } else {
        expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
      }
      expect(vi.mocked(showEphemeralToast).mock.lastCall?.[0]).toMatchObject({
        title: 'Could not open linked lorebook', message: 'Temporary review read failure',
      });
      const retry = vi.mocked(showEphemeralToast).mock.lastCall?.[0].action;
      expect(retry?.label).toBe('Retry');
      if (timing === 'capture expires before Retry') {
        await characterDb.characterLorebookAttachments.put({ ...link(), attachmentId: 'a different attachment' });
      }
      await act(async () => retry?.onClick());
      if (timing === 'capture expires before Retry') {
        expect(vi.mocked(showEphemeralToast).mock.lastCall?.[0].action).toBeUndefined();
        expect(link().attachmentId).toBe('a different attachment');
        expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
      } else {
        expect(screen.getByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', vault().name);
        expect(screen.getByRole('button', { name: 'Replace vault book' })).toBeTruthy();
      }
    }
    expect(vault().book.entries[0].content).toBe(vaultBody);
    expect(read().data.characterBook?.entries[0].content).toBe(cardBody);
  },
);

it.each(['first attempt', 'Retry'] as const)('Detach recovers a stored linked-sync failure on %s', async timing => {
  const { container, read, vault, link } = await mountCard(true);
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  const write = vi.spyOn(characterDb, 'updateLorebook').mockRejectedValueOnce(new Error('One-time linked vault write failure'));
  const remove = vi.spyOn(characterDb.characterLorebookAttachments, 'delete').mockImplementation(id =>
    Dexie.Promise.resolve(characterDb.characterLorebookAttachments.put({
      characterId: id as string, lorebookIds: [], updatedAt: 'detached',
    }).then(() => undefined)));
  const original = vault().book.entries[0].content;
  const body = 'Card editor body saved before delivery fail';
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: body } });
    await expect(flushChatOwner('character', character.id)).rejects.toThrow('One-time linked vault write failure');
  });
  expect(screen.getByRole('button', { name: 'Retry linked sync' })).toBeTruthy();
  expect(read().data.characterBook!.entries[0].content).toBe(body);
  expect(vault().book.entries[0].content).toBe(original);
  expect(link().pendingEmbeddedSync).toBeDefined();
  await press((await screen.findAllByRole('button', { name: /^Attached:/ }))[0]);
  if (timing === 'Retry') write.mockRejectedValueOnce(new Error('One more linked vault write failure'));
  await press(screen.getByTitle('Detach'));
  if (timing === 'Retry') {
    const first = await screen.findByRole('alertdialog', { name: 'Could not detach lorebook' });
    expect(first.textContent).toContain('One more linked vault write failure');
    expect(link().pendingEmbeddedSync).toBeDefined();
    await press(within(first).getByRole('button', { name: 'Retry' }));
  }
  expect(write).toHaveBeenCalledTimes(timing === 'Retry' ? 3 : 2);
  expect(remove).toHaveBeenCalledOnce();
  expect(link().lorebookIds).toEqual([]);
  expect(link().pendingEmbeddedSync).toBeUndefined();
  expect(vault().book.entries[0].content).toBe(body);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry linked sync' })).toBeNull(), { timeout: 10000 });
});

it.each(['open after saving', 'Activity while saving', 'replaced after saving'] as const)(
  'Studio saves without an unseen open (%s)', async scenario => {
    await mountCard();
    await press(screen.getByTitle('Back to characters'));
    await act(async () => cleanup());
    const { AICreationStudio } = await vi.importActual<typeof import('../../../src/pages/ai-creation-studio/AICreationStudio')>(
      '../../../src/pages/ai-creation-studio/AICreationStudio',
    );
    mocks.studio = AICreationStudio;
    if (scenario === 'Activity while saving') mocks.rows = [mocks.row];

    const held = hold();
    let stored: Character | undefined;
    const originals = vi.mocked(characterDb.getCharacter).getMockImplementation()!;
    vi.mocked(characterDb.getCharacter).mockImplementation(async id =>
      stored?.id === id ? structuredClone(stored) : originals(id));
    const create = vi.spyOn(characterDb, 'createCharacter').mockImplementation(async input => {
      if (scenario === 'Activity while saving') await held.gate;
      const row: Character = { ...character, id: 'studio-card', name: input.name,
        data: { spec: { ...emptyCharacterSpec(), name: input.name } } };
      stored = row;
      return row;
    });
    const stamp = vi.mocked(characterDb.updateLastOpened).mockClear();
    vi.mocked(showEphemeralToast).mockClear();
    render(<MemoryRouter initialEntries={['/ai-create']}><App /></MemoryRouter>);
    try {
      await press(await screen.findByRole('button', { name: 'Save to Vault' }));
      await waitFor(() => expect(create).toHaveBeenCalledOnce());
      if (scenario === 'Activity while saving') {
        await press(screen.getByRole('button', { name: 'Chat activity' }));
        await press(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Other card · Orion/ }));
        expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', character.name);
        expect(stored).toBeUndefined();
      }
    } finally {
      await act(async () => held.release());
    }
    expect(stored?.name).toBe('Studio card');
    expect(showEphemeralToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not save to vault' }));
    if (scenario === 'Activity while saving') {
      expect(stamp).toHaveBeenCalledExactlyOnceWith(character.id);
      expect(screen.getByPlaceholderText('Character name')).toHaveProperty('value', character.name);
      return;
    }
    expect(await screen.findByRole('heading', { name: 'Character Saved!' })).toBeTruthy();
    expect(stamp).not.toHaveBeenCalled();
    if (scenario === 'replaced after saving') stored = { ...stored!, createdAt: 'replacement incarnation' };
    await press(screen.getByRole('button', { name: 'Open Character' }));
    if (scenario === 'replaced after saving') {
      expect(stamp).not.toHaveBeenCalled();
      expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Could not open character', type: 'error' }));
      expect(screen.queryByPlaceholderText('Character name')).toBeNull();
    } else {
      expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', 'Studio card');
      expect(stamp).toHaveBeenCalledExactlyOnceWith('studio-card');
    }
  },
);

it.each(['tile', 'Activity', 'workspace Back'] as const)('a superseded direct link is consumed without replay on reload (%s)', async winner => {
  const savedURL = window.location.href;
  const target: Character = {
    ...character, id: 'direct-card', name: 'Direct card',
    data: { spec: { ...emptyCharacterSpec(), name: 'Direct card' } },
  };
  window.history.replaceState({}, '', '/#/');
  if (winner === 'Activity') mocks.rows = [mocks.row];
  const lookupHeld = hold();
  try {
    await mountCard(false, false, [target], { router: 'hash' });
    if (winner !== 'workspace Back') await press(screen.getByTitle('Back to characters'));
    const read = vi.mocked(characterDb.getCharacter).getMockImplementation()!;
    let readStarted = false;
    vi.mocked(characterDb.getCharacter).mockImplementation(async id => {
      if (id !== target.id) return read(id);
      readStarted = true;
      await lookupHeld.gate;
      return structuredClone(target);
    });
    const mark = vi.mocked(characterDb.updateLastOpened).mockClear();
    await act(async () => { window.location.hash = '#/?char=' + target.id + '&keep=yes'; });
    await waitFor(() => expect(readStarted).toBe(true));
    if (winner === 'tile') {
      await press(screen.getByRole('heading', { name: character.name }));
    } else if (winner === 'workspace Back') {
      await press(screen.getByTitle('Back to characters'));
    } else {
      await press(screen.getByRole('button', { name: 'Chat activity' }));
      await press(within(screen.getByRole('region', { name: 'Chat activity' }))
        .getByRole('button', { name: /Other card · Orion/ }));
    }
    await act(async () => lookupHeld.release());
    const expectedOpens = winner === 'workspace Back' ? [] : [character.id];
    if (winner !== 'workspace Back') {
      expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', character.name);
      await press(screen.getByTitle('Back to characters'));
    }
    expect(mark.mock.calls.map(([id]) => id)).toEqual(expectedOpens);
    expect(screen.getByTestId('test-location').textContent).toBe('/?keep=yes');
    if (winner === 'Activity') expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(mocks.row);
    expect(screen.getByRole('heading', { name: character.name })).toBeTruthy();
    expect(window.location.hash).toBe('#/?keep=yes');
    await act(async () => cleanup());
    render(<HashRouter><App /><TestLocation /></HashRouter>);
    expect(await screen.findByRole('heading', { name: target.name })).toBeTruthy();
    expect(mark.mock.calls.map(([id]) => id)).toEqual(expectedOpens);
    expect(screen.getByTestId('test-location').textContent).toBe('/?keep=yes');
  } finally {
    lookupHeld.release();
    window.history.replaceState({}, '', savedURL);
  }
});

it.each(['ordinary open', 'linked open', 'create'] as const)(
  'a late vault refresh preserves the live deletion (%s)', async operation => {
    const observe = vi.mocked(observeDexie);
    const publish = new Set<() => Promise<void>>();
    observe.mockImplementation((query: () => unknown) => ({
      subscribe: ({ next }: { next: (value: unknown) => void }) => {
        const emit = async () => next(await query());
        publish.add(emit);
        return { unsubscribe: () => publish.delete(emit) };
      },
    }) as unknown as ReturnType<typeof observeDexie>);
    const { vault, second, deleteSecond } = await mountCard(true, true);
    if (operation !== 'linked open') {
      await press(screen.getByTitle('Back to characters'));
      await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
      expect(screen.getByRole('heading', { name: second.name })).toBeTruthy();
    }
    const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
    vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    const stamp = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
    const created = { ...vault(), id: 'new-book', name: 'New book' };
    if (operation === 'create') {
      vi.spyOn(characterDb, 'createLorebook').mockResolvedValue(created);
      vi.spyOn(lorebookSnapshotService, 'createFromLorebook').mockResolvedValue(null);
      const read = vi.mocked(characterDb.getLorebook).getMockImplementation()!;
      vi.mocked(characterDb.getLorebook).mockImplementation(id => id === created.id ? Promise.resolve(created) : read(id));
    }
    const oldRefresh = hold();
    const list = vi.mocked(characterDb.getAllLorebookListItems).getMockImplementation()!;
    let capturedList: Awaited<ReturnType<typeof characterDb.getAllLorebookListItems>> | undefined;
    vi.mocked(characterDb.getAllLorebookListItems).mockImplementationOnce(async () => {
      capturedList = await list();
      await oldRefresh.gate;
      return capturedList;
    });
    try {
      if (operation === 'linked open') {
        await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
        await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
        await press(screen.getByRole('button', { name: 'Open in vault' }));
      } else if (operation === 'create') {
        await press(screen.getAllByRole('button', { name: 'New Lorebook' })[0]);
        fireEvent.change(screen.getByPlaceholderText('Lorebook name...'), { target: { value: created.name } });
        await press(screen.getByRole('button', { name: 'Create' }));
      } else {
        await press(screen.getByRole('heading', { name: vault().name }));
      }
      const opened = operation === 'create' ? created : vault();
      expect(await screen.findByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', opened.name);
      await waitFor(() => expect(capturedList?.some(item => item.id === second.id)).toBe(true));
      deleteSecond();
      expect(await characterDb.getLorebook(second.id)).toBeUndefined();
      await act(async () => { await Promise.all([...publish].map(emit => emit())); });
      await press(screen.getByTitle('Back to vault'));
      const tab = await screen.findByRole('button', { name: /^Lorebooks/ });
      if (!screen.queryByRole('heading', { name: vault().name })) await press(tab);
      await screen.findByRole('heading', { name: vault().name });
      expect(screen.queryByRole('heading', { name: second.name })).toBeNull();
    } finally {
      await act(async () => oldRefresh.release());
    }
    expect(screen.queryByRole('heading', { name: second.name })).toBeNull();
    expect(stamp.mock.calls.map(([id]) => id)).toEqual(operation === 'create' ? [] : [vault().id]);
    expect(await characterDb.getLorebook(second.id)).toBeUndefined();
  },
);

it.each(['current', 'superseded by Activity'] as const)('linked creation preflight presents a rejection (%s)', async timing => {
  mocks.rows = [{ ...mocks.row, ownerType: 'lorebook', ownerId: 'second-book', ownerName: 'Second book' }];
  const { read, link, second } = await mountCard(true, true);
  await act(async () => characterDb.characterLorebookAttachments.put({ ...link(), lorebookIds: [] }));
  vi.mocked(useLiveQuery).mockReturnValue(undefined);
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  const stamp = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
  const create = vi.spyOn(characterDb, 'createLorebook');
  const held = hold();
  const capture = vi.spyOn(lorebookAttachmentService, 'prepareCharacterDecision').mockImplementationOnce(async () => {
    await held.gate;
    throw new Error('Held embedded-book read failed');
  });
  await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
  await press((await screen.findAllByRole('button', { name: 'Attach lorebook' }))[0]);
  try {
    await press(screen.getByRole('button', { name: 'Open in vault' }));
    await waitFor(() => expect(capture).toHaveBeenCalledOnce());
    if (timing === 'superseded by Activity') {
      await press(screen.getByRole('button', { name: 'Chat activity' }));
      await press(within(screen.getByRole('region', { name: 'Chat activity' }))
        .getByRole('button', { name: /Second book · Orion/ }));
      expect(await screen.findByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
      expect(mocks.dismiss).toHaveBeenCalledOnce();
    }
  } finally {
    await act(async () => held.release());
  }
  const failure = expect.objectContaining({
    type: 'error', title: 'Could not create vault lorebook', message: 'Held embedded-book read failed',
  });
  if (timing === 'current') {
    const retry = await screen.findByRole('alertdialog', { name: 'Could not create vault lorebook' });
    expect(retry.textContent).toContain('Held embedded-book read failed');
    await press(within(retry).getByRole('button', { name: 'Retry' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Open in the lorebook vault editor?' });
    await press(within(confirm).getByRole('button', { name: 'Cancel' }));
  } else {
    expect(showEphemeralToast).not.toHaveBeenCalledWith(failure);
    expect(screen.queryByRole('alertdialog', { name: 'Could not create vault lorebook' })).toBeNull();
  }
  expect(create).not.toHaveBeenCalled();
  expect(link().lorebookIds).toEqual([]);
  expect(read().data.characterBook!.entries[0].content).toBe('Original embedded body');
  expect(stamp.mock.calls.map(([id]) => id)).toEqual(timing === 'current' ? [] : [second.id]);
});

it.each(['unchanged', 'replaced after selection', 'replacement picker with a legacy target'] as const)(
  'the attachment picker validates the displayed selection (%s)', async timing => {
    const { vault, link, second } = await mountCard(true, true);
    const replacing = timing === 'replacement picker with a legacy target';
    if (replacing) {
      const list = vi.mocked(characterDb.getAllLorebookListItems).getMockImplementation()!;
      vi.mocked(characterDb.getAllLorebookListItems).mockImplementation(async () =>
        (await list()).map(item => item.id === second.id ? { ...item, createdAt: undefined } : item));
      await press(screen.getByTitle('Back to characters'));
      await act(async () => cleanup());
      render(<MemoryRouter><App /></MemoryRouter>);
      await press(await screen.findByRole('heading', { name: character.name }));
    } else {
      await act(async () => characterDb.characterLorebookAttachments.put({ ...link(), lorebookIds: [] }));
      vi.mocked(useLiveQuery).mockReturnValue(undefined);
    }
    vi.spyOn(characterDb.characterLorebookAttachments, 'get').mockImplementation(() =>
      Dexie.Promise.resolve(structuredClone(link())));
    let selected: VaultLorebook;
    const prepare = lorebookAttachmentService.prepareLinkedDecision.bind(lorebookAttachmentService);
    vi.spyOn(lorebookAttachmentService, 'prepareLinkedDecision').mockImplementationOnce(async (...args) => {
      if (timing !== 'unchanged') {
        second.createdAt = '2026-07-20T12:00:00.000Z';
        second.updatedAt = second.createdAt;
        second.name = 'Replacement lorebook';
        second.book = { ...second.book, name: second.name };
      }
      const captured = await prepare(...args);
      selected = captured.source;
      return captured;
    });
    const before = second.createdAt;
    vi.mocked(showEphemeralToast).mockClear();
    await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
    await press((await screen.findAllByRole('button', { name: replacing ? 'Attached: Embedded' : 'Attach lorebook' }))[0]);
    await press(screen.getByRole('button', { name: replacing ? 'Replace' : 'Attach' }));
    await press(screen.getByRole('button', { name: /Second book/ }));
    if (timing !== 'unchanged') {
      expect(link().lorebookIds).toEqual(replacing ? [vault().id] : []);
      expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error', title: 'Could not prepare lorebook attachment',
      }));
      return;
    }
    const copy = await screen.findByRole('alertdialog', { name: 'Copy 1 entry?' });
    await press(within(copy).getByRole('button', { name: 'Cancel' }));
    expect(link().lorebookIds).toEqual([second.id]);
    expect(selected!.createdAt).toBe(before);
    expect(selected!.name).toBe('Second book');
    expect(vi.mocked(showEphemeralToast).mock.calls.filter(([details]) => details.type === 'error')).toHaveLength(0);
  },
);

it.each(['saved card unchanged', 'saved card replaced'] as const)(
  'Studio retains its captured Open Character action after a transient read error (%s)', async timing => {
    await mountCard();
    await press(screen.getByTitle('Back to characters'));
    await act(async () => cleanup());
    const { AICreationStudio } = await vi.importActual<typeof import('../../../src/pages/ai-creation-studio/AICreationStudio')>(
      '../../../src/pages/ai-creation-studio/AICreationStudio',
    );
    mocks.studio = AICreationStudio;
    const originals = vi.mocked(characterDb.getCharacter).getMockImplementation()!;
    let stored: Character | undefined;
    let failed = false;
    const read = vi.mocked(characterDb.getCharacter).mockImplementation(async id => {
      if (stored?.id !== id) return originals(id);
      if (!failed) {
        failed = true;
        throw new Error('Temporary Studio card read failure');
      }
      return structuredClone(stored);
    });
    const create = vi.spyOn(characterDb, 'createCharacter').mockImplementation(async input => {
      stored = { ...character, id: 'studio-card', name: input.name,
        data: { spec: { ...emptyCharacterSpec(), name: input.name } } };
      return stored;
    });
    const stamp = vi.mocked(characterDb.updateLastOpened).mockClear();
    render(<MemoryRouter initialEntries={['/ai-create']}><App /><TestLocation /></MemoryRouter>);
    await press(await screen.findByRole('button', { name: 'Save to Vault' }));
    expect(await screen.findByRole('heading', { name: 'Character Saved!' })).toBeTruthy();
    expect(stored?.name).toBe('Studio card');
    expect(stamp).not.toHaveBeenCalled();
    read.mockClear();
    vi.mocked(showEphemeralToast).mockClear();
    await press(screen.getByRole('button', { name: 'Open Character' }));
    await waitFor(() => expect(screen.getByTestId('test-location').textContent).toBe('/'));
    expect(read).toHaveBeenCalledExactlyOnceWith('studio-card');
    expect(stamp).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Open Character' })).toBeNull();
    expect(screen.queryByPlaceholderText('Character name')).toBeNull();
    expect(vi.mocked(showEphemeralToast).mock.lastCall?.[0]).toMatchObject({ type: 'error', title: 'Could not open character' });
    const retry = vi.mocked(showEphemeralToast).mock.lastCall?.[0].action;
    expect(retry?.label).toBe('Retry');
    if (timing === 'saved card replaced') {
      stored = { ...stored!, createdAt: '2026-07-20T12:00:00.000Z', name: 'Replacement card' };
    }
    await act(async () => { retry!.onClick(); });
    if (timing === 'saved card unchanged') {
      expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', 'Studio card');
      expect(stamp).toHaveBeenCalledExactlyOnceWith('studio-card');
    } else {
      expect(stamp).not.toHaveBeenCalled();
      expect(screen.queryByPlaceholderText('Character name')).toBeNull();
      expect(vi.mocked(showEphemeralToast).mock.lastCall?.[0]).toMatchObject({
        type: 'error', message: 'The linked character changed. Try again.', action: undefined,
      });
    }
    expect(create).toHaveBeenCalledOnce();
  },
);

it.each([
  ['Export', 'unchanged legacy row'], ['Export', 'replaced legacy row'], ['Export', 'replaced current row'],
  ['Duplicate', 'replaced legacy row'], ['Delete', 'replaced legacy row'],
] as const)('list %s validates the selected vault source (%s)', async (operation, timing) => {
    const observe = vi.mocked(observeDexie);
    const publish = new Set<() => Promise<void>>();
    observe.mockImplementation((query: () => unknown) => ({
      subscribe: ({ next }: { next: (value: unknown) => void }) => {
        const emit = async () => next(await query());
        publish.add(emit);
        return { unsubscribe: () => publish.delete(emit) };
      },
    }) as unknown as ReturnType<typeof observeDexie>);
    const { vault, second } = await mountCard(true, true);
    const list = vi.mocked(characterDb.getAllLorebookListItems).getMockImplementation()!;
    if (timing !== 'replaced current row') {
      vi.mocked(characterDb.getAllLorebookListItems).mockImplementation(async () =>
        (await list()).map(item => item.id === second.id ? { ...item, createdAt: undefined } : item));
    }
    await act(async () => { await Promise.all([...publish].map(emit => emit())); });
    await press(screen.getByTitle('Back to characters'));
    await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
    const tile = await screen.findByRole('heading', { name: second.name });
    const button = tile.closest('article')!.querySelector<HTMLButtonElement>(`button[title="${operation}"]`)!;
    const originalName = second.name;
    const replacementName = 'New incarnation in storage';
    const download = vi.spyOn(downloads, 'downloadBlob').mockImplementation(() => {});
    const duplicate = vi.spyOn(characterDb, 'duplicateLorebook');
    const remove = vi.spyOn(characterDb, 'deleteLorebook');
    const read = lorebookAttachmentService.readVaultDecision.bind(lorebookAttachmentService);
    if (timing !== 'unchanged legacy row') {
      vi.spyOn(lorebookAttachmentService, 'readVaultDecision').mockImplementationOnce(async (...args) => {
        second.name = replacementName;
        second.createdAt = '2026-07-20T12:00:00.000Z';
        second.updatedAt = second.createdAt;
        second.book = {
          ...second.book, name: replacementName,
          entries: second.book.entries.map(entry => ({ ...entry, content: 'Replacement vault bytes' })),
        };
        return read(...args);
      });
    }
    vi.mocked(showEphemeralToast).mockClear();
    await press(button);
    if (timing !== 'unchanged legacy row') {
      expect(download).not.toHaveBeenCalled();
      expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error', title: { Export: 'Could not export lorebook', Duplicate: 'Failed to copy lorebook', Delete: 'Delete failed' }[operation],
      }));
      expect(duplicate).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(screen.queryByRole('alertdialog', { name: /Delete lorebook/ })).toBeNull();
    } else {
      expect(download).toHaveBeenCalledOnce();
      const payload = JSON.parse(await download.mock.lastCall![0].text());
      expect(payload.originalData.name).toBe(originalName);
      expect(payload.entries['0'].content).toBe(vault().book.entries[0].content);
    }
  },
);

it('a vault direct-link Retry keeps the captured incarnation and other parameters', async () => {
  const savedURL = window.location.href;
  window.history.replaceState({}, '', '/#/');
  try {
    const { second } = await mountCard(true, true, [], { router: 'hash' });
    await press(screen.getByTitle('Back to characters'));
    const read = vi.mocked(characterDb.getLorebook).getMockImplementation()!;
    let attempts = 0;
    vi.mocked(characterDb.getLorebook).mockImplementation(async id => {
      if (id === second.id && attempts++ === 0) throw new Error('Temporary book read failure');
      return read(id);
    });
    const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
    vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    const stamp = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
    const selection = new URLSearchParams({ lorebook: second.id, lorebookCreatedAt: second.createdAt, keep: 'vault' });
    await act(async () => { window.location.hash = '#/?' + selection.toString(); });
    await waitFor(() => expect(vi.mocked(showEphemeralToast).mock.lastCall?.[0]).toMatchObject({
      title: 'Could not open lorebook', action: { label: 'Retry' },
    }));
    expect(window.location.hash).toBe('#/?keep=vault');
    expect(stamp).not.toHaveBeenCalled();
    const retry = vi.mocked(showEphemeralToast).mock.lastCall![0].action!;
    await act(async () => { retry.onClick(); });
    expect(await screen.findByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
    expect(stamp).toHaveBeenCalledExactlyOnceWith(second.id);
    expect(window.location.hash).toBe('#/?keep=vault');
  } finally {
    window.history.replaceState({}, '', savedURL);
  }
});

function observeLibraryPublications() {
  const emitters = new Set<() => Promise<void>>();
  vi.mocked(observeDexie).mockImplementation((query: () => unknown) => ({
    subscribe: ({ next }: { next: (value: unknown) => void }) => {
      const emit = async () => next(await query());
      emitters.add(emit);
      return { unsubscribe: () => emitters.delete(emit) };
    },
  }) as unknown as ReturnType<typeof observeDexie>);
  return () => act(async () => { await Promise.all([...emitters].map(emit => emit())); });
}

async function mountLegacyVaultRow() {
  const publish = observeLibraryPublications();
  const state = await mountCard(true, true);
  const list = vi.mocked(characterDb.getAllLorebookListItems).getMockImplementation()!;
  vi.mocked(characterDb.getAllLorebookListItems).mockImplementation(async () =>
    (await list()).map(item => ({ ...item, createdAt: undefined })));
  await publish();
  const snapshotService = (await import('../../../src/services/LorebookSnapshotService')).lorebookSnapshotService;
  vi.spyOn(snapshotService, 'openWithBaseline').mockImplementation(async book => book);
  await press(screen.getByTitle('Back to characters'));
  await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  const tile = (await screen.findByRole('heading', { name: state.vault().name })).closest('article')!;
  const cardShortcut = await within(tile).findByTitle('Open Other card');
  return {
    ...state, cardShortcut, publish,
    cardStamp: vi.mocked(characterDb.updateLastOpened).mockClear(),
  };
}

it.each(['unchanged', 'replacement attachment', 'replacement vault'] as const)(
  'a vault tile opens only the relationship selected by its avatar (%s)', async timing => {
    const { cardShortcut, vault, link, cardStamp, publish } = await mountLegacyVaultRow();
    const oldLink = link();
    const prepare = lorebookAttachmentService.prepareCharacterDecision.bind(lorebookAttachmentService);
    const recovery = vi.spyOn(lorebookAttachmentService, 'prepareVaultSource');
    vi.spyOn(lorebookAttachmentService, 'prepareCharacterDecision').mockImplementationOnce(async (...args) => {
      if (timing === 'replacement attachment') {
        await characterDb.characterLorebookAttachments.put({
          ...oldLink, attachmentId: 'reattachment', updatedAt: '2026-10-20T12:00:00.000Z',
        });
      }
      if (timing === 'replacement vault') {
        await characterDb.lorebooks.put({ ...vault(), createdAt: 'replacement', updatedAt: 'replacement' });
      }
      return prepare(...args);
    });
    vi.mocked(showEphemeralToast).mockClear();
    await press(cardShortcut);
    if (timing === 'unchanged') {
      expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', character.name);
      expect(cardStamp).toHaveBeenCalledExactlyOnceWith(character.id);
      expect(recovery).toHaveBeenCalledOnce();
    } else {
      expect(cardStamp).not.toHaveBeenCalled();
      expect(recovery).not.toHaveBeenCalled();
      expect(screen.queryByPlaceholderText('Character name')).toBeNull();
      expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
        type: 'error', title: 'Could not open linked character',
      }));
    }
    expect(link().attachmentId).toBe(timing === 'replacement attachment' ? 'reattachment' : oldLink.attachmentId);
    if (timing === 'replacement attachment') {
      await publish();
      await press(await screen.findByTitle('Open Other card'));
      expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', character.name);
      expect(cardStamp).toHaveBeenCalledExactlyOnceWith(character.id);
    }
  },
);

it.each([
  ['lorebook', 'before acceptance'], ['lorebook', 'transaction completion'], ['lorebook', 'failed commit'],
  ['character', 'before acceptance'], ['character', 'transaction completion'], ['character', 'failed commit'],
  ['linked lorebook', 'transaction completion'], ['linked character', 'transaction completion'],
] as const)('publishes a %s in the order its opening transaction was accepted (%s)', async (owner, timing) => {
  mocks.rows = [{ ...mocks.row, ownerType: 'lorebook', ownerId: 'second-book', ownerName: 'Second book' }];
  const { read, vault, second } = await mountCard(true, true);
  if (owner !== 'linked lorebook') await press(screen.getByTitle('Back to characters'));
  if (owner === 'lorebook' || owner === 'linked character') {
    await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
  }

  const gate = hold();
  const openingCharacter = owner.endsWith('character');
  const firstId = openingCharacter ? character.id : vault().id;
  const firstName = openingCharacter ? character.name : vault().name;
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  const { characterSnapshotService } = await import('../../../src/services/CharacterSnapshotService');
  const persistedBaselines: string[] = [];
  let stagedBaseline: string | undefined;
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => {
    stagedBaseline = book.id;
    return book;
  });
  vi.spyOn(characterSnapshotService, 'openWithBaseline').mockImplementation(async card => {
    stagedBaseline = card.id;
    return card;
  });
  if (openingCharacter) {
    const card = read();
    await characterDb.characters.put({ ...card, data: {
      ...card.data, extensions: { ...card.data.extensions, character_vault_imported: true },
    } });
  }
  const persisted: string[] = [];
  let staged: string | undefined;
  let waiting = false;
  let ownerVisibleAtNextWrite: string | undefined;
  const stageOpening = async (id: string) => {
    if (id === firstId && timing === 'before acceptance') {
      waiting = true;
      await gate.gate;
    }
    if (id === second.id) {
      const field = openingCharacter
        ? screen.queryByPlaceholderText<HTMLInputElement>('Character name')
        : screen.queryByRole<HTMLInputElement>('textbox', { name: 'Lorebook name' });
      ownerVisibleAtNextWrite = field?.value;
    }
    staged = id;
    return 'opened';
  };
  vi.mocked(characterDb.updateLastOpened).mockImplementation(stageOpening);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockImplementation(stageOpening);

  const transaction = vi.mocked(characterDb.transaction).getMockImplementation() as (...args: unknown[]) => Dexie.Promise<unknown>;
  let outerWrite = false;
  vi.mocked(characterDb.transaction).mockImplementation((...args: unknown[]) => {
    const tables = args[1];
    if (outerWrite || !Array.isArray(tables) || !tables.includes(characterDb.chatRuns)) return transaction(...args);
    const write = args.at(-1) as () => Promise<unknown>;
    outerWrite = true;
    return transaction(...args.slice(0, -1), async () => {
      const result = await write().catch(error => {
        staged = undefined;
        stagedBaseline = undefined;
        throw error;
      });
      if (timing !== 'before acceptance' && staged === firstId && !waiting) {
        waiting = true;
        await gate.gate;
        if (timing === 'failed commit') {
          staged = undefined;
          stagedBaseline = undefined;
          throw new Error('Opening transaction did not commit');
        }
      }
      if (staged) persisted.push(staged);
      if (stagedBaseline) persistedBaselines.push(stagedBaseline);
      staged = undefined;
      stagedBaseline = undefined;
      return result;
    }).finally(() => { outerWrite = false; });
  });

  try {
    if (owner === 'linked lorebook') {
      await press(screen.getAllByRole('button', { name: 'Lorebook' })[0]);
      await press((await screen.findAllByRole('button', { name: 'Attached: Embedded' }))[0]);
      await press(screen.getByRole('button', { name: 'Open in vault' }));
    } else if (owner === 'linked character') {
      await press(await screen.findByTitle('Open Other card'));
    } else {
      await press(await screen.findByRole('heading', { name: firstName }));
    }
    await waitFor(() => expect(waiting).toBe(true));
    expect(persisted).toEqual([]);
    expect(persistedBaselines).toEqual([]);
    await press(screen.getByRole('button', { name: 'Chat activity' }));
    await press(within(screen.getByRole('region', { name: 'Chat activity' }))
      .getByRole('button', { name: /Second book · Orion/ }));
  } finally {
    await act(async () => gate.release());
  }

  expect(await screen.findByRole('textbox', { name: 'Lorebook name' })).toHaveProperty('value', second.name);
  if (timing === 'transaction completion') {
    expect(persisted).toEqual([firstId, second.id]);
    expect(persistedBaselines).toEqual([firstId, second.id]);
    expect(ownerVisibleAtNextWrite).toBe(firstName);
  } else {
    expect(persisted).toEqual([second.id]);
    expect(persistedBaselines).toEqual([second.id]);
    expect(ownerVisibleAtNextWrite).toBeUndefined();
  }
  expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(mocks.rows[0]);
});

it.each([
  ['character', 'before acceptance'], ['character', 'completion'], ['character', 'failed commit'],
  ['lorebook', 'before acceptance'], ['lorebook', 'completion'], ['lorebook', 'failed commit'],
  ['character', 'current failed commit'], ['lorebook', 'current failed commit'],
] as const)('the mounted %s while a direct link is held (%s)', async (visibleOwner, timing) => {
  const previousURL = window.location.href;
  window.history.replaceState({}, '', '/#/');
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  const { characterSnapshotService } = await import('../../../src/services/CharacterSnapshotService');
  const completions = hold();
  const entered = hold();
  let begun = false;
  const records: string[] = [];
  const snapshotRows: string[] = [];
  let staged: string | undefined;
  let stagedBaseline: string | undefined;
  const latestRun: ChatRun = visibleOwner === 'character'
    ? { ...mocks.row, ownerBase: { createdAt: character.createdAt, updatedAt: character.updatedAt } }
    : { ...mocks.row, ownerType: 'lorebook', ownerId: 'vault-book', ownerName: 'Embedded' };
  mocks.rows = [latestRun];
  let targetName: string;
  let targetId: string;
  let currentName: string;
  let currentEditor: () => HTMLInputElement | null;
  let targetEditor: () => HTMLInputElement | null;
  const charEditor = () => screen.queryByPlaceholderText<HTMLInputElement>('Character name');
  const bookEditor = () => screen.queryByRole<HTMLInputElement>('textbox', { name: 'Lorebook name' });
  try {
    const state = await mountCard(true, true, [], { router: 'hash' });
    vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    const vaultStamp = vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('opened');
    if (visibleOwner === 'lorebook') {
      await press(screen.getByTitle('Back to characters'));
      await press(await screen.findByRole('button', { name: /^Lorebooks/ }));
      await press(await screen.findByRole('heading', { name: state.vault().name }));
      expect(bookEditor()?.value).toBe(state.vault().name);
      const live = state.read();
      await characterDb.characters.put({ ...live, data: { ...live.data, extensions: { character_vault_imported: true } } });
      targetId = character.id;
      targetName = character.name;
      currentName = state.vault().name;
      currentEditor = bookEditor;
      targetEditor = charEditor;
    } else {
      targetId = state.second.id;
      targetName = state.second.name;
      currentName = character.name;
      currentEditor = charEditor;
      targetEditor = bookEditor;
    }
    const holdBeforeAcceptance = async () => {
      if (!begun && timing === 'before acceptance') {
        expect(staged).toBe(targetId);
        expect(stagedBaseline).toBe(targetId);
        begun = true;
        entered.release();
        await completions.gate;
      }
    };
    const stage = async (id: string) => {
      staged = id;
      if (visibleOwner === 'character' && id === targetId) await holdBeforeAcceptance();
      return 'opened';
    };
    if (visibleOwner === 'lorebook') {
      const record = characterDb.recordLastActiveCharacter.bind(characterDb);
      vi.spyOn(characterDb, 'recordLastActiveCharacter').mockImplementation(async card => {
        const saved = await record(card);
        if (card.id === targetId) await holdBeforeAcceptance();
        return saved;
      });
    }
    vi.mocked(characterDb.updateLastOpened).mockClear().mockImplementation(stage);
    vaultStamp.mockClear().mockImplementation(stage);
    vi.spyOn(characterSnapshotService, 'openWithBaseline').mockImplementation(async card => {
      stagedBaseline = card.id;
      return card;
    });
    vi.mocked(lorebookSnapshotService.openWithBaseline).mockImplementation(async book => {
      stagedBaseline = book.id;
      return book;
    });
    const transaction = vi.mocked(characterDb.transaction).getMockImplementation() as (...args: unknown[]) => Dexie.Promise<unknown>;
    let active = false;
    vi.mocked(characterDb.transaction).mockImplementation((...args: unknown[]) => {
      if (active || !Array.isArray(args[1]) || !args[1].includes(characterDb.chatRuns)) return transaction(...args);
      const write = args.at(-1) as () => Promise<unknown>;
      active = true;
      return transaction(...args.slice(0, -1), async () => {
        try {
          const result = await write();
          if (!begun && staged === targetId) {
            begun = true;
            entered.release();
            await completions.gate;
            if (timing.endsWith('failed commit')) throw new Error('Commit failed');
          }
          if (staged) records.push(staged);
          if (stagedBaseline) snapshotRows.push(stagedBaseline);
          return result;
        } finally {
          staged = undefined;
          stagedBaseline = undefined;
        }
      }).finally(() => { active = false; });
    });
    vi.mocked(showEphemeralToast).mockClear();
    try {
      await act(async () => {
        window.location.hash = `/?${visibleOwner === 'character' ? 'lorebook' : 'char'}=${targetId}&keep=yes`;
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      await entered.gate;
      expect(currentEditor()?.value).toBe(currentName);
      expect(records).toEqual([]);
      expect(snapshotRows).toEqual([]);
      expect(window.location.hash).toBe('#/?keep=yes');
      if (timing !== 'current failed commit') {
        await press(screen.getByRole('button', { name: 'Chat activity' }));
        await press(within(screen.getByRole('region', { name: 'Chat activity' }))
          .getByRole('button', { name: new RegExp(`${latestRun.ownerName} · Orion`) }));
        expect(mocks.dismiss).not.toHaveBeenCalled();
      }
    } finally {
      await act(async () => completions.release());
    }
    if (timing === 'current failed commit') {
      expect(currentEditor()?.value).toBe(currentName);
      expect(records).toEqual([]);
      expect(snapshotRows).toEqual([]);
      expect(mocks.dismiss).not.toHaveBeenCalled();
      const toast = vi.mocked(showEphemeralToast).mock.lastCall?.[0];
      expect(toast).toMatchObject({
        title: visibleOwner === 'character' ? 'Could not open lorebook' : 'Could not open character',
        type: 'error', action: { label: 'Retry' },
      });
      await act(async () => { toast?.action?.onClick(); });
      await waitFor(() => expect(targetEditor()?.value).toBe(targetName));
      expect(records).toEqual([targetId]);
      expect(snapshotRows).toEqual([targetId]);
      return;
    }
    await waitFor(() => expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(latestRun));
    expect(currentEditor()?.value).toBe(currentName);
    expect(targetEditor()).toBeNull();
    expect(records).toEqual(timing === 'completion' ? [targetId, latestRun.ownerId] : []);
    const expectedBaselines = timing === 'completion'
      ? visibleOwner === 'lorebook' ? [targetId, latestRun.ownerId] : [targetId]
      : [];
    expect(snapshotRows).toEqual(expectedBaselines);
    expect(showEphemeralToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
  } finally {
    window.history.replaceState({}, '', previousURL);
  }
});

it.each([
  ['character', 'rejected'], ['character', 'replacement before Retry'],
  ['character', 'superseded rejection'], ['lorebook', 'rejected'],
  ['character', 'committed before Activity'], ['lorebook', 'committed before Activity'],
] as const)('%s Create while its opening transaction is held (%s)', async (owner, result) => {
  const laterActivity = result === 'committed before Activity' || result === 'superseded rejection';
  if (laterActivity) mocks.rows = [mocks.row];
  const { lorebookSnapshotService } = await import('../../../src/services/LorebookSnapshotService');
  await mountCard(true);
  await press(screen.getByTitle('Back to characters'));
  if (owner === 'lorebook') await press(screen.getByRole('button', { name: /^Lorebooks/ }));
  let created: Character = {
    ...character, id: 'new-card', name: 'New owner',
    data: { spec: { ...emptyCharacterSpec(), name: 'New owner' } },
  };
  const lookup = vi.mocked(characterDb.getCharacter).getMockImplementation()!;
  vi.mocked(characterDb.getCharacter).mockImplementation(async id => id === created.id ? created : lookup(id));
  const createdBook: VaultLorebook = {
    id: 'new-book', name: 'New owner', book: createEmptyCharacterBook('New owner'),
    tags: [], version: 1, createdAt: 'new', updatedAt: 'new', lastOpenedAt: 'new',
  };
  const createCard = vi.spyOn(characterDb, 'createCharacter').mockResolvedValue(created);
  const createVault = vi.spyOn(characterDb, 'createLorebook').mockResolvedValue(createdBook);
  const getBook = vi.mocked(characterDb.getLorebook).getMockImplementation()!;
  vi.mocked(characterDb.getLorebook).mockImplementation(async id => id === createdBook.id ? createdBook : getBook(id));
  const snapshots = vi.spyOn(lorebookSnapshotService, 'createFromLorebook').mockResolvedValue({} as Awaited<ReturnType<typeof lorebookSnapshotService.createFromLorebook>>);
  let visibleAtNextStamp: string | undefined;
  vi.mocked(characterDb.updateLastOpened).mockClear().mockImplementation(async id => {
    if (id === character.id) {
      visibleAtNextStamp = owner === 'character'
        ? screen.queryByPlaceholderText<HTMLInputElement>('Character name')?.value
        : screen.queryByRole<HTMLInputElement>('textbox', { name: 'Lorebook name' })?.value;
    }
    return 'opened';
  });
  vi.mocked(showEphemeralToast).mockClear();
  const transaction = vi.mocked(characterDb.transaction).getMockImplementation() as (...args: unknown[]) => Dexie.Promise<unknown>;
  const entered = hold();
  const release = hold();
  let injected = false;
  let openingCommitted = false;
  vi.mocked(characterDb.transaction).mockImplementation((...args: unknown[]) => {
    if (injected || !Array.isArray(args[1]) || !args[1].includes(characterDb.settings)
      || (owner === 'lorebook') !== args[1].includes(characterDb.chatRuns)) return transaction(...args);
    const write = args.at(-1) as () => Promise<unknown>;
    return transaction(...args.slice(0, -1), async () => {
      const prepared = await write();
      injected = true;
      entered.release();
      await release.gate;
      if (result !== 'committed before Activity') throw new Error('Opening storage commit rejected');
      openingCommitted = true;
      return prepared;
    });
  });
  try {
    await press(screen.getAllByRole('button', { name: owner === 'character' ? 'Create' : 'New Lorebook' })[0]);
    const title = screen.getByPlaceholderText(owner === 'character' ? 'Character name...' : 'Lorebook name...');
    fireEvent.change(title, { target: { value: 'New owner' } });
    await act(async () => fireEvent.submit(title.closest('form')!));
    await entered.gate;
    expect(injected).toBe(true);
    expect(screen.queryByPlaceholderText('Character name')).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Lorebook name' })).toBeNull();
    if (laterActivity) {
      await press(screen.getByRole('button', { name: 'Chat activity' }));
      await press(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Other card · Orion/ }));
      expect(mocks.dismiss).not.toHaveBeenCalled();
    }
  } finally {
    await act(async () => release.release());
  }
  if (result === 'committed before Activity') {
    expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', character.name);
    expect(visibleAtNextStamp).toBe('New owner');
    expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(mocks.row);
    expect(openingCommitted).toBe(true);
    if (owner === 'lorebook') expect(snapshots).toHaveBeenCalledOnce();
    return;
  }
  expect(openingCommitted).toBe(false);
  if (owner === 'character') {
    expect(createCard).toHaveBeenCalledOnce();
    expect(vi.mocked(characterDb.updateLastOpened)).toHaveBeenCalledWith(created.id);
    if (result === 'superseded rejection') {
      expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', character.name);
      expect(showEphemeralToast).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
      expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(mocks.row);
      await press(screen.getByTitle('Back to characters'));
      expect(await screen.findByRole('heading', { name: created.name })).toBeTruthy();
      return;
    }
    expect(screen.queryByPlaceholderText('Character name')).toBeNull();
    expect(await screen.findByRole('heading', { name: created.name })).toBeTruthy();
    expect(screen.queryByPlaceholderText('Character name...')).toBeNull();
    const toast = vi.mocked(showEphemeralToast).mock.lastCall?.[0];
    expect(toast).toMatchObject({ title: 'Could not open character', type: 'error', action: { label: 'Retry' } });
    if (result === 'replacement before Retry') created = { ...created, createdAt: 'replaced' };
    await act(async () => { toast?.action?.onClick(); });
    expect(createCard).toHaveBeenCalledOnce();
    if (result === 'replacement before Retry') {
      expect(screen.queryByPlaceholderText('Character name')).toBeNull();
      expect(vi.mocked(characterDb.updateLastOpened)).toHaveBeenCalledExactlyOnceWith(created.id);
      expect(vi.mocked(showEphemeralToast).mock.lastCall?.[0].action).toBeUndefined();
    } else {
      expect(await screen.findByPlaceholderText('Character name')).toHaveProperty('value', created.name);
      expect(vi.mocked(characterDb.updateLastOpened).mock.calls).toEqual([[created.id], [created.id]]);
    }
  } else {
    expect(createVault).toHaveBeenCalledOnce();
    expect(snapshots).toHaveBeenCalledOnce();
    expect(screen.queryByRole('textbox', { name: 'Lorebook name' })).toBeNull();
    expect(showEphemeralToast).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Failed to create lorebook', type: 'error', message: 'Please try again.',
    }));
  }
});
