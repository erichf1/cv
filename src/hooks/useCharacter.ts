/**
 * @fileoverview Hook for managing character state and operations.
 * @module @hooks/useCharacter
 */

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { liveQuery } from 'dexie';
import { characterDb, toCharacterListItem } from '../db/CharacterDatabase';
import {
  EmbeddedBookDecisionExpired, lorebookAttachmentService, runLinkedLorebookTransaction,
  type EmbeddedBookReplacementDecision, type EmbeddedDraftBase, type SavedEmbeddedSync,
} from '../services/LorebookAttachmentService';
import { characterSnapshotService } from '../services/CharacterSnapshotService';
import type {
  Character,
  CreateCharacterInput,
  UpdateCharacterInput,
  CharacterVaultSettings,
  CharacterListItem,
} from '../db/characterTypes';
import {
  dropOpenLorebookPayload,
  registerCharacterPayloadDrop,
} from '../utils/workspaceExclusive';
import { discardPendingSavesForCharacter } from '../utils/characterPendingSaveDiscard';
import {
  beginChatEditorOpen, cancelChatOwner, ChatEditorHandoffSuperseded, completeChatEditorHandoff, releaseChatEditors,
  type ChatEditorOpenRequest,
} from '../utils/chatSessionFlush';
import { showLinkedLorebookConflicts } from '../utils/linkedLorebookFeedback';
import {
  dropPendingChatWritesForOwner,
  pendingChatWritesForOwner,
} from '../services/ChatHistoryService';

import { useLibraryList } from './useLibraryList';

const readCharacterList = () => characterDb.getAllCharacterListItems();

const IMPORTED_CHARACTER_FLAG = 'character_vault_imported';

/**
 * Result type for character operations
 */
interface CharacterResult {
  characters: Character[];
  characterListItems: CharacterListItem[];
  currentCharacter: Character | null;
  isLoading: boolean;
  error: Error | null;
  settings: CharacterVaultSettings | null;
}

/**
 * Operations type for character actions
 */
interface CharacterOpenOptions {
  createdAt?: string;
  linkedDecision?: EmbeddedBookReplacementDecision;
  request?: ChatEditorOpenRequest;
  onSelect?: (createdAt: string) => void;
}

export class CreatedCharacterOpenError extends Error {
  readonly selection: Pick<Character, 'id' | 'createdAt'>;

  constructor(character: Character, cause: unknown) {
    super('Could not open character', { cause });
    this.selection = { id: character.id, createdAt: character.createdAt };
  }
}

export interface CharacterOperations {
  createCharacter: (input: CreateCharacterInput, options?: { open?: boolean }) => Promise<Character>;
  openCharacter: (characterId: string, options?: CharacterOpenOptions) => Promise<boolean>;
  closeCharacter: () => void;
  deleteCharacter: (characterId: string) => Promise<void>;
  updateCharacter: (
    characterId: string,
    input: UpdateCharacterInput,
    replace?: boolean,
    queueLinkedSync?: (sync: SavedEmbeddedSync) => void,
    draft?: EmbeddedDraftBase,
    ownerCreatedAt?: string,
  ) => Promise<Character>;
  duplicateCharacter: (characterId: string, newName: string, decision?: EmbeddedBookReplacementDecision, updatedAt?: string) => Promise<Character>;
  setCharacterFavorite: (characterId: string, favorite: boolean) => Promise<void>;
  refreshCharacters: () => Promise<void>;
  updateSpecField: (characterId: string, field: keyof Character['data']['spec'], value: string | string[], createdAt?: string) => Promise<Character>;
  updateSettings: (updates: Partial<Omit<CharacterVaultSettings, 'id'>>) => Promise<void>;
  /** Re-read app settings from IndexedDB into context (e.g. after settings panel save). */
  refreshSettings: () => Promise<void>;
}

/**
 * Hook for managing character state and operations
 * @returns {[CharacterResult, CharacterOperations]} Character state and operations
 */
export function useCharacter(): [CharacterResult, CharacterOperations] {
  const [characters, setCharacters] = useState<Character[]>([]);
  const [currentCharacterId, setCurrentCharacterId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);
  const [characterListItems, refreshCharacters, setCharacterListItems] = useLibraryList(
    readCharacterList, setError, 'Failed to refresh characters',
  );
  const [settings, setSettings] = useState<CharacterVaultSettings | null>(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const specUpdateSequenceRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    if (!currentCharacterId) return;
    const subscription = liveQuery(() => characterDb.getCharacter(currentCharacterId)).subscribe({
      next: (updated) => {
        setCharacters((previous) => previous[0]?.id !== currentCharacterId
          ? previous : updated ? [updated] : []);
        if (!updated) setCurrentCharacterId((id) => id === currentCharacterId ? null : id);
      },
      error: (reason: Error) => setError(reason),
    });
    return () => subscription.unsubscribe();
  }, [currentCharacterId]);

  const currentCharacter = useMemo(
    () => characters.find(character => character.id === currentCharacterId) ?? null,
    [characters, currentCharacterId],
  );

  /** Clear open card from memory (used by lorebook open and local close). */
  const dropCharacterPayload = useCallback(() => {
    setCurrentCharacterId(null);
    setCharacters([]);
    // Sequence entries guard stale writes for the open card only; drop them
    // with the card so the map does not grow per opened character × field.
    specUpdateSequenceRef.current.clear();
    const prefs = settingsRef.current;
    if (prefs?.lastActiveCharacterId !== undefined) {
      void characterDb.updateSettings({ lastActiveCharacterId: undefined });
      setSettings({ ...prefs, lastActiveCharacterId: undefined });
    }
  }, []);

  useEffect(() => registerCharacterPayloadDrop(dropCharacterPayload), [dropCharacterPayload]);

  /**
   * Load list items and settings on mount
   * Full Character objects are loaded only when needed
   */
  useEffect(() => {
    async function loadData() {
      try {
        setIsLoading(true);
        const [, prefs] = await Promise.all([
          refreshCharacters(),
          characterDb.getSettings(),
        ]);
        setSettings(prefs);
        // Don't restore last active character - always start at character selection
      } catch (err) {
        setError(err instanceof Error ? err : new Error('Failed to load characters'));
      } finally {
        setIsLoading(false);
      }
    }
    loadData();
  }, [refreshCharacters]);

  /**
   * Create a new character
   */
  const createCharacter = useCallback(async (input: CreateCharacterInput, { open = true } = {}): Promise<Character> => {
    const updateLibrary = (card: Character) => {
      setCharacterListItems((prev) => [toCharacterListItem(card), ...prev.filter(item => item.id !== card.id)]);
    };
    if (!open) {
      const saved = await characterDb.createCharacter(input);
      updateLibrary(saved);
      return saved;
    }
    const request = beginChatEditorOpen();
    let created: Character | undefined;
    try {
      const { character } = await completeChatEditorHandoff(async acceptOpen => {
        const saved = await characterDb.createCharacter(input);
        created = saved;
        return acceptOpen(
          write => characterDb.transaction('rw', [characterDb.characters, characterDb.characterListIndex, characterDb.settings], write),
          async () => {
            const lastOpenedAt = await characterDb.updateLastOpened(saved.id);
            request.assertCurrent();
            const preferences = settingsRef.current
              ? await characterDb.updateSettings({ lastActiveCharacterId: saved.id })
              : null;
            return { character: { ...saved, lastOpenedAt }, preferences };
          },
        );
      }, ({ character: opened, preferences }) => {
        dropOpenLorebookPayload();
        setCharacters([opened]);
        updateLibrary(opened);
        setCurrentCharacterId(opened.id);
        if (preferences) setSettings(preferences);
      }, { request });
      return character;
    } catch (error) {
      if (!created) throw error;
      updateLibrary(created);
      if (error instanceof ChatEditorHandoffSuperseded || !request.isCurrent()) return created;
      throw new CreatedCharacterOpenError(created, error);
    }
  }, [setCharacterListItems]);

  /**
   * Open a character for editing
   */
  const openCharacter = useCallback(async (characterId: string, {
    createdAt, linkedDecision, request = beginChatEditorOpen(), onSelect,
  }: CharacterOpenOptions = {}): Promise<boolean> => {
    const showOpenedCharacter = (saved: Awaited<ReturnType<typeof characterDb.recordLastActiveCharacter>>, lastOpenedAt: string) => {
      if (!saved) return;
      setSettings(saved.settings);
      dropOpenLorebookPayload();
      setCharacters([{ ...saved.character, lastOpenedAt }]);
      setCurrentCharacterId(characterId);
      setCharacterListItems((prev) =>
        prev.map((item) => item.id === characterId ? { ...item, lastOpenedAt } : item)
      );
    };
    try {
      request.assertCurrent();
      if (!linkedDecision) {
        await releaseChatEditors();
        request.assertCurrent();
        const selected = await characterDb.getCharacter(characterId);
        request.assertCurrent();
        if (!selected || (createdAt !== undefined && selected.createdAt !== createdAt)) {
          if (createdAt !== undefined) throw new EmbeddedBookDecisionExpired('The linked character changed. Try again.');
          return false;
        }
        createdAt = selected.createdAt;
        onSelect?.(createdAt);
      }

      const { conflicts } = await completeChatEditorHandoff(acceptOpen => acceptOpen(
        write => runLinkedLorebookTransaction(write, [characterDb.snapshots, characterDb.snapshotIndex, characterDb.storedImages]),
        async () => {
          const { card, conflicts } = linkedDecision
            ? { ...(await lorebookAttachmentService.readEmbeddedDecision(linkedDecision)), conflicts: [] }
            : await lorebookAttachmentService.prepareCharacterDecision(characterId, { createdAt });
          if (card.id !== characterId) throw new EmbeddedBookDecisionExpired('The linked character changed. Try again.');
          request.assertCurrent();
          const lastOpenedAt = await characterDb.updateLastOpened(characterId);
          request.assertCurrent();
          if (card.data.extensions?.[IMPORTED_CHARACTER_FLAG] === true) {
            await characterSnapshotService.openWithBaseline(card);
          }
          request.assertCurrent();
          const saved = await characterDb.recordLastActiveCharacter(card);
          if (!saved) throw new EmbeddedBookDecisionExpired('The linked character changed. Try again.');
          return { saved, lastOpenedAt, conflicts };
        }),
      ({ saved, lastOpenedAt }) => showOpenedCharacter(saved, lastOpenedAt),
      { request, flush: linkedDecision ? 'local' : 'all' });
      showLinkedLorebookConflicts(conflicts);
      return true;
    } catch (err) {
      request.assertCurrent();
      if (linkedDecision || err instanceof EmbeddedBookDecisionExpired) throw err;
      setError(err instanceof Error ? err : new Error('Failed to open character'));
      return false;
    }
  }, [setCharacterListItems]);

  /**
   * Close the current character
   */
  const closeCharacter = useCallback(() => {
    dropCharacterPayload();
  }, [dropCharacterPayload]);

  /**
   * Delete a character
   */
  const deleteCharacter = useCallback(async (characterId: string): Promise<void> => {
    try {
      discardPendingSavesForCharacter(characterId);
      for (const key of [...specUpdateSequenceRef.current.keys()]) {
        if (key.startsWith(`${characterId}:`)) specUpdateSequenceRef.current.delete(key);
      }
      await cancelChatOwner('character', characterId);
      await pendingChatWritesForOwner('character', characterId);
      await characterDb.deleteCharacter(characterId);
      dropPendingChatWritesForOwner('character', characterId);
      setCharacters((prev) => prev.filter((c) => c.id !== characterId));
      setCharacterListItems((prev) => prev.filter((c) => c.id !== characterId));

      if (currentCharacterId === characterId) {
        setCurrentCharacterId(null);
        setCharacters([]);
      }
      if (settingsRef.current?.lastActiveCharacterId === characterId) {
        setSettings({ ...settingsRef.current, lastActiveCharacterId: undefined });
      }
    } catch (err) {
      setError(err instanceof Error ? err : new Error('Failed to delete character'));
      throw err;
    }
  }, [currentCharacterId, setCharacterListItems]);

  /**
   * Update a character
   */
  const updateCharacter = useCallback(async (
    characterId: string,
    input: UpdateCharacterInput,
    replace = false,
    queueLinkedSync?: (sync: SavedEmbeddedSync) => void,
    draft?: EmbeddedDraftBase,
    ownerCreatedAt?: string,
  ): Promise<Character> => {
    try {
      const { saved: updated, sync } = !replace && queueLinkedSync && input.data && 'characterBook' in input.data
        ? await lorebookAttachmentService.saveCharacterForLinkedSync(characterId, input, draft, ownerCreatedAt)
        : { saved: replace
          ? await lorebookAttachmentService.replaceCharacter(characterId, input)
          : await characterDb.updateCharacter(characterId, input, undefined, ownerCreatedAt) };
      if (sync) queueLinkedSync?.(sync);
      setCharacters((prev) =>
        prev.map((c) => (c.id === characterId ? updated : c))
      );
      setCharacterListItems((prev) =>
        prev.map((c) => (c.id === characterId ? toCharacterListItem(updated) : c))
      );
      return updated;
    } catch (err) {
      setError(err instanceof Error ? err : new Error('Failed to update character'));
      throw err;
    }
  }, [setCharacterListItems]);

  /**
   * Update a specific spec field
   */
  const updateSpecField = useCallback(async (
    characterId: string,
    field: keyof Character['data']['spec'],
    value: string | string[],
    createdAt?: string,
  ): Promise<Character> => {
    const sequenceKey = `${characterId}:${String(field)}`;
    const nextSequence = (specUpdateSequenceRef.current.get(sequenceKey) ?? 0) + 1;
    specUpdateSequenceRef.current.set(sequenceKey, nextSequence);

    try {
      const updated = await characterDb.updateSpecField(characterId, field, value, createdAt);
      if (specUpdateSequenceRef.current.get(sequenceKey) !== nextSequence) {
        return updated;
      }

      setCharacters((prev) =>
        prev.map((c) => (c.id === characterId ? updated : c))
      );
      setCharacterListItems((prev) =>
        prev.map((c) => (c.id === characterId ? toCharacterListItem(updated) : c))
      );
      return updated;
    } catch (err) {
      if (specUpdateSequenceRef.current.get(sequenceKey) !== nextSequence) {
        throw err;
      }
      setError(err instanceof Error ? err : new Error('Failed to update spec field'));
      throw err;
    }
  }, [setCharacterListItems]);

  /**
   * Duplicate a character
   */
  const duplicateCharacter = useCallback(async (
    characterId: string,
    newName: string,
    decision?: EmbeddedBookReplacementDecision,
    updatedAt?: string,
  ): Promise<Character> => {
    try {
      const duplicated = await runLinkedLorebookTransaction(async () => {
        if (decision) {
          const { card } = await lorebookAttachmentService.readEmbeddedDecision(decision);
          if (card.id !== characterId || (updatedAt !== undefined && card.updatedAt !== updatedAt)) {
            throw new EmbeddedBookDecisionExpired('The character changed. Open Copy again to confirm.');
          }
        } else {
          await lorebookAttachmentService.prepareCharacterDecision(characterId);
        }
        return characterDb.duplicateCharacter(characterId, newName);
      });
      // List only — do not pin the full duplicate in memory until the user opens it
      setCharacterListItems((prev) => [toCharacterListItem(duplicated), ...prev]);
      return duplicated;
    } catch (err) {
      setError(err instanceof Error ? err : new Error('Failed to duplicate character'));
      throw err;
    }
  }, [setCharacterListItems]);

  const setCharacterFavorite = useCallback(async (
    characterId: string,
    favorite: boolean
  ): Promise<void> => {
    try {
      await characterDb.setFavorite(characterId, favorite);
      setCharacterListItems((prev) =>
        prev.map((item) => (item.id === characterId ? { ...item, favorite } : item))
      );
      setCharacters((prev) =>
        prev.map((c) => (c.id === characterId ? { ...c, favorite } : c))
      );
    } catch (err) {
      setError(err instanceof Error ? err : new Error('Failed to update favorite'));
      throw err;
    }
  }, [setCharacterListItems]);

  /**
   * Update settings
   */
  const updateSettings = useCallback(async (
    updates: Partial<Omit<CharacterVaultSettings, 'id'>>
  ): Promise<void> => {
    try {
      const updated = await characterDb.updateSettings(updates);
      setSettings(updated);
    } catch (err) {
      setError(err instanceof Error ? err : new Error('Failed to update settings'));
      throw err;
    }
  }, []);

  const refreshSettings = useCallback(async (): Promise<void> => {
    try {
      const prefs = await characterDb.getSettings();
      setSettings(prefs);
    } catch (err) {
      setError(err instanceof Error ? err : new Error('Failed to refresh settings'));
      throw err;
    }
  }, []);

  const result: CharacterResult = {
    characters,
    characterListItems,
    currentCharacter,
    isLoading,
    error,
    settings,
  };

  const operations: CharacterOperations = {
    createCharacter,
    openCharacter,
    closeCharacter,
    deleteCharacter,
    updateCharacter,
    duplicateCharacter,
    setCharacterFavorite,
    refreshCharacters,
    updateSpecField,
    updateSettings,
    refreshSettings,
  };

  return [result, operations];
}
