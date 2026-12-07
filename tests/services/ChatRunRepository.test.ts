import { ChangeSet } from '@codemirror/state';
import { readFileSync } from 'node:fs';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentSessionService } from '../../src/agent/session/AgentSessionService';
import { createCharacterHost } from '../../src/agent/hosts/character/createHost';
import { saveOwnerReview } from '../../src/agent/session/ownerAdapters';
import { applySpecDecisions, defaultDecisions } from '../../src/agent/review/diff';
import { reviewAgainstLatest, reviewChanges } from '../../src/agent/session/reviewConflicts';
import { toLoopHistory } from '../../src/agent/ui/loopHistory';
import { RUN_INTERRUPTED_TOOL } from '../../src/agent/ui/notices';
import { CharacterDatabase } from '../../src/db/CharacterDatabase';
import { DEFAULT_SETTINGS, createEmptyCharacterBook, lorebookAttachmentIdentity, type Character, type CharacterBook, type CharacterCustomContext, type CharacterLorebookAttachments, type CharacterSpec, type CreateVaultLorebookInput, type LorebookListItem, type LorebookSnapshot, type StoredChatMessage, type StoredChatThread, type UpdateCharacterInput, type UpdateVaultLorebookInput, type VaultLorebook } from '../../src/db/characterTypes';
import { OWNER_REPLACED_NOTICE, reviewEntriesExpiredEvent, type ChatReview, type ChatRun, type ChatRunThread } from '../../src/db/chatRunTypes';
import { AIError, AIService } from '../../src/services/AIService';
import { chatHistoryService } from '../../src/services/ChatHistoryService';
import { CHAT_RUN_LEASE_MS, ChatRunLeaseLost, ChatRunRepository, chatRunRepository } from '../../src/services/ChatRunRepository';

import { characterSnapshotService } from '../../src/services/CharacterSnapshotService';
import { characterExportService } from '../../src/services/CharacterExportService';
import { captureEmbeddedDraftBase, cloneBookForEmbed, EmbeddedDraftConflict, lorebookAttachmentService, LorebookAttachmentService, synchronizedEmbeddedBookState } from '../../src/services/LorebookAttachmentService';
import { normalizeCardBook } from '../../src/services/LorebookConverter';
import { lorebookService } from '../../src/services/LorebookService';
import { BodyAcceptanceExpired, cardBodyRevision, getCommittedBodyChange, getCommittedBodyPath, vaultBodyRevision } from '../../src/services/lorebookBodyChanges';
import { diffEmbeddedBook, discardExpiredEntryConfirmation, EntryConfirmationExpired, restoreDetachedEmbeddedEntry, type EmbeddedBookEdit } from '../../src/services/embeddedBookEdits';
import { buildLorebookSnapshotPayload, lorebookSnapshotService } from '../../src/services/LorebookSnapshotService';
import { customContextService } from '../../src/services/CustomContextService';
import { vaultRestoreService } from '../../src/services/VaultRestoreService';
import { storedToAgentThread } from '../../src/services/chatHistoryMap';
import { registerChatEditor } from '../../src/utils/chatSessionFlush';

const storage = await vi.hoisted(async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const transactionContext = new AsyncLocalStorage<boolean>();
  function table<T extends object>(primaryKey: (row: T) => unknown) {
    const records = new Map<string, T>();
    function indexKey(row: T, index: string): unknown[] {
      return index.slice(1, -1).split('+').map((part) => row[part as keyof T]);
    }
    function query(matches: (row: T) => boolean, indexed = false) {
      let predicate = matches;
      let backwards = false;
      let limit = Infinity;
      const rows = () => {
        const matched = [...records.values()].filter(predicate);
        if (indexed) matched.sort((a, b) => Number((a as StoredChatMessage).seq) - Number((b as StoredChatMessage).seq));
        if (backwards) matched.reverse();
        return matched.slice(0, limit);
      };
      const collection = {
        and: (test: (row: T) => boolean) => {
          const before = predicate;
          predicate = (row) => before(row) && test(row);
          return collection;
        },
        reverse: () => { backwards = !backwards; return collection; },
        limit: (count: number) => { limit = count; return collection; },
        toArray: async () => structuredClone(rows()),
        first: async () => structuredClone(rows()[0]),
        last: async () => structuredClone(rows().at(-1)),
        delete: async () => { for (const row of rows()) records.delete(JSON.stringify(primaryKey(row))); },
        count: async () => rows().length,
      };
      return collection;
    }
    return {
      get: async (id: unknown) => structuredClone(records.get(JSON.stringify(id))),
      update: async (id: unknown, patch: Partial<T>) => {
        const key = JSON.stringify(id);
        const current = records.get(key);
        if (current) records.set(key, structuredClone({ ...current, ...patch }));
        return current ? 1 : 0;
      },
      put: async (row: T) => { records.set(JSON.stringify(primaryKey(row)), structuredClone(row)); },
      add: async (row: T) => { records.set(JSON.stringify(primaryKey(row)), structuredClone(row)); },
      delete: async (id: unknown) => { records.delete(JSON.stringify(id)); },
      clear: () => records.clear(),
      toArray: async () => structuredClone([...records.values()]),
      where: (index: string) => ({
        equals: (key: unknown[]) => query((row) => JSON.stringify(indexKey(row, index)) === JSON.stringify(key)),
        between: (lower: unknown[], upper: unknown[], includeLower: boolean, includeUpper: boolean) => query((row) => {
          const key = indexKey(row, index);
          if (key.slice(0, -1).some((value, i) => value !== lower[i])) return false;
          const seq = Number(key.at(-1));
          const lo = typeof lower.at(-1) === 'number' ? Number(lower.at(-1)) : -Infinity;
          const hi = typeof upper.at(-1) === 'number' ? Number(upper.at(-1)) : Infinity;
          return (includeLower ? seq >= lo : seq > lo) && (includeUpper ? seq <= hi : seq < hi);
        }, true),
      }),
    };
  }

  let queue = Promise.resolve();
  const threadKey = (row: Pick<ChatRun, 'ownerType' | 'ownerId' | 'panel'>) => [row.ownerType, row.ownerId, row.panel];
  const chatRuns = table<ChatRun>(threadKey);
  const chatMessages = table<StoredChatMessage>((row) => row.id);
  const chatThreads = table<StoredChatThread>(threadKey);
  const characterLorebookAttachments = table<CharacterLorebookAttachments>((row) => row.characterId);
  const characterCustomContext = table<CharacterCustomContext>((row) => row.characterId);
  const lorebookSnapshots = table<LorebookSnapshot>((row) => row.id);
  const lorebookListIndex = table<LorebookListItem>((row) => row.id);
  const owners = new Set<string>();
  const cards = new Map<string, Character>();
  const books = new Map<string, VaultLorebook>();
  const links = new Map<string, string>();
  const ownerTable = (records: Map<string, Character | VaultLorebook>) => ({
    get: async (id: string) => records.get(id) ?? (owners.has(id)
      ? { id, name: id, createdAt: 'created', updatedAt: 'updated' } : undefined),
  });
  const observers = new Set<() => Promise<void>>();
  return {
    chatRuns, chatMessages, chatThreads, characterLorebookAttachments, characterCustomContext, lorebookSnapshots, lorebookListIndex, owners, cards, books, links,
    characters: ownerTable(cards), lorebooks: ownerTable(books),
    getCharacter: async (id: string) => structuredClone(cards.get(id)),
    getLorebook: async (id: string) => structuredClone(books.get(id)),
    createLorebook: async (input: CreateVaultLorebookInput): Promise<VaultLorebook> => {
      const saved = {
        id: 'imported-book', name: input.name, description: input.description, tags: input.tags ?? [],
        book: input.book ?? createEmptyCharacterBook(input.name), version: 1,
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      };
      books.set(saved.id, saved);
      return saved;
    },
    getLorebookSnapshotById: lorebookSnapshots.get,
    resolveSnapshotImage: async () => undefined,
    createLorebookSnapshot: async () => null,
    getCharacterLorebookAttachments: async (id: string): Promise<CharacterLorebookAttachments> => {
      const lorebookId = links.get(id);
      return await characterLorebookAttachments.get(id)
        ?? { characterId: id, lorebookIds: lorebookId ? [lorebookId] : [], updatedAt: 'linked' };
    },
    getCharacterIdsLinkedToLorebook: async (id: string) => [...links].filter(([, book]) => book === id).map(([owner]) => owner),
    updateCharacter: async (id: string, input: UpdateCharacterInput) => {
      const current = cards.get(id)!;
      const saved = { ...current, ...input, data: { ...current.data, ...input.data }, updatedAt: 'saved' } as Character;
      if (JSON.stringify(saved.data.characterBook) !== JSON.stringify(current.data.characterBook)) {
        saved.embeddedBookRevision = (current.embeddedBookRevision ?? 0) + 1;
      }
      cards.set(id, saved);
      return saved;
    },
    updateLorebook: async (id: string, input: UpdateVaultLorebookInput) => {
      const saved = { ...books.get(id)!, ...input, updatedAt: 'saved' };
      books.set(id, saved);
      return saved;
    },
    updateCharacterEmbeddedBook: async (id: string, book: CharacterBook) => {
      const card = cards.get(id);
      if (!card) return false;
      if (JSON.stringify(card.data.characterBook) !== JSON.stringify(book)) {
        cards.set(id, { ...card, data: { ...card.data, characterBook: book }, updatedAt: 'copied', embeddedBookRevision: (card.embeddedBookRevision ?? 0) + 1 });
      }
      return true;
    },
    createSnapshot: vi.fn(),
    observe: <T>(query: () => Promise<T>) => ({
      subscribe: ({ next }: { next: (value: T) => void }) => {
        let previous: string | undefined;
        let emitted = false;
        const emit = async () => {
          const value = await query();
          const serialized = JSON.stringify(value);
          if (!emitted || serialized !== previous) {
            emitted = true;
            previous = serialized;
            next(value);
          }
        };
        observers.add(emit);
        return { unsubscribe: () => observers.delete(emit) };
      },
    }),
    notify: async () => { await Promise.all([...observers].map((emit) => emit())); },
    transaction: <T>(_mode: string, _tables: unknown, execute: () => Promise<T>) => {
      if (transactionContext.getStore()) return execute();
      const result = queue.then(() => transactionContext.run(true, execute));
      queue = result.then(() => undefined, () => undefined);
      return result;
    },
    reset: () => {
      owners.clear();
      cards.clear();
      books.clear();
      links.clear();
      chatMessages.clear();
      chatRuns.clear();
      chatThreads.clear();
      characterLorebookAttachments.clear();
      characterCustomContext.clear();
      lorebookSnapshots.clear();
      lorebookListIndex.clear();
      observers.clear();
    },
  };
});

vi.mock('dexie', async (importOriginal) => ({
  ...await importOriginal<typeof import('dexie')>(), liveQuery: storage.observe,
}));
vi.mock('../../src/db', () => ({ characterDb: storage }));
vi.mock('../../src/db/CharacterDatabase', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/db/CharacterDatabase')>(), characterDb: storage,
}));

const card: ChatRunThread = { ownerType: 'character', ownerId: 'Card A', panel: 'agent' };
const inputs = {
  aiConfig: { ...DEFAULT_SETTINGS.ai, baseUrl: 'http://session.test/v1', modelId: 'mock', enableStreaming: true },
  samplerSettings: DEFAULT_SETTINGS.sampler,
  promptSettings: DEFAULT_SETTINGS.prompts,
};

function source(thread = card, id = 'source'): StoredChatMessage {
  return { ...thread, id, seq: 1, content: 'Question', role: 'user', timestamp: 1 };
}

function openSession(app: AgentSessionService, thread: ChatRunThread) {
  const session = app.open(thread);
  const detach = app.attach(session, () => undefined);
  return { session, detach };
}

const cardSpec: CharacterSpec = {
  name: 'Card A', description: 'Original', personality: '', scenario: '', first_mes: '',
  mes_example: '', system_prompt: '', post_history_instructions: '', physical_description: '', alternate_greetings: ['First', 'Second'],
};

function linkedOwners() {
  const embedded = createEmptyCharacterBook('Book');
  const character = {
    id: card.ownerId, name: cardSpec.name, createdAt: 'created', updatedAt: 'initial',
    data: { spec: cardSpec, characterBook: embedded, extensions: {} },
  } as Character;
  const vault: VaultLorebook = {
    id: 'vault', name: 'Book', book: embedded, description: '', tags: [],
    createdAt: 'created', updatedAt: 'initial', version: 1,
  };
  storage.cards.set(card.ownerId, character);
  storage.books.set(vault.id, vault);
  storage.links.set(card.ownerId, vault.id);
  return { embedded, vault };
}

async function stageVaultEditAfterConvergence() {
  const { embedded, vault } = linkedOwners();
  await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
  const sharedBook = { ...embedded, description: 'Shared edit', scan_depth: 2 };
  const cardEdit = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: sharedBook } });
  const sharedCopy = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: sharedBook });
  expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization)
    .toMatchObject({ conflict: false, baseline: { embeddedBookRevision: cardEdit.saved.embeddedBookRevision } });

  const vaultEdit = { ...sharedBook, description: 'Independent vault edit', scan_depth: 4 };
  const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: vaultEdit });
  return { embedded, sharedBook, cardEdit, sharedCopy, deferred };
}

function bindCharacterDatabaseToStorage({ vault = false } = {}) {
  const putCharacter = async (character: Character) => storage.cards.set(character.id, structuredClone(character));
  const putLorebook = async (lorebook: VaultLorebook) => storage.books.set(lorebook.id, structuredClone(lorebook));
  const database = Object.assign(Object.create(CharacterDatabase.prototype) as CharacterDatabase, {
    transaction: (mode: string, ...args: unknown[]) =>
      storage.transaction(mode, args.slice(0, -1), args.at(-1) as () => Promise<unknown>),
    characters: {
      get: storage.getCharacter,
      put: putCharacter, add: putCharacter,
    },
    characterListIndex: { put: vi.fn() },
    characterCustomContext: { get: vi.fn() },
    characterLorebookAttachments: storage.characterLorebookAttachments,
    getCharacterLorebookAttachments: storage.getCharacterLorebookAttachments,
    getCharacterIdsLinkedToLorebook: storage.getCharacterIdsLinkedToLorebook,
    lorebooks: {
      get: storage.getLorebook,
      put: putLorebook, add: putLorebook,
    },
    lorebookListIndex: storage.lorebookListIndex,
    lorebookCustomContext: { get: vi.fn() },
  });
  vi.spyOn(storage, 'getCharacter').mockImplementation(database.getCharacter.bind(database));
  vi.spyOn(storage, 'updateCharacter').mockImplementation(database.updateCharacter.bind(database));
  vi.spyOn(storage, 'updateCharacterEmbeddedBook').mockImplementation(database.updateCharacterEmbeddedBook.bind(database));
  if (vault) vi.spyOn(storage, 'updateLorebook').mockImplementation(database.updateLorebook.bind(database));
  return database;
}

async function attachUnprovenCopy(proven: Character, vaultId: string) {
  const copy = { ...proven, id: 'card-b', createdAt: 'other generation' };
  storage.cards.set(copy.id, copy);
  storage.links.set(copy.id, vaultId);
  await storage.characterLorebookAttachments.put({
    characterId: copy.id, lorebookIds: [vaultId], attachmentId: 'second-link', updatedAt: 'linked',
  });
  return copy;
}

function legacyLinkedOwners(name = 'Book') {
  const { embedded, vault } = linkedOwners();
  const legacyBook = {
    ...embedded,
    name,
    entries: [{ id: 1, keys: ['harbor'], content: 'Entry', enabled: true, extensions: { position: 4 } }],
  };
  const character = storage.cards.get(card.ownerId)!;
  storage.cards.set(card.ownerId, {
    ...character, embeddedBookRevision: 7, data: { ...character.data, characterBook: legacyBook },
  });
  const book = normalizeCardBook(legacyBook);
  const normalizedVault = { ...vault, book };
  storage.books.set(vault.id, normalizedVault);
  return { vault: normalizedVault, book };
}

beforeEach(() => storage.reset());

describe('lorebook body write evidence', () => {
  const beforeBody = 'alpha\nalpha\nomega';
  const draftBody = 'alpha\nomega';
  const acceptedBody = 'Expanded body\nomega';
  const copyLength = 'alpha\n'.length;
  let nextOwner = 0;

  async function duplicateBook() {
    const { embedded, vault } = linkedOwners();
    const createdAt = new Date(Date.UTC(2026, 1, ++nextOwner)).toISOString();
    storage.cards.set(card.ownerId, { ...storage.cards.get(card.ownerId)!, createdAt });
    storage.books.set(vault.id, { ...vault, createdAt, updatedAt: createdAt });
    bindCharacterDatabaseToStorage({ vault: true });
    const book = {
      ...embedded, entries: [{ id: 0, entryIdentity: 'copy-row', keys: ['copy'], content: beforeBody, enabled: true, extensions: {} }],
    };
    const initial = await lorebookAttachmentService.stageVaultCopy(vault.id, { book });
    await lorebookAttachmentService.writeDeferredVaultCopy(initial);
    const savedVault = (await storage.getLorebook(vault.id))!;
    const savedCard = (await storage.getCharacter(card.ownerId))!;
    return { savedCard, savedVault };
  }

  function withBody(book: CharacterBook, content: string) {
    return { ...book, entries: [{ ...book.entries[0], content }] };
  }

  it.each(['both in one batch', 'committed draft', 'competing deletion'] as const)('fences embedded Accept with %s', async ordering => {
    const { savedCard } = await duplicateBook();
    const book = savedCard.data.characterBook!;
    const base = captureEmbeddedDraftBase(savedCard, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(savedCard.id)));
    const revision = cardBodyRevision(savedCard.id, savedCard);
    const draft = withBody(book, draftBody);
    const ranges = ChangeSet.of({ from: copyLength, to: copyLength * 2 }, beforeBody.length);
    const deletion = diffEmbeddedBook(book, draft, new Map([[0, ranges]]))!;
    const token = Symbol();
    deletion.entries[0].bodyChange = { changes: ranges, token, base: revision };
    const after = withBody(draft, acceptedBody);
    const accepted = diffEmbeddedBook(draft, after)!;
    accepted.entries[0].bodyAcceptance = {
      base: revision, row: book.entries[0], wasSaved: true, queued: [{ token, changes: ranges }],
      from: 0, to: copyLength, text: 'alpha\n', insert: 'Expanded body\n',
    };

    if (ordering === 'committed draft') {
      await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook: draft } }, { ...base, edits: [deletion] });
    } else if (ordering === 'competing deletion') {
      const competing = diffEmbeddedBook(book, draft, new Map([[0, ChangeSet.of({ from: 0, to: copyLength }, beforeBody.length)]]))!;
      await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook: draft } }, { ...base, edits: [competing] });
    }
    const save = lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook: after } },
      { ...base, edits: ordering === 'committed draft' ? [accepted] : [deletion, accepted] });
    if (ordering === 'competing deletion') await expect(save).rejects.toBeInstanceOf(BodyAcceptanceExpired);
    else await save;
    expect((await storage.getCharacter(savedCard.id))!.data.characterBook!.entries[0].content)
      .toBe(ordering === 'competing deletion' ? draftBody : acceptedBody);
  });

  it('keeps a captured selection when its newly added row commits before Accept', async () => {
    const { savedCard } = await duplicateBook();
    const book = savedCard.data.characterBook!;
    const base = captureEmbeddedDraftBase(savedCard, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(savedCard.id)));
    const row = { ...book.entries[0], id: 1, entryIdentity: 'added-row' };
    const withRow = { ...book, entries: [...book.entries, row] };
    const after = { ...book, entries: [...book.entries, { ...row, content: 'Expanded body\nalpha\nomega' }] };
    const added = diffEmbeddedBook(book, withRow)!;
    const accepted = diffEmbeddedBook(withRow, after)!;
    accepted.entries[0].bodyAcceptance = {
      base: cardBodyRevision(savedCard.id, savedCard), row, wasSaved: false, queued: [],
      from: 0, to: copyLength, text: 'alpha\n', insert: 'Expanded body\n',
    };
    await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook: withRow } }, { ...base, edits: [added] });
    const { saved } = await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id,
      { data: { characterBook: after } }, { ...base, edits: [accepted] });
    expect(saved.data.characterBook?.entries).toEqual(after.entries);
  });

  it.each([
    ['one batch', 'exact draft'],
    ['separate commits', 'exact draft'],
    ['one batch', 'missing draft steps'],
    ['separate commits', 'missing draft steps'],
    ['separate commits', 'competing draft'],
    ['separate commits', 'replaced row'],
  ] as const)('validates Accept of a draft on a newly added row (%s, %s)', async (ordering, evidence) => {
    const { savedCard } = await duplicateBook();
    const book = savedCard.data.characterBook!;
    const base = captureEmbeddedDraftBase(savedCard, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(savedCard.id)));
    const revision = cardBodyRevision(savedCard.id, savedCard);
    const selected = 'unique draft';
    const row = { ...book.entries[0], id: 1, entryIdentity: 'added-row', content: '' };
    const draftedRow = { ...row, content: selected };
    const added = { ...book, entries: [...book.entries, row] };
    const drafted = { ...book, entries: [...book.entries, draftedRow] };
    const expanded = { ...book, entries: [...book.entries, { ...row, content: 'Expanded body' }] };
    const ranges = ChangeSet.of({ from: 0, insert: selected }, 0);
    const step = { changes: ranges, token: Symbol() };
    const add = diffEmbeddedBook(book, added)!;
    const edit = diffEmbeddedBook(added, drafted, new Map([[row.id, ranges]]))!;
    edit.entries[0].bodyChange = { ...step, base: revision, token: evidence === 'competing draft' ? Symbol() : step.token };
    const accept = diffEmbeddedBook(drafted, expanded)!;
    accept.entries[0].bodyAcceptance = {
      base: revision, wasSaved: false,
      row: evidence === 'missing draft steps' ? draftedRow : row,
      queued: evidence === 'missing draft steps' ? [] : [step],
      from: 0, to: selected.length, text: selected, insert: 'Expanded body',
    };
    const save = (characterBook: CharacterBook, edits: EmbeddedBookEdit[]) =>
      lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook } }, { ...base, edits });

    let durable = book;
    if (ordering === 'separate commits') {
      await save(added, [add]);
      await save(drafted, [edit]);
      durable = drafted;
      if (evidence === 'replaced row') {
        durable = { ...book, entries: [...book.entries, { ...draftedRow, entryIdentity: 'replacement' }] };
        await save(durable, [diffEmbeddedBook(drafted, durable)!]);
      }
    }
    const accepted = save(expanded, ordering === 'one batch' ? [add, edit, accept] : [accept]);
    if (evidence === 'exact draft') {
      await accepted;
      durable = expanded;
    } else {
      await expect(accepted).rejects.toBeInstanceOf(BodyAcceptanceExpired);
    }
    expect((await storage.getCharacter(savedCard.id))!.data.characterBook!.entries).toEqual(durable.entries);
  });

  it.each(['competing deletion', 'one batch', 'disjoint save'] as const)('validates an embedded Duplicate after queued Accept (%s)', async ordering => {
    const { savedCard } = await duplicateBook();
    const book = savedCard.data.characterBook!;
    const source = book.entries[0];
    const base = captureEmbeddedDraftBase(savedCard, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(savedCard.id)));
    const revision = cardBodyRevision(savedCard.id, savedCard);
    const draft = withBody(book, draftBody);
    const ranges = ChangeSet.of({ from: copyLength, to: copyLength * 2 }, beforeBody.length);
    const deletion = diffEmbeddedBook(book, draft, new Map([[0, ranges]]))!;
    const token = Symbol();
    deletion.entries[0].bodyChange = { changes: ranges, token, base: revision };
    const after = withBody(draft, acceptedBody);
    const accepted = diffEmbeddedBook(draft, after)!;
    const acceptedToken = Symbol();
    const acceptedRanges = ChangeSet.of({ from: 0, to: copyLength, insert: 'Expanded body\n' }, draftBody.length);
    accepted.entries[0].bodyChange = { changes: acceptedRanges, token: acceptedToken, base: revision };
    accepted.entries[0].bodyAcceptance = {
      base: revision, row: source, wasSaved: true, queued: [{ token, changes: ranges }],
      from: 0, to: copyLength, text: 'alpha\n', insert: 'Expanded body\n',
    };
    const duplicate = { ...after.entries[0], id: 1, entryIdentity: 'duplicate-row' };
    const proposed = { ...after, entries: [...after.entries, duplicate] };
    const duplicated = {
      ...diffEmbeddedBook(after, proposed)!,
      confirmedEntry: { id: source.id, entryIdentity: source.entryIdentity },
      duplicate: { id: duplicate.id, draft: { base: revision, row: source, wasSaved: true,
        queued: [{ token, changes: ranges }, { token: acceptedToken, changes: acceptedRanges }] } },
    };
    const edits = [deletion, accepted, duplicated];
    const save = (pending = edits) => lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id,
      { data: { characterBook: proposed } }, { ...base, edits: pending });

    if (ordering === 'competing deletion') {
      const competingEdit = diffEmbeddedBook(book, draft, new Map([[0, ChangeSet.of({ from: 0, to: copyLength }, beforeBody.length)]]))!;
      await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook: draft } }, { ...base, edits: [competingEdit] });
      await expect(save()).rejects.toBeInstanceOf(BodyAcceptanceExpired);
      const recovered = discardExpiredEntryConfirmation(edits, source)!.remaining;
      await expect(save(recovered)).rejects.toBeInstanceOf(EntryConfirmationExpired);
      const remaining = discardExpiredEntryConfirmation(recovered, duplicated.confirmedEntry)!.remaining;
      await save(remaining);
    } else if (ordering === 'disjoint save') {
      const { saved } = await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id,
        { data: { characterBook: after } }, { ...base, edits: [deletion, accepted] });
      const currentBook = saved.data.characterBook!;
      const appended = withBody(currentBook, acceptedBody + '!');
      const append = diffEmbeddedBook(currentBook, appended,
        new Map([[0, ChangeSet.of({ from: acceptedBody.length, insert: '!' }, acceptedBody.length)]]))!;
      await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook: appended } },
        { ...captureEmbeddedDraftBase(saved, base.attachment), edits: [append] });
      await save([duplicated]);
    } else {
      await save();
    }
    const copied = ordering === 'disjoint save' ? acceptedBody + '!' : acceptedBody;
    expect((await storage.getCharacter(savedCard.id))!.data.characterBook!.entries.map(row => row.content))
      .toEqual(ordering === 'competing deletion' ? [draftBody] : [copied, copied]);
  });

  it.each([false, true])('copies a newly added source before deleting it (source committed: %s)', async committed => {
    const { savedCard } = await duplicateBook();
    const book = savedCard.data.characterBook!;
    const base = captureEmbeddedDraftBase(savedCard, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(savedCard.id)));
    const revision = cardBodyRevision(savedCard.id, savedCard);
    const source = { ...book.entries[0], id: 1, entryIdentity: 'new-source', content: 'New entry' };
    const added = { ...book, entries: [...book.entries, source] };
    const changedSource = { ...source, content: 'New entry body' };
    const changed = { ...added, entries: [...book.entries, changedSource] };
    const copied = { ...changedSource, id: 2, entryIdentity: 'copied-row' };
    const duplicated = { ...changed, entries: [...changed.entries, copied] };
    const final = { ...duplicated, entries: [...book.entries, copied] };
    const changes = ChangeSet.of({ from: source.content.length, insert: ' body' }, source.content.length);
    const step = { token: Symbol(), changes };
    const modification = diffEmbeddedBook(added, changed, new Map([[source.id, changes]]))!;
    modification.entries[0].bodyChange = { ...step, base: revision };
    const pending = [diffEmbeddedBook(book, added)!, modification];
    if (committed) {
      await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook: changed } }, { ...base, edits: pending });
    }
    const duplicate = {
      ...diffEmbeddedBook(changed, duplicated)!,
      confirmedEntry: { id: source.id, entryIdentity: source.entryIdentity },
      duplicate: { id: copied.id, draft: { base: revision, row: source, wasSaved: false, queued: [step] } },
    };
    await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook: final } },
      { ...base, edits: [...(committed ? [] : pending), duplicate, diffEmbeddedBook(duplicated, final)!] });
    expect((await storage.getCharacter(savedCard.id))!.data.characterBook!.entries).toEqual(final.entries);
  });

  it.each([['vault', true], ['card', true], ['vault', false], ['card', false]] as const)(
    'projects duplicate deletion ranges from the %s only with verified revisions (%s)', async (source, proven) => {
    const { savedCard, savedVault } = await duplicateBook();
    if (!proven) {
      const link = await storage.getCharacterLorebookAttachments(savedCard.id);
      const copy = link.synchronization!.rowIdentityCopy!;
      await storage.characterLorebookAttachments.put({
        ...link, synchronization: { ...link.synchronization!, rowIdentityCopy: { ...copy, vaultBookUpdatedAt: undefined } },
      });
    }
    const cardBook = savedCard.data.characterBook!;
    const ranges = ChangeSet.of({ from: copyLength, to: copyLength * 2 }, beforeBody.length);
    const book = source === 'vault' ? savedVault.book : cardBook;
    const draft = withBody(book, draftBody);
    const change = diffEmbeddedBook(book, draft, new Map([[0, ranges]]))!;
    if (source === 'vault') {
      await lorebookAttachmentService.stageVaultCopy(savedVault.id, {}, { revision: savedVault, change });
      const copy = await lorebookAttachmentService.stageVaultCopy(savedVault.id, { tags: ['metadata'] });
      await lorebookAttachmentService.writeDeferredVaultCopy(copy);
      const saved = (await storage.getCharacter(savedCard.id))!;
      const row = saved.data.characterBook!.entries[0];
      expect(row.content).toBe(draftBody);
      expect(getCommittedBodyChange(cardBodyRevision(savedCard.id, savedCard), cardBook.entries[0],
        cardBodyRevision(saved.id, saved), row)?.changes.toJSON()).toEqual(proven ? ranges.toJSON() : undefined);
    } else {
      const base = captureEmbeddedDraftBase(savedCard, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(savedCard.id)));
      const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(savedCard.id, { data: { characterBook: draft } },
        { ...base, edits: [change] });
      expect(await lorebookAttachmentService.syncSavedEmbedded(sync)).toMatchObject({ pushedToVault: true });
      const saved = (await storage.getLorebook(savedVault.id))!;
      expect(saved.book.entries[0].content).toBe(draftBody);
      expect(getCommittedBodyChange(vaultBodyRevision(savedVault), savedVault.book.entries[0],
        vaultBodyRevision(saved), saved.book.entries[0])?.changes.toJSON()).toEqual(proven ? ranges.toJSON() : undefined);
    }
  });

  it.each(['body change', 'row replacement', 'retention limit'] as const)('expires earlier ranges after a %s', async expiry => {
    const { savedVault } = await duplicateBook();
    const book = savedVault.book;
    const draft = withBody(book, draftBody);
    const ranges = ChangeSet.of({ from: copyLength, to: copyLength * 2 }, beforeBody.length);
    const change = diffEmbeddedBook(book, draft, new Map([[0, ranges]]))!;
    const firstSave = await lorebookAttachmentService.stageVaultCopy(savedVault.id, {}, { revision: savedVault, change });

    if (expiry === 'body change') {
      await lorebookAttachmentService.stageVaultCopy(savedVault.id, { book: withBody(book, beforeBody) });
      await lorebookAttachmentService.stageVaultCopy(savedVault.id, { book: draft });
    } else if (expiry === 'row replacement') {
      await lorebookAttachmentService.stageVaultCopy(savedVault.id, {
        book: { ...draft, entries: [{ ...draft.entries[0], entryIdentity: 'replacement' }] },
      });
    } else {
      let revision = firstSave.lorebook;
      for (let index = 0; index < 16; index++) {
        const current = revision.book;
        const before = current.entries[0].content;
        const suffix = index % 2 === 0 ? '!' : '';
        const ranges = ChangeSet.of({ from: draftBody.length, to: before.length, insert: suffix }, before.length);
        const change = diffEmbeddedBook(current, withBody(current, draftBody + suffix), new Map([[0, ranges]]))!;
        revision = (await lorebookAttachmentService.stageVaultCopy(savedVault.id, {}, { revision, change })).lorebook;
      }
      expect(getCommittedBodyPath(vaultBodyRevision(savedVault), book.entries[0],
        vaultBodyRevision(revision), revision.book.entries[0], true)).toBeNull();
    }
    const saved = (await storage.getLorebook(savedVault.id))!;
    expect(saved.book.entries[0].content).toBe(draftBody);
    expect(getCommittedBodyChange(vaultBodyRevision(savedVault), book.entries[0], vaultBodyRevision(saved), saved.book.entries[0]))
      .toBeUndefined();
  });
});
afterEach(() => vi.restoreAllMocks());

it.each([false, true])('retains both ZIP lorebook titles through Agent Apply and History (approved rename: %s)', async rename => {
  storage.reset();
  const name = 'vault-lorebook-legacy.zip';
  const bytes = Uint8Array.from(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  const loaded = await vaultRestoreService.loadPreview(new File([bytes], name));
  expect(await vaultRestoreService.restore(loaded)).toMatchObject({ lorebooksImported: 1, errors: [] });
  const restored = (await storage.getLorebook('imported-book'))!;
  const label = 'Vault shelf label';
  const internal = 'Internal setting title';
  expect([restored.name, restored.book.name]).toEqual([label, internal]);
  await storage.lorebookSnapshots.put({
    id: 'baseline-title', lorebookId: restored.id, source: 'open', createdAt: restored.createdAt,
    payload: buildLorebookSnapshotPayload(restored), payloadHash: 'baseline-hash',
  });
  const database = Object.assign(Object.create(CharacterDatabase.prototype) as CharacterDatabase, {
    transaction: (_mode: string, ...args: unknown[]) => storage.transaction('rw', [], args.at(-1) as () => Promise<unknown>),
    lorebooks: {
      get: storage.getLorebook,
      put: async (saved: VaultLorebook) => { storage.books.set(saved.id, structuredClone(saved)); },
    },
    lorebookListIndex: storage.lorebookListIndex,
  });
  vi.spyOn(storage, 'updateLorebook').mockImplementation(database.updateLorebook.bind(database));
  const proposed = {
    ...restored.book, name: rename ? 'New title' : internal,
    entries: restored.book.entries.map(entry => ({ ...entry, content: 'Edited body' })),
  };
  const thread: ChatRunThread = { ownerType: 'lorebook', ownerId: restored.id, panel: 'agent' };
  const run = (await chatRunRepository.start(thread, source(thread), {}))!;
  expect(await saveOwnerReview(run, { kind: 'lorebook', payload: { originalBook: restored.book, proposedBook: proposed } }))
    .toMatchObject({ conflicts: false });
  const edited = (await storage.getLorebook(restored.id))!;
  expect.soft([edited.name, edited.book.name]).toEqual(rename ? ['New title', 'New title'] : [label, internal]);
  expect(edited.book.entries[0].content).toBe('Edited body');
  const rolledBack = await lorebookSnapshotService.restore('baseline-title');
  expect.soft([rolledBack.name, rolledBack.book.name]).toEqual([label, internal]);
  expect(await storage.getLorebook(restored.id)).toMatchObject({ name: label, book: expect.objectContaining({ name: internal }) });

  const archived = await characterExportService.exportVaultAsZip([], [rolledBack]);
  const zip = await JSZip.loadAsync(await archived.blob!.arrayBuffer());
  const restoredEntry = zip.file('lorebooks/Vault shelf label.json')!;
  expect(JSON.parse(await restoredEntry.async('string'))).toMatchObject({
    characterVaultName: label, originalData: { name: internal },
  });
});

describe('chat run repository', () => {
  it('atomically accepts one same-thread send and preserves the Go session until New chat', async () => {
    storage.owners.add(card.ownerId);
    const [first, second] = await Promise.all([
      chatRunRepository.start(card, source(), {}),
      chatRunRepository.start(card, source(card, 'overlap'), {}),
    ]);
    expect(first?.status).toBe('queued');
    expect(second).toBeUndefined();
    expect((await chatHistoryService.loadTail(card)).messages.map((message) => message.id)).toEqual(['source']);

    const provider = await chatRunRepository.providerSession(first!);
    await chatRunRepository.checkpoint(first!, { status: 'completed', leaseUntil: undefined });
    const later = await chatRunRepository.start(card, source(card, 'later'), {});
    expect(await chatRunRepository.providerSession(later!)).toBe(provider);
    await chatRunRepository.clear(card, true);
    const fresh = await chatRunRepository.start(card, source(card, 'fresh'), {});
    expect(await chatRunRepository.providerSession(fresh!)).not.toBe(provider);
  });

  it('recovers a tool checkpoint and partial reply after expiry and fences out the old writer', async () => {
    storage.owners.add(card.ownerId);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const book = createEmptyCharacterBook('Book');
    const review: ChatReview = { kind: 'lorebook', payload: { originalBook: book, proposedBook: { ...book, description: 'Proposed' } } };
    const checkpoint = await chatRunRepository.checkpoint(run, {
      status: 'running', review, partial: { content: 'Part of the reply' },
    }, [{
      ...source(), id: 'tool', seq: 2, role: 'assistant', content: 'Tool turn',
      toolEvents: [{ toolName: 'update_book_settings', ok: true, message: 'Renamed' }],
    }]);
    await chatRunRepository.reconcile(checkpoint);
    expect((await chatRunRepository.get(card))?.status).toBe('running');

    now.mockReturnValue(1_000 + CHAT_RUN_LEASE_MS + 1);
    await chatRunRepository.reconcile(checkpoint);
    await chatRunRepository.reconcile(checkpoint);
    expect(await chatRunRepository.get(card)).toMatchObject({ status: 'needs_review', review, interrupted: true });
    const recovered = (await chatHistoryService.loadTail(card)).messages;
    expect(recovered.map((message) => message.content)).toEqual(['Question', 'Tool turn', 'Part of the reply']);
    expect(recovered[1].toolEvents?.[0].toolName).toBe('update_book_settings');
    expect(recovered[2].toolEvents?.[0].toolName).toBe(RUN_INTERRUPTED_TOOL);
    await expect(chatRunRepository.checkpoint(run, { detail: 'obsolete' })).rejects.toBeInstanceOf(ChatRunLeaseLost);
    expect(await chatRunRepository.start(card, source(), { retry: true })).toBeUndefined();

    const claimed = (await chatRunRepository.claimReview(card, (await chatRunRepository.get(card))!))!;
    await chatRunRepository.checkpoint(claimed, { status: 'interrupted', review: undefined, leaseUntil: undefined });
    const retry = (await chatRunRepository.start(card, source(), { retry: true, replaceFrom: 2 }))!;
    expect(retry).toMatchObject({ attempt: 2, sourceMessageId: 'source', sequence: 0 });
    expect(retry.id).not.toBe(run.id);
    expect((await chatHistoryService.loadTail(card)).messages.map((message) => message.id)).toEqual(['source']);
  });

  it('claims only the displayed run and proposal revision', async () => {
    storage.owners.add(card.ownerId);
    const book = createEmptyCharacterBook('Book');
    const review: ChatReview = { kind: 'lorebook', payload: { originalBook: book, proposedBook: { ...book, description: 'First draft' } } };
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const displayed = await chatRunRepository.checkpoint(run, { status: 'needs_review', review, leaseUntil: undefined });
    const claimed = (await chatRunRepository.claimReview(card, displayed))!;
    const refreshed = await chatRunRepository.checkpoint(claimed, { leaseUntil: undefined });
    expect(await chatRunRepository.claimReview(card, displayed)).toBeUndefined();
    const secondClaim = (await chatRunRepository.claimReview(card, refreshed))!;
    await chatRunRepository.checkpoint(secondClaim, { status: 'completed', review: undefined, leaseUntil: undefined });
    const next = (await chatRunRepository.start(card, source(card, 'next'), {}))!;
    const successor = await chatRunRepository.checkpoint(next, { status: 'needs_review', review, leaseUntil: undefined });
    expect(await chatRunRepository.claimReview(card, refreshed)).toBeUndefined();
    expect(await chatRunRepository.get(card)).toEqual(successor);
    expect(await chatRunRepository.claimReview(card, successor)).toMatchObject({ id: successor.id });
  });

  it.each([false, true])('uses a committed receipt when interrupted after the owner transaction (expired entries: %s)', async expiredEntries => {
    storage.owners.add(card.ownerId);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const committed = await chatRunRepository.checkpoint(run, {
      status: 'running',
      receipt: { runId: run.id, ownerRevision: 'new revision', outcome: 'Applied', expiredEntries },
    }, [{ ...source(), id: 'reply', role: 'assistant', seq: 2, content: 'Finished' }]);
    now.mockReturnValue(1_000 + CHAT_RUN_LEASE_MS + 1);
    await chatRunRepository.reconcile(committed);
    const record = await chatRunRepository.get(card);
    expect(record).toMatchObject({ status: 'completed', interrupted: false });
    expect((await chatHistoryService.loadTail(card)).messages.at(-1)?.toolEvents).toEqual([
      { toolName: 'review_outcome', ok: true, message: 'Applied' },
      ...(expiredEntries ? [reviewEntriesExpiredEvent()] : []),
    ]);
  });

  it('rejects automatic and reviewed book updates when the synchronized vault changes before its deferred copy', async () => {
    const { embedded, vault } = linkedOwners();
    const proposedBook = { ...embedded, recursive_scanning: true };
    const review: ChatReview = { kind: 'character', payload: { originalSpec: cardSpec, originalBook: embedded, proposedBook } };
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const running = await chatRunRepository.checkpoint(run, { status: 'running', review, linkedLorebookId: vault.id });
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...vault.book, scan_depth: 2 } });
    const changedVault = deferred.lorebook;
    vi.spyOn(characterSnapshotService, 'prepareSnapshot').mockImplementation(async (character, source) => ({
      characterId: character.id, source, payload: { name: character.name, imageData: '', thumbnailData: '', data: character.data },
      payloadHash: 'hash', imageHash: null,
    }));

    expect(await saveOwnerReview(running, review)).toEqual({ conflicts: true });
    const pending = await chatRunRepository.checkpoint(running, { status: 'needs_review', leaseUntil: undefined });
    const claimed = (await new ChatRunRepository().claimReview(card, pending))!;
    expect(await saveOwnerReview(claimed, review, defaultDecisions(reviewChanges(review)), { spec: cardSpec, book: embedded }))
      .toEqual({ conflicts: true });
    expect((await chatRunRepository.get(card))?.receipt).toBeUndefined();
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(embedded);
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 1, conflicts: [] });

    const refreshed = cloneBookForEmbed(changedVault);
    const entry = { id: 1, keys: ['agent'], content: 'New entry', enabled: true, extensions: {} };
    const entryReview: ChatReview = { kind: 'character', payload: {
      originalSpec: cardSpec, originalBook: embedded, proposedBook: { ...embedded, entries: [entry] },
    } };
    const released = await chatRunRepository.checkpoint(claimed, { review: entryReview, leaseUntil: undefined });
    const approved = (await chatRunRepository.claimReview(card, released))!;
    expect(await saveOwnerReview(approved, entryReview, defaultDecisions(reviewChanges(entryReview)), { spec: cardSpec, book: refreshed }))
      .toMatchObject({ conflicts: false });
    const entries = (await storage.getLorebook(vault.id))?.book.entries;
    expect(entries).toEqual([{ ...entry, entryIdentity: expect.any(String) }]);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toMatchObject({ scan_depth: 2, entries });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 0, conflicts: [] });
  });

  it.each([false, true])('checks the durable books before applying an approved deletion (card diverged: %s)', async (diverged) => {
    const { embedded, vault } = linkedOwners();
    const entry = { id: 1, keys: ['harbor'], content: 'Harbor entry', enabled: true, extensions: {} };
    const vaultBook = { ...embedded, entries: [entry] };
    const cardBook = diverged ? { ...vaultBook, entries: [{ ...entry, content: 'Card edit' }] } : vaultBook;
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: vaultBook });
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: cardBook } });
    let releaseSync!: () => void;
    const pausedSync = new Promise<void>((resolve) => { releaseSync = resolve; })
      .then(() => lorebookAttachmentService.syncSavedEmbedded(sync));
    const review: ChatReview = { kind: 'character', payload: {
      originalSpec: cardSpec, originalBook: cardBook, proposedBook: embedded,
    } };
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const pending = await chatRunRepository.checkpoint(run, {
      status: 'needs_review', leaseUntil: undefined, review, linkedLorebookId: diverged ? undefined : vault.id,
    });
    const claimed = (await chatRunRepository.claimReview(card, pending))!;
    vi.spyOn(characterSnapshotService, 'prepareSnapshot').mockImplementation(async (character, source) => ({
      characterId: character.id, source, payload: { name: character.name, imageData: '', thumbnailData: '', data: character.data },
      payloadHash: 'hash', imageHash: null,
    }));

    try {
      const result = await saveOwnerReview(claimed, review, defaultDecisions(reviewChanges(review)), { book: cardBook, spec: cardSpec });
      if (diverged) {
        expect(result).toEqual({ conflicts: true });
        expect((await chatRunRepository.get(card))?.receipt).toBeUndefined();
        expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(cardBook);
        expect((await storage.getLorebook(vault.id))?.book).toEqual(vaultBook);
      } else {
        const outcome = expect.stringMatching(/applied every change from this run/);
        expect(result).toMatchObject({ conflicts: false, outcome });
        const saved = (await storage.getCharacter(card.ownerId))!;
        expect(saved.data.characterBook).toEqual(embedded);
        expect((await storage.getLorebook(vault.id))?.book).toEqual(embedded);
        const receipt = (await chatRunRepository.get(card))?.receipt;
        expect(receipt).toMatchObject({ runId: run.id, ownerRevision: saved.updatedAt, outcome });
        expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization)
          .toMatchObject({ baseline: { embeddedBookRevision: saved.embeddedBookRevision }, conflict: false });
      }
    } finally {
      releaseSync();
      await pausedSync;
    }
    if (!diverged) {
      expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 0, conflicts: [] });
      expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.entries).toEqual([]);
      expect((await storage.getLorebook(vault.id))?.book.entries).toEqual([]);
    }
  });

  it.each(['switch books', 'reattach the same book', 'return to the same content'])('preserves a card edit if a queued save becomes stale after %s', async (change) => {
    const { embedded, vault } = linkedOwners();
    await storage.characterLorebookAttachments.put({
      characterId: card.ownerId, lorebookIds: [vault.id], attachmentId: 'original-link', updatedAt: 'linked',
    });
    const otherVault = { ...vault, id: 'other-vault' };
    storage.books.set(otherVault.id, otherVault);
    const edited = { ...embedded, description: 'Card-only edit' };
    const { saved, sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: edited } });

    const destination = change === 'switch books' ? otherVault : vault;
    if (change === 'return to the same content') {
      await storage.updateCharacter(card.ownerId, { data: { characterBook: embedded } });
      await storage.updateCharacter(card.ownerId, { data: { characterBook: edited } });
    } else {
      await storage.characterLorebookAttachments.delete(card.ownerId);
      await storage.characterLorebookAttachments.put({
        characterId: card.ownerId, lorebookIds: [destination.id], attachmentId: 'replacement-link', updatedAt: 'linked',
      });
      storage.links.set(card.ownerId, destination.id);
    }
    const otherCard = { ...saved, id: 'Card B', data: { ...saved.data, characterBook: embedded } };
    storage.cards.set(otherCard.id, otherCard);
    storage.links.set(otherCard.id, destination.id);
    const attachment = await storage.getCharacterLorebookAttachments(card.ownerId);

    expect(await lorebookAttachmentService.syncSavedEmbedded(sync))
      .toEqual({ pushedToVault: false });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(edited);
    expect(await storage.getCharacterLorebookAttachments(card.ownerId)).toEqual(attachment);
    expect(await storage.getLorebook(vault.id)).toEqual(vault);
    expect(await storage.getLorebook(otherVault.id)).toEqual(otherVault);
    expect((await storage.getCharacter(otherCard.id))?.data.characterBook).toEqual(embedded);
  });

  it.each([
    { scope: 'whole', hasEntries: true },
    { scope: 'lorebook', hasEntries: true },
    { scope: 'lorebook', hasEntries: false },
  ] as const)('restores a prior synchronized book from history ($scope, entries: $hasEntries)', async ({ scope, hasEntries }) => {
    const { embedded: emptyBook, vault } = linkedOwners();
    const originalEntry = { id: 1, keys: ['harbor'], content: 'Harbor entry', enabled: true, extensions: {} };
    const embedded = hasEntries ? { ...emptyBook, entries: [originalEntry] } : emptyBook;
    storage.books.set(vault.id, { ...vault, book: embedded });
    const original = await storage.updateCharacter(card.ownerId, { data: { characterBook: embedded } });
    const snapshot = {
      id: 'history', characterId: original.id, source: 'manual', createdAt: 'initial',
      payload: { ...characterSnapshotService.buildPayload(original), name: 'Snapshot name' },
      payloadHash: 'original', imageHash: null,
    } as const;
    const vaultEdit = { ...embedded, description: 'Vault edit' };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: vaultEdit });
    const entry = { id: 42, keys: ['draft'], content: 'Card entry', enabled: true, extensions: {} };
    const current = await storage.updateCharacter(card.ownerId, {
      name: 'Current name', data: { characterBook: { ...embedded, entries: [...embedded.entries, entry] } },
    });
    const action = scope === 'whole' ? undefined : await characterSnapshotService.restoreSection(current, snapshot, scope);
    const input = action?.kind === 'character' ? action.input : await characterSnapshotService.restoreWholeCharacter(current, snapshot);

    const restored = await lorebookAttachmentService.replaceCharacter(card.ownerId, input);

    expect(restored.data.characterBook).toEqual(embedded);
    expect(restored.name).toBe(scope === 'whole' ? 'Snapshot name' : 'Current name');
    await characterSnapshotService.createSnapshot(restored, 'rollback');
    expect(storage.createSnapshot).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'rollback', payload: expect.objectContaining({ data: restored.data }) }));
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 0, conflicts: [card.ownerId] });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(restored.data.characterBook);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(vaultEdit);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(true);
  });

  it.each(['whole', 'lorebook'] as const)('fences a retired Delete across a %s history restore', async scope => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: ['snapshot key'], content: 'Snapshot entry', extensions: {}, enabled: true, entryIdentity: 'original' };
    const first = { ...embedded, entries: [original] };
    const copy = async (book: CharacterBook) =>
      lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book }));
    await copy(first);
    const before = (await storage.getCharacter(card.ownerId))!;
    const snapshot = {
      id: 'history', characterId: before.id, source: 'manual', createdAt: 'initial',
      payload: characterSnapshotService.buildPayload(before), payloadHash: 'original', imageHash: null,
    } as const;
    const base = captureEmbeddedDraftBase(before, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(before.id)));
    const deleted = { ...first, entries: [] };
    const staleDelete = () => lorebookAttachmentService.saveCharacterForLinkedSync(before.id, { data: { characterBook: deleted } }, {
      ...base, edits: [{ ...diffEmbeddedBook(first, deleted)!, confirmedEntry: original }],
    });

    await attachUnprovenCopy(before, vault.id);
    await copy({ ...first, entries: [{ ...original, content: 'Aligned entry' }] });
    const aligned = (await storage.getCharacter(before.id))!.data.characterBook!.entries[0];
    expect(aligned.entryIdentity).not.toBe(original.entryIdentity);
    await copy(deleted);
    const replacement = { ...original, content: 'Replacement entry', entryIdentity: 'replacement' };
    await copy({ ...first, entries: [replacement] });
    const divergent = { ...first, description: 'Independent vault edit', entries: [replacement] };
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: divergent });
    const current = (await storage.getCharacter(before.id))!;
    const retired = [{ id: original.id, from: original.entryIdentity, to: null }];
    expect(current.entryIdentityRemaps).toEqual(retired);
    expect(current.data.characterBook?.entries).toEqual([replacement]);
    await expect(staleDelete()).rejects.toMatchObject({ name: 'EntryConfirmationExpired' });

    const action = scope === 'lorebook' ? await characterSnapshotService.restoreSection(current, snapshot, scope) : undefined;
    const input = action?.kind === 'character' ? action.input : await characterSnapshotService.restoreWholeCharacter(current, snapshot);
    const restored = await lorebookAttachmentService.replaceCharacter(before.id, input);

    await expect.soft(staleDelete()).rejects.toMatchObject({ name: 'EntryConfirmationExpired' });
    const restoredRow = restored.data.characterBook!.entries[0];
    expect(restoredRow).toEqual({ ...original, entryIdentity: expect.any(String) });
    expect([original.entryIdentity, aligned.entryIdentity, replacement.entryIdentity]).not.toContain(restoredRow.entryIdentity);
    const durable = await storage.getCharacter(before.id);
    expect(durable?.data.characterBook).toEqual(restored.data.characterBook);
    expect(durable?.entryIdentityRemaps).toEqual(retired);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(divergent);
  });

  it('fences a buffered vault key across a history restore without an identity tombstone', async () => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: ['snapshot key'], content: 'Snapshot entry', extensions: {}, enabled: true, entryIdentity: 'original' };
    const before = (await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...embedded, entries: [original] } })).lorebook;
    await storage.lorebookSnapshots.put({
      id: 'history', lorebookId: vault.id, source: 'manual', createdAt: 'initial',
      payload: buildLorebookSnapshotPayload(before), payloadHash: 'original',
    });
    const staleKey = () => lorebookAttachmentService.stageVaultCopy(vault.id, {}, {
      keys: [{ revision: before, entry: original, field: 'keys', keys: ['stale draft'] }],
    });
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    const replacement = { ...original, content: 'Replacement entry', entryIdentity: 'replacement' };
    const { lorebook: current } = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...embedded, entries: [replacement] } });
    expect(current.entryIdentityRemaps).toBeUndefined();
    await expect(staleKey()).rejects.toThrow('A saved lorebook entry or its keys changed');

    const restored = await lorebookSnapshotService.restore('history');

    await expect.soft(staleKey()).rejects.toThrow('A saved lorebook entry or its keys changed');
    const restoredRow = restored.book.entries[0];
    expect(restoredRow).toEqual({ ...original, entryIdentity: expect.any(String) });
    expect([original.entryIdentity, replacement.entryIdentity]).not.toContain(restoredRow.entryIdentity);
    const durable = await storage.getLorebook(vault.id);
    expect(durable?.book).toEqual(restored.book);
    expect(durable?.entryIdentityRemaps).toBeUndefined();
  });

  it.each([
    ['whole', 'proven source'], ['lorebook', 'proven source'],
    ['whole', 'unproven receiver'], ['lorebook', 'unproven receiver'], ['lorebook', 'unproven source'],
  ] as const)('checks vault legacy continuity through a linked %s history restore (%s)', async (scope, scenario) => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const legacy = { id: 0, keys: ['saved key'], content: 'Snapshot body', extensions: {}, enabled: true };
    const initial = { ...embedded, entries: [legacy] };
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    storage.books.set(vault.id, { ...vault, book: initial });
    const copy = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(copy)).toEqual({ copied: 1, conflicts: [] });
    const earlier = (await storage.getCharacter(card.ownerId))!;
    const snapshot = {
      id: 'history', characterId: earlier.id, source: 'manual', createdAt: earlier.createdAt,
      payload: characterSnapshotService.buildPayload(earlier), payloadHash: 'original', imageHash: null,
    } as const;

    const live = { ...initial, entries: [{ ...legacy, content: 'Current body' }] };
    const liveCopy = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: live });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(liveCopy)).toEqual({ copied: 1, conflicts: [] });
    const current = (await storage.getCharacter(earlier.id))!;
    const link = await storage.getCharacterLorebookAttachments(current.id);
    const { rowIdentityCopy, ...synchronization } = link.synchronization!;
    expect(rowIdentityCopy?.rows).toEqual([[legacy.id, null]]);
    expect(current.data.characterBook?.entries).toEqual(live.entries);
    const before = (await storage.getLorebook(vault.id))!;
    const saveDraft = () => lorebookAttachmentService.stageVaultCopy(vault.id, {}, {
      keys: [{ revision: before, entry: before.book.entries[0], field: 'keys', keys: ['vault draft'] }],
    });
    const receiver = scenario === 'unproven receiver' ? await attachUnprovenCopy(current, vault.id) : undefined;
    if (scenario === 'unproven source') await storage.characterLorebookAttachments.put({ ...link, synchronization });

    const action = scope === 'lorebook' ? await characterSnapshotService.restoreSection(current, snapshot, scope) : undefined;
    const input = action?.kind === 'character' ? action.input : await characterSnapshotService.restoreWholeCharacter(current, snapshot);
    const restored = await lorebookAttachmentService.replaceCharacter(current.id, input);

    const durable = (await storage.getLorebook(vault.id))!;
    const row = durable.book.entries[0];
    expect(row).toEqual(scenario === 'proven source' ? legacy : { ...legacy, entryIdentity: expect.any(String) });
    expect(restored.data.characterBook?.entries).toEqual([row]);
    if (receiver) {
      const remaps = [{ id: legacy.id, from: undefined, to: row.entryIdentity }];
      expect(durable.entryIdentityRemaps).toEqual(remaps);
      expect(restored.entryIdentityRemaps).toEqual(remaps);
      const other = await storage.getCharacter(receiver.id);
      expect(other?.data.characterBook?.entries).toEqual([row]);
      expect(other?.entryIdentityRemaps).toBeUndefined();
    } else {
      expect(durable.entryIdentityRemaps).toBeUndefined();
    }
    if (scenario === 'unproven source') {
      await expect(saveDraft()).rejects.toThrow('A saved lorebook entry or its keys changed');
    } else {
      expect((await saveDraft()).lorebook.book.entries).toEqual([{ ...row, keys: ['vault draft'] }]);
    }
  });

  it.each(['card', 'vault'] as const)('keeps only unique live row continuity during %s history restore', async owner => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    storage.links.delete(card.ownerId);
    const direct = { id: 0, keys: ['snapshot'], content: 'Direct', extensions: {}, enabled: true, entryIdentity: 'direct' };
    const historical = { ...direct, id: 1, content: 'Remapped', entryIdentity: 'historical' };
    const legacy = { ...direct, id: 2, content: 'Legacy', entryIdentity: undefined };
    const missing = { ...legacy, id: 3, content: 'Removed legacy row' };
    const ambiguous = { ...direct, id: 4, content: 'Ambiguous', entryIdentity: 'ambiguous' };
    const snapshotBook = { ...embedded, entries: [direct, historical, legacy, missing, ambiguous] };
    const aligned = { ...historical, entryIdentity: 'aligned' };
    const remaps = [{ id: historical.id, from: historical.entryIdentity, to: aligned.entryIdentity }];
    const liveBook = { ...embedded, entries: [direct, aligned, legacy, ambiguous, { ...ambiguous, entryIdentity: 'collision' }]
      .map(row => ({ ...row, keys: ['live'] })) };
    let restored: CharacterBook | undefined;
    if (owner === 'card') {
      const cardBefore = storage.cards.get(card.ownerId)!;
      const snapshot = {
        id: 'history', characterId: cardBefore.id, source: 'manual', createdAt: 'initial', payloadHash: 'original', imageHash: null,
        payload: characterSnapshotService.buildPayload({ ...cardBefore, data: { ...cardBefore.data, characterBook: snapshotBook } }),
      } as const;
      const current = { ...cardBefore, data: { ...cardBefore.data, characterBook: liveBook }, entryIdentityRemaps: remaps };
      storage.cards.set(current.id, current);
      const input = await characterSnapshotService.restoreWholeCharacter(current, snapshot);
      const saved = await lorebookAttachmentService.replaceCharacter(current.id, input);
      restored = saved.data.characterBook;
      expect(saved.entryIdentityRemaps).toEqual(remaps);
    } else {
      await storage.lorebookSnapshots.put({
        id: 'history', lorebookId: vault.id, source: 'manual', createdAt: 'initial', payloadHash: 'original',
        payload: buildLorebookSnapshotPayload({ ...vault, book: snapshotBook }),
      });
      storage.books.set(vault.id, { ...vault, book: liveBook, entryIdentityRemaps: remaps });
      const saved = await lorebookSnapshotService.restore('history');
      restored = saved.book;
      expect(saved.entryIdentityRemaps).toEqual(remaps);
    }
    expect(restored?.entries).toEqual([
      direct, aligned, legacy, { ...missing, entryIdentity: expect.any(String) }, { ...ambiguous, entryIdentity: expect.any(String) },
    ]);
    expect(restored?.entries.at(-1)?.entryIdentity).not.toBe(ambiguous.entryIdentity);
  });

  it.each(['history restore', 'character Agent review', 'vault Agent review'] as const)(
    'reports the final owner revision after a linked identity change during %s',
    async writer => {
      bindCharacterDatabaseToStorage({ vault: true });
      const { embedded, vault } = linkedOwners();
      const entry = { id: 0, keys: ['harbor'], content: 'Current entry', enabled: true, extensions: {}, entryIdentity: 'legacy-shared-tag' };
      const currentBook = { ...embedded, entries: [entry] };
      const restoredBook = { ...currentBook, entries: [{ ...entry, content: 'Prior entry' }] };
      const earlier = await storage.updateCharacter(card.ownerId, { data: { characterBook: restoredBook } });
      const current = await storage.updateCharacter(card.ownerId, { data: { characterBook: currentBook } });
      storage.books.set(vault.id, { ...vault, book: currentBook });

      if (writer === 'history restore') {
        const snapshot = {
          id: 'prior-snapshot', characterId: earlier.id, source: 'manual', createdAt: earlier.createdAt,
          payload: characterSnapshotService.buildPayload(earlier), payloadHash: 'prior', imageHash: null,
        } as const;
        const action = await characterSnapshotService.restoreSection(current, snapshot, 'lorebook');
        if (action?.kind !== 'character') throw new Error('Expected a lorebook restore');
        const restored = await lorebookAttachmentService.replaceCharacter(card.ownerId, action.input);
        const durable = await storage.getCharacter(card.ownerId);
        expect(durable?.data.characterBook?.entries[0]).toMatchObject({ content: 'Prior entry' });
        expect(durable?.data.characterBook?.entries[0].entryIdentity).not.toBe(entry.entryIdentity);
        expect(restored).toEqual(durable);
        return;
      }

      const thread: ChatRunThread = writer === 'vault Agent review'
        ? { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' }
        : card;
      const review: ChatReview = thread.ownerType === 'lorebook'
        ? { kind: 'lorebook', payload: { originalBook: currentBook, proposedBook: restoredBook } }
        : { kind: 'character', payload: { originalBook: currentBook, proposedBook: restoredBook, originalSpec: current.data.spec, proposedSpec: current.data.spec } };
      const run = (await chatRunRepository.start(thread, source(thread), {}))!;
      expect(await saveOwnerReview(run, review)).toMatchObject({ conflicts: false });
      const durable = thread.ownerType === 'lorebook'
        ? await storage.getLorebook(thread.ownerId)
        : await storage.getCharacter(thread.ownerId);
      const durableBook = durable && ('book' in durable ? durable.book : durable.data.characterBook);
      expect(durableBook?.entries[0]).toMatchObject({ content: 'Prior entry' });
      expect(durableBook?.entries[0].entryIdentity).not.toBe(entry.entryIdentity);
      expect((await chatRunRepository.get(thread))?.receipt?.ownerRevision).toBe(durable?.updatedAt);
    },
  );

  it.each([false, true])('preserves vault row continuity when approving a staged Agent update (replaced: %s)', async replaced => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const entry = { id: 0, keys: ['harbor'], secondary_keys: ['saved'], content: 'Original', enabled: true,
      extensions: {}, entryIdentity: 'legacy-shared-tag' };
    const initial = { ...embedded, entries: [entry] };
    const originalVault = { ...vault, book: initial };
    storage.books.set(vault.id, originalVault);
    await storage.updateCharacter(card.ownerId, { data: { characterBook: initial } });
    const thread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(thread, source(thread), {}))!;
    const review: ChatReview = {
      kind: 'lorebook',
      payload: { originalBook: initial, proposedBook: { ...initial, entries: [{ ...entry, content: 'Agent edit' }] } },
    };

    const { decision } = await lorebookAttachmentService.getEmbeddedBookReplacementTarget(card.ownerId);
    await lorebookAttachmentService.replaceEmbeddedBook({ ...decision, vault: originalVault }, cloneBookForEmbed(originalVault));
    const aligned = (await storage.getLorebook(vault.id))!;
    expect(aligned.book.entries[0].entryIdentity).not.toBe(entry.entryIdentity);
    if (replaced) {
      const deletion = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
      await lorebookAttachmentService.writeDeferredVaultCopy(deletion);
      const addition = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...initial, entries: [
        { ...entry, content: 'Replacement', entryIdentity: 'replacement-tag' },
      ] } });
      await lorebookAttachmentService.writeDeferredVaultCopy(addition);
    }
    const before = (await storage.getLorebook(vault.id))!;
    const saveKey = () => lorebookAttachmentService.stageVaultCopy(vault.id, {}, {
      keys: [{ revision: originalVault, entry, field: 'secondary_keys', keys: ['pending key'] }],
    });
    if (replaced) await expect(saveKey()).rejects.toThrow('A saved lorebook entry or its keys changed');
    const choices = defaultDecisions(reviewAgainstLatest(review, before.book, undefined, before.entryIdentityRemaps));
    expect(choices['entry-updated:0'].approved).toBe(!replaced);
    expect(await saveOwnerReview(run, review, choices, { book: before.book })).toMatchObject({
      conflicts: false,
      outcome: replaced ? expect.stringContaining('Unapplied:') : 'The user applied every change from this run.',
    });

    const after = (await storage.getLorebook(vault.id))!;
    expect.soft(after.book.entries[0]).toMatchObject({
      content: replaced ? 'Replacement' : 'Agent edit', entryIdentity: before.book.entries[0].entryIdentity,
    });
    if (replaced) await expect(saveKey()).rejects.toThrow('A saved lorebook entry or its keys changed');
    else await expect(saveKey()).resolves.toMatchObject({ lorebook: { book: { entries: [
      { content: 'Agent edit', entryIdentity: before.book.entries[0].entryIdentity, secondary_keys: ['pending key'] },
    ] } } });
  });

  it.each([
    ['character', 'delete_entry', 'before display'],
    ['character', 'update_entry', 'before display'],
    ['lorebook', 'delete_entry', 'before display'],
    ['lorebook', 'update_entry', 'before display'],
    ['character', 'update_entry', 'after approval'],
    ['lorebook', 'delete_entry', 'after approval'],
  ] as const)('keeps a replacement safe from a staged %s %s (%s)', async (ownerType, tool, timing) => {
    const { embedded, vault } = linkedOwners();
    storage.links.clear();
    const thread = ownerType === 'character' ? card : { ownerId: vault.id, ownerType, panel: 'agent' } as const;
    const spec = ownerType === 'character' ? cardSpec : undefined;
    const original = {
      id: 0, entryIdentity: 'original-row', keys: ['harbor'], comment: 'Harbor', content: 'Old port',
      enabled: true, extensions: {},
    };
    const initial = { ...embedded, entries: [original] };
    const replacement = { ...original, entryIdentity: 'new-row', keys: ['cave'], comment: 'Cave', content: 'New cave' };
    const save = async (book: CharacterBook) => {
      if (ownerType === 'lorebook') await lorebookAttachmentService.stageVaultCopy(vault.id, { book });
      else await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: book } });
    };
    const read = async () => ownerType === 'lorebook' ? (await storage.getLorebook(vault.id))!.book
      : (await storage.getCharacter(card.ownerId))!.data.characterBook!;
    await save(initial);
    const app = new AgentSessionService();
    const { session, detach } = openSession(app, thread);
    try {
      vi.spyOn(customContextService, 'getEnabledContent').mockResolvedValue(null);
      vi.spyOn(AIService.prototype, 'chat')
        .mockResolvedValueOnce({ content: '', toolCalls: [
          { id: 'call_1', name: tool, arguments: tool === 'delete_entry' ? '{"id":0}' : '{"id":0,"content":"Agent edit"}' },
          { id: 'call_2', name: 'add_entry', arguments: '{"name":"Forest","keys":["forest"],"content":"An unrelated addition"}' },
        ] })
        .mockResolvedValueOnce({ content: 'Updated the entries.' });
      await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
      expect(await session.submit({ ...inputs, requireReview: true }, 'Update the entries')).toBe(true);
      const run = (await chatRunRepository.get(thread))!;
      expect(run.status).toBe('needs_review');
      const changeId = tool === 'delete_entry' ? 'entry-deleted:0' : 'entry-updated:0';
      expect(reviewChanges(run.review!)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: changeId, title: 'Harbor' }),
        expect.objectContaining({ kind: 'entry-added' }),
      ]));
      const replace = async () => {
        await save({ ...initial, entries: [] });
        await save({ ...initial, entries: [replacement] });
      };
      if (timing === 'before display') await replace();
      const displayed = await read();
      const displayedChanges = reviewAgainstLatest(run.review!, displayed, spec);
      const decisions = defaultDecisions(displayedChanges);
      expect.soft(decisions[changeId]?.approved).toBe(timing === 'after approval');
      if (timing === 'after approval') await replace();
      expect.soft(await session.resolveReview(run, decisions, { book: displayed, spec })).toBe(true);

      expect((await read()).entries).toEqual([replacement, expect.objectContaining({ content: 'An unrelated addition' })]);
      expect((await chatRunRepository.get(thread))?.receipt?.outcome).toContain('Unapplied: “Harbor” (#0).');
      const lastReply = session.getSnapshot().chatHistory.at(-1)!;
      expect(session.getSnapshot().toolEventsByMessageId[lastReply.id]).toContainEqual(reviewEntriesExpiredEvent());
    } finally {
      detach();
    }
  });

  it.each(['linked', 'unlinked'])('preserves a draft accepted while %s when the attachment changes before the card save', async (base) => {
    const { embedded, vault } = linkedOwners();
    const originalLink = { lorebookId: vault.id, attachmentId: 'original-link', updatedAt: 'linked' };
    if (base === 'unlinked') storage.links.delete(card.ownerId);
    const attachment = base === 'linked' ? originalLink : null;
    const destination = { ...vault, id: 'replacement-vault' };
    storage.books.set(destination.id, destination);
    const peer = { ...(await storage.getCharacter(card.ownerId))!, id: 'Card B' };
    storage.cards.set(peer.id, peer);
    storage.links.set(peer.id, destination.id);
    await storage.characterLorebookAttachments.put({
      characterId: card.ownerId, lorebookIds: [destination.id], attachmentId: 'replacement-link', updatedAt: 'linked',
    });
    const draft = { ...embedded, description: 'Pending draft' };
    const { saved, sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: draft } }, { attachment });

    expect(saved.data.characterBook).toEqual(draft);
    expect(sync).toBeUndefined();
    expect((await storage.getLorebook(vault.id))?.book).toEqual(embedded);
    expect((await storage.getLorebook(destination.id))?.book).toEqual(embedded);
    expect((await storage.getCharacter(peer.id))?.data.characterBook).toEqual(embedded);
  });

  it('restores the saved settings of an empty lorebook section to the durable card', async () => {
    const { embedded } = linkedOwners();
    storage.links.delete(card.ownerId);
    const book = { ...embedded, scan_depth: 2 };
    const original = await storage.updateCharacter(card.ownerId, { data: { characterBook: book } });
    const input = await characterSnapshotService.prepareSnapshot(original, 'manual');
    const snapshot = { ...input, id: 'original', createdAt: 'created' };
    const current = await storage.updateCharacter(card.ownerId, { data: { characterBook: { ...book, scan_depth: 7 } } });

    const action = await characterSnapshotService.restoreSection(current, snapshot, 'lorebook');
    if (action?.kind !== 'character') throw new Error('Expected a lorebook restore');
    await lorebookAttachmentService.replaceCharacter(card.ownerId, action.input);

    expect((await storage.getCharacter(card.ownerId))?.data).toEqual(original.data);
  });

  it.each(['switch books', 'reattach the same book', 'attach for the first time', 'legacy review'])('requires a card-only decision after %s during a run', async (change) => {
    const { embedded, vault } = linkedOwners();
    const startUnlinked = change === 'attach for the first time';
    if (startUnlinked) storage.links.delete(card.ownerId);
    else await storage.characterLorebookAttachments.put({
      characterId: card.ownerId, lorebookIds: [vault.id], attachmentId: 'original-link', updatedAt: 'linked',
    });
    const proposed = { ...embedded, scan_depth: 4 };
    const review: ChatReview = { kind: 'character', payload: { originalSpec: cardSpec, originalBook: embedded, proposedBook: proposed } };
    const run = (await chatRunRepository.start(card, source(), {}))!;
    expect(run.ownerBase?.attachment).toEqual(startUnlinked ? null : { lorebookId: vault.id, attachmentId: 'original-link', updatedAt: 'linked' });
    const base = change === 'legacy review' ? { createdAt: 'created', updatedAt: 'initial' } : run.ownerBase;
    const running = await chatRunRepository.checkpoint(run, { status: 'running', review, ownerBase: base });
    const destination = change === 'switch books' ? { ...vault, id: 'replacement-vault' } : vault;
    storage.books.set(destination.id, destination);
    const peer = { ...(await storage.getCharacter(card.ownerId))!, id: 'Card B' };
    storage.cards.set(peer.id, peer);
    storage.links.set(peer.id, destination.id);
    if (change !== 'legacy review') await storage.characterLorebookAttachments.put({
      characterId: card.ownerId, lorebookIds: [destination.id], attachmentId: 'replacement-link', updatedAt: 'linked',
    });

    expect(await saveOwnerReview(running, review)).toMatchObject({ conflicts: true });
    const pending = await chatRunRepository.checkpoint(running, { status: 'needs_review', leaseUntil: undefined });
    const claimed = (await chatRunRepository.claimReview(card, pending))!;
    const decisions = defaultDecisions(reviewChanges(review));
    const displayed = { book: embedded, spec: cardSpec };
    expect(await saveOwnerReview(claimed, review, decisions, displayed)).toMatchObject({ conflicts: true });
    expect((await chatRunRepository.get(card))?.receipt).toBeUndefined();
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(embedded);

    expect(await saveOwnerReview(claimed, review, decisions, displayed, 'card-only')).toMatchObject({ conflicts: false });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(proposed);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(embedded);
    expect((await storage.getLorebook(destination.id))?.book).toEqual(embedded);
    expect((await storage.getCharacter(peer.id))?.data.characterBook).toEqual(embedded);
    expect((await chatRunRepository.get(card))?.receipt).toMatchObject({ runId: run.id });
  });

  it.each([false, true])('syncs contiguous card saves from their verified base (independent vault edit: %s)', async (vaultChanged) => {
    const { embedded, vault } = linkedOwners();
    const firstEdit = { ...embedded, description: 'First card edit' };
    const latestEdit = { ...firstEdit, scan_depth: 4 };
    const first = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: firstEdit } });
    const second = await new LorebookAttachmentService().saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: latestEdit } });
    const vaultEdit = { ...embedded, description: 'Independent vault edit' };
    if (vaultChanged) await lorebookAttachmentService.stageVaultCopy(vault.id, { book: vaultEdit });

    expect((await lorebookAttachmentService.syncSavedEmbedded(first.sync)).pushedToVault).toBe(false);
    expect((await lorebookAttachmentService.syncSavedEmbedded(second.sync)).pushedToVault).toBe(!vaultChanged);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(latestEdit);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(vaultChanged ? vaultEdit : latestEdit);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(vaultChanged);
  });

  it.each(['converged', 'diverged', 'revised after convergence'] as const)('syncs queued card saves against a vault that %s', async (ordering) => {
    const { embedded, vault } = linkedOwners();
    const firstEdit = { ...embedded, description: 'First card edit' };
    const latestEdit = { ...firstEdit, scan_depth: 4 };
    const first = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: firstEdit } });
    const vaultEdit = ordering === 'diverged' ? { ...embedded, description: 'Independent vault edit' } : firstEdit;
    const standalone = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: vaultEdit });
    const second = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: latestEdit } });
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.pendingEmbeddedSync?.vaultBase?.updatedAt)
      .toBe(ordering === 'diverged' ? vault.updatedAt : standalone.lorebook.updatedAt);
    if (ordering === 'revised after convergence') {
      const current = (await storage.getLorebook(vault.id))!;
      storage.books.set(vault.id, { ...current, updatedAt: '2026-12-01T00:00:00.000Z' });
    }

    const shouldPush = ordering === 'converged';
    expect((await lorebookAttachmentService.syncSavedEmbedded(first.sync)).pushedToVault).toBe(false);
    expect((await lorebookAttachmentService.syncSavedEmbedded(second.sync)).pushedToVault).toBe(shouldPush);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(latestEdit);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(shouldPush ? latestEdit : vaultEdit);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(!shouldPush);
  });

  it.each(['card', 'vault'] as const)('preserves both edits after convergence with the %s callback first', async (firstCallback) => {
    const { embedded, vault } = linkedOwners();
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    const firstEdit = { ...embedded, description: 'Shared edit', scan_depth: 2 };
    const first = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: firstEdit } });
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: firstEdit });
    const second = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: embedded } });
    const checkpoint = await storage.getCharacterLorebookAttachments(card.ownerId);
    const vaultEdit = { ...firstEdit, description: 'Independent vault edit', scan_depth: 4 };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: vaultEdit });

    const syncCard = async () => {
      await lorebookAttachmentService.syncSavedEmbedded(first.sync);
      await lorebookAttachmentService.syncSavedEmbedded(second.sync);
    };
    const copyVault = () => lorebookAttachmentService.writeDeferredVaultCopy(deferred);
    const callbacks = firstCallback === 'card' ? [syncCard, copyVault] : [copyVault, syncCard];
    for (const callback of callbacks) await callback();

    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(embedded);
    expect((await storage.getCharacter(card.ownerId))?.embeddedBookRevision).toBe(second.saved.embeddedBookRevision);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(vaultEdit);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(true);
    expect(checkpoint?.synchronization?.baseline).toEqual({
      createdAt: first.saved.createdAt,
      embeddedBookRevision: first.saved.embeddedBookRevision,
      contentFingerprint: checkpoint?.pendingEmbeddedSync?.vaultBase?.contentFingerprint,
    });
    expect(deferred.destinations.has(card.ownerId)).toBe(false);
  });

  it.each(['card', 'vault'] as const)('preserves a later card save when the vault advances after convergence, with the %s callback first', async (firstCallback) => {
    const { embedded, cardEdit, sharedCopy, deferred } = await stageVaultEditAfterConvergence();
    const staged = await storage.getCharacterLorebookAttachments(card.ownerId);
    const latest = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: embedded } });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(sharedCopy)).toEqual({ copied: 0, conflicts: [] });

    const syncCard = async () => {
      await lorebookAttachmentService.syncSavedEmbedded(cardEdit.sync);
      await lorebookAttachmentService.syncSavedEmbedded(latest.sync);
    };
    const copyVault = () => lorebookAttachmentService.writeDeferredVaultCopy(deferred);
    const callbacks = firstCallback === 'card' ? [syncCard, copyVault] : [copyVault, syncCard];
    for (const callback of callbacks) await callback();

    expect(await storage.getCharacter(card.ownerId)).toMatchObject({
      embeddedBookRevision: latest.saved.embeddedBookRevision, data: { characterBook: embedded },
    });
    expect((await storage.getLorebook(deferred.lorebook.id))?.book).toEqual(deferred.lorebook.book);
    expect(staged?.synchronization).toMatchObject({
      baseline: { embeddedBookRevision: cardEdit.saved.embeddedBookRevision, contentFingerprint: expect.stringMatching(/^v1:/) },
      conflict: false,
    });
    expect(deferred.destinations.get(card.ownerId)).toMatchObject(staged!.synchronization!.baseline!);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization)
      .toMatchObject({ baseline: staged?.synchronization?.baseline, conflict: true });
  });

  it.each(['unchanged', 'source changed', 'destination changed', 'attachment replaced'] as const)(
    'recovers a durable vault copy only when its saved revisions still match (%s)',
    async state => {
      const { embedded, vault } = linkedOwners();
      const originalLink = (await storage.getCharacterLorebookAttachments(card.ownerId))!;
      await storage.characterLorebookAttachments.put({ ...originalLink, attachmentId: 'original' });
      const staged = await lorebookAttachmentService.stageVaultCopy(vault.id, {
        book: { ...embedded, description: 'Saved vault edit' },
      });
      const recorded = await storage.getCharacterLorebookAttachments(card.ownerId);
      expect(recorded?.pendingVaultSync?.attachment.attachmentId).toBe('original');
      if (state === 'source changed') {
        await storage.updateLorebook(vault.id, { book: { ...embedded, description: 'Newer independent vault edit' } });
      }
      if (state === 'destination changed') {
        await storage.updateCharacter(card.ownerId, { data: { characterBook: { ...embedded, description: 'Independent card edit' } } });
      }
      if (state === 'attachment replaced') {
        await storage.characterLorebookAttachments.put({ ...originalLink, attachmentId: 'replacement' });
      }
      const result = await lorebookAttachmentService.resumeDeferredVaultCopy(vault.id);
      expect(result).toEqual({
        copied: state === 'unchanged' ? 1 : 0,
        conflicts: state === 'source changed' || state === 'destination changed' ? [card.ownerId] : [],
      });
      expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.pendingVaultSync).toBeUndefined();
      expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.description)
        .toBe(state === 'unchanged' ? staged.lorebook.book.description
          : state === 'destination changed' ? 'Independent card edit' : embedded.description);
    },
  );

  it('propagates a standalone edit to a converged card with no further card save', async () => {
    const { cardEdit, sharedCopy, deferred } = await stageVaultEditAfterConvergence();

    expect(await lorebookAttachmentService.writeDeferredVaultCopy(sharedCopy)).toEqual({ copied: 0, conflicts: [] });
    const result = await lorebookAttachmentService.writeDeferredVaultCopy(deferred);
    await lorebookAttachmentService.syncSavedEmbedded(cardEdit.sync);

    const copied = await storage.getCharacter(card.ownerId);
    expect(copied?.data.characterBook).toEqual(deferred.lorebook.book);
    expect(result).toEqual({ copied: 1, conflicts: [] });
    expect(copied?.embeddedBookRevision).toBe(cardEdit.saved.embeddedBookRevision! + 1);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization)
      .toMatchObject({ baseline: { embeddedBookRevision: copied?.embeddedBookRevision }, conflict: false });
  });

  it('reconciles a genuine revert to the baseline verified during standalone staging', async () => {
    const { sharedBook, deferred } = await stageVaultEditAfterConvergence();
    await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      data: { characterBook: { ...sharedBook, description: 'Temporary edit' } },
    });
    const reverted = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: sharedBook } });

    expect(await lorebookAttachmentService.syncSavedEmbedded(reverted.sync)).toMatchObject({
      pushedToVault: false, reconciledCard: { data: { characterBook: deferred.lorebook.book } },
    });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 0, conflicts: [] });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(deferred.lorebook.book);
    expect((await storage.getLorebook(deferred.lorebook.id))?.book).toEqual(deferred.lorebook.book);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(false);
  });

  it.each(['history restore', 'standalone Agent review'] as const)('copies a %s after independent convergence with a stale baseline', async (writer) => {
    const { embedded, vault } = linkedOwners();
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    const shared = { ...embedded, scan_depth: 2 };
    const first = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: shared } });
    // Both writers must accept convergence even when an earlier vault write left the baseline stale.
    const convergedVault = { ...vault, book: shared, updatedAt: 'converged' };
    storage.books.set(vault.id, convergedVault);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId)).synchronization?.baseline?.embeddedBookRevision)
      .toBeUndefined();
    const next = { ...shared, description: 'Next vault revision' };
    const cardRun = (await chatRunRepository.start(card, source(), {}))!;
    if (writer === 'history restore') {
      await storage.lorebookSnapshots.put({
        id: 'snapshot', lorebookId: vault.id, source: 'manual', createdAt: 'created', payloadHash: 'hash',
        payload: buildLorebookSnapshotPayload({ ...convergedVault, book: next, description: next.description }),
      });
      await lorebookSnapshotService.restore('snapshot');
    } else {
      const thread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
      const review: ChatReview = { kind: 'lorebook', payload: { originalBook: shared, proposedBook: next } };
      const run = (await chatRunRepository.start(thread, source(thread, 'vault source'), {}))!;
      expect(await saveOwnerReview(run, review)).toMatchObject({ conflicts: false });
    }

    const copied = await storage.getCharacter(card.ownerId);
    const afterCopy = await storage.getCharacterLorebookAttachments(card.ownerId);
    const later = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: embedded } });
    await lorebookAttachmentService.syncSavedEmbedded(first.sync);
    expect(await lorebookAttachmentService.syncSavedEmbedded(later.sync)).toEqual({ pushedToVault: true });
    expect(copied).toMatchObject({ data: { characterBook: next }, embeddedBookRevision: 2 });
    expect(afterCopy.synchronization).toMatchObject({ baseline: { embeddedBookRevision: 2 }, conflict: false });
    expect(await storage.getCharacter(card.ownerId)).toMatchObject({ data: { characterBook: embedded }, embeddedBookRevision: 3 });
    expect((await storage.getLorebook(vault.id))?.book).toEqual(embedded);
    if (writer === 'history restore') await expect(chatRunRepository.guard(cardRun)).rejects.toBeInstanceOf(ChatRunLeaseLost);
  });

  it.each(['card', 'vault'] as const)('rebases a queued depth edit when the %s callback delivers a description first', async (callback) => {
    const { embedded, vault } = linkedOwners();
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    const shared = { ...embedded, scan_depth: 2 };
    const first = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: shared } });
    const draftBase = {
      attachment: lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(card.ownerId)),
      revision: { createdAt: first.saved.createdAt, embeddedBookRevision: first.saved.embeddedBookRevision },
      book: shared,
    };
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: shared });
    const described = { ...shared, description: 'Independent vault description' };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: described });
    if (callback === 'card') await lorebookAttachmentService.syncSavedEmbedded(first.sync);
    else await lorebookAttachmentService.writeDeferredVaultCopy(deferred);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(described);

    const queued = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: embedded } }, draftBase);
    expect(await lorebookAttachmentService.syncSavedEmbedded(queued.sync)).toEqual({ pushedToVault: true });
    if (callback === 'card') await lorebookAttachmentService.writeDeferredVaultCopy(deferred);
    else await lorebookAttachmentService.syncSavedEmbedded(first.sync);
    const merged = { ...embedded, description: described.description };
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(merged);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(merged);
  });

  it('blocks an overlapping embedded draft before writing or queuing propagation', async () => {
    const { embedded, vault } = linkedOwners();
    const initial = (await storage.getCharacter(card.ownerId))!;
    const base = {
      attachment: lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(card.ownerId)),
      revision: { createdAt: initial.createdAt, embeddedBookRevision: initial.embeddedBookRevision },
      book: embedded,
    };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...embedded, scan_depth: 4 } });
    await lorebookAttachmentService.writeDeferredVaultCopy(deferred);
    const current = await storage.getCharacter(card.ownerId);
    const link = await storage.getCharacterLorebookAttachments(card.ownerId);
    const draft = { ...embedded, scan_depth: 2 };

    await expect(lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: draft } }, base))
      .rejects.toMatchObject({ name: 'EmbeddedDraftConflict', fields: ['scan_depth'] });
    expect(await storage.getCharacter(card.ownerId)).toEqual(current);
    expect(await storage.getCharacterLorebookAttachments(card.ownerId)).toEqual(link);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(deferred.lorebook.book);
  });

  it.each([
    'replacement', 'legacy replacement', 'identical replacement', 'same entry', 'same entry explicit copy',
    'same entry card callback reconciliation', 'same entry open in vault reconciliation',
  ] as const)('checks entry continuity after copying only the final vault edit (%s)', async (change) => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const entry = { id: 0, keys: ['saved key'], content: 'Original entry', extensions: {}, enabled: true };
    const initial = { ...embedded, entries: [entry] };
    if (change === 'legacy replacement') {
      const owner = storage.cards.get(card.ownerId)!;
      storage.cards.set(card.ownerId, { ...owner, embeddedBookRevision: 1, data: { ...owner.data, characterBook: initial } });
      storage.books.set(vault.id, { ...vault, book: initial });
    } else {
      await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial }));
    }
    const before = (await storage.getCharacter(card.ownerId))!;
    const base = captureEmbeddedDraftBase(before, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(card.ownerId)));
    const original = base.book!.entries[0];
    const local = { ...base.book!, entries: [{ ...original, keys: ['draft key'] }] };
    const sameEntry = change.startsWith('same entry');
    if (!sameEntry) await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    const remote = sameEntry ? { ...original, content: 'Disjoint vault edit' }
      : { ...entry, content: change === 'identical replacement' ? entry.content : 'Replacement entry' };
    const final = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...embedded, entries: [remote] } });
    if (change === 'same entry explicit copy') {
      const { decision } = await lorebookAttachmentService.getEmbeddedBookReplacementTarget(card.ownerId);
      await lorebookAttachmentService.replaceEmbeddedBook({ ...decision, vault: final.lorebook }, cloneBookForEmbed(final.lorebook));
    } else if (change.endsWith('reconciliation')) {
      await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
        data: { characterBook: { ...base.book!, scan_depth: 7 } },
      });
      if (change === 'same entry open in vault reconciliation') {
        expect(await lorebookAttachmentService.writeDeferredVaultCopy(final)).toEqual({ copied: 0, conflicts: [card.ownerId] });
      }
      const reverted = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
        data: { characterBook: base.book },
      });
      if (change === 'same entry open in vault reconciliation') {
        await lorebookSnapshotService.pushEmbedded(vault.id, reverted.saved);
      } else {
        expect(await lorebookAttachmentService.syncSavedEmbedded(reverted.sync))
          .toMatchObject({ pushedToVault: false, reconciledCard: expect.any(Object) });
      }
    } else {
      expect(await lorebookAttachmentService.writeDeferredVaultCopy(final)).toEqual({ copied: 1, conflicts: [] });
    }
    const current = (await storage.getCharacter(card.ownerId))!;
    expect(current.embeddedBookRevision).toBe(before.embeddedBookRevision! + (change.endsWith('reconciliation') ? 3 : 1));
    const save = () => lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      data: { characterBook: local },
    }, { ...base, edits: [diffEmbeddedBook(base.book, local)!] });

    if (sameEntry) {
      expect(current.data.characterBook?.entries[0].entryIdentity).toBe(original.entryIdentity);
      const { sync } = await save();
      expect(await lorebookAttachmentService.syncSavedEmbedded(sync)).toEqual({ pushedToVault: true });
      expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.entries[0])
        .toMatchObject({ content: 'Disjoint vault edit', keys: ['draft key'] });
      expect((await storage.getLorebook(vault.id))?.book.entries[0])
        .toMatchObject({ content: 'Disjoint vault edit', keys: ['draft key'] });
      return;
    }
    const conflict = await save().catch(error => error);
    expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
    expect(conflict).toMatchObject({
      name: 'EmbeddedDraftConflict', fields: ['entries.0'],
      savedChoice: { entries: [expect.objectContaining(remote)] }, draftChoice: { book: local },
    });
    expect(await storage.getCharacter(card.ownerId)).toEqual(current);
    expect(await storage.getLorebook(vault.id)).toEqual(final.lorebook);
    const choice = change === 'replacement' ? 'draft' : 'saved';
    const characterBook = choice === 'draft' ? conflict.draftChoice.book : conflict.savedChoice;
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      data: { characterBook },
    }, conflict.resolutionBase(choice));
    expect(await lorebookAttachmentService.syncSavedEmbedded(sync)).toEqual({ pushedToVault: choice === 'draft' });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(characterBook);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(characterBook);
  });

  it('assigns durable row identities when creating or importing lorebooks', async () => {
    const database = bindCharacterDatabaseToStorage({ vault: true });
    const entry = { id: 0, keys: ['same saved key'], content: 'Entry', extensions: {}, enabled: true };
    const book = { ...createEmptyCharacterBook('Book'), entries: [entry] };
    const data = { spec: cardSpec, characterBook: book, extensions: {} };
    const createdCard = await database.createCharacter({ name: cardSpec.name, data });
    const importedCard = await database.importCharacter({ name: cardSpec.name, data });
    const vault = await database.createLorebook({ name: 'Book', book });
    const identities = [createdCard, importedCard].map(card => storage.cards.get(card.id)?.data.characterBook?.entries[0].entryIdentity);
    identities.push(storage.books.get(vault.id)?.book.entries[0].entryIdentity);
    expect(identities).toEqual([expect.any(String), expect.any(String), expect.any(String)]);
    expect(new Set(identities).size).toBe(identities.length);
  });

  it('gives vault and character duplicates independent durable row identities', async () => {
    const database = bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const row = { id: 0, keys: ['same saved key'], content: 'Entry', extensions: {}, enabled: true, entryIdentity: 'source' };
    const book = { ...embedded, entries: [row] };
    storage.books.set(vault.id, { ...vault, book });
    const originalCard = storage.cards.get(card.ownerId)!;
    storage.cards.set(card.ownerId, { ...originalCard, data: { ...originalCard.data, characterBook: book } });

    const duplicate = await database.duplicateLorebook(vault.id, 'Independent book');
    const duplicateCard = await database.duplicateCharacter(card.ownerId, 'Independent card');
    expect(duplicate.book.entries).toMatchObject([{ ...row, entryIdentity: expect.any(String) }]);
    const cardRows = duplicateCard.data.characterBook?.entries;
    expect(cardRows).toMatchObject([{ ...row, entryIdentity: expect.any(String) }]);
    expect(new Set([row.entryIdentity, duplicate.book.entries[0].entryIdentity, cardRows?.[0].entryIdentity]).size).toBe(3);
    expect((await storage.getLorebook(duplicate.id))?.book.entries).toEqual(duplicate.book.entries);
    expect((await storage.getLorebook(vault.id))?.book.entries).toEqual([row]);
    expect((await storage.getCharacter(duplicateCard.id))?.data.characterBook?.entries).toEqual(cardRows);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.entries).toEqual([row]);
  });

  it.each([
    ['different at attach', 'saved', 'tagged'], ['different at attach', 'draft', 'tagged'],
    ['explicit copy after attach', 'saved', 'tagged'], ['explicit copy after attach', 'draft', 'tagged'],
    ['deferred copy after attach', 'saved', 'tagged'], ['deferred copy after attach', 'draft', 'tagged'],
    ['card callback reconciliation', 'saved', 'tagged'], ['card callback reconciliation', 'draft', 'tagged'],
    ['open in vault reconciliation', 'saved', 'tagged'], ['open in vault reconciliation', 'draft', 'tagged'],
    ['card callback reconciliation', 'saved', 'untagged'], ['card callback reconciliation', 'draft', 'untagged'],
    ['open in vault reconciliation', 'saved', 'untagged'], ['open in vault reconciliation', 'draft', 'untagged'],
    ['deferred copy after attach', 'saved', 'untagged'], ['deferred copy after attach', 'draft', 'untagged'],
  ] as const)('reviews a legacy vault duplicate (%s) and keeps the %s keys on both linked owners (%s)', async (path, choice, identity) => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: ['same saved key'], content: 'Original entry', extensions: {}, enabled: true,
      entryIdentity: identity === 'untagged' ? undefined : 'inherited' };
    const initial = { ...embedded, entries: [original] };
    if (identity === 'untagged') {
      const owner = (await storage.getCharacter(card.ownerId))!;
      storage.cards.set(owner.id, { ...owner, data: { ...owner.data, characterBook: initial } });
      storage.books.set(vault.id, { ...vault, book: initial });
    } else {
      await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial }));
    }
    const duplicate = { ...vault, id: 'duplicate', name: path === 'different at attach' ? 'Duplicate' : vault.name, createdAt: 'duplicated' };
    const replacement = { ...original, content: 'Duplicate entry' };
    const replacementBook = { ...initial, name: duplicate.name, entries: [replacement] };
    storage.books.set(duplicate.id, { ...duplicate, book: path === 'different at attach' ? replacementBook : initial });
    storage.links.set(card.ownerId, duplicate.id);
    await storage.characterLorebookAttachments.put({
      characterId: card.ownerId, lorebookIds: [duplicate.id], attachmentId: 'duplicate-link', updatedAt: 'relinked',
    });
    const before = (await storage.getCharacter(card.ownerId))!;
    const base = captureEmbeddedDraftBase(before, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(card.ownerId)));
    const local = { ...initial, entries: [{ ...original, keys: ['draft key'] }] };
    const deferred = path === 'different at attach' ? undefined
      : await lorebookAttachmentService.stageVaultCopy(duplicate.id, { book: replacementBook });
    if (deferred) {
      const { synchronization } = await storage.getCharacterLorebookAttachments(card.ownerId);
      expect(synchronization?.baseline?.contentFingerprint).toMatch(/^v1:/);
      expect(synchronization?.rowIdentityCopy).toBeUndefined();
    }
    if (path === 'deferred copy after attach') {
      expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred!)).toEqual({ copied: 1, conflicts: [] });
    } else if (path === 'card callback reconciliation' || path === 'open in vault reconciliation') {
      const temporary = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
        data: { characterBook: { ...initial, scan_depth: 4 } },
      });
      if (path === 'open in vault reconciliation') {
        expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred!)).toEqual({ copied: 0, conflicts: [card.ownerId] });
        expect((await storage.getCharacterLorebookAttachments(card.ownerId)).synchronization?.conflict).toBe(true);
      }
      const reverted = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: initial } });
      const transaction = vi.spyOn(storage, 'transaction');
      if (path === 'card callback reconciliation') {
        expect(temporary.sync).toBeDefined();
        const result = await lorebookAttachmentService.syncSavedEmbedded(reverted.sync);
        expect(result).toMatchObject({ pushedToVault: false, reconciledCard: await storage.getCharacter(card.ownerId) });
        expect(result.reconciledCard?.data.characterBook?.entries[0].entryIdentity).not.toBe(original.entryIdentity);
      } else {
        const opened = await lorebookSnapshotService.pushEmbedded(duplicate.id, reverted.saved);
        expect(opened.book).toEqual((await storage.getLorebook(duplicate.id))?.book);
        expect(opened.book.entries[0].content).toBe(replacement.content);
      }
      expect(transaction.mock.calls[0][1]).toContain(storage.lorebookListIndex);
      expect(await storage.lorebookListIndex.get(duplicate.id)).toMatchObject({
        updatedAt: (await storage.getLorebook(duplicate.id))?.updatedAt,
      });
    } else {
      const { decision } = await lorebookAttachmentService.getEmbeddedBookReplacementTarget(card.ownerId);
      const source = (await storage.getLorebook(duplicate.id))!;
      await lorebookAttachmentService.replaceEmbeddedBook({ ...decision, vault: source }, cloneBookForEmbed(source));
    }

    const conflict = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      data: { characterBook: local },
    }, { ...base, edits: [diffEmbeddedBook(base.book, local)!] }).catch(error => error);
    expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
    expect(conflict.fields).toEqual(['entries.0']);
    const copied = (await storage.getLorebook(duplicate.id))!.book.entries[0];
    expect(copied.entryIdentity).not.toBe(original.entryIdentity);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId)).synchronization?.rowIdentityCopy)
      .toMatchObject({ attachmentId: 'duplicate-link', rows: [[0, copied.entryIdentity]] });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.entries).toEqual([copied]);
    expect(copied.keys).toEqual(original.keys);
    const characterBook = choice === 'saved' ? conflict.savedChoice : conflict.draftChoice.book;
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook } }, conflict.resolutionBase(choice));
    await lorebookAttachmentService.syncSavedEmbedded(sync);

    const resolved = (await storage.getLorebook(duplicate.id))!.book.entries[0];
    expect(resolved).toEqual(choice === 'saved' ? copied : { ...original, keys: ['draft key'], entryIdentity: expect.any(String) });
    if (choice === 'draft') expect(resolved.entryIdentity).not.toBe(original.entryIdentity);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.entries).toEqual([resolved]);
    expect((await storage.getLorebook(vault.id))?.book.entries).toEqual([original]);
  });

  it('merges disjoint in-place edits to an untagged legacy entry', async () => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: ['saved'], content: 'Original', extensions: {}, enabled: true };
    const initial = { ...embedded, entries: [original] };
    const owner = (await storage.getCharacter(card.ownerId))!;
    storage.cards.set(owner.id, { ...owner, data: { ...owner.data, characterBook: initial } });
    storage.books.set(vault.id, { ...vault, book: initial });
    const base = captureEmbeddedDraftBase((await storage.getCharacter(owner.id))!,
      lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(owner.id)));
    const local = { ...initial, entries: [{ ...original, keys: ['draft'] }] };
    const remote = { ...original, content: 'Disjoint edit' };
    await storage.updateCharacter(owner.id, { data: { characterBook: { ...initial, entries: [remote] } } });
    const { saved } = await lorebookAttachmentService.saveCharacterForLinkedSync(owner.id,
      { data: { characterBook: local } }, { ...base, edits: [diffEmbeddedBook(initial, local)!] });
    expect(saved.data.characterBook?.entries).toEqual([{ ...remote, keys: ['draft'] }]);
    expect(saved.data.characterBook?.entries[0].entryIdentity).toBeUndefined();
  });

  it('merges disjoint edits to an untagged row previously copied through the active attachment', async () => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: ['saved'], content: 'Original', extensions: {}, enabled: true };
    const initial = { ...embedded, entries: [original] };
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    storage.books.set(vault.id, { ...vault, book: initial });
    const first = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(first)).toEqual({ copied: 1, conflicts: [] });
    const saved = (await storage.getCharacter(card.ownerId))!;
    const link = await storage.getCharacterLorebookAttachments(saved.id);
    expect(link.synchronization?.rowIdentityCopy?.rows).toEqual([[0, null]]);
    const base = captureEmbeddedDraftBase(saved, lorebookAttachmentIdentity(link));
    const remote = { ...original, content: 'Vault edit' };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, {
      book: { ...initial, entries: [remote] },
    }));
    const local = { ...initial, entries: [{ ...original, keys: ['draft'] }] };
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(saved.id,
      { data: { characterBook: local } }, { ...base, edits: [diffEmbeddedBook(initial, local)!] });
    expect(await lorebookAttachmentService.syncSavedEmbedded(sync)).toEqual({ pushedToVault: true });
    const expected = [{ ...remote, keys: ['draft'] }];
    expect((await storage.getLorebook(vault.id))?.book.entries).toEqual(expected);
    expect((await storage.getCharacter(saved.id))?.data.characterBook?.entries).toEqual(expected);
  });

  it.each(['queued edit', 'detached keys'] as const)('keeps draft continuity on the proven card and vault when copying to an ambiguous second card (%s)', async draft => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: ['saved key'], content: 'Original', extensions: {}, enabled: true, entryIdentity: 'shared-tag' };
    const initial = { ...embedded, entries: [original] };
    const firstCopy = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial });
    await lorebookAttachmentService.writeDeferredVaultCopy(firstCopy);
    const proven = (await storage.getCharacter(card.ownerId))!;
    const ambiguous = await attachUnprovenCopy(proven, vault.id);
    const capture = async (owner: Character, key: string) => {
      const base = captureEmbeddedDraftBase(owner, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(owner.id)));
      const local = { ...base.book!, entries: [{ ...original, keys: [key] }] };
      const edit = draft === 'detached keys' ? restoreDetachedEmbeddedEntry(base.book!, original, local.entries[0])
        : diffEmbeddedBook(base.book, local)!;
      return () => lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, { data: { characterBook: local } },
        { ...base, edits: [edit] });
    };
    const saveProven = await capture(proven, 'proven draft');
    const saveAmbiguous = await capture(ambiguous, 'ambiguous draft');
    const remote = { ...original, content: 'Vault edit' };
    const copy = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...initial, entries: [remote] } });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(copy)).toEqual({ copied: 2, conflicts: [] });
    const reminted = (await storage.getLorebook(vault.id))!.book.entries[0];
    expect(reminted.entryIdentity).not.toBe(original.entryIdentity);
    expect((await storage.getCharacter(proven.id))?.data.characterBook?.entries).toEqual([reminted]);
    expect((await storage.getCharacter(ambiguous.id))?.data.characterBook?.entries).toEqual([reminted]);
    const continuity = [{ id: original.id, from: original.entryIdentity, to: reminted.entryIdentity }];
    expect((await storage.getLorebook(vault.id))?.entryIdentityRemaps).toEqual(continuity);
    expect((await storage.getCharacter(proven.id))?.entryIdentityRemaps).toEqual(continuity);
    expect((await storage.getCharacter(ambiguous.id))?.entryIdentityRemaps).toBeUndefined();
    await expect(saveAmbiguous()).rejects.toMatchObject({ name: 'EmbeddedDraftConflict', fields: ['entries.0'] });

    const { saved, sync } = await saveProven();
    const merged = { ...reminted, keys: ['proven draft'] };
    expect(saved.data.characterBook?.entries).toEqual([merged]);
    expect(await lorebookAttachmentService.syncSavedEmbedded(sync)).toEqual({ pushedToVault: true });
    expect((await storage.getLorebook(vault.id))?.book.entries).toEqual([merged]);
    const edited = await lorebookAttachmentService.stageVaultCopy(vault.id, {}, {
      keys: [{ revision: firstCopy.lorebook, entry: original, field: 'secondary_keys', keys: ['vault draft'] }],
    });
    expect(edited.lorebook.book.entries).toEqual([{ ...merged, secondary_keys: ['vault draft'] }]);
  });

  it.each(['draft', 'saved'] as const)('checks stale secondary keys on the proven card and vault after keeping the ambiguous card’s %s values', async choice => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: ['saved key'], secondary_keys: ['saved secondary'], content: 'Original',
      extensions: {}, enabled: true, entryIdentity: 'shared-tag' };
    const initial = { ...embedded, entries: [original] };
    const first = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial });
    await lorebookAttachmentService.writeDeferredVaultCopy(first);
    const proven = (await storage.getCharacter(card.ownerId))!;
    const ambiguous = await attachUnprovenCopy(proven, vault.id);
    const draftEdit = async (owner: Character, changes: Partial<typeof original>) => {
      const base = captureEmbeddedDraftBase(owner, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(owner.id)));
      const local = { ...initial, entries: [{ ...original, ...changes }] };
      return () => lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, { data: { characterBook: local } }, {
        ...base, edits: [diffEmbeddedBook(initial, local)!],
      });
    };
    const saveProven = await draftEdit(proven, { secondary_keys: ['card draft'] });
    const saveAmbiguous = await draftEdit(ambiguous, { content: 'Ambiguous draft', keys: ['draft key'] });
    const copy = await lorebookAttachmentService.stageVaultCopy(vault.id, {
      book: { ...initial, entries: [{ ...original, content: 'Vault edit' }] },
    });
    await lorebookAttachmentService.writeDeferredVaultCopy(copy);
    const reminted = (await storage.getLorebook(vault.id))!.book.entries[0];
    expect(reminted.entryIdentity).not.toBe(original.entryIdentity);
    const review = await saveAmbiguous().catch(error => error);
    expect(review).toBeInstanceOf(EmbeddedDraftConflict);
    expect(review.fields).toEqual(['entries.0']);
    const characterBook = choice === 'draft' ? review.draftChoice.book : review.savedChoice;
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(ambiguous.id,
      { data: { characterBook } }, review.resolutionBase(choice));
    expect(await lorebookAttachmentService.syncSavedEmbedded(sync)).toEqual({ pushedToVault: choice === 'draft' });
    const live = (await storage.getLorebook(vault.id))!.book.entries[0];
    expect((await storage.getCharacter(proven.id))?.data.characterBook?.entries).toEqual([live]);
    expect((await storage.getCharacter(ambiguous.id))?.data.characterBook?.entries).toEqual([live]);
    const saveVault = () => lorebookAttachmentService.stageVaultCopy(vault.id, {}, {
      keys: [{ revision: first.lorebook, entry: original, field: 'secondary_keys', keys: ['vault draft'] }],
    });
    if (choice === 'draft') {
      expect(live).toMatchObject({ content: 'Ambiguous draft', keys: ['draft key'], secondary_keys: ['saved secondary'] });
      await expect.soft(saveProven()).rejects.toMatchObject({ name: 'EmbeddedDraftConflict', fields: ['entries.0'] });
      await expect.soft(saveVault()).rejects.toThrow('A saved lorebook entry or its keys changed');
      expect(live.entryIdentity).toEqual(expect.any(String));
      expect(live.entryIdentity).not.toBe(original.entryIdentity);
      expect(live.entryIdentity).not.toBe(reminted.entryIdentity);
      const retired = [{ id: original.id, from: original.entryIdentity, to: null }];
      expect((await storage.getCharacter(proven.id))?.entryIdentityRemaps).toEqual(retired);
      expect((await storage.getLorebook(vault.id))?.entryIdentityRemaps).toEqual(retired);
      expect((await storage.getCharacter(ambiguous.id))?.entryIdentityRemaps).toEqual([
        { id: original.id, from: original.entryIdentity, to: live.entryIdentity },
      ]);
      return;
    }
    expect(live).toEqual(reminted);
    const standalone = await saveVault();
    expect(standalone.lorebook.book.entries).toEqual([{ ...live, secondary_keys: ['vault draft'] }]);
    await lorebookAttachmentService.writeDeferredVaultCopy(standalone);
    await expect(saveProven()).rejects.toMatchObject({ name: 'EmbeddedDraftConflict', fields: ['entries.0.secondary_keys'] });
  });

  it.each(['active alias', 'retired alias'] as const)('aligns a structural push that collides with a receiving card’s %s', async alias => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: ['saved'], content: 'Original', extensions: {}, enabled: true, entryIdentity: 'current' };
    const initial = { ...embedded, entries: [original] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial }));
    const receiver = (await storage.getCharacter(card.ownerId))!;
    const incoming = { ...original, content: 'Incoming', entryIdentity: 'reserved-on-card' };
    storage.cards.set(receiver.id, { ...receiver, entryIdentityRemaps: [
      { id: 0, from: incoming.entryIdentity, to: alias === 'active alias' ? original.entryIdentity : null },
    ] });
    const sender = await attachUnprovenCopy(receiver, vault.id);
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(sender.id,
      { data: { characterBook: { ...initial, entries: [incoming] } } });
    expect(await lorebookAttachmentService.syncSavedEmbedded(sync)).toEqual({ pushedToVault: true });
    const saved = (await storage.getLorebook(vault.id))!;
    const live = saved.book.entries[0];
    expect(live).toEqual({ ...incoming, entryIdentity: expect.any(String) });
    expect(live.entryIdentity).not.toBe(incoming.entryIdentity);
    expect(saved.entryIdentityRemaps).toBeUndefined();
    expect(await storage.getCharacter(receiver.id)).toMatchObject({
      data: { characterBook: saved.book }, entryIdentityRemaps: [{ id: 0, from: incoming.entryIdentity, to: null }],
    });
    expect(await storage.getCharacter(sender.id)).toMatchObject({
      data: { characterBook: saved.book }, entryIdentityRemaps: [{ id: 0, from: incoming.entryIdentity, to: live.entryIdentity }],
    });
  });

  it.each(['reconciliation first', 'card sync first', 'later vault edit', 'relinked card'] as const)('fences a committed key across identity alignment (%s)', async ordering => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: ['saved key'], content: 'Original', extensions: {}, enabled: true, entryIdentity: 'shared-tag' };
    const initial = { ...embedded, entries: [original] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial }));
    const proven = (await storage.getCharacter(card.ownerId))!;
    const ambiguous = await attachUnprovenCopy(proven, vault.id);
    const remote = { ...original, content: 'Vault edit' };
    const edited = { ...initial, entries: [remote] };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: edited });
    await lorebookAttachmentService.saveCharacterForLinkedSync(ambiguous.id, { data: { characterBook: { ...initial, scan_depth: 9 } } });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 1, conflicts: [ambiguous.id] });
    const local = { ...edited, entries: [{ ...remote, keys: ['committed key'] }] };
    const queued = await lorebookAttachmentService.saveCharacterForLinkedSync(proven.id, { data: { characterBook: local } });
    expect((await storage.getCharacter(proven.id))?.data.characterBook).toEqual(local);
    const reverted = await lorebookAttachmentService.saveCharacterForLinkedSync(ambiguous.id, { data: { characterBook: initial } });
    const syncKey = () => lorebookAttachmentService.syncSavedEmbedded(queued.sync);
    const reconcile = () => lorebookAttachmentService.syncSavedEmbedded(reverted.sync);
    if (ordering !== 'card sync first') {
      expect(await reconcile()).toMatchObject({ pushedToVault: false, reconciledCard: expect.any(Object) });
      expect((await storage.getCharacter(proven.id))?.data.characterBook).toEqual(local);
      const aligned = (await storage.getLorebook(vault.id))!;
      expect(aligned.book.entries).toEqual([{ ...remote, entryIdentity: expect.any(String) }]);
      expect(aligned.book.entries[0].entryIdentity).not.toBe(original.entryIdentity);
      if (ordering === 'later vault edit' || ordering === 'relinked card') {
        if (ordering === 'later vault edit') {
          await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...aligned.book, description: 'Later vault edit' } });
        } else {
          const link = await storage.getCharacterLorebookAttachments(proven.id);
          await storage.characterLorebookAttachments.put({ ...link, attachmentId: 'new-link' });
        }
        const before = await storage.getLorebook(vault.id);
        expect(await syncKey()).toEqual({ pushedToVault: false });
        expect((await storage.getCharacter(proven.id))?.data.characterBook).toEqual(local);
        expect(await storage.getLorebook(vault.id)).toEqual(before);
        return;
      }
      expect(await syncKey()).toEqual({ pushedToVault: true });
    } else {
      expect(await syncKey()).toEqual({ pushedToVault: true });
      await reconcile();
    }
    const live = (await storage.getLorebook(vault.id))!.book.entries[0];
    expect(live).toEqual({ ...local.entries[0], entryIdentity: expect.any(String) });
    expect(live.entryIdentity).not.toBe(original.entryIdentity);
    expect((await storage.getCharacter(proven.id))?.data.characterBook?.entries).toEqual([live]);
    expect((await storage.getCharacter(ambiguous.id))?.data.characterBook?.entries).toEqual([live]);
    const continuity = [{ id: original.id, from: original.entryIdentity, to: live.entryIdentity }];
    expect((await storage.getCharacter(proven.id))?.entryIdentityRemaps).toEqual(continuity);
    expect((await storage.getLorebook(vault.id))?.entryIdentityRemaps).toEqual(continuity);
    const link = await storage.getCharacterLorebookAttachments(proven.id);
    expect(link.pendingEmbeddedSync).toBeUndefined();
    expect(link.synchronization?.conflict).toBe(false);
  });

  it.each(['delete', 'duplicate'] as const)('expires a confirmed embedded %s if the saved entry generation changes before the transaction', async action => {
    const { embedded, vault } = linkedOwners();
    const original = { id: 0, keys: [], content: 'Original', comment: 'Same title', extensions: {}, enabled: true, entryIdentity: 'original' };
    const replacement = { ...original, entryIdentity: 'replacement', content: 'Replacement' };
    const first = { ...embedded, entries: [original] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: first }));
    const before = (await storage.getCharacter(card.ownerId))!;
    const base = captureEmbeddedDraftBase(before, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(card.ownerId)));
    const local = {
      ...first, entries: action === 'delete' ? [] : [original, { ...original, id: 1, entryIdentity: 'draft-copy' }],
    };
    const edit = { ...diffEmbeddedBook(first, local)!, confirmedEntry: original };
    const changed = { ...first, entries: [replacement] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: changed }));

    await expect(lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      data: { characterBook: local },
    }, { ...base, edits: [edit] })).rejects.toMatchObject({ name: 'EntryConfirmationExpired' });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.entries).toEqual([replacement]);
    expect((await storage.getLorebook(vault.id))?.book.entries).toEqual([replacement]);
  });

  it.each(['unverified', 'synchronized'] as const)('aligns rows on an explicit card-to-vault replacement with %s provenance', async provenance => {
    bindCharacterDatabaseToStorage({ vault: true });
    const { embedded, vault } = linkedOwners();
    const entry = { id: 0, keys: ['saved key'], content: 'Vault content', extensions: {}, enabled: true, entryIdentity: 'shared-tag' };
    const book = { ...embedded, entries: [entry] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book }));
    if (provenance === 'unverified') await storage.characterLorebookAttachments.delete(card.ownerId);
    const source = { ...book, entries: [{ ...entry, content: 'Replacement content' }] };
    await storage.updateCharacter(card.ownerId, { data: { characterBook: source } });

    await lorebookAttachmentService.writeEmbeddedToVault(vault.id, source, vault.name, card.ownerId);
    const row = (await storage.getLorebook(vault.id))?.book.entries[0];
    expect(row).toMatchObject({ ...source.entries[0], entryIdentity: expect.any(String) });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.entries).toEqual([row]);
    if (provenance === 'synchronized') expect(row?.entryIdentity).toBe(entry.entryIdentity);
    else expect(row?.entryIdentity).not.toBe(entry.entryIdentity);
  });

  it.each([
    { overlap: false, choice: 'saved' }, { overlap: false, choice: 'draft' },
    { overlap: true, choice: 'saved' }, { overlap: true, choice: 'draft' },
  ] as const)('preserves separate entry edits with the $choice choice (overlap: $overlap)', async ({ overlap, choice }) => {
    const { embedded, vault } = linkedOwners();
    const entries = [0, 1].map(id => ({ id, keys: [], content: `Entry ${id}`, extensions: {}, enabled: true }));
    const initial = { ...embedded, entries };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial }));
    const before = (await storage.getCharacter(card.ownerId))!;
    const base = captureEmbeddedDraftBase(before, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(card.ownerId)));
    const local = { ...initial, entries: [{ ...entries[0], content: 'Draft content', enabled: false }, entries[1]] };
    const remote = { ...initial, entries: [overlap ? { ...entries[0], content: 'Saved content' } : entries[0], { ...entries[1], content: 'Separate vault edit' }] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: remote }));
    const save = () => lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: local } }, base);
    let result;
    if (overlap) {
      const conflict = await save().catch(error => error);
      expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
      expect(conflict.fields).toEqual(['entries.0.content']);
      const characterBook = choice === 'saved' ? conflict.savedChoice : conflict.draftChoice.book;
      result = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook } }, conflict.currentBase);
    } else {
      result = await save();
    }
    expect(await lorebookAttachmentService.syncSavedEmbedded(result.sync)).toEqual({ pushedToVault: true });
    const expected = { ...remote, entries: [{ ...local.entries[0], content: overlap && choice === 'saved' ? 'Saved content' : 'Draft content' }, remote.entries[1]] };
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(expected);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(expected);
  });

  it.each([
    { localAction: 'delete', remoteAction: 'edit' },
    { localAction: 'edit', remoteAction: 'delete' },
    { localAction: 'add', remoteAction: 'add' },
  ])('handles entry identity when local and remote edits $localAction and $remoteAction', async ({ localAction, remoteAction }) => {
    const { embedded, vault } = linkedOwners();
    const entry = { id: 0, keys: [], content: 'Original content', extensions: {}, enabled: true };
    const other = { ...entry, id: 1 };
    const initial = { ...embedded, entries: localAction === 'add' ? [other] : [entry, other] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial }));
    const initialCard = (await storage.getCharacter(card.ownerId))!;
    const base = captureEmbeddedDraftBase(initialCard, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(card.ownerId)));
    const changedEntry = (action: string, content: string) => action === 'delete' ? [] : [{ ...entry, content }];
    const local = changedEntry(localAction, 'Draft entry');
    const saved = changedEntry(remoteAction, 'Saved entry');
    const separate = { ...other, content: 'Separate vault edit' };
    const remote = { ...initial, entries: [...saved, separate] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: remote }));
    const conflict = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      data: { characterBook: { ...initial, entries: [...local, other] } },
    }, base).catch(error => error);
    expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
    expect(conflict.fields).toEqual([localAction === 'add' ? 'entries.0.id' : 'entries.0']);
    expect(conflict.savedChoice.entries).toEqual([...saved, separate]);
    expect(conflict.draftChoice.book.entries).toEqual([...local, separate]);
  });

  it.each([
    ['saved', false], ['draft', false], ['saved', true], ['draft', true],
  ] as const)('keeps the %s entry and its own keys (replacing an existing entry: %s)', async (choice, replacing) => {
    const { embedded, vault } = linkedOwners();
    const added = { id: 3, keys: [], content: '', extensions: {}, enabled: true };
    const original = replacing ? { ...embedded, entries: [{ ...added, content: 'Original entry' }] } : embedded;
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: original }));
    const initial = (await storage.getCharacter(card.ownerId))!;
    const base = captureEmbeddedDraftBase(initial, lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(card.ownerId)));
    const addedBook = { ...embedded, entries: [added] };
    const local = { ...embedded, entries: [{ ...added, keys: ['draft key'] }] };
    const remote = { ...embedded, description: 'Vault description', entries: [{ ...added, content: 'Saved entry' }] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: remote }));

    const edits = [diffEmbeddedBook(embedded, addedBook)!, diffEmbeddedBook(addedBook, local)!];
    if (replacing) edits.unshift(diffEmbeddedBook(original, embedded)!);
    const conflict = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      data: { characterBook: local },
    }, { ...base, edits }).catch(error => error);
    expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
    expect(conflict.fields).toEqual([replacing ? 'entries.3' : 'entries.3.id']);
    const characterBook = choice === 'saved' ? conflict.savedChoice : conflict.draftChoice.book;
    const result = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook } }, conflict.resolutionBase(choice));
    await lorebookAttachmentService.syncSavedEmbedded(result.sync);

    const expected = choice === 'saved' ? remote : { ...local, description: remote.description };
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(expected);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(expected);
  });

  it.each([
    'no conflict', 'draft', 'saved', 'temporary duplicate', 'competing permanent entry',
    'keep saved 2', 'keep draft 2', 'local duplicate 2', 'keep saved duplicate 2', 'keep draft duplicate 2',
  ] as const)('stores and exports reused IDs in insertion order (%s)', async (choice) => {
    const { embedded, vault } = linkedOwners();
    const [first, second, third] = [0, 1, 2].map(id => ({ id, keys: [], content: `Entry ${id}`, extensions: {}, enabled: true }));
    const keepDraft = choice === 'keep draft 2' || choice === 'keep draft duplicate 2';
    const finalReuse = keepDraft || choice === 'keep saved 2' || choice === 'keep saved duplicate 2';
    const localDuplicate = choice === 'local duplicate 2';
    const duplicateFinal = localDuplicate || choice === 'keep saved duplicate 2' || choice === 'keep draft duplicate 2';
    const competing = choice === 'competing permanent entry' || finalReuse;
    const temporary = choice === 'temporary duplicate' || localDuplicate || competing;
    const original = { ...embedded, entries: temporary ? [first, second] : [first, second, third] };
    await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: original }));
    const base = captureEmbeddedDraftBase((await storage.getCharacter(card.ownerId))!,
      lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(card.ownerId)));
    const duplicate = { ...third, id: 0 };
    const blank = { ...second, content: '' };
    const extra = { ...first, id: 2, entryIdentity: 'temporary' };
    const reused = { ...first, entryIdentity: 'reused' };
    const orderedEntries = temporary ? [[first, extra, second], [extra, second], [extra, reused, second], [reused, second]]
      : [[first, third], [third], [third, duplicate], [third, duplicate, blank]];
    const final = { ...third, content: 'Final local entry', entryIdentity: 'final' };
    if (finalReuse || localDuplicate) orderedEntries.push(duplicateFinal ? [reused, final, second] : [reused, second, final]);
    const books = orderedEntries.map(entries => ({ ...original, entries }));
    const confirmedSources = temporary ? [first, first, extra, extra, duplicateFinal ? reused : undefined] : [];
    const edits = books.map((next, index) => ({
      ...diffEmbeddedBook(books[index - 1] ?? original, next)!, confirmedEntry: confirmedSources[index],
    }));
    const save = () => lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      data: { characterBook: books.at(-1)! },
    }, { ...base, edits });
    const changedFirst = { ...first, content: 'Saved zero' };
    const changedSecond = { ...second, content: 'Saved one' };
    const permanent = { ...third, content: 'Concurrent permanent entry', entryIdentity: 'permanent' };
    if (competing) {
      const remote = { ...original, entries: [...original.entries, permanent] };
      await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: remote }));
    }
    let result;
    if (finalReuse) {
      const conflict = await save().catch(error => error);
      expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
      expect(conflict.fields).toEqual(['entries.2.id']);
      const keep = keepDraft ? 'draft' : 'saved';
      const characterBook = keep === 'saved' ? conflict.savedChoice : conflict.draftChoice.book;
      result = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook } }, conflict.resolutionBase(keep));
    } else if (choice === 'no conflict' || temporary) {
      result = await save();
    } else {
      const current = { ...original, entries: [changedFirst, choice === 'saved' ? second : changedSecond, third] };
      await lorebookAttachmentService.writeDeferredVaultCopy(await lorebookAttachmentService.stageVaultCopy(vault.id, { book: current }));
      const conflict = await save().catch(error => error);
      expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
      expect(conflict.fields).toEqual(choice === 'saved' ? ['entries.0'] : ['entries.1', 'entries.0']);
      const characterBook = choice === 'saved' ? conflict.savedChoice : conflict.draftChoice.book;
      result = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook } }, conflict.resolutionBase(choice));
    }
    const { sync } = result;
    expect(await lorebookAttachmentService.syncSavedEmbedded(sync)).toEqual({ pushedToVault: true });

    const savedCard = (await storage.getCharacter(card.ownerId))!;
    const savedVault = (await storage.getLorebook(vault.id))!;
    const expected = duplicateFinal && (keepDraft || localDuplicate) ? [reused, final, second]
      : temporary ? [reused, second, ...(competing ? [keepDraft ? final : permanent] : [])]
      : choice === 'saved' ? [changedFirst, third, blank] : [third, duplicate, blank];
    expect(savedCard.data.characterBook?.entries).toEqual(expected);
    expect(savedVault.book.entries).toEqual(expected);
    const cardExport = await characterExportService.exportAsJSON(savedCard);
    expect(cardExport.success).toBe(true);
    const exportedCard = JSON.parse(await cardExport.blob!.text());
    const exportedVault = JSON.parse(await lorebookService.exportToSTBlob(savedVault).blob.text());
    const expectedOrder = expected.map(entry => entry.id);
    expect(exportedCard.data.character_book.entries.map(({ id }: { id: number }) => id)).toEqual(expectedOrder);
    expect(exportedCard.data.character_book.entries.every((entry: object) => !('entryIdentity' in entry))).toBe(true);
    expect(exportedVault.originalData.entries.map(({ id }: { id: number }) => id)).toEqual(expectedOrder);
    expect(exportedCard.data.character_book.entries.map(({ content }: { content: string }) => content)).toEqual(expected.map(entry => entry.content));
    expect(exportedVault.originalData.entries.map(({ content }: { content: string }) => content)).toEqual(expected.map(entry => entry.content));
    expect(exportedVault.originalData.entries.every((entry: object) => !('entryIdentity' in entry))).toBe(true);
    expect(expectedOrder.map(id => exportedVault.entries[id].displayIndex)).toEqual(expectedOrder.map((_, index) => index));
  });

  it.each(['history restore', 'Agent review'] as const)('records convergence during %s without replacing the card', async (writer) => {
    const { embedded, vault } = linkedOwners();
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    const different = { ...embedded, scan_depth: 4 };
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: different });
    const shared = { ...embedded, scan_depth: 2 };
    const { sync, saved } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: shared } });
    await lorebookAttachmentService.syncSavedEmbedded(sync);
    const oldSync = (await storage.getCharacterLorebookAttachments(card.ownerId)).synchronization;
    expect(oldSync?.conflict).toBe(true);
    const cardRun = (await chatRunRepository.start(card, source(), {}))!;
    if (writer === 'history restore') {
      await storage.lorebookSnapshots.put({
        id: 'snapshot', lorebookId: vault.id, source: 'manual', createdAt: 'created', payloadHash: 'hash',
        payload: buildLorebookSnapshotPayload({ ...vault, book: shared }),
      });
      expect(await lorebookSnapshotService.restore('snapshot')).toMatchObject({ conflicts: [] });
    } else {
      const thread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
      const run = (await chatRunRepository.start(thread, source(thread, 'vault source'), {}))!;
      const review: ChatReview = { kind: 'lorebook', payload: { originalBook: different, proposedBook: shared } };
      expect(await saveOwnerReview(run, review)).toMatchObject({ conflicts: false });
    }
    expect(await storage.getCharacter(card.ownerId)).toEqual(saved);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(shared);
    const synchronized = (await storage.getCharacterLorebookAttachments(card.ownerId)).synchronization;
    expect(synchronized).toEqual({
      lorebookId: vault.id, conflict: false,
      baseline: { createdAt: saved.createdAt, embeddedBookRevision: saved.embeddedBookRevision, contentFingerprint: expect.stringMatching(/^v1:/) },
    });
    expect(synchronized?.baseline?.contentFingerprint).not.toBe(oldSync?.baseline?.contentFingerprint);
    expect(synchronizedEmbeddedBookState(synchronized?.baseline, saved)).toBe('matched');
    await expect(chatRunRepository.guard(cardRun)).resolves.toMatchObject({ id: cardRun.id });
  });

  it.each(['standalone save', 'deferred copy'] as const)('clears a conflict once both books agree at the %s', async (convergence) => {
    const { embedded, vault } = linkedOwners();
    const different = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...embedded, scan_depth: 4 } });
    const shared = { ...embedded, scan_depth: 2 };
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: shared } });
    await lorebookAttachmentService.syncSavedEmbedded(sync);
    const oldSync = (await storage.getCharacterLorebookAttachments(card.ownerId)).synchronization;
    expect(oldSync?.conflict).toBe(true);

    const result = convergence === 'standalone save'
      ? await lorebookAttachmentService.stageVaultCopy(vault.id, { book: shared })
      : different;
    if (convergence === 'deferred copy') await storage.updateCharacter(card.ownerId, { data: { characterBook: different.lorebook.book } });
    else expect(result.destinations.has(card.ownerId)).toBe(false);
    const beforeCopy = await storage.getCharacter(card.ownerId);
    const syncAtSave = (await storage.getCharacterLorebookAttachments(card.ownerId)).synchronization;
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(result)).toEqual({ copied: 0, conflicts: [] });
    expect(await storage.getCharacter(card.ownerId)).toEqual(beforeCopy);
    const synchronized = (await storage.getCharacterLorebookAttachments(card.ownerId)).synchronization;
    if (convergence === 'standalone save') expect(syncAtSave).toEqual(synchronized);
    expect(synchronized).toMatchObject({ baseline: { embeddedBookRevision: beforeCopy?.embeddedBookRevision }, conflict: false });
    expect(synchronized?.baseline?.contentFingerprint).not.toBe(oldSync?.baseline?.contentFingerprint);
  });

  it('does not inherit a queued vault base when a legacy attachment falls back to another book', async () => {
    const { embedded, vault } = linkedOwners();
    const fallback = { ...vault, id: 'fallback-vault' };
    storage.books.set(fallback.id, fallback);
    await storage.characterLorebookAttachments.put({
      characterId: card.ownerId, lorebookIds: [fallback.id, vault.id], updatedAt: 'original',
    });
    const firstEdit = { ...embedded, description: 'First draft' };
    const first = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: firstEdit } });
    const link = (await storage.getCharacterLorebookAttachments(card.ownerId))!;
    await storage.characterLorebookAttachments.put({ ...link, lorebookIds: [fallback.id], updatedAt: 'fallback' });
    const next = { ...firstEdit, description: 'Second draft' };
    const second = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: next } });

    expect(await lorebookAttachmentService.syncSavedEmbedded(first.sync)).toEqual({ pushedToVault: false });
    expect(await lorebookAttachmentService.syncSavedEmbedded(second.sync)).toEqual({ pushedToVault: false });
    expect((await storage.getLorebook(fallback.id))?.book).toEqual(embedded);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(next);
  });

  it('lets the newest vault edit in a second workspace reach an unchanged linked card', async () => {
    const { vault } = linkedOwners();
    const first = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...vault.book, description: 'First edit' } });
    const second = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...vault.book, description: 'Second edit' } });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(first)).toEqual({ copied: 0, conflicts: [] });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(second)).toEqual({ copied: 1, conflicts: [] });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.description).toBe('Second edit');
  });

  it('preserves an embedded entry approved during propagation through a second standalone save', async () => {
    const { embedded, vault } = linkedOwners();
    const first = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...vault.book, scan_depth: 2 } });
    const entry = { id: 1, keys: ['approved'], content: 'Approved entry', enabled: true, extensions: {} };
    const review: ChatReview = { kind: 'character', payload: {
      originalSpec: cardSpec, originalBook: embedded, proposedBook: { ...embedded, entries: [entry] },
    } };
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const pending = await chatRunRepository.checkpoint(run, { status: 'needs_review', leaseUntil: undefined, review });
    const claimed = (await chatRunRepository.claimReview(card, pending))!;
    vi.spyOn(characterSnapshotService, 'prepareSnapshot').mockImplementation(async (character, source) => ({
      characterId: character.id, source, payload: { name: character.name, imageData: '', thumbnailData: '', data: character.data },
      payloadHash: 'hash', imageHash: null,
    }));
    expect(await saveOwnerReview(claimed, review, defaultDecisions(reviewChanges(review)), { spec: cardSpec, book: embedded }))
      .toMatchObject({ conflicts: false, outcome: expect.any(String) });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(first)).toEqual({ copied: 0, conflicts: [card.ownerId] });
    const otherWorkspace = new LorebookAttachmentService();
    const second = await otherWorkspace.stageVaultCopy(vault.id, {
      book: { ...first.lorebook.book, description: 'Second edit' },
    });
    expect(second.destinations.has(card.ownerId)).toBe(false);
    expect(await otherWorkspace.writeDeferredVaultCopy(second)).toEqual({ copied: 0, conflicts: [card.ownerId] });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.entries).toEqual([entry]);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization)
      .toMatchObject({ lorebookId: vault.id, baseline: { createdAt: 'created' }, conflict: true });
  });

  it('opens an unchanged vault book from a second card without replacing either owner or propagating', async () => {
    const { embedded, vault } = linkedOwners();
    const secondId = 'Card B';
    storage.cards.set(secondId, { ...storage.cards.get(card.ownerId)!, id: secondId, name: secondId });
    storage.links.set(secondId, vault.id);
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...embedded, scan_depth: 2 } });
    const changed = { ...embedded, entries: [{ id: 1, keys: ['kept'], content: 'Independent edit', enabled: true, extensions: {} }] };
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: changed } });
    await lorebookAttachmentService.syncSavedEmbedded(sync);
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 1, conflicts: [card.ownerId] });
    const second = (await storage.getCharacter(secondId))!;
    const run = (await chatRunRepository.start({ ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' },
      source({ ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' }), {}))!;
    const writeVault = vi.spyOn(storage, 'updateLorebook');
    const copy = vi.spyOn(storage, 'updateCharacterEmbeddedBook');

    await lorebookSnapshotService.pushEmbedded(vault.id, second);

    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(changed);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(true);
    expect(writeVault).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
  });

  it.each([false, true])('opens the committed vault revision from an old editor view (already propagated: %s)', async (propagated) => {
    const { vault } = linkedOwners();
    const secondId = 'Card B';
    storage.cards.set(secondId, { ...storage.cards.get(card.ownerId)!, id: secondId, name: secondId });
    storage.links.set(secondId, vault.id);
    const editorCard = (await storage.getCharacter(secondId))!;
    const editedBook = { ...vault.book, description: 'Committed standalone edit' };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: editedBook });
    if (propagated) await lorebookAttachmentService.writeDeferredVaultCopy(deferred);
    const vaultThread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(vaultThread, source(vaultThread), {}))!;
    const writeVault = vi.spyOn(storage, 'updateLorebook');
    const copy = vi.spyOn(storage, 'updateCharacterEmbeddedBook');
    const snapshot = vi.spyOn(storage, 'createLorebookSnapshot');

    await expect(lorebookSnapshotService.pushEmbedded(vault.id, editorCard))
      .resolves.toMatchObject({ book: editedBook, conflicts: [] });

    expect(writeVault).not.toHaveBeenCalled();
    expect(copy).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
    if (!propagated) {
      expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 2, conflicts: [] });
    }
    expect((await storage.getLorebook(vault.id))?.book).toEqual(editedBook);
    for (const id of [card.ownerId, secondId]) {
      expect((await storage.getCharacter(id))?.data.characterBook).toEqual(editedBook);
    }
  });

  it('opens the committed standalone edit after an avatar save normalizes a legacy card', async () => {
    const { vault, book } = legacyLinkedOwners();
    bindCharacterDatabaseToStorage();
    const previous = (await storage.getCharacter(card.ownerId))!;
    const editedBook = { ...book, description: 'Committed standalone edit' };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: editedBook });
    const vaultThread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(vaultThread, source(vaultThread), {}))!;
    const { saved, sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      imageData: 'New avatar', thumbnailData: 'New thumbnail',
    });
    expect(await lorebookAttachmentService.syncSavedEmbedded(sync))
      .toEqual({ pushedToVault: false });
    const snapshot = vi.spyOn(storage, 'createLorebookSnapshot');

    await expect(lorebookSnapshotService.pushEmbedded(vault.id, saved))
      .resolves.toMatchObject({ book: editedBook, conflicts: [] });

    expect(snapshot).not.toHaveBeenCalled();
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
    expect(saved.embeddedBookRevision).toBe(previous.embeddedBookRevision);
    const stored = storage.cards.get(card.ownerId);
    expect(stored).toMatchObject({ imageData: 'New avatar', thumbnailData: 'New thumbnail' });
    expect(stored?.data.characterBook).toEqual(book);
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 1, conflicts: [] });
    const aligned = (await storage.getLorebook(vault.id))!.book;
    expect(aligned).toEqual({ ...editedBook, entries: [{ ...book.entries[0], entryIdentity: expect.any(String) }] });
    expect(await storage.getCharacter(card.ownerId)).toMatchObject({
      embeddedBookRevision: 8, data: { characterBook: aligned },
    });
  });

  it('opens the committed standalone edit after both an embedded edit and its revert have saved', async () => {
    const { vault, book } = legacyLinkedOwners();
    bindCharacterDatabaseToStorage();
    await storage.characterLorebookAttachments.put({
      characterId: card.ownerId, lorebookIds: [vault.id], updatedAt: 'linked',
      synchronization: { lorebookId: vault.id, baseline: { createdAt: 'created', embeddedBookRevision: 7 } },
    });
    const editedBook = { ...book, description: 'Committed standalone edit' };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: editedBook });
    const vaultThread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(vaultThread, source(vaultThread), {}))!;
    const snapshot = vi.spyOn(storage, 'createLorebookSnapshot');
    const writeVault = vi.spyOn(storage, 'updateLorebook');
    const temporary = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, {
      data: { characterBook: { ...book, description: 'Temporary edit' } },
    });
    expect(await lorebookAttachmentService.syncSavedEmbedded(temporary.sync)).toEqual({ pushedToVault: false });
    const { saved: restored, sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: book } });
    expect(await lorebookAttachmentService.syncSavedEmbedded(sync))
      .toMatchObject({ pushedToVault: false, reconciledCard: { data: { characterBook: editedBook } } });
    expect([temporary.saved.embeddedBookRevision, restored.embeddedBookRevision]).toEqual([8, 9]);

    const aligned = (await storage.getLorebook(vault.id))!.book;
    expect(aligned).toEqual({ ...editedBook, entries: [{ ...book.entries[0], entryIdentity: expect.any(String) }] });
    expect(writeVault).toHaveBeenCalledTimes(1);

    await expect(lorebookSnapshotService.pushEmbedded(vault.id, restored))
      .resolves.toMatchObject({ book: aligned, conflicts: [] });

    expect(snapshot).not.toHaveBeenCalled();
    expect(writeVault).toHaveBeenCalledTimes(1);
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 0, conflicts: [] });
    expect((await storage.getLorebook(vault.id))?.book).toEqual(aligned);
    expect(await storage.getCharacter(card.ownerId)).toMatchObject({
      embeddedBookRevision: 10, data: { characterBook: aligned },
    });
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization)
      .toMatchObject({ baseline: { embeddedBookRevision: 10, contentFingerprint: expect.any(String) }, conflict: false });
    expect(deferred.destinations.get(card.ownerId))
      .toMatchObject({ embeddedBookRevision: 7, contentFingerprint: expect.any(String) });
  });

  it.each([
    { contentFingerprint: undefined, name: 'Book' },
    { contentFingerprint: 'c1700ad7-681b-5a57-96ea-da23181c13c4', name: 'Book' },
    { contentFingerprint: 'future:unknown', name: 'Book' },
    { contentFingerprint: undefined, name: ' Book ' },
  ])('backfills an unverifiable baseline ($contentFingerprint) from equal durable books named "$name" before staging', async ({ contentFingerprint, name }) => {
    const { vault, book } = legacyLinkedOwners(name);
    await storage.characterLorebookAttachments.put({
      characterId: card.ownerId, lorebookIds: [vault.id], updatedAt: 'linked',
      synchronization: { lorebookId: vault.id, baseline: { createdAt: 'created', embeddedBookRevision: 7, contentFingerprint } },
    });
    await storage.updateCharacter(card.ownerId, { data: { characterBook: { ...book, description: 'Temporary edit' } } });
    const restored = await storage.updateCharacter(card.ownerId, { data: { characterBook: book } });
    const editedBook = { ...book, description: 'Committed standalone edit' };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: editedBook });
    const vaultThread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(vaultThread, source(vaultThread), {}))!;
    const snapshot = vi.spyOn(storage, 'createLorebookSnapshot');
    const writeVault = vi.spyOn(storage, 'updateLorebook');

    await expect(lorebookSnapshotService.pushEmbedded(vault.id, restored)).resolves.toMatchObject({ book: editedBook });

    expect(snapshot).not.toHaveBeenCalled();
    expect(writeVault).not.toHaveBeenCalled();
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
    expect(deferred.destinations.get(card.ownerId)).toMatchObject({ embeddedBookRevision: 9, contentFingerprint: expect.any(String) });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 1, conflicts: [] });
    const aligned = (await storage.getLorebook(vault.id))!.book;
    expect(aligned).toEqual({ ...editedBook, entries: [{ ...book.entries[0], entryIdentity: expect.any(String) }] });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(aligned);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization)
      .toMatchObject({ baseline: { embeddedBookRevision: 10 }, conflict: false });
  });

  it.each([undefined, 'c1700ad7-681b-5a57-96ea-da23181c13c4', 'future:unknown'])('opens a divergent vault book without replacing it when its baseline (%s) is unverifiable', async (contentFingerprint) => {
    const { vault, book } = legacyLinkedOwners();
    await storage.characterLorebookAttachments.put({
      characterId: card.ownerId, lorebookIds: [vault.id], updatedAt: 'linked',
      synchronization: { lorebookId: vault.id, baseline: { createdAt: 'created', embeddedBookRevision: 7, contentFingerprint } },
    });
    await storage.updateCharacter(card.ownerId, { data: { characterBook: { ...book, description: 'Temporary edit' } } });
    const restored = await storage.updateCharacter(card.ownerId, { data: { characterBook: book } });
    const editedBook = { ...book, description: 'Already committed standalone edit' };
    await storage.updateLorebook(vault.id, { book: editedBook });
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...editedBook, scan_depth: 4 } });
    const vaultThread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(vaultThread, source(vaultThread), {}))!;
    const snapshot = vi.spyOn(storage, 'createLorebookSnapshot');
    const writeVault = vi.spyOn(storage, 'updateLorebook');

    await expect(lorebookSnapshotService.pushEmbedded(vault.id, restored)).resolves.toMatchObject({
      book: deferred.lorebook.book, replacement: expect.any(Object),
    });

    expect(snapshot).not.toHaveBeenCalled();
    expect(writeVault).not.toHaveBeenCalled();
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 0, conflicts: [card.ownerId] });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(book);
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
  });

  it('keeps the same synchronized fingerprint across English and Swedish collation', async () => {
    const { vault, embedded } = linkedOwners();
    const book = { ...embedded, extensions: { ä: 'first value', z: 'second value' } };
    const editorCard = await storage.updateCharacter(card.ownerId, { data: { characterBook: book } });
    await storage.updateLorebook(vault.id, { book });
    const english = new Intl.Collator('en');
    const swedish = new Intl.Collator('sv');
    expect(english.compare('ä', 'z')).toBeLessThan(0);
    expect(swedish.compare('ä', 'z')).toBeGreaterThan(0);
    const compare = vi.spyOn(String.prototype, 'localeCompare').mockImplementation(function (this: string, other) {
      return english.compare(String(this), other);
    });
    const editedBook = { ...book, description: 'Committed standalone edit' };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: editedBook });
    const vaultThread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(vaultThread, source(vaultThread), {}))!;
    const snapshot = vi.spyOn(storage, 'createLorebookSnapshot');
    const writeVault = vi.spyOn(storage, 'updateLorebook');
    compare.mockImplementation(function (this: string, other) { return swedish.compare(String(this), other); });

    await expect(lorebookSnapshotService.pushEmbedded(vault.id, editorCard)).resolves.toMatchObject({ book: editedBook });

    expect(snapshot).not.toHaveBeenCalled();
    expect(writeVault).not.toHaveBeenCalled();
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 1, conflicts: [] });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(editedBook);
  });

  it.each([
    { editBeforeStaging: false, syncOnSave: true },
    { editBeforeStaging: true, syncOnSave: true },
    { editBeforeStaging: false, syncOnSave: false },
    { editBeforeStaging: true, syncOnSave: false },
  ])('reconciles a revert when the deferred copy missed the card (edit before staging: $editBeforeStaging, sync on save: $syncOnSave)', async ({ editBeforeStaging, syncOnSave }) => {
    const { vault, embedded } = linkedOwners();
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    const temporary = { ...embedded, description: 'Temporary edit' };
    const editCard = () => lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: temporary } });
    if (editBeforeStaging) await editCard();
    const editedBook = { ...embedded, description: 'Committed standalone edit' };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: editedBook });
    if (!editBeforeStaging) {
      const { sync } = await editCard();
      await lorebookAttachmentService.syncSavedEmbedded(sync);
      expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 0, conflicts: [card.ownerId] });
    }
    expect(deferred.destinations.has(card.ownerId)).toBe(!editBeforeStaging);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(true);
    const { saved: restored, sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: embedded } });
    const snapshot = vi.spyOn(storage, 'createLorebookSnapshot');
    const writeVault = vi.spyOn(storage, 'updateLorebook');

    if (syncOnSave) {
      await lorebookAttachmentService.syncSavedEmbedded(sync);
      expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(editedBook);
    }
    await expect(lorebookSnapshotService.pushEmbedded(vault.id, restored)).resolves.toMatchObject({ book: editedBook });
    if (editBeforeStaging) await lorebookAttachmentService.writeDeferredVaultCopy(deferred);

    expect(snapshot).not.toHaveBeenCalled();
    expect(writeVault).not.toHaveBeenCalled();
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(editedBook);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(false);
  });

  it('preserves a later card edit when a revert sync was queued', async () => {
    const { embedded, vault } = linkedOwners();
    const editedBook = { ...embedded, description: 'Committed standalone edit' };
    const deferred = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: editedBook });
    const temporary = { ...embedded, description: 'Temporary edit' };
    await storage.updateCharacter(card.ownerId, { data: { characterBook: temporary } });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(deferred)).toEqual({ copied: 0, conflicts: [card.ownerId] });
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: embedded } });
    const latest = { ...embedded, description: 'Later card edit' };
    await storage.updateCharacter(card.ownerId, { data: { characterBook: latest } });
    const copy = vi.spyOn(storage, 'updateCharacterEmbeddedBook');

    await lorebookAttachmentService.syncSavedEmbedded(sync);

    expect(copy).not.toHaveBeenCalled();
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(latest);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(editedBook);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(true);
  });

  it('pushes a return to the older fingerprint when the pre-write books agree', async () => {
    const { embedded, vault } = linkedOwners();
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: embedded });
    const editedBook = { ...embedded, description: 'Standalone edit also made on the card' };
    await storage.updateCharacter(card.ownerId, { data: { characterBook: editedBook } });
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: editedBook });
    const restored = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: embedded } });
    expect(await lorebookAttachmentService.syncSavedEmbedded(restored.sync)).toEqual({ pushedToVault: true });
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(embedded);
    expect((await storage.getLorebook(vault.id))?.book).toEqual(embedded);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization)
      .toMatchObject({ baseline: { embeddedBookRevision: restored.saved.embeddedBookRevision }, conflict: false });

    const next = { ...embedded, scan_depth: 3 };
    const edit = await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: next } });
    expect(await lorebookAttachmentService.syncSavedEmbedded(edit.sync)).toEqual({ pushedToVault: true });
    expect((await storage.getLorebook(vault.id))?.book).toEqual(next);
  });

  it.each(['updateCharacter', 'updateCharacterEmbeddedBook'])('advances the embedded revision only on content changes through %s', async (method) => {
    const { book } = legacyLinkedOwners();
    bindCharacterDatabaseToStorage();
    const write = (characterBook: CharacterBook) => method === 'updateCharacter'
      ? storage.updateCharacter(card.ownerId, { data: { characterBook } })
      : storage.updateCharacterEmbeddedBook(card.ownerId, characterBook);

    await write(book);
    expect(storage.cards.get(card.ownerId)?.embeddedBookRevision).toBe(7);
    await write({ ...book, description: 'Changed' });
    expect(storage.cards.get(card.ownerId)?.embeddedBookRevision).toBe(8);
    await write(book);
    expect(storage.cards.get(card.ownerId)?.embeddedBookRevision).toBe(9);
  });

  it.each(['source revision', 'vault revision', 'attachment'])('rejects an intentional push if the %s changes during snapshot preparation', async (changed) => {
    const { embedded, vault } = linkedOwners();
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: vault.book });
    const outgoing = { ...embedded, description: 'Independent embedded edit' };
    const editorCard = await storage.updateCharacter(card.ownerId, { data: { characterBook: outgoing } });
    const prepare = lorebookSnapshotService.prepareSnapshot.bind(lorebookSnapshotService);
    vi.spyOn(lorebookSnapshotService, 'prepareSnapshot').mockImplementationOnce(async (book, source) => {
      if (changed === 'source revision') {
        await storage.updateCharacter(card.ownerId, { data: { characterBook: embedded } });
        await storage.updateCharacter(card.ownerId, { data: { characterBook: outgoing } });
      } else if (changed === 'vault revision') {
        await storage.updateLorebook(vault.id, { book: { ...embedded, description: 'Intervening vault edit' } });
      } else {
        const link = await storage.getCharacterLorebookAttachments(card.ownerId);
        await storage.characterLorebookAttachments.put({ ...link, lorebookIds: ['other'] });
      }
      return prepare(book, source);
    });
    const snapshot = vi.spyOn(storage, 'createLorebookSnapshot');
    const vaultThread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(vaultThread, source(vaultThread), {}))!;

    await expect(lorebookSnapshotService.pushEmbedded(vault.id, editorCard))
      .rejects.toThrow('changed');

    expect((await storage.getLorebook(vault.id))?.book.description)
      .toBe(changed === 'vault revision' ? 'Intervening vault edit' : embedded.description);
    expect(snapshot).not.toHaveBeenCalled();
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
  });

  it.each([
    { changed: 'card revision', duringPreparation: false },
    { changed: 'vault revision', duringPreparation: false },
    { changed: 'attachment identity', duringPreparation: false },
    { changed: 'card revision', duringPreparation: true },
    { changed: 'vault revision', duringPreparation: true },
    { changed: 'attachment identity', duringPreparation: true },
  ])('rejects an explicit replacement after the $changed changes (during preparation: $duringPreparation)', async ({ changed, duringPreparation }) => {
    const { embedded, vault } = linkedOwners();
    const outgoing = { ...embedded, description: 'Independent embedded edit' };
    const editorCard = await storage.updateCharacter(card.ownerId, { data: { characterBook: outgoing } });
    const { replacement } = await lorebookSnapshotService.pushEmbedded(vault.id, editorCard);
    expect(replacement).toBeDefined();
    const snapshot = vi.spyOn(storage, 'createLorebookSnapshot');
    const writeVault = vi.spyOn(storage, 'updateLorebook');
    const vaultThread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(vaultThread, source(vaultThread), {}))!;

    const changeOwner = async () => {
      if (changed === 'card revision') {
        await storage.updateCharacter(card.ownerId, { data: { characterBook: embedded } });
        await storage.updateCharacter(card.ownerId, { data: { characterBook: outgoing } });
      } else if (changed === 'vault revision') {
        storage.books.set(vault.id, { ...vault, updatedAt: 'new revision with unchanged content' });
      } else {
        const link = await storage.getCharacterLorebookAttachments(card.ownerId);
        await storage.characterLorebookAttachments.put({ ...link, attachmentId: 'reattached' });
      }
    };
    const prepare = lorebookSnapshotService.prepareSnapshot.bind(lorebookSnapshotService);
    if (duringPreparation) {
      vi.spyOn(lorebookSnapshotService, 'prepareSnapshot').mockImplementationOnce(async (book, source) => {
        await changeOwner();
        return prepare(book, source);
      });
    } else {
      await changeOwner();
    }

    await expect(lorebookSnapshotService.replaceEmbeddedInVault(replacement!)).rejects.toThrow('changed');

    expect(snapshot).not.toHaveBeenCalled();
    expect(writeVault).not.toHaveBeenCalled();
    expect((await storage.getLorebook(vault.id))?.book).toEqual(embedded);
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
  });

  it('restores a snapshot to the vault and synchronized cards while preserving a divergent destination', async () => {
    const { embedded, vault } = linkedOwners();
    const secondId = 'Card B';
    storage.cards.set(secondId, { ...storage.cards.get(card.ownerId)!, id: secondId, name: secondId });
    storage.links.set(secondId, vault.id);
    const snapshotBook = { ...embedded, description: 'Snapshot content' };
    await storage.lorebookSnapshots.put({
      id: 'snapshot', lorebookId: vault.id, source: 'manual', createdAt: 'created', payloadHash: 'hash',
      payload: buildLorebookSnapshotPayload({ ...vault, description: snapshotBook.description, book: snapshotBook }),
    });
    const changed = { ...embedded, description: 'Independent edit' };
    await storage.updateCharacter(card.ownerId, { data: { characterBook: changed } });
    const run = (await chatRunRepository.start(card, source(), {}))!;

    expect(await lorebookSnapshotService.restore('snapshot')).toMatchObject({ conflicts: [card.ownerId] });

    expect((await storage.getLorebook(vault.id))?.book).toEqual(snapshotBook);
    expect((await storage.getCharacter(secondId))?.data.characterBook).toEqual(snapshotBook);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(changed);
    expect((await storage.getCharacterLorebookAttachments(card.ownerId))?.synchronization?.conflict).toBe(true);
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
  });

  it('requires a fresh per-card decision to replace a divergent embedded book', async () => {
    const { embedded, vault } = linkedOwners();
    const changed = { ...embedded, description: 'Independent edit' };
    await storage.updateCharacter(card.ownerId, { data: { characterBook: changed } });
    const target = await lorebookAttachmentService.getEmbeddedBookReplacementTarget(card.ownerId);
    await storage.updateCharacter(card.ownerId, { data: { characterBook: { ...changed, description: 'Intervening edit' } } });
    await storage.updateCharacter(card.ownerId, { data: { characterBook: changed } });
    const run = (await chatRunRepository.start(card, source(), {}))!;

    await expect(lorebookAttachmentService.replaceEmbeddedBook(target.decision, vault.book)).rejects.toThrow('changed');
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(changed);
    await expect(chatRunRepository.guard(run)).resolves.toMatchObject({ id: run.id });
    const refreshed = await lorebookAttachmentService.getEmbeddedBookReplacementTarget(card.ownerId);
    await lorebookAttachmentService.replaceEmbeddedBook(refreshed.decision, vault.book);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook).toEqual(vault.book);
    await expect(chatRunRepository.guard(run)).rejects.toBeInstanceOf(ChatRunLeaseLost);
  });

  it('rejects a stale displayed greeting list and saves the newly reviewed operation', async () => {
    const { embedded } = linkedOwners();
    const original = { ...cardSpec, alternate_greetings: ['First', 'Second', 'Third'] };
    const review: ChatReview = { kind: 'character', payload: {
      originalSpec: original, originalBook: embedded, proposedSpec: { ...original, alternate_greetings: ['First', 'Third'] },
    } };
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const pending = await chatRunRepository.checkpoint(run, { status: 'needs_review', leaseUntil: undefined, review });
    const claimed = (await chatRunRepository.claimReview(card, pending))!;
    vi.spyOn(characterSnapshotService, 'prepareSnapshot').mockImplementation(async (character, source) => ({
      characterId: character.id, source, payload: { name: character.name, imageData: '', thumbnailData: '', data: character.data },
      payloadHash: 'hash', imageHash: null,
    }));
    const displayed = { ...original, alternate_greetings: ['Second', 'Third'] };
    const decisions = defaultDecisions(reviewAgainstLatest(review, embedded, displayed));
    const current = { ...displayed, alternate_greetings: ['Second', 'Third', 'Fourth'] };
    await storage.updateCharacter(card.ownerId, { data: { spec: current } });
    expect(await saveOwnerReview(claimed, review, decisions, { spec: displayed, book: embedded })).toEqual({ conflicts: true });
    expect((await chatRunRepository.get(card))?.receipt).toBeUndefined();
    const refreshed = reviewAgainstLatest(review, embedded, current);
    expect(refreshed[0]).toMatchObject({ before: current.alternate_greetings, after: ['Third', 'Fourth'] });
    expect(await saveOwnerReview(claimed, review, defaultDecisions(refreshed), { spec: current, book: embedded }))
      .toMatchObject({ conflicts: false });
    expect((await storage.getCharacter(card.ownerId))?.data.spec.alternate_greetings).toEqual(['Third', 'Fourth']);
  });

  it.each([false, true])('retains the third greeting in a same-length deletion and append (append already applied: %s)', async (appended) => {
    const { embedded } = linkedOwners();
    const original = { ...cardSpec, alternate_greetings: ['First', 'Second', 'Third'] };
    await storage.updateCharacter(card.ownerId, { data: { spec: original } });
    const host = createCharacterHost({
      getSpec: () => original, getBook: () => embedded, persist: async () => undefined, getCustomContext: async () => null,
    });
    expect((await host.execute({ name: 'delete_greeting', headers: { index: '2' }, body: '' })).ok).toBe(true);
    expect((await host.execute({ name: 'add_greeting', headers: {}, body: 'Fourth' })).ok).toBe(true);
    const review: ChatReview = { kind: 'character', payload: host.stagedReview()! };
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const pending = await chatRunRepository.checkpoint(run, { status: 'needs_review', leaseUntil: undefined, review });
    const claimed = (await chatRunRepository.claimReview(card, pending))!;
    const current = { ...original, alternate_greetings: appended ? ['First', 'Third', 'Fourth'] : ['First', 'Third'] };
    await storage.updateCharacter(card.ownerId, { data: { spec: current } });
    const prepareSnapshot = vi.spyOn(characterSnapshotService, 'prepareSnapshot').mockImplementation(async (character, source) => ({
      characterId: character.id, source, payload: { name: character.name, imageData: '', thumbnailData: '', data: character.data },
      payloadHash: 'hash', imageHash: null,
    }));

    const decisions = defaultDecisions(reviewAgainstLatest(review, embedded, current));
    const result = await saveOwnerReview(claimed, review, decisions, { spec: current, book: embedded });
    expect(result).toMatchObject({ conflicts: false });
    if (appended) {
      expect(result.outcome).toBe('All proposed changes were already applied.');
      expect(prepareSnapshot).not.toHaveBeenCalled();
      expect((await chatRunRepository.get(card))?.receipt?.ownerRevision).toBeUndefined();
    }
    expect((await storage.getCharacter(card.ownerId))?.data.spec.alternate_greetings).toEqual(['First', 'Third', 'Fourth']);
  });

  it.each([
    { structural: false, remote: 'append' },
    { structural: true, remote: 'append' },
    { structural: false, remote: 'shortened prefix' },
    { structural: true, remote: 'shortened prefix' },
    { structural: false, remote: 'shortened with later change' },
    { structural: true, remote: 'shortened with later change' },
    { structural: false, remote: 'shortened with later change', applyDefaults: true },
    { structural: true, remote: 'shortened with later change', applyDefaults: true },
    { structural: false, remote: 'equal length', applyDefaults: true },
    { structural: true, remote: 'equal length', applyDefaults: true },
    { structural: false, remote: 'greater length', applyDefaults: true },
    { structural: true, remote: 'greater length', applyDefaults: true },
    { structural: false, remote: 'equal length' },
    { structural: true, remote: 'greater length' },
  ])('requires fresh approval for a duplicate append (structural: $structural, remote: $remote, apply defaults: $applyDefaults)', async ({ structural, remote, applyDefaults }) => {
    const { embedded } = linkedOwners();
    const original = { ...cardSpec, alternate_greetings: ['First', 'Echo'] };
    if (remote !== 'append') original.alternate_greetings.push('Third');
    if (remote === 'shortened with later change' || remote === 'equal length' || remote === 'greater length') {
      original.alternate_greetings.push('Fourth');
    }
    await storage.updateCharacter(card.ownerId, { data: { spec: original } });
    const host = createCharacterHost({
      getSpec: () => original, getBook: () => embedded, persist: async () => undefined, getCustomContext: async () => null,
    });
    if (structural) {
      expect((await host.execute({ name: 'delete_greeting', headers: { index: '1' }, body: '' })).ok).toBe(true);
    }
    expect((await host.execute({ name: 'add_greeting', headers: {}, body: 'Echo' })).ok).toBe(true);
    const review: ChatReview = { kind: 'character', payload: host.stagedReview()! };
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const pending = await chatRunRepository.checkpoint(run, { status: 'needs_review', leaseUntil: undefined, review });
    const claimed = (await chatRunRepository.claimReview(card, pending))!;
    vi.spyOn(characterSnapshotService, 'prepareSnapshot').mockImplementation(async (character, source) => ({
      characterId: character.id, source, payload: { name: character.name, imageData: '', thumbnailData: '', data: character.data },
      payloadHash: 'hash', imageHash: null,
    }));

    if (remote !== 'append') {
      await storage.updateCharacter(card.ownerId, { data: { spec: { ...original, alternate_greetings: ['First'] } } });
    }
    const displayed = { ...original, alternate_greetings: remote === 'append' ? ['First', 'Revised', 'Echo'] : ['First', 'Echo'] };
    if (remote === 'shortened with later change' || remote === 'equal length' || remote === 'greater length') {
      displayed.alternate_greetings.push('Remote');
    }
    if (remote === 'equal length' || remote === 'greater length') displayed.alternate_greetings.push('Other');
    if (remote === 'greater length') displayed.alternate_greetings.push('Another');
    await storage.updateCharacter(card.ownerId, { data: { spec: displayed } });
    const changes = reviewAgainstLatest(review, embedded, displayed);
    const proposed = [...displayed.alternate_greetings.slice(structural ? 1 : 0), 'Echo'];
    if (applyDefaults) {
      expect(await saveOwnerReview(claimed, review, defaultDecisions(changes), { spec: displayed, book: embedded }))
        .toMatchObject({ conflicts: false });
      expect((await storage.getCharacter(card.ownerId))?.data.spec).toEqual(displayed);
    }
    expect(changes).toEqual([{
      id: 'greetings', kind: 'greetings', before: displayed.alternate_greetings, after: proposed, requiresApproval: true,
    }]);
    expect(defaultDecisions(changes)).toEqual({ greetings: { approved: false } });
    expect(applySpecDecisions(displayed, changes, defaultDecisions(changes))).toBeUndefined();
    if (applyDefaults) return;

    const approved = { greetings: { approved: true } };
    const current = { ...displayed, alternate_greetings: ['First', 'Revised again', 'Echo'] };
    await storage.updateCharacter(card.ownerId, { data: { spec: current } });
    expect(await saveOwnerReview(claimed, review, approved, { spec: displayed, book: embedded })).toEqual({ conflicts: true });
    expect((await chatRunRepository.get(card))?.receipt).toBeUndefined();
    expect((await storage.getCharacter(card.ownerId))?.data.spec).toEqual(current);

    const refreshed = reviewAgainstLatest(review, embedded, current);
    const after = [...current.alternate_greetings.slice(structural ? 1 : 0), 'Echo'];
    expect(refreshed).toEqual([{
      id: 'greetings', kind: 'greetings', before: current.alternate_greetings, after, requiresApproval: true,
    }]);
    expect(await saveOwnerReview(claimed, review, approved, { spec: current, book: embedded })).toMatchObject({ conflicts: false });
    expect((await storage.getCharacter(card.ownerId))?.data.spec.alternate_greetings).toEqual(after);
  });

  it.each([false, true])('rebases legacy append rows to the current tail and rejects stale positions (preceding edit: %s)', async (precedingEdit) => {
    const { embedded } = linkedOwners();
    const appended = ['Agent first', 'Agent second'];
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: embedded, originalSpec: cardSpec,
      proposedSpec: { ...cardSpec, alternate_greetings: [...cardSpec.alternate_greetings, ...appended] },
    } };
    const appendedRemotely = { ...cardSpec, alternate_greetings: ['First', 'Second', 'Concurrent'] };
    await storage.updateCharacter(card.ownerId, { data: { spec: appendedRemotely } });
    const firstGreeting = precedingEdit ? 'Revised' : 'First';
    const displayed = { ...cardSpec, alternate_greetings: [firstGreeting, 'Second', 'Concurrent'] };
    if (precedingEdit) await storage.updateCharacter(card.ownerId, { data: { spec: displayed } });
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const pending = await chatRunRepository.checkpoint(run, { status: 'needs_review', leaseUntil: undefined, review });
    const claimed = (await chatRunRepository.claimReview(card, pending))!;
    vi.spyOn(characterSnapshotService, 'prepareSnapshot').mockImplementation(async (character, source) => ({
      characterId: character.id, source, payload: { name: character.name, imageData: '', thumbnailData: '', data: character.data },
      payloadHash: 'hash', imageHash: null,
    }));

    const changes = reviewAgainstLatest(review, embedded, displayed);
    expect(changes).toMatchObject([
      { id: 'greeting:2', kind: 'greeting', index: 3, after: appended[0], added: true },
      { id: 'greeting:3', kind: 'greeting', index: 4, after: appended[1], added: true },
    ]);
    const decisions = defaultDecisions(changes);
    const current = { ...displayed, alternate_greetings: [...displayed.alternate_greetings, 'Another concurrent greeting'] };
    await storage.updateCharacter(card.ownerId, { data: { spec: current } });
    expect(await saveOwnerReview(claimed, review, decisions, { spec: displayed, book: embedded })).toEqual({ conflicts: true });
    expect((await chatRunRepository.get(card))?.receipt).toBeUndefined();
    expect((await storage.getCharacter(card.ownerId))?.data.spec).toEqual(current);

    const refreshed = reviewAgainstLatest(review, embedded, current);
    expect(refreshed).toMatchObject([{ index: 4 }, { index: 5 }]);
    const sameTailPosition = { ...current, alternate_greetings: [firstGreeting, 'Second', 'Concurrent', 'Revised concurrent greeting'] };
    await storage.updateCharacter(card.ownerId, { data: { spec: sameTailPosition } });
    expect(await saveOwnerReview(claimed, review, defaultDecisions(refreshed), { spec: current, book: embedded }))
      .toMatchObject({ conflicts: false });
    expect((await storage.getCharacter(card.ownerId))?.data.spec.alternate_greetings)
      .toEqual([...sameTailPosition.alternate_greetings, ...appended]);
  });

  it('requires fresh approval for a legacy one-index tail change after a concurrent tail deletion', async () => {
    const { embedded } = linkedOwners();
    const original = { ...cardSpec, alternate_greetings: ['First', 'Second', 'Third'] };
    const proposed = { ...original, alternate_greetings: ['First', 'Second', 'Fourth'] };
    const review: ChatReview = { kind: 'character', payload: {
      originalBook: embedded, originalSpec: original, proposedSpec: proposed,
    } };
    const run = (await chatRunRepository.start(card, source(), {}))!;
    const pending = await chatRunRepository.checkpoint(run, { status: 'needs_review', leaseUntil: undefined, review });
    const claimed = (await chatRunRepository.claimReview(card, pending))!;
    vi.spyOn(characterSnapshotService, 'prepareSnapshot').mockImplementation(async (character, source) => ({
      characterId: character.id, source, payload: { name: character.name, imageData: '', thumbnailData: '', data: character.data },
      payloadHash: 'hash', imageHash: null,
    }));
    const displayed = { ...original, alternate_greetings: ['First', 'Second'] };
    await storage.updateCharacter(card.ownerId, { data: { spec: displayed } });
    const changes = reviewAgainstLatest(review, embedded, displayed);
    expect(changes).toEqual([{
      id: 'greetings', kind: 'greetings', before: displayed.alternate_greetings, after: proposed.alternate_greetings,
      requiresApproval: true,
    }]);
    expect(defaultDecisions(changes)).toEqual({ greetings: { approved: false } });
    const decisions = { greetings: { approved: true } };
    const current = { ...displayed, alternate_greetings: ['Revised first', 'Second'] };
    await storage.updateCharacter(card.ownerId, { data: { spec: current } });

    expect(await saveOwnerReview(claimed, review, decisions, { spec: displayed, book: embedded })).toEqual({ conflicts: true });
    expect((await chatRunRepository.get(card))?.receipt).toBeUndefined();
    expect((await storage.getCharacter(card.ownerId))?.data.spec).toEqual(current);

    expect(reviewAgainstLatest(review, embedded, current)[0]).toMatchObject({ before: current.alternate_greetings });
    expect(await saveOwnerReview(claimed, review, decisions, { spec: current, book: embedded })).toMatchObject({ conflicts: false });
    expect((await storage.getCharacter(card.ownerId))?.data.spec.alternate_greetings).toEqual(proposed.alternate_greetings);
  });

  it('serializes a vault replacement with sends and fences both panels of every replaced owner', async () => {
    const { vault } = linkedOwners();
    const remote = new ChatRunRepository();
    const book: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const targets = [card, { ...card, panel: 'orion' } as const, book, { ...book, panel: 'orion' } as const];
    const active = await Promise.all(targets.map((thread, index) => remote.start(thread, source(thread, `before-${index}`), {})));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const write = storage.updateLorebook;
    const paused = vi.spyOn(storage, 'updateLorebook').mockImplementationOnce(async (id, input) => {
      await gate;
      return write(id, input);
    });
    const replacement = lorebookAttachmentService.replaceVaultLorebook(vault.id, { book: { ...vault.book, description: 'Restored' } });
    await vi.waitFor(() => expect(paused).toHaveBeenCalledOnce());
    const next = remote.start(card, source(card, 'after'), {});
    release();
    await replacement;
    expect(await next).toMatchObject({ ownerBase: { updatedAt: 'copied' } });
    for (const run of active) await expect(remote.guard(run!)).rejects.toBeInstanceOf(ChatRunLeaseLost);
    expect((await storage.getCharacter(card.ownerId))?.data.characterBook?.description).toBe('Restored');
  });

  it.each([false, true])('records the persisted result on replacement with committed receipt %s', async (committed) => {
    const { embedded } = linkedOwners();
    const run = (await chatRunRepository.start(card, source(), {}))!;
    await chatRunRepository.checkpoint(run, {
      status: 'running',
      receipt: committed ? { runId: run.id, ownerRevision: 'saved', renumbered: [[1, 3]] } : undefined,
    }, [{
      ...source(), id: 'tool', seq: 2, role: 'assistant', content: '',
      toolEvents: [{
        toolName: 'add_entry', ok: true, message: 'ok #1 added',
        target: { type: 'entry', id: 1 }, call: { headers: { id: '1' }, body: 'Draft' },
      }],
    }]);
    const { decision } = await lorebookAttachmentService.getEmbeddedBookReplacementTarget(card.ownerId);
    await lorebookAttachmentService.replaceEmbeddedBook(decision, { ...embedded, description: 'Replaced' });

    const transcript = (await chatHistoryService.loadTail(card)).messages;
    const events = transcript.at(-1)?.toolEvents;
    expect(events?.at(-1)?.toolName).toBe(committed ? 'review_outcome' : RUN_INTERRUPTED_TOOL);
    const mapped = storedToAgentThread(transcript);
    const prompt = toLoopHistory(mapped.history, mapped.toolEventsByMessageId, new Set(), {}, { keepEdits: true });
    if (committed) {
      expect(events?.[0].target).toEqual({ type: 'entry', id: 3 });
      expect(prompt.some((message) => message.role === 'tool')).toBe(true);
    } else {
      expect(prompt.some((message) => message.role === 'tool')).toBe(false);
      expect(prompt.at(-1)?.content).toContain(OWNER_REPLACED_NOTICE);
    }
    await expect(chatRunRepository.guard(run)).rejects.toBeInstanceOf(ChatRunLeaseLost);
  });

  it('checks message identity and position before truncating a transcript with reused sequences', async () => {
    storage.owners.add(card.ownerId);
    const remote = new ChatRunRepository();
    const previous = (await remote.start(card, source(), {}))!;
    await remote.checkpoint(previous, { status: 'completed', leaseUntil: undefined });
    await remote.clear(card, true);
    const next = (await remote.start(card, source(card, 'replacement'), {}))!;
    await remote.checkpoint(next, { status: 'completed', leaseUntil: undefined });
    expect(await chatRunRepository.truncate(card, 'source', 1)).toBe(false);
    expect(await chatRunRepository.truncate(card, 'replacement', 2)).toBe(false);
    expect((await chatHistoryService.loadTail(card)).messages.map((message) => message.id)).toEqual(['replacement']);
    expect(await chatRunRepository.truncate(card, 'replacement', 1)).toBe(true);
  });

  it('finishes a durable New chat request after a reload interrupts cleanup', async () => {
    storage.owners.add(card.ownerId);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const run = (await chatRunRepository.start(card, source(), {}))!;
    await chatRunRepository.providerSession(run);
    await chatRunRepository.invalidate(card, true);
    const invalidated = (await chatRunRepository.get(card))!;
    expect(await chatRunRepository.start(card, source(card, 'overlap'), {})).toBeUndefined();
    now.mockReturnValue(1_000 + CHAT_RUN_LEASE_MS + 1);
    await chatRunRepository.reconcile(invalidated);
    expect(await chatRunRepository.get(card)).toBeUndefined();
    expect(await chatHistoryService.loadTail(card)).toMatchObject({ messages: [] });
    expect(await storage.chatThreads.get([card.ownerType, card.ownerId, card.panel]))
      .toMatchObject({ providerSessionId: undefined, transcriptRevision: expect.any(String) });
  });

  it('records remote Stop durably and prevents late callbacks after clear', async () => {
    storage.owners.add(card.ownerId);
    const run = (await chatRunRepository.start(card, source(), {}))!;
    await chatRunRepository.requestStop(card, run.id);
    expect(await chatRunRepository.heartbeat(run)).toMatchObject({ status: 'stopping', cancelRequested: true });
    await chatRunRepository.invalidate(card, true);
    await expect(chatRunRepository.checkpoint(run, {}, [source()])).rejects.toBeInstanceOf(ChatRunLeaseLost);
    await chatRunRepository.clear(card, true);
    expect((await chatHistoryService.loadTail(card)).messages).toEqual([]);
    storage.owners.delete(card.ownerId);
    await expect(chatRunRepository.start(card, source(), {})).rejects.toThrow('Chat owner is no longer available.');
  });
});

describe('background chat sessions', () => {
  const host = () => ({
    toolNames: ['update_field'], tools: [],
    buildSystemPrompt: () => 'system',
    extraContextChunks: async () => [],
    execute: async () => ({ ok: true, toolName: 'update_field', message: 'ok description' }),
  });

  it.each([
    ['agent', 'original advances'], ['orion', 'original advances'],
    ['agent', 'replacement before delivery'], ['orion', 'replacement before delivery'],
    ['agent', 'replacement after delivery'], ['orion', 'replacement after delivery'],
    ['agent', 'active replacement'], ['orion', 'active replacement'], ['agent', 'review in replacement'],
  ] as const)('checks the captured New chat confirmation in %s after %s', async (panel, state) => {
    linkedOwners();
    const thread = { ...card, panel };
    const original = (await chatRunRepository.start(thread, source(thread, 'original-user'), {}))!;
    await chatRunRepository.checkpoint(original, { status: 'completed', leaseUntil: undefined }, [
      { ...source(thread, 'original-answer'), role: 'assistant', seq: 2, content: 'Original answer' },
    ]);
    const app = new AgentSessionService();
    const stop = app.start();
    const { session, detach } = openSession(app, thread);
    const originalConversation = state === 'original advances';
    try {
      await storage.notify();
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.at(-1)?.id).toBe('original-answer'));
      const confirm = session.prepareNewChat?.() ?? session.handleNewChat;
      if (!originalConversation) await new AgentSessionService().open(thread).clear(true);
      const newer = (await chatRunRepository.start(thread, { ...source(thread, 'new-user'), content: 'New question' }, {}))!;
      if (state === 'review in replacement') {
        const book = createEmptyCharacterBook('Book');
        await chatRunRepository.checkpoint(newer, {
          status: 'needs_review', leaseUntil: undefined,
          review: { kind: 'lorebook', payload: { originalBook: book, proposedBook: { ...book, description: 'Draft' } } },
        });
      } else if (state !== 'active replacement') {
        await chatRunRepository.checkpoint(newer, { status: 'completed', leaseUntil: undefined }, [
          { ...source(thread, 'new-answer'), role: 'assistant', seq: originalConversation ? 4 : 2, content: 'New answer' },
        ]);
      }
      if (state === 'replacement after delivery') {
        await storage.notify();
        await vi.waitFor(() => expect(session.getSnapshot().chatHistory.at(-1)?.id).toBe('new-answer'));
      }
      const savedRun = await chatRunRepository.get(thread);
      const savedIds = (await chatHistoryService.loadTail(thread)).messages.map(message => message.id);
      await confirm();
      await vi.waitFor(() => expect(session.getSnapshot().isProcessing).toBe(false));
      expect(await chatRunRepository.get(thread)).toEqual(originalConversation ? undefined : savedRun);
      const expected = originalConversation ? [] : savedIds;
      expect((await chatHistoryService.loadTail(thread)).messages.map(message => message.id)).toEqual(expected);
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.map(message => message.id)).toEqual(expected));
    } finally {
      detach();
      stop();
    }
  });

  it.each(['character', 'lorebook'] as const)('warns about leaving while a detached %s Agent still has local work', async ownerType => {
    const { vault } = linkedOwners();
    const thread: ChatRunThread = ownerType === 'character' ? card : { ownerType, ownerId: vault.id, panel: 'agent' };
    const browser = new EventTarget();
    vi.stubGlobal('window', browser);
    const app = new AgentSessionService();
    const stop = app.start();
    const { session, detach } = openSession(app, thread);
    let answer!: (value: { content: string }) => void;
    const waiting = new Promise<{ content: string }>(resolve => { answer = resolve; });
    const transport = vi.spyOn(AIService.prototype, 'chat').mockReturnValue(waiting);
    const warns = () => !browser.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    try {
      await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
      const task = session.submit({ ...inputs, createHost: host }, 'Question');
      await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
      expect.soft(warns()).toBe(true);
      detach();
      expect.soft(warns()).toBe(true);
      answer({ content: 'Reply' });
      expect(await task).toBe(true);
      expect(warns()).toBe(false);
    } finally {
      answer({ content: 'Reply' });
      stop();
      vi.unstubAllGlobals();
    }
  });

  it.each((['agent', 'orion'] as const).flatMap(panel =>
    (['unchanged', 'concurrent append', 'replaced before send', 'replaced during start', 'replaced owner'] as const).map(state => [panel, state] as const),
  ))('anchors an ordinary %s send to the displayed conversation when %s', async (panel, state) => {
    linkedOwners();
    const thread = { ...card, panel };
    const append = async (label: string, answerSeq: number) => {
      const run = (await chatRunRepository.start(thread, source(thread, `${label}-user`), {}))!;
      await chatRunRepository.checkpoint(run, { status: 'completed', leaseUntil: undefined }, [
        { ...source(thread, `${label}-answer`), role: 'assistant', seq: answerSeq, content: `${label} answer` },
      ]);
    };
    await append('original', 2);
    const { session, detach } = openSession(new AgentSessionService(), thread);
    const transport = panel === 'agent'
      ? vi.spyOn(AIService.prototype, 'chat').mockResolvedValue({ content: 'Reply' })
      : vi.spyOn(AIService.prototype, 'askAIWithConversation').mockResolvedValue({ content: 'Reply' });
    const replace = async () => {
      await new AgentSessionService().open(thread).clear(true);
      await append('replacement', 2);
    };
    const replaced = state.startsWith('replaced');
    const beforeSend = vi.fn();
    try {
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.at(-1)?.id).toBe('original-answer'));
      if (state === 'concurrent append') await append('concurrent', 4);
      if (state === 'replaced before send') await replace();
      if (state === 'replaced owner') {
        const previous = (await storage.getCharacter(card.ownerId))!;
        storage.cards.set(card.ownerId, { ...previous, createdAt: 'replacement-incarnation' });
      }
      if (state === 'replaced during start') {
        const start = chatRunRepository.start.bind(chatRunRepository);
        vi.spyOn(chatRunRepository, 'start').mockImplementationOnce(async (...args) => {
          await replace();
          return start(...args);
        });
      }
      expect(await session.submit({ ...inputs, createHost: host }, 'Follow-up', { beforeSend })).toBe(!replaced);
      expect(beforeSend).toHaveBeenCalledTimes(replaced ? 0 : 1);
      expect(transport).toHaveBeenCalledTimes(replaced ? 0 : 1);
      const messages = (await chatHistoryService.loadTail(thread)).messages;
      if (state === 'replaced owner') {
        expect(messages.map(message => message.id)).toEqual(['original-user', 'original-answer']);
      } else if (replaced) {
        expect(messages.map(message => message.id)).toEqual(['replacement-user', 'replacement-answer']);
        await vi.waitFor(() => expect(session.getSnapshot().chatHistory.at(-1)?.id).toBe('replacement-answer'));
      } else {
        expect(messages.map(message => message.content).slice(-3)).toEqual([
          state === 'concurrent append' ? 'concurrent answer' : 'original answer', 'Follow-up', 'Reply',
        ]);
      }
    } finally {
      detach();
    }
  });

  it.each(['edit', 'regenerate'] as const)('preserves the answered exchange when the Agent draft blocks %s', async action => {
    const { vault } = linkedOwners();
    const thread: ChatRunThread = { ownerType: 'lorebook', ownerId: vault.id, panel: 'agent' };
    const run = (await chatRunRepository.start(thread, source(thread, 'original-user'), {}))!;
    await chatRunRepository.checkpoint(run, { status: 'completed', leaseUntil: undefined }, [
      { ...source(thread, 'original-answer'), role: 'assistant', seq: 2, content: 'Original answer' },
    ]);
    const app = new AgentSessionService();
    const { session, detach } = openSession(app, thread);
    const unregister = registerChatEditor('lorebook', vault.id, async () => { throw new Error('Review the unsaved lorebook edits before continuing.'); });
    const transport = vi.spyOn(AIService.prototype, 'chat').mockResolvedValue({ content: 'Reply' });
    const beforeSend = vi.fn();
    try {
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.at(-1)?.id).toBe('original-answer'));
      const options = action === 'edit' ? { replaceId: 'original-user', expectedTail: 'original-answer', beforeSend } : { regenerate: true };
      expect(await session.submit({ ...inputs, createHost: host }, action === 'edit' ? 'Edited question' : '', options)).toBe(false);
      expect(beforeSend).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
      expect((await chatHistoryService.loadTail(thread)).messages.map(message => message.id)).toEqual(['original-user', 'original-answer']);
    } finally {
      unregister();
      detach();
    }
  });

  it.each((['agent', 'orion'] as const).flatMap(panel =>
    (['unchanged', 'clear before delivery', 'clear after delivery', 'replacement before delivery', 'replacement after delivery'] as const)
      .map(state => [panel, state] as const),
  ))('anchors an edited send in %s to the original exchange after %s', async (panel, state) => {
    linkedOwners();
    const thread = { ...card, panel };
    const original = (await chatRunRepository.start(thread, source(thread, 'original-user'), {}))!;
    await chatRunRepository.checkpoint(original, { status: 'completed', leaseUntil: undefined }, [
      { ...source(thread, 'original-answer'), role: 'assistant', seq: 2, content: 'Original answer' },
    ]);
    const app = new AgentSessionService();
    const stop = app.start();
    const { session, detach } = openSession(app, thread);
    const transport = panel === 'agent'
      ? vi.spyOn(AIService.prototype, 'chat').mockResolvedValue({ content: 'Edited answer' })
      : vi.spyOn(AIService.prototype, 'askAIWithConversation').mockResolvedValue({ content: 'Edited answer' });
    const read = async () => (await chatHistoryService.loadTail(thread)).messages.map(message => message.content);
    const unchanged = state === 'unchanged';
    const replacement = state.startsWith('replacement');
    try {
      await storage.notify();
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.at(-1)?.id).toBe('original-answer'));
      if (!unchanged) await new AgentSessionService().open(thread).clear(true);
      if (replacement) {
        const run = (await chatRunRepository.start(thread, { ...source(thread, 'new-user'), content: 'New question' }, {}))!;
        await chatRunRepository.checkpoint(run, { status: 'completed', leaseUntil: undefined }, [
          { ...source(thread, 'new-answer'), role: 'assistant', seq: 2, content: 'New answer' },
        ]);
      }
      if (state.endsWith('after delivery')) {
        await storage.notify();
        await vi.waitFor(() => expect(session.getSnapshot().chatHistory.at(-1)?.id).toBe(replacement ? 'new-answer' : undefined));
      }
      const edited = 'Edited question';
      expect(await session.submit({ ...inputs, createHost: host }, edited, { replaceId: 'original-user', expectedTail: 'original-answer' })).toBe(unchanged);
      expect(transport).toHaveBeenCalledTimes(unchanged ? 1 : 0);
      const expected = unchanged ? [edited, 'Edited answer'] : replacement ? ['New question', 'New answer'] : [];
      expect(await read()).toEqual(expected);
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.map(message => message.content)).toEqual(expected));
    } finally {
      detach();
      stop();
    }
  });

  it.each((['character', 'lorebook'] as const).flatMap(ownerType =>
    (['unchanged', 'cleared', 'new exchange'] as const).map(state => [ownerType, state] as const),
  ))('checks the displayed Continue target for a %s after %s', async (ownerType, state) => {
    const { vault } = linkedOwners();
    const thread: ChatRunThread = ownerType === 'character' ? card : { ownerType, ownerId: vault.id, panel: 'agent' };
    const original = (await chatRunRepository.start(thread, source(thread, 'original-user'), {}))!;
    await chatRunRepository.checkpoint(original, { status: 'completed', leaseUntil: undefined }, [
      { ...source(thread, 'original-limit'), role: 'assistant', seq: 2, content: 'Turn limit reached' },
    ]);
    const app = new AgentSessionService();
    const stop = app.start();
    const { session, detach } = openSession(app, thread);
    const transport = vi.spyOn(AIService.prototype, 'chat').mockResolvedValue({ content: 'Continued reply' });
    const read = async () => (await chatHistoryService.loadTail(thread)).messages.map(message => message.content);
    try {
      await storage.notify();
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.at(-1)?.id).toBe('original-limit'));
      const current = state === 'unchanged';
      if (!current) await new AgentSessionService().open(thread).clear(true);
      const replacement = ['New conversation question', 'New conversation answer'];
      if (state === 'new exchange') {
        const run = (await chatRunRepository.start(thread, { ...source(thread, 'new-user'), content: replacement[0] }, {}))!;
        await chatRunRepository.checkpoint(run, { status: 'completed', leaseUntil: undefined }, [
          { ...source(thread, 'new-answer'), role: 'assistant', seq: 2, content: replacement[1] },
        ]);
      }
      const prompt = 'Continue where you left off.';
      expect(await session.submit({ ...inputs, createHost: host }, prompt, { expectedTail: 'original-limit' })).toBe(current);
      expect(transport).toHaveBeenCalledTimes(current ? 1 : 0);
      const expected = current ? ['Question', 'Turn limit reached', prompt, 'Continued reply'] : state === 'cleared' ? [] : replacement;
      expect(await read()).toEqual(expected);
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.map(message => message.content)).toEqual(expected));
    } finally {
      detach();
      stop();
    }
  });

  it.each((['agent', 'orion'] as const).flatMap(panel =>
    (['unchanged', 'cleared', 'new exchange'] as const).map(state => [panel, state] as const),
  ))('rechecks the displayed retry source in %s after %s', async (panel, state) => {
    linkedOwners();
    const thread = { ...card, panel };
    const app = new AgentSessionService();
    const stop = app.start();
    const { session, detach } = openSession(app, thread);
    const transport = panel === 'agent'
      ? vi.spyOn(AIService.prototype, 'chat').mockResolvedValue({ content: 'Retried reply' })
      : vi.spyOn(AIService.prototype, 'askAIWithConversation').mockResolvedValue({ content: 'Retried reply' });
    transport.mockRejectedValueOnce(new AIError('First request failed', 'unknown'));
    const question = 'Question from the old conversation';
    const current = state === 'unchanged';
    const read = async () => (await chatHistoryService.loadTail(thread)).messages.map(message => message.content);
    try {
      await storage.notify();
      await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
      await session.submit({ ...inputs, createHost: host }, question);
      expect(transport).toHaveBeenCalledOnce();
      expect((await chatRunRepository.get(thread))?.status).toBe('failed');
      expect(await read()).toEqual([question]);
      transport.mockClear();

      if (!current) await new AgentSessionService().open(thread).clear(true);
      const replacement = ['New conversation question', 'New conversation answer'];
      if (state === 'new exchange') {
        const run = (await chatRunRepository.start(thread, { ...source(thread, 'new-user'), content: replacement[0] }, {}))!;
        await chatRunRepository.checkpoint(run, { status: 'completed', leaseUntil: undefined }, [
          { ...source(thread, 'new-reply'), role: 'assistant', seq: 2, content: replacement[1] },
        ]);
      }
      expect(session.getSnapshot().chatHistory.map(message => message.content)).toEqual([question]);
      expect(await session.submit({ ...inputs, createHost: host }, '', { regenerate: true })).toBe(current);
      expect(transport).toHaveBeenCalledTimes(current ? 1 : 0);
      const expected = current ? [question, 'Retried reply'] : state === 'cleared' ? [] : replacement;
      expect(await read()).toEqual(expected);
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.map(message => message.content)).toEqual(expected));
    } finally {
      detach();
      stop();
    }
  });

  it.each([true, false])('uses the durable replacement and sections selected at Send (queued: %s)', async (queued) => {
    linkedOwners();
    const app = new AgentSessionService();
    const thread = { ...card, panel: 'orion' } as const;
    const { session, detach } = openSession(app, thread);
    await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
    const inference = vi.spyOn(AIService.prototype, 'askAIWithConversation').mockResolvedValue({ content: 'Reply' });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const replacement = storage.transaction('rw', [], async () => {
      await blocked;
      await chatRunRepository.invalidateOwnerInTransaction('character', card.ownerId);
      await storage.updateCharacter(card.ownerId, { data: { spec: { ...cardSpec, description: 'Restored', scenario: 'Later selection' } } });
      await storage.characterCustomContext.put({
        characterId: card.ownerId, content: 'Saved notes', charLength: 11, enabled: false, updatedAt: 'saved',
      });
    });
    try {
      if (!queued) { release(); await replacement; }
      const selection = ['description'];
      const submitted = session.submit({
        ...inputs, readOrionContext: async () => ['Description:\nOriginal'],
        orionContext: { sectionIds: selection, customContextIncluded: true },
      }, 'Read the selected section');
      selection.splice(0, 1, 'scenario');
      release();
      await replacement;
      expect(await submitted).toBe(true);
      expect((await chatRunRepository.get(thread))?.ownerBase?.updatedAt).toBe('saved');
      expect(inference.mock.calls[0]?.[1]).toEqual(['Description:\nRestored']);
    } finally {
      detach();
    }
  });

  it('omits custom context disabled in another tab before Send despite the panel selection', async () => {
    linkedOwners();
    await customContextService.save(card.ownerId, { content: 'Private notes', enabled: true });
    const metadata = await customContextService.getMeta(card.ownerId);
    const { session, detach } = openSession(new AgentSessionService(), { ...card, panel: 'orion' });
    const inference = vi.spyOn(AIService.prototype, 'askAIWithConversation').mockResolvedValue({ content: 'Reply' });
    try {
      await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
      expect(await customContextService.setEnabled(card.ownerId, false)).toBe(true);
      expect(await customContextService.getContent(card.ownerId)).toBe('Private notes');
      expect(await session.submit({
        ...inputs, orionContext: { sectionIds: ['description'], customContextIncluded: metadata.enabled },
      }, 'Read the selected section')).toBe(true);
      expect(inference.mock.calls[0]?.[1]).toEqual(['Description:\nOriginal']);
    } finally {
      detach();
    }
  });

  it('prevents Orion inference if the durable owner changes after acceptance', async () => {
    linkedOwners();
    const thread = { ...card, panel: 'orion' } as const;
    const { session, detach } = openSession(new AgentSessionService(), thread);
    const inference = vi.spyOn(AIService.prototype, 'askAIWithConversation');
    await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
    const submitted = session.submit({
      ...inputs, orionContext: { sectionIds: ['description'], customContextIncluded: false },
    }, 'Read the selected section');
    await vi.waitFor(() => expect(session.getSnapshot().run?.status).toBe('running'));
    await storage.updateCharacter(card.ownerId, { data: { spec: { ...cardSpec, description: 'Later edit' } } });
    await submitted;
    expect(inference).not.toHaveBeenCalled();
    expect(session.getSnapshot().error).toMatch(/changed before Orion/);
    detach();
  });

  it('detaches and reopens two card runs while a lorebook and Orion run independently', async () => {
    const app = new AgentSessionService();
    const threads: ChatRunThread[] = [
      card, { ...card, ownerId: 'Card B' }, { ...card, ownerType: 'lorebook', ownerId: 'Book' },
      { ...card, panel: 'orion' }, { ...card, ownerId: 'Card C' },
    ];
    threads.forEach((thread) => storage.owners.add(thread.ownerId));
    linkedOwners();
    const pending = new Map<string, () => void>();
    const chunks = new Map<string, (chunk: { content: string }) => void>();
    vi.spyOn(AIService.prototype, 'chat').mockImplementation(async (messages, _context, onChunk) => {
      const question = String(messages.at(-1)?.content);
      if (onChunk) chunks.set(question, onChunk);
      return new Promise((resolve) => pending.set(question, () => resolve({ content: `Reply to ${question}` })));
    });
    vi.spyOn(AIService.prototype, 'askAIWithConversation').mockImplementation(async (question, context) => {
      expect(context).toEqual(['Description:\nOriginal']);
      return new Promise((resolve) => pending.set(question, () => resolve({ content: 'Orion reply' })));
    });
    const sessions = threads.map((thread) => openSession(app, thread));
    await vi.waitFor(() => expect(sessions.every(({ session }) => !session.getSnapshot().isHydrating)).toBe(true));
    const active = sessions.slice(0, 4).map(({ session }, index) => session.submit({
      ...inputs, createHost: host,
      orionContext: index === 3 ? { sectionIds: ['description'], customContextIncluded: false } : undefined,
    }, `Send ${index}`));
    await vi.waitFor(() => expect(pending.size).toBe(4));
    active.push(sessions[4].session.submit({ ...inputs, createHost: host }, 'Send 4'));
    await vi.waitFor(async () => expect((await chatRunRepository.get(threads[4]))?.status).toBe('queued'));
    expect(await sessions[0].session.submit({ ...inputs, createHost: host }, 'Overlap')).toBe(false);
    sessions[0].detach();
    sessions[1].detach();
    const reopened = openSession(app, threads[0]);
    expect(reopened.session).toBe(sessions[0].session);
    expect(reopened.session.getSnapshot().isProcessing).toBe(true);
    for (const complete of pending.values()) complete();
    await vi.waitFor(() => expect(pending.has('Send 4')).toBe(true));
    pending.get('Send 4')?.();
    await Promise.all(active);
    expect((await chatHistoryService.loadTail(threads[1])).messages.at(-1)?.content).toBe('Reply to Send 1');
    expect((await chatHistoryService.loadTail(threads[3])).messages.at(-1)?.content).toBe('Orion reply');
    expect(reopened.session.getSnapshot().chatHistory.at(-1)?.content).toBe('Reply to Send 0');
    const followUp = reopened.session.submit({ ...inputs, createHost: host }, 'Follow-up');
    await vi.waitFor(() => expect(chunks.has('Follow-up')).toBe(true));
    chunks.get('Send 0')?.({ content: 'Late chunk' });
    chunks.get('Follow-up')?.({ content: 'Current draft' });
    await vi.waitFor(() => expect(reopened.session.getSnapshot().streamingContent).toBe('Current draft'));
    pending.get('Follow-up')?.();
    await followUp;
    sessions.forEach(({ detach }) => detach());
    reopened.detach();
  });

  it.each([false, true])('refreshes the review after rejecting a stale action with Apply %s', async (apply) => {
    storage.owners.add(card.ownerId);
    const app = new AgentSessionService();
    const remote = new ChatRunRepository();
    const { session, detach } = openSession(app, card);
    const book = createEmptyCharacterBook('Book');
    const review: ChatReview = { kind: 'lorebook', payload: { originalBook: book, proposedBook: { ...book, description: 'First draft' } } };
    const first = (await remote.start(card, source(), {}))!;
    const displayed = await remote.checkpoint(first, { status: 'needs_review', review, leaseUntil: undefined });
    session.receive(displayed);
    await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
    await remote.checkpoint((await remote.claimReview(card, displayed))!, { status: 'completed', review: undefined, leaseUntil: undefined });
    const next = (await remote.start(card, source(card, 'next'), {}))!;
    const current = await remote.checkpoint(next, { status: 'needs_review', review, leaseUntil: undefined });

    expect(await session.resolveReview(displayed, apply ? defaultDecisions(reviewChanges(review)) : null)).toBe(false);
    expect(session.getSnapshot().run).toMatchObject({ id: current.id, sequence: current.sequence });
    expect(await remote.get(card)).toEqual(current);
    detach();
  });

  it('rejects stale Stop from a displayed run while its successor is executing locally', async () => {
    storage.owners.add(card.ownerId);
    const previous = (await chatRunRepository.start(card, source(), {}))!;
    await chatRunRepository.checkpoint(previous, { status: 'completed', leaseUntil: undefined });
    const app = new AgentSessionService();
    const { session, detach } = openSession(app, card);
    let finish!: () => void;
    vi.spyOn(AIService.prototype, 'chat').mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ content: 'Successor' });
    }));
    const abort = vi.spyOn(AIService.prototype, 'abort');
    await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
    const submitted = session.submit({ ...inputs, createHost: host }, 'Next');
    await vi.waitFor(() => expect(finish).toBeDefined());
    await app.stop(previous);
    expect(abort).not.toHaveBeenCalled();
    expect(await chatRunRepository.get(card)).toMatchObject({ status: 'running' });
    finish();
    await submitted;
    detach();
  });

  it('reads the terminal transcript when its journal event arrives during an older read', async () => {
    storage.owners.add(card.ownerId);
    const local = new AgentSessionService();
    const remote = new ChatRunRepository();
    const { session, detach } = openSession(local, card);
    await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
    const run = (await remote.start(card, source(), {}))!;
    const loadTail = chatHistoryService.loadTail.bind(chatHistoryService);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.spyOn(chatHistoryService, 'loadTail').mockImplementationOnce(async (thread) => {
      const page = await loadTail(thread);
      await blocked;
      return page;
    });
    session.receive(run);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    const completed = await remote.checkpoint(run, { status: 'completed', leaseUntil: undefined }, [
      { ...source(), id: 'terminal', seq: 2, role: 'assistant', content: 'Terminal reply' },
    ]);
    session.receive(completed);
    release();
    await vi.waitFor(() => expect(session.getSnapshot().chatHistory.at(-1)?.content).toBe('Terminal reply'));
    expect(read).toHaveBeenCalledTimes(2);
    detach();
  });

  it('refreshes a remote reply-only truncation even when its journal row does not change', async () => {
    storage.owners.add(card.ownerId);
    const remote = new ChatRunRepository();
    const run = (await remote.start(card, source(), {}))!;
    const reply = { ...source(), id: 'reply', role: 'assistant' as const, seq: 2, content: 'Deleted reply' };
    const completed = await remote.checkpoint(run, { status: 'completed', leaseUntil: undefined }, [reply]);
    const app = new AgentSessionService();
    const stop = app.start();
    const { session, detach } = openSession(app, card);
    try {
      await storage.notify();
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.map(({ id }) => id)).toEqual(['source', 'reply']));
      expect(await remote.truncate(card, reply.id, reply.seq)).toBe(true);
      expect(await remote.get(card)).toEqual(completed);
      await storage.notify();
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.map(({ id }) => id)).toEqual(['source']));
    } finally {
      detach();
      stop();
    }
  });

  it.each([true, false])('discards an older page after remote New chat (notification arrived: %s)', async (notified) => {
    storage.owners.add(card.ownerId);
    const remote = new ChatRunRepository();
    const run = (await remote.start(card, source(), {}))!;
    await remote.checkpoint(run, { status: 'completed', leaseUntil: undefined }, Array.from({ length: 80 }, (_, index) => ({
      ...source(), id: `row-${index}`, seq: index + 2,
    })));
    const app = new AgentSessionService();
    const stop = app.start();
    const { session, detach } = openSession(app, card);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    try {
      await storage.notify();
      await vi.waitFor(() => expect(session.getSnapshot().hasOlderMessages).toBe(true));
      const loadBefore = chatHistoryService.loadBefore.bind(chatHistoryService);
      const read = vi.spyOn(chatHistoryService, 'loadBefore').mockImplementationOnce(async (...args) => {
        const page = await loadBefore(...args);
        expect(page.messages.map(({ id }) => id)).toEqual(['source']);
        await blocked;
        return page;
      });
      const pending = session.handleLoadOlder();
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      await remote.clear(card, true, await remote.invalidate(card, true));
      if (notified) {
        await storage.notify();
        await vi.waitFor(() => expect(session.getSnapshot().chatHistory).toEqual([]));
      }
      release();
      await pending;
      expect(session.getSnapshot().chatHistory.some(({ id }) => id === 'source')).toBe(false);
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory).toEqual([]));
      expect(session.getSnapshot().hasOlderMessages).toBe(false);
    } finally {
      release();
      detach();
      stop();
    }
  });

  it('refreshes the displayed tail when remote New chat and Send commit before paging without notification', async () => {
    storage.owners.add(card.ownerId);
    const remote = new ChatRunRepository();
    const run = (await remote.start(card, source(), {}))!;
    await remote.checkpoint(run, { status: 'completed', leaseUntil: undefined }, Array.from({ length: 80 }, (_, index) => ({
      ...source(), id: `row-${index}`, seq: index + 2,
    })));
    const app = new AgentSessionService();
    const stop = app.start();
    const { session, detach } = openSession(app, card);
    try {
      await storage.notify();
      await vi.waitFor(() => expect(session.getSnapshot().hasOlderMessages).toBe(true));
      expect(session.getSnapshot().chatHistory[0]?.id).toBe('row-0');
      await remote.clear(card, true, await remote.invalidate(card, true));
      expect(await remote.start(card, { ...source(card, 'replacement'), content: 'Fresh message' }, {})).toBeDefined();
      await session.handleLoadOlder();
      const ids = session.getSnapshot().chatHistory.map(({ id }) => id);
      if (ids.includes('replacement')) expect(ids).toEqual(['replacement']);
      await vi.waitFor(() => expect(session.getSnapshot().chatHistory.map(({ id }) => id)).toEqual(['replacement']));
      expect(session.getSnapshot().hasOlderMessages).toBe(false);
    } finally {
      detach();
      stop();
    }
  });

  it('preserves completed tools and partial speech on Stop after the view detaches', async () => {
    const app = new AgentSessionService();
    storage.owners.add(card.ownerId);
    const { session, detach } = openSession(app, card);
    let cancel: (() => void) | undefined;
    vi.spyOn(AIService.prototype, 'chat')
      .mockResolvedValueOnce({ content: '', toolCalls: [{ id: 'call_1', name: 'update_field', arguments: '{"id":"description","content":"Draft"}' }] })
      .mockImplementation(async (_messages, _context, onChunk) => {
        onChunk?.({ content: 'Partial speech' });
        return new Promise((_, reject) => { cancel = () => reject(new AIError('Request was cancelled', 'unknown')); });
      });
    vi.spyOn(AIService.prototype, 'abort').mockImplementation(() => cancel?.());
    await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
    const run = session.submit({ ...inputs, createHost: host }, 'Update description');
    await vi.waitFor(() => expect(cancel).toBeDefined());
    const beforeStop = (await chatHistoryService.loadTail(card)).messages;
    expect(beforeStop.at(-1)?.toolEvents?.[0].toolName).toBe('update_field');
    detach();
    await app.stop((await chatRunRepository.get(card))!);
    await run;
    const saved = (await chatHistoryService.loadTail(card)).messages;
    expect(saved.at(-1)?.content).toBe('Partial speech');
    expect((await chatRunRepository.get(card))?.status).toBe('completed');
  });
});

it.each(['editor', 'agent', 'queued rename'] as const)('preserves the intended vault label after a linked %s edit', async writer => {
  storage.reset();
  const name = 'vault-lorebook-legacy.zip';
  const bytes = Uint8Array.from(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
  const loaded = await vaultRestoreService.loadPreview(new File([bytes], name));
  expect(await vaultRestoreService.restore(loaded)).toMatchObject({ lorebooksImported: 1, errors: [] });
  const restored = (await storage.getLorebook('imported-book'))!;
  const internal = 'Internal setting title';
  const label = 'Vault shelf label';
  const embedded = cloneBookForEmbed(restored);
  const owner = { id: card.ownerId, name: cardSpec.name, createdAt: 'created', updatedAt: 'initial',
    data: { spec: cardSpec, characterBook: embedded, extensions: {} } } as Character;
  storage.cards.set(card.ownerId, owner);
  storage.links.set(card.ownerId, restored.id);
  bindCharacterDatabaseToStorage({ vault: true });
  const title = writer === 'queued rename' ? 'Renamed book' : internal;
  const changed = { ...embedded, name: title, entries: embedded.entries.map(row => ({ ...row, content: 'Entry edited on linked card' })) };
  if (writer !== 'agent') {
    if (writer === 'queued rename') {
      await lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, { data: { characterBook: { ...embedded, name: title } } });
    }
    const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, { data: { characterBook: changed } });
    expect((await lorebookAttachmentService.syncSavedEmbedded(sync)).pushedToVault).toBe(true);
  } else {
    const run = (await chatRunRepository.start(card, source(card), {}))!;
    const review: ChatReview = {
      kind: 'character', payload: { originalSpec: cardSpec, proposedSpec: cardSpec, originalBook: embedded, proposedBook: changed },
    };
    expect(await saveOwnerReview(run, review, defaultDecisions(reviewChanges(review)), { book: embedded, spec: cardSpec }))
      .toMatchObject({ conflicts: false });
  }
  const saved = (await storage.getLorebook(restored.id))!;
  expect(saved.book.entries[0].content).toBe('Entry edited on linked card');
  const archived = await characterExportService.exportVaultAsZip([], [saved]);
  const zip = await JSZip.loadAsync(await archived.blob!.arrayBuffer());
  const [file] = zip.file(/^lorebooks\/.*\.json$/);
  const vaultLabel = writer === 'queued rename' ? title : label;
  expect.soft([saved.name, saved.book.name]).toEqual([vaultLabel, title]);
  expect(JSON.parse(await file.async('string'))).toMatchObject({
    characterVaultName: vaultLabel, originalData: { name: title },
  });
});

it.each(['none', 'before queue', 'after queue'] as const)('propagates a queued body edit with a label-only rename %s', async ordering => {
  const fixture = 'vault-lorebook-legacy.zip';
  const bytes = Uint8Array.from(readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url)));
  expect(await vaultRestoreService.restore(await vaultRestoreService.loadPreview(new File([bytes], fixture))))
    .toMatchObject({ lorebooksImported: 1, errors: [] });
  const vault = (await storage.getLorebook('imported-book'))!;
  const embedded = cloneBookForEmbed(vault);
  const owner = { id: card.ownerId, name: cardSpec.name, createdAt: 'created', updatedAt: 'initial',
    data: { spec: cardSpec, characterBook: embedded, extensions: {} } } as Character;
  storage.cards.set(owner.id, owner);
  storage.links.set(owner.id, vault.id);
  bindCharacterDatabaseToStorage({ vault: true });
  const changed = { ...embedded, entries: embedded.entries.map(row => ({ ...row, content: 'Concurrent linked draft' })) };
  const rename = async () => {
    const staged = await lorebookAttachmentService.stageVaultCopy(vault.id, {},
      { revision: vault, label: { before: vault.name, after: embedded.name! } });
    expect(staged.lorebook.name).toBe(embedded.name);
    expect(staged.lorebook.book).toEqual(vault.book);
    expect(staged.lorebook.updatedAt).not.toBe(vault.updatedAt);
    await lorebookAttachmentService.writeDeferredVaultCopy(staged);
  };
  if (ordering === 'before queue') await rename();
  const { sync } = await lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, { data: { characterBook: changed } });
  if (ordering === 'after queue') await rename();

  const pushed = await lorebookAttachmentService.syncSavedEmbedded(sync);
  const reread = (await storage.getLorebook(vault.id))!;
  expect((await storage.getCharacter(owner.id))!.data.characterBook!.entries[0].content).toBe('Concurrent linked draft');
  const label = ordering === 'none' ? vault.name : embedded.name;
  expect(reread.name).toBe(label);
  expect.soft((await storage.getCharacterLorebookAttachments(owner.id)).synchronization?.conflict).toBe(false);
  expect.soft(pushed.pushedToVault).toBe(true);
  expect(reread.book.entries[0].content).toBe('Concurrent linked draft');
  const archive = await characterExportService.exportVaultAsZip([], [reread]);
  const zip = await JSZip.loadAsync(await archive.blob!.arrayBuffer());
  const [entry] = zip.file(/^lorebooks\/.*\.json$/);
  expect(JSON.parse(await entry.async('string'))).toMatchObject({
    characterVaultName: label, originalData: { name: embedded.name },
  });
});

it.each(['saved', 'draft'] as const)('resolving row A preserves the verified row B merge (%s)', async choice => {
  const { embedded } = linkedOwners();
  const character = storage.cards.get(card.ownerId)!;
  const initial: CharacterBook = { ...embedded, entries: ['Alpha original', 'Beta original'].map((content, id) => ({
    id, entryIdentity: `body-${id}`, keys: [], content, enabled: true, extensions: {},
  })) };
  const owner = { ...character, id: `mixed-bodies-${choice}`, data: { ...character.data, characterBook: initial } };
  storage.cards.set(owner.id, owner);
  bindCharacterDatabaseToStorage({ vault: true });
  const attachment = lorebookAttachmentIdentity(await storage.getCharacterLorebookAttachments(owner.id));
  const base = captureEmbeddedDraftBase(owner, attachment);
  const revision = cardBodyRevision(owner.id, owner);
  const [, second] = initial.entries;
  const remotePrefix = 'Verified prefix. ';
  const suffix = ' + local suffix';
  const remote = { ...initial, entries: [
    { ...initial.entries[0], content: 'Untracked remote body' },
    { ...second, content: remotePrefix + second.content },
  ] };
  const remoteEdit = diffEmbeddedBook(initial, remote, new Map([[second.id, ChangeSet.of({ from: 0, insert: remotePrefix }, second.content.length)]]))!;
  const save = (book: CharacterBook, draft: ReturnType<typeof captureEmbeddedDraftBase>) =>
    lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, { data: { characterBook: book } }, draft);
  await save(remote, { ...base, edits: [remoteEdit] });

  const local = { ...initial, entries: initial.entries.map(row => ({ ...row, content: row.content + suffix })) };
  const localChanges = new Map(initial.entries.map(row => [
    row.id, ChangeSet.of({ from: row.content.length, insert: suffix }, row.content.length),
  ]));
  const firstLocal = { ...initial, entries: [local.entries[0], second] };
  const localEdits = [diffEmbeddedBook(initial, firstLocal, localChanges)!, diffEmbeddedBook(firstLocal, local, localChanges)!];
  for (const { entries: [entry] } of localEdits) {
    entry.bodyDraft = { base: revision, row: entry.before[0], wasSaved: true, queued: [] };
  }

  const conflict = await save(local, { ...base, edits: localEdits }).catch(error => error as EmbeddedDraftConflict);
  expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
  if (!(conflict instanceof EmbeddedDraftConflict)) throw new Error('Expected an embedded conflict');
  expect(conflict.review?.manualBodyConflicts?.map(item => item.row.id)).toEqual([0]);
  expect(conflict.savedChoice?.entries[1].content).toBe(remotePrefix + second.content + suffix);
  const picked = choice === 'saved' ? conflict.savedChoice : conflict.draftChoice?.book;
  expect(picked).toBeDefined();
  await save(picked!, conflict.resolutionBase(choice));
  const durable = (await storage.getCharacter(owner.id))!.data.characterBook!;
  expect(durable.entries[0].content).toBe(choice === 'saved' ? remote.entries[0].content : local.entries[0].content);
  expect(durable.entries[1].content).toBe(remotePrefix + second.content + suffix);
});

it.each(['label while pending', 'label after copying', 'no label', 'body changes and reverts'] as const)('vault-to-card delivery with %s', async (timing) => {
  const fixture = 'vault-lorebook-legacy.zip';
  const bytes = Uint8Array.from(readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url)));
  expect(await vaultRestoreService.restore(await vaultRestoreService.loadPreview(new File([bytes], fixture))))
    .toMatchObject({ lorebooksImported: 1, errors: [] });
  const vault = (await storage.getLorebook('imported-book'))!;
  const embedded = cloneBookForEmbed(vault);
  expect(vault.name).not.toBe(embedded.name);
  const owner = { id: card.ownerId, name: cardSpec.name, createdAt: 'created', updatedAt: 'initial',
    data: { spec: cardSpec, characterBook: embedded, extensions: {} } } as Character;
  storage.cards.set(owner.id, owner);
  storage.links.set(owner.id, vault.id);
  bindCharacterDatabaseToStorage({ vault: true });

  const changed = { ...vault.book, entries: vault.book.entries.map(row => ({ ...row, content: 'Edited in vault' })) };
  const bodyCopy = await lorebookAttachmentService.stageVaultCopy(vault.id, {},
    { revision: vault, change: diffEmbeddedBook(vault.book, changed)! });
  expect(bodyCopy.destinations.has(owner.id)).toBe(true);
  const rename = async () => {
    const beforeRename = (await storage.getLorebook(vault.id))!;
    const labelCopy = await lorebookAttachmentService.stageVaultCopy(vault.id, {},
      { revision: bodyCopy.lorebook, label: { before: vault.name, after: embedded.name! } });
    expect(labelCopy.lorebook.updatedAt).not.toBe(beforeRename.updatedAt);
    expect(labelCopy.lorebook.book).toEqual(beforeRename.book);
    expect(labelCopy.lorebook.name).toBe(embedded.name);
    return labelCopy;
  };
  if (timing === 'label while pending') {
    const labelCopy = await rename();
    expect(labelCopy.destinations.size).toBe(0);
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(bodyCopy)).toEqual({ copied: 1, conflicts: [] });
  } else if (timing === 'body changes and reverts') {
    await rename();
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...changed, entries: vault.book.entries } });
    const latestCopy = await lorebookAttachmentService.stageVaultCopy(vault.id, { book: changed });
    expect(latestCopy.lorebook.book).toEqual(bodyCopy.lorebook.book);
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(bodyCopy)).toEqual({ copied: 0, conflicts: [] });
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(latestCopy)).toEqual({ copied: 1, conflicts: [] });
  } else {
    expect(await lorebookAttachmentService.writeDeferredVaultCopy(bodyCopy)).toEqual({ copied: 1, conflicts: [] });
    if (timing === 'label after copying') await lorebookAttachmentService.writeDeferredVaultCopy(await rename());
  }
  expect((await storage.getLorebook(vault.id))?.book.entries[0].content).toBe('Edited in vault');
  expect((await storage.getCharacterLorebookAttachments(owner.id)).synchronization?.conflict).toBe(false);
  expect((await storage.getCharacter(owner.id))?.data.characterBook?.entries[0].content).toBe('Edited in vault');
});

describe('embedded lorebook conflict resolution', () => {
  function setup(scenario: string) {
    const { embedded } = linkedOwners();
    const initial = { ...embedded, entries: ['Alpha original', 'Beta original'].map((content, id) => ({
      id, entryIdentity: `initial-${id}`, keys: [`key-${id}`], content, enabled: true, extensions: {},
    })) };
    const character = storage.cards.get(card.ownerId)!;
    const owner = { ...character, id: `reviewed-${scenario}`, data: { ...character.data, characterBook: initial } };
    storage.cards.set(owner.id, owner);
    bindCharacterDatabaseToStorage({ vault: true });
    const base = captureEmbeddedDraftBase(owner, undefined);
    const revision = cardBodyRevision(owner.id, owner);
    const save = (characterBook: CharacterBook, draft?: ReturnType<typeof captureEmbeddedDraftBase>) =>
      lorebookAttachmentService.saveCharacterForLinkedSync(owner.id, { data: { characterBook } }, draft);
    const row = (book: CharacterBook, id: number, value: Partial<CharacterBook['entries'][number]>) => ({
      ...book, entries: book.entries.map(entry => entry.id === id ? { ...entry, ...value } : entry),
    });
    return { initial, owner, base, revision, save, row };
  }

  it.each([
    ['no conflict', false, true], ['saved', false, true], ['draft', false, true],
    ['saved', true, true], ['draft', true, true], ['draft', false, false],
  ] as const)('a prior choice tracks exact body ranges (%s, overlap: %s, draft token: %s)', async (choice, overlapping, trackedDraft) => {
    const { initial, owner, base, revision, save, row } = setup(`${choice}-${overlapping}-${trackedDraft}`);
    const [a] = initial.entries;
    const editedKeys = row(initial, 1, { keys: ['local-key'] });
    const suffix = ' + exact suffix';
    const editedBody = overlapping ? 'Changed original' : a.content + suffix;
    const edited = row(editedKeys, a.id, { content: editedBody });
    const keyEdit = diffEmbeddedBook(initial, editedKeys)!;
    const ranges = ChangeSet.of(overlapping
      ? { from: 0, to: 5, insert: 'Changed' }
      : { from: a.content.length, insert: suffix }, a.content.length);
    const bodyEdit = diffEmbeddedBook(editedKeys, edited, new Map([[a.id, ranges]]))!;
    if (trackedDraft) {
      bodyEdit.entries[0].bodyChange = { changes: ranges, token: Symbol(), base: revision };
      bodyEdit.entries[0].bodyDraft = { base: revision, row: a, wasSaved: true, queued: [] };
    }

    if (choice !== 'no conflict') await save(row(initial, 1, { keys: ['remote-key'] }));
    const attempt = save(edited, { ...base, edits: [keyEdit, bodyEdit] });
    if (choice === 'no conflict') await attempt;
    else {
      const conflict = await attempt.catch(error => error);
      expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
      const choiceBook = choice === 'saved' ? conflict.savedChoice : conflict.draftChoice.book;
      await save(choiceBook, conflict.resolutionBase(choice));
    }
    const saved = (await storage.getCharacter(owner.id))!;
    expect(saved.data.characterBook?.entries[0].content).toBe(editedBody);

    const accepted = row(initial, a.id, { content: 'Expanded original' });
    const acceptEdit = diffEmbeddedBook(initial, accepted)!;
    acceptEdit.entries[0].bodyAcceptance = {
      base: revision, row: a, wasSaved: true, queued: [],
      from: 0, to: 5, text: 'Alpha', insert: 'Expanded',
    };
    const acceptance = save(accepted, { ...base, edits: [acceptEdit] });
    if (overlapping) {
      await expect(acceptance).rejects.toBeInstanceOf(BodyAcceptanceExpired);
      expect((await storage.getCharacter(owner.id))?.data.characterBook?.entries[0].content).toBe(editedBody);
    } else {
      expect((await acceptance).saved.data.characterBook?.entries[0].content).toBe('Expanded original' + suffix);
    }
  });

  it.each(['saved', 'draft', 'no duplicate'] as const)('an unrelated duplicate survives either manual review choice (%s)', async choice => {
    const { initial, owner, base, revision, save, row } = setup('duplicate-' + choice);
    const [a, b] = initial.entries;
    const duplicate = { ...b, id: 2, entryIdentity: 'duplicate', keys: ['copied'] };
    const withDuplicate = { ...initial, entries: [...initial.entries, duplicate] };
    const duplicateEdit = diffEmbeddedBook(initial, withDuplicate)!;
    duplicateEdit.confirmedEntry = b;
    duplicateEdit.duplicate = { id: duplicate.id };
    const beforeBody = choice === 'no duplicate' ? initial : withDuplicate;
    const local = row(beforeBody, a.id, { content: 'Local draft' });
    const bodyEdit = diffEmbeddedBook(beforeBody, local)!;
    bodyEdit.entries[0].bodyDraft = { base: revision, row: a, wasSaved: true, queued: [] };
    await save(row(initial, a.id, { content: 'Separate saved body' }));
    const attempt = save(local, { ...base, edits: choice === 'no duplicate' ? [bodyEdit] : [duplicateEdit, bodyEdit] });
    const conflict = await attempt.catch(error => error);
    expect(conflict).toBeInstanceOf(EmbeddedDraftConflict);
    expect(conflict.review.manualBodyConflicts.map(({ row }: { row: { id: number } }) => row.id)).toEqual([a.id]);
    const pick = choice === 'draft' ? conflict.draftChoice.book : conflict.savedChoice;
    if (choice !== 'no duplicate') expect(pick.entries[2]).toEqual(duplicate);
    await save(pick, conflict.resolutionBase(choice === 'draft' ? 'draft' : 'saved'));
    const durable = (await storage.getCharacter(owner.id))!.data.characterBook!;
    expect(durable.entries[0].content).toBe(choice === 'draft' ? 'Local draft' : 'Separate saved body');
    expect(durable.entries[2]).toEqual(choice === 'no duplicate' ? undefined : duplicate);
  });
});

it.each([
  ['character', 'same row'],
  ['lorebook', 'same row'],
  ['character', 'other row'],
  ['lorebook', 'other row'],
] as const)('preserves an independent key edit through a staged %s Agent body update (%s)', async (ownerType, changedRow) => {
  const { embedded, vault } = linkedOwners();
  storage.links.clear();
  const thread = ownerType === 'character' ? card : { ownerId: vault.id, ownerType, panel: 'agent' } as const;
  const spec = ownerType === 'character' ? cardSpec : undefined;
  const first = { id: 0, entryIdentity: 'harbor-row', keys: ['harbor'], secondary_keys: ['old key'], content: 'Old port',
    enabled: true, extensions: {} };
  const second = { ...first, id: 1, entryIdentity: 'forest-row', keys: ['forest'] };
  const initial = { ...embedded, entries: [first, second] };
  const save = async (book: CharacterBook) => {
    if (ownerType === 'lorebook') await lorebookAttachmentService.stageVaultCopy(vault.id, { book });
    else await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: book } });
  };
  const read = async () => ownerType === 'lorebook' ? (await storage.getLorebook(vault.id))!.book
    : (await storage.getCharacter(card.ownerId))!.data.characterBook!;
  await save(initial);
  const app = new AgentSessionService();
  const { session, detach } = openSession(app, thread);
  try {
    vi.spyOn(customContextService, 'getEnabledContent').mockResolvedValue(null);
    vi.spyOn(AIService.prototype, 'chat')
      .mockResolvedValueOnce({ content: '', toolCalls: [
        { id: 'call_1', name: 'update_entry', arguments: '{"id":0,"content":"Agent body"}' },
      ] })
      .mockResolvedValueOnce({ content: '' });
    await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
    expect(await session.submit({ ...inputs, requireReview: true }, 'Update the harbor body')).toBe(true);
    const run = (await chatRunRepository.get(thread))!;
    expect(run.status).toBe('needs_review');
    const changedId = changedRow === 'same row' ? 0 : 1;
    await save({ ...initial, entries: initial.entries.map(row =>
      row.id === changedId ? { ...row, secondary_keys: ['new key'] } : row) });
    const displayed = await read();
    const changes = reviewAgainstLatest(run.review!, displayed, spec);
    const decisions = defaultDecisions(changes);
    expect(decisions).toEqual({ 'entry-updated:0': { approved: true } });
    expect(changes[0]).toMatchObject({ beforeContent: 'Old port', afterContent: 'Agent body', settings: [] });
    expect(await session.resolveReview(run, decisions, { book: displayed, spec })).toBe(true);
    const saved = await read();
    expect(saved.entries[0]).toMatchObject({ content: 'Agent body', entryIdentity: first.entryIdentity });
    expect(saved.entries[changedId].secondary_keys).toEqual(['new key']);
  } finally {
    detach();
  }
});

it.each(['same settings group', 'separate entry'] as const)(
  'keeps an independent book editor change through a staged settings tool (%s)', async where => {
    const { embedded, vault } = linkedOwners();
    storage.links.clear();
    const thread = { ownerId: vault.id, ownerType: 'lorebook', panel: 'agent' } as const;
    const entry = { id: 0, entryIdentity: 'row', keys: ['harbor'], content: 'Harbor body', enabled: true, extensions: {} };
    const initial = { ...embedded, description: 'Original description', scan_depth: 2, entries: [entry] };
    await lorebookAttachmentService.stageVaultCopy(vault.id, { book: initial });
    const app = new AgentSessionService();
    const { session, detach } = openSession(app, thread);
    try {
      vi.spyOn(customContextService, 'getEnabledContent').mockResolvedValue(null);
      vi.spyOn(AIService.prototype, 'chat')
        .mockResolvedValueOnce({ content: '', toolCalls: [
          { id: 'call_1', name: 'update_book_settings', arguments: '{"description":"Agent description"}' },
        ] })
        .mockResolvedValueOnce({ content: 'Description complete.' });
      await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
      expect(await session.submit({ ...inputs, requireReview: true }, 'Revise the book description')).toBe(true);
      const run = (await chatRunRepository.get(thread))!;
      expect(run.status).toBe('needs_review');
      const changed = where === 'same settings group' ? { ...initial, scan_depth: 7 }
        : { ...initial, entries: [{ ...entry, content: 'Edited body' }] };
      await lorebookAttachmentService.stageVaultCopy(vault.id, { book: changed });
      const shown = (await storage.getLorebook(vault.id))!.book;
      const changes = reviewAgainstLatest(run.review!, shown);
      expect(changes[0]).toMatchObject({ summary: ['description: Original description → Agent description'] });
      const decisions = defaultDecisions(changes);
      expect(decisions).toEqual({ 'book-settings': { approved: true } });
      expect(await session.resolveReview(run, decisions, { book: shown })).toBe(true);
      const saved = (await storage.getLorebook(vault.id))!.book;
      expect(saved.description).toBe('Agent description');
      if (where === 'same settings group') expect(saved.scan_depth).toBe(7);
      else expect(saved.entries[0].content).toBe('Edited body');
    } finally {
      detach();
    }
  },
);

it('requires a fresh review when an edited entry field changes after approval', async () => {
  const { embedded, vault } = linkedOwners();
  storage.links.clear();
  const thread = { ownerId: vault.id, ownerType: 'lorebook', panel: 'agent' } as const;
  const original = { id: 0, entryIdentity: 'harbor', keys: [], content: 'Old port', enabled: true, extensions: {} };
  const withContent = (content: string) => ({ ...embedded, entries: [{ ...original, content }] });
  const shown = withContent('Old port');
  await lorebookAttachmentService.stageVaultCopy(vault.id, { book: shown });
  const review: ChatReview = { kind: 'lorebook', payload: { originalBook: shown, proposedBook: withContent('Agent body') } };
  const run = (await chatRunRepository.start(thread, source(thread), {}))!;
  await lorebookAttachmentService.stageVaultCopy(vault.id, { book: withContent('New editor body') });

  const decisions = { 'entry-updated:0': { approved: true, edited: 'Chosen body', editedKeys: ['chosen key'] } };
  expect(await saveOwnerReview(run, review, decisions, { book: shown })).toEqual({ conflicts: true });
  const current = (await storage.getLorebook(vault.id))!.book;
  expect(current.entries[0].content).toBe('New editor body');
  expect(reviewAgainstLatest(review, current)[0]).toMatchObject({ beforeContent: 'New editor body', afterContent: 'Agent body' });
  expect(await saveOwnerReview(run, review, decisions, { book: current })).toMatchObject({ conflicts: false });
  expect((await storage.getLorebook(vault.id))?.book.entries[0]).toMatchObject({ content: 'Chosen body', keys: ['chosen key'] });
});

it.each([
  ['character', ['docks'], 'approve'],
  ['character', [], 'skip'],
  ['character', [], 'repair'],
  ['lorebook', ['docks'], 'approve'],
  ['lorebook', [], 'skip'],
  ['lorebook', [], 'repair'],
  ['lorebook', ['docks'], 'force empty keys'],
] as const)('preserves activation after the Agent turns off Constant in a %s while the editor saves primary keys %j (%s)', async (ownerType, editedKeys, choice) => {
  const { embedded, vault } = linkedOwners();
  storage.links.clear();
  const thread = ownerType === 'character' ? card : { ownerId: vault.id, ownerType, panel: 'agent' } as const;
  const spec = ownerType === 'character' ? cardSpec : undefined;
  const row = {
    id: 0, entryIdentity: 'harbor', name: 'Harbor', keys: ['harbor'], content: 'Original port',
    enabled: true, constant: true, extensions: {},
  };
  const initial = { ...embedded, entries: [row] };
  const save = async (book: CharacterBook) => {
    if (ownerType === 'lorebook') await lorebookAttachmentService.stageVaultCopy(vault.id, { book });
    else await lorebookAttachmentService.saveCharacterForLinkedSync(card.ownerId, { data: { characterBook: book } });
  };
  const read = async () => ownerType === 'lorebook' ? (await storage.getLorebook(vault.id))!.book
    : (await storage.getCharacter(card.ownerId))!.data.characterBook!;
  await save(initial);
  const app = new AgentSessionService();
  const { session, detach } = openSession(app, thread);
  try {
    vi.spyOn(customContextService, 'getEnabledContent').mockResolvedValue(null);
    vi.spyOn(AIService.prototype, 'chat')
      .mockResolvedValueOnce({ content: '', toolCalls: [
        { id: 'call_1', name: 'update_entry', arguments: '{"id":0,"constant":false}' },
        { id: 'call_2', name: 'add_entry', arguments: '{"name":"Forest","keys":["forest"],"content":"Other entry"}' },
      ] })
      .mockResolvedValueOnce({ content: 'Changed activation.' });
    await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
    expect(await session.submit({ ...inputs, requireReview: true }, 'Make the harbor entry conditional')).toBe(true);
    const run = (await chatRunRepository.get(thread))!;
    expect(run.status).toBe('needs_review');
    await save({ ...initial, entries: [{ ...row, keys: [...editedKeys] }] });
    const displayed = await read();
    expect(displayed.entries[0].constant).toBe(true);
    const changes = reviewAgainstLatest(run.review!, displayed, spec);
    const decisions = defaultDecisions(changes);
    expect(decisions['entry-updated:0'].approved).toBe(editedKeys.length > 0);
    if (choice === 'repair') decisions['entry-updated:0'] = { approved: true, editedKeys: ['restored key'] };
    if (choice === 'force empty keys') decisions['entry-updated:0'] = { approved: true, editedKeys: [] };
    expect(await session.resolveReview(run, decisions, { book: displayed, spec })).toBe(true);
    const [saved, independent] = (await read()).entries;
    expect(saved.keys).toEqual(choice === 'repair' ? ['restored key'] : editedKeys);
    expect(Boolean(saved.constant)).toBe(choice === 'skip' || choice === 'force empty keys');
    expect(independent.content).toBe('Other entry');
  } finally {
    detach();
  }
});

it.each([false, true])('applies an actual staged two-row rename with optional review (dependent: %s)', async dependent => {
  const { embedded, vault } = linkedOwners();
  storage.links.clear();
  const thread = { ownerId: vault.id, ownerType: 'lorebook', panel: 'agent' } as const;
  const first = { id: 0, entryIdentity: 'harbor-row', name: 'Harbor', keys: ['harbor'], content: 'Old port', enabled: true, extensions: {} };
  const second = { ...first, id: 1, entryIdentity: 'pier-row', name: 'Pier', keys: ['pier'] };
  await lorebookAttachmentService.stageVaultCopy(vault.id, { book: { ...embedded, entries: [first, second] } });
  const app = new AgentSessionService();
  const { session, detach } = openSession(app, thread);
  try {
    vi.spyOn(customContextService, 'getEnabledContent').mockResolvedValue(null);
    const finalName = dependent ? 'Pier' : 'Town';
    vi.spyOn(AIService.prototype, 'chat')
      .mockResolvedValueOnce({ content: '', toolCalls: [
        { id: 'one', name: 'update_entry', arguments: '{"id":1,"name":"Boardwalk"}' },
        { id: 'two', name: 'update_entry', arguments: JSON.stringify({ id: 0, name: finalName }) },
      ] })
      .mockResolvedValueOnce({ content: '' });
    await vi.waitFor(() => expect(session.getSnapshot().isHydrating).toBe(false));
    expect(await session.submit({ ...inputs, requireReview: false }, 'Rename both entries')).toBe(true);
    const run = (await chatRunRepository.get(thread))!;
    expect.soft(run.status).toBe('completed');
    expect((await storage.getLorebook(vault.id))?.book.entries.map(entry => entry.name)).toEqual([finalName, 'Boardwalk']);
  } finally {
    detach();
  }
});
