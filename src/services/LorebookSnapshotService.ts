/**
 * Snapshot / history for standalone vault lorebooks.
 */

import Dexie from 'dexie';
import { characterDb } from '../db/CharacterDatabase';
import {
  captureVaultRevision,
  cloneBookForEmbed,
  cloneEmbeddedBook,
  embeddedMatchesVaultBook,
  EmbeddedBookDecisionExpired,
  lorebookAttachmentService,
  reconcileSynchronizedCardInTransaction,
  runLinkedLorebookTransaction,
  sameAttachmentRevision,
  sameEmbeddedBookRevision,
  sameLorebookContent,
  sameVaultRevision,
  synchronizedEmbeddedBookState,
  validateVaultSource,
  type EmbeddedBookReplacementDecision,
  type LorebookReplacement,
} from './LorebookAttachmentService';
import type {
  Character,
  CharacterLorebookAttachments,
  LorebookSnapshot,
  LorebookSnapshotMetadata,
  LorebookSnapshotPayload,
  SnapshotSource,
  VaultLorebook,
} from '../db/characterTypes';
import { createEmptyCharacterBook, lorebookAttachmentIdentity, sameLorebookAttachment } from '../db/characterTypes';

function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${stableSerialize(entryValue)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hashString(value: string): string {
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b1;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    hashA ^= code;
    hashA = Math.imul(hashA, 0x01000193);
    hashB ^= code;
    hashB = Math.imul(hashB, 0x85ebca6b);
  }
  return `${(hashA >>> 0).toString(16).padStart(8, '0')}${(hashB >>> 0).toString(16).padStart(8, '0')}`;
}

export async function computeLorebookPayloadHash(payload: LorebookSnapshotPayload): Promise<string> {
  const serialized = stableSerialize(payload);
  if (globalThis.crypto?.subtle) {
    const payloadBytes = new TextEncoder().encode(serialized);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', payloadBytes);
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return hashString(serialized);
}

export function buildLorebookSnapshotPayload(lorebook: VaultLorebook): LorebookSnapshotPayload {
  return {
    name: lorebook.name,
    description: lorebook.description,
    tags: [...(lorebook.tags ?? [])],
    book: lorebook.book ?? createEmptyCharacterBook(lorebook.name),
  };
}

export interface VaultBookReplacementDecision {
  vault: Pick<VaultLorebook, 'id' | 'createdAt' | 'updatedAt'>;
  card: Pick<Character, 'id' | 'createdAt' | 'updatedAt' | 'embeddedBookRevision'>;
  attachment: Pick<CharacterLorebookAttachments, 'attachmentId' | 'updatedAt'>;
}

type OpenLinkedLorebook = LorebookReplacement & { replacement?: VaultBookReplacementDecision };

function linkedOwnerTables() {
  return [characterDb.lorebooks, characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments];
}

async function readEmbeddedSource(lorebookId: string, characterId: string) {
  const vault = await characterDb.getLorebook(lorebookId);
  if (!vault) throw new EmbeddedBookDecisionExpired('Lorebook not found');
  const card = await characterDb.getCharacter(characterId);
  const link = await characterDb.getCharacterLorebookAttachments(characterId);
  if (!card || link?.lorebookIds.at(-1) !== lorebookId) {
    throw new EmbeddedBookDecisionExpired('The linked character or its attachment changed.');
  }
  const fallbackName = card.name ? `${card.name}'s Lorebook` : 'Character Lorebook';
  const embedded = card.data.characterBook;
  return { vault, card, link, fallbackName, book: embedded && cloneEmbeddedBook(embedded, fallbackName) };
}

type LinkedEmbeddedSource = Awaited<ReturnType<typeof readEmbeddedSource>>;

function replacementDecision({ vault, card, link }: LinkedEmbeddedSource): VaultBookReplacementDecision {
  return {
    vault: { id: vault.id, createdAt: vault.createdAt, updatedAt: vault.updatedAt },
    card: { id: card.id, createdAt: card.createdAt, updatedAt: card.updatedAt, embeddedBookRevision: card.embeddedBookRevision },
    attachment: { attachmentId: link.attachmentId, updatedAt: link.updatedAt },
  };
}

export class LorebookSnapshotService {
  private async keepOpenBaseline(lorebookId: string): Promise<boolean> {
    const existing = await characterDb.getLorebookSnapshotMetadata(lorebookId);
    const openSnapshots = existing.filter((meta) => meta.source === 'open');
    // Open snapshots stay newest-first among themselves; keep the oldest baseline.
    for (const snapshot of openSnapshots.slice(0, -1)) await characterDb.deleteLorebookSnapshot(snapshot.id);
    return openSnapshots.length > 0;
  }

  async createFromLorebook(
    lorebook: VaultLorebook,
    source: SnapshotSource,
  ): Promise<LorebookSnapshot | null> {
    if (source === 'open' && await this.keepOpenBaseline(lorebook.id)) return null;
    return characterDb.createLorebookSnapshot(await this.prepareSnapshot(lorebook, source));
  }

  async openWithBaseline(lorebook: VaultLorebook): Promise<VaultLorebook> {
    return runLinkedLorebookTransaction(async () => {
      const { book } = await lorebookAttachmentService.prepareVaultSource(lorebook.id, captureVaultRevision(lorebook));
      const snapshot = await this.prepareSnapshot(book, 'open');
      const current = await lorebookAttachmentService.readVaultDecision(book.id, captureVaultRevision(book));
      if (!sameVaultRevision(book, current)) {
        throw new EmbeddedBookDecisionExpired('The vault lorebook changed. Try again.');
      }
      if (!await this.keepOpenBaseline(current.id)) await characterDb.createLorebookSnapshot(snapshot);
      return current;
    });
  }

  async prepareSnapshot(lorebook: VaultLorebook, source: SnapshotSource) {
    const payload = buildLorebookSnapshotPayload(lorebook);
    const hash = computeLorebookPayloadHash(payload);
    const payloadHash = await (Dexie.currentTransaction ? Dexie.waitFor(hash) : hash);
    return {
      lorebookId: lorebook.id,
      source,
      payload,
      payloadHash,
    };
  }

  async pushEmbedded(
    lorebookId: string,
    editorCard: Pick<Character, 'id' | 'createdAt' | 'embeddedBookRevision'>,
    decision?: EmbeddedBookReplacementDecision,
  ): Promise<OpenLinkedLorebook> {
    const checkOpen = async (source: LinkedEmbeddedSource): Promise<OpenLinkedLorebook | undefined> => {
      const { vault, card, link } = source;
      if (decision) {
        if (!sameEmbeddedBookRevision(decision, card)
          || !sameLorebookAttachment(decision.attachment, lorebookAttachmentIdentity(link)) || !decision.vault) {
          throw new EmbeddedBookDecisionExpired('The linked lorebook changed. Open it again to review the current copies.');
        }
        await validateVaultSource(decision.vault, vault, true);
      }
      if (card.createdAt !== editorCard.createdAt) throw new EmbeddedBookDecisionExpired('The linked character changed.');
      const opened = { ...vault, conflicts: [] };
      const embedded = card.data.characterBook;
      if (!embedded) return opened;

      const sync = link.synchronization?.lorebookId === lorebookId ? link.synchronization : undefined;
      const synchronized = synchronizedEmbeddedBookState(sync?.baseline, card);
      if (synchronized === 'matched') {
        if (sync?.conflict && await reconcileSynchronizedCardInTransaction(link, vault, card)) {
          return { ...(await characterDb.getLorebook(lorebookId) ?? vault), conflicts: [] };
        }
        return opened;
      }
      if (embeddedMatchesVaultBook(embedded, cloneBookForEmbed(vault))) return opened;
      if (synchronized === 'unknown') return { ...opened, replacement: replacementDecision(source) };
      if (!sameEmbeddedBookRevision(editorCard, card)) throw new EmbeddedBookDecisionExpired('The embedded lorebook changed. Reopen it before pushing again.');
    };

    const { prepared, opened } = await runLinkedLorebookTransaction(async () => {
      const prepared = await readEmbeddedSource(lorebookId, editorCard.id);
      const opened = await checkOpen(prepared);
      if (decision || (opened && !opened.replacement)) return { prepared, opened };
      await lorebookAttachmentService.prepareLinkedDecision(editorCard.id, lorebookAttachmentIdentity(prepared.link), lorebookId, editorCard.createdAt);
      const reconciled = await readEmbeddedSource(lorebookId, editorCard.id);
      return { prepared: reconciled, opened: await checkOpen(reconciled) };
    });
    return opened ?? this.commitEmbeddedReplacement(prepared, checkOpen, true);
  }

  async getEmbeddedReplacementDecision(lorebookId: string, characterId: string): Promise<VaultBookReplacementDecision | undefined> {
    return characterDb.transaction('r', linkedOwnerTables(), async () => {
      const source = await readEmbeddedSource(lorebookId, characterId);
      await validateVaultSource(captureVaultRevision(source.vault), source.vault, true);
      const embedded = source.card.data.characterBook;
      if (embedded && !embeddedMatchesVaultBook(embedded, cloneBookForEmbed(source.vault))) {
        return replacementDecision(source);
      }
    });
  }

  async replaceEmbeddedInVault(decision: VaultBookReplacementDecision): Promise<LorebookReplacement> {
    const validate = ({ card, link, book }: LinkedEmbeddedSource) => {
      if (!book || !sameEmbeddedBookRevision(decision.card, card)
        || !sameAttachmentRevision(decision.attachment, link)) {
        throw new EmbeddedBookDecisionExpired('The linked lorebook changed. Reopen it from the character to review the replacement again.');
      }
    };
    const prepared = await characterDb.transaction('r', linkedOwnerTables(), async () => {
      const source = await readEmbeddedSource(decision.vault.id, decision.card.id);
      validate(source);
      await validateVaultSource(decision.vault, source.vault, true);
      return source;
    });
    return this.commitEmbeddedReplacement(prepared, async (latest) => { validate(latest); return undefined; });
  }

  private async commitEmbeddedReplacement(
    prepared: LinkedEmbeddedSource,
    revalidate: (latest: LinkedEmbeddedSource) => Promise<OpenLinkedLorebook | undefined>,
    preserveLegacyEntries = false,
  ): Promise<OpenLinkedLorebook> {
    const snapshot = await this.prepareSnapshot(prepared.vault, 'auto');
    return characterDb.transaction('rw', [
      ...linkedOwnerTables(), characterDb.lorebookListIndex,
      characterDb.lorebookSnapshots, characterDb.lorebookSnapshotIndex,
      characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads,
    ], async () => {
      const latest = await readEmbeddedSource(prepared.vault.id, prepared.card.id);
      await validateVaultSource(captureVaultRevision(prepared.vault), latest.vault, true);
      const opened = await revalidate(latest);
      if (opened) return opened;
      if (!latest.book || !prepared.book || !sameLorebookContent(latest.book, prepared.book)
        || !sameAttachmentRevision(latest.link, prepared.link) || !sameVaultRevision(latest.vault, prepared.vault)) {
        throw new EmbeddedBookDecisionExpired('The linked lorebook changed while preparing the replacement.');
      }
      await characterDb.createLorebookSnapshot(snapshot);
      return lorebookAttachmentService.writeEmbeddedToVault(latest.vault.id, latest.book, latest.fallbackName, latest.card.id, preserveLegacyEntries);
    });
  }

  async listMetadata(lorebookId: string): Promise<LorebookSnapshotMetadata[]> {
    return characterDb.getLorebookSnapshotMetadata(lorebookId);
  }

  async getById(snapshotId: string): Promise<LorebookSnapshot | undefined> {
    return characterDb.getLorebookSnapshotById(snapshotId);
  }

  async delete(snapshotId: string): Promise<void> {
    const existing = await characterDb.getLorebookSnapshotById(snapshotId);
    if (existing?.source === 'open') {
      throw new Error('The opened baseline cannot be deleted');
    }
    return characterDb.deleteLorebookSnapshot(snapshotId);
  }

  /**
   * Overwrite the opened baseline in place with the current lorebook.
   * Skips when the payload already matches.
   */
  async overwriteBaseline(
    lorebook: VaultLorebook,
    snapshotId: string,
  ): Promise<'updated' | 'skipped'> {
    const existing = await characterDb.getLorebookSnapshotById(snapshotId);
    if (!existing) {
      throw new Error('Snapshot not found');
    }
    if (existing.source !== 'open' || existing.lorebookId !== lorebook.id) {
      throw new Error('Only the opened baseline can be updated');
    }

    const { payload, payloadHash } = await this.prepareSnapshot(lorebook, 'open');
    if (existing.payloadHash === payloadHash) {
      return 'skipped';
    }

    await characterDb.overwriteLorebookSnapshot(snapshotId, payload, payloadHash);
    return 'updated';
  }

  /**
   * Restore a snapshot onto the live lorebook, then write a rollback snapshot of the result.
   */
  async restore(snapshotId: string): Promise<LorebookReplacement> {
    const snapshot = await characterDb.getLorebookSnapshotById(snapshotId);
    if (!snapshot) {
      throw new Error('Snapshot not found');
    }

    const updated = await lorebookAttachmentService.replaceVaultLorebook(snapshot.lorebookId, {
      name: snapshot.payload.name,
      description: snapshot.payload.description,
      tags: snapshot.payload.tags,
      book: snapshot.payload.book,
    }, { restoreHistory: true });

    await this.createFromLorebook(updated, 'rollback');
    return updated;
  }
}

export const lorebookSnapshotService = new LorebookSnapshotService();
