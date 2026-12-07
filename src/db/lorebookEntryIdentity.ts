import { v4 as uuidv4 } from 'uuid';
import type { CharacterBook, LorebookBodyRevisions, LorebookEntry, LorebookEntryIdentityRemap } from './characterTypes';

export function identifyLorebookEntry(entry: LorebookEntry): LorebookEntry {
  return { ...entry, entryIdentity: uuidv4() };
}

export function sameLorebookEntry(left: Pick<LorebookEntry, 'id' | 'entryIdentity'>, right: Pick<LorebookEntry, 'id' | 'entryIdentity'>): boolean {
  return left.id === right.id && left.entryIdentity === right.entryIdentity;
}

export function remapLorebookEntryIdentity<T extends Pick<LorebookEntry, 'id' | 'entryIdentity'>>(
  row: T, remaps: readonly LorebookEntryIdentityRemap[],
): T {
  return resolveLorebookEntryIdentity(row, remaps) ?? row;
}

export function resolveLorebookEntryIdentity<T extends Pick<LorebookEntry, 'id' | 'entryIdentity'>>(
  row: T, remaps: readonly LorebookEntryIdentityRemap[],
): T | undefined {
  const remap = remaps.find(({ id, from }) => id === row.id && from === row.entryIdentity);
  if (remap?.to === null) return undefined;
  return remap?.to ? { ...row, entryIdentity: remap.to } : row;
}

export function updateLorebookEntryIdentityRemaps(
  previous: LorebookEntryIdentityRemap[] | undefined,
  book: CharacterBook | undefined,
  changes: readonly LorebookEntryIdentityRemap[],
): LorebookEntryIdentityRemap[] | undefined {
  if (!previous?.length && !changes.length) return;
  const live = new Map<number, string | undefined>();
  for (const row of book?.entries ?? []) {
    live.set(row.id, live.has(row.id) ? undefined : row.entryIdentity);
  }
  const remaps = (previous ?? []).map(remap => {
    if (!remap.to) return remap;
    const to = remapLorebookEntryIdentity({ id: remap.id, entryIdentity: remap.to }, changes).entryIdentity;
    return { ...remap, to: live.get(remap.id) === to ? to : null };
  });
  for (const change of changes) {
    if (!change.to || change.from === change.to || live.get(change.id) !== change.to) continue;
    if (!remaps.some(({ id, from }) => id === change.id && from === change.from)) remaps.push(change);
  }
  return remaps.length ? remaps : undefined;
}

export function withoutLorebookEntryIdentity(entry: LorebookEntry): LorebookEntry {
  const external = { ...entry };
  delete external.entryIdentity;
  return external;
}

export function identifyNewLorebookEntries(book: CharacterBook, previous?: CharacterBook): CharacterBook {
  // Untagged rows are the original generation of a legacy ID. Once removed, that generation cannot be assigned again.
  const legacyIds = new Set(previous?.entries.filter(entry => !entry.entryIdentity).map(entry => entry.id));
  const entries = book.entries.map(entry => entry.entryIdentity || legacyIds.has(entry.id) ? entry : identifyLorebookEntry(entry));
  return entries.every((entry, index) => entry === book.entries[index]) ? book : { ...book, entries };
}

export function uniqueLorebookEntries(book: CharacterBook | undefined): Map<number, LorebookEntry | null> {
  const rows = new Map<number, LorebookEntry | null>();
  for (const row of book?.entries ?? []) rows.set(row.id, rows.has(row.id) ? null : row);
  return rows;
}

export function updateLorebookBodyRevisions(
  before: CharacterBook | undefined, after: CharacterBook | undefined, previous: LorebookBodyRevisions | undefined,
  revision: string, remaps: readonly LorebookEntryIdentityRemap[],
): LorebookBodyRevisions | undefined {
  if (before === after) return previous;
  const original = uniqueLorebookEntries(before);
  const revisions: Record<number, string> = {};
  for (const [id, row] of uniqueLorebookEntries(after)) {
    if (!row) continue;
    const old = original.get(id);
    const resolved = old && resolveLorebookEntryIdentity(old, remaps);
    const token = resolved && sameLorebookEntry(resolved, row) && resolved.content === row.content ? previous?.[id] : revision;
    if (token !== undefined) revisions[id] = token;
  }
  if (Object.keys(revisions).length) return revisions;
}

export function identifyRestoredLorebookEntries(
  snapshot: CharacterBook, current: CharacterBook | undefined, remaps: readonly LorebookEntryIdentityRemap[] = [],
): CharacterBook {
  const liveRows = uniqueLorebookEntries(current);
  const snapshotRows = uniqueLorebookEntries(snapshot);
  const entries = snapshot.entries.map(row => {
    const live = liveRows.get(row.id);
    const resolved = resolveLorebookEntryIdentity(row, remaps);
    return live && snapshotRows.get(row.id) && resolved && sameLorebookEntry(resolved, live)
      ? resolved : identifyLorebookEntry(row);
  });
  return entries.every((row, index) => row === snapshot.entries[index]) ? snapshot : { ...snapshot, entries };
}
