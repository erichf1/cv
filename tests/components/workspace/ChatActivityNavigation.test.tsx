// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Dexie from 'dexie';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../../../src/App';
import type { ChatWorkspaceIntent } from '../../../src/agent';
import { emptyCharacterSpec } from '../../../src/agent/hosts/character/fields';
import { characterDb } from '../../../src/db/CharacterDatabase';
import { createEmptyCharacterBook, DEFAULT_CHARACTER_VAULT_SETTINGS, type Character } from '../../../src/db/characterTypes';
import type { ChatRun } from '../../../src/db/chatRunTypes';
import { characterSnapshotService } from '../../../src/services/CharacterSnapshotService';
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
  bookRow: {
    id: 'book-run', fence: 'book-fence', ownerType: 'lorebook', ownerId: 'other-book',
    ownerName: 'Other book', panel: 'agent', status: 'completed',
    createdAt: 1, updatedAt: 2, attempt: 1, sequence: 1, sourceMessageId: 'source',
  } satisfies ChatRun,
}));

vi.mock('../../../src/agent', () => ({
  agentSessionService: { start: mocks.start, dismiss: mocks.dismiss },
  useChatActivity: () => mocks.rows ?? [mocks.row, mocks.bookRow],
}));

vi.mock('../../../src/components/workspace', () => ({
  CharacterWorkspace: ({ chatIntent, onMobileAgentOpenChange }: {
    chatIntent?: ChatWorkspaceIntent; onMobileAgentOpenChange: (open: boolean) => void;
  }) => chatIntent
    ? <button onClick={chatIntent.acknowledge} type="button">{chatIntent.panel} for {chatIntent.ownerId}</button>
    : <><button type="button" onClick={() => onMobileAgentOpenChange(true)}>Open mobile Agent</button>
      <button type="button" onClick={() => onMobileAgentOpenChange(false)}>Close mobile Agent</button></>,
  LorebookWorkspace: ({ chatIntent }: { chatIntent?: ChatWorkspaceIntent }) => chatIntent
    ? <button onClick={chatIntent.acknowledge} type="button">{chatIntent.panel} for {chatIntent.ownerId}</button>
    : <main>Book workspace</main>,
}));

vi.mock('../../../src/components/WelcomeTutorial', () => ({
  WelcomeTutorial: Object.assign(() => null, { isCompleted: () => true }),
}));
vi.mock('../../../src/components/vault', () => ({ CharacterSelectionView: () => null }));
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
  vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockResolvedValue(undefined);
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  mocks.dismiss.mockClear();
  mocks.rows = undefined;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function clickActivityRun() {
  fireEvent.click(screen.getByRole('button', { name: 'Chat activity' }));
  const activity = screen.getByRole('region', { name: 'Chat activity' });
  fireEvent.click(within(activity).getByRole('button', { name: /Other card · Orion/ }));
}

it('opens the selected owner and carries the Orion intent from another route until the workspace acknowledges it', async () => {
  render(<MemoryRouter initialEntries={['/import']}><App /></MemoryRouter>);
  expect(screen.getByText('Import route')).toBeTruthy();
  clickActivityRun();
  const workspace = await screen.findByRole('button', { name: 'orion for other-card' });
  expect(characterDb.getCharacter).toHaveBeenCalledWith('other-card');
  expect(mocks.dismiss).not.toHaveBeenCalled();
  fireEvent.click(workspace);
  expect(mocks.dismiss).toHaveBeenCalledWith(mocks.row);
});

it.each(['missing book', 'read failure', 'snapshot failure', 'success'] as const)(
  'keeps workspace and activity in agreement when opening a lorebook from a character: %s', async (outcome) => {
    render(<MemoryRouter><App /></MemoryRouter>);
    clickActivityRun();
    fireEvent.click(await screen.findByRole('button', { name: 'orion for other-card' }));
    expect(screen.getByRole('button', { name: 'Open mobile Agent' })).toBeTruthy();
    vi.mocked(characterDb.updateSettings).mockClear();
    mocks.dismiss.mockClear();

    const read = vi.spyOn(characterDb, 'getLorebook');
    if (outcome === 'missing book') read.mockResolvedValue(undefined);
    else if (outcome === 'read failure') read.mockRejectedValue(new Error('Storage read failed'));
    else {
      read.mockResolvedValue({
        id: 'other-book', name: 'Other book', book: createEmptyCharacterBook('Other book'),
        version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', tags: [],
      });
    }
    vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('2026-01-02');
    const snapshot = vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
    if (outcome === 'snapshot failure') snapshot.mockRejectedValue(new Error('Snapshot store failed'));

    fireEvent.click(screen.getByRole('button', { name: 'Chat activity' }));
    fireEvent.click(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Other book · Agent/ }));

    if (outcome === 'success') {
      fireEvent.click(await screen.findByRole('button', { name: 'agent for other-book' }));
      expect(screen.getByText('Book workspace')).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(mocks.bookRow);
    } else {
      expect((await screen.findByRole('alert')).textContent).toBe('Could not open this chat.');
      expect(screen.queryByRole('button', { name: 'Open mobile Agent' })).toBeTruthy();
      expect(screen.queryByText('Book workspace')).toBeNull();
      expect(characterDb.updateSettings).not.toHaveBeenCalled();
      expect(mocks.dismiss).not.toHaveBeenCalled();
    }
    expect(read).toHaveBeenCalledWith('other-book');
  },
);

it.each(['missing owner', 'read failure'])('keeps the current route and reports a failed activity jump: %s', async failure => {
  const read = vi.mocked(characterDb.getCharacter);
  if (failure === 'missing owner') read.mockResolvedValue(undefined);
  else read.mockRejectedValue(new Error('Storage read failed'));
  render(<MemoryRouter initialEntries={['/import']}><App /></MemoryRouter>);
  clickActivityRun();

  expect((await screen.findByRole('alert')).textContent).toBe('Could not open this chat.');
  expect(read).toHaveBeenCalledWith('other-card');
  expect(screen.queryByText('Import route')?.textContent).toBe('Import route');
  expect(screen.getByRole('button', { name: 'Chat activity' }).getAttribute('aria-expanded')).toBe('true');
  expect(mocks.dismiss).not.toHaveBeenCalled();
});

it.each([false, true])('validates the character in the delayed last-active transaction (deleted: %s)', async deleted => {
  let durable: Character | undefined = character;
  let settings = (await characterDb.getSettings())!;
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const begin = vi.fn();
  let holdsOwner = false;
  vi.mocked(characterDb.getCharacter).mockImplementation(async () => durable);
  vi.mocked(characterDb.getSettings).mockImplementation(async () => settings);
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((async () => {
      const hasOwnership = args.slice(1, -1).flat().includes(characterDb.characters)
        && args.slice(1, -1).flat().includes(characterDb.settings);
      if (hasOwnership) {
        begin();
        await wait;
      }
      holdsOwner = hasOwnership;
      try { return await (args.at(-1) as () => Promise<unknown>)(); }
      finally { holdsOwner = false; }
    })()));
  vi.mocked(characterDb.updateSettings).mockImplementation(async patch => {
    if (!holdsOwner && patch.lastActiveCharacterId) {
      begin();
      await wait;
    }
    settings = { ...settings, ...patch, ui: { ...settings.ui, ...patch.ui } };
    return settings;
  });
  await act(async () => { render(<MemoryRouter initialEntries={['/import']}><App /></MemoryRouter>); });
  clickActivityRun();
  await waitFor(() => expect(begin).toHaveBeenCalled());
  if (deleted) durable = undefined;
  await act(async () => release());

  if (deleted) {
    expect((await screen.findByRole('alert')).textContent).toBe('Could not open this chat.');
    expect(screen.getByText('Import route')).toBeTruthy();
    expect(mocks.dismiss).not.toHaveBeenCalled();
  } else {
    fireEvent.click(await screen.findByRole('button', { name: 'orion for other-card' }));
    expect(screen.queryByText('Import route')).toBeNull();
    expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(mocks.row);
  }
  expect(settings.lastActiveCharacterId).toBe(deleted ? undefined : character.id);
});

it.each([false, true])('only leaves Import if the character survives the timestamp write (deleted: %s)', async deleted => {
  let durable: Character | undefined = character;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(characterDb.getCharacter).mockImplementation(async () => durable);
  vi.mocked(characterDb.updateLastOpened).mockRestore();
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  const mark = vi.spyOn(characterDb.characters, 'update').mockImplementation(() =>
    Dexie.Promise.resolve(gate.then(() => durable ? 1 : 0)));
  vi.spyOn(characterDb.characterListIndex, 'get').mockResolvedValue(undefined);
  render(<MemoryRouter initialEntries={['/import']}><App /></MemoryRouter>);
  clickActivityRun();
  await waitFor(() => expect(mark).toHaveBeenCalled());
  if (deleted) durable = undefined;
  await act(async () => release());

  if (deleted) {
    expect((await screen.findByRole('alert')).textContent).toBe('Could not open this chat.');
    expect(screen.getByText('Import route')).toBeTruthy();
    expect(mocks.dismiss).not.toHaveBeenCalled();
  } else {
    fireEvent.click(await screen.findByRole('button', { name: 'orion for other-card' }));
    expect(screen.queryByText('Import route')).toBeNull();
    expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(mocks.row);
  }
});

it('keeps the outgoing lorebook when a character is deleted during baseline preparation', async () => {
  let durable: Character | undefined = {
    ...character, data: { ...character.data, extensions: { character_vault_imported: true } },
  };
  vi.mocked(characterDb.getCharacter).mockImplementation(async () => durable);
  const book = {
    id: 'other-book', name: 'Other book', book: createEmptyCharacterBook('Other book'),
    version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', tags: [],
  };
  vi.spyOn(characterDb, 'getLorebook').mockResolvedValue(book);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('2026-01-02');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockResolvedValue(book);
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  vi.spyOn(characterDb, 'getSnapshotMetadataForCharacter').mockResolvedValue([]);
  const write = vi.spyOn(characterDb, 'createSnapshot').mockResolvedValue(null);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const prepare = vi.spyOn(characterSnapshotService, 'prepareSnapshot').mockImplementation(async card => {
    await gate;
    return { characterId: card.id, source: 'open', payload: { name: card.name, ...card.data, data: card.data, imageData: '', thumbnailData: '' },
      imageHash: null, payloadHash: 'hash' };
  });
  render(<MemoryRouter><App /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Chat activity' }));
  fireEvent.click(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Other book · Agent/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'agent for other-book' }));
  mocks.dismiss.mockClear();
  clickActivityRun();
  await waitFor(() => expect(prepare).toHaveBeenCalled());
  durable = undefined;
  await act(async () => release());

  expect((await screen.findByRole('alert')).textContent).toBe('Could not open this chat.');
  expect(screen.getByText('Book workspace')).toBeTruthy();
  expect(write).not.toHaveBeenCalled();
  expect(mocks.dismiss).not.toHaveBeenCalled();
});

it.each(['before timestamp write', 'during snapshot preparation'] as const)(
  'keeps the character when a lorebook is deleted %s', async timing => {
    render(<MemoryRouter><App /></MemoryRouter>);
    clickActivityRun();
    fireEvent.click(await screen.findByRole('button', { name: 'orion for other-card' }));
    mocks.dismiss.mockClear();
    vi.mocked(characterDb.updateSettings).mockClear();
    const book = {
      id: 'other-book', name: 'Other book', book: createEmptyCharacterBook('Other book'),
      version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', tags: [],
    };
    let durable: typeof book | undefined = book;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const snapshots: string[] = [];
    vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
      Dexie.Promise.resolve((async () => {
        const initial = snapshots.length;
        try {
          return await (args.at(-1) as () => Promise<unknown>)();
        } catch (error) {
          snapshots.length = initial;
          throw error;
        }
      })()));
    vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => durable);
    vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
    vi.spyOn(characterDb.lorebooks, 'get').mockImplementation(() => Dexie.Promise.resolve(durable));
    const mark = vi.spyOn(characterDb.lorebooks, 'update').mockImplementation(() =>
      Dexie.Promise.resolve((timing === 'before timestamp write' ? gate : Promise.resolve()).then(() => durable ? 1 : 0)));
    vi.spyOn(characterDb.lorebookListIndex, 'get').mockResolvedValue(undefined);
    vi.spyOn(characterDb, 'getLorebookSnapshotMetadata').mockResolvedValue([]);
    const prepare = vi.spyOn(lorebookSnapshotService, 'prepareSnapshot').mockImplementation(async () => {
      if (timing === 'during snapshot preparation') await gate;
      return { lorebookId: book.id, source: 'open', payload: { name: book.name, book: book.book, tags: [] }, payloadHash: 'hash' };
    });
    vi.spyOn(characterDb, 'createLorebookSnapshot').mockImplementation(async ({ lorebookId }) => {
      snapshots.push(lorebookId);
      return null;
    });

    fireEvent.click(screen.getByRole('button', { name: 'Chat activity' }));
    fireEvent.click(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Other book · Agent/ }));
    await waitFor(() => expect(timing === 'before timestamp write' ? mark : prepare).toHaveBeenCalled());
    durable = undefined;
    await act(async () => release());

    await waitFor(() => {
      const activityOpen = screen.getByRole('button', { name: 'Chat activity' }).getAttribute('aria-expanded');
      expect(activityOpen === 'false' || screen.queryByRole('alert')).toBeTruthy();
    });
    expect(screen.queryByRole('alert')?.textContent).toBe('Could not open this chat.');
    expect(screen.queryByRole('button', { name: 'Open mobile Agent' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'agent for other-book' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Chat activity' }).getAttribute('aria-expanded')).toBe('true');
    expect(snapshots).toEqual([]);
    expect(mocks.dismiss).not.toHaveBeenCalled();
    expect(characterDb.updateSettings).not.toHaveBeenCalled();
  },
);

it('makes global activity inert beneath the mobile Agent until the panel closes', async () => {
  render(<MemoryRouter><App /></MemoryRouter>);
  const activity = screen.getByRole('button', { name: 'Chat activity' }).parentElement!;
  clickActivityRun();
  fireEvent.click(await screen.findByRole('button', { name: 'orion for other-card' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Open mobile Agent' }));
  expect(activity.hasAttribute('inert')).toBe(true);
  expect(activity.classList.contains('z-30')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Close mobile Agent' }));
  expect(activity.hasAttribute('inert')).toBe(false);
  expect(activity.classList.contains('z-40')).toBe(true);
});

it.each([false, true])('only leaves Import if the lorebook survives its list refresh (deleted: %s)', async deleted => {
  const book = {
    id: 'other-book', name: 'Other book', book: createEmptyCharacterBook('Other book'),
    version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', tags: [],
  };
  let durable: typeof book | undefined = book;
  let opening = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const refreshStarted = vi.fn();
  vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => durable);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockImplementation(async () => {
    opening = true;
    return '2026-01-02';
  });
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async () => {
    if (!durable) throw new Error('Lorebook not found');
    return durable;
  });
  vi.mocked(characterDb.getAllLorebookListItems).mockImplementation(async () => {
    if (opening) {
      refreshStarted();
      await gate;
    }
    return [];
  });
  await act(async () => { render(<MemoryRouter initialEntries={['/import']}><App /></MemoryRouter>); });
  fireEvent.click(screen.getByRole('button', { name: 'Chat activity' }));
  fireEvent.click(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Other book · Agent/ }));
  await waitFor(() => expect(refreshStarted).toHaveBeenCalled());
  expect(screen.getByText('Import route')).toBeTruthy();
  if (deleted) durable = undefined;
  await act(async () => release());
  if (deleted) {
    expect((await screen.findByRole('alert')).textContent).toBe('Could not open this chat.');
    expect(screen.getByText('Import route')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Chat activity' }).getAttribute('aria-expanded')).toBe('true');
    expect(mocks.dismiss).not.toHaveBeenCalled();
  } else {
    fireEvent.click(await screen.findByRole('button', { name: 'agent for other-book' }));
    expect(screen.queryByText('Import route')).toBeNull();
    expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(mocks.bookRow);
  }
});

it.each([false, true])('reports deletion while activity data refreshes (target was last row: %s)', async onlyRow => {
  const book = {
    id: 'other-book', name: 'Other book', book: createEmptyCharacterBook('Other book'),
    version: 1, createdAt: '2026-01-01', updatedAt: '2026-01-01', tags: [],
  };
  mocks.rows = onlyRow ? [mocks.bookRow] : [mocks.row, mocks.bookRow];
  let durable: typeof book | undefined = book;
  let opening = false;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const refreshStarted = vi.fn();
  vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => durable);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockImplementation(async () => {
    opening = true;
    return '2026-01-02';
  });
  const validation = vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async () => {
    if (!durable) throw new Error('Lorebook not found');
    return durable;
  });
  vi.mocked(characterDb.getAllLorebookListItems).mockImplementation(async () => {
    if (opening) {
      refreshStarted();
      await gate;
    }
    return [];
  });
  const app = () => <MemoryRouter initialEntries={['/import']}><App /></MemoryRouter>;
  const { rerender } = render(app());
  fireEvent.click(screen.getByRole('button', { name: 'Chat activity' }));
  fireEvent.click(within(screen.getByRole('region', { name: 'Chat activity' })).getByRole('button', { name: /Other book · Agent/ }));
  await waitFor(() => expect(refreshStarted).toHaveBeenCalled());
  durable = undefined;
  mocks.rows = onlyRow ? [] : [mocks.row];
  rerender(app());
  await act(async () => release());
  await waitFor(() => expect(validation).toHaveBeenCalled());
  expect(screen.getByText('Import route')).toBeTruthy();
  expect(mocks.dismiss).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')?.textContent).toBe('Could not open this chat.');
  fireEvent.click(screen.getByRole('button', { name: 'Chat activity' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(!!screen.queryByRole('button', { name: 'Chat activity' })).toBe(!onlyRow);
});
