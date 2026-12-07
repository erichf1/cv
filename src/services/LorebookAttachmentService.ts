/**
 * Vault-local character ↔ standalone lorebook attachments.
 */

import Dexie, { type Table } from 'dexie';
import { v5 as uuidv5 } from 'uuid';
import { characterDb } from '../db/CharacterDatabase';
import type {
  Character,
  CharacterBook,
  CharacterListItem,
  CharacterLorebookAttachments,
  LorebookEntry,
  LorebookListItem,
  LorebookEntryIdentityRemap,
  LorebookAttachmentIdentity,
  UpdateCharacterInput,
  UpdateVaultLorebookInput,
  VaultLorebook,
} from '../db/characterTypes';
import { createEmptyCharacterBook, lorebookAttachmentIdentity, sameLorebookAttachment } from '../db/characterTypes';
import { identifyLorebookEntry, identifyNewLorebookEntries, identifyRestoredLorebookEntries, remapLorebookEntryIdentity, resolveLorebookEntryIdentity, sameLorebookEntry, uniqueLorebookEntries, updateLorebookEntryIdentityRemaps } from '../db/lorebookEntryIdentity';
import { stableSerialize } from '../utils/snapshotCompare';
import { chatRunRepository } from './ChatRunRepository';
import { normalizeCardBook } from './LorebookConverter';
import { applyEmbeddedBookEdit, composeEmbeddedBookEdits, diffEmbeddedBook, EntryConfirmationExpired, hasLorebookEntryGeneration, remapBookEntryIdentities, remapEmbeddedBookEdit, type EmbeddedBookEdit, type EntryEdit } from './embeddedBookEdits';
import { BodyAcceptanceExpired, BodyChangeTracker, BodyCopyTransitions, cardBodyRevision, type BodyAcceptance, ManualBodyConflict, vaultBodyRevision } from './lorebookBodyChanges';

type DestinationRevision = Pick<Character, 'createdAt' | 'embeddedBookRevision'>;
type SynchronizedBook = NonNullable<NonNullable<CharacterLorebookAttachments['synchronization']>['baseline']>;
type AttachmentRevision = Pick<CharacterLorebookAttachments, 'attachmentId' | 'updatedAt'>;
type PendingEmbeddedSync = NonNullable<CharacterLorebookAttachments['pendingEmbeddedSync']>;
type PendingVaultSync = NonNullable<CharacterLorebookAttachments['pendingVaultSync']>;

export type EmbeddedBookReplacementDecision = DestinationRevision & {
  characterId: string;
  attachment: LorebookAttachmentIdentity | null;
  attachedVault: VaultBookRevision | null;
  vault?: VaultBookRevision;
  reconciledSource?: true;
};
export class EmbeddedBookDecisionExpired extends Error {}
export type VaultBookRevision = Pick<VaultLorebook, 'id' | 'createdAt' | 'updatedAt' | 'entryIdentityRemaps' | 'lorebookBodyRevisions'>;

export function vaultListSelectionRevision({ createdAt, updatedAt }: Pick<LorebookListItem, 'createdAt' | 'updatedAt'>) {
  return createdAt === undefined ? { updatedAt } : { createdAt };
}

export interface VaultKeyEdit {
  revision: VaultBookRevision;
  entry: LorebookEntry;
  field: keyof Pick<LorebookEntry, 'keys' | 'secondary_keys'>;
  keys: string[];
}

export type VaultBookEdit = { revision: VaultBookRevision; change: EmbeddedBookEdit }
  | { revision: VaultBookRevision; label: { before: string; after: string } }
  | { keys: readonly VaultKeyEdit[] };

export type SavedEmbeddedSync = {
  characterId: string;
  lorebookId: string;
  attachment: AttachmentRevision;
  revision: DestinationRevision;
} & ({ previousBook: CharacterBook; queued?: true } | { previousBook?: never; queued: true });

export interface EmbeddedDraftBase {
  attachment: LorebookAttachmentIdentity | null | undefined;
  characterId?: string;
  revision?: DestinationRevision;
  book?: CharacterBook;
  entryIdentityRemaps?: readonly LorebookEntryIdentityRemap[];
  lorebookBodyRevisions?: Character['lorebookBodyRevisions'];
  edits?: EmbeddedBookEdit[];
  unlink?: EmbeddedBookReplacementDecision;
  resolution?: { choice: 'saved' | 'draft' } & (
    { review: EmbeddedEntryReview } | { proposal: { book: CharacterBook | undefined } }
  );
}

interface EmbeddedEntryReview {
  edits: EmbeddedBookEdit[];
  conflicts: ReadonlyMap<number, string>;
  createsBook?: true;
  requiredEntries?: ReadonlyMap<number, string>;
  manualBodyConflicts?: readonly ManualBodyConflict[];
  reviewedBodyEdits?: readonly ManualBodyConflict[];
}

export function captureEmbeddedDraftBase(
  card: Character,
  attachment: EmbeddedDraftBase['attachment'],
): EmbeddedDraftBase {
  return {
    attachment, characterId: card.id, revision: destinationRevision(card), book: card.data.characterBook,
    ...(card.entryIdentityRemaps && { entryIdentityRemaps: card.entryIdentityRemaps }),
    ...(card.lorebookBodyRevisions && { lorebookBodyRevisions: card.lorebookBodyRevisions }),
  };
}

export function mergeEmbeddedDraftBases(left: EmbeddedDraftBase | undefined, right: EmbeddedDraftBase | undefined): EmbeddedDraftBase | undefined {
  const base = left?.revision ? left : right ?? left;
  if (!left || !right || !base) return base;
  return {
    ...base,
    attachment: sameLorebookAttachment(left.attachment, right.attachment) ? base.attachment : undefined,
    edits: left.edits && right.edits ? [...left.edits, ...right.edits] : left.edits ?? right.edits,
  };
}

export class EmbeddedDraftConflict extends Error {
  readonly fields: string[];
  readonly currentBase: EmbeddedDraftBase;
  readonly savedChoice: CharacterBook | undefined;
  readonly draftChoice: { book: CharacterBook | undefined } | undefined;
  readonly review: EmbeddedEntryReview | undefined;

  constructor(
    fields: string[],
    currentBase: EmbeddedDraftBase,
    savedChoice: CharacterBook | undefined,
    draftChoice: { book: CharacterBook | undefined } | undefined,
    review?: EmbeddedEntryReview,
  ) {
    super('The embedded lorebook changed while an edit was pending.');
    this.name = 'EmbeddedDraftConflict';
    this.fields = fields;
    this.currentBase = currentBase;
    this.savedChoice = savedChoice;
    this.draftChoice = draftChoice;
    this.review = review;
  }

  resolutionBase(choice: 'saved' | 'draft'): EmbeddedDraftBase {
    if (this.fields.includes('book') && this.draftChoice && !this.review?.createsBook) {
      return { ...this.currentBase, resolution: { choice, proposal: this.draftChoice } };
    }
    return { ...this.currentBase, resolution: this.review && { choice, review: this.review } };
  }
}

function resolveReviewedEmbeddedEntries(
  proposedBook: CharacterBook | undefined,
  base: EmbeddedDraftBase,
  currentBase: EmbeddedDraftBase,
  { choice, review }: Extract<NonNullable<EmbeddedDraftBase['resolution']>, { review: EmbeddedEntryReview }>,
  bodyTracker: BodyChangeTracker,
): CharacterBook | undefined {
  const plan = composeEmbeddedBookEdits(review.edits);
  if (review.createsBook) {
    if (stableSerialize(normalizeCardBook(base.book)) !== stableSerialize(normalizeCardBook(currentBase.book))) {
      const renewed = rebaseEmbeddedBookEdits(currentBase.book, review.edits, undefined, true, bodyTracker);
      throw new EmbeddedDraftConflict(renewed.fields, currentBase, renewed.savedChoice, renewed.draftChoice, renewed.review);
    }
    const replayCreation = plan.apply;
    return choice === 'saved' ? currentBase.book : replayCreation(undefined, { checkConfirmations: true, bodyTracker }).book;
  }
  const choiceOptions = () => choice === 'saved'
    ? { conflicts: new Set<string>(), requiredEntries: review.requiredEntries } : undefined;
  const { decisions } = plan.apply(base.book, choiceOptions());
  const guardedEntries = new Map(review.conflicts);
  const bodyEdits = review.edits.flatMap(edit => edit.entries).filter(hasGuardedBodyEdit);
  for (const entry of bodyEdits) {
    guardedEntries.set(entry.id, `entries.${entry.id}.content`);
  }
  for (const conflict of review.manualBodyConflicts ?? []) {
    guardedEntries.set(conflict.row.id, `entries.${conflict.row.id}.content`);
  }
  for (const [entry, decision] of decisions) {
    if (decision.apply && !guardedEntries.has(entry.id)) guardedEntries.set(entry.id, `entries.${entry.id}`);
  }
  const reviewed = normalizeCardBook(base.book)?.entries ?? [];
  const current = normalizeCardBook(currentBase.book)?.entries ?? [];
  const changed = [...guardedEntries].filter(([id]) => stableSerialize(reviewed.filter(entry => entry.id === id))
    !== stableSerialize(current.filter(entry => entry.id === id))
    || base.lorebookBodyRevisions?.[id] !== currentBase.lorebookBodyRevisions?.[id]);
  const renewReview = (tracker = bodyTracker) => {
    const rebased = rebaseEmbeddedBookEdits(currentBase.book, review.edits, new Map([...(review.requiredEntries ?? []), ...changed]), false, tracker);
    if (rebased.fields.length) {
      throw new EmbeddedDraftConflict(rebased.fields, currentBase, rebased.savedChoice, rebased.draftChoice, rebased.review);
    }
    return rebased.savedChoice;
  };
  if (changed.length || !!base.book !== !!currentBase.book) return renewReview();

  // Replay placements against the live anchors before merging ordinary field changes.
  const reviewedWithEntries = plan.apply(base.book, { replay: decisions }).book;
  const currentWithEntries = plan.apply(currentBase.book, { replay: decisions, checkConfirmations: true }).book;
  const fields = diffEmbeddedBook(reviewedWithEntries, proposedBook);
  const conflicts = new Set<string>();
  const resolved = fields ? applyEmbeddedBookEdit(currentWithEntries, fields, { conflicts }) : currentWithEntries;
  if (conflicts.size) return renewReview();
  const duplicates = review.edits.flatMap(edit => edit.duplicate ? edit.entries.flatMap(entry =>
    entry.id === edit.duplicate?.id && !entry.before.length
      ? entry.after.map(row => ({ row, source: edit.confirmationSource ?? edit.confirmedEntry })) : []) : []);
  if (!resolved || (!duplicates.length && !bodyEdits.length)) return resolved;
  let verified: CharacterBook | undefined;
  try {
    verified = plan.apply(currentBase.book, {
      ...choiceOptions(),
      bodyTracker,
      onManualBodyConflict: conflict => {
        if (!review.reviewedBodyEdits?.some(known => sameLorebookEntry(known.row, conflict.row)
          && known.edit.bodyDraft === conflict.edit.bodyDraft
          && known.edit.bodyChange?.token === conflict.edit.bodyChange?.token
          && known.draft === conflict.draft)) {
          throw conflict;
        }
      },
    }).book;
  } catch (error) {
    if (!(error instanceof ManualBodyConflict)) throw error;
    return renewReview(new BodyChangeTracker(error.revision, currentBase.book));
  }
  if (!duplicates.length) return resolved;
  const rows = uniqueLorebookEntries(verified);
  return { ...resolved, entries: resolved.entries.map(row => {
    const duplicate = duplicates.find(duplicate => sameLorebookEntry(duplicate.row, row));
    if (!duplicate) return row;
    const copy = rows.get(row.id);
    if (!copy || !sameLorebookEntry(copy, row)) throw new EntryConfirmationExpired(duplicate.source);
    return { ...row, content: copy.content };
  }) };
}

function rebaseEmbeddedBook(
  proposedBook: CharacterBook | undefined,
  base: EmbeddedDraftBase,
  card: Character,
  bodyTracker: BodyChangeTracker,
): CharacterBook | undefined {
  if (!base.revision) return proposedBook;
  const currentBook = card.data.characterBook;
  const currentBase = captureEmbeddedDraftBase(card, base.attachment);
  const remaps = card.entryIdentityRemaps ?? [];
  const acceptsEdit = ({ generatedKeys }: EmbeddedBookEdit) => {
    if (!generatedKeys) return true;
    if (generatedKeys.owner?.id !== card.id || generatedKeys.owner.createdAt !== card.createdAt) return false;
    const entry = resolveLorebookEntryIdentity(generatedKeys.entry, remaps);
    // A saved row must still be live before queued edits are replayed.
    return !!entry && (!generatedKeys.wasSaved || hasLorebookEntryGeneration(currentBook?.entries, entry));
  };
  const eligibleEdits = base.edits?.filter(acceptsEdit);
  if (base.edits?.length && !eligibleEdits?.length) return currentBook;
  if ((base.characterId && card.id !== base.characterId) || card.createdAt !== base.revision.createdAt) {
    const edits = base.resolution && 'review' in base.resolution ? base.resolution.review.edits : base.edits;
    const acceptance = edits?.flatMap(edit => edit.entries).find(entry => entry.bodyAcceptance)?.bodyAcceptance;
    if (acceptance) throw new BodyAcceptanceExpired(acceptance.row);
    const confirmed = edits?.find(edit => edit.confirmedEntry);
    if (confirmed) throw new EntryConfirmationExpired(confirmed.confirmationSource ?? confirmed.confirmedEntry);
    throw new EmbeddedDraftConflict(['book'], currentBase, currentBook, undefined);
  }
  const reviewedBook = remapBookEntryIdentities(base.book, remaps);
  proposedBook = remapBookEntryIdentities(proposedBook, remaps);
  if (base.resolution) {
    if ('review' in base.resolution) {
      const { choice, review } = base.resolution;
      return resolveReviewedEmbeddedEntries(proposedBook, { ...base, book: reviewedBook }, currentBase, {
        choice, review: { ...review, edits: review.edits.filter(acceptsEdit).map(edit => remapEmbeddedBookEdit(edit, remaps)) },
      }, bodyTracker);
    }
    const { choice, proposal: draft } = base.resolution;
    const proposal = { book: remapBookEntryIdentities(draft.book, remaps) };
    if (stableSerialize(normalizeCardBook(reviewedBook)) !== stableSerialize(normalizeCardBook(currentBook))) {
      throw new EmbeddedDraftConflict(['book'], currentBase, currentBook, proposal);
    }
    return choice === 'saved' ? currentBook : proposal.book;
  }
  if (!base.edits && sameEmbeddedBookRevision(base.revision, card)
    && stableSerialize(normalizeCardBook(reviewedBook)) === stableSerialize(normalizeCardBook(currentBook))) return proposedBook;

  const legacyEdit = base.edits ? undefined : diffEmbeddedBook(reviewedBook, proposedBook);
  const edits = eligibleEdits?.map(edit => remapEmbeddedBookEdit(edit, remaps)) ?? (legacyEdit ? [legacyEdit] : []);
  const conflict = rebaseEmbeddedBookEdits(currentBook, edits, undefined, false, bodyTracker);
  if (conflict.fields.length) {
    throw new EmbeddedDraftConflict(conflict.fields, currentBase, conflict.savedChoice, conflict.draftChoice, conflict.review);
  }
  return conflict.savedChoice;
}

function hasGuardedBodyEdit(entry: EntryEdit): boolean {
  return !!(entry.bodyAcceptance || entry.bodyDraft || entry.bodyChange);
}

function applyDraftConflictChoices(
  saved: CharacterBook, proposed: CharacterBook | undefined, overlaps: ReadonlySet<string>,
  manualConflicts: ReadonlyMap<number, ManualBodyConflict>, suppressedCopies: ReadonlySet<number>,
): CharacterBook {
  const change = proposed && diffEmbeddedBook(saved, proposed);
  const otherChoices = change && applyEmbeddedBookEdit(saved, {
    ...change,
    fields: change.fields.filter(({ field }) => overlaps.has(field)),
    entries: change.entries.flatMap(entry => {
      const path = `entries.${entry.id}`;
      const manual = manualConflicts.has(entry.id);
      if (!manual && (overlaps.has(path) || overlaps.has(`${path}.id`) || suppressedCopies.has(entry.id))) return [entry];
      const fields = entry.fields.filter(({ field }) => (!manual || field !== 'content') && overlaps.has(`${path}.${field}`));
      return fields.length ? [{ ...entry, fields }] : [];
    }),
  });
  const reviewed = otherChoices ?? saved;
  const entries = [...reviewed.entries];
  let freshId = 0;
  for (const { current, draft, edit } of manualConflicts.values()) {
    if (current) {
      const index = entries.findIndex(row => sameLorebookEntry(row, current));
      if (index >= 0) entries[index] = { ...entries[index], content: draft };
    } else if (edit.before[0]) {
      while (entries.some(row => row.id === freshId)) freshId++;
      const finalDraft = proposed?.entries.find(row => sameLorebookEntry(row, edit.before[0])) ?? edit.before[0];
      entries.push(identifyLorebookEntry({ ...finalDraft, id: freshId, content: draft }));
    }
  }
  return { ...reviewed, entries };
}

export function rebaseEmbeddedBookEdits(
  currentBook: CharacterBook | undefined, edits: EmbeddedBookEdit[], requiredEntries?: ReadonlyMap<number, string>,
  reviewWholeBook = false, bodyTracker?: BodyChangeTracker,
) {
  const composed = composeEmbeddedBookEdits(edits);
  const first = edits[0];
  if (!first?.before && first?.after && (reviewWholeBook || (currentBook
    && stableSerialize(normalizeCardBook(first.after)) !== stableSerialize(normalizeCardBook(currentBook))))) {
    const { book } = composed.apply(undefined);
    return {
      fields: ['book'], savedChoice: currentBook, draftChoice: { book },
      review: { edits, conflicts: new Map<number, string>(), createsBook: true as const },
    };
  }
  const overlaps = new Set<string>();
  const manualConflicts = new Map<number, ManualBodyConflict>();
  const reviewedBodyEdits: ManualBodyConflict[] = [];
  const expiredAcceptances = new Map<BodyAcceptance, EntryEdit>();
  const { book: savedChoice, decisions, suppressedCopies } = composed.apply(currentBook, {
    conflicts: overlaps, requiredEntries, bodyTracker,
    onManualBodyConflict: (conflict, rejected) => {
      manualConflicts.set(conflict.row.id, conflict);
      reviewedBodyEdits.push(conflict);
      overlaps.add(`entries.${conflict.row.id}.content`);
      if (rejected.bodyAcceptance) expiredAcceptances.set(rejected.bodyAcceptance, conflict.edit);
    },
  });
  const reviewEdits = expiredAcceptances.size ? edits.map(edit => ({
    ...edit, entries: edit.entries.map(entry => (entry.bodyAcceptance && expiredAcceptances.get(entry.bodyAcceptance)) || entry),
  })) : edits;
  const reviewed = reviewEdits === edits ? composed : composeEmbeddedBookEdits(reviewEdits);
  if (reviewWholeBook || overlaps.has('book')) {
    const dependentDuplicate = bodyTracker && edits.find(edit => edit.duplicate?.draft);
    if (dependentDuplicate) throw new EntryConfirmationExpired(dependentDuplicate.confirmationSource ?? dependentDuplicate.confirmedEntry);
    const { book } = reviewed.apply(edits[0]?.before);
    return { fields: ['book'], savedChoice: currentBook, draftChoice: { book }, review: undefined };
  }
  if (!overlaps.size) return { fields: [], savedChoice };
  const guardedBody = !!bodyTracker && reviewEdits.some(edit => edit.entries.some(hasGuardedBodyEdit));
  const { book: proposed } = reviewed.apply(currentBook);
  const draftChoice = guardedBody || manualConflicts.size
    ? savedChoice && applyDraftConflictChoices(savedChoice, proposed, overlaps, manualConflicts, suppressedCopies) : proposed;
  const difference = diffEmbeddedBook(savedChoice, draftChoice);
  if (!difference && !requiredEntries?.size && !manualConflicts.size && stableSerialize(savedChoice) === stableSerialize(draftChoice)) {
    return { fields: [], savedChoice };
  }
  const entries = new Map<number, string>();
  for (const [edit, decision] of decisions) {
    if (decision.conflict) entries.set(edit.id, decision.conflict);
  }
  const fields = [
    ...(difference?.fields ?? []).map(({ field }) => field),
    ...(difference?.entries ?? []).flatMap(({ id, fields, before }) => {
      if (entries.has(id)) return [];
      if (suppressedCopies.has(id) && !before.length) return [];
      const entry = `entries.${id}`;
      if (overlaps.has(`${entry}.id`)) return [`${entry}.id`];
      if (!fields.length || overlaps.has(entry)) return [entry];
      return fields.map(({ field }) => `${entry}.${field}`);
    }),
    ...entries.values(),
  ];
  const manualBodyConflicts = [...manualConflicts.values()];
  const review = decisions.size || manualBodyConflicts.length || guardedBody
    ? { edits: reviewEdits, conflicts: entries, requiredEntries, manualBodyConflicts, reviewedBodyEdits } : undefined;
  for (const conflict of manualBodyConflicts) fields.push(`entries.${conflict.row.id}.content`);
  return { fields: [...new Set(fields)], savedChoice, draftChoice: { book: draftChoice }, review };
}

export type LorebookReplacement = VaultLorebook & { conflicts: string[] };

export interface DeferredLorebookCopy {
  lorebook: VaultLorebook;
  destinations: ReadonlyMap<string, SynchronizedBook & { attachment: AttachmentRevision }>;
  unchanged?: true;
}

interface LorebookCopyResult {
  copied: number;
  conflicts: string[];
}

export interface LinkedCharacter extends CharacterListItem {
  attachment: LorebookAttachmentIdentity | null;
  lorebookSyncConflict: boolean;
}

interface CharacterDecisionSelection {
  createdAt?: string;
  vault?: Pick<VaultBookRevision, 'id'> & Partial<Pick<VaultBookRevision, 'createdAt' | 'updatedAt'>>;
  attachment?: LorebookAttachmentIdentity | null;
}

export interface ResolvedLorebookAttachment {
  lorebookId: string;
  attachment: LorebookAttachmentIdentity;
  lorebook: VaultLorebook | null;
  /** True when the ID is attached but the book was deleted */
  missing: boolean;
}

export function cloneLorebookEntries(book: CharacterBook): CharacterBook['entries'] {
  return (book.entries || []).map((entry) => ({
    ...entry,
    extensions: { ...entry.extensions },
    keys: [...entry.keys],
    secondary_keys: entry.secondary_keys ? [...entry.secondary_keys] : undefined,
  }));
}

export function cloneBookForEmbed(lorebook: VaultLorebook): CharacterBook {
  return {
    ...lorebook.book,
    name: lorebook.book.name || lorebook.name,
    description: lorebook.book.description ?? lorebook.description ?? '',
    entries: cloneLorebookEntries(lorebook.book),
    extensions: { ...lorebook.book.extensions },
  };
}

export function cloneEmbeddedBook(
  embeddedBook: CharacterBook | undefined,
  fallbackName: string,
): CharacterBook {
  if (!embeddedBook) {
    return createEmptyCharacterBook(fallbackName);
  }
  return {
    ...embeddedBook,
    name: (embeddedBook.name || '').trim() || fallbackName,
    description: embeddedBook.description ?? '',
    entries: cloneLorebookEntries(embeddedBook),
    extensions: { ...(embeddedBook.extensions || {}) },
  };
}

/**
 * Append the source book's entries after the target's, keeping the target's
 * book settings. Incoming ids start past the highest existing id so the
 * merged entries list after the originals.
 */
export function mergeLorebookEntries(target: CharacterBook, source: CharacterBook): CharacterBook {
  const existing = cloneLorebookEntries(target);
  let nextId = existing.reduce((max, entry) => Math.max(max, entry.id), -1) + 1;
  const incoming = cloneLorebookEntries(source).map((entry) => ({ ...entry, id: nextId++ }));
  return {
    ...target,
    entries: [...existing, ...incoming],
    extensions: { ...(target.extensions || {}) },
  };
}

export function sameLorebookContent(left: CharacterBook, right: CharacterBook): boolean {
  return stableSerialize(normalizeCardBook(left)) === stableSerialize(normalizeCardBook(right));
}

export function embeddedMatchesVaultBook(embedded: CharacterBook, vaultBook: CharacterBook): boolean {
  return sameLorebookContent(embedded, vaultBook)
    || sameLorebookContent(cloneEmbeddedBook(embedded, vaultBook.name || ''), vaultBook);
}

const EMBEDDED_BOOK_FINGERPRINT_NAMESPACE = '0b8708f3-6195-44cb-8d1f-f95e730f8558';
const EMBEDDED_BOOK_FINGERPRINT_FORMAT = /^v1:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function embeddedBookFingerprint(book: CharacterBook): string {
  return `v1:${uuidv5(stableSerialize(normalizeCardBook(book)), EMBEDDED_BOOK_FINGERPRINT_NAMESPACE)}`;
}

function pendingVaultBase(vault: VaultLorebook, book = cloneBookForEmbed(vault)): NonNullable<PendingEmbeddedSync['vaultBase']> {
  return { createdAt: vault.createdAt, updatedAt: vault.updatedAt, contentFingerprint: embeddedBookFingerprint(book) };
}

function vaultCopyBase(vault: VaultLorebook, book?: CharacterBook): PendingVaultSync['source'] {
  return { ...pendingVaultBase(vault, book), updatedAt: vault.bookUpdatedAt ?? vault.updatedAt };
}

function matchesPendingVaultBase(base: PendingEmbeddedSync['vaultBase'], vault: NonNullable<PendingEmbeddedSync['vaultBase']>): boolean {
  return base?.createdAt === vault.createdAt && base.updatedAt === vault.updatedAt && base.contentFingerprint === vault.contentFingerprint;
}

export function sameVaultRevision(left: VaultLorebook, right: VaultLorebook): boolean {
  return left.id === right.id && left.createdAt === right.createdAt && left.updatedAt === right.updatedAt
    && sameLorebookContent(left.book, right.book);
}

export function sameVaultBookRevision(left: VaultLorebook, right: VaultLorebook): boolean {
  return left.id === right.id && left.createdAt === right.createdAt
    && (left.bookUpdatedAt ?? left.updatedAt) === (right.bookUpdatedAt ?? right.updatedAt)
    && sameLorebookContent(cloneBookForEmbed(left), cloneBookForEmbed(right));
}

function matchesVaultEditOwner(lorebook: VaultLorebook, revision: VaultBookRevision): boolean {
  return revision.id === lorebook.id && revision.createdAt === lorebook.createdAt
    && !(Date.parse(revision.updatedAt) > Date.parse(lorebook.updatedAt));
}

function applyVaultKeyEdits(lorebook: VaultLorebook, edits: readonly VaultKeyEdit[]): CharacterBook {
  const entries = [...lorebook.book.entries];
  for (const { revision, entry, field, keys } of edits) {
    const index = entries.findIndex(current => current.id === entry.id);
    const live = entries[index];
    if (!matchesVaultEditOwner(lorebook, revision)
      || !live || entries.some((current, i) => i !== index && current.id === entry.id)
      || !sameLorebookEntry(remapLorebookEntryIdentity(entry, lorebook.entryIdentityRemaps ?? []), live)
      || stableSerialize(entry[field] ?? []) !== stableSerialize(live[field] ?? [])) {
      throw new Error('A saved lorebook entry or its keys changed while a key edit was pending.');
    }
    entries[index] = { ...live, [field]: keys };
  }
  return { ...lorebook.book, entries };
}

export class VaultBookChanged extends Error {
  constructor() {
    super('The vault lorebook changed while an edit was pending.');
  }
}

function applyVaultBookEdit(lorebook: VaultLorebook, edit: VaultBookEdit, bodyTracker: BodyChangeTracker): UpdateVaultLorebookInput | undefined {
  if ('keys' in edit) return { book: applyVaultKeyEdits(lorebook, edit.keys) };
  const { revision } = edit;
  if ('label' in edit) {
    if (!matchesVaultEditOwner(lorebook, revision) || (lorebook.name !== edit.label.before && lorebook.name !== edit.label.after)) {
      throw new VaultBookChanged();
    }
    if (lorebook.name === edit.label.after) return;
    return { name: edit.label.after, book: { ...lorebook.book, name: edit.label.after } };
  }
  const change = remapEmbeddedBookEdit(edit.change, lorebook.entryIdentityRemaps ?? []);
  if (edit.change.generatedKeys) {
    if (!matchesVaultEditOwner(lorebook, revision) || !change.generatedKeys) return;
    const book = applyEmbeddedBookEdit(lorebook.book, change);
    return book && book !== lorebook.book ? { book } : undefined;
  }
  if (change.confirmedEntry && !matchesVaultEditOwner(lorebook, revision)) throw new EntryConfirmationExpired();
  const conflicts = new Set<string>();
  const book = applyEmbeddedBookEdit(lorebook.book, change, { conflicts, bodyTracker });
  if (!matchesVaultEditOwner(lorebook, revision) || !book || conflicts.size) {
    if (change.confirmedEntry) throw new EntryConfirmationExpired();
    throw new VaultBookChanged();
  }
  return {
    book,
    name: change.fields.some(({ field }) => field === 'name') ? book.name?.trim() || undefined : undefined,
    description: change.fields.some(({ field }) => field === 'description') ? book.description : undefined,
  };
}

function destinationRevision(card: Character): DestinationRevision {
  return { createdAt: card.createdAt, embeddedBookRevision: card.embeddedBookRevision };
}

export function captureVaultRevision(book: VaultLorebook): VaultBookRevision {
  return { id: book.id, createdAt: book.createdAt, updatedAt: book.updatedAt };
}

export function matchesVaultRevision(expected: VaultBookRevision, book: VaultLorebook | undefined): boolean {
  return expected.id === book?.id && expected.createdAt === book.createdAt && expected.updatedAt === book.updatedAt;
}

export function runLinkedLorebookTransaction<T>(operation: () => Promise<T>, additionalTables: Table[] = []): Promise<T> {
  return characterDb.transaction('rw', [
    characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments,
    characterDb.lorebooks, characterDb.lorebookListIndex, characterDb.lorebookSnapshots, characterDb.lorebookSnapshotIndex,
    characterDb.chatRuns, characterDb.chatThreads, characterDb.chatMessages,
    characterDb.lorebookCustomContext, characterDb.characterCustomContext, characterDb.settings, ...additionalTables,
  ], operation);
}

async function hasPendingSourceDelivery(lorebookId: string): Promise<boolean> {
  const owners = await characterDb.getCharacterIdsLinkedToLorebook(lorebookId);
  const links = await Promise.all(owners.map(id => characterDb.getCharacterLorebookAttachments(id)));
  return links.some(link => {
    const attachment = lorebookAttachmentIdentity(link);
    return attachment?.lorebookId === lorebookId
      && [link?.pendingEmbeddedSync, link?.pendingVaultSync].some(job => sameLorebookAttachment(job?.attachment, attachment));
  });
}

/** Validate a prepared source in the same transaction that uses it. */
export async function validateVaultSource(
  expected: VaultBookRevision, vault: VaultLorebook | undefined, reconciled = false,
): Promise<void> {
  if (!matchesVaultRevision(expected, vault)) {
    throw new EmbeddedBookDecisionExpired('The vault lorebook changed. Review the current book before copying again.');
  }
  if (reconciled && await hasPendingSourceDelivery(expected.id)) {
    throw new EmbeddedBookDecisionExpired('Linked lorebook changes are pending. Please try again.');
  }
}

function decisionVaultRevisions({ attachedVault, vault }: EmbeddedBookReplacementDecision): VaultBookRevision[] {
  return [attachedVault?.id !== vault?.id ? attachedVault : null, vault].filter((revision): revision is VaultBookRevision => !!revision);
}

function recordBodyCopyTransitions(transitions: BodyCopyTransitions) {
  let transaction = Dexie.currentTransaction;
  while (transaction?.parent) transaction = transaction.parent;
  if (transaction) transaction.on('complete', () => transitions.record());
  else transitions.record();
}

async function validateEmbeddedDecision(
  decision: EmbeddedBookReplacementDecision, card: Character | undefined, attachment: LorebookAttachmentIdentity | null,
): Promise<VaultLorebook | undefined> {
  if (!card || card.id !== decision.characterId || !sameEmbeddedBookRevision(decision, card)) {
    throw new EmbeddedBookDecisionExpired('The embedded lorebook changed. Review the current book before continuing.');
  }
  if (!sameLorebookAttachment(decision.attachment, attachment)) {
    throw new EmbeddedBookDecisionExpired('The lorebook attachment changed. Try again.');
  }
  const linked = attachment ? await characterDb.getLorebook(attachment.lorebookId) : undefined;
  const expected = decision.attachedVault;
  if (!expected && linked !== undefined) {
    throw new EmbeddedBookDecisionExpired('The vault lorebook changed. Review the current book before copying again.');
  }
  if (expected && expected.id !== decision.vault?.id) await validateVaultSource(expected, linked, decision.reconciledSource);
  if (!decision.vault) return linked;
  const source = decision.vault.id === attachment?.lorebookId ? linked : await characterDb.getLorebook(decision.vault.id);
  await validateVaultSource(decision.vault, source, decision.reconciledSource);
  return source;
}

export function captureSavedEmbeddedSync(
  link: CharacterLorebookAttachments | undefined,
  previousBook: CharacterBook | undefined,
  saved: Character,
): (SavedEmbeddedSync & { previousBook: CharacterBook }) | undefined {
  const lorebookId = link?.lorebookIds.at(-1);
  const next = saved.data.characterBook;
  if (!link || !lorebookId || !previousBook || !next || sameLorebookContent(previousBook, next)) return;
  return {
    characterId: saved.id,
    lorebookId,
    attachment: { attachmentId: link.attachmentId, updatedAt: link.updatedAt },
    revision: destinationRevision(saved),
    previousBook,
  };
}

export function sameEmbeddedBookRevision(left: DestinationRevision | undefined, right: DestinationRevision): boolean {
  return !!left && left.createdAt === right.createdAt && left.embeddedBookRevision === right.embeddedBookRevision;
}

export function sameAttachmentRevision(left: AttachmentRevision, right: AttachmentRevision): boolean {
  return left.attachmentId === right.attachmentId && left.updatedAt === right.updatedAt;
}

function synchronizedBook(card: Character, book: CharacterBook): SynchronizedBook {
  return { ...destinationRevision(card), contentFingerprint: embeddedBookFingerprint(book) };
}

function hasVerifiedFingerprint(baseline: SynchronizedBook): boolean {
  return typeof baseline.contentFingerprint === 'string' && EMBEDDED_BOOK_FINGERPRINT_FORMAT.test(baseline.contentFingerprint);
}

export function synchronizedEmbeddedBookState(baseline: SynchronizedBook | undefined, card: Character): 'matched' | 'diverged' | 'unknown' {
  const book = card.data.characterBook;
  if (!book || !baseline || baseline.createdAt !== card.createdAt) return 'unknown';
  if (!hasVerifiedFingerprint(baseline)) return sameEmbeddedBookRevision(baseline, card) ? 'matched' : 'unknown';
  return embeddedBookFingerprint(book) === baseline.contentFingerprint ? 'matched' : 'diverged';
}

function baselineFor(
  link: CharacterLorebookAttachments,
  lorebookId: string,
  card: Character,
  previousBook?: CharacterBook,
): SynchronizedBook | undefined {
  const embedded = card.data.characterBook;
  if (embedded && previousBook && embeddedMatchesVaultBook(embedded, previousBook)) {
    return synchronizedBook(card, embedded);
  }
  const baseline = link.synchronization?.lorebookId === lorebookId ? link.synchronization.baseline : undefined;
  if (baseline && (baseline.createdAt !== card.createdAt || hasVerifiedFingerprint(baseline))) return baseline;
  if (embedded && sameEmbeddedBookRevision(baseline, card)) {
    return synchronizedBook(card, embedded);
  }
  return baseline;
}

async function saveLinkSync(
  link: CharacterLorebookAttachments,
  lorebookId: string,
  baseline: SynchronizedBook | undefined,
  conflict = false,
  rowIdentityCopy = link.synchronization?.lorebookId === lorebookId ? link.synchronization.rowIdentityCopy : undefined,
  copy?: { pending: PendingVaultSync | undefined },
): Promise<void> {
  const pending = copy ? copy.pending : link.pendingVaultSync;
  if (link.synchronization?.lorebookId === lorebookId && !!link.synchronization.conflict === conflict
    && stableSerialize(link.synchronization.baseline) === stableSerialize(baseline)
    && stableSerialize(link.synchronization.rowIdentityCopy) === stableSerialize(rowIdentityCopy)
    && stableSerialize(link.pendingVaultSync) === stableSerialize(pending)) return;
  const next = {
    ...link, synchronization: { lorebookId, baseline, conflict, ...(rowIdentityCopy && { rowIdentityCopy }) },
  };
  if (pending) next.pendingVaultSync = pending;
  else delete next.pendingVaultSync;
  await characterDb.characterLorebookAttachments.put(next);
}

async function recordSynchronizedCard(
  characterId: string, vault: VaultLorebook, saved?: Character, copied: boolean | ReadonlySet<string> = false,
): Promise<void> {
  const link = await characterDb.getCharacterLorebookAttachments(characterId);
  if (link?.lorebookIds.at(-1) !== vault.id) return;
  const card = saved ?? await characterDb.getCharacter(characterId);
  const book = card?.data.characterBook;
  const vaultBook = cloneBookForEmbed(vault);
  if (card && book && embeddedMatchesVaultBook(book, vaultBook)) {
    await saveLinkSync(link, vault.id, synchronizedBook(card, book), false, copied ? {
      attachmentId: link.attachmentId, updatedAt: link.updatedAt, cardCreatedAt: card.createdAt, vaultCreatedAt: vault.createdAt,
      cardBookRevision: card.embeddedBookRevision ?? 0, vaultBookUpdatedAt: vault.updatedAt,
      rows: book.entries.flatMap(row => copied === true || copied.has(rowIdentityKey(row))
        ? [[row.id, row.entryIdentity ?? null]] : []),
    } : undefined, { pending: undefined });
  }
}

async function clearPendingEmbeddedSync(link: CharacterLorebookAttachments): Promise<CharacterLorebookAttachments> {
  if (!link.pendingEmbeddedSync) return link;
  const updated = { ...link, pendingEmbeddedSync: undefined };
  await characterDb.characterLorebookAttachments.put(updated);
  return updated;
}

export async function recordCardOnlyBookInTransaction(link: CharacterLorebookAttachments, vault: VaultLorebook, card: Character): Promise<void> {
  const currentLink = await clearPendingEmbeddedSync(link);
  const book = card.data.characterBook;
  if (book && embeddedMatchesVaultBook(book, cloneBookForEmbed(vault))) {
    await recordSynchronizedCard(card.id, vault, card);
  } else {
    // An older baseline must not authorize a deferred vault copy over a card-only write.
    await saveLinkSync(currentLink, vault.id, undefined, true);
  }
}

export function matchesSynchronizedFingerprint(
  link: CharacterLorebookAttachments,
  lorebookId: string,
  card: Pick<Character, 'createdAt'>,
  book: CharacterBook | undefined,
): boolean {
  const baseline = link.synchronization?.lorebookId === lorebookId ? link.synchronization.baseline : undefined;
  return !!book && !!baseline && baseline.createdAt === card.createdAt && hasVerifiedFingerprint(baseline)
    && embeddedBookFingerprint(book) === baseline.contentFingerprint;
}

function synchronizedRowCopy(link: CharacterLorebookAttachments | undefined, vault: VaultLorebook, card: Character) {
  const copy = link?.synchronization?.lorebookId === vault.id ? link.synchronization.rowIdentityCopy : undefined;
  if (link?.lorebookIds.at(-1) === vault.id && copy && sameAttachmentRevision(copy, link)
    && copy.cardCreatedAt === card.createdAt && copy.vaultCreatedAt === vault.createdAt) return copy;
}

function synchronizedRowIdentities(
  link: CharacterLorebookAttachments | undefined, vault: VaultLorebook, card: Character, remaps: readonly LorebookEntryIdentityRemap[] = [],
): Set<string> | undefined {
  const copy = synchronizedRowCopy(link, vault, card);
  return copy && new Set(copy.rows.map(([id, identity]) => rowIdentityKey(
    remapLorebookEntryIdentity({ id, entryIdentity: identity ?? undefined }, remaps),
  )));
}

function rowIdentityKey(row: Pick<LorebookEntry, 'id' | 'entryIdentity'>): string {
  return JSON.stringify([row.id, row.entryIdentity]);
}

function linkedBodyRanges(
  transitions: BodyCopyTransitions, link: CharacterLorebookAttachments | undefined, vault: VaultLorebook, card: Character,
  source: 'vault' | 'card',
) {
  const copy = synchronizedRowCopy(link, vault, card);
  if (copy?.cardBookRevision === undefined || !copy.vaultBookUpdatedAt) return;
  const vaultSide = {
    base: vaultBodyRevision({ ...vault, updatedAt: copy.vaultBookUpdatedAt }),
    revision: vaultBodyRevision(vault), book: vault.book,
  };
  const cardSide = {
    base: cardBodyRevision(card.id, { ...card, embeddedBookRevision: copy.cardBookRevision }),
    revision: cardBodyRevision(card.id, card), book: card.data.characterBook,
  };
  return transitions.ranges(source === 'vault' ? vaultSide : cardSide, source === 'vault' ? cardSide : vaultSide, copy.rows);
}

function restoredSharedRowIdentities(
  outgoing: CharacterBook, previousCard: CharacterBook, previousVault: CharacterBook, copiedRows: ReadonlySet<string> | undefined,
): Set<string> | undefined {
  if (!copiedRows?.size) return;
  const cardRows = uniqueLorebookEntries(previousCard);
  const vaultRows = uniqueLorebookEntries(previousVault);
  const sharedRows = new Set<string>();
  for (const [id, row] of uniqueLorebookEntries(outgoing)) {
    const card = cardRows.get(id);
    const vault = vaultRows.get(id);
    if (!row || !card || !vault || !sameLorebookEntry(row, card) || !sameLorebookEntry(row, vault)) continue;
    const key = rowIdentityKey(row);
    if (copiedRows.has(key)) sharedRows.add(key);
  }
  return sharedRows;
}

function identifyReplacementEntries(
  source: CharacterBook, destination: CharacterBook | undefined,
  { sharedRows, aliases, preserveLegacyEntries = true }: {
    sharedRows?: ReadonlySet<string>;
    aliases?: readonly LorebookEntryIdentityRemap[];
    preserveLegacyEntries?: boolean;
  } = {},
): CharacterBook {
  const identified = preserveLegacyEntries ? source : identifyNewLorebookEntries(source);
  const destinationRows = new Set(destination?.entries.map(rowIdentityKey));
  const retiredRows = new Set(aliases?.map(({ id, from }) => rowIdentityKey({ id, entryIdentity: from })));
  const entries = identified.entries.map(row => {
    const key = rowIdentityKey(row);
    return retiredRows.has(key) || (destinationRows.has(key) && !sharedRows?.has(key)) ? identifyLorebookEntry(row) : row;
  });
  return entries.every((row, index) => row === identified.entries[index]) ? identified : { ...identified, entries };
}

function changedRowIdentities(source: CharacterBook, replacement: CharacterBook): LorebookEntryIdentityRemap[] {
  return source.entries.flatMap(({ id, entryIdentity: from }, index) => {
    const row = replacement.entries[index];
    return row?.id === id && row.entryIdentity && from !== row.entryIdentity ? [{ id, from, to: row.entryIdentity }] : [];
  });
}

async function alignVaultRowIdentities(vault: VaultLorebook, replacement: CharacterBook, bodyTransitions?: BodyCopyTransitions): Promise<VaultLorebook> {
  const remaps = changedRowIdentities(vault.book, replacement);
  const input = { book: { ...vault.book, entries: replacement.entries } };
  const aligned = await characterDb.updateLorebook(vault.id, input, remaps);
  bodyTransitions?.add(vaultBodyRevision(vault), vaultBodyRevision(aligned), vault.book, aligned.book, undefined, remaps);
  const before = pendingVaultBase(vault);
  const after = pendingVaultBase(aligned);
  for (const id of await characterDb.getCharacterIdsLinkedToLorebook(vault.id)) {
    const link = await characterDb.getCharacterLorebookAttachments(id);
    const pending = link?.pendingEmbeddedSync;
    if (!link || !pending || !sameLorebookAttachment(pending.attachment, lorebookAttachmentIdentity(link))
      || !matchesPendingVaultBase(pending.vaultBase, before)) continue;
    const card = await characterDb.getCharacter(id);
    if (!card || !sameEmbeddedBookRevision(pending.revision, card)) continue;
    const proven = synchronizedRowIdentities(link, vault, card, pending.entryIdentityRemaps);
    if (!proven || !remaps.every(({ id, from }) => proven.has(rowIdentityKey({ id, entryIdentity: from })))) continue;
    await characterDb.characterLorebookAttachments.put({
      ...link,
      pendingEmbeddedSync: { ...pending, vaultBase: after,
        entryIdentityRemaps: updateLorebookEntryIdentityRemaps(pending.entryIdentityRemaps, aligned.book, remaps) },
    });
  }
  return aligned;
}

function copiedCardIdentityRemaps(
  card: Character, link: CharacterLorebookAttachments | undefined, vault: VaultLorebook,
): LorebookEntryIdentityRemap[] {
  const provenRows = synchronizedRowIdentities(link, vault, card);
  if (!provenRows || !vault.entryIdentityRemaps?.length) return [];
  const rows = new Set(card.data.characterBook?.entries.map(rowIdentityKey));
  return vault.entryIdentityRemaps.filter(({ id, from, to }) => {
    const key = rowIdentityKey({ id, entryIdentity: from });
    return !!to && rows.has(key) && provenRows.has(key);
  });
}

async function writeCopiedVaultBook(
  characterId: string, card: Character, link: CharacterLorebookAttachments | undefined, vault: VaultLorebook, book: CharacterBook,
  bodyTransitions?: BodyCopyTransitions,
): Promise<boolean> {
  const remaps = copiedCardIdentityRemaps(card, link, vault);
  const ranges = bodyTransitions && linkedBodyRanges(bodyTransitions, link, vault, card, 'vault');
  const copied = await (remaps.length ? characterDb.updateCharacterEmbeddedBook(characterId, book, remaps)
    : characterDb.updateCharacterEmbeddedBook(characterId, book));
  if (copied && bodyTransitions) {
    const saved = await characterDb.getCharacter(characterId);
    if (saved) bodyTransitions.add(cardBodyRevision(characterId, card), cardBodyRevision(characterId, saved),
      card.data.characterBook, saved.data.characterBook, ranges, remaps);
  }
  return copied;
}

export async function reconcileSynchronizedCardInTransaction(
  link: CharacterLorebookAttachments,
  vault: VaultLorebook,
  card: Character,
  bodyTransitions?: BodyCopyTransitions,
): Promise<Character | undefined> {
  const current = card.data.characterBook;
  if (!current || link.lorebookIds.at(-1) !== vault.id || !matchesSynchronizedFingerprint(link, vault.id, card, current)) return;
  const source = cloneBookForEmbed(vault);
  if (sameLorebookContent(current, source)) {
    await recordSynchronizedCard(card.id, vault, card);
    return card;
  }
  const replacement = identifyReplacementEntries(source, current, {
    sharedRows: synchronizedRowIdentities(link, vault, card), aliases: card.entryIdentityRemaps,
  });
  const aligned = replacement === source ? vault : await alignVaultRowIdentities(vault, replacement, bodyTransitions);
  if (!await writeCopiedVaultBook(card.id, card, link, aligned, replacement, bodyTransitions)) {
    throw new Error('The linked character changed.');
  }
  await recordSynchronizedCard(card.id, aligned, undefined, true);
  if (aligned !== vault) {
    await lorebookAttachmentService.writeVaultToLinkedCharacters(vault.id, aligned, card.id, { previousBook: source, bodyTransitions });
  }
  const saved = await characterDb.getCharacter(card.id);
  if (!saved) throw new Error('The linked character changed.');
  return saved;
}

export class LorebookAttachmentService {
  async getAttachments(characterId: string): Promise<CharacterLorebookAttachments> {
    const row = await characterDb.getCharacterLorebookAttachments(characterId);
    return (
      row ?? {
        characterId,
        lorebookIds: [],
        updatedAt: new Date(0).toISOString(),
      }
    );
  }

  async setAttachments(
    characterId: string,
    lorebookIds: string[],
  ): Promise<CharacterLorebookAttachments> {
    // At most one lorebook per character (keep last unique id if multiple passed).
    const unique = [...new Set(lorebookIds)];
    const limited = unique.length > 0 ? [unique[unique.length - 1]] : [];
    return characterDb.setCharacterLorebookAttachments(characterId, limited);
  }

  /**
   * Attach a single lorebook, replacing any previous attachment.
   * Callers should prompt to copy entries into the embedded book after attach.
   */
  async attach(characterId: string, lorebookId: string, expected?: EmbeddedBookReplacementDecision): Promise<CharacterLorebookAttachments> {
    if (!expected) return this.setAttachments(characterId, [lorebookId]);
    return characterDb.transaction('rw', [
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments, characterDb.lorebooks,
    ], async () => {
      const card = await characterDb.getCharacter(characterId);
      const attachment = lorebookAttachmentIdentity(await characterDb.getCharacterLorebookAttachments(characterId));
      const source = await validateEmbeddedDecision(expected, card, attachment);
      if (expected.characterId !== characterId || source?.id !== lorebookId) {
        throw new EmbeddedBookDecisionExpired('The selected vault lorebook is no longer available. Choose another lorebook.');
      }
      return this.setAttachments(characterId, [lorebookId]);
    });
  }

  /**
   * Create a vault book from the character's embedded lorebook and attach it
   * before returning, so the workspace linked list can load on first paint.
   */
  async createAndAttachFromEmbedded(decision: EmbeddedBookReplacementDecision): Promise<VaultLorebook> {
    const { characterId } = decision;
    return characterDb.transaction('rw', [
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments,
      characterDb.lorebooks, characterDb.lorebookListIndex,
    ], async () => {
      const current = await characterDb.getCharacter(characterId);
      const embedded = current?.data.characterBook;
      const attachment = lorebookAttachmentIdentity(await characterDb.getCharacterLorebookAttachments(characterId));
      const linked = await validateEmbeddedDecision(decision, current, attachment);
      if (!current || !embedded?.entries.length || linked) {
        throw new EmbeddedBookDecisionExpired('The lorebook attachment changed. Try again.');
      }
      const fallbackName = current.name ? `${current.name}'s Lorebook` : 'Character Lorebook';
      const source = cloneEmbeddedBook(embedded, fallbackName);
      const book = identifyNewLorebookEntries(source);
      if (source !== book) {
        await characterDb.updateCharacterEmbeddedBook(characterId, { ...embedded, entries: book.entries });
      }
      const created = await characterDb.createLorebook({
        name: book.name || fallbackName,
        description: book.description || '',
        book,
      });
      await this.attach(characterId, created.id);
      await recordSynchronizedCard(characterId, created, undefined, true);
      return created;
    });
  }

  async detach(characterId: string, selected?: string | EmbeddedBookReplacementDecision): Promise<CharacterLorebookAttachments> {
    return runLinkedLorebookTransaction(async () => {
      const current = await this.getAttachments(characterId);
      if (typeof selected === 'string' && !current.lorebookIds.includes(selected)) return current;
      const attachment = lorebookAttachmentIdentity(current);
      const card = await characterDb.getCharacter(characterId);
      const decision = typeof selected === 'object' ? selected : undefined;
      if (decision) await validateEmbeddedDecision(decision, card, attachment);
      if (!decision?.reconciledSource && attachment && card) {
        const prepared = await this.prepareCharacterDecision(characterId, { createdAt: card.createdAt, attachment });
        await this.readEmbeddedDecision(prepared.decision);
      }
      return this.setAttachments(characterId, []);
    });
  }

  async resolve(characterId: string): Promise<ResolvedLorebookAttachment[]> {
    let row = await this.getAttachments(characterId);
    // Normalize legacy multi-attach rows to a single id.
    if (row.lorebookIds.length > 1) {
      row = await this.setAttachments(characterId, row.lorebookIds);
    }
    const attachment = lorebookAttachmentIdentity(row);
    if (!attachment) return [];
    const { lorebookId } = attachment;
    const lorebook = (await characterDb.getLorebook(lorebookId)) ?? null;
    return [{ lorebookId, attachment, lorebook, missing: lorebook === null }];
  }

  /**
   * Characters that have this vault lorebook attached.
   * Lightweight list items only (name/thumbnail); attach is edited from the character side.
   */
  async listLinkedCharacters(lorebookId: string): Promise<LinkedCharacter[]> {
    const characters = await characterDb.getCharacterListItemsLinkedToLorebook(lorebookId);
    return Promise.all(characters.map(async (character) => {
      const link = await characterDb.getCharacterLorebookAttachments(character.id);
      return {
        ...character,
        attachment: lorebookAttachmentIdentity(link),
        lorebookSyncConflict: link?.synchronization?.lorebookId === lorebookId && !!link.synchronization.conflict,
      };
    }));
  }

  /** Badge count without loading thumbnails into memory. */
  async countLinkedCharacters(lorebookId: string): Promise<number> {
    return characterDb.countCharactersLinkedToLorebook(lorebookId);
  }

  /** All lorebook → character id links (no thumbnails). */
  async listLinkedCharacterIdsByLorebook(): Promise<Record<string, string[]>> {
    return characterDb.getLinkedCharacterIdsByLorebook();
  }

  async saveCharacterForLinkedSync(characterId: string, input: UpdateCharacterInput, draft?: EmbeddedDraftBase, createdAt?: string) {
    let bodyTracker: BodyChangeTracker | undefined;
    const result = await characterDb.transaction('rw', [
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments, characterDb.lorebooks,
    ], async () => {
      const previous = await characterDb.getCharacter(characterId);
      if (previous) bodyTracker = new BodyChangeTracker(cardBodyRevision(characterId, previous), previous.data.characterBook);
      const link = await characterDb.getCharacterLorebookAttachments(characterId);
      const attachment = lorebookAttachmentIdentity(link);
      if (draft?.unlink) {
        await validateEmbeddedDecision(draft.unlink, previous, attachment);
        const saved = await characterDb.updateCharacter(characterId, input, undefined, createdAt);
        if (attachment) await characterDb.characterLorebookAttachments.delete(characterId);
        return { saved };
      }
      if (draft?.revision && previous && input.data && 'characterBook' in input.data) {
        const characterBook = rebaseEmbeddedBook(input.data.characterBook, draft, previous, bodyTracker!);
        if (draft.edits?.length && draft.edits.every(edit => edit.generatedKeys) && characterBook === previous.data.characterBook
          && Object.keys(input).length === 1 && Object.keys(input.data).length === 1) return { saved: previous };
        input = { ...input, data: { ...input.data, characterBook } };
      }
      const vault = attachment ? await characterDb.getLorebook(attachment.lorebookId) : undefined;
      const saved = await characterDb.updateCharacter(characterId, input, undefined, createdAt);
      if (!previous || !link || !attachment || !vault || sameEmbeddedBookRevision(previous, saved)) return { saved };
      if (draft && !sameLorebookAttachment(draft.attachment, attachment)) {
        await recordCardOnlyBookInTransaction(link, vault, saved);
        return { saved };
      }
      const sync = captureSavedEmbeddedSync(link, previous.data.characterBook, saved);
      if (!sync) return { saved };
      const vaultBook = cloneBookForEmbed(vault);
      const pending = link.pendingEmbeddedSync;
      const preSaveBooksMatch = embeddedMatchesVaultBook(sync.previousBook, vaultBook);
      const carried = !preSaveBooksMatch && pending && sameLorebookAttachment(pending.attachment, attachment)
        && sameEmbeddedBookRevision(pending.revision, previous) ? pending : undefined;
      await characterDb.characterLorebookAttachments.put({
        ...link,
        synchronization: preSaveBooksMatch
          ? { ...link.synchronization, lorebookId: vault.id, baseline: synchronizedBook(previous, sync.previousBook), conflict: false }
          : link.synchronization,
        pendingEmbeddedSync: { ...carried, attachment, revision: sync.revision,
          vaultBase: preSaveBooksMatch ? pendingVaultBase(vault, vaultBook) : carried?.vaultBase },
      });
      return { saved, sync: { ...sync, queued: true as const } };
    });
    const { saved } = result;
    bodyTracker?.record(cardBodyRevision(characterId, saved), saved.data.characterBook, saved.entryIdentityRemaps);
    return result;
  }

  async readPendingEmbeddedSync(characterId: string): Promise<SavedEmbeddedSync | undefined> {
    const link = await characterDb.getCharacterLorebookAttachments(characterId);
    const pending = link?.pendingEmbeddedSync;
    if (!pending || !sameLorebookAttachment(pending.attachment, lorebookAttachmentIdentity(link))) return;
    return {
      characterId, lorebookId: pending.attachment.lorebookId,
      attachment: pending.attachment, revision: pending.revision, queued: true,
    };
  }

  async resumeEmbeddedCopiesToVault(lorebookId: string): Promise<string[]> {
    const conflicts: string[] = [];
    for (const id of await characterDb.getCharacterIdsLinkedToLorebook(lorebookId)) {
      const pending = await this.readPendingEmbeddedSync(id);
      if (pending?.lorebookId !== lorebookId) continue;
      if ((await this.syncSavedEmbedded(pending)).conflict) conflicts.push(id);
    }
    return conflicts;
  }

  async listLinkedConflictIds(lorebookId: string): Promise<string[]> {
    const ids = await characterDb.getCharacterIdsLinkedToLorebook(lorebookId);
    const links = await Promise.all(ids.map(id => characterDb.getCharacterLorebookAttachments(id)));
    return links.flatMap(link => link?.lorebookIds.at(-1) === lorebookId
      && link.synchronization?.lorebookId === lorebookId
      && link.synchronization.conflict ? [link.characterId] : []);
  }

  /** Push edits based on the current vault book, or pull the vault book after a synchronized revert. */
  async syncSavedEmbedded(
    save: SavedEmbeddedSync | undefined,
    mode: 'editor' | 'restore' | 'review' = 'editor',
  ): Promise<{ pushedToVault: boolean; reconciledCard?: Character; conflict?: true }> {
    const unchanged = { pushedToVault: false };
    if (!save) return unchanged;
    const { characterId, lorebookId, previousBook } = save;
    const replace = mode === 'restore';
    const bodyTransitions = mode === 'editor' ? new BodyCopyTransitions() : undefined;
    const result = await characterDb.transaction('rw', [
      characterDb.lorebooks, characterDb.lorebookListIndex,
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments,
      ...(replace ? [characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads] : []),
    ], async () => {
      let link = await characterDb.getCharacterLorebookAttachments(characterId);
      if (link?.lorebookIds.at(-1) !== lorebookId || !sameAttachmentRevision(save.attachment, link)) return unchanged;
      const pending = link.pendingEmbeddedSync;
      const matchesPending = save.queued && sameLorebookAttachment(pending?.attachment, lorebookAttachmentIdentity(link))
        && sameEmbeddedBookRevision(pending?.revision, save.revision);
      if (save.queued && !matchesPending) return unchanged;
      const card = await characterDb.getCharacter(characterId);
      const durableBook = card?.data.characterBook;
      if (!card || !durableBook || !sameEmbeddedBookRevision(save.revision, card)) {
        if (!matchesPending || previousBook) return unchanged;
        link = await clearPendingEmbeddedSync(link);
        const vault = await characterDb.getLorebook(lorebookId);
        if (card && durableBook && vault && embeddedMatchesVaultBook(durableBook, cloneBookForEmbed(vault))) {
          await recordSynchronizedCard(characterId, vault, card);
          return unchanged;
        }
        await saveLinkSync(link, lorebookId, link.synchronization?.baseline, true);
        return { ...unchanged, conflict: true as const };
      }
      const vault = await characterDb.getLorebook(lorebookId);
      if (!vault) return unchanged;
      const vaultBook = cloneBookForEmbed(vault);
      const vaultName = vaultBook.name || vault.name;
      link = await clearPendingEmbeddedSync(link);
      const remaps = save.queued ? pending?.entryIdentityRemaps ?? [] : [];
      const outgoing = remapBookEntryIdentities(durableBook, remaps);
      if (embeddedMatchesVaultBook(outgoing, vaultBook)) {
        if (outgoing !== durableBook) {
          const remaps = changedRowIdentities(durableBook, outgoing);
          await characterDb.updateCharacterEmbeddedBook(characterId, outgoing, remaps);
          if (bodyTransitions) {
            const saved = await characterDb.getCharacter(characterId);
            if (saved) bodyTransitions.add(cardBodyRevision(characterId, card), cardBodyRevision(characterId, saved),
              durableBook, saved.data.characterBook, undefined, remaps);
          }
        }
        await recordSynchronizedCard(characterId, vault, outgoing === durableBook ? card : undefined, outgoing !== durableBook);
        return unchanged;
      }
      const canPush = save.queued
        ? matchesPendingVaultBase(pending?.vaultBase, pendingVaultBase(vault, vaultBook))
        : embeddedMatchesVaultBook(save.previousBook, vaultBook);
      if (!canPush) {
        const reconciledCard = mode === 'editor' ? await reconcileSynchronizedCardInTransaction(link, vault, card, bodyTransitions) : undefined;
        if (reconciledCard) return { pushedToVault: false, reconciledCard };
        const baseline = link.synchronization?.lorebookId === lorebookId ? link.synchronization.baseline : undefined;
        await saveLinkSync(link, lorebookId, baseline, true);
        return save.queued && !previousBook ? { ...unchanged, conflict: true as const } : unchanged;
      }
      const renamed = outgoing.name?.trim() !== vaultBook.name?.trim();
      const input = this.embeddedVaultInput(outgoing, vaultName, renamed);
      const copiedRows = synchronizedRowIdentities(link, vault, card, remaps);
      const sharedRows = replace && previousBook ? restoredSharedRowIdentities(outgoing, previousBook, vault.book, copiedRows) : copiedRows;
      if (replace) await chatRunRepository.invalidateOwnerInTransaction('lorebook', lorebookId);
      await this.publishVaultBook(vault, input, characterId, {
        replace, preserveLegacyEntries: true, card, outgoing, sharedRows, restoreFromCard: replace, bodyTransitions, sourceLink: link,
      });
      return { pushedToVault: true };
    });
    if (bodyTransitions) recordBodyCopyTransitions(bodyTransitions);
    return result;
  }

  /**
   * Overwrite a vault book with the character's current embedded lorebook.
   * Used after the snapshot service checks the linked owners.
   * Also updates synchronized linked characters.
   */
  async writeEmbeddedToVault(
    lorebookId: string,
    embedded: CharacterBook,
    fallbackName: string,
    sourceCharacterId?: string,
    preserveLegacyEntries = false,
  ): Promise<LorebookReplacement> {
    return this.replaceVaultLorebook(lorebookId, this.embeddedVaultInput(embedded, fallbackName), { sourceCharacterId, preserveLegacyEntries });
  }

  private embeddedVaultInput(embedded: CharacterBook, fallbackName: string, rename = true): UpdateVaultLorebookInput & { book: CharacterBook } {
    const book = cloneEmbeddedBook(embedded, fallbackName);
    const name = rename && book.name?.trim();
    return { book, ...(name && { name }), description: book.description };
  }

  async replaceCharacter(characterId: string, input: UpdateCharacterInput): Promise<Character> {
    return characterDb.transaction('rw', [
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments,
      characterDb.lorebooks, characterDb.lorebookListIndex,
      characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads,
    ], async () => {
      const previous = await characterDb.getCharacter(characterId);
      const link = await characterDb.getCharacterLorebookAttachments(characterId);
      const lorebookId = link?.lorebookIds.at(-1);
      const vault = lorebookId ? await characterDb.getLorebook(lorebookId) : undefined;
      const previousBook = previous?.data.characterBook;
      const ownersAgreed = previousBook && vault && embeddedMatchesVaultBook(previousBook, cloneBookForEmbed(vault));
      await chatRunRepository.invalidateOwnerInTransaction('character', characterId);
      if (input.data?.characterBook) {
        const characterBook = identifyRestoredLorebookEntries(input.data.characterBook, previousBook, previous?.entryIdentityRemaps);
        input = { ...input, data: { ...input.data, characterBook } };
      }
      const saved = await characterDb.updateCharacter(characterId, input);
      if (link && vault && input.data && 'characterBook' in input.data) {
        if (ownersAgreed && saved.data.characterBook) {
          const result = await this.syncSavedEmbedded(captureSavedEmbeddedSync(link, previousBook, saved), 'restore');
          if (result.pushedToVault) return (await characterDb.getCharacter(characterId)) ?? saved;
        } else {
          await recordCardOnlyBookInTransaction(link, vault, saved);
        }
      }
      return saved;
    });
  }

  async getEmbeddedBookReplacementTarget(
    characterId: string, selected?: LorebookAttachmentIdentity | null, targetVaultId?: string, characterCreatedAt?: string,
  ) {
    return characterDb.transaction('r', [characterDb.characters, characterDb.characterLorebookAttachments, characterDb.lorebooks], async () => {
      const card = await characterDb.getCharacter(characterId);
      if (!card || (characterCreatedAt !== undefined && card.createdAt !== characterCreatedAt)) {
        throw new EmbeddedBookDecisionExpired('The linked character changed. Try again.');
      }
      const attachment = lorebookAttachmentIdentity(await characterDb.getCharacterLorebookAttachments(characterId));
      if (selected !== undefined && !sameLorebookAttachment(selected, attachment)) {
        throw new EmbeddedBookDecisionExpired('The lorebook attachment changed. Try again.');
      }
      const linked = attachment ? await characterDb.getLorebook(attachment.lorebookId) : undefined;
      const source = targetVaultId && targetVaultId !== linked?.id ? await characterDb.getLorebook(targetVaultId) : linked;
      if (targetVaultId && !source) {
        throw new EmbeddedBookDecisionExpired('The vault lorebook changed. Review the current book before copying again.');
      }
      const decision: EmbeddedBookReplacementDecision = {
        characterId, ...destinationRevision(card), attachment, attachedVault: linked ? captureVaultRevision(linked) : null,
        ...(source && (selected || targetVaultId) && { vault: captureVaultRevision(source) }),
      };
      return { name: card.name, book: card.data.characterBook, decision, source, linked, card };
    });
  }

  async readEmbeddedDecision(decision: EmbeddedBookReplacementDecision) {
    return characterDb.transaction('r', [
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments, characterDb.lorebooks,
    ], async () => {
      const card = await characterDb.getCharacter(decision.characterId);
      const link = await characterDb.getCharacterLorebookAttachments(decision.characterId);
      const vault = await validateEmbeddedDecision(decision, card, lorebookAttachmentIdentity(link));
      if (!card) throw new EmbeddedBookDecisionExpired('The linked character changed. Try again.');
      return { card, vault };
    });
  }

  async prepareLinkedDecision(
    characterId: string, selected: LorebookAttachmentIdentity | null, targetVaultId: string, characterCreatedAt?: string,
    targetRevision?: Partial<VaultBookRevision>,
  ) {
    return runLinkedLorebookTransaction(async () => {
      if (targetRevision) await this.readVaultDecision(targetVaultId, targetRevision);
      const { card, decision } = await this.getEmbeddedBookReplacementTarget(characterId, selected, targetVaultId, characterCreatedAt);
      const conflicts = new Set<string>();
      for (const source of decisionVaultRevisions(decision)) {
        const recovered = await this.prepareVaultSource(source.id, source);
        for (const owner of recovered.conflicts) conflicts.add(owner);
      }
      const prepared = await this.getEmbeddedBookReplacementTarget(characterId, selected, targetVaultId, card.createdAt);
      if (!prepared.source) throw new EmbeddedBookDecisionExpired('The vault lorebook changed. Review the current book before copying again.');
      prepared.decision.reconciledSource = true;
      return { ...prepared, source: prepared.source, conflicts };
    });
  }

  /** Recover the selected book inside the caller's read/write transaction before capturing it. */
  async prepareVaultSource(id: string, expected?: Partial<VaultBookRevision>, outgoing?: DeferredLorebookCopy) {
    const initial = await this.readVaultDecision(id, expected);
    await this.resumeEmbeddedCopiesToVault(id);
    if (outgoing?.lorebook.id === id && outgoing.lorebook.createdAt === initial.createdAt) {
      await this.writeDeferredVaultCopy(outgoing);
    }
    await this.resumeDeferredVaultCopy(id);
    const book = await this.readVaultDecision(id, { createdAt: initial.createdAt });
    await validateVaultSource(captureVaultRevision(book), book, true);
    return { book, conflicts: await this.listLinkedConflictIds(id) };
  }

  async prepareCharacterDecision(characterId: string, selection: CharacterDecisionSelection = {}) {
    return runLinkedLorebookTransaction(async () => {
      const initial = await this.getEmbeddedBookReplacementTarget(characterId, undefined, undefined, selection.createdAt);
      const { attachment, attachedVault } = initial.decision;
      if ((selection.attachment !== undefined && !sameLorebookAttachment(selection.attachment, attachment))
        || (selection.vault && (!attachedVault || !matchesVaultRevision({
          ...attachedVault, ...selection.vault,
        }, initial.linked)))) {
        throw new EmbeddedBookDecisionExpired('The linked lorebook changed. Open it again to review the current copies.');
      }
      if (!attachedVault) return { ...initial, conflicts: [] };
      const { conflicts } = await this.prepareVaultSource(attachedVault.id, attachedVault);
      const prepared = await this.getEmbeddedBookReplacementTarget(characterId, undefined, undefined, initial.card.createdAt);
      if (!sameLorebookAttachment(attachment, prepared.decision.attachment)) {
        throw new EmbeddedBookDecisionExpired('The lorebook attachment changed. Try again.');
      }
      prepared.decision.reconciledSource = true;
      return { ...prepared, conflicts };
    });
  }

  async readVaultLinkedDecisions(id: string): Promise<EmbeddedBookReplacementDecision[]> {
    const ids = await characterDb.getCharacterIdsLinkedToLorebook(id);
    return Promise.all(ids.map(async characterId => {
      const { decision } = await this.getEmbeddedBookReplacementTarget(characterId, undefined, id);
      if (decision.attachment?.lorebookId !== id) throw new EmbeddedBookDecisionExpired('The lorebook attachment changed. Try again.');
      return decision;
    }));
  }

  async readVaultDecision(id: string, expected?: Partial<VaultBookRevision>) {
    const vault = await characterDb.getLorebook(id);
    if (!vault || (expected?.id !== undefined && expected.id !== vault.id)
      || (expected?.updatedAt !== undefined && expected.updatedAt !== vault.updatedAt)
      || (expected?.createdAt !== undefined && expected.createdAt !== vault.createdAt)) {
      throw new EmbeddedBookDecisionExpired('The vault lorebook changed. Select the current book and try again.');
    }
    return vault;
  }

  async replaceEmbeddedBook(decision: EmbeddedBookReplacementDecision, book: CharacterBook): Promise<Character> {
    const { characterId } = decision;
    return characterDb.transaction('rw', [
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments,
      characterDb.lorebooks, characterDb.lorebookListIndex,
      characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads,
    ], async () => {
      const current = await characterDb.getCharacter(characterId);
      const link = await characterDb.getCharacterLorebookAttachments(characterId);
      const vault = await validateEmbeddedDecision(decision, current, lorebookAttachmentIdentity(link));
      if (!current) throw new EmbeddedBookDecisionExpired('The linked character changed. Try again.');
      const fromVault = vault && embeddedMatchesVaultBook(book, cloneBookForEmbed(vault));
      if (decision.vault && (!fromVault || vault?.id !== decision.attachment?.lorebookId)) {
        throw new EmbeddedBookDecisionExpired('The vault lorebook changed. Review the current book before copying again.');
      }
      await chatRunRepository.invalidateOwnerInTransaction('character', characterId);
      const previous = current.data.characterBook;
      const sharedRows = vault && fromVault ? synchronizedRowIdentities(link, vault, current) : undefined;
      const preserveLegacy = !!sharedRows && !!previous && embeddedMatchesVaultBook(previous, book);
      const replacement = identifyReplacementEntries(book, previous, {
        sharedRows, aliases: current.entryIdentityRemaps, preserveLegacyEntries: preserveLegacy,
      });
      const aligned = vault && fromVault && replacement !== book ? await alignVaultRowIdentities(vault, replacement) : vault;
      const remaps = aligned && fromVault ? copiedCardIdentityRemaps(current, link, aligned) : [];
      const input = { data: { characterBook: replacement } };
      const saved = await (remaps.length ? characterDb.updateCharacter(characterId, input, remaps)
        : characterDb.updateCharacter(characterId, input));
      if (aligned) await recordSynchronizedCard(characterId, aligned, saved, !!fromVault);
      if (vault && aligned && aligned !== vault) {
        const propagated = await this.copyVaultToCharacters(vault.id, aligned, characterId, { previousBook: cloneBookForEmbed(vault) });
        if (propagated.vault !== aligned) return (await characterDb.getCharacter(characterId)) ?? saved;
      }
      return saved;
    });
  }

  async replaceVaultLorebook(
    lorebookId: string,
    input: UpdateVaultLorebookInput,
    { sourceCharacterId, preserveLegacyEntries = false, restoreHistory = false }: {
      sourceCharacterId?: string;
      preserveLegacyEntries?: boolean;
      restoreHistory?: boolean;
    } = {},
  ): Promise<LorebookReplacement> {
    return characterDb.transaction('rw', [
      characterDb.lorebooks, characterDb.lorebookListIndex,
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments,
      characterDb.chatRuns, characterDb.chatMessages, characterDb.chatThreads,
    ], async () => {
      const previous = await characterDb.getLorebook(lorebookId);
      if (!previous) throw new Error('Lorebook not found');
      await chatRunRepository.invalidateOwnerInTransaction('lorebook', lorebookId);
      if (input.book) {
        const card = sourceCharacterId ? await characterDb.getCharacter(sourceCharacterId) : undefined;
        const link = sourceCharacterId ? await characterDb.getCharacterLorebookAttachments(sourceCharacterId) : undefined;
        const book = restoreHistory ? identifyRestoredLorebookEntries(input.book, previous.book, previous.entryIdentityRemaps) : input.book;
        return this.publishVaultBook(previous, { ...input, book }, sourceCharacterId, {
          replace: true, preserveLegacyEntries: restoreHistory || preserveLegacyEntries, card, outgoing: card?.data.characterBook,
          preserveBookName: restoreHistory,
          sharedRows: card && synchronizedRowIdentities(link, previous, card),
        });
      }
      const updated = await characterDb.updateLorebook(lorebookId, input);
      if (sourceCharacterId) await recordSynchronizedCard(sourceCharacterId, updated);
      const { conflicts, vault } = await this.copyVaultToCharacters(lorebookId, updated, sourceCharacterId, {
        previousBook: cloneBookForEmbed(previous), replace: true,
      });
      return { ...vault, conflicts };
    });
  }

  private async publishVaultBook(
    vault: VaultLorebook, input: UpdateVaultLorebookInput & { book: CharacterBook }, sourceCharacterId: string | undefined,
    { replace, preserveLegacyEntries, card, outgoing, sharedRows, restoreFromCard, bodyTransitions, sourceLink, preserveBookName = false }: {
      replace: boolean;
      preserveLegacyEntries: boolean;
      card?: Character;
      outgoing?: CharacterBook;
      sharedRows?: ReadonlySet<string>;
      restoreFromCard?: boolean;
      bodyTransitions?: BodyCopyTransitions;
      sourceLink?: CharacterLorebookAttachments;
      preserveBookName?: boolean;
    },
  ): Promise<LorebookReplacement> {
    const identified = identifyReplacementEntries(input.book, sourceCharacterId ? vault.book : undefined, {
      sharedRows, aliases: [...(vault.entryIdentityRemaps ?? []), ...(card?.entryIdentityRemaps ?? [])], preserveLegacyEntries,
    });
    const incoming = identifyNewLorebookEntries(identified, vault.book);
    const bookName = preserveBookName || incoming.name?.trim() === input.name ? incoming.name : input.name ?? incoming.name;
    const { conflicts, vault: saved } = await this.copyVaultToCharacters(vault.id, vault, sourceCharacterId, {
      previousBook: cloneBookForEmbed(vault), replace, bodyTransitions,
      incoming: {
        book: cloneBookForEmbed({
          ...vault,
          book: { ...incoming, name: bookName, description: input.description ?? incoming.description },
          name: input.name ?? vault.name,
          description: input.description ?? vault.description,
        }),
        save: async (book) => {
          const durable = card?.data.characterBook;
          const ranges = bodyTransitions && card && linkedBodyRanges(bodyTransitions, sourceLink, vault, card, 'card');
          if (card && durable && outgoing && embeddedMatchesVaultBook(outgoing, input.book)) {
            const remaps = changedRowIdentities(durable, book);
            if (remaps.length) {
              await characterDb.updateCharacterEmbeddedBook(card.id, { ...durable, entries: book.entries }, remaps);
              if (bodyTransitions) {
                const saved = await characterDb.getCharacter(card.id);
                if (saved) bodyTransitions.add(cardBodyRevision(card.id, card), cardBodyRevision(card.id, saved),
                  durable, saved.data.characterBook, undefined, remaps);
              }
            }
          }
          const previousRows = restoreFromCard ? sharedRows : new Set(vault.book.entries.map(rowIdentityKey));
          const remaps = changedRowIdentities(incoming, book).filter(({ id, from }) =>
            previousRows?.has(rowIdentityKey({ id, entryIdentity: from })));
          const update = { ...input, book: { ...incoming, entries: book.entries } };
          const saved = await (preserveBookName ? characterDb.updateLorebook(vault.id, update, remaps, { preserveBookName })
            : remaps.length ? characterDb.updateLorebook(vault.id, update, remaps)
            : characterDb.updateLorebook(vault.id, update));
          bodyTransitions?.add(vaultBodyRevision(vault), vaultBodyRevision(saved), vault.book, saved.book, ranges, remaps);
          if (sourceCharacterId) await recordSynchronizedCard(sourceCharacterId, saved, undefined, true);
          return saved;
        },
      },
    });
    return { ...saved, conflicts };
  }

  async stageVaultCopy(id: string, input: UpdateVaultLorebookInput, edit?: VaultBookEdit): Promise<DeferredLorebookCopy> {
    let bodyTracker: BodyChangeTracker | undefined;
    const result = await characterDb.transaction('rw', [
      characterDb.lorebooks, characterDb.lorebookListIndex,
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments,
    ], async () => {
      const previous = await characterDb.getLorebook(id);
      if (!previous) throw new Error('Lorebook not found');
      bodyTracker = new BodyChangeTracker(vaultBodyRevision(previous), previous.book);
      if (edit) {
        const patch = applyVaultBookEdit(previous, edit, bodyTracker);
        if (!patch && !Object.keys(input).length) return { lorebook: previous, destinations: new Map(), unchanged: true as const };
        input = { ...input, ...patch };
      }
      const previousBook = cloneBookForEmbed(previous);
      if (input.book && previous.entryIdentityRemaps?.length) {
        input = { ...input, book: identifyReplacementEntries(input.book, undefined, { aliases: previous.entryIdentityRemaps }) };
      }
      const lorebook = await (edit && 'label' in edit
        ? characterDb.updateLorebook(id, input, [], { preserveUnchangedBookRevision: true })
        : characterDb.updateLorebook(id, input));
      const resultingBook = cloneBookForEmbed(lorebook);
      const labelOnly = edit && 'label' in edit && sameLorebookContent(previousBook, resultingBook)
        ? { before: pendingVaultBase(previous, previousBook), after: pendingVaultBase(lorebook, resultingBook) } : undefined;
      const destinations = new Map<string, SynchronizedBook & { attachment: AttachmentRevision }>();
      for (const characterId of await characterDb.getCharacterIdsLinkedToLorebook(id)) {
        const card = await characterDb.getCharacter(characterId);
        const link = await characterDb.getCharacterLorebookAttachments(characterId);
        if (!card || link?.lorebookIds.at(-1) !== id) continue;
        if (labelOnly) {
          const pending = link.pendingEmbeddedSync;
          if (pending && sameLorebookAttachment(pending.attachment, lorebookAttachmentIdentity(link))
            && sameEmbeddedBookRevision(pending.revision, card) && matchesPendingVaultBase(pending.vaultBase, labelOnly.before)) {
            await characterDb.characterLorebookAttachments.put({ ...link, pendingEmbeddedSync: { ...pending, vaultBase: labelOnly.after } });
          }
          continue;
        }
        const embedded = card.data.characterBook;
        if (embedded && embeddedMatchesVaultBook(embedded, resultingBook)) {
          await saveLinkSync(link, id, synchronizedBook(card, embedded), false, undefined, { pending: undefined });
          continue;
        }
        const preWriteBooksMatch = !!embedded && embeddedMatchesVaultBook(embedded, previousBook);
        const baseline = preWriteBooksMatch ? synchronizedBook(card, embedded) : baselineFor(link, id, card);
        const matches = preWriteBooksMatch || synchronizedEmbeddedBookState(baseline, card) === 'matched';
        const wasConflicted = link.synchronization?.lorebookId === id && !!link.synchronization.conflict;
        const attachment = lorebookAttachmentIdentity(link)!;
        const pending = matches && baseline ? {
          attachment, source: vaultCopyBase(lorebook, resultingBook), destination: baseline,
        } : undefined;
        await saveLinkSync(link, id, baseline, !matches || (!preWriteBooksMatch && wasConflicted), undefined, { pending });
        if (matches && baseline) {
          destinations.set(characterId, { ...baseline, attachment });
        }
      }
      return { lorebook, destinations };
    });
    const { lorebook } = result;
    bodyTracker?.record(vaultBodyRevision(lorebook), lorebook.book, lorebook.entryIdentityRemaps);
    return result;
  }

  async writeDeferredVaultCopy(copy: DeferredLorebookCopy): Promise<LorebookCopyResult> {
    if (copy.unchanged) return { copied: 0, conflicts: [] };
    return this.applyDeferredVaultCopy(copy.lorebook.id, copy);
  }

  async hasPendingVaultDelivery(book: VaultLorebook): Promise<boolean> {
    const source = vaultCopyBase(book);
    const owners = await characterDb.getCharacterIdsLinkedToLorebook(book.id);
    const links = await Promise.all(owners.map(owner => characterDb.getCharacterLorebookAttachments(owner)));
    return links.some(link => {
      const pending = link?.pendingVaultSync;
      return !!pending && pending.attachment.lorebookId === book.id
        && sameLorebookAttachment(pending.attachment, lorebookAttachmentIdentity(link))
        && matchesPendingVaultBase(pending.source, source);
    });
  }

  async resumeDeferredVaultCopy(lorebookId: string): Promise<LorebookCopyResult> {
    const owners = await characterDb.getCharacterIdsLinkedToLorebook(lorebookId);
    const links = await Promise.all(owners.map(id => characterDb.getCharacterLorebookAttachments(id)));
    if (!links.some(link => link?.pendingVaultSync)) return { copied: 0, conflicts: [] };
    return this.applyDeferredVaultCopy(lorebookId);
  }

  async resumeVaultCopyToCard(characterId: string): Promise<boolean> {
    const link = await characterDb.getCharacterLorebookAttachments(characterId);
    if (!link?.pendingVaultSync) return false;
    const result = await this.resumeDeferredVaultCopy(link.pendingVaultSync.attachment.lorebookId);
    return result.conflicts.includes(characterId);
  }

  async resumePendingCopies(): Promise<void> {
    const links = await characterDb.characterLorebookAttachments.toArray();
    for (const link of links) {
      if (!link.pendingEmbeddedSync) continue;
      await this.syncSavedEmbedded(await this.readPendingEmbeddedSync(link.characterId));
    }
    const vaultIds = new Set(links.flatMap(link => link.pendingVaultSync ? [link.pendingVaultSync.attachment.lorebookId] : []));
    for (const id of vaultIds) await this.resumeDeferredVaultCopy(id);
  }

  private async applyDeferredVaultCopy(id: string, copy?: DeferredLorebookCopy): Promise<LorebookCopyResult> {
    const bodyTransitions = new BodyCopyTransitions();
    const result = await characterDb.transaction('rw', [
      characterDb.lorebooks, characterDb.lorebookListIndex,
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments,
    ], async () => {
      const current = await characterDb.getLorebook(id);
      if (!current || (copy && !sameVaultBookRevision(current, copy.lorebook))) return { copied: 0, conflicts: [] };
      const source = vaultCopyBase(current);
      const destinations = new Map(copy?.destinations);
      const pendingJobs = new Map<string, PendingVaultSync>();
      const conflicts = new Set<string>();
      for (const characterId of await characterDb.getCharacterIdsLinkedToLorebook(id)) {
        const link = await characterDb.getCharacterLorebookAttachments(characterId);
        const pending = link?.pendingVaultSync;
        if (!link || !pending || pending.attachment.lorebookId !== id) continue;
        if (!sameLorebookAttachment(pending.attachment, lorebookAttachmentIdentity(link))) continue;
        if (!matchesPendingVaultBase(pending.source, source)) {
          const card = await characterDb.getCharacter(characterId);
          const book = card?.data.characterBook;
          const matched = !!card && !!book && embeddedMatchesVaultBook(book, cloneBookForEmbed(current));
          if (!matched) conflicts.add(characterId);
          await saveLinkSync(link, id, matched ? synchronizedBook(card, book) : link.synchronization?.baseline,
            !matched, undefined, { pending: undefined });
          destinations.delete(characterId);
          continue;
        }
        pendingJobs.set(characterId, pending);
        destinations.set(characterId, { ...pending.destination, attachment: pending.attachment });
      }
      const result = copy || destinations.size
        ? await this.copyVaultToCharacters(id, current, undefined, { destinations, bodyTransitions })
        : { copied: 0, conflicts: [] };
      for (const conflict of result.conflicts) conflicts.add(conflict);
      for (const [characterId, pending] of pendingJobs) {
        const link = await characterDb.getCharacterLorebookAttachments(characterId);
        if (!link || stableSerialize(link.pendingVaultSync) !== stableSerialize(pending)) continue;
        const next = { ...link };
        delete next.pendingVaultSync;
        await characterDb.characterLorebookAttachments.put(next);
      }
      return { copied: result.copied, conflicts: [...conflicts] };
    });
    recordBodyCopyTransitions(bodyTransitions);
    return result;
  }

  /**
   * Copy the vault book into every linked character's embedded lorebook.
   * Each card gets its own clone. Missing cards are skipped.
   */
  async writeVaultToLinkedCharacters(
    lorebookId: string,
    vault: VaultLorebook,
    exceptCharacterId?: string,
    guards?: { previousBook?: CharacterBook; bodyTransitions?: BodyCopyTransitions },
  ): Promise<number> {
    return characterDb.transaction('rw', [
      characterDb.lorebooks, characterDb.lorebookListIndex,
      characterDb.characters, characterDb.characterListIndex, characterDb.characterLorebookAttachments,
    ], async () => {
      const current = await characterDb.getLorebook(lorebookId);
      if (!current || !sameVaultRevision(current, vault)) return 0;
      return (await this.copyVaultToCharacters(lorebookId, current, exceptCharacterId, guards)).copied;
    });
  }

  private async copyVaultToCharacters(
    lorebookId: string,
    vault: VaultLorebook,
    exceptCharacterId?: string,
    { previousBook, destinations, replace, incoming, bodyTransitions }: {
      previousBook?: CharacterBook;
      destinations?: DeferredLorebookCopy['destinations'];
      replace?: boolean;
      incoming?: { book: CharacterBook; save(book: CharacterBook): Promise<VaultLorebook> };
      bodyTransitions?: BodyCopyTransitions;
    } = {},
  ): Promise<LorebookCopyResult & { vault: VaultLorebook }> {
    const result: LorebookCopyResult = { copied: 0, conflicts: [] };
    const embedded = incoming?.book ?? cloneBookForEmbed(vault);
    let replacement = embedded;
    const copying: Array<{ characterId: string; card: Character; link: CharacterLorebookAttachments | undefined }> = [];
    const matching: typeof copying = [];
    for (const characterId of await characterDb.getCharacterIdsLinkedToLorebook(lorebookId)) {
      const link = await characterDb.getCharacterLorebookAttachments(characterId);
      const card = await characterDb.getCharacter(characterId);
      if (!card) continue;
      if (characterId === exceptCharacterId) {
        if (!incoming && link && card.data.characterBook && embeddedMatchesVaultBook(card.data.characterBook, embedded)) {
          matching.push({ characterId, card, link });
        }
        continue;
      }
      const captured = destinations?.get(characterId);
      if (captured && (!link || !sameAttachmentRevision(captured.attachment, link))) continue;
      if (link?.lorebookIds.at(-1) === lorebookId && card.data.characterBook
        && embeddedMatchesVaultBook(card.data.characterBook, embedded)) {
        await saveLinkSync(link, lorebookId, synchronizedBook(card, card.data.characterBook), false, undefined, { pending: undefined });
        matching.push({ characterId, card, link });
        continue;
      }
      if (destinations || previousBook) {
        if (link?.lorebookIds.at(-1) !== lorebookId) continue;
        const baseline = baselineFor(link, lorebookId, card, previousBook);
        const matches = destinations
          ? synchronizedEmbeddedBookState(baseline, card) === 'matched'
          : sameEmbeddedBookRevision(baseline, card);
        if (!baseline || !matches) {
          await saveLinkSync(link, lorebookId, baseline, true);
          result.conflicts.push(characterId);
          continue;
        }
        if (destinations && (!captured
          || !sameEmbeddedBookRevision(captured, baseline) || captured.contentFingerprint !== baseline.contentFingerprint)) continue;
        if (replace && (!card.data.characterBook || !sameLorebookContent(card.data.characterBook, embedded))) {
          await chatRunRepository.invalidateOwnerInTransaction('character', characterId);
        }
      }
      replacement = identifyReplacementEntries(replacement, card.data.characterBook, {
        sharedRows: synchronizedRowIdentities(link, vault, card), aliases: card.entryIdentityRemaps,
      });
      copying.push({ characterId, card, link });
    }
    if (incoming) vault = await incoming.save(replacement);
    if (replacement !== embedded) {
      if (!incoming) vault = await alignVaultRowIdentities(vault, replacement, bodyTransitions);
      for (const { characterId, card, link } of matching) {
        const book = card.data.characterBook!;
        const rows = synchronizedRowIdentities(link, vault, card) ?? new Set<string>();
        const entries = cloneLorebookEntries(vault.book);
        for (const [index, entry] of entries.entries()) {
          const previous = book.entries[index];
          if (!previous || !sameLorebookEntry(entry, previous)) rows.add(rowIdentityKey(entry));
        }
        if (await writeCopiedVaultBook(characterId, card, link, vault, { ...book, entries }, bodyTransitions)) {
          await recordSynchronizedCard(characterId, vault, undefined, rows);
        }
      }
    }
    for (const { characterId, card, link } of copying) {
      if (await writeCopiedVaultBook(characterId, card, link, vault, cloneBookForEmbed(vault), bodyTransitions)) {
        result.copied += 1;
        await recordSynchronizedCard(characterId, vault, undefined, !!(destinations || previousBook));
      }
    }
    return { ...result, vault };
  }
}

export const lorebookAttachmentService = new LorebookAttachmentService();
