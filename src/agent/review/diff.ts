import { diffEntrySettings, settingValueOrDefault } from '../../components/history/snapshotChanges';
import { stableSerialize } from '../../utils/snapshotCompare';
import { applyFieldEdits, diffFields, fieldValuesEqual, type FieldEdit } from '../../utils/objectFieldEdits';
import type { CharacterBook, CharacterSpec, LorebookEntry } from '../../db/characterTypes';
import { sameLorebookEntry, uniqueLorebookEntries } from '../../db/lorebookEntryIdentity';
import { lorebookEntryInvariant } from '../hosts/lorebook/tools';
import {
  fieldLabel,
  getFieldValue,
  parseCommaList,
  setFieldValue,
  type CharacterAgentFieldId,
} from '../hosts/character/fields';
import type {
  AgentReviewChange,
  AppliedCharacterReview,
  CharacterReviewPayload,
  LorebookReviewPayload,
  ReviewDecision,
  ReviewDecisions,
} from './types';

export const REVIEWABLE_SPEC_FIELDS: CharacterAgentFieldId[] = [
  'name',
  'description',
  'personality',
  'scenario',
  'first_mes',
  'mes_example',
  'system_prompt',
  'post_history_instructions',
  'physical_description',
  'creator',
  'creator_notes',
  'character_version',
  'avatar',
  'tags',
];

const BOOK_SETTING_KEYS = [
  'name',
  'description',
  'scan_depth',
  'token_budget',
  'recursive_scanning',
] as const;

export function specFieldText(spec: CharacterSpec, fieldId: CharacterAgentFieldId): string {
  return getFieldValue(spec, fieldId);
}

export function parseTagsList(raw: string): string[] {
  return parseCommaList(raw);
}

export function entryTitle(entry: LorebookEntry): string {
  return entry.comment || entry.name || `Entry #${entry.id}`;
}

function cloneBook(book: CharacterBook): CharacterBook {
  return structuredClone(book);
}

function needsPrimaryKey(entry: LorebookEntry): boolean {
  return entry.enabled !== false && !entry.constant;
}

export function entryReviewError(change: AgentReviewChange, decision?: ReviewDecision): 'keys' | 'content' | 'name' | undefined {
  if (change.kind !== 'entry-added' && change.kind !== 'entry-updated') return;
  if (change.nameConflict) return 'name';
  const content = decision?.edited ?? (change.kind === 'entry-added' ? change.content : change.afterContent);
  const keys = decision?.editedKeys ?? (change.kind === 'entry-added' ? change.keys : change.afterKeys);
  return lorebookEntryInvariant({ content, keys, constant: !change.requiresPrimaryKey, enabled: true });
}

function entryName(entry: LorebookEntry): string {
  return (entry.name?.trim() || entry.keys?.[0]?.trim() || '').toLowerCase();
}

function cloneSpecShallow(spec: CharacterSpec): CharacterSpec {
  return {
    ...spec,
    alternate_greetings: [...(spec.alternate_greetings ?? [])],
    tags: spec.tags ? [...spec.tags] : spec.tags,
  };
}

export function diffSpecChanges(
  original: CharacterSpec,
  proposed: CharacterSpec,
): AgentReviewChange[] {
  const changes: AgentReviewChange[] = [];
  for (const id of REVIEWABLE_SPEC_FIELDS) {
    const before = specFieldText(original, id);
    const after = specFieldText(proposed, id);
    if (before !== after) {
      changes.push({ id: `field:${id}`, kind: 'field', fieldId: id, label: fieldLabel(id), before, after });
    }
  }

  const beforeGreetings = original.alternate_greetings ?? [];
  const afterGreetings = proposed.alternate_greetings ?? [];
  if (JSON.stringify(beforeGreetings) !== JSON.stringify(afterGreetings)) {
    if (afterGreetings.length > beforeGreetings.length) {
      const overlap = beforeGreetings.length;
      afterGreetings.slice(0, overlap).forEach((after, index) => {
        const before = beforeGreetings[index] ?? '';
        if (before !== after) {
          changes.push({ id: `greeting:${index}`, kind: 'greeting', index, before, after, added: false });
        }
      });
      afterGreetings.slice(overlap).forEach((after, offset) => {
        const index = overlap + offset;
        changes.push({ id: `greeting:${index}`, kind: 'greeting', index, before: '', after, added: true });
      });
    } else if (beforeGreetings.length === afterGreetings.length) {
      afterGreetings.forEach((after, index) => {
        const before = beforeGreetings[index] ?? '';
        if (before !== after) {
          changes.push({ id: `greeting:${index}`, kind: 'greeting', index, before, after, added: false });
        }
      });
    } else {
      changes.push({
        id: 'greetings',
        kind: 'greetings',
        before: [...beforeGreetings],
        after: [...afterGreetings],
      });
    }
  }
  return changes;
}

export function diffBookChanges(
  original: CharacterBook,
  proposed: CharacterBook,
): AgentReviewChange[] {
  const changes: AgentReviewChange[] = [];
  const beforeById = new Map<number, LorebookEntry>();
  for (const entry of original.entries ?? []) beforeById.set(entry.id, entry);
  const afterById = new Map<number, LorebookEntry>();
  for (const entry of proposed.entries ?? []) afterById.set(entry.id, entry);
  const originalRows = uniqueLorebookEntries(original);

  for (const entry of afterById.values()) {
    const before = beforeById.get(entry.id);
    if (!before || !sameLorebookEntry(before, entry)) {
      changes.push({
        id: `entry-added:${entry.id}`,
        kind: 'entry-added',
        entryId: entry.id,
        title: entryTitle(entry),
        keys: [...(entry.keys ?? [])],
        content: entry.content ?? '',
        ...(needsPrimaryKey(entry) && { requiresPrimaryKey: true }),
      });
    } else if (!fieldValuesEqual(before, entry)) {
      const fields = diffFields(before, entry).filter(({ field }) => field !== 'id' && field !== 'entryIdentity');
      if (!fields.length) continue;
      changes.push({
        id: `entry-updated:${entry.id}`,
        kind: 'entry-updated',
        entryId: entry.id,
        ...(before.entryIdentity !== undefined && { entryIdentity: before.entryIdentity }),
        ...(originalRows.get(entry.id) === null && { unresolved: true }),
        fields,
        ...entryUpdateDetails(before, entry),
      });
    }
  }

  for (const entry of beforeById.values()) {
    const after = afterById.get(entry.id);
    if (!after || !sameLorebookEntry(entry, after)) {
      changes.push({
        id: `entry-deleted:${entry.id}`,
        kind: 'entry-deleted',
        entryId: entry.id,
        ...(entry.entryIdentity !== undefined && { entryIdentity: entry.entryIdentity }),
        ...(originalRows.get(entry.id) === null && { unresolved: true }),
        title: entryTitle(entry),
        content: entry.content ?? '',
      });
    }
  }

  const fields = BOOK_SETTING_KEYS.flatMap(field => {
    const before = settingValueOrDefault(field, original[field]);
    const after = settingValueOrDefault(field, proposed[field]);
    return fieldValuesEqual(before ?? null, after ?? null) ? [] : [{ field, before: original[field], after: proposed[field] }];
  });
  if (fields.length > 0) {
    changes.push({ id: 'book-settings', kind: 'book-settings', fields, summary: bookSettingsSummary(original, fields) });
  }
  return changes;
}

function entryUpdateDetails(before: LorebookEntry, after: LorebookEntry) {
  return {
    title: entryTitle(after),
    beforeContent: before.content ?? '',
    afterContent: after.content ?? '',
    beforeKeys: before.keys ?? [],
    afterKeys: after.keys ?? [],
    settings: diffEntrySettings(before, after),
    requiresPrimaryKey: needsPrimaryKey(after),
  };
}

export function rebaseEntryUpdate(change: Extract<AgentReviewChange, { kind: 'entry-updated' }>, current: LorebookEntry): AgentReviewChange {
  const merged = applyFieldEdits(current, change.fields);
  return { ...change, entryIdentity: current.entryIdentity, ...entryUpdateDetails(current, merged) };
}

export function bookSettingsSummary(current: CharacterBook, fields: readonly FieldEdit[]): string[] {
  return fields.map(({ field, after }) => {
    const before = settingValueOrDefault(field, current[field as (typeof BOOK_SETTING_KEYS)[number]]);
    return `${field}: ${formatSettingValue(before)} → ${formatSettingValue(settingValueOrDefault(field, after))}`;
  });
}

function formatSettingValue(value: unknown): string {
  if (value == null || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  return String(value);
}

function diffReviewSpec({ originalSpec, proposedSpec, greetingOrigins }: CharacterReviewPayload): AgentReviewChange[] {
  if (!proposedSpec) return [];
  const changes = diffSpecChanges(originalSpec, proposedSpec);
  if (!changes.some((change) => change.kind === 'greeting')) return changes;

  const before = originalSpec.alternate_greetings ?? [];
  const after = proposedSpec.alternate_greetings ?? [];
  const changedIndexes = before.flatMap((text, index) => text === after[index] ? [] : [index]);
  const legacyAmbiguous = !greetingOrigins && (changedIndexes.length > 1
    || changedIndexes.some((index) => before.includes(after[index])));
  const structural = greetingOrigins?.some((origin, index) => origin !== (index < before.length ? index : null));
  if (!structural && !legacyAmbiguous) return changes;

  return [...changes.filter((change) => change.kind !== 'greeting'), {
    id: 'greetings', kind: 'greetings', before, after,
    ...(legacyAmbiguous && { requiresApproval: true }),
  }];
}

export function diffCharacterReview(payload: CharacterReviewPayload): AgentReviewChange[] {
  const changes = diffReviewSpec(payload);
  if (payload.proposedBook) {
    changes.push(...diffBookChanges(payload.originalBook, payload.proposedBook));
  }
  return changes;
}

export function diffLorebookReview(payload: LorebookReviewPayload): AgentReviewChange[] {
  return diffBookChanges(payload.originalBook, payload.proposedBook);
}

export function defaultDecisions(changes: AgentReviewChange[]): ReviewDecisions {
  const decisions: ReviewDecisions = {};
  for (const change of changes) {
    decisions[change.id] = { approved: !change.unresolved && !entryReviewError(change)
      && !(change.kind === 'greetings' && change.requiresApproval) };
  }
  return decisions;
}

function reviewChangeLabel(change: AgentReviewChange, renumbered?: ReadonlyMap<number, number>): string {
  switch (change.kind) {
    case 'field':
      return change.label;
    case 'greeting':
      return `greeting ${change.index + 1}`;
    case 'greetings':
      return 'the greetings list';
    case 'entry-added':
      return `“${change.title}” (#${renumbered?.get(change.entryId) ?? change.entryId})`;
    case 'entry-updated':
    case 'entry-deleted':
      return `“${change.title}” (#${change.entryId})`;
    case 'book-settings':
      return 'book settings';
  }
}

/** One line for the model on what the user kept. Null decisions mean the proposal was discarded. */
export function formatReviewOutcome(
  changes: AgentReviewChange[],
  decisions: ReviewDecisions | null,
  renumbered?: ReadonlyMap<number, number>,
  committed?: ReadonlySet<string>,
): string {
  if (!decisions) return 'The user discarded every change from this run.';
  if (changes.length === 0) return 'All proposed changes were already applied.';
  const applied: string[] = [];
  const edited: string[] = [];
  const rejected: string[] = [];
  const unapplied: string[] = [];
  for (const change of changes) {
    const decision = decisions[change.id];
    const label = reviewChangeLabel(change, renumbered);
    if (change.unresolved || entryReviewError(change, decision)
      || (decision?.approved && committed && !committed.has(change.id))) {
      unapplied.push(label);
    } else if (!decision?.approved) rejected.push(label);
    else if (decision.edited != null || decision.editedKeys != null) edited.push(label);
    else applied.push(label);
  }
  if (edited.length === 0 && rejected.length === 0 && unapplied.length === 0) {
    return 'The user applied every change from this run.';
  }
  const parts: string[] = [];
  if (applied.length > 0) parts.push(`Applied: ${applied.join(', ')}.`);
  if (edited.length > 0) parts.push(`Applied with the user's own edits: ${edited.join(', ')}.`);
  if (rejected.length > 0) parts.push(`Rejected: ${rejected.join(', ')}.`);
  if (unapplied.length > 0) parts.push(`Unapplied: ${unapplied.join(', ')}.`);
  return parts.join(' ');
}

export function countApproved(decisions: ReviewDecisions): number {
  return Object.values(decisions).filter((decision) => decision.approved).length;
}

/** The shortest dash line (`---` or longer) that is no line of any greeting, so `---` scene breaks survive an edit. */
export function greetingsEditSeparator(greetings: string[]): string {
  const lines = new Set(greetings.flatMap((greeting) => greeting.split(/\r?\n/)));
  let separator = '---';
  while (lines.has(separator)) separator += '-';
  return separator;
}

export function formatGreetingsForEdit(greetings: string[]): string {
  return greetings.join(`\n${greetingsEditSeparator(greetings)}\n`);
}

export function parseGreetingsFromEdit(raw: string, separator = '---'): string[] {
  const split = `\n${separator}\n`;
  if (raw.includes(split)) {
    return raw.split(split).filter((part) => part.trim() !== '');
  }
  if (raw.trim() === '') return [];
  return [raw];
}

/**
 * Applies approved review decisions onto a base spec. The base is usually the
 * live card at apply time (not the run-start original) so concurrent editor
 * edits to untouched fields survive the apply.
 */
export function applySpecDecisions(
  base: CharacterSpec,
  changes: AgentReviewChange[],
  decisions: ReviewDecisions,
  committed?: Set<string>,
): CharacterSpec | undefined {
  let changed = false;
  let next = cloneSpecShallow(base);
  for (const change of changes) {
    const decision = decisions[change.id];
    if (!decision?.approved) continue;
    if (change.kind === 'field') {
      const updated = setFieldValue(next, change.fieldId, decision.edited ?? change.after);
      if (specFieldText(updated, change.fieldId) === specFieldText(next, change.fieldId)) continue;
      next = updated;
    } else if (change.kind === 'greeting') {
      const greetings = [...(next.alternate_greetings ?? [])];
      const text = decision.edited ?? change.after;
      if (change.unresolved || text.trim() === '') continue;
      if (change.added) {
        greetings.splice(Math.max(0, Math.min(change.index, greetings.length)), 0, text);
        next.alternate_greetings = greetings;
      } else {
        if (change.index < 0 || change.index >= greetings.length || greetings[change.index] === text) continue;
        greetings[change.index] = text;
        next.alternate_greetings = greetings;
      }
    } else if (change.kind === 'greetings') {
      const lines =
        decision.edited != null
          ? parseGreetingsFromEdit(decision.edited, greetingsEditSeparator(change.after))
          : [...change.after];
      if (stableSerialize(lines) === stableSerialize(next.alternate_greetings)) continue;
      next.alternate_greetings = lines;
    } else {
      continue;
    }
    changed = true;
    committed?.add(change.id);
  }
  if (!changed) return undefined;
  return next;
}

/**
 * Applies approved review decisions onto a base book. Added entries are
 * rebased to fresh ids when the id is already taken in the base (the user may
 * have added entries while the review was staged). Updates and deletions
 * require a unique current entry with the reviewed identity.
 */
function planEntryDecisions(
  base: CharacterBook, proposed: CharacterBook, changes: AgentReviewChange[], decisions: ReviewDecisions,
) {
  const currentById = uniqueLorebookEntries(base);
  const proposedById = uniqueLorebookEntries(proposed);
  const edits = new Map<string, { before?: LorebookEntry; after?: LorebookEntry }>();
  const invalid = new Set<string>();
  const nameConflicts = new Set<string>();
  for (const change of changes) {
    const decision = decisions[change.id];
    if (!decision?.approved || change.unresolved
      || (change.kind !== 'entry-added' && change.kind !== 'entry-updated' && change.kind !== 'entry-deleted')) continue;
    const before = change.kind === 'entry-added' ? undefined : currentById.get(change.entryId);
    if (change.kind !== 'entry-added' && (!before || before.entryIdentity !== change.entryIdentity)) continue;
    if (change.kind === 'entry-deleted') {
      if (before) edits.set(change.id, { before });
      continue;
    }
    const basis = change.kind === 'entry-added' ? proposedById.get(change.entryId) : before;
    if (!basis) continue;
    const after = change.kind === 'entry-updated' ? applyFieldEdits(basis, structuredClone(change.fields)) : structuredClone(basis);
    if (decision.edited != null) after.content = decision.edited;
    if (decision.editedKeys != null) after.keys = [...decision.editedKeys];
    if (lorebookEntryInvariant(after)) invalid.add(change.id);
    else edits.set(change.id, { before: before ?? undefined, after });
  }

  // If a rename is rejected, its old name remains occupied and can block other edits.
  for (;;) {
    const replaced = new Set([...edits.values()].map(edit => edit.before));
    const counts = new Map<string, number>();
    const count = (entry: LorebookEntry) => {
      const name = entryName(entry);
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    };
    for (const entry of base.entries ?? []) if (!replaced.has(entry)) count(entry);
    for (const { after } of edits.values()) if (after) count(after);

    const previousSize = edits.size;
    for (const [id, { before, after }] of edits) {
      if (!after) continue;
      const name = entryName(after);
      if ((before && name === entryName(before)) || (counts.get(name) ?? 0) < 2) continue;
      nameConflicts.add(id);
      edits.delete(id);
    }
    if (edits.size === previousSize) return { edits, invalid, nameConflicts };
  }
}

export function entryReviewNameConflicts(
  base: CharacterBook, proposed: CharacterBook, changes: AgentReviewChange[], decisions: ReviewDecisions,
): ReadonlySet<string> {
  return planEntryDecisions(base, proposed, changes, decisions).nameConflicts;
}

/** `renumbered` collects added entries whose id was taken meanwhile (proposed id → saved id). */
export function applyBookDecisions(
  base: CharacterBook,
  proposed: CharacterBook,
  changes: AgentReviewChange[],
  decisions: ReviewDecisions,
  renumbered?: Map<number, number>,
  committed?: Set<string>,
  invalid?: Set<string>,
): CharacterBook | undefined {
  let changed = false;
  let next = cloneBook(base);
  const usedIds = new Set<number>();
  for (const entry of next.entries ?? []) usedIds.add(entry.id);
  const plan = planEntryDecisions(next, proposed, changes, decisions);
  for (const id of plan.invalid) invalid?.add(id);
  for (const id of plan.nameConflicts) invalid?.add(id);

  const orderedChanges = [...changes.filter(change => change.kind === 'entry-deleted'),
    ...changes.filter(change => change.kind !== 'entry-deleted')];
  for (const change of orderedChanges) {
    const decision = decisions[change.id];
    if (!decision?.approved || change.unresolved) continue;
    if (change.kind === 'entry-added') {
      const entry = plan.edits.get(change.id)?.after;
      if (!entry) continue;
      if (usedIds.has(entry.id)) {
        let freshId = 0;
        while (usedIds.has(freshId)) freshId += 1;
        renumbered?.set(entry.id, freshId);
        entry.id = freshId;
      }
      next.entries = [...(next.entries ?? []), entry];
      usedIds.add(entry.id);
    } else if (change.kind === 'entry-updated') {
      const edit = plan.edits.get(change.id);
      const merged = edit?.after;
      const current = edit?.before;
      if (!merged || !current) continue;
      if (stableSerialize(merged) === stableSerialize(current)) continue;
      next.entries = (next.entries ?? []).map((entry) =>
        entry.id === change.entryId ? merged : entry,
      );
    } else if (change.kind === 'entry-deleted') {
      if (!plan.edits.has(change.id)) continue;
      next.entries = (next.entries ?? []).filter((entry) => entry.id !== change.entryId);
      usedIds.delete(change.entryId);
    } else if (change.kind === 'book-settings') {
      if (change.fields.every(({ field, after }) => fieldValuesEqual(next[field as (typeof BOOK_SETTING_KEYS)[number]], after))) continue;
      next = applyFieldEdits(next, change.fields);
    } else {
      continue;
    }
    changed = true;
    committed?.add(change.id);
  }
  return changed ? next : undefined;
}

/**
 * Pass the latest saved card as `base` when writing, so editor edits made
 * while the agent ran survive. The default base only answers "is anything
 * approved?".
 */
export function applyCharacterReview(
  payload: CharacterReviewPayload,
  decisions: ReviewDecisions,
  base: { spec: CharacterSpec; book: CharacterBook } = {
    spec: payload.originalSpec,
    book: payload.originalBook,
  },
  renumbered?: Map<number, number>,
): AppliedCharacterReview {
  const result: AppliedCharacterReview = {};
  if (payload.proposedSpec) {
    const changes = diffReviewSpec(payload);
    const spec = applySpecDecisions(base.spec, changes, decisions);
    if (spec) result.spec = spec;
  }
  if (payload.proposedBook) {
    const changes = diffBookChanges(payload.originalBook, payload.proposedBook);
    const book = applyBookDecisions(base.book, payload.proposedBook, changes, decisions, renumbered);
    if (book) result.book = book;
  }
  return result;
}

export function applyLorebookReview(
  payload: LorebookReviewPayload,
  decisions: ReviewDecisions,
  base: CharacterBook = payload.originalBook,
  renumbered?: Map<number, number>,
): CharacterBook | null {
  const changes = diffBookChanges(payload.originalBook, payload.proposedBook);
  return applyBookDecisions(base, payload.proposedBook, changes, decisions, renumbered) ?? null;
}
