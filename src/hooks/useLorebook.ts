/**
 * Hook for standalone lorebook vault state and operations.
 */

import { liveQuery } from 'dexie';
import { beginChatEditorOpen, cancelChatOwner, completeChatEditorHandoff, releaseChatEditors, type ChatEditorOpenRequest } from '../utils/chatSessionFlush';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type {
  CreateVaultLorebookInput,
  LorebookListItem,
  UpdateVaultLorebookInput,
  VaultLorebook,
} from '../db/characterTypes';
import {
  captureVaultRevision, EmbeddedBookDecisionExpired, lorebookAttachmentService, runLinkedLorebookTransaction, type DeferredLorebookCopy,
  type EmbeddedBookReplacementDecision, type VaultBookEdit, type VaultBookRevision,
} from '../services/LorebookAttachmentService';
import { lorebookService } from '../services/LorebookService';
import { lorebookSnapshotService, type VaultBookReplacementDecision } from '../services/LorebookSnapshotService';
import { showEphemeralToast } from '../utils/ephemeralToast';
import { downloadBlob } from '../utils/downloadBlob';
import { useLocale } from '../i18n';
import {
  dropOpenCharacterPayload,
  registerLorebookPayloadDrop,
} from '../utils/workspaceExclusive';

interface LorebookResult {
  lorebookListItems: LorebookListItem[];
  currentLorebook: VaultLorebook | null;
  pendingReplacement: VaultBookReplacementDecision | null;
  isLoading: boolean;
  error: Error | null;
}

export type LorebookOpenOptions = (
  { linkedDecision: EmbeddedBookReplacementDecision; reconcile?: boolean } | { createdAt?: string }
) & { request?: ChatEditorOpenRequest };

export interface VaultDeletionDecision {
  vault: VaultBookRevision;
  linked: EmbeddedBookReplacementDecision[];
  name: string;
}

export async function captureListLorebook(id: string, createdAt?: string): Promise<VaultBookRevision> {
  await releaseChatEditors();
  return captureVaultRevision(await lorebookAttachmentService.readVaultDecision(id, { createdAt }));
}

export async function prepareVaultDeletion(id: string, createdAt?: string): Promise<VaultDeletionDecision> {
  await releaseChatEditors();
  return runLinkedLorebookTransaction(async () => {
    const { book } = await lorebookAttachmentService.prepareVaultSource(id, { createdAt });
    return { vault: captureVaultRevision(book), linked: await lorebookAttachmentService.readVaultLinkedDecisions(id), name: book.name };
  });
}

async function openPreparedLorebook(book: VaultLorebook, request: ChatEditorOpenRequest): Promise<VaultLorebook> {
  request.assertCurrent();
  const prepared = await lorebookSnapshotService.openWithBaseline(book);
  request.assertCurrent();
  const lastOpenedAt = await lorebookService.markOpened(prepared.id);
  request.assertCurrent();
  return { ...prepared, lastOpenedAt };
}

export interface LorebookOperations {
  createLorebook: (input: CreateVaultLorebookInput) => Promise<VaultLorebook>;
  createAndOpenLinkedLorebook: (decision: EmbeddedBookReplacementDecision, request?: ChatEditorOpenRequest) => Promise<void>;
  openLorebook: (id: string, options?: LorebookOpenOptions) => Promise<void>;
  dismissReplacement: (decision: VaultBookReplacementDecision) => void;
  closeLorebook: () => void;
  deleteLorebook: (id: string, expected?: VaultDeletionDecision) => Promise<void>;
  updateLorebook: (id: string, input: UpdateVaultLorebookInput, edit?: VaultBookEdit) => Promise<DeferredLorebookCopy>;
  duplicateLorebook: (id: string, newName: string, expected?: VaultBookRevision) => Promise<VaultLorebook>;
  refreshLorebooks: () => Promise<void>;
  importLorebookFile: (file: File) => Promise<VaultLorebook>;
  exportLorebook: (id: string, expected?: VaultBookRevision) => Promise<EmbeddedBookReplacementDecision[]>;
}

export function useLorebook(): [LorebookResult, LorebookOperations] {
  const { t } = useLocale();
  const [lorebookListItems, setLorebookListItems] = useState<LorebookListItem[]>([]);
  const [currentLorebookId, setCurrentLorebookId] = useState<string | null>(null);
  const [currentLorebook, setCurrentLorebook] = useState<VaultLorebook | null>(null);
  const openId = useRef<string | null>(null);
  const [pendingReplacement, setPendingReplacement] = useState<VaultBookReplacementDecision | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  /** Clear open vault lorebook from memory (used by character open and local close). */
  const dropLorebookPayload = useCallback(() => {
    openId.current = null;
    setCurrentLorebookId(null);
    setCurrentLorebook(null);
    setPendingReplacement(null);
  }, []);

  useEffect(() => registerLorebookPayloadDrop(dropLorebookPayload), [dropLorebookPayload]);

  const refreshLorebooks = useCallback(async () => {
    try {
      const items = await lorebookService.listItems();
      setLorebookListItems(items);
    } catch (err) {
      setError(err instanceof Error ? err : new Error('Failed to refresh lorebooks'));
    }
  }, []);

  useEffect(() => {
    async function load() {
      try {
        setIsLoading(true);
        await refreshLorebooks();
      } catch (err) {
        setError(err instanceof Error ? err : new Error('Failed to load lorebooks'));
      } finally {
        setIsLoading(false);
      }
    }
    void load();
  }, [refreshLorebooks]);

  useEffect(() => {
    const subscription = liveQuery(() => lorebookService.listItems()).subscribe({
      next: setLorebookListItems,
      error: (reason: Error) => setError(reason),
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!currentLorebookId) return;
    const subscription = liveQuery(() => lorebookService.get(currentLorebookId)).subscribe({
      next: (book) => {
        if (openId.current !== currentLorebookId) return;
        setCurrentLorebook(book ?? null);
        if (!book) {
          openId.current = null;
          setCurrentLorebookId((id) => id === currentLorebookId ? null : id);
          setPendingReplacement((decision) => decision?.vault.id === currentLorebookId ? null : decision);
        }
      },
      error: (reason: Error) => setError(reason),
    });
    return () => subscription.unsubscribe();
  }, [currentLorebookId]);

  const showOpenedLorebook = useCallback(({ opened, decision }: {
    opened: VaultLorebook; decision?: VaultBookReplacementDecision;
  }) => {
    dropOpenCharacterPayload();
    openId.current = opened.id;
    setCurrentLorebookId(opened.id);
    setCurrentLorebook(opened);
    setPendingReplacement(decision ?? null);
  }, []);

  const createLorebook = useCallback(async (input: CreateVaultLorebookInput) => {
    const request = beginChatEditorOpen();
    const { opened } = await completeChatEditorHandoff(() => runLinkedLorebookTransaction(async () => {
      const book = await lorebookService.create(input);
      request.assertCurrent();
      await lorebookSnapshotService.createFromLorebook(book, 'open');
      request.assertCurrent();
      return { opened: book };
    }), showOpenedLorebook, { request });
    await refreshLorebooks();
    return opened;
  }, [refreshLorebooks, showOpenedLorebook]);

  const createAndOpenLinkedLorebook = useCallback(async (
    decision: EmbeddedBookReplacementDecision, request = beginChatEditorOpen(),
  ) => {
    await completeChatEditorHandoff(() => runLinkedLorebookTransaction(async () => {
      request.assertCurrent();
      const created = await lorebookAttachmentService.createAndAttachFromEmbedded(decision);
      return { opened: await openPreparedLorebook(created, request) };
    }), showOpenedLorebook, { flush: 'local', request });
    await refreshLorebooks();
  }, [refreshLorebooks, showOpenedLorebook]);

  const openLorebook = useCallback(async (id: string, options?: LorebookOpenOptions) => {
    const request = options?.request ?? beginChatEditorOpen();
    try {
      if (options && 'linkedDecision' in options) {
        const { linkedDecision, reconcile } = options;
        const { conflicts } = await completeChatEditorHandoff(() => runLinkedLorebookTransaction(async () => {
          const { card, vault } = await lorebookAttachmentService.readEmbeddedDecision(linkedDecision);
          if (!vault || vault.id !== id || linkedDecision.attachment?.lorebookId !== id) {
            throw new EmbeddedBookDecisionExpired('The linked lorebook changed. Open it again to review the current copies.');
          }
          request.assertCurrent();
          const prepared = await lorebookAttachmentService.prepareLinkedDecision(card.id, linkedDecision.attachment, id, card.createdAt);
          request.assertCurrent();
          const pushed = reconcile ? await lorebookSnapshotService.pushEmbedded(id, prepared.card, prepared.decision) : undefined;
          const opened = await openPreparedLorebook(pushed ?? prepared.source, request);
          const decision = reconcile
            ? pushed?.replacement
            : await lorebookSnapshotService.getEmbeddedReplacementDecision(id, card.id);
          request.assertCurrent();
          return { opened, decision, conflicts: prepared.conflicts };
        }), showOpenedLorebook, { flush: 'local', request });
        if (conflicts.size) showEphemeralToast({
          type: 'info', title: t('Linked lorebook sync is pending'),
          message: t('One or more linked characters have different embedded lorebooks. Their edits were preserved.'),
          durationMs: 6000,
        });
        await refreshLorebooks();
        return;
      }
      await releaseChatEditors();
      request.assertCurrent();
      const selected = await lorebookAttachmentService.readVaultDecision(id, options);
      request.assertCurrent();
      await completeChatEditorHandoff(async () => {
        const opened = await runLinkedLorebookTransaction(async () =>
          openPreparedLorebook(await lorebookAttachmentService.readVaultDecision(id, { createdAt: selected.createdAt }), request));
        await refreshLorebooks();
        request.assertCurrent();
        const current = await lorebookAttachmentService.readVaultDecision(id, { createdAt: opened.createdAt });
        return { opened: current };
      }, showOpenedLorebook, { request });
    } catch (error) {
      request.assertCurrent();
      throw error;
    }
  }, [refreshLorebooks, showOpenedLorebook, t]);

  const dismissReplacement = useCallback((decision: VaultBookReplacementDecision) => {
    setPendingReplacement(current => current === decision ? null : current);
  }, []);

  const closeLorebook = useCallback(() => {
    dropLorebookPayload();
  }, [dropLorebookPayload]);

  const deleteLorebook = useCallback(async (id: string, expected?: VaultDeletionDecision) => {
    await runLinkedLorebookTransaction(async () => {
      await lorebookAttachmentService.readVaultDecision(id, expected?.vault);
      if (expected) {
        const linked = await lorebookAttachmentService.readVaultLinkedDecisions(id);
        if (linked.length !== expected.linked.length
          || linked.some(decision => !expected.linked.some(previous => previous.characterId === decision.characterId))) {
          throw new EmbeddedBookDecisionExpired('The lorebook attachment changed. Try again.');
        }
        await Promise.all(expected.linked.map(decision => lorebookAttachmentService.readEmbeddedDecision(decision)));
      }
      await lorebookService.delete(id);
    });
    await cancelChatOwner('lorebook', id);
    if (openId.current === id) dropLorebookPayload();
    await refreshLorebooks();
  }, [refreshLorebooks, dropLorebookPayload]);

  const updateLorebook = useCallback(async (id: string, input: UpdateVaultLorebookInput, edit?: VaultBookEdit) => {
    const copy = await lorebookAttachmentService.stageVaultCopy(id, input, edit);
    setCurrentLorebook((current) => current?.id === id && current.createdAt === copy.lorebook.createdAt
      ? copy.lorebook : current);
    await refreshLorebooks();
    return copy;
  }, [refreshLorebooks]);

  const duplicateLorebook = useCallback(async (id: string, newName: string, expected?: VaultBookRevision) => {
    const source = expected ?? await captureListLorebook(id);
    const duplicated = await runLinkedLorebookTransaction(async () => {
      await lorebookAttachmentService.prepareVaultSource(id, source);
      return lorebookService.duplicate(id, newName);
    });
    await refreshLorebooks();
    return duplicated;
  }, [refreshLorebooks]);

  const importLorebookFile = useCallback(async (file: File) => {
    const imported = await lorebookService.importFromFile(file);
    await refreshLorebooks();
    return imported;
  }, [refreshLorebooks]);

  const exportLorebook = useCallback(async (id: string, expected?: VaultBookRevision) => {
    let prepared: { download: ReturnType<typeof lorebookService.exportToSTBlob>; conflicts: EmbeddedBookReplacementDecision[] };
    try {
      const source = expected ?? await captureListLorebook(id);
      prepared = await runLinkedLorebookTransaction(async () => {
        const { book, conflicts: conflictIds } = await lorebookAttachmentService.prepareVaultSource(id, source);
        const conflicts = await Promise.all(conflictIds.map(async characterId =>
          (await lorebookAttachmentService.getEmbeddedBookReplacementTarget(characterId, undefined, id)).decision));
        return { download: lorebookService.exportToSTBlob(book), conflicts };
      });
    } catch (error) {
      if (error instanceof EmbeddedBookDecisionExpired) throw error;
      throw new Error('Could not recover linked lorebook changes. Retry export to try again.', { cause: error });
    }
    downloadBlob(prepared.download.blob, prepared.download.filename);
    return prepared.conflicts;
  }, []);

  const result = useMemo<LorebookResult>(
    () => ({
      lorebookListItems,
      currentLorebook,
      pendingReplacement,
      isLoading,
      error,
    }),
    [lorebookListItems, currentLorebook, pendingReplacement, isLoading, error],
  );

  const operations: LorebookOperations = {
    createLorebook,
    createAndOpenLinkedLorebook,
    openLorebook,
    dismissReplacement,
    closeLorebook,
    deleteLorebook,
    updateLorebook,
    duplicateLorebook,
    refreshLorebooks,
    importLorebookFile,
    exportLorebook,
  };

  return [result, operations];
}
