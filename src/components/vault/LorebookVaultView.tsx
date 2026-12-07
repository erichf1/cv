/**
 * Lorebook tab content for the home vault.
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Book,
  Copy,
  Download,
  Loader2,
  Plus,
  Trash2,
  User,
  Users,
} from 'lucide-react';
import type { CharacterListItem, LorebookAttachmentIdentity, LorebookListItem } from '../../db/characterTypes';
import { useCharacterContext, useLorebookContext } from '../../context';
import {
  EmbeddedBookDecisionExpired, lorebookAttachmentService, vaultListSelectionRevision, type EmbeddedBookReplacementDecision, type VaultBookRevision,
} from '../../services/LorebookAttachmentService';
import { ChatEditorHandoffSuperseded, releaseChatEditors, runChatEditorOpen } from '../../utils/chatSessionFlush';
import { captureListLorebook, prepareVaultDeletion, type VaultDeletionDecision } from '../../hooks/useLorebook';
import { showEphemeralToast } from '../../utils/ephemeralToast';
import { showLinkedLorebookConflicts } from '../../utils/linkedLorebookFeedback';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { useLocale } from '../../i18n';
import { useLibraryList } from '../../hooks/useLibraryList';

type LinkedTileCharacter = CharacterListItem & { attachment: LorebookAttachmentIdentity };

const readLinkedCharacters = () => lorebookAttachmentService.listLinkedCharacterAttachments();
const reportLinkLoadError = (error: Error) => console.error('Failed to load lorebook links:', error);

function formatRelative(iso?: string): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const diff = Date.now() - date.getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return date.toLocaleDateString();
}

function LinkedCharactersOnCard({
  characters,
  onOpenCharacter,
}: {
  characters: LinkedTileCharacter[];
  onOpenCharacter: (character: LinkedTileCharacter) => void;
}): React.ReactElement | null {
  const { t } = useLocale();
  if (characters.length === 0) return null;

  const preview = characters.slice(0, 3);
  const extra = characters.length - preview.length;
  const names = characters
    .slice(0, 2)
    .map((item) => item.name || 'Untitled')
    .join(', ');

  return (
    <div className="mt-2.5 flex items-center gap-2">
      <Users className="h-3 w-3 shrink-0 text-fg-subtle" />
      <div className="flex shrink-0 -space-x-1.5">
        {preview.map((character) => (
          <button
            key={character.id}
            type="button"
            title={t('Open {value1}', { value1: character.name || 'character' })}
            onClick={(event) => {
              event.stopPropagation();
              onOpenCharacter(character);
            }}
            className="relative h-6 w-6 overflow-hidden rounded-full border border-surface bg-muted ring-1 ring-border transition-transform hover:z-10 hover:scale-110"
          >
            {character.thumbnailData ? (
              <img
                src={character.thumbnailData}
                alt=""
                className="h-full w-full object-cover"
              />
            ) : (
              <span className="flex h-full w-full items-center justify-center text-fg-subtle">
                <User className="h-3 w-3" />
              </span>
            )}
          </button>
        ))}
        {extra > 0 && (
          <span className="relative flex h-6 w-6 items-center justify-center rounded-full border border-surface bg-muted text-[9px] font-semibold text-fg-muted ring-1 ring-border">
            +{extra}
          </span>
        )}
      </div>
      <p className="min-w-0 truncate text-[11px] text-fg-muted">
        {names}
        {characters.length > 2 ? ` +${characters.length - 2}` : ''}
      </p>
    </div>
  );
}

export function LorebookVaultView({
  searchQuery,
  onRequestCreate,
}: {
  searchQuery: string;
  onRequestCreate: () => void;
}): React.ReactElement {
  const { t } = useLocale();
  const {
    lorebookListItems,
    isLoading,
    openLorebook,
    deleteLorebook,
    duplicateLorebook,
    exportLorebook,
  } = useLorebookContext();
  const { characterListItems, openCharacter } = useCharacterContext();

  const [links, refreshLinks] = useLibraryList(readLinkedCharacters, reportLinkLoadError, 'Failed to load lorebook links');
  const [pendingDelete, setPendingDelete] = useState<VaultDeletionDecision | null>(null);
  const [failedOperation, setFailedOperation] = useState<{ title: string; message: string; retry: () => void } | null>(null);

  useEffect(() => { void refreshLinks(); }, [lorebookListItems, refreshLinks]);

  const charactersById = useMemo(() => {
    const map = new Map<string, CharacterListItem>();
    for (const item of characterListItems) {
      map.set(item.id, item);
    }
    return map;
  }, [characterListItems]);

  const linkedByBook = useMemo(() => {
    const result = new Map<string, LinkedTileCharacter[]>();
    for (const { characterId, attachment } of links) {
      const character = charactersById.get(characterId);
      if (!character) continue;
      const linked = { ...character, attachment };
      const list = result.get(attachment.lorebookId);
      if (list) list.push(linked);
      else result.set(attachment.lorebookId, [linked]);
    }
    for (const list of result.values()) {
      list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    }
    return result;
  }, [links, charactersById]);

  const runOperation = async (title: string, operation: () => Promise<void>) => {
    setFailedOperation(null);
    try {
      await operation();
    } catch (error) {
      if (error instanceof ChatEditorHandoffSuperseded) return;
      const message = error instanceof Error ? t(error.message) : t('Please try again.');
      showEphemeralToast({ type: 'error', title: t(title), message });
      if (!(error instanceof EmbeddedBookDecisionExpired)) {
        setFailedOperation({ title, message, retry: () => void runOperation(title, operation) });
      }
    }
  };

  const handleOpen = (book: LorebookListItem) => {
    const { id } = book;
    let selectedCreatedAt = book.createdAt;
    return runOperation('Could not open lorebook', () => runChatEditorOpen(async request => {
      // Older list rows have only a saved revision. Resolve their incarnation once for Retry.
      selectedCreatedAt ??= (await lorebookAttachmentService.readVaultDecision(id, vaultListSelectionRevision(book))).createdAt;
      await openLorebook(id, { createdAt: selectedCreatedAt, request });
    }));
  };

  const reviewLinkedCopies = async (id: string, linkedDecision: EmbeddedBookReplacementDecision): Promise<void> => {
    try {
      await runChatEditorOpen(async request => {
        await releaseChatEditors();
        await openLorebook(id, { linkedDecision, request });
      });
    } catch (error) {
      if (error instanceof ChatEditorHandoffSuperseded) return;
      showEphemeralToast({
        type: 'error',
        title: t('Could not open linked lorebook'),
        message: error instanceof Error ? t(error.message) : t('Please try again.'),
        durationMs: 10000,
        action: error instanceof EmbeddedBookDecisionExpired ? undefined
          : { label: t('Retry'), onClick: () => void reviewLinkedCopies(id, linkedDecision) },
      });
    }
  };

  const openLinkedCharacter = (book: LorebookListItem, selected: LinkedTileCharacter) => {
    const { id: characterId, createdAt, attachment } = selected;
    let expected: EmbeddedBookReplacementDecision | undefined;
    return runOperation('Could not open linked character', () => runChatEditorOpen(async request => {
      await releaseChatEditors();
      request.assertCurrent();
      if (!expected) {
        const { decision, conflicts } = await lorebookAttachmentService.prepareCharacterDecision(characterId, {
          createdAt, attachment,
          vault: { id: book.id, ...vaultListSelectionRevision(book) },
        });
        request.assertCurrent();
        expected = decision;
        showLinkedLorebookConflicts(conflicts, t);
      }
      await openCharacter(characterId, { linkedDecision: expected, request });
    }));
  };

  const handleDuplicate = (item: LorebookListItem) => {
    let expected: VaultBookRevision | undefined;
    return runOperation('Failed to copy lorebook', async () => {
      expected ??= await captureListLorebook(item.id, vaultListSelectionRevision(item));
      await duplicateLorebook(item.id, `${item.name} (Copy)`, expected);
    });
  };

  const handleExport = (item: LorebookListItem) => {
    let expected: VaultBookRevision | undefined;
    return runOperation('Could not export lorebook', async () => {
      expected ??= await captureListLorebook(item.id, vaultListSelectionRevision(item));
      const conflicts = await exportLorebook(item.id, expected);
      for (const decision of conflicts) {
        const name = charactersById.get(decision.characterId)?.name;
        showEphemeralToast({
          type: 'info',
          title: t('Linked lorebook sync is pending'),
          message: name
            ? t('The embedded lorebook in {name} differs from the exported vault book. Both copies were preserved.', { name })
            : t('The embedded lorebook differs from the exported vault book. Both copies were preserved.'),
          durationMs: 10000,
          action: { label: t('Review linked copies'), onClick: () => void reviewLinkedCopies(item.id, decision) },
        });
      }
    });
  };

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return lorebookListItems;
    return lorebookListItems.filter((item) => {
      if (
        item.name.toLowerCase().includes(q) ||
        (item.description || '').toLowerCase().includes(q) ||
        item.tags.some((tag) => tag.toLowerCase().includes(q))
      ) {
        return true;
      }
      const linked = linkedByBook.get(item.id);
      return Boolean(linked?.some((character) => character.name.toLowerCase().includes(q)));
    });
  }, [lorebookListItems, searchQuery, linkedByBook]);

  const handleDelete = (item: LorebookListItem) => runOperation('Delete failed', async () => {
    setPendingDelete(await prepareVaultDeletion(item.id, vaultListSelectionRevision(item)));
  });

  const handleConfirmDelete = async () => {
    if (!pendingDelete) return;
    const decision = pendingDelete;
    setPendingDelete(null);
    await runOperation('Delete failed', () => deleteLorebook(decision.vault.id, decision));
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between text-sm text-fg-muted">
        <span>
          {filtered.length === lorebookListItems.length
            ? t('{length} lorebook{value2}', { length: lorebookListItems.length, value2: lorebookListItems.length === 1 ? '' : 's' })
            : t('{length} of {value2}', { length: filtered.length, value2: lorebookListItems.length })}
        </span>
      </div>

      {isLoading ? (
        <div className="flex justify-center py-16">
          <Loader2 className="h-8 w-8 animate-spin text-fg-subtle" />
        </div>
      ) : filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border px-6 py-16 text-center">
          <Book className="mb-3 h-12 w-12 text-fg-subtle opacity-50" />
          <p className="text-sm font-medium text-fg-muted">
            {searchQuery ? t('No lorebooks match your search') : t('No lorebooks yet')}
          </p>
          <p className="mt-1 max-w-sm text-xs text-fg-subtle">
            {t('Create a standalone world info book or import a SillyTavern lorebook JSON. Books are not tied to a character unless you attach them later.')}
          </p>
          {!searchQuery && (
            <button
              type="button"
              onClick={onRequestCreate}
              className="mt-4 inline-flex items-center gap-2 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-accent-fg"
            >
              <Plus className="h-4 w-4" />
              {t('New Lorebook')}
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((item) => (
            <article
              key={item.id}
              className="group flex flex-col rounded-2xl border border-border bg-surface p-4 shadow-sm transition-colors hover:border-accent/40"
            >
              <button
                type="button"
                onClick={() => void handleOpen(item)}
                className="min-w-0 flex-1 text-left"
              >
                <div className="mb-2 flex items-start gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-muted">
                    <Book className="h-5 w-5 text-accent" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="truncate text-sm font-semibold text-fg group-hover:text-accent">
                      {item.name}
                    </h3>
                    <p className="mt-0.5 line-clamp-2 text-xs text-fg-muted">
                      {item.description || t('No description')}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-fg-subtle">
                  <span>
                    {item.entryCount} entr{item.entryCount === 1 ? 'y' : 'ies'}
                  </span>
                  <span>{item.totalTokens.toLocaleString()}{' '}{t('tokens')}</span>
                  <span>{t('Updated')}{' '}{formatRelative(item.updatedAt)}</span>
                </div>
              </button>
              <LinkedCharactersOnCard
                characters={linkedByBook.get(item.id) ?? []}
                onOpenCharacter={(character) => void openLinkedCharacter(item, character)}
              />
              <div className="mt-3 flex items-center gap-1 border-t border-border pt-3">
                <button
                  type="button"
                  onClick={() => void handleExport(item)}
                  className="rounded-lg p-2 text-fg-muted hover:bg-hover hover:text-fg"
                  title={t('Export')}
                >
                  <Download className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleDuplicate(item)}
                  className="rounded-lg p-2 text-fg-muted hover:bg-hover hover:text-fg"
                  title={t('Duplicate')}
                >
                  <Copy className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => void handleDelete(item)}
                  className="ml-auto rounded-lg p-2 text-fg-muted hover:bg-danger-soft hover:text-danger"
                  title={t('Delete')}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </article>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('Delete lorebook "{value1}"?', { value1: pendingDelete?.name ?? '' })}
        message={t('This cannot be undone.')}
        variant="danger"
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setPendingDelete(null)}
      />
      <ConfirmDialog
        open={failedOperation !== null}
        title={failedOperation?.title ?? ''}
        message={failedOperation?.message ?? ''}
        confirmLabel={t('Retry')}
        cancelLabel={t('Discard')}
        onConfirm={() => failedOperation?.retry()}
        onCancel={() => setFailedOperation(null)}
      />
    </div>
  );
}
