import type { CharacterBook, CharacterSpec, LorebookEntryIdentityRemap } from '../../db/characterTypes';
import type { ChatReview } from '../../db/chatRunTypes';
import { resolveLorebookEntryIdentity, sameLorebookEntry, uniqueLorebookEntries } from '../../db/lorebookEntryIdentity';
import { bookSettingsSummary, diffBookChanges, diffCharacterReview, diffLorebookReview, diffSpecChanges, rebaseEntryUpdate } from '../review/diff';
import type { AgentReviewChange, CharacterReviewPayload } from '../review/types';

export function reviewChanges(review: ChatReview): AgentReviewChange[] {
  return review.kind === 'character'
    ? diffCharacterReview(review.payload)
    : diffLorebookReview(review.payload);
}

export function conflictingReviewChanges(
  review: ChatReview,
  latestBook: CharacterBook,
  latestSpec?: CharacterSpec,
  baseline = review,
): Set<string> {
  const concurrent = diffBookChanges(baseline.payload.originalBook, latestBook);
  if (baseline.kind === 'character' && latestSpec) {
    concurrent.push(...diffSpecChanges(baseline.payload.originalSpec, latestSpec));
  }
  const ids = new Set(concurrent.map((change) => change.id));
  const greetingsShifted = concurrent.some((change) => change.kind === 'greetings' || (change.kind === 'greeting' && change.added));
  const greetingsTouched = concurrent.some((change) => change.kind === 'greetings' || change.kind === 'greeting');
  const greetingsAlreadyApplied = review.kind === 'character' && latestSpec && review.payload.proposedSpec
    && sameGreetings(latestSpec.alternate_greetings ?? [], review.payload.proposedSpec.alternate_greetings ?? []);
  return new Set(reviewChanges(review).filter((change) => {
    switch (change.kind) {
      case 'entry-added': return false;
      case 'entry-updated': return concurrent.some(latest => 'entryId' in latest && latest.entryId === change.entryId
        && (latest.kind !== 'entry-updated' || latest.fields.some(field => change.fields.some(proposed => field.field === proposed.field))));
      case 'entry-deleted': return concurrent.some(latest => 'entryId' in latest && latest.entryId === change.entryId);
      case 'book-settings': return concurrent.some(latest => latest.kind === 'book-settings'
        && latest.fields.some(field => change.fields.some(proposed => field.field === proposed.field)));
      case 'greetings': return !greetingsAlreadyApplied && greetingsTouched;
      case 'greeting': return !greetingsAlreadyApplied && (greetingsShifted || (change.added ? greetingsTouched : ids.has(change.id)));
      default: return ids.has(change.id);
    }
  }).map((change) => change.id));
}

type GreetingListChange = Extract<AgentReviewChange, { kind: 'greetings' }>;
type GreetingChange = Extract<AgentReviewChange, { kind: 'greeting' | 'greetings' }>;

function isGreetingChange(change: AgentReviewChange): change is GreetingChange {
  return change.kind === 'greeting' || change.kind === 'greetings';
}

function sameGreetings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((text, index) => text === right[index]);
}

function hasAmbiguousAppend(current: string[], appended: string[]): boolean {
  // Staged origins track the proposal only. A durable edit can re-add the same text at the same index.
  return current.some((text) => appended.includes(text));
}

function rebaseStagedGreetings(change: GreetingListChange, current: string[], origins: (number | null)[]): GreetingListChange {
  if (sameGreetings(current, change.before)) return change;

  const replacement = { ...change, before: current, requiresApproval: true };
  const retained = origins.filter((origin) => origin !== null);
  const reordered = origins.slice(0, retained.length).includes(null)
    || retained.some((origin, index) => index > 0 && origin < retained[index - 1]);
  const proposedPositions = new Map<number, number>();
  origins.forEach((origin, index) => { if (origin !== null) proposedPositions.set(origin, index); });
  const currentPositions = new Map<number, number>();
  const replacements = new Map<number, string[]>();
  for (const [index, text] of change.before.entries()) {
    const proposed = proposedPositions.get(index);
    if (proposed !== undefined && change.after[proposed] === text && !reordered) continue;
    const position = current.indexOf(text);
    if (proposed === undefined && position === -1) continue;
    if (position === -1 || position !== current.lastIndexOf(text)
      || change.before.indexOf(text) !== change.before.lastIndexOf(text)) return replacement;
    if (proposed === undefined) replacements.set(position, []);
    else if (reordered) currentPositions.set(index, position);
    else replacements.set(position, [change.after[proposed]]);
  }

  const additions = origins.flatMap((origin, index) => origin === null ? [change.after[index]] : []);
  let appended = additions;
  if (reordered) {
    const slots = [...currentPositions.values()];
    const sorted = [...slots].sort((left, right) => left - right);
    if (!sorted.every((position, index) => position === slots[index])
      && !retained.every((origin, index) => currentPositions.get(origin) === sorted[index])) return replacement;
    let slot = 0;
    appended = [];
    origins.forEach((origin, index) => {
      appended.push(change.after[index]);
      if (origin !== null) {
        replacements.set(sorted[slot++], appended);
        appended = [];
      }
    });
  }
  return {
    ...change,
    before: current,
    after: [...current.flatMap((text, index) => replacements.get(index) ?? [text]), ...appended],
    ...(hasAmbiguousAppend(current, additions) && { requiresApproval: true }),
  };
}

function rebaseGreetingList(change: GreetingListChange, current: string[]): GreetingListChange {
  if (change.requiresApproval) return { ...change, before: current };
  const retained = new Set(change.after);
  const removed = new Set(change.before.filter((text) => !retained.has(text)));
  const remaining = change.before.filter((text) => !removed.has(text));
  const uniqueRemoval = sameGreetings(remaining, change.after)
    && [...removed].every((text) => change.before.indexOf(text) === change.before.lastIndexOf(text)
      && current.indexOf(text) === current.lastIndexOf(text));
  if (uniqueRemoval) return { ...change, before: current, after: current.filter((text) => !removed.has(text)) };
  return { ...change, before: current, requiresApproval: true };
}

function rebaseGreetings(
  changes: GreetingChange[],
  { originalSpec, proposedSpec, greetingOrigins }: CharacterReviewPayload,
  current: string[],
): GreetingChange[] {
  const [first] = changes;
  if (!first || !proposedSpec) return changes;
  const before = originalSpec.alternate_greetings ?? [];
  const after = proposedSpec.alternate_greetings ?? [];
  if (sameGreetings(current, after)) return [];
  if (first.kind === 'greetings') {
    return [greetingOrigins ? rebaseStagedGreetings(first, current, greetingOrigins) : rebaseGreetingList(first, current)];
  }
  if (sameGreetings(current, before)) return changes;

  const appendOnly = after.length > before.length && before.every((text, index) => text === after[index]);
  const appendAtTail = greetingOrigins !== undefined || appendOnly || before.every((text, index) => text === current[index]);
  const indexed = changes.filter((change) => change.kind === 'greeting');
  const rebased = indexed.map((change) => {
    if (change.added) {
      return appendAtTail ? { ...change, index: current.length + change.index - before.length } : change;
    }
    const index = current.indexOf(change.before);
    if (index < 0 || index !== current.lastIndexOf(change.before)
      || before.indexOf(change.before) !== before.lastIndexOf(change.before)) return { ...change, unresolved: true };
    return { ...change, index };
  });

  const tail = rebased[indexed.findIndex((change) => !change.added && change.index === before.length - 1)];
  if (!greetingOrigins && tail && (tail.unresolved || tail.index !== current.length - 1)) {
    return [{ id: 'greetings', kind: 'greetings', before: current, after, requiresApproval: true }];
  }
  const appended = rebased.filter((change) => change.added).map((change) => change.after);
  if (hasAmbiguousAppend(current, appended)) {
    const origins = greetingOrigins ?? after.map((_, index) => index < before.length ? index : null);
    return [rebaseStagedGreetings({ id: 'greetings', kind: 'greetings', before, after }, current, origins)];
  }
  return rebased;
}

export function reviewAgainstLatest(
  review: ChatReview,
  latestBook: CharacterBook,
  latestSpec?: CharacterSpec,
  entryIdentityRemaps: readonly LorebookEntryIdentityRemap[] = [],
): AgentReviewChange[] {
  const book = review.payload.proposedBook;
  const latestChanges = review.kind === 'character' && latestSpec && review.payload.proposedSpec
    ? diffSpecChanges(latestSpec, review.payload.proposedSpec)
    : [];
  const byId = new Map(latestChanges.map((change) => [change.id, change]));
  const conflicts = conflictingReviewChanges(review, latestBook, latestSpec);
  const changes = reviewChanges(review);
  const greetings = changes.filter(isGreetingChange);
  const currentRows = uniqueLorebookEntries(latestBook);
  const proposedRows = uniqueLorebookEntries(book);
  const targets = new Map(changes.flatMap(change => {
    if (change.kind !== 'entry-updated' && change.kind !== 'entry-deleted') return [];
    const target = resolveLorebookEntryIdentity({ id: change.entryId, entryIdentity: change.entryIdentity }, entryIdentityRemaps);
    const current = currentRows.get(change.entryId);
    return !change.unresolved && target && current && sameLorebookEntry(target, current) ? [[change.id, current] as const] : [];
  }));
  const rebased = review.kind === 'character' && latestSpec
    ? rebaseGreetings(greetings, review.payload, latestSpec.alternate_greetings ?? [])
    : greetings;
  return changes.flatMap((change) => {
    if (isGreetingChange(change)) return change === greetings[0] ? rebased : [];
    const current = conflicts.has(change.id) ? (byId.get(change.id) ?? change) : change;
    if (change.kind === 'entry-added') {
      const row = proposedRows.get(change.entryId);
      if (!row) return [{ ...change, unresolved: true }];
      if (row.entryIdentity && latestBook.entries.some(existing => existing.entryIdentity === row.entryIdentity)) return [];
      return [change];
    }
    if (change.kind === 'entry-updated' || change.kind === 'entry-deleted') {
      const row = targets.get(change.id);
      if (!row
        || (change.kind === 'entry-updated' && !proposedRows.get(change.entryId))) return [{ ...change, unresolved: true }];
      return [change.kind === 'entry-updated' ? rebaseEntryUpdate(change, row) : { ...change, entryIdentity: row.entryIdentity }];
    }
    if (change.kind === 'book-settings') return [{ ...change, summary: bookSettingsSummary(latestBook, change.fields) }];
    return [current];
  });
}
