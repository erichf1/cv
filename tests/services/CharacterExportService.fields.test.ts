import { describe, expect, it } from 'vitest';
import type { Character } from '../../src/db/characterTypes';
import { CharacterExportService } from '../../src/services/CharacterExportService';

const PHYSICAL_DESCRIPTION = 'Tall, silver hair, amber eyes.';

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
        physical_description: PHYSICAL_DESCRIPTION,
        creator_notes: '',
        creator: '',
        character_version: '',
        tags: ['office'],
      },
      extensions: {},
    },
    ...overrides,
  };
}

describe('CharacterExportService card field coverage', () => {
  const service = new CharacterExportService();

  it('exports physical_description in V3 JSON', async () => {
    const result = await service.exportAsJSON(makeCharacter());
    expect(result.success).toBe(true);
    const card = JSON.parse(await result.blob!.text());
    expect(card.spec).toBe('chara_card_v3');
    expect(card.data.physical_description).toBe(PHYSICAL_DESCRIPTION);
  });

  it('exports physical_description in V2 JSON', async () => {
    const result = await service.exportAsV2(makeCharacter());
    expect(result.success).toBe(true);
    const card = JSON.parse(await result.blob!.text());
    expect(card.spec).toBe('chara_card_v2');
    expect(card.data.physical_description).toBe(PHYSICAL_DESCRIPTION);
  });

  it('uses NFC filenames across JSON formats without changing the saved name', async () => {
    const name = '한字 Cafe\u0301 👩‍🎨';
    const character = makeCharacter({ name });
    character.data.spec.name = name;
    const results = await Promise.all([
      service.exportAsJSON(character),
      service.exportAsV2(character),
      service.exportAsCharacterVault(character),
    ]);
    expect(results.map((result) => result.filename)).toEqual([
      '한字 Café 👩‍🎨.json',
      '한字 Café 👩‍🎨_v2.json',
      '한字 Café 👩‍🎨.charactervault.json',
    ]);
    const [v3, v2, native] = await Promise.all(results.map(async (result) => JSON.parse(await result.blob!.text())));
    expect([v3.data.name, v2.data.name, native.name, native.data.spec.name]).toEqual([name, name, name, name]);
  });

  it('keeps the native suffix inside the UTF-8 budget', async () => {
    const name = '한'.repeat(100);
    const result = await service.exportAsCharacterVault(makeCharacter({ name }));
    expect(result.filename).toBe(`${'한'.repeat(73)}.charactervault.json`);
    expect(Buffer.byteLength(result.filename!)).toBeLessThanOrEqual(240);
  });

  it('writes lorebook entry options where SillyTavern reads them', async () => {
    const character = makeCharacter();
    character.data.characterBook = {
      entries: [
        {
          id: 0,
          keys: ['office'],
          content: 'The office.',
          enabled: true,
          insertion_order: 120,
          position: 'at_depth',
          depth: 2,
          excludeRecursion: true,
          extensions: {},
        },
      ],
      extensions: {},
    };

    const result = await service.exportAsJSON(character);
    const card = JSON.parse(await result.blob!.text());
    const entry = card.data.character_book.entries[0];
    expect(entry.insertion_order).toBe(120);
    expect(entry.position).toBe('after_char');
    expect(entry.extensions).toMatchObject({ position: 4, depth: 2, exclude_recursion: true });
    expect(entry.excludeRecursion).toBeUndefined();
  });
});
