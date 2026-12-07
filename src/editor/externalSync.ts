import { ChangeSet, Text, Transaction, type ChangeDesc, type ChangeSpec, type EditorState, type TransactionSpec } from '@codemirror/state';

const MAX_ALIGNMENT_CELLS = 2_000_000;
const MAX_INTERIOR_ATTEMPTS = 4;

export function normalizeEditorText(value: string): string {
  return value.replace(/\r\n?/g, '\n');
}

export interface EditorExternalChange {
  before: string;
  changes: ChangeSet | null;
  preservesSelection?: (from: number, to: number) => boolean;
}

export interface EditorSelectionRange {
  from: number;
  to: number;
}

export function editorText(value: string): Text {
  return Text.of(value.split('\n'));
}

/** Replaces every span that doesn't have the same mapping in all shortest alignments. */
export function verifiedSnapshotChanges(before: string, after: string, selection?: EditorSelectionRange): ChangeSet | null {
  if (before === after) return ChangeSet.empty(before.length);
  // Characters absent from the opposite snapshot cannot participate in any alignment.
  // Strip those forced edits before spending the budget on the remaining text.
  const retainShared = (value: string, other: string) => {
    const shared = new Set(other.split(''));
    const removed: ChangeSpec[] = [];
    for (let from = 0; from < value.length;) {
      if (shared.has(value[from])) {
        from++;
        continue;
      }
      let to = from + 1;
      while (to < value.length && !shared.has(value[to])) to++;
      removed.push({ from, to });
      from = to;
    }
    return ChangeSet.of(removed, value.length);
  };
  const beforeDeletions = retainShared(before, after);
  const afterDeletions = retainShared(after, before);
  if (beforeDeletions.empty && afterDeletions.empty) return alignSharedSnapshots(before, after, selection);
  const sharedBefore = beforeDeletions.apply(editorText(before)).toString();
  const sharedAfter = afterDeletions.apply(editorText(after)).toString();
  const sharedSelection = selection && !changesOverlapRange(beforeDeletions, selection.from, selection.to) ? {
    from: beforeDeletions.mapPos(selection.from, 1),
    to: beforeDeletions.mapPos(selection.to, -1),
  } : undefined;
  const alignment = sharedBefore === sharedAfter ? ChangeSet.empty(sharedBefore.length)
    : alignSharedSnapshots(sharedBefore, sharedAfter, sharedSelection);
  return alignment && beforeDeletions.compose(alignment).compose(afterDeletions.invert(editorText(after)));
}

function alignSharedSnapshots(before: string, after: string, selection?: EditorSelectionRange): ChangeSet | null {
  const delta = after.length - before.length;
  const rows = before.length + 1;
  for (let slack = 0; ; slack = slack ? slack * 2 : 1) {
    const first = Math.min(0, delta) - slack;
    const last = Math.max(0, delta) + slack;
    const width = last - first + 1;
    if (rows * width > MAX_ALIGNMENT_CELLS) return alignIsolatedInterior(before, after, selection);

    const costs = new Int32Array(rows * width).fill(before.length + after.length + 1);
    const index = (i: number, j: number) => i * width + j - i - first;
    costs[index(0, 0)] = 0;
    for (let i = 0; i < rows; i++) {
      for (let j = Math.max(0, i + first); j <= Math.min(after.length, i + last); j++) {
        const at = index(i, j);
        if (i > 0 && j - i < last) costs[at] = Math.min(costs[at], costs[at + 1 - width] + 1);
        if (j > 0 && j - i > first) costs[at] = Math.min(costs[at], costs[at - 1] + 1);
        if (i > 0 && j > 0 && before[i - 1] === after[j - 1]) {
          costs[at] = Math.min(costs[at], costs[at - width]);
        }
      }
    }
    const end = index(before.length, after.length);
    // No path with this edit budget can leave the band and still reach the end.
    if (costs[end] > Math.abs(delta) + 2 * slack) continue;

    const reachable = new Uint8Array(costs.length);
    reachable[end] = 1;
    const matchedAt = new Int32Array(before.length).fill(-1);
    for (let i = before.length; i >= 0; i--) {
      for (let j = Math.min(after.length, i + last); j >= Math.max(0, i + first); j--) {
        const at = index(i, j);
        if (!reachable[at]) continue;
        const cost = costs[at];
        if (i > 0 && j - i < last && costs[at + 1 - width] + 1 === cost) {
          reachable[at + 1 - width] = 1;
          matchedAt[i - 1] = -2;
        }
        if (j > 0 && j - i > first && costs[at - 1] + 1 === cost) reachable[at - 1] = 1;
        if (i > 0 && j > 0 && before[i - 1] === after[j - 1] && costs[at - width] === cost) {
          reachable[at - width] = 1;
          const previous = matchedAt[i - 1];
          matchedAt[i - 1] = previous === -1 || previous === j - 1 ? j - 1 : -2;
        }
      }
    }

    const changes: ChangeSpec[] = [];
    let from = 0;
    let insertFrom = 0;
    for (let i = 0; i <= before.length; i++) {
      const mapped = i === before.length ? after.length : matchedAt[i];
      if (mapped < 0) continue;
      if (from !== i || insertFrom !== mapped) changes.push({ from, to: i, insert: after.slice(insertFrom, mapped) });
      from = i + 1;
      insertFrom = mapped + 1;
    }
    return ChangeSet.of(changes, before.length);
  }
}

function boundedAlignmentCost(before: string, after: string, limit: number, budget: { remaining: number }): number | null {
  if (limit < Math.abs(before.length - after.length)) return Infinity;
  const depth = Math.min(limit, Math.floor(Math.sqrt(2 * budget.remaining)));
  const offset = depth + 1;
  const reached = new Int32Array(2 * depth + 3);
  for (let cost = 0; cost <= depth; cost++) {
    for (let diagonal = -cost; diagonal <= cost; diagonal += 2) {
      if (--budget.remaining < 0) return null;
      const at = offset + diagonal;
      let i = diagonal === -cost || (diagonal !== cost && reached[at - 1] < reached[at + 1])
        ? reached[at + 1] : reached[at - 1] + 1;
      let j = i - diagonal;
      while (i < before.length && j < after.length && before[i] === after[j]) {
        if (--budget.remaining < 0) return null;
        i++;
        j++;
      }
      if (i >= before.length && j >= after.length) return cost;
      reached[at] = i;
    }
  }
  return depth === limit ? Infinity : null;
}

interface AlignmentFrontier {
  first: number;
  reached: Int32Array;
}

function frontierReach(frontier: AlignmentFrontier | undefined, diagonal: number): number {
  return frontier?.reached[(diagonal - frontier.first) / 2] ?? -1;
}

function alignmentFrontiers(before: string, after: string, limit: number, reverse: boolean, budget: { remaining: number }) {
  const n = before.length;
  const m = after.length;
  const delta = n - m;
  const frontiers: AlignmentFrontier[] = [];
  for (let cost = 0; cost <= limit; cost++) {
    // Keep only diagonals that can reach the terminal diagonal within the edit limit.
    const remaining = limit - cost;
    const first = Math.max(-cost, delta - remaining);
    const last = Math.min(cost, delta + remaining);
    const width = (last - first) / 2 + 1;
    budget.remaining -= width;
    if (budget.remaining < 0) return;
    const reached = new Int32Array(width);
    const previous = frontiers[cost - 1];
    for (let offset = 0; offset < width; offset++) {
      const diagonal = first + 2 * offset;
      let i = cost ? Math.max(frontierReach(previous, diagonal - 1) + 1, frontierReach(previous, diagonal + 1)) : 0;
      let j = i - diagonal;
      while (i < n && j < m && before[reverse ? n - 1 - i : i] === after[reverse ? m - 1 - j : j]) {
        if (--budget.remaining < 0) return;
        i++;
        j++;
      }
      reached[offset] = i;
    }
    const frontier = { first, reached };
    frontiers.push(frontier);
    if (frontierReach(frontier, delta) >= n) return frontiers;
  }
}

function prefixCost(frontiers: AlignmentFrontier[], i: number, j: number, delta: number, limit: number): number {
  const diagonal = i - j;
  const first = Math.abs(diagonal);
  let low = 0;
  let high = (limit - Math.abs(delta - diagonal) - first) / 2;
  if (high < 0 || frontierReach(frontiers[first + 2 * high], diagonal) < i) return Infinity;
  // Prefix cost cannot decrease along a diagonal. Extending both prefixes by
  // one character adds at most one match to their longest common subsequence.
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (frontierReach(frontiers[first + 2 * mid], diagonal) >= i) high = mid;
    else low = mid + 1;
  }
  return first + 2 * low;
}

function optimalAlignmentMatches(before: string, after: string, limit: number, budget: { remaining: number }) {
  const delta = before.length - after.length;
  let forward: AlignmentFrontier[] | undefined;
  let backward: AlignmentFrontier[] | undefined;
  return (i: number, j: number) => {
    forward ??= alignmentFrontiers(before, after, limit, false, budget);
    if (!forward) return null;
    const cost = forward.length - 1;
    const prefix = prefixCost(forward, i, j, delta, cost);
    if (prefix === Infinity) return false;
    backward ??= alignmentFrontiers(before, after, cost, true, budget);
    if (!backward) return null;
    const suffix = prefixCost(backward, before.length - i - 1, after.length - j - 1, delta, cost);
    return prefix + suffix === cost;
  };
}

interface InteriorBounds {
  from: number;
  to: number;
  start: number;
  end: number;
}

function indexCharacterPositions(text: string): Map<string, number[]> {
  const positions = new Map<string, number[]>();
  for (let i = 0; i < text.length; i++) {
    const matches = positions.get(text[i]);
    if (matches) matches.push(i);
    else positions.set(text[i], [i]);
  }
  return positions;
}

function firstPositionAtOrAfter(positions: number[], start: number): number {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (positions[mid] < start) low = mid + 1;
    else high = mid;
  }
  return low;
}

function interiorCrossings(
  before: string, afterLength: number, positions: Map<string, number[]>,
  { from, to, start, end }: InteriorBounds, previous: InteriorBounds,
  limit: number, matches: ReturnType<typeof optimalAlignmentMatches>, budget: { remaining: number },
) {
  const delta = afterLength - before.length;
  const slack = (limit - Math.abs(delta)) / 2;
  const first = Math.min(0, delta) - slack;
  const last = Math.max(0, delta) + slack;
  const beforeBounds = [previous.from, from, to, previous.to];
  const afterBounds = [previous.start, start, end, previous.end];
  let left = 0;
  let right = 0;

  // Without a match across these boundaries, the two edges align independently
  // and every optimal path must match the entire identical interior.
  // After trimming, only pairs inside both former interiors can cross for the first time.
  for (let segment = 0; segment < 3; segment++) {
    for (let other = 0; other < 3; other++) {
      if (segment === other || afterBounds[other] === afterBounds[other + 1]) continue;
      const lower = Math.max(beforeBounds[segment], afterBounds[other] - last);
      const upper = Math.min(beforeBounds[segment + 1], afterBounds[other + 1] - first);
      for (let i = lower; i < upper; i++) {
        if (--budget.remaining < 0) return null;
        const candidates = positions.get(before[i]);
        if (!candidates) continue;
        const bandStart = Math.max(afterBounds[other], i + first);
        const bandEnd = Math.min(afterBounds[other + 1], i + last + 1);
        for (let at = firstPositionAtOrAfter(candidates, bandStart); at < candidates.length && candidates[at] < bandEnd; at++) {
          if (--budget.remaining < 0) return null;
          const j = candidates[at];
          const optimal = matches(i, j);
          if (optimal === false) continue;
          if (optimal === null || (segment !== 1 && other !== 1)) return null;
          const position = segment === 1 ? i - from : j - start;
          if (segment === 0 || other === 0) left = Math.max(left, position + 1);
          else right = Math.max(right, to - from - position);
        }
      }
    }
  }
  return { left, right };
}

function findInteriorAnchors(before: string, after: string, selection?: EditorSelectionRange): InteriorBounds[] {
  const anchors = new Map<string, { bounds: InteriorBounds; priority: number; displacement: number }>();
  const delta = after.length - before.length;
  const add = (from: number, to: number, priority: number) => {
    if (from < 0 || to > before.length || from >= to) return;
    const span = before.slice(from, to);
    const expected = from + Math.round(delta * from / before.length);
    const near = Math.max(0, expected);
    for (const start of new Set([after.lastIndexOf(span, near), after.indexOf(span, near)])) {
      if (start < 0) continue;
      const key = `${from}:${to}:${start}`;
      const displacement = Math.abs(start - from) + Math.abs(delta - (start - from));
      const prior = anchors.get(key);
      if (!prior || priority < prior.priority) {
        anchors.set(key, { bounds: { from, to, start, end: start + to - from }, priority, displacement });
      }
    }
  };

  if (selection) add(selection.from, selection.to, 0);
  const inset = Math.floor(before.length / 4);
  const middleLength = before.length - 2 * inset;
  for (let parts = 1; parts <= 16 && parts <= middleLength; parts *= 2) {
    const length = Math.floor(middleLength / parts);
    const center = Math.floor((before.length - length) / 2);
    add(center, center + length, 1);
    if (parts > 8) break;
    for (let part = 0; part < parts; part++) {
      const from = inset + Math.floor(part * middleLength / parts);
      const to = inset + Math.floor((part + 1) * middleLength / parts);
      add(from, to, 2);
    }
  }
  return [...anchors.values()].sort((left, right) =>
    left.priority - right.priority || left.displacement - right.displacement
    || (right.bounds.to - right.bounds.from) - (left.bounds.to - left.bounds.from)
  ).map(({ bounds }) => bounds);
}

function alignIsolatedInterior(before: string, after: string, selection?: EditorSelectionRange): ChangeSet | null {
  const tried = new Set<string>();
  const positions = indexCharacterPositions(after);
  for (let { from, to, start, end } of findInteriorAnchors(before, after, selection)) {
    while (from > 0 && start > 0 && before[from - 1] === after[start - 1]) {
      from--;
      start--;
    }
    while (to < before.length && end < after.length && before[to] === after[end]) {
      to++;
      end++;
    }
    const key = `${from}:${to}:${start}`;
    if (tried.has(key)) continue;
    tried.add(key);

    const alignment = certifyInteriorAnchor(before, after, { from, to, start, end }, positions);
    if (alignment) return alignment;
    if (tried.size === MAX_INTERIOR_ATTEMPTS) break;
  }
  return null;
}

function certifyInteriorAnchor(
  before: string, after: string, anchor: InteriorBounds, positions: Map<string, number[]>,
): ChangeSet | null {
  let { from, to, start, end } = anchor;
  const budget = { remaining: MAX_ALIGNMENT_CELLS };
  const prefix = boundedAlignmentCost(before.slice(0, from), after.slice(0, start), from + start, budget);
  if (prefix === null) return null;
  const suffix = boundedAlignmentCost(before.slice(to), after.slice(end), before.length - to + after.length - end, budget);
  if (suffix === null) return null;
  const limit = prefix + suffix;
  const matches = optimalAlignmentMatches(before, after, limit, budget);
  let previous = { from: 0, to: before.length, start: 0, end: after.length };
  for (;;) {
    const crossing = interiorCrossings(before, after.length, positions, { from, to, start, end }, previous, limit, matches, budget);
    if (!crossing) return null;
    const { left, right } = crossing;
    if (!left && !right) break;
    // Let the edge alignment account for the ambiguous part of the shared span.
    previous = { from, to, start, end };
    from += left;
    start += left;
    to -= right;
    end -= right;
    if (from >= to) return null;
  }
  const left = verifiedSnapshotChanges(before.slice(0, from), after.slice(0, start));
  const right = verifiedSnapshotChanges(before.slice(to), after.slice(end));
  if (!left || !right) return null;
  const changes: ChangeSpec[] = [];
  left.iterChanges((from, to, _start, _end, insert) => changes.push({ from, to, insert }));
  right.iterChanges((from, end, _start, _end, insert) => changes.push({ from: to + from, to: to + end, insert }));
  return ChangeSet.of(changes, before.length);
}

export function snapshotPreservesSelection(before: string, changes: ChangeDesc, from: number, to: number): boolean {
  const selected = before.slice(from, to);
  if (!selected) return true;
  // Moving a surviving copy across unchanged text can produce the same snapshot.
  for (let copy = before.indexOf(selected); copy >= 0; copy = before.indexOf(selected, copy + 1)) {
    if (copy !== from && changesOverlapRange(changes, copy, copy + selected.length)) return false;
  }
  return true;
}

export function changesOverlapRange(changes: ChangeDesc, from: number, to: number): boolean {
  let overlaps = false;
  changes.iterChangedRanges((start, end) => {
    overlaps ||= (start < to && from < end) || (from === to && start === end && start === from);
  });
  return overlaps;
}

/**
 * Applies outside changes without adding an undo step. When ranges are unavailable,
 * replace only the differing span so the caret and undo steps map around it.
 */
export function externalSyncSpec(state: EditorState, value: string, changes?: ChangeSet): TransactionSpec | null {
  if (changes && !changes.empty) return { changes, annotations: Transaction.addToHistory.of(false) };
  const current = state.doc.toString();
  if (current === value) return null;

  const maxPrefix = Math.min(current.length, value.length);
  let start = 0;
  while (start < maxPrefix && current.charCodeAt(start) === value.charCodeAt(start)) start++;

  let currentEnd = current.length;
  let valueEnd = value.length;
  while (
    currentEnd > start &&
    valueEnd > start &&
    current.charCodeAt(currentEnd - 1) === value.charCodeAt(valueEnd - 1)
  ) {
    currentEnd--;
    valueEnd--;
  }

  return {
    changes: { from: start, to: currentEnd, insert: value.slice(start, valueEnd) },
    annotations: Transaction.addToHistory.of(false),
  };
}
