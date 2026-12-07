import { expect, it } from 'vitest';
import { CharacterDatabase } from '../../src/db/CharacterDatabase';

it('adds a version 16 run table alongside the existing thread and transcript schemas', () => {
  const db = new CharacterDatabase();
  expect(db.verno).toBe(16);
  expect(db.chatRuns.schema.primKey.keyPath).toEqual(['ownerType', 'ownerId', 'panel']);
  expect(db.chatRuns.schema.indexes.map((index) => index.name)).toEqual([
    '[ownerType+ownerId]', 'status', 'updatedAt', '[status+updatedAt]',
  ]);
  expect(db.chatThreads.schema.primKey.keyPath).toEqual(['ownerType', 'ownerId', 'panel']);
  expect(db.chatMessages.schema.idxByName['[ownerType+ownerId+panel+seq]'].unique).toBe(true);
});
