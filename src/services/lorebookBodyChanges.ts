import { ChangeSet } from '@codemirror/state';
import type { Character, CharacterBook, LorebookBodyRevisions, LorebookEntry, LorebookEntryIdentityRemap, VaultLorebook } from '../db/characterTypes';
import { resolveLorebookEntryIdentity, sameLorebookEntry, uniqueLorebookEntries } from '../db/lorebookEntryIdentity';
import { changesOverlapRange, editorText, normalizeEditorText } from '../editor/externalSync';
import type { EntryEdit } from './embeddedBookEdits';

export type BodyRevision = { lorebookBodyRevisions?: LorebookBodyRevisions } & (
  | { kind: 'vault'; id: string; createdAt: string; revision: string }
  | { kind: 'card'; id: string; createdAt: string; revision: number }
);

type BodyRow = Pick<LorebookEntry, 'id' | 'entryIdentity' | 'content'>;

const bodyRow = ({ id, entryIdentity, content }: BodyRow): BodyRow => ({ id, entryIdentity, content });

export interface BodyDraftStep {
  changes: ChangeSet;
  token: symbol;
}

export interface BodyDraft {
  base: BodyRevision;
  row: BodyRow;
  wasSaved: boolean;
  queued?: readonly BodyDraftStep[];
}

export interface BodyAcceptance extends BodyDraft {
  buffered?: ChangeSet;
  from: number;
  to: number;
  text: string;
  insert: string;
  manual?: { draft: ManualBodyDraft; changes?: ChangeSet; before: string; content: string };
}

export interface ManualBodyDraft extends BodyDraft {
  reviewRequired?: boolean;
}

interface BodyStep {
  changes: ChangeSet;
  token?: symbol;
}

interface RowTransition<Steps = readonly BodyStep[] | undefined> {
  before: BodyRow;
  after: BodyRow;
  steps: Steps;
}

export type BodyReadStep = BodyStep | { before: string; after: string };

export interface CommittedBodyChange {
  changes: ChangeSet;
  steps: readonly BodyStep[];
}

interface CommittedBodyPrefix {
  row: BodyRow;
  revision: BodyRevision;
  steps: readonly BodyStep[];
}

export function vaultBodyRevision(
  { id, createdAt, updatedAt, lorebookBodyRevisions }: Pick<VaultLorebook, 'id' | 'createdAt' | 'updatedAt' | 'lorebookBodyRevisions'>,
): BodyRevision {
  return { kind: 'vault', id, createdAt, revision: updatedAt, lorebookBodyRevisions };
}

export function cardBodyRevision(
  id: string, { createdAt, embeddedBookRevision, lorebookBodyRevisions }: Pick<Character, 'createdAt' | 'embeddedBookRevision' | 'lorebookBodyRevisions'>,
): BodyRevision {
  return { kind: 'card', id, createdAt, revision: embeddedBookRevision ?? 0, lorebookBodyRevisions };
}

export function sameBodyRevision(left?: BodyRevision, right?: BodyRevision): boolean {
  return left?.kind === right?.kind && left?.id === right?.id && left?.createdAt === right?.createdAt
    && left?.revision === right?.revision;
}

function sameBodyOwner(left: BodyRevision, right: BodyRevision): boolean {
  return left.kind === right.kind && left.id === right.id && left.createdAt === right.createdAt;
}

function sameBodyRow(left: BodyRow, right: BodyRow): boolean {
  return sameLorebookEntry(left, right) && left.content === right.content;
}

interface BodyTransition {
  base: BodyRevision;
  revision: BodyRevision;
  rows: Map<number, RowTransition>;
  added: Map<number, RowTransition<readonly BodyStep[]>>;
  neutral: boolean;
}

const MAX_OWNERS = 64;
const MAX_REVISIONS = 16;
const MAX_ROW_STEPS = 64;
const history = new Map<string, BodyTransition[]>();
const ownerKey = (revision: BodyRevision) => `${revision.kind}:${revision.id}`;

function bodyTransition(
  base: BodyRevision, revision: BodyRevision, before: CharacterBook | undefined, after: CharacterBook | undefined,
  exact: ReadonlyMap<number, readonly BodyStep[]> = new Map(),
  remaps: readonly LorebookEntryIdentityRemap[] = [], uncertain: ReadonlySet<number> = new Set(),
  addedInWrite: ReadonlyMap<number, BodyRow> = new Map(),
): BodyTransition | undefined {
  if (!sameBodyOwner(base, revision) || base.revision >= revision.revision) return;
  const previous = uniqueLorebookEntries(before);
  const next = uniqueLorebookEntries(after);
  const rows = new Map<number, RowTransition>();
  for (const [id, old] of previous) {
    if (!old) continue;
    const saved = next.get(id);
    const resolved = resolveLorebookEntryIdentity(old, remaps);
    const steps = exact.get(id) ?? [];
    if (!resolved || !saved || !sameLorebookEntry(resolved, saved)) continue;
    const verified = !uncertain.has(id) && steps.length <= MAX_ROW_STEPS
      && (steps.length ? applySteps(old.content, steps) === normalizeEditorText(saved.content) : old.content === saved.content);
    rows.set(id, { before: bodyRow(old), after: bodyRow(saved), steps: verified ? steps : undefined });
  }
  const added: BodyTransition['added'] = new Map();
  for (const [id, row] of next) {
    const initial = addedInWrite.get(id);
    if (!row?.entryIdentity) continue;
    if (previous.has(id)) {
      const old = previous.get(id);
      const resolved = old && resolveLorebookEntryIdentity(old, remaps);
      if (!initial || !old || (resolved && sameLorebookEntry(resolved, row))) continue;
    }
    const steps = exact.get(id) ?? [];
    const addedRow = initial && resolveLorebookEntryIdentity(initial, remaps);
    const after = bodyRow(row);
    added.set(id, initial && addedRow && sameLorebookEntry(addedRow, row) && !uncertain.has(id)
      && applySteps(initial.content, steps) === normalizeEditorText(row.content)
      ? { before: initial, after, steps } : { before: after, after, steps: [] });
  }
  const neutral = rows.size === previous.size && rows.size === next.size
    && [...rows.values()].every(row => row.steps?.length === 0 && sameBodyRow(row.before, row.after));
  return { base, revision, rows, added, neutral };
}

function clipNeutralTransition(change: BodyTransition, at: BodyRevision, target: BodyRevision): BodyTransition {
  if (!change.neutral || !sameBodyOwner(change.base, at) || !sameBodyOwner(change.revision, target)
    || change.revision.revision <= at.revision || change.base.revision >= target.revision) return change;
  const base = change.base.revision < at.revision ? at : change.base;
  const revision = change.revision.revision > target.revision ? target : change.revision;
  return base === change.base && revision === change.revision ? change : { ...change, base, revision };
}

function recordBodyTransition(transition: BodyTransition) {
  const { revision } = transition;
  const key = ownerKey(revision);
  const known = history.get(key);
  const latest = known?.at(-1);
  if (latest && latest.revision.createdAt > revision.createdAt) return;
  const previous = latest && sameBodyOwner(latest.revision, revision) ? known! : [];
  if (previous.some(change => sameBodyRevision(change.revision, revision)
    || (change.neutral && change.base.revision <= transition.base.revision && change.revision.revision >= revision.revision))) return;
  const ordered = [...previous, transition].sort((left, right) => left.revision.revision < right.revision.revision ? -1 : 1);
  const compacted: BodyTransition[] = [];
  for (const change of ordered) {
    const last = compacted.at(-1);
    if (last?.neutral && change.neutral && sameBodyRevision(last.revision, change.base) && last.rows.size === change.rows.size
      && [...last.rows].every(([id, row]) => {
        const next = change.rows.get(id);
        return !!next && sameBodyRow(row.after, next.before);
      })) {
      compacted[compacted.length - 1] = { ...last, revision: change.revision };
    } else {
      compacted.push(change);
    }
  }
  history.delete(key);
  history.set(key, compacted.slice(-MAX_REVISIONS));
  if (history.size > MAX_OWNERS) history.delete(history.keys().next().value!);
}

function verifiedAddedBodyStart(base: BodyRevision, before: BodyRow, revision: BodyRevision): CommittedBodyPrefix | undefined {
  if (!before.entryIdentity || !sameBodyOwner(base, revision) || base.revision >= revision.revision) return;
  let at = base;
  for (const recorded of history.get(ownerKey(revision)) ?? []) {
    const transition = clipNeutralTransition(recorded, at, revision);
    if (!sameBodyRevision(transition.base, at)) continue;
    if (transition.revision.revision > revision.revision) return;
    const added = transition.added.get(before.id);
    if (added) {
      if (!sameBodyRow(added.before, before)) return;
      return { row: added.after, revision: transition.revision, steps: added.steps };
    }
    if (transition.rows.has(before.id)) return;
    at = transition.revision;
    if (sameBodyRevision(at, revision)) return;
  }
}

function verifiedAddedBodyPrefix(base: BodyRevision, before: BodyRow, revision: BodyRevision) {
  const start = verifiedAddedBodyStart(base, before, revision);
  if (start) return verifiedBodyPrefix(start.revision, start.row, revision, [], start.steps);
}

function applySteps(body: string, steps: readonly BodyStep[]): string | undefined {
  let doc = editorText(normalizeEditorText(body));
  for (const { changes } of steps) {
    if (changes.length !== doc.length) return;
    doc = changes.apply(doc);
  }
  return doc.toString();
}

function verifiedBodyPrefix(
  base: BodyRevision, before: BodyRow, revision: BodyRevision, pending: readonly BodyTransition[] = [], initial: readonly BodyStep[] = [],
): CommittedBodyPrefix | undefined {
  if (!sameBodyOwner(base, revision) || base.revision > revision.revision || initial.length > MAX_ROW_STEPS) return;
  if (sameBodyRevision(base, revision)) return { row: before, revision: base, steps: initial };
  let current = before;
  let at = base;
  const steps = [...initial];
  for (const recorded of [...(history.get(ownerKey(revision)) ?? []), ...pending]) {
    const change = clipNeutralTransition(recorded, at, revision);
    if (!sameBodyRevision(change.base, at)) continue;
    if (change.revision.revision > revision.revision) break;
    const row = change.rows.get(current.id);
    if (!row?.steps || !sameBodyRow(row.before, current)) break;
    steps.push(...row.steps);
    if (steps.length > MAX_ROW_STEPS) return;
    current = row.after;
    at = change.revision;
    if (sameBodyRevision(at, revision)) break;
  }
  return { row: current, revision: at, steps };
}

function exactBodySteps(prefix: CommittedBodyPrefix | undefined, revision: BodyRevision, after: BodyRow) {
  if (prefix && sameBodyRevision(prefix.revision, revision) && sameBodyRow(prefix.row, after)) return prefix.steps;
}

interface CopiedBody {
  base: BodyRevision;
  revision: BodyRevision;
  book: CharacterBook | undefined;
}

export class BodyCopyTransitions {
  private readonly pending: BodyTransition[] = [];

  ranges(source: CopiedBody, destination: CopiedBody, rows: readonly [number, string | null][]) {
    const sourceRows = uniqueLorebookEntries(source.book);
    const destinationRows = uniqueLorebookEntries(destination.book);
    const ranges = new Map<number, BodyStep[]>();
    for (const [id, identity] of rows) {
      const before = destinationRows.get(id);
      const after = sourceRows.get(id);
      if (!before || !after) continue;
      const common = { id, entryIdentity: identity ?? undefined, content: before.content };
      const unchanged = exactBodySteps(verifiedBodyPrefix(destination.base, common, destination.revision, this.pending), destination.revision, before);
      if (!unchanged || unchanged.length) continue;
      const steps = exactBodySteps(verifiedBodyPrefix(source.base, common, source.revision, this.pending), source.revision, after);
      if (steps?.length) ranges.set(id, steps.map(({ changes }) => ({ changes })));
    }
    return ranges;
  }

  add(...args: Parameters<typeof bodyTransition>) {
    const transition = bodyTransition(...args);
    if (transition) this.pending.push(transition);
  }

  record() {
    this.pending.forEach(recordBodyTransition);
  }
}

export function getCommittedBodyChange(
  base: BodyRevision, before: BodyRow, revision: BodyRevision, after: BodyRow, wasSaved = true,
): CommittedBodyChange | undefined {
  const prefix = (wasSaved ? verifiedBodyPrefix : verifiedAddedBodyPrefix)(base, before, revision);
  const steps = exactBodySteps(prefix, revision, after);
  if (!steps || (wasSaved && !steps.length)) return;
  const changes = steps.reduce((combined, step) => combined.compose(step.changes), ChangeSet.empty(normalizeEditorText(before.content).length));
  return { changes, steps };
}

export function getCommittedBodyPath(
  base: BodyRevision, before: BodyRow, revision: BodyRevision, after: BodyRow, wasSaved: boolean,
  remaps: readonly LorebookEntryIdentityRemap[] = [],
): readonly BodyReadStep[] | null | undefined {
  if (!sameBodyOwner(base, revision) || base.revision > revision.revision) return;
  if (wasSaved && sameBodyRevision(base, revision)) return sameBodyRow(before, after) ? [] : null;
  const start = wasSaved ? { row: before, revision: base, steps: [] } : verifiedAddedBodyStart(base, before, revision);
  if (!start) return;
  let { row, revision: at } = start;
  const steps: BodyReadStep[] = [...start.steps];
  const resolvesToAfter = (candidate: BodyRow) => {
    const resolved = resolveLorebookEntryIdentity(candidate, remaps);
    return resolved && sameLorebookEntry(resolved, after);
  };
  const bodyVersion = (owner: BodyRevision) => owner.lorebookBodyRevisions?.[before.id];
  for (const recorded of history.get(ownerKey(revision)) ?? []) {
    const change = clipNeutralTransition(recorded, at, revision);
    if (!sameBodyOwner(change.revision, revision) || change.revision.revision <= at.revision) continue;
    if (change.revision.revision > revision.revision) break;
    const saved = change.rows.get(row.id);
    if (!saved || change.base.revision < at.revision) return null;
    if (sameBodyRevision(change.base, at)) {
      if (!sameBodyRow(row, saved.before)) return null;
    } else {
      if (bodyVersion(at) !== bodyVersion(change.base)) return null;
      if (!sameLorebookEntry(row, saved.before) && !(resolvesToAfter(row) && resolvesToAfter(saved.before))) return null;
      if (row.content !== saved.before.content) steps.push({ before: row.content, after: saved.before.content });
    }
    if (saved.steps) steps.push(...saved.steps);
    else steps.push({ before: saved.before.content, after: saved.after.content });
    row = saved.after;
    at = change.revision;
  }
  if (sameBodyRevision(at, revision)) return sameBodyRow(row, after) ? steps : null;
  if (!resolvesToAfter(row) || bodyVersion(at) !== bodyVersion(revision)) return null;
  if (row.content !== after.content) steps.push({ before: row.content, after: after.content });
  return steps;
}

export function hasCommittedBodyToken(
  base: BodyRevision, revision: BodyRevision, row: BodyRow, token: symbol, remaps: readonly LorebookEntryIdentityRemap[] = [],
): boolean {
  if (!sameBodyOwner(base, revision)) return false;
  return history.get(ownerKey(revision))?.some(change => {
    if (!sameBodyOwner(change.revision, revision) || change.revision.revision <= base.revision
      || change.revision.revision > revision.revision) return false;
    const committed = change.rows.get(row.id) ?? change.added.get(row.id);
    if (!committed?.steps?.some(step => step.token === token)) return false;
    // The recorded ranges may have been rebased by the writer and superseded by another save.
    const resolved = resolveLorebookEntryIdentity(committed.after, remaps);
    return !!resolved && sameLorebookEntry(resolved, row);
  }) ?? false;
}

export function matchesBodyChange(before: string, after: string, changes: ChangeSet): boolean {
  return applySteps(before, [{ changes }]) === normalizeEditorText(after);
}

export function sameBodyChanges(left: ChangeSet, right: ChangeSet): boolean {
  return left === right || JSON.stringify(left.toJSON()) === JSON.stringify(right.toJSON());
}

export function matchingBodyDraftPrefix(queued: readonly BodyDraftStep[], committed: readonly BodyReadStep[]): number {
  let count = 0;
  while (count < queued.length && count < committed.length) {
    const step = committed[count];
    if (!('changes' in step) || queued[count].token !== step.token || !sameBodyChanges(queued[count].changes, step.changes)) break;
    count++;
  }
  return count;
}

export function rebaseBodyChanges(local: ChangeSet, saved: ChangeSet) {
  let overlaps = false;
  local.iterChangedRanges((from, to) => { overlaps ||= changesOverlapRange(saved, from, to); });
  if (overlaps) return null;
  return { local: local.map(saved), saved: saved.map(local, true) };
}

export class BodyAcceptanceExpired extends Error {
  readonly row: BodyRow;

  constructor(row: BodyRow) {
    super('The lorebook entry changed while an AI edit was pending.');
    this.name = 'BodyAcceptanceExpired';
    this.row = row;
  }
}

export class ManualBodyConflict extends Error {
  readonly revision: BodyRevision;
  readonly row: BodyRow;
  readonly current: LorebookEntry | undefined;
  readonly draft: string;
  readonly edit: EntryEdit;

  constructor(revision: BodyRevision, row: BodyRow, current: LorebookEntry | undefined, edit: EntryEdit) {
    super('The saved lorebook body changed while editing.');
    this.name = 'ManualBodyConflict';
    this.revision = revision;
    this.row = row;
    this.current = current;
    this.draft = edit.after[0].content;
    this.edit = edit;
  }
}

export function retainManualBodyConflict(conflicts: readonly ManualBodyConflict[], conflict: ManualBodyConflict): ManualBodyConflict[] {
  return [...conflicts.filter(previous => !(sameBodyOwner(previous.revision, conflict.revision)
    && sameLorebookEntry(previous.row, conflict.row) && previous.draft === conflict.draft)), conflict];
}

export class BodyChangeTracker {
  private readonly base: BodyRevision;
  private readonly before: CharacterBook | undefined;
  private readonly originalRows: ReturnType<typeof uniqueLorebookEntries>;
  private readonly exact = new Map<number, BodyStep[]>();
  private readonly uncertain = new Set<number>();
  private readonly added = new Map<number, BodyRow>();

  constructor(base: BodyRevision, before: CharacterBook | undefined) {
    this.base = base;
    this.before = before;
    this.originalRows = uniqueLorebookEntries(before);
  }

  private verifiedSteps({ base, row, wasSaved }: BodyDraft, live: BodyRow) {
    if (this.uncertain.has(live.id)) return;
    const original = this.originalRows.get(live.id);
    const added = this.added.get(live.id);
    const sameAddition = !wasSaved && added && sameLorebookEntry(added, live) && sameBodyRow(row, added)
      && (sameBodyRevision(base, this.base) || (!!added.entryIdentity && sameBodyOwner(base, this.base) && base.revision <= this.base.revision));
    const committed = sameAddition ? [] : original
      && exactBodySteps((wasSaved ? verifiedBodyPrefix : verifiedAddedBodyPrefix)(base, row, this.base), this.base, original);
    if (committed) return [...committed, ...(this.exact.get(live.id) ?? [])];
  }

  hasDraftDependencies(draft: BodyDraft, live: BodyRow): boolean {
    const steps = this.verifiedSteps(draft, live);
    const queued = draft.queued;
    if (!queued || !steps) return false;
    // A rebased write keeps its token after the writer verifies its new ranges.
    let matched = 0;
    for (const step of steps) {
      if (matched < queued.length && queued[matched].token === step.token) matched++;
    }
    return matched === queued.length;
  }

  private afterDraft(draft: BodyDraft, live: BodyRow) {
    const { row, queued } = draft;
    const steps = this.verifiedSteps(draft, live);
    if (!queued || !steps) return;
    if (matchingBodyDraftPrefix(queued, steps) !== queued.length) return;
    const body = applySteps(row.content, queued);
    if (body === undefined) return;
    return { body, remaining: steps.slice(queued.length) };
  }

  private rebasedEntry(entry: EntryEdit, live: LorebookEntry, changes: ChangeSet): EntryEdit {
    const content = changes.apply(editorText(normalizeEditorText(live.content))).toString();
    return {
      ...entry,
      before: [live],
      after: [{ ...entry.after[0], content }],
      fields: entry.fields.map(field => field.field === 'content' ? { ...field, before: live.content, after: content } : field),
      bodyChange: { ...entry.bodyChange, changes },
    };
  }

  private prepareManual(book: CharacterBook | undefined, entry: EntryEdit, draft: ManualBodyDraft): EntryEdit {
    const { base, row, reviewRequired } = draft;
    const target = uniqueLorebookEntries(book).get(row.id);
    const live = target && sameBodyOwner(base, this.base) && entry.before[0] && sameLorebookEntry(entry.before[0], target)
      ? target : undefined;
    if ((!draft.wasSaved || live) && !reviewRequired && sameBodyOwner(base, this.base)
      && base.lorebookBodyRevisions?.[row.id] === this.base.lorebookBodyRevisions?.[row.id]) return entry;
    const conflict = () => new ManualBodyConflict(this.base, row, live, entry);
    const verified = live && this.afterDraft(draft, live);
    let local = entry.bodyChange?.changes;
    if (!live || !verified || !local || local.length !== verified.body.length) throw conflict();
    for (const { changes } of verified.remaining) {
      const rebased = rebaseBodyChanges(local, changes);
      if (!rebased) throw conflict();
      local = rebased.local;
    }
    if (local.length !== normalizeEditorText(live.content).length) throw conflict();
    return this.rebasedEntry(entry, live, local);
  }

  prepare = (book: CharacterBook | undefined, entry: EntryEdit): EntryEdit => {
    const accept = entry.bodyAcceptance;
    if (!accept) return entry.bodyDraft ? this.prepareManual(book, entry, entry.bodyDraft) : entry;
    try {
      return this.prepareAcceptance(book, entry, accept);
    } catch (error) {
      const manual = accept.manual;
      if (!(error instanceof BodyAcceptanceExpired) || !manual) throw error;
      const draft = { ...manual.draft, reviewRequired: true };
      return this.prepareManual(book, {
        ...entry,
        before: [{ ...entry.before[0], content: manual.before }],
        after: [{ ...entry.after[0], content: manual.content }],
        fields: entry.fields.map(field => field.field === 'content' ? { ...field, before: manual.before, after: manual.content } : field),
        bodyAcceptance: undefined,
        bodyDraft: draft,
        bodyChange: manual.changes && { ...entry.bodyChange, changes: manual.changes },
      }, draft);
    }
  };

  private prepareAcceptance(book: CharacterBook | undefined, entry: EntryEdit, accept: BodyAcceptance): EntryEdit {
    const live = uniqueLorebookEntries(book).get(entry.id);
    const verified = live && this.afterDraft(accept, live);
    if (!live || !verified || !entry.before[0] || !entry.after[0] || !sameLorebookEntry(entry.before[0], live)) {
      throw new BodyAcceptanceExpired(accept.row);
    }
    let buffered = accept.buffered ?? ChangeSet.empty(verified.body.length);
    if (buffered.length !== verified.body.length) throw new BodyAcceptanceExpired(accept.row);
    let { from, to } = accept;
    for (const { changes } of verified.remaining) {
      const rebased = rebaseBodyChanges(buffered, changes);
      if (!rebased || changesOverlapRange(rebased.saved, from, to)) throw new BodyAcceptanceExpired(accept.row);
      const start = rebased.saved.mapPos(from, 1);
      to = Math.max(start, rebased.saved.mapPos(to, -1));
      from = start;
      buffered = rebased.local;
    }
    const current = editorText(normalizeEditorText(live.content));
    const displayed = buffered.apply(current);
    if (displayed.sliceString(from, to) !== accept.text) throw new BodyAcceptanceExpired(accept.row);
    const replacement = ChangeSet.of({ from, to, insert: accept.insert }, displayed.length);
    return this.rebasedEntry(entry, live, buffered.compose(replacement));
  }

  observe = (before: CharacterBook | undefined, after: CharacterBook | undefined, edits: readonly EntryEdit[]) => {
    if (before === after) return;
    const previous = uniqueLorebookEntries(before);
    const applied = uniqueLorebookEntries(after);
    const introduced = new Set<number>();
    for (const [id, row] of applied) {
      if (!row) continue;
      const prior = previous.get(id);
      if (previous.has(id) && (!prior || sameLorebookEntry(prior, row))) continue;
      const original = this.originalRows.get(id);
      if (this.originalRows.has(id) && (!original || sameLorebookEntry(original, row))) continue;
      introduced.add(id);
      this.added.set(id, bodyRow(row));
      this.exact.delete(id);
      this.uncertain.delete(id);
    }
    const ranged = new Map(edits.flatMap(entry => entry.bodyChange ? [[entry.id, entry]] : []));
    for (const [id, old] of previous) {
      if (introduced.has(id)) continue;
      if (!old) {
        this.uncertain.add(id);
        this.exact.delete(id);
        continue;
      }
      const next = applied.get(id);
      if (next && sameBodyRow(old, next)) continue;
      const entry = ranged.get(id);
      const change = entry?.bodyChange;
      const steps = this.exact.get(id) ?? [];
      if (next && entry && change && sameLorebookEntry(old, next) && sameBodyRow(old, entry.before[0])
        && sameBodyRow(next, entry.after[0]) && matchesBodyChange(old.content, next.content, change.changes)
        && (!change.base || (sameBodyOwner(change.base, this.base) && change.base.revision <= this.base.revision))
        && !this.uncertain.has(id) && steps.length < MAX_ROW_STEPS) {
        steps.push(change);
        this.exact.set(id, steps);
      } else {
        this.uncertain.add(id);
        this.exact.delete(id);
      }
    }
  };

  record(revision: BodyRevision, after: CharacterBook | undefined, remaps?: readonly LorebookEntryIdentityRemap[]) {
    const transition = bodyTransition(this.base, revision, this.before, after, this.exact, remaps, this.uncertain, this.added);
    if (transition) recordBodyTransition(transition);
  }
}
