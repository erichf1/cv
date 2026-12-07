import { characterDb } from '../../db';
import { createEmptyCharacterBook, lorebookAttachmentIdentity, sameLorebookAttachment, type AgentSkill, type AIConfig, type Character, type CharacterBook, type CharacterLorebookAttachments, type CharacterSpec, type VaultLorebook } from '../../db/characterTypes';
import type { ChatReview, ChatRun, ChatRunThread } from '../../db/chatRunTypes';
import { uniqueLorebookEntries } from '../../db/lorebookEntryIdentity';
import { chatRunRepository } from '../../services/ChatRunRepository';
import { characterSnapshotService } from '../../services/CharacterSnapshotService';
import { customContextService } from '../../services/CustomContextService';
import {
  captureSavedEmbeddedSync,
  captureVaultRevision,
  cloneBookForEmbed,
  embeddedMatchesVaultBook,
  lorebookAttachmentService,
  matchesSynchronizedFingerprint,
  recordCardOnlyBookInTransaction,
  runLinkedLorebookTransaction,
  sameLorebookContent,
} from '../../services/LorebookAttachmentService';
import { lorebookSnapshotService } from '../../services/LorebookSnapshotService';
import { lorebookService } from '../../services/LorebookService';
import { flushChatOwner } from '../../utils/chatSessionFlush';
import { stableSerialize } from '../../utils/snapshotCompare';
import type { AgentHost } from '../core/types';
import { createCharacterHost } from '../hosts/character/createHost';
import { createLorebookHost } from '../hosts/lorebook/createHost';
import { applyBookDecisions, applySpecDecisions, defaultDecisions, entryReviewError, formatReviewOutcome } from '../review/diff';
import type { ReviewDecisions } from '../review/types';
import { conflictingReviewChanges, reviewAgainstLatest, reviewChanges } from './reviewConflicts';

export async function prepareOwnerHost(
  thread: ChatRunThread,
  config: AIConfig,
  skills: readonly AgentSkill[] | undefined,
  ownerCreatedAt?: string,
): Promise<{ host: AgentHost; stagedReview: () => ChatReview | undefined; linkedLorebookId?: string; revision: { createdAt: string; updatedAt: string } }> {
  const owner = thread.ownerType === 'character'
    ? await characterDb.getCharacter(thread.ownerId)
    : await runLinkedLorebookTransaction(async () => (await lorebookAttachmentService.prepareVaultSource(thread.ownerId, { createdAt: ownerCreatedAt })).book);
  if (!owner) throw new Error('Chat owner is no longer available.');
  const context = await customContextService.getEnabledContent(thread.ownerId, thread.ownerType);
  const shared = { getCustomContext: async () => context, skills, cardTargetLanguage: config.cardTargetLanguage };
  const revision = { createdAt: owner.createdAt, updatedAt: owner.updatedAt };
  if ('data' in owner) {
    const book = owner.data.characterBook ?? createEmptyCharacterBook(owner.name);
    const attachment = await characterDb.getCharacterLorebookAttachments(owner.id);
    const linkedId = attachment?.lorebookIds.at(-1);
    const linked = linkedId ? await characterDb.getLorebook(linkedId) : undefined;
    const host = createCharacterHost({
      ...shared,
      getSpec: () => owner.data.spec,
      getBook: () => book,
      persist: async () => undefined,
    });
    return {
      host: { ...host, flush: undefined },
      revision,
      linkedLorebookId: linked && sameLorebookContent(book, linked.book) ? linked.id : undefined,
      stagedReview: () => {
        const payload = host.stagedReview();
        return payload && { kind: 'character', payload };
      },
    };
  }
  const host = createLorebookHost({ ...shared, getBook: () => owner.book, setBook: async () => undefined });
  return {
    host: { ...host, flush: undefined },
    revision,
    stagedReview: () => {
      const payload = host.stagedReview();
      return payload && { kind: 'lorebook', payload };
    },
  };
}

function ownerRevisionMatches(latest: Character | VaultLorebook, prepared: Character | VaultLorebook): boolean {
  return latest.createdAt === prepared.createdAt && latest.updatedAt === prepared.updatedAt
    && stableSerialize(latest) === stableSerialize(prepared);
}

export interface ReviewBase {
  book: CharacterBook;
  spec?: CharacterSpec;
}

export function needsCardOnlyReview(run: ChatRun, attachment: CharacterLorebookAttachments | undefined): boolean {
  const original = run.ownerBase?.attachment;
  return !!(original || run.linkedLorebookId || attachment?.lorebookIds.length)
    && !sameLorebookAttachment(original, lorebookAttachmentIdentity(attachment));
}

export async function saveOwnerReview(
  run: ChatRun,
  review: ChatReview,
  decisions?: ReviewDecisions | null,
  displayed?: ReviewBase,
  destination?: 'card-only',
): Promise<{ conflicts: boolean; cardOnlyRequired?: boolean; outcome?: string; expiredEntries?: boolean; invalidEntries?: boolean; renumbered?: Map<number, number> }> {
  const changes = reviewChanges(review);
  const instructions = decisions === undefined ? defaultDecisions(changes) : decisions;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await flushChatOwner(run.ownerType, run.ownerId);
    if (review.payload.proposedBook) {
      const linkedId = run.ownerType === 'lorebook' ? run.ownerId
        : (await characterDb.getCharacterLorebookAttachments(run.ownerId))?.lorebookIds.at(-1);
      if (linkedId) {
        if (run.ownerType === 'character') await flushChatOwner('lorebook', linkedId);
        const linkedCards = await characterDb.getCharacterIdsLinkedToLorebook(linkedId);
        await Promise.all(linkedCards.filter((id) => id !== run.ownerId).map((id) => flushChatOwner('character', id)));
      }
    }
    const prepared = review.kind === 'character'
      ? await characterDb.getCharacter(run.ownerId)
      : await characterDb.getLorebook(run.ownerId);
    if (!prepared || prepared.createdAt !== run.ownerBase?.createdAt) throw new Error('Chat owner is no longer available.');
    const snapshot = instructions && Object.values(instructions).some((decision) => decision.approved)
      ? 'data' in prepared
        ? await characterSnapshotService.prepareSnapshot(prepared, 'auto')
        : await lorebookSnapshotService.prepareSnapshot(prepared, 'auto')
      : undefined;
    const result = await characterDb.transaction('rw', [
      characterDb.chatRuns,
      characterDb.characters, characterDb.characterListIndex,
      characterDb.snapshots, characterDb.snapshotIndex, characterDb.storedImages,
      characterDb.lorebooks, characterDb.lorebookListIndex,
      characterDb.lorebookSnapshots, characterDb.lorebookSnapshotIndex,
      characterDb.characterLorebookAttachments,
    ], async () => {
      const current = await chatRunRepository.guard(run);
      if (current.receipt) {
        const { outcome, expiredEntries, invalidEntries, renumbered } = current.receipt;
        return { conflicts: false, outcome, ...(expiredEntries && { expiredEntries }), ...(invalidEntries && { invalidEntries }), renumbered: new Map(renumbered) };
      }
      const latest = review.kind === 'character'
        ? await characterDb.getCharacter(run.ownerId)
        : await characterDb.getLorebook(run.ownerId);
      if (!latest || !ownerRevisionMatches(latest, prepared)) return undefined;
      if ('book' in latest && instructions && Object.values(instructions).some(decision => decision.approved)) {
        const reconciled = await lorebookAttachmentService.prepareVaultSource(latest.id, captureVaultRevision(latest));
        if (!ownerRevisionMatches(reconciled.book, latest)) return undefined;
      }
      const book = 'data' in latest
        ? latest.data.characterBook ?? createEmptyCharacterBook(latest.name)
        : latest.book;
      const spec = 'data' in latest ? latest.data.spec : undefined;
      const operations = reviewAgainstLatest(review, book, spec, latest.entryIdentityRemaps);
      if (decisions && displayed) {
        if (Object.keys(decisions).length === 0 && operations.length > 0) return { conflicts: true };
        const forConflicts: ChatReview = review.kind === 'character' ? {
          ...review, payload: { ...review.payload, originalBook: displayed.book, originalSpec: displayed.spec ?? review.payload.originalSpec },
        } : { ...review, payload: { ...review.payload, originalBook: displayed.book } };
        const conflicts = conflictingReviewChanges(review, book, 'data' in latest ? latest.data.spec : undefined, forConflicts);
        if (operations.some(change => change.kind !== 'greetings' && change.kind !== 'greeting'
          && !change.unresolved && decisions[change.id]?.approved && conflicts.has(change.id))) return { conflicts: true };
        const displayedRows = uniqueLorebookEntries(displayed.book);
        if (operations.some(change => {
          if (change.kind !== 'entry-updated' || change.unresolved || !decisions[change.id]?.approved) return false;
          const { edited, editedKeys } = decisions[change.id];
          const original = displayedRows.get(change.entryId);
          return (edited !== undefined && original?.content !== change.beforeContent)
            || (editedKeys !== undefined && stableSerialize(original?.keys) !== stableSerialize(change.beforeKeys));
        })) return { conflicts: true };
        const approvedGreeting = (change: (typeof operations)[number]) =>
          (change.kind === 'greeting' || change.kind === 'greetings') && decisions[change.id]?.approved;
        const displayedGreetings = reviewAgainstLatest(review, displayed.book, displayed.spec).filter(approvedGreeting);
        if (stableSerialize(operations.filter(approvedGreeting)) !== stableSerialize(displayedGreetings)) return { conflicts: true };
      }
      if (decisions === undefined) {
        const conflicts = conflictingReviewChanges(review, book, 'data' in latest ? latest.data.spec : undefined);
        if (conflicts.size || operations.some(change => change.unresolved || entryReviewError(change)
          || (change.kind === 'greetings' && change.requiresApproval))) {
          return { conflicts: true };
        }
      }

      const renumbered = new Map<number, number>();
      const committed = new Set<string>();
      const invalid = new Set<string>();
      let ownerRevision: string | undefined;
      if (instructions && review.kind === 'character' && 'data' in latest) {
        const updatedSpec = applySpecDecisions(latest.data.spec, operations, instructions, committed);
        const updatedBook = review.payload.proposedBook
          && applyBookDecisions(book, review.payload.proposedBook, operations, instructions, renumbered, committed, invalid);
        if (decisions === undefined && invalid.size) return { conflicts: true };
        const attachment = updatedBook
          ? await characterDb.getCharacterLorebookAttachments(run.ownerId)
          : undefined;
        const cardOnly = decisions != null && destination === 'card-only';
        if (updatedBook && !cardOnly && needsCardOnlyReview(current, attachment)) {
          return { conflicts: true, cardOnlyRequired: true };
        }
        const linkedId = attachment?.lorebookIds.at(-1);
        const linked = linkedId ? await characterDb.getLorebook(linkedId) : undefined;
        const previousBook = latest.data.characterBook;
        const vaultBook = linked && cloneBookForEmbed(linked);
        const linkedMatches = previousBook && vaultBook && embeddedMatchesVaultBook(previousBook, vaultBook);
        if (updatedBook && !cardOnly && (linked || current.linkedLorebookId) && !linkedMatches) {
          const wouldReconcile = attachment && linkedId && vaultBook && !embeddedMatchesVaultBook(updatedBook, vaultBook)
            && matchesSynchronizedFingerprint(attachment, linkedId, latest, updatedBook);
          if (decisions === undefined || linked?.id === current.linkedLorebookId || wouldReconcile) return { conflicts: true };
        }
        if (updatedSpec || updatedBook) {
          if (snapshot && 'characterId' in snapshot) await characterDb.createSnapshot(snapshot);
          const saved = await characterDb.updateCharacter(run.ownerId, {
            name: (updatedSpec ?? latest.data.spec).name,
            data: { ...latest.data, spec: updatedSpec ?? latest.data.spec, characterBook: updatedBook ?? latest.data.characterBook },
          });
          ownerRevision = saved.updatedAt;
          if (updatedBook && linked && attachment) {
            if (cardOnly) {
              await recordCardOnlyBookInTransaction(attachment, linked, saved);
            } else {
              const result = await lorebookAttachmentService.syncSavedEmbedded(
                captureSavedEmbeddedSync(attachment, previousBook, saved), 'review',
              );
              if (result.pushedToVault) {
                ownerRevision = (await characterDb.getCharacter(run.ownerId))?.updatedAt ?? saved.updatedAt;
              }
            }
          }
        }
      } else if (instructions && review.kind === 'lorebook' && 'book' in latest) {
        const update = applyBookDecisions(book, review.payload.proposedBook, operations, instructions, renumbered, committed, invalid);
        if (decisions === undefined && invalid.size) return { conflicts: true };
        if (update) {
          if (snapshot && 'lorebookId' in snapshot) await characterDb.createLorebookSnapshot(snapshot);
          const rename = review.payload.originalBook.name !== review.payload.proposedBook.name && book.name !== update.name;
          const saved = await lorebookService.updateBook(run.ownerId, update, rename);
          await lorebookAttachmentService.writeVaultToLinkedCharacters(run.ownerId, saved, undefined, { previousBook: cloneBookForEmbed(latest) });
          ownerRevision = (await characterDb.getLorebook(run.ownerId))?.updatedAt ?? saved.updatedAt;
        }
      }
      const outcome = decisions === undefined ? undefined : formatReviewOutcome(operations, decisions, renumbered, committed);
      const expiredEntries = !!decisions && operations.some(change => change.unresolved
        && (change.kind === 'entry-updated' || change.kind === 'entry-deleted'));
      const invalidEntries = invalid.size > 0;
      await characterDb.chatRuns.update([run.ownerType, run.ownerId, run.panel], {
        receipt: { runId: run.id, ownerRevision, outcome, ...(expiredEntries && { expiredEntries }),
          ...(invalidEntries && { invalidEntries }), renumbered: [...renumbered] },
      });
      return { conflicts: false, outcome, ...(expiredEntries && { expiredEntries }), ...(invalidEntries && { invalidEntries }), renumbered };
    });
    if (result) return result;
  }
  return { conflicts: true };
}
