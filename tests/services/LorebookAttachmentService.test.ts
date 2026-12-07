import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CharacterBook, CharacterLorebookAttachments, VaultLorebook } from '../../src/db/characterTypes';

const {
  updateLorebook,
  getCharacterIdsLinkedToLorebook,
  updateCharacterEmbeddedBook,
  getCharacterLorebookAttachments,
  setCharacterLorebookAttachments,
  createLorebook,
  getLorebook,
  getCharacter,
  getChatRun,
  putAttachment,
} = vi.hoisted(() => ({
  updateLorebook: vi.fn(),
  getCharacterIdsLinkedToLorebook: vi.fn(),
  updateCharacterEmbeddedBook: vi.fn(),
  getCharacterLorebookAttachments: vi.fn(),
  setCharacterLorebookAttachments: vi.fn(),
  createLorebook: vi.fn(),
  getLorebook: vi.fn(),
  getCharacter: vi.fn(),
  getChatRun: vi.fn(),
  putAttachment: vi.fn(),
}));

vi.mock('../../src/db/CharacterDatabase', () => ({
  characterDb: {
    transaction: async (_mode: string, _tables: unknown, run: () => Promise<unknown>) => run(),
    updateLorebook,
    getCharacterIdsLinkedToLorebook,
    updateCharacterEmbeddedBook,
    getCharacterLorebookAttachments,
    setCharacterLorebookAttachments,
    createLorebook,
    getLorebook,
    getCharacter,
    characterLorebookAttachments: { put: putAttachment },
    chatRuns: { get: getChatRun },
  },
}));

import {
  cloneBookForEmbed,
  cloneEmbeddedBook,
  lorebookAttachmentService,
  mergeLorebookEntries,
  type SavedEmbeddedSync,
} from '../../src/services/LorebookAttachmentService';

function makeEntry(id: number, content: string) {
  return {
    id,
    keys: ['alpha'],
    content,
    extensions: { note: 'keep' },
    enabled: true,
    secondary_keys: ['beta'],
  };
}

function makeVaultBook(overrides: Partial<VaultLorebook> = {}): VaultLorebook {
  return {
    id: 'vault-1',
    name: 'Vault Bible',
    description: 'Vault description',
    tags: [],
    version: 1,
    createdAt: '2020-01-01T00:00:00.000Z',
    updatedAt: '2020-01-01T00:00:00.000Z',
    book: {
      name: 'Book name',
      description: 'Book description',
      entries: [makeEntry(0, 'old vault content')],
      extensions: { source: 'vault' },
    },
    ...overrides,
  };
}

describe('cloneEmbeddedBook / cloneBookForEmbed', () => {
  it('clones entries so later edits do not mutate the source', () => {
    const source: CharacterBook = {
      name: 'Embedded',
      description: 'Notes',
      entries: [makeEntry(1, 'live edit')],
      extensions: { a: 1 },
    };

    const cloned = cloneEmbeddedBook(source, 'Fallback');
    cloned.entries[0].content = 'changed';
    cloned.entries[0].keys.push('gamma');
    cloned.entries[0].secondary_keys?.push('delta');

    expect(source.entries[0].content).toBe('live edit');
    expect(source.entries[0].keys).toEqual(['alpha']);
    expect(source.entries[0].secondary_keys).toEqual(['beta']);
  });

  it('uses the fallback name when the embedded book has no name', () => {
    const cloned = cloneEmbeddedBook(
      { name: '  ', description: '', entries: [], extensions: {} },
      "Mira's Lorebook",
    );
    expect(cloned.name).toBe("Mira's Lorebook");
  });

  it('copies vault name and description onto the embedded clone', () => {
    const vault = makeVaultBook({
      book: {
        name: '',
        description: undefined,
        entries: [makeEntry(0, 'entry')],
        extensions: {},
      },
    });
    const cloned = cloneBookForEmbed(vault);
    expect(cloned.name).toBe('Vault Bible');
    expect(cloned.description).toBe('Vault description');
    expect(cloned.entries[0].content).toBe('entry');
  });
});

describe('mergeLorebookEntries', () => {
  it('appends source entries after the target with ids past the highest existing id', () => {
    const target: CharacterBook = {
      name: 'Card book',
      scan_depth: 4,
      entries: [makeEntry(0, 'first'), makeEntry(5, 'second')],
      extensions: { card: true },
    };
    const source: CharacterBook = {
      name: 'Vault book',
      scan_depth: 9,
      entries: [makeEntry(0, 'vault a'), makeEntry(1, 'vault b')],
      extensions: { vault: true },
    };

    const merged = mergeLorebookEntries(target, source);

    expect(merged.name).toBe('Card book');
    expect(merged.scan_depth).toBe(4);
    expect(merged.extensions).toEqual({ card: true });
    expect(merged.entries.map((entry) => [entry.id, entry.content])).toEqual([
      [0, 'first'],
      [5, 'second'],
      [6, 'vault a'],
      [7, 'vault b'],
    ]);
    expect(source.entries.map((entry) => entry.id)).toEqual([0, 1]);
  });

  it('does not share entry arrays with either book', () => {
    const target: CharacterBook = { entries: [makeEntry(0, 'a')], extensions: {} };
    const source: CharacterBook = { entries: [makeEntry(0, 'b')], extensions: {} };
    const merged = mergeLorebookEntries(target, source);
    merged.entries[0].keys.push('x');
    merged.entries[1].keys.push('y');
    expect(target.entries[0].keys).toEqual(['alpha']);
    expect(source.entries[0].keys).toEqual(['alpha']);
  });
});

describe('LorebookAttachmentService.writeEmbeddedToVault', () => {
  beforeEach(() => {
    getLorebook.mockResolvedValue(makeVaultBook());
    updateLorebook.mockReset();
    getCharacterIdsLinkedToLorebook.mockReset();
    updateCharacterEmbeddedBook.mockReset();
    getCharacterIdsLinkedToLorebook.mockResolvedValue([]);
    updateCharacterEmbeddedBook.mockResolvedValue(true);
    updateLorebook.mockImplementation(async (id: string, input: { book: CharacterBook; name?: string; description?: string }) => ({
      ...makeVaultBook({ id }),
      name: input.name ?? 'Vault Bible',
      description: input.description,
      book: input.book,
    }));
  });

  it('writes the embedded book onto the vault lorebook', async () => {
    const embedded: CharacterBook = {
      name: 'Edited in character',
      description: 'New notes',
      entries: [makeEntry(2, 'character editor content')],
      extensions: {},
    };

    const updated = await lorebookAttachmentService.writeEmbeddedToVault(
      'vault-1',
      embedded,
      'Fallback',
    );

    expect(updateLorebook).toHaveBeenCalledTimes(1);
    const [lorebookId, input] = updateLorebook.mock.calls[0] as [
      string,
      { book: CharacterBook; name?: string; description?: string },
    ];
    expect(lorebookId).toBe('vault-1');
    expect(input.name).toBe('Edited in character');
    expect(input.description).toBe('New notes');
    expect(input.book.entries[0].content).toBe('character editor content');
    expect(updated.book.entries[0].content).toBe('character editor content');
  });

  it('does not mutate the embedded book when writing to the vault', async () => {
    const embedded: CharacterBook = {
      name: 'Live',
      description: '',
      entries: [makeEntry(0, 'original')],
      extensions: {},
    };

    await lorebookAttachmentService.writeEmbeddedToVault('vault-1', embedded, 'Fallback');
    const written = (updateLorebook.mock.calls[0] as [string, { book: CharacterBook }])[1].book;
    written.entries[0].content = 'mutated after write';

    expect(embedded.entries[0].content).toBe('original');
  });

  it('pushes the updated vault book to every synchronized linked character', async () => {
    getCharacter.mockResolvedValue({ createdAt: 'created', data: { characterBook: makeVaultBook().book } });
    getCharacterLorebookAttachments.mockImplementation(async (characterId: string) => ({ characterId, lorebookIds: ['vault-1'] }));
    getCharacterIdsLinkedToLorebook.mockResolvedValue(['char-a', 'char-b']);

    await lorebookAttachmentService.writeEmbeddedToVault(
      'vault-1',
      {
        name: 'Shared',
        description: '',
        entries: [makeEntry(0, 'from character A')],
        extensions: {},
      },
      'Fallback',
    );

    expect(getCharacterIdsLinkedToLorebook).toHaveBeenCalledWith('vault-1');
    expect(updateCharacterEmbeddedBook).toHaveBeenCalledTimes(2);
    const firstBook = updateCharacterEmbeddedBook.mock.calls[0][1] as CharacterBook;
    const secondBook = updateCharacterEmbeddedBook.mock.calls[1][1] as CharacterBook;
    expect(firstBook.entries[0].content).toBe('from character A');
    expect(secondBook.entries[0].content).toBe('from character A');
    firstBook.entries[0].content = 'mutated';
    expect(secondBook.entries[0].content).toBe('from character A');
  });
});

describe('LorebookAttachmentService.writeVaultToLinkedCharacters', () => {
  beforeEach(() => {
    getLorebook.mockResolvedValue(makeVaultBook());
    getCharacter.mockResolvedValue({ createdAt: 'created', data: { characterBook: undefined } });
    getCharacterLorebookAttachments.mockImplementation(async (id: string) => ({
      characterId: id, lorebookIds: ['vault-1'], updatedAt: 'linked',
    }));
    getCharacterIdsLinkedToLorebook.mockReset();
    updateCharacterEmbeddedBook.mockReset();
    updateCharacterEmbeddedBook.mockResolvedValue(true);
  });

  it('writes a clone of the vault book to each linked character', async () => {
    getCharacterIdsLinkedToLorebook.mockResolvedValue(['char-a', 'char-b']);
    const vault = makeVaultBook();

    const written = await lorebookAttachmentService.writeVaultToLinkedCharacters(
      vault.id,
      vault,
    );

    expect(written).toBe(2);
    expect(updateCharacterEmbeddedBook).toHaveBeenCalledTimes(2);
    expect(updateCharacterEmbeddedBook.mock.calls[0][0]).toBe('char-a');
    expect(updateCharacterEmbeddedBook.mock.calls[1][0]).toBe('char-b');
    expect(updateCharacterEmbeddedBook.mock.calls[0][1].entries[0].content).toBe(
      'old vault content',
    );
  });

  it('is a no-op when no characters are linked', async () => {
    getCharacterIdsLinkedToLorebook.mockResolvedValue([]);

    const written = await lorebookAttachmentService.writeVaultToLinkedCharacters(
      'vault-1',
      makeVaultBook(),
    );

    expect(written).toBe(0);
    expect(updateCharacterEmbeddedBook).not.toHaveBeenCalled();
  });

  it('skips a scheduled propagation when the source vault revision has advanced', async () => {
    getCharacterIdsLinkedToLorebook.mockResolvedValue(['char-a']);
    getLorebook.mockResolvedValue(makeVaultBook({ updatedAt: '2021-01-01T00:00:00.000Z' }));

    await expect(lorebookAttachmentService.writeVaultToLinkedCharacters('vault-1', makeVaultBook())).resolves.toBe(0);
    expect(updateCharacterEmbeddedBook).not.toHaveBeenCalled();
  });

  it('copies to a staged destination that restored the synchronized content at a later revision', async () => {
    const previous = makeVaultBook();
    const saved = makeVaultBook({
      updatedAt: '2021-01-01T00:00:00.000Z',
      book: { ...previous.book, entries: [makeEntry(0, 'New vault content')] },
    });
    getLorebook.mockResolvedValue(previous);
    updateLorebook.mockResolvedValue(saved);
    getCharacterIdsLinkedToLorebook.mockResolvedValue(['edited', 'unchanged']);
    const attachments = new Map<string, CharacterLorebookAttachments>();
    getCharacterLorebookAttachments.mockImplementation(async (id: string) => attachments.get(id)
      ?? { characterId: id, lorebookIds: ['vault-1'], updatedAt: 'linked' });
    putAttachment.mockImplementation(async (row: CharacterLorebookAttachments) => attachments.set(row.characterId, row));
    getCharacter.mockImplementation(async () => ({
      createdAt: 'created', embeddedBookRevision: 1, data: { characterBook: cloneBookForEmbed(previous) },
    }));
    const copy = await lorebookAttachmentService.stageVaultCopy(previous.id, { book: saved.book });
    getLorebook.mockResolvedValue(saved);
    getCharacter.mockImplementation(async (id: string) => ({
      createdAt: 'created', embeddedBookRevision: id === 'edited' ? 3 : 1,
      data: { characterBook: cloneBookForEmbed(previous) },
    }));

    expect(await lorebookAttachmentService.writeDeferredVaultCopy(copy)).toEqual({ copied: 2, conflicts: [] });
    expect(updateCharacterEmbeddedBook).toHaveBeenCalledWith('edited', cloneBookForEmbed(saved));
    expect(updateCharacterEmbeddedBook).toHaveBeenCalledWith('unchanged', cloneBookForEmbed(saved));
  });

  it('does not count characters that disappeared during the write', async () => {
    getCharacterIdsLinkedToLorebook.mockResolvedValue(['gone', 'still-here']);
    getCharacter.mockImplementation(async (id: string) => id === 'gone' ? undefined : {
      createdAt: 'created', data: { characterBook: undefined },
    });
    updateCharacterEmbeddedBook.mockImplementation(async (id: string) => id !== 'gone');

    const written = await lorebookAttachmentService.writeVaultToLinkedCharacters(
      'vault-1',
      makeVaultBook(),
    );

    expect(written).toBe(1);
  });
});

describe('LorebookAttachmentService.syncSavedEmbedded', () => {
  const vault = makeVaultBook();
  const inSync = cloneBookForEmbed(vault);
  const attachment = { updatedAt: '2020-01-01T00:00:00.000Z' };
  const revision = { createdAt: 'created', embeddedBookRevision: 1 };
  const savedSync: SavedEmbeddedSync = { characterId: 'char-1', lorebookId: vault.id, attachment, revision, previousBook: inSync };
  const edited: CharacterBook = {
    ...inSync,
    entries: [makeEntry(0, 'edited on the card')],
  };

  beforeEach(() => {
    updateLorebook.mockReset();
    getCharacterIdsLinkedToLorebook.mockReset();
    updateCharacterEmbeddedBook.mockReset();
    getCharacterLorebookAttachments.mockReset();
    getLorebook.mockReset();
    getCharacterLorebookAttachments.mockResolvedValue({
      characterId: 'char-1',
      lorebookIds: ['vault-1'],
      ...attachment,
    });
    getLorebook.mockResolvedValue(vault);
    getCharacter.mockImplementation(async (id: string) => ({
      id, ...revision, data: { characterBook: id === 'char-1' ? edited : inSync },
    }));
    getCharacterIdsLinkedToLorebook.mockResolvedValue(['char-1', 'char-2']);
    updateCharacterEmbeddedBook.mockResolvedValue(true);
    updateLorebook.mockImplementation(async (id: string, input: { book: CharacterBook; name?: string }) => ({
      ...makeVaultBook({ id }),
      name: input.name ?? 'Vault Bible',
      book: input.book,
    }));
  });

  it('pushes a card edit when the card matched the vault book before the save', async () => {
    const synced = await lorebookAttachmentService.syncSavedEmbedded(savedSync);

    expect(synced).toEqual({ pushedToVault: true });
    const written = (updateLorebook.mock.calls[0] as [string, { book: CharacterBook }])[1].book;
    expect(written.entries[0]).toMatchObject({ content: 'edited on the card', entryIdentity: expect.any(String) });
    expect(updateCharacterEmbeddedBook.mock.calls.map(([id, book]) => [id, book.entries])).toEqual([
      ['char-1', written.entries], ['char-2', written.entries],
    ]);
  });

  it('leaves the vault book alone when the card was not in sync before the save', async () => {
    const ownBook: CharacterBook = { ...inSync, entries: [makeEntry(0, 'card kept its own entries')] };

    const synced = await lorebookAttachmentService.syncSavedEmbedded({ ...savedSync, previousBook: ownBook });

    expect(synced).toEqual({ pushedToVault: false });
    expect(updateLorebook).not.toHaveBeenCalled();
  });

  it('skips saves without a captured embedded edit', async () => {
    const synced = await lorebookAttachmentService.syncSavedEmbedded(undefined);

    expect(synced).toEqual({ pushedToVault: false });
    expect(getCharacterLorebookAttachments).not.toHaveBeenCalled();
    expect(updateLorebook).not.toHaveBeenCalled();
  });

  it('treats an unnamed card book as matching and keeps the vault name', async () => {
    const unnamed: CharacterBook = { ...inSync, name: '' };
    const next = { ...edited, name: '' };
    getCharacter.mockResolvedValueOnce({ ...revision, data: { characterBook: next } });

    const synced = await lorebookAttachmentService.syncSavedEmbedded({ ...savedSync, previousBook: unnamed });

    expect(synced).toEqual({ pushedToVault: true });
    const input = (updateLorebook.mock.calls[0] as [string, { book: CharacterBook; name?: string }])[1];
    expect(input.name).toBe('Book name');
  });
});

describe('LorebookAttachmentService.createAndAttachFromEmbedded', () => {
  beforeEach(() => {
    createLorebook.mockReset();
    setCharacterLorebookAttachments.mockReset();
    getCharacterLorebookAttachments.mockReset().mockResolvedValue(undefined);
    createLorebook.mockImplementation(async (input: { name: string; book: CharacterBook }) =>
      makeVaultBook({
        id: 'vault-new',
        name: input.name,
        book: input.book,
      }),
    );
    setCharacterLorebookAttachments.mockImplementation(
      async (characterId: string, lorebookIds: string[]) => ({
        characterId,
        lorebookIds,
        updatedAt: '2020-01-01T00:00:00.000Z',
      }),
    );
  });

  const storeEmbedded = (embedded: CharacterBook) => {
    getCharacter.mockResolvedValue({
      id: 'char-1', name: 'Card', createdAt: 'created', embeddedBookRevision: 1,
      data: { characterBook: embedded },
    });
    return lorebookAttachmentService.getEmbeddedBookReplacementTarget('char-1');
  };

  it('creates the vault book then attaches it before returning', async () => {
    const order: string[] = [];
    createLorebook.mockImplementation(async (input: { name: string; book: CharacterBook }) => {
      order.push('create');
      return makeVaultBook({ id: 'vault-new', name: input.name, book: input.book });
    });
    setCharacterLorebookAttachments.mockImplementation(
      async (characterId: string, lorebookIds: string[]) => {
        order.push('attach');
        return { characterId, lorebookIds, updatedAt: '2020-01-01T00:00:00.000Z' };
      },
    );

    const embedded: CharacterBook = {
      name: 'From character',
      description: 'Notes',
      entries: [makeEntry(0, 'embedded content')],
      extensions: {},
    };

    const { decision } = await storeEmbedded(embedded);
    const created = await lorebookAttachmentService.createAndAttachFromEmbedded(decision);

    expect(created.id).toBe('vault-new');
    expect(order).toEqual(['create', 'attach']);
    expect(setCharacterLorebookAttachments).toHaveBeenCalledWith('char-1', ['vault-new']);
    expect(createLorebook.mock.calls[0][0].book.entries[0].content).toBe('embedded content');
  });

  it('does not mutate the embedded book while creating the vault copy', async () => {
    const embedded: CharacterBook = {
      name: 'Live',
      description: '',
      entries: [makeEntry(0, 'original')],
      extensions: {},
    };

    const { decision } = await storeEmbedded(embedded);
    await lorebookAttachmentService.createAndAttachFromEmbedded(decision);
    const written = (createLorebook.mock.calls[0] as [{ book: CharacterBook }])[0].book;
    written.entries[0].content = 'mutated after create';

    expect(embedded.entries[0].content).toBe('original');
  });

  it('preserves a link added after the unlinked decision was captured', async () => {
    const { decision } = await storeEmbedded(makeVaultBook().book);
    getCharacterLorebookAttachments.mockResolvedValue({
      characterId: 'char-1', lorebookIds: ['other'], attachmentId: 'new-link', updatedAt: 'attached',
    });
    await expect(lorebookAttachmentService.createAndAttachFromEmbedded(decision)).rejects.toThrow('attachment changed');
    expect(createLorebook).not.toHaveBeenCalled();
    expect(setCharacterLorebookAttachments).not.toHaveBeenCalled();
  });
});

describe('LorebookAttachmentService.detach', () => {
  beforeEach(() => {
    getCharacterLorebookAttachments.mockReset();
    setCharacterLorebookAttachments.mockReset();
    setCharacterLorebookAttachments.mockImplementation(
      async (characterId: string, lorebookIds: string[]) => ({
        characterId,
        lorebookIds,
        updatedAt: '2020-01-01T00:00:00.000Z',
      }),
    );
  });

  it('clears the vault link for the character', async () => {
    getCharacterLorebookAttachments.mockResolvedValue({
      characterId: 'char-1',
      lorebookIds: ['vault-1'],
      updatedAt: '2020-01-01T00:00:00.000Z',
    });

    const result = await lorebookAttachmentService.detach('char-1');

    expect(setCharacterLorebookAttachments).toHaveBeenCalledWith('char-1', []);
    expect(result.lorebookIds).toEqual([]);
  });

  it('is a no-op when a specific lorebook id is not attached', async () => {
    const current = {
      characterId: 'char-1',
      lorebookIds: ['vault-other'],
      updatedAt: '2020-01-01T00:00:00.000Z',
    };
    getCharacterLorebookAttachments.mockResolvedValue(current);

    const result = await lorebookAttachmentService.detach('char-1', 'vault-1');

    expect(setCharacterLorebookAttachments).not.toHaveBeenCalled();
    expect(result).toEqual(current);
  });
});
