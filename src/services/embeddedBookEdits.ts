import type { ChangeSet } from '@codemirror/state';
import type { CharacterBook, LorebookEntry, LorebookEntryIdentityRemap } from '../db/characterTypes';
import { remapLorebookEntryIdentity, resolveLorebookEntryIdentity, sameLorebookEntry } from '../db/lorebookEntryIdentity';
import { diffFields, fieldValuesEqual as equal, type FieldEdit } from '../utils/objectFieldEdits';
import { normalizeCardBook } from './LorebookConverter';
import { ManualBodyConflict, type BodyAcceptance, type BodyChangeTracker, type BodyDraft, type BodyRevision, type ManualBodyDraft } from './lorebookBodyChanges';

export interface EntryEdit {
  id: number;
  before: LorebookEntry[];
  after: LorebookEntry[];
  fields: FieldEdit[];
  detached?: true;
  bodyChange?: { changes: ChangeSet; token?: symbol; base?: BodyRevision };
  bodyAcceptance?: BodyAcceptance;
  bodyDraft?: ManualBodyDraft;
}

interface StructuralEntryEdit extends EntryEdit {
  reinserted?: true;
}

interface EntryOperation {
  edit: EntryEdit;
  structural?: StructuralEntryEdit;
  requiresPlacedRow?: true;
}

interface EntryDecision {
  apply: boolean;
  conflict?: string;
}

export interface EmbeddedBookEdit {
  before: CharacterBook | undefined;
  after: CharacterBook | undefined;
  fields: FieldEdit[];
  entries: EntryEdit[];
  confirmedEntry?: Pick<LorebookEntry, 'id' | 'entryIdentity'>;
  confirmationSource?: EmbeddedBookEdit['confirmedEntry'];
  duplicate?: { id: number; draft?: BodyDraft };
  generatedKeys?: {
    entry: Pick<LorebookEntry, 'id' | 'entryIdentity'>;
    keys: string[];
    wasSaved: boolean;
    owner?: { id: string; createdAt: string };
  };
}

export class EntryConfirmationExpired extends Error {
  readonly entry: EmbeddedBookEdit['confirmedEntry'];

  constructor(entry?: EmbeddedBookEdit['confirmedEntry']) {
    super('The lorebook entry changed. Open the action again to confirm.');
    this.name = 'EntryConfirmationExpired';
    this.entry = entry;
  }
}

export function hasLorebookEntryGeneration(entries: LorebookEntry[] | undefined, entry: NonNullable<EmbeddedBookEdit['confirmedEntry']>): boolean {
  const matches = entries?.filter(candidate => candidate.id === entry.id);
  return matches?.length === 1 && matches[0].entryIdentity === entry.entryIdentity;
}

function bookField(book: CharacterBook, field: string): unknown {
  return field === 'name' || field === 'description' ? book[field] ?? '' : book[field as keyof CharacterBook];
}

function groupEntries(entries: LorebookEntry[]): Map<number, LorebookEntry[]> {
  const groups = new Map<number, LorebookEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.id);
    if (group) group.push(entry);
    else groups.set(entry.id, [entry]);
  }
  return groups;
}

export function diffEmbeddedBook(
  original: CharacterBook | undefined, edited: CharacterBook | undefined, bodyChanges?: ReadonlyMap<number, ChangeSet>,
): EmbeddedBookEdit | undefined {
  const before = normalizeCardBook(original);
  const after = normalizeCardBook(edited);
  if (before === after) return undefined;
  if (!before || !after) return { before, after, fields: [], entries: [] };

  const fields = diffFields(before, after, (book, field) => field === 'entries' ? undefined : bookField(book, field));
  const originalEntries = groupEntries(before.entries);
  const editedEntries = groupEntries(after.entries);
  const entries: EntryEdit[] = [];
  for (const id of new Set([...editedEntries.keys(), ...originalEntries.keys()])) {
    const left = originalEntries.get(id) ?? [];
    const right = editedEntries.get(id) ?? [];
    if (left.length === right.length && left.every((entry, index) => equal(entry, right[index]))) continue;
    const fields = left.length === 1 && right.length === 1 && sameLorebookEntry(left[0], right[0])
      ? diffFields(left[0], right[0], (entry, field) => entry[field as keyof LorebookEntry]) : [];
    const changes = fields.some(({ field }) => field === 'content') ? bodyChanges?.get(id) : undefined;
    entries.push({ id, before: left, after: right, fields, ...(changes && { bodyChange: { changes } }) });
  }
  return fields.length || entries.length ? { before, after, fields, entries } : undefined;
}

export function remapBookEntryIdentities<T extends CharacterBook | undefined>(book: T, remaps: readonly LorebookEntryIdentityRemap[]): T {
  if (!book || !remaps.length) return book;
  const entries = book.entries.map(row => remapLorebookEntryIdentity(row, remaps));
  return entries.every((row, index) => row === book.entries[index]) ? book : { ...book, entries };
}

export function remapEmbeddedBookEdit(edit: EmbeddedBookEdit, remaps: readonly LorebookEntryIdentityRemap[]): EmbeddedBookEdit {
  if (!remaps.length) return edit;
  const migrate = <T extends Pick<LorebookEntry, 'id' | 'entryIdentity'>>(row: T) => remapLorebookEntryIdentity(row, remaps);
  const confirmedEntry = edit.confirmedEntry && migrate(edit.confirmedEntry);
  const generatedEntry = edit.generatedKeys && resolveLorebookEntryIdentity(edit.generatedKeys.entry, remaps);
  return {
    ...edit,
    before: remapBookEntryIdentities(edit.before, remaps),
    after: remapBookEntryIdentities(edit.after, remaps),
    entries: edit.entries.map(entry => {
      const before = entry.before.map(migrate);
      const after = entry.after.map(migrate);
      if (entry.detached && before[0] !== entry.before[0]) {
        const fields = diffFields(before[0], after[0], (row, field) => row[field as keyof LorebookEntry]);
        return { id: entry.id, before, after, fields };
      }
      return { ...entry, before, after };
    }),
    confirmedEntry,
    confirmationSource: edit.confirmationSource ?? edit.confirmedEntry,
    generatedKeys: edit.generatedKeys && generatedEntry && { ...edit.generatedKeys, entry: generatedEntry },
  };
}

export function restoreDetachedEmbeddedEntry(
  book: CharacterBook, entry: LorebookEntry, updated: LorebookEntry,
): EmbeddedBookEdit & { after: CharacterBook } {
  const entries = [...book.entries];
  const index = entries.findIndex(item => item.id === entry.id);
  if (index < 0) entries.push(updated);
  else entries[index] = updated;
  return {
    before: book,
    after: { ...book, entries },
    fields: [],
    entries: [{ id: entry.id, before: [entry], after: [updated], fields: [], detached: true }],
  };
}

function shouldApply(before: unknown, after: unknown, current: unknown, path: string, conflicts?: Set<string>): boolean {
  if (equal(after, current)) return false;
  if (!conflicts || equal(before, current)) return true;
  conflicts.add(path);
  return false;
}

interface RowGeneration {
  row: LorebookEntry;
  added: boolean;
  copied?: true;
  canceled?: true;
}

function takeGeneration(generations: RowGeneration[], row: LorebookEntry): RowGeneration | undefined {
  const index = generations.findIndex(generation => sameLorebookEntry(generation.row, row));
  return index < 0 ? undefined : generations.splice(index, 1)[0];
}

function dropCanceledGenerations(edits: EmbeddedBookEdit[]) {
  const active = new Map<number, RowGeneration[]>();
  const tracked = edits.map(edit => {
    if (!edit.before || !edit.after) {
      active.clear();
      return { edit };
    }
    const confirmed = edit.confirmedEntry;
    const confirmation = confirmed && active.get(confirmed.id)?.find(({ row }) => row.entryIdentity === confirmed.entryIdentity);
    if (confirmation && edit.duplicate) confirmation.copied = true;
    const operations = edit.entries.map(entry => {
      if (entry.detached) return { entry };
      if (entry.fields.length) {
        const generation = active.get(entry.id)?.find(({ row }) => sameLorebookEntry(row, entry.before[0]));
        return generation ? { entry, before: [generation], after: [generation] } : { entry };
      }
      const previous = [...(active.get(entry.id) ?? [])];
      const before: RowGeneration[] = entry.before.map(row => takeGeneration(previous, row) ?? { row, added: false });
      const removed = [...before];
      const after: RowGeneration[] = entry.after.map(row => takeGeneration(removed, row) ?? { row, added: true });
      for (const generation of removed) {
        if (generation.added && !generation.copied) generation.canceled = true;
      }
      active.set(entry.id, after);
      return { entry, before, after };
    });
    const anchors = edit.after.entries.map(row => active.get(row.id)?.find(generation => sameLorebookEntry(generation.row, row)));
    return { edit, operations, anchors, confirmation };
  });

  return tracked.map(({ edit, operations, anchors, confirmation }) => {
    if (!operations || !anchors || !edit.after) return { edit };
    const entries = operations.flatMap(({ entry, before, after }) => {
      if (!before?.some(generation => generation.canceled) && !after?.some(generation => generation.canceled)) return [entry];
      const keptBefore = entry.before.filter((_, i) => !before?.[i].canceled);
      const keptAfter = entry.after.filter((_, i) => !after?.[i].canceled);
      return equal(keptBefore, keptAfter) ? [] : [{ ...entry, before: keptBefore, after: keptAfter }];
    });
    return {
      edit: {
        ...edit, entries, confirmedEntry: confirmation?.canceled ? undefined : edit.confirmedEntry,
        after: { ...edit.after, entries: edit.after.entries.filter((_, i) => !anchors[i]?.canceled) },
      },
      localConfirmation: confirmation?.added,
    };
  });
}

export function composeEmbeddedBookEdits(edits: EmbeddedBookEdit[]) {
  const composed: Array<Omit<EmbeddedBookEdit, 'entries'> & { entries: EntryOperation[]; localConfirmation?: boolean }> = [];
  const replacements = new Map<number, {
    change: StructuralEntryEdit; last: EntryEdit; copied: boolean;
    preserveFieldOrder?: true; confirmedCopySource?: true;
  }>();
  for (const { edit, localConfirmation } of dropCanceledGenerations(edits)) {
    if (edit.generatedKeys) {
      const { entry, keys } = edit.generatedKeys;
      const pending = replacements.get(entry.id);
      const row = pending?.change.after[0];
      if (pending && row && sameLorebookEntry(entry, row)) {
        pending.change.after = [appendGeneratedKeys(row, keys)];
        pending.preserveFieldOrder = true;
      }
      composed.push({ ...edit, entries: [] });
      continue;
    }
    const previous = composed.at(-1);
    if (previous && !previous.before && !edit.confirmedEntry && !edit.entries.some(entry => entry.detached || entry.bodyAcceptance || entry.bodyDraft || entry.bodyChange?.token)) {
      previous.after = applyEmbeddedBookEdit(previous.after, edit);
      continue;
    }
    if (!edit.before || !edit.after) {
      replacements.clear();
      composed.push({ ...edit, entries: [] });
      continue;
    }
    if (edit.duplicate && edit.confirmedEntry) {
      const pending = replacements.get(edit.confirmedEntry.id);
      const row = pending?.change.after[0];
      if (pending && row && sameLorebookEntry(edit.confirmedEntry, row)) {
        pending.preserveFieldOrder = true;
        pending.confirmedCopySource = true;
      }
    }

    const entries: EntryOperation[] = [];
    for (const entry of edit.entries) {
      if (entry.detached) {
        entries.push({ edit: entry, structural: entry });
        continue;
      }
      const replacement = replacements.get(entry.id);
      if (entry.fields.length) {
        if (replacement?.last.after.length === 1 && sameLorebookEntry(replacement.last.after[0], entry.before[0])) {
          replacement.change.after = [mergeEntryFields(replacement.change.after[0], entry)];
          if (replacement.preserveFieldOrder || entry.bodyChange || entry.bodyDraft || entry.bodyAcceptance
            || (replacement.copied && entry.fields.some(({ field }) => field === 'content'))) {
            entries.push({ edit: entry, structural: replacement.change });
          } else {
            replacement.last.after = [mergeEntryFields(replacement.last.after[0], entry)];
          }
        } else {
          entries.push({ edit: entry });
        }
      } else {
        // Keep each operation at its original position and share a decision across the ID's replacement.
        const operation = { ...entry };
        const afterCopy = replacement?.confirmedCopySource && replacement.last.after.some(row =>
          entry.before.some(previous => sameLorebookEntry(previous, row)));
        const prior = afterCopy ? undefined : replacement?.change;
        const change = prior ?? { ...entry };
        if (prior && !change.after.length && entry.after.length && change.before.length) change.reinserted = true;
        change.after = entry.after;
        replacements.set(entry.id, { change, last: operation, copied: edit.duplicate?.id === entry.id });
        entries.push({ edit: operation, structural: change, ...(afterCopy && { requiresPlacedRow: true }) });
      }
    }
    if (edit.fields.length || entries.length || edit.confirmedEntry) composed.push({ ...edit, entries, localConfirmation });
  }

  const apply = (book: CharacterBook | undefined, options: {
    conflicts?: Set<string>;
    requiredEntries?: ReadonlyMap<number, string>;
    replay?: ReadonlyMap<StructuralEntryEdit, EntryDecision>;
    checkConfirmations?: boolean;
    bodyTracker?: BodyChangeTracker;
    onManualBodyConflict?: (conflict: ManualBodyConflict, rejected: EntryEdit) => void;
  } = {}) => {
    const decisions = new Map<StructuralEntryEdit, EntryDecision>();
    const rejectedAnchors = new Set<number>();
    const suppressedCopies = new Set<number>();
    const decide = (change: StructuralEntryEdit, current: LorebookEntry[]): EntryDecision => {
      const previous = (options.replay ?? decisions).get(change);
      if (previous) return previous;
      if (options.replay) return { apply: false };
      const path = options.requiredEntries?.get(change.id) ?? entryConflictPath(change, current);
      const needsReview = change.detached || options.requiredEntries?.has(change.id);
      const differs = change.reinserted || !equal(change.after, current);
      const conflict = options.conflicts && (needsReview || (differs && !equal(change.before, current))) ? path : undefined;
      if (conflict) options.conflicts?.add(conflict);
      const decision = { apply: !conflict && !!differs, conflict };
      decisions.set(change, decision);
      return decision;
    };
    for (const edit of composed) {
      if (options.replay && (!book || !edit.before || !edit.after)) continue;
      if (!edit.before || !edit.after) rejectedAnchors.clear();
      book = applyBookEdit(book, edit, edit.entries, {
        conflicts: options.conflicts, decide, rejectedAnchors, suppressedCopies, structuralOnly: !!options.replay,
        checkConfirmations: options.checkConfirmations, localConfirmation: edit.localConfirmation, bodyTracker: options.bodyTracker,
        onManualBodyConflict: options.onManualBodyConflict,
      });
    }
    return { book, decisions, suppressedCopies };
  };
  return { apply };
}

export function discardExpiredEntryConfirmation(edits: EmbeddedBookEdit[], expired: NonNullable<EmbeddedBookEdit['confirmedEntry']>) {
  const discarded: LorebookEntry[] = [];
  const isDiscarded = (row: Pick<LorebookEntry, 'id' | 'entryIdentity'>) =>
    discarded.some(entry => sameLorebookEntry(entry, row));
  const filterBook = (book: CharacterBook | undefined) => book && { ...book, entries: book.entries.filter(row => !isDiscarded(row)) };
  const filterEdits = (pending: EmbeddedBookEdit[]) => pending.flatMap(edit => {
    if (edit.confirmedEntry === expired || (edit.confirmedEntry && isDiscarded(edit.confirmedEntry))) {
      for (const { before, after } of edit.entries) {
        discarded.push(...after.filter(row => !before.some(previous => sameLorebookEntry(previous, row))));
      }
      return [];
    }
    if (edit.generatedKeys && isDiscarded(edit.generatedKeys.entry)) return [];
    const entries = edit.entries.filter(entry => entry.bodyAcceptance?.row !== expired && !entry.before.some(isDiscarded));
    if (!entries.length && !edit.fields.length && edit.before && edit.after && !edit.confirmedEntry && !edit.generatedKeys) return [];
    return [{ ...edit, entries, before: filterBook(edit.before), after: filterBook(edit.after) }];
  });
  if (!edits.some(edit => edit.confirmedEntry === expired || edit.entries.some(entry => entry.bodyAcceptance?.row === expired))) return;
  const remaining = filterEdits(edits);
  return { remaining, filterEdits };
}

export function splitDependentEntryEdits(edits: EmbeddedBookEdit[], earlier: EmbeddedBookEdit[]) {
  const replacements = new Map<number, LorebookEntry[]>();
  for (const edit of earlier) {
    if (!edit.before || !edit.after) replacements.clear();
    if (!edit.before && edit.after) {
      for (const [id, entries] of groupEntries(edit.after.entries)) replacements.set(id, entries);
    }
    for (const entry of edit.entries) {
      if (!entry.fields.length && !entry.detached) replacements.set(entry.id, entry.after);
    }
  }

  const dependent: EmbeddedBookEdit[] = [];
  const remaining: EmbeddedBookEdit[] = [];
  for (const edit of edits) {
    if (edit.generatedKeys) {
      const { entry, wasSaved } = edit.generatedKeys;
      const rows = replacements.get(entry.id);
      const target = !wasSaved && rows?.length === 1 && sameLorebookEntry(rows[0], entry) ? dependent : remaining;
      target.push(edit);
      continue;
    }
    if (edit.confirmedEntry) {
      const rows = replacements.get(edit.confirmedEntry.id);
      const copy = edit.entries.find(entry => entry.id === edit.duplicate?.id && !entry.before.length);
      if (copy && rows?.length === 1 && sameLorebookEntry(rows[0], edit.confirmedEntry)) {
        dependent.push(edit);
        replacements.set(copy.id, copy.after);
      } else {
        remaining.push(edit);
      }
      continue;
    }
    if (!edit.before || !edit.after) {
      replacements.clear();
      remaining.push(edit);
      continue;
    }
    const isDependent = (entry: EntryEdit) => {
      if (entry.bodyAcceptance) return false;
      const replaced = replacements.get(entry.id);
      return replaced?.length === 1 && entry.before.length === 1
        && sameLorebookEntry(replaced[0], entry.before[0]);
    };
    const entries = edit.entries.filter(isDependent).map(entry => {
      if (!entry.detached) return entry;
      const { id, before, after } = entry;
      const fields = diffFields(before[0], after[0], (row, field) => row[field as keyof LorebookEntry]);
      return { id, before, after, fields };
    });
    if (entries.length) dependent.push({ ...edit, fields: [], entries });
    const independent = edit.entries.filter(entry => !isDependent(entry));
    if (edit.fields.length || independent.length) remaining.push({ ...edit, entries: independent });
  }
  return { dependent, remaining };
}

function entryConflictPath(edit: EntryEdit, current: LorebookEntry[]): string {
  const collision = current.length > 0 && (!edit.before.length || current.length > 1 || edit.before.length > 1 || edit.after.length > 1);
  return `entries.${edit.id}${collision && !edit.detached ? '.id' : ''}`;
}

function mergeEntryFields(current: LorebookEntry, edit: EntryEdit, { conflicts, preserveSavedContent }: EntryMergeOptions = {}): LorebookEntry {
  const merged = { ...current };
  for (const { field, before, after } of edit.fields) {
    if (preserveSavedContent && field === 'content' && before !== current.content) continue;
    if (shouldApply(before, after, current[field as keyof LorebookEntry], `entries.${edit.id}.${field}`, conflicts)) {
      Object.assign(merged, { [field]: after });
    }
  }
  return merged;
}

interface EntryMergeOptions {
  onManualBodyConflict?: (conflict: ManualBodyConflict, rejected: EntryEdit) => void;
  conflicts?: Set<string>;
  decide?: (change: StructuralEntryEdit, current: LorebookEntry[]) => EntryDecision;
  rejectedAnchors?: Set<number>;
  suppressedCopies?: Set<number>;
  structuralOnly?: boolean;
  preserveReplacements?: boolean;
  preserveSavedContent?: boolean;
  localConfirmation?: boolean;
  checkConfirmations?: boolean;
  bodyTracker?: BodyChangeTracker;
}

function insertionIndex(
  entries: LorebookEntry[], desiredOrder: LorebookEntry[], id: number, rejectedAnchors?: Set<number>,
): number {
  const position = desiredOrder.findIndex(entry => entry.id === id);
  if (position < 0) return entries.length;
  const anchorIndex = (entry: LorebookEntry) => rejectedAnchors?.has(entry.id) ? -1
    : entries.findIndex(candidate => sameLorebookEntry(candidate, entry));
  for (let i = position - 1; i >= 0; i -= 1) {
    const anchor = anchorIndex(desiredOrder[i]);
    if (anchor >= 0) return anchor + 1;
  }
  for (let i = position + 1; i < desiredOrder.length; i += 1) {
    const anchor = anchorIndex(desiredOrder[i]);
    if (anchor >= 0) return anchor;
  }
  return position === 0 ? 0 : entries.length;
}

function mergeEntries(
  entries: LorebookEntry[], desiredOrder: LorebookEntry[], edits: EntryOperation[],
  { conflicts, decide, rejectedAnchors, structuralOnly, preserveReplacements, preserveSavedContent }: EntryMergeOptions,
): LorebookEntry[] {
  if (!edits.length) return entries;
  const result = [...entries];
  const durable = groupEntries(entries);
  const updates = new Map<number, LorebookEntry>();
  for (const { edit, structural } of edits) {
    const current = durable.get(edit.id) ?? [];
    if (edit.fields.length && current.length === 1 && sameLorebookEntry(edit.before[0], current[0])) {
      if (!structuralOnly) updates.set(edit.id, mergeEntryFields(current[0], edit, { conflicts, preserveSavedContent }));
      continue;
    }
    if (preserveReplacements && (edit.fields.length || (!edit.before.length && current.length))) continue;

    const decision = decide?.(structural ?? edit, current);
    if (decision && edit.after.length && !edit.detached) {
      if (decision.conflict) rejectedAnchors?.add(edit.id);
      else rejectedAnchors?.delete(edit.id);
    }
    const apply = decision ? decision.apply : shouldApply(edit.before, edit.after, current, entryConflictPath(edit, current), conflicts);
    if (!apply) continue;
    const index = result.indexOf(current[0]);
    for (let i = result.length - 1; i >= 0; i -= 1) {
      if (result[i].id === edit.id) result.splice(i, 1);
    }
    if (!edit.after.length) continue;
    if (index >= 0 && edit.before.length) {
      result.splice(index, 0, ...edit.after);
      continue;
    }
    result.splice(insertionIndex(result, desiredOrder, edit.id, rejectedAnchors), 0, ...edit.after);
  }
  return updates.size ? result.map(entry => updates.get(entry.id) ?? entry) : result;
}

export function applyEmbeddedBookEdit(
  book: CharacterBook | undefined, edit: EmbeddedBookEdit, options: Pick<EntryMergeOptions, 'conflicts' | 'preserveReplacements' | 'preserveSavedContent' | 'bodyTracker'> = {},
): CharacterBook | undefined {
  return applyBookEdit(book, edit, edit.entries.map(edit => ({ edit })), options);
}

function applyBookEdit(
  book: CharacterBook | undefined, edit: Omit<EmbeddedBookEdit, 'entries'>, entries: EntryOperation[], options: EntryMergeOptions,
): CharacterBook | undefined {
  const applicable = entries.filter(({ edit, structural, requiresPlacedRow }) => !(requiresPlacedRow || (structural && edit.fields.length))
    || !options.rejectedAnchors?.has(edit.id) || hasLorebookEntryGeneration(book?.entries, edit.before[0]));
  const tracker = options.bodyTracker;
  const prepared = tracker ? applicable.map(operation => {
    const { edit } = operation;
    try {
      return { ...operation, edit: tracker.prepare(book, edit) };
    } catch (error) {
      if (!(error instanceof ManualBodyConflict) || !options.onManualBodyConflict) throw error;
      options.onManualBodyConflict(error, edit);
      return { ...operation, edit: {
        ...edit, fields: edit.fields.filter(field => field.field !== 'content'),
        bodyDraft: undefined, bodyAcceptance: undefined, bodyChange: undefined,
      } };
    }
  }) : applicable;
  const after = mergeBookEdit(book, edit, prepared, options);
  tracker?.observe(book, after, prepared.map(operation => operation.edit));
  return after;
}

function appendGeneratedKeys(row: LorebookEntry, keys: readonly string[]): LorebookEntry {
  const existing = new Set(row.keys.map(key => key.toLowerCase()));
  const merged = [...row.keys];
  for (const key of keys) {
    const normalized = key.toLowerCase();
    if (existing.has(normalized)) continue;
    merged.push(key);
    existing.add(normalized);
  }
  return merged.length === row.keys.length ? row : { ...row, keys: merged };
}

function mergeBookEdit(
  book: CharacterBook | undefined, edit: Omit<EmbeddedBookEdit, 'entries'>, entries: EntryOperation[], options: EntryMergeOptions,
): CharacterBook | undefined {
  if (edit.generatedKeys) {
    const { entry, keys } = edit.generatedKeys;
    if (!book || !hasLorebookEntryGeneration(book.entries, entry)) return book;
    const live = book.entries.find(row => row.id === entry.id)!;
    const merged = appendGeneratedKeys(live, keys);
    return merged === live ? book : {
      ...book, entries: book.entries.map(row => row === live ? merged : row),
    };
  }
  const current = normalizeCardBook(book);
  const confirmed = edit.confirmedEntry;
  const duplicate = edit.duplicate;
  const insertion = duplicate && entries.find(({ edit }) => edit.id === duplicate.id && !edit.before.length && edit.after.length);
  const live = confirmed && hasLorebookEntryGeneration(current?.entries, confirmed)
    ? current?.entries.find(row => row.id === confirmed.id) : undefined;
  if (confirmed && !live) {
    if (insertion && options.localConfirmation && options.rejectedAnchors?.has(confirmed.id)) {
      options.rejectedAnchors.add(insertion.edit.id);
      options.suppressedCopies?.add(insertion.edit.id);
      return current;
    }
    if ((options.conflicts || options.checkConfirmations) && !options.localConfirmation
      || (options.bodyTracker && insertion && duplicate?.draft)) {
      throw new EntryConfirmationExpired(edit.confirmationSource ?? edit.confirmedEntry);
    }
    return current;
  }
  if (options.preserveReplacements && !!edit.before !== !!current) return current;
  if (!current || !edit.before || !edit.after) {
    return shouldApply(edit.before, edit.after, current, 'book', options.conflicts) ? edit.after : current;
  }

  if (insertion && live) {
    if (duplicate?.draft && options.bodyTracker && !options.bodyTracker.hasDraftDependencies(duplicate.draft, live)) {
      throw new EntryConfirmationExpired(edit.confirmationSource ?? confirmed);
    }
    entries = entries.map(operation => operation === insertion
      ? { ...operation, edit: { ...operation.edit, after: operation.edit.after.map(row => ({ ...row, content: live.content })) } }
      : operation);
  }
  const merged = { ...current, entries: mergeEntries(current.entries, edit.after.entries, entries, options) };
  if (options.structuralOnly) return merged;
  for (const { field, before, after } of edit.fields) {
    if (shouldApply(before, after, bookField(current, field), field, options.conflicts)) {
      Object.assign(merged, { [field]: after });
    }
  }
  return merged;
}
