// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import Dexie from 'dexie';
import { MemoryRouter } from 'react-router-dom';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../../../src/App';
import { useCharacterContext } from '../../../src/context';
import { customContextService } from '../../../src/services/CustomContextService';
import { emptyCharacterSpec } from '../../../src/agent/hosts/character/fields';
import { characterDb } from '../../../src/db/CharacterDatabase';
import { createEmptyCharacterBook, EMPTY_CUSTOM_CONTEXT_META, DEFAULT_CHARACTER_VAULT_SETTINGS, type Character } from '../../../src/db/characterTypes';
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
  const context = useCharacterContext();
  return <button onClick={() => void context.openCharacter('other-card')}>Open card from vault</button>;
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
  vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockResolvedValue(undefined);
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

it.each([
  [320, 'agent', '/import'], [320, 'orion', '/import'],
  [320, 'agent', '/'], [320, 'orion', '/'],
  [320, 'agent', 'same owner'], [320, 'orion', 'same owner'],
  [1024, 'agent', '/import'], [1024, 'orion', '/import'],
] as const)('opens a character activity destination at %i px in %s from %s', async (width, panel, from) => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width < 1024 && (query === '(width < 1024px)' || query === '(max-width: 1023px)'),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockResolvedValue(undefined);
  vi.spyOn(customContextService, 'getMeta').mockResolvedValue(EMPTY_CUSTOM_CONTEXT_META);
  const run = { ...mocks.row, panel };
  const title = panel === 'agent' ? 'Agent composer' : 'Orion composer';
  const openAtAcknowledgement = vi.fn();
  mocks.dismiss.mockImplementationOnce(async () => {
    openAtAcknowledgement(!!screen.queryByLabelText(title));
  });
  mocks.rows = [run];
  render(<MemoryRouter initialEntries={[from === 'same owner' ? '/' : from]}><App /></MemoryRouter>);
  if (from !== '/import') {
    const vault = await screen.findByText('Open card from vault');
    if (from === 'same owner') {
      await act(async () => fireEvent.click(vault));
      expect(await screen.findByTitle('Toggle Ask AI Panel')).toHaveProperty('ariaExpanded', 'false');
    }
  }
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Chat activity' })));
  const activity = screen.getByRole('region', { name: 'Chat activity' });
  await act(async () => fireEvent.click(within(activity).getByRole('button', { name: /Other card/ })));
  await waitFor(() => expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(run));
  expect(openAtAcknowledgement).toHaveBeenCalledExactlyOnceWith(true);
  const trigger = screen.queryByTitle('Toggle Ask AI Panel');
  if (width < 1024) expect(trigger?.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByLabelText(title)).toBeTruthy();
});

it.each((['agent', 'orion'] as const).flatMap(panel =>
  (['/ai-create', 'other card'] as const).map(from => [panel, from] as const),
))('acknowledges the mounted lorebook %s composer from %s in Strict Mode', async (panel, from) => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(width < 1024px)' || query === '(max-width: 1023px)',
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  }));
  vi.spyOn(characterDb, 'getCharacterLorebookAttachments').mockResolvedValue(undefined);
  vi.spyOn(customContextService, 'getMeta').mockResolvedValue(EMPTY_CUSTOM_CONTEXT_META);
  const vault = {
    id: 'target-book', name: 'Activity book', book: createEmptyCharacterBook('Book'),
    tags: [], version: 1, updatedAt: '2026-01-01', createdAt: '2026-01-01',
  };
  vi.spyOn(characterDb, 'getLorebook').mockResolvedValue(vault);
  vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
  vi.spyOn(characterDb, 'updateLorebookLastOpened').mockResolvedValue('2026-01-02');
  vi.spyOn(lorebookSnapshotService, 'openWithBaseline').mockImplementation(async book => book);
  const run = { ...mocks.row, ownerType: 'lorebook', ownerId: vault.id, ownerName: vault.name, panel } as const;
  mocks.rows = [run];
  const title = panel === 'orion' ? 'Orion composer' : 'Lorebook Agent composer';
  const openAtAcknowledgement = vi.fn();
  mocks.dismiss.mockImplementation(async () => { openAtAcknowledgement(!!screen.queryByLabelText(title)); });
  render(<StrictMode><MemoryRouter initialEntries={[from === 'other card' ? '/' : from]}><App /></MemoryRouter></StrictMode>);
  if (from === 'other card') {
    const openCard = await screen.findByText('Open card from vault');
    await act(async () => fireEvent.click(openCard));
    expect(await screen.findByTitle('Toggle Ask AI Panel')).toBeTruthy();
  }
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Chat activity' })));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Activity book/ })));
  expect(await screen.findByLabelText(title)).toBeTruthy();
  await waitFor(() => expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith(run));
  expect(openAtAcknowledgement).toHaveBeenCalledExactlyOnceWith(true);
});
