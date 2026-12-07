import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import JSZip from 'jszip';
import type { Character, VaultLorebook } from '../../src/db/characterTypes';
import { CharacterExportService } from '../../src/services/CharacterExportService';
import { characterDb } from '../../src/db/CharacterDatabase';
import { lorebookService } from '../../src/services/LorebookService';
import { buildSettingsBackup } from '../../src/services/SettingsBackupService';
import { VaultRestoreService } from '../../src/services/VaultRestoreService';

afterEach(() => vi.restoreAllMocks());

function makeCharacter(overrides: Partial<Character> = {}): Character {
  return {
    id: 'char-1',
    name: 'Kisuki',
    imageData: '',
    thumbnailData: '',
    version: 1,
    createdAt: '2020-01-01T00:00:00.000Z',
    updatedAt: '2020-01-01T00:00:00.000Z',
    data: {
      spec: {
        name: 'Kisuki',
        description: 'A paralegal',
        personality: '',
        scenario: '',
        first_mes: '',
        mes_example: '',
        system_prompt: '',
        post_history_instructions: '',
        alternate_greetings: [],
        physical_description: '',
        creator_notes: '',
        creator: '',
        character_version: '',
        tags: [],
      },
      extensions: {},
    },
    ...overrides,
  };
}

function makeLorebook(overrides: Partial<VaultLorebook> = {}): VaultLorebook {
  return {
    id: 'book-1',
    name: 'World Bible',
    description: 'Setting notes',
    tags: [],
    version: 1,
    createdAt: '2020-01-01T00:00:00.000Z',
    updatedAt: '2020-01-01T00:00:00.000Z',
    book: {
      name: 'World Bible',
      description: 'Setting notes',
      entries: [
        {
          id: 0,
          keys: ['treasury'],
          content: 'The royal treasury holds enchanted gold.',
          extensions: {},
          enabled: true,
        },
      ],
      extensions: {},
    },
    ...overrides,
  };
}

describe('CharacterExportService.exportVaultAsZip', () => {
  const service = new CharacterExportService();

  it.each((['full ZIP', 'legacy ZIP', 'standalone JSON'] as const).flatMap(format =>
    [false, true].map(populated => [format, populated] as const),
  ))('restores lorebook metadata from %s (has an entry: %s)', async (format, populated) => {
    const initial = makeLorebook();
    const entries = populated ? [0, 2, 1].map(id => ({
      ...initial.book.entries[0], id, name: `Name ${id}`, comment: id === 2 ? 'Separate comment' : '',
    })) : [];
    const record = makeLorebook({
      name: 'Shelf title',
      book: { ...initial.book, name: 'Internal title', scan_depth: 3, entries },
    });
    const create = vi.spyOn(characterDb, 'createLorebook').mockResolvedValue(record);
    if (format === 'standalone JSON') {
      const asset = lorebookService.exportToSTBlob(record);
      await expect(lorebookService.importFromFile(new File([asset.blob], asset.filename))).resolves.toBeTruthy();
    } else {
      const settings = buildSettingsBackup({
        id: 'app-settings', ui: { theme: 'dark', editorFontSize: 16, sidebarWidth: 280 }, version: 1,
      }, false);
      const exported = format === 'full ZIP'
        ? await service.exportFullVaultAsZip([], [record], settings)
        : await service.exportVaultAsZip([], [record]);
      const restore = new VaultRestoreService();
      vi.spyOn(restore, 'applySettingsBackup').mockResolvedValue(undefined);
      const loaded = await restore.loadPreview(new File([exported.blob!], exported.filename!));
      expect(loaded.preview.lorebookPaths).toHaveLength(1);
      expect(await restore.restore(loaded)).toMatchObject({ lorebooksImported: 1, errors: [] });
    }
    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.lastCall?.[0].name).toBe(record.name);
    const restored = create.mock.lastCall?.[0].book;
    expect(restored).toMatchObject({
      name: format === 'standalone JSON' ? record.name : record.book.name,
      description: record.book.description,
      scan_depth: 3,
    });
    expect(restored?.entries.map(({ id, name, comment }) => ({ id, name, comment })))
      .toEqual(entries.map(({ id, name, comment }) => ({ id, name, comment })));
  });

  it.each(['settings', 'favorite', 'both'] as const)('retries only the failed %s stages of a full backup', async failed => {
    const character = makeCharacter({ favorite: true });
    const book = makeLorebook();
    const settings = buildSettingsBackup({
      id: 'app-settings', ui: { theme: 'dark', editorFontSize: 26, sidebarWidth: 280 }, version: 1,
    }, false);
    const exported = await service.exportFullVaultAsZip([character], [book], settings);
    const restore = new VaultRestoreService();
    const loaded = await restore.loadPreview(new File([exported.blob!], exported.filename!));
    const createCharacter = vi.spyOn(characterDb, 'createCharacter').mockResolvedValue(character);
    const createLorebook = vi.spyOn(characterDb, 'createLorebook').mockResolvedValue(book);
    const setFavorite = vi.spyOn(characterDb, 'setFavorite').mockResolvedValue(undefined);
    const applySettings = vi.spyOn(restore, 'applySettingsBackup').mockResolvedValue(undefined);
    if (failed !== 'settings') setFavorite.mockRejectedValueOnce(new Error('Favorite write failed'));
    if (failed !== 'favorite') applySettings.mockRejectedValueOnce(new Error('Settings write failed'));

    const result = await restore.restore(loaded);
    const counts = { charactersImported: 1, charactersFailed: 0, lorebooksImported: 1, lorebooksFailed: 0 };
    expect(result).toMatchObject({ ...counts, settingsApplied: failed === 'favorite' });
    expect(result.errors).toEqual(expect.arrayContaining([
      ...(failed !== 'settings' ? [{ stage: 'favorite', path: loaded.preview.characterPaths[0], error: 'Favorite write failed' }] : []),
      ...(failed !== 'favorite' ? [{ stage: 'settings', path: 'settings.json', error: 'Settings write failed' }] : []),
    ]));
    expect(result.errors).toHaveLength(failed === 'both' ? 2 : 1);

    expect(await restore.retryMetadata(result)).toEqual({ ...counts, settingsApplied: true, errors: [] });
    expect(createCharacter).toHaveBeenCalledOnce();
    expect(createLorebook).toHaveBeenCalledOnce();
    expect(setFavorite).toHaveBeenLastCalledWith(character.id, true);
    expect(setFavorite).toHaveBeenCalledTimes(failed === 'settings' ? 1 : 2);
    expect(applySettings).toHaveBeenCalledTimes(failed === 'favorite' ? 1 : 2);
  });

  it('fails when the vault is empty', async () => {
    const result = await service.exportVaultAsZip([], []);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Nothing to export.');
  });

  it('includes standalone lorebooks under lorebooks/', async () => {
    const result = await service.exportVaultAsZip(
      [makeCharacter()],
      [makeLorebook()],
    );
    expect(result.success).toBe(true);
    expect(result.blob).toBeTruthy();

    const zip = await JSZip.loadAsync(await result.blob!.arrayBuffer());
    const names = Object.keys(zip.files);
    expect(names).toContain('Kisuki.json');
    expect(names).toContain('lorebooks/World Bible.json');

    const loreText = await zip.files['lorebooks/World Bible.json'].async('string');
    const parsed = JSON.parse(loreText) as { entries: Record<string, { content: string }> };
    expect(parsed.entries['0'].content).toContain('enchanted gold');
  });

  it('backs up lorebooks when there are no characters', async () => {
    const result = await service.exportVaultAsZip([], [makeLorebook()]);
    expect(result.success).toBe(true);
    const zip = await JSZip.loadAsync(await result.blob!.arrayBuffer());
    const loreFiles = Object.keys(zip.files).filter(
      (name) => name.startsWith('lorebooks/') && !zip.files[name].dir,
    );
    expect(loreFiles).toHaveLength(1);
  });

  it.each(['legacy', 'full'] as const)('restores exact names of case-colliding lorebooks from a %s backup', async mode => {
    const books = ['Ledger', 'ledger'].map(name => makeLorebook({ name, book: { ...makeLorebook().book, name } }));
    const settings = buildSettingsBackup({
      id: 'app-settings',
      ui: { theme: 'dark', editorFontSize: 16, sidebarWidth: 280 },
      version: 1,
    }, false);
    const result = await (mode === 'legacy' ? service.exportVaultAsZip([], books) : service.exportFullVaultAsZip([], books, settings));
    const restore = new VaultRestoreService();
    vi.spyOn(restore, 'applySettingsBackup').mockResolvedValue(undefined);
    const loaded = await restore.loadPreview(new File([result.blob!], result.filename!));
    expect(loaded.preview.lorebookPaths).toEqual(['lorebooks/Ledger.json', 'lorebooks/ledger_2.json']);

    const createLorebook = vi.spyOn(characterDb, 'createLorebook').mockResolvedValue(makeLorebook());
    expect(await restore.restore(loaded)).toMatchObject({ lorebooksImported: 2, errors: [] });
    expect(createLorebook.mock.calls.map(([input]) => input.name)).toEqual(['Ledger', 'ledger']);
  });

  it.each(['legacy', 'full'] as const)('restores both lorebook titles from an older %s ZIP export', async mode => {
    const name = `vault-lorebook-${mode}.zip`;
    const bytes = readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
    const restore = new VaultRestoreService();
    const loaded = await restore.loadPreview(new File([new Uint8Array(bytes)], name));
    expect(loaded.preview.mode).toBe(mode);
    expect(loaded.preview.lorebookPaths).toEqual(['lorebooks/Vault shelf label.json']);
    vi.spyOn(restore, 'applySettingsBackup').mockResolvedValue(undefined);
    const createLorebook = vi.spyOn(characterDb, 'createLorebook').mockResolvedValue(makeLorebook());

    expect(await restore.restore(loaded)).toMatchObject({ lorebooksImported: 1, errors: [] });
    expect(createLorebook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      name: 'Vault shelf label',
      book: expect.objectContaining({ name: 'Internal setting title' }),
    }));
  });

  it('keeps older ZIP path labels, falls back for unnamed books, and names direct imports after the file', async () => {
    const zip = new JSZip();
    const entries = { '0': { uid: 0, key: [], content: 'Entry body' } };
    const named = { entries, originalData: { name: 'Stored title' } };
    zip.file('lorebooks/old-name_2.json', JSON.stringify(named));
    zip.file('lorebooks/unnamed copy.json', JSON.stringify({ entries }));
    const restore = new VaultRestoreService();
    const loaded = await restore.loadPreview(new File([await zip.generateAsync({ type: 'blob' })], 'old-backup.zip'));
    const createLorebook = vi.spyOn(characterDb, 'createLorebook').mockResolvedValue(makeLorebook());

    expect(await restore.restore(loaded)).toMatchObject({ lorebooksImported: 2, errors: [] });
    await lorebookService.importFromFile(new File([JSON.stringify(named)], 'old-name_2.json'));
    expect(createLorebook.mock.calls.map(([input]) => [input.name, input.book?.name]))
      .toEqual([['old-name_2', 'Stored title'], ['unnamed copy', 'unnamed copy'], ['old-name_2', 'old-name_2']]);
  });

  it('keeps long collision-suffixed leaves in budget and restores dot and metadata names', async () => {
    const name = '한'.repeat(100);
    const names = [name, name, '.숨김', 'Manifest', 'Settings'];
    const result = await service.exportVaultAsZip(names.map((name) => makeCharacter({ name })));
    const { preview } = await new VaultRestoreService().loadPreview(new File([result.blob!], result.filename!));

    expect(preview.mode).toBe('legacy');
    expect(preview.characterPaths).toEqual([
      'Manifest_2.json',
      'Settings_2.json',
      '_.숨김.json',
      `${'한'.repeat(77)}_2.json`,
      `${'한'.repeat(78)}.json`,
    ]);
    expect(preview.characterPaths.every((leaf) => Buffer.byteLength(leaf) <= 240)).toBe(true);
  });

  it('reserves NFC, case and generated names per directory and restores full-backup favorites', async () => {
    const names = ['한 Café', '한 Café_2', '한 CAFE\u0301', '한 Café_3'];
    const characters = names.map((name, index) => {
      const character = makeCharacter({ name, favorite: index === 2 });
      character.data.spec.name = name;
      return character;
    });
    const books = [makeLorebook({ name: '한 Café' }), makeLorebook({ name: '한 CAFE\u0301' })];
    const settings = buildSettingsBackup({
      id: 'app-settings',
      ui: { theme: 'dark', editorFontSize: 16, sidebarWidth: 280 },
      version: 1,
    }, false);

    const result = await service.exportFullVaultAsZip(characters, books, settings);
    const restore = new VaultRestoreService();
    const loaded = await restore.loadPreview(new File([result.blob!], result.filename!));

    expect(loaded.preview.characterPaths).toEqual([
      'characters/한 CAFÉ_3.json',
      'characters/한 Café.json',
      'characters/한 Café_2.json',
      'characters/한 Café_3_2.json',
    ]);
    expect(loaded.preview.lorebookPaths).toEqual(['lorebooks/한 CAFÉ_2.json', 'lorebooks/한 Café.json']);
    expect(loaded.preview.manifest?.favorites).toEqual(['characters/한 CAFÉ_3.json']);
    const createCharacter = vi.spyOn(characterDb, 'createCharacter').mockImplementation(
      async ({ name }) => makeCharacter({ name, id: name }),
    );
    const setFavorite = vi.spyOn(characterDb, 'setFavorite').mockResolvedValue(undefined);
    const createLorebook = vi.spyOn(characterDb, 'createLorebook').mockResolvedValue(makeLorebook());
    vi.spyOn(restore, 'applySettingsBackup').mockResolvedValue(undefined);

    expect(await restore.restore(loaded)).toMatchObject({
      charactersImported: 4,
      lorebooksImported: 2,
      errors: [],
    });
    expect(createCharacter.mock.calls.map(([input]) => input.name).sort()).toEqual([...names].sort());
    expect(createLorebook.mock.calls.map(([input]) => [input.name, input.book?.name]))
      .toEqual([['한 CAFE\u0301', 'World Bible'], ['한 Café', 'World Bible']]);
    expect(setFavorite).toHaveBeenCalledExactlyOnceWith(names[2], true);
  });
});
