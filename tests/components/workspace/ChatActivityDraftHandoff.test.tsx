// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Dexie from 'dexie';
import { MemoryRouter } from 'react-router-dom';
import { EditorView } from '@codemirror/view';
import { createBlankLorebookEntry } from '../../../src/components/editor/lorebook/utils';
import { flushLorebookDraft } from '../../../src/components/editor/lorebook/draftFlush';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../../../src/App';
import { useLorebookContext } from '../../../src/context';
import { customContextService } from '../../../src/services/CustomContextService';
import { emptyCharacterSpec } from '../../../src/agent/hosts/character/fields';
import { CharacterDatabase, characterDb } from '../../../src/db/CharacterDatabase';
import { createEmptyCharacterBook, EMPTY_CUSTOM_CONTEXT_META, DEFAULT_CHARACTER_VAULT_SETTINGS, type Character, type VaultLorebook } from '../../../src/db/characterTypes';
import type { ChatRun } from '../../../src/db/chatRunTypes';
import { lorebookSnapshotService } from '../../../src/services/LorebookSnapshotService';

const mocks = vi.hoisted(() => ({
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
vi.mock('../../../src/components/editor/SectionEditor', () => ({ SectionEditor: () => <div data-testid="editor">Card editor</div> }));
vi.mock('../../../src/components/settings/CharacterSettingsPanel', () => ({ CharacterSettingsPanel: () => null }));
vi.mock('../../../src/components/history/CharacterHistoryModal', () => ({ CharacterHistoryModal: () => null }));
vi.mock('../../../src/components/editor/FindReplaceModal', () => ({ FindReplaceModal: () => null }));
vi.mock('../../../src/components/WelcomeTutorial', () => ({
  WelcomeTutorial: Object.assign(() => null, { isCompleted: () => true }),
}));
vi.mock('../../../src/components/vault', () => ({ CharacterSelectionView: () => {
  const context = useLorebookContext();
  return <button onClick={() => void context.openLorebook('source')}>Open source from vault</button>;
} }));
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
  mocks.dismiss.mockClear();
  mocks.rows = undefined;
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

async function openSource(target: 'character' | 'lorebook') {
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
  const get = vi.spyOn(characterDb, 'getLorebook').mockImplementation(async id => structuredClone(records.get(id)));
  const database = Object.assign(Object.create(CharacterDatabase.prototype), {
    transaction: characterDb.transaction.bind(characterDb),
    lorebooks: {
      get: async (id: string) => structuredClone(records.get(id)),
      put: async (book: VaultLorebook) => { records.set(book.id, structuredClone(book)); },
    },
    lorebookListIndex: { put: vi.fn() },
  });
  const save = vi.spyOn(characterDb, 'updateLorebook').mockImplementation(database.updateLorebook.bind(database));
  mocks.rows = [{
    ...mocks.row, ownerType: target, ownerId: target === 'lorebook' ? other.id : character.id, ownerName: 'Target destination',
  }];
  const { container } = render(<MemoryRouter><App /></MemoryRouter>);
  const launch = await screen.findByText('Open source from vault');
  await clickButton(launch);
  await waitFor(() => expect(titleInput()?.value).toBe(source.name));
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  return { get, save, view, read: () => records.get(source.id)! };
}

async function clickButton(control: HTMLElement) {
  await act(async () => {
    fireEvent.mouseDown(control);
    control.focus();
    fireEvent.mouseUp(control);
    fireEvent.click(control);
  });
}

it.each((['character', 'lorebook'] as const).flatMap(target =>
  (['clean', 'title', 'rejected body'] as const).map(change => [target, change] as const),
))('switching from a lorebook through activity to %s while the outgoing editor receives %s', async (target, change) => {
  const { get, save, view, read } = await openSource(target);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const requested = vi.fn();
  if (target === 'lorebook') {
    const getRecord = get.getMockImplementation()!;
    get.mockImplementation(async id => {
      if (id === other.id) {
        requested();
        await waiting;
      }
      return getRecord(id);
    });
  } else {
    vi.mocked(characterDb.getCharacter).mockImplementation(async () => {
      requested();
      await waiting;
      return character;
    });
  }
  await clickButton(screen.getByRole('button', { name: 'Chat activity' }));
  await clickButton(screen.getByRole('button', { name: /Target destination/ }));
  await waitFor(() => expect(requested).toHaveBeenCalled());
  expect(titleInput()?.value).toBe(source.name);

  const newLabel = 'Renamed during navigation';
  const typed = 'New correction during navigation';
  if (change === 'title') {
    const title = titleInput()!;
    act(() => title.focus());
    fireEvent.change(title, { target: { value: newLabel } });
    expect(title.value).toBe(newLabel);
  }
  if (change === 'rejected body') {
    save.mockRejectedValueOnce(new DOMException('Write rejected', 'QuotaExceededError'));
    act(() => {
      view.focus();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: typed } });
    });
    await act(async () => flushLorebookDraft());
    await screen.findByRole('button', { name: 'Retry lorebook save' });
  }
  await act(async () => release());

  if (change === 'rejected body') {
    await screen.findByText('Could not open this chat.');
    expect(mocks.dismiss).not.toHaveBeenCalled();
    expect(titleInput()?.value).toBe(source.name);
    expect(view.state.doc.toString()).toBe(typed);
    await clickButton(screen.getByRole('button', { name: 'Retry lorebook save' }));
    await waitFor(() => expect(read().book.entries[0].content).toBe(typed));
    await clickButton(screen.getByRole('button', { name: /Target destination/ }));
  }
  await waitFor(() => expect(mocks.dismiss).toHaveBeenCalledOnce());
  expect(read().name).toBe(change === 'title' ? newLabel : source.name);
  if (target === 'lorebook') expect(titleInput()?.value).toBe(other.name);
  else expect(screen.getAllByTestId('editor').length).toBeGreaterThan(0);
});
