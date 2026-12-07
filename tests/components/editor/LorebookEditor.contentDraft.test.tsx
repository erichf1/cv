// @vitest-environment jsdom
import { ChangeSet, type ChangeSpec } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { redo, redoDepth, undo, undoDepth } from '@codemirror/commands';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import Dexie from 'dexie';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LorebookEditor } from '../../../src/components/editor/lorebook/LorebookEditor';
import { flushLorebookDraft } from '../../../src/components/editor/lorebook/draftFlush';
import { createBlankLorebookEntry } from '../../../src/components/editor/lorebook/utils';
import { characterDb, CharacterDatabase } from '../../../src/db/CharacterDatabase';
import { createEmptyCharacterBook, DEFAULT_SETTINGS, DEFAULT_SPELLCHECK_SETTINGS, type VaultLorebook } from '../../../src/db/characterTypes';
import { aiGhostPreviewField } from '../../../src/editor/extensions/aiGhostPreview';
import { AIService } from '../../../src/services/AIService';
import { lorebookAttachmentService, type VaultBookEdit } from '../../../src/services/LorebookAttachmentService';
import { diffEmbeddedBook } from '../../../src/services/embeddedBookEdits';
import { applyFindReplace, findInCard } from '../../../src/services/findReplace';
import { BodyChangeTracker, vaultBodyRevision } from '../../../src/services/lorebookBodyChanges';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const emptyRect = document.createElement('div').getBoundingClientRect();
  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => emptyRect },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('keeps focus when replacing the editor and flushes the buffered save for the old row', async () => {
  const original = { ...createBlankLorebookEntry(0), entryIdentity: 'original', content: 'Original body' };
  const replacement = { ...original, entryIdentity: 'replacement', content: 'Replacement body' };
  const book = createEmptyCharacterBook('Book');
  const revision = { id: 'book', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  const updated = { ...revision, updatedAt: '2026-01-01T00:00:01.000Z' };
  const onSave = vi.fn().mockResolvedValue(undefined);
  const setSelectedText = vi.fn();
  const editor = (row: typeof original, bookRevision: typeof revision) => (
    <LorebookEditor
      lorebook={{ ...book, entries: [row] }}
      vaultDraft={{ revision: bookRevision, onSave }}
      setSelectedText={setSelectedText}
      aiConfig={DEFAULT_SETTINGS.ai}
      samplerSettings={DEFAULT_SETTINGS.sampler}
      promptSettings={DEFAULT_SETTINGS.prompts}
      getContextContent={() => []}
      contextSectionIds={[]}
      spellcheck={{ ...DEFAULT_SPELLCHECK_SETTINGS, enabled: false }}
      activeSection="lorebook"
    />
  );
  const { container, rerender } = render(editor(original, revision));
  const view = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  const draft = 'Buffered body';
  act(() => {
    view.focus();
    view.dispatch({ changes: { from: 0, to: original.content.length, insert: draft } });
  });
  expect(view.hasFocus).toBe(true);
  expect(view.state.doc.toString()).toBe(draft);

  rerender(editor(replacement, updated));

  const replacementView = EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!;
  expect(replacementView).not.toBe(view);
  expect(replacementView.hasFocus).toBe(true);
  expect(replacementView.state.doc.toString()).toBe(replacement.content);
  expect(onSave).toHaveBeenCalledOnce();
  await act(async () => flushLorebookDraft());
  expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    revision,
    change: expect.objectContaining({
      before: expect.objectContaining({ entries: [original] }),
      after: expect.objectContaining({ entries: [{ ...original, content: draft }] }),
    }),
  }), undefined);
  expect(replacementView.state.doc.toString()).toBe(replacement.content);
});

const original = { ...createBlankLorebookEntry(0), entryIdentity: 'original', content: 'Common original-only text remaining' };
const replacement = { ...original, entryIdentity: 'replacement', content: 'Common remaining and new body' };
const remapped = { ...original, entryIdentity: 'remapped' };
const remaps = [{ id: original.id, from: original.entryIdentity, to: remapped.entryIdentity }];
const draft = 'Common remaining';
const suggestion = 'Expanded body';
let nextBook = 0;

function renderVaultEditor(initialRow = original, useDurableWriter = false) {
  let clock = Date.parse('2026-01-01T00:00:00.000Z');
  const advance = () => new Date(++clock).toISOString();
  const initial: VaultLorebook = {
    id: `book-${++nextBook}`, name: 'Book', book: { ...createEmptyCharacterBook('Book'), entries: [initialRow] },
    createdAt: advance(), updatedAt: advance(), version: 1, tags: [],
  };
  let durable = initial;
  vi.spyOn(characterDb, 'transaction').mockImplementation((...args: unknown[]) =>
    Dexie.Promise.resolve((args.at(-1) as () => Promise<unknown>)()));
  vi.spyOn(characterDb, 'getLorebook').mockImplementation(async () => durable);
  vi.spyOn(characterDb, 'getCharacterIdsLinkedToLorebook').mockResolvedValue([]);
  const write = vi.spyOn(characterDb, 'updateLorebook').mockImplementation(async (_id, input) => {
    durable = { ...durable, ...input, name: input.name ?? durable.name, updatedAt: advance() };
    return durable;
  });
  if (useDurableWriter) {
    const database = Object.assign(Object.create(CharacterDatabase.prototype) as CharacterDatabase, {
      transaction: characterDb.transaction.bind(characterDb),
      lorebooks: {
        get: async () => structuredClone(durable),
        put: async (saved: VaultLorebook) => { durable = structuredClone(saved); },
      },
      lorebookListIndex: { put: vi.fn() },
    });
    write.mockImplementation(database.updateLorebook.bind(database));
  }
  const onSave = vi.fn(async (edit: VaultBookEdit) => (await lorebookAttachmentService.stageVaultCopy(initial.id, {}, edit)).lorebook);
  const setSelectedText = vi.fn();
  const getContextContent = () => [];
  const editor = (book: VaultLorebook) => (
    <LorebookEditor
      lorebook={book.book}
      vaultDraft={{ revision: book, onSave }}
      setSelectedText={setSelectedText}
      aiConfig={{ ...DEFAULT_SETTINGS.ai, enableStreaming: false }}
      samplerSettings={DEFAULT_SETTINGS.sampler}
      promptSettings={DEFAULT_SETTINGS.prompts}
      getContextContent={getContextContent}
      contextSectionIds={[]}
      spellcheck={{ ...DEFAULT_SPELLCHECK_SETTINGS, enabled: false }}
      activeSection="lorebook"
    />
  );
  const { container, rerender } = render(editor(initial));
  return {
    container, initial, onSave, write,
    view: () => EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!)!,
    savedRow: () => durable.book.entries[0],
    savedRows: () => durable.book.entries,
    displaySaved: () => rerender(editor(durable)),
    displayReadBack: async () => rerender(editor(structuredClone(await characterDb.getLorebook(initial.id))!)),
    updateAddedRowIdentity: (verified: boolean) => {
      const [first, added] = durable.book.entries;
      const row = { ...added, entryIdentity: verified ? remapped.entryIdentity : replacement.entryIdentity };
      const aliases = verified ? [{ id: added.id, from: added.entryIdentity, to: row.entryIdentity }] : undefined;
      const tracker = new BodyChangeTracker(vaultBodyRevision(durable), durable.book);
      durable = { ...durable, book: { ...durable.book, entries: [first, row] }, entryIdentityRemaps: aliases, updatedAt: advance() };
      tracker.record(vaultBodyRevision(durable), durable.book, aliases);
    },
    saveRanges: async (content: string, ranges: ChangeSpec, rowId = durable.book.entries[0].id) => {
      const { book } = durable;
      const row = book.entries.find(entry => entry.id === rowId)!;
      const changes = ChangeSet.of(ranges, row.content.length);
      const next = { ...book, entries: book.entries.map(entry => entry === row ? { ...row, content } : entry) };
      const change = diffEmbeddedBook(book, next, new Map([[row.id, changes]]))!;
      await lorebookAttachmentService.stageVaultCopy(initial.id, {}, { revision: durable, change });
    },
    saveSnapshot: async (content: string) => {
      const { book } = durable;
      const next = { ...book, entries: [{ ...book.entries[0], content }] };
      const change = diffEmbeddedBook(book, next)!;
      await lorebookAttachmentService.stageVaultCopy(initial.id, {}, { revision: durable, change });
    },
    saveTags: async () => {
      await lorebookAttachmentService.stageVaultCopy(initial.id, { tags: ['metadata'] });
    },
    saveScanDepth: async (scan_depth: number) => {
      const change = diffEmbeddedBook(durable.book, { ...durable.book, scan_depth })!;
      await lorebookAttachmentService.stageVaultCopy(initial.id, {}, { revision: durable, change });
    },
    writeWithoutLocalHistory: async (content: string) => {
      const { book } = durable;
      await characterDb.updateLorebook(durable.id, { book: { ...book, entries: [{ ...book.entries[0], content }] } });
    },
    bodyRevision: () => durable.updatedAt,
    removeSecondCopy: async () => {
      const { book } = durable;
      const found = findInCard({ book }, 'alpha\n', '', {
        caseSensitive: true, wholeWord: false, regex: false, preserveCase: false,
      });
      if (!found.ok) throw new Error(found.error);
      const applied = applyFindReplace({ book }, found.groups, new Set([found.groups[0].matches[0].id]));
      if (!applied.ok) throw new Error(applied.error);
      const change = diffEmbeddedBook(book, applied.book, applied.bodyChanges)!;
      await lorebookAttachmentService.stageVaultCopy(initial.id, {}, { revision: durable, change });
    },
    refresh(row: typeof original, { aliases, newOwner = false, displayed = true }: {
      aliases?: VaultLorebook['entryIdentityRemaps']; newOwner?: boolean; displayed?: boolean;
    } = {}) {
      durable = {
        ...durable, book: { ...durable.book, entries: [row] }, entryIdentityRemaps: aliases,
        createdAt: newOwner ? advance() : durable.createdAt, updatedAt: advance(),
      };
      if (displayed) rerender(editor(durable));
    },
  };
}

function editBody(view: EditorView) {
  act(() => {
    view.focus();
    view.dispatch({ changes: { from: 'Common '.length, to: original.content.indexOf('remaining') } });
  });
}

async function expandBody(editor: ReturnType<typeof renderVaultEditor>, from = 0, to = editor.view().state.doc.length) {
  let resolve!: (result: { content: string }) => void;
  const reply = new Promise<{ content: string }>(finish => { resolve = finish; });
  const request = vi.spyOn(AIService.prototype, 'runTextOperation').mockReturnValue(reply);
  const abort = vi.spyOn(AIService.prototype, 'abort');
  const view = editor.view();
  act(() => view.dispatch({ selection: { anchor: from, head: to } }));
  await act(async () => fireEvent.click(editor.container.querySelector('.ai-toolbar-btn-expand')!));
  expect(request).toHaveBeenCalledOnce();
  expect(view.state.readOnly).toBe(true);
  return { request, abort, finish: () => act(async () => resolve({ content: suggestion })) };
}

it.each([false, true])('discards a toolbar response after replacement (pending draft: %s)', async (pending) => {
  const editor = renderVaultEditor();
  if (pending) editBody(editor.view());
  const operation = await expandBody(editor);
  editor.refresh(replacement);
  await operation.finish();
  const accept = screen.queryByRole('button', { name: /Accept/ });
  if (accept) fireEvent.click(accept);
  await act(async () => flushLorebookDraft());

  expect(editor.savedRow()).toEqual(replacement);
  expect(accept).toBeNull();
  expect(editor.view().state.readOnly).toBe(false);
  expect(editor.view().state.doc.toString()).toBe(replacement.content);
  expect(operation.abort).toHaveBeenCalledOnce();
  if (pending) {
    expect(editor.onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      revision: editor.initial,
      change: expect.objectContaining({ before: expect.objectContaining({ entries: [original] }) }),
    }), undefined);
  } else {
    expect(editor.onSave).not.toHaveBeenCalled();
  }
  expect(editor.write).not.toHaveBeenCalled();
});

it('clears an open toolbar proposal and prevents Retry after replacement', async () => {
  const editor = renderVaultEditor();
  const operation = await expandBody(editor);
  await operation.finish();
  const retry = screen.getByRole('button', { name: /Retry/ });
  editor.refresh(replacement);

  expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  expect(editor.view().state.readOnly).toBe(false);
  fireEvent.click(retry);
  expect(operation.request).toHaveBeenCalledOnce();
  expect(editor.savedRow()).toEqual(replacement);
});

it('discards the toolbar response when the owner changes with the same row identity', async () => {
  const editor = renderVaultEditor();
  const operation = await expandBody(editor);
  editor.refresh(original, { newOwner: true });
  await operation.finish();

  expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
  expect(editor.view().state.readOnly).toBe(false);
  expect(operation.abort).toHaveBeenCalledOnce();
  expect(editor.onSave).not.toHaveBeenCalled();
});

it.each(['without a draft', 'with a held draft', 'after a draft flush'] as const)(
  'retries and accepts through a verified remap %s using the initiating vault capture', async (mode) => {
    const editor = renderVaultEditor();
    if (mode !== 'without a draft') editBody(editor.view());
    const operation = await expandBody(editor);
    editor.refresh(remapped, { aliases: remaps });
    if (mode === 'after a draft flush') await act(async () => flushLorebookDraft());
    await operation.finish();
    expect(editor.view().state.readOnly).toBe(true);
    expect(editor.view().state.doc.toString()).toBe(mode === 'without a draft' ? original.content : draft);

    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request).toHaveBeenCalledTimes(2);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));

    expect(editor.savedRow()).toEqual({ ...remapped, content: suggestion });
    expect(editor.onSave).toHaveBeenCalledTimes(mode === 'after a draft flush' ? 2 : 1);
    expect(editor.onSave).toHaveBeenLastCalledWith(expect.objectContaining({
      revision: editor.initial,
      change: expect.objectContaining({ before: expect.objectContaining({
        entries: [mode === 'after a draft flush' ? { ...original, content: draft } : original],
      }) }),
    }), undefined);
  },
);

it('releases the toolbar lock when the initiating remap is no longer available', async () => {
  const editor = renderVaultEditor();
  const operation = await expandBody(editor);
  editor.refresh(remapped, { aliases: remaps });
  await operation.finish();
  expect(screen.getByRole('button', { name: /Accept/ })).toBeTruthy();
  const view = editor.view();
  editor.refresh(remapped);

  expect(editor.view()).toBe(view);
  expect(view.state.readOnly).toBe(false);
  expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
  expect(editor.onSave).not.toHaveBeenCalled();
});

it('passes the starting capture to the writer after a remap, before an unseen replacement', async () => {
  const editor = renderVaultEditor();
  const operation = await expandBody(editor);
  editor.refresh(remapped, { aliases: remaps });
  await operation.finish();
  editor.refresh(replacement, { aliases: [{ ...remaps[0], to: null }], displayed: false });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));

  expect(editor.savedRow()).toEqual(replacement);
  expect(editor.write).not.toHaveBeenCalled();
  expect(editor.onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    revision: editor.initial,
    change: expect.objectContaining({ before: expect.objectContaining({ entries: [original] }) }),
  }), undefined);
});

it.each([
  ['before the response', false],
  ['after the response', false],
  ['before the response', true],
  ['after the response', true],
] as const)('preserves a saved change inside the AI selection %s (verified remap: %s)', async (timing, remap) => {
  const editor = renderVaultEditor();
  const view = editor.view();
  const operation = await expandBody(editor);
  const saved = { ...(remap ? remapped : original), content: 'Common saved-only text remaining' };
  const refreshFirst = timing === 'before the response';
  if (!refreshFirst) await operation.finish();
  const previousAccept = refreshFirst ? null : screen.getByRole('button', { name: /Accept/ });

  editor.refresh(saved, { aliases: remap ? remaps : undefined });
  expect(editor.view()).toBe(view);
  if (refreshFirst) await operation.finish();
  const accept = screen.queryByRole('button', { name: /Accept/ });
  const button = accept ?? previousAccept;
  if (button) await act(async () => fireEvent.click(button));

  expect(editor.savedRow()).toEqual(saved);
  expect(editor.onSave).not.toHaveBeenCalled();
  expect(accept).toBeNull();
  expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  expect(view.state.readOnly).toBe(false);
  expect(view.state.doc.toString()).toBe(saved.content);
  expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(saved.content);
  if (refreshFirst) expect(operation.abort).toHaveBeenCalledOnce();
});

it('clears stale Retry and lets a new request use the refreshed selection', async () => {
  const editor = renderVaultEditor();
  const operation = await expandBody(editor);
  await operation.finish();
  const retry = screen.getByRole('button', { name: /Retry/ });
  const saved = { ...remapped, content: 'Common saved-only text remaining' };
  editor.refresh(saved, { aliases: remaps });

  await act(async () => fireEvent.click(retry));
  expect(operation.request).toHaveBeenCalledOnce();
  expect(editor.savedRow()).toEqual(saved);

  await act(async () => fireEvent.click(editor.container.querySelector('.ai-toolbar-btn-expand')!));
  expect(operation.request.mock.calls.map(([, text]) => text)).toEqual([original.content, saved.content]);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  expect(editor.savedRow()).toEqual({ ...saved, content: suggestion });
});

it('retries and accepts a remapped selection after disjoint saved edits on either side', async () => {
  const editor = renderVaultEditor();
  const selected = 'original-only text';
  const from = original.content.indexOf(selected);
  const operation = await expandBody(editor, from, from + selected.length);
  editor.refresh({ ...remapped, content: `Longer prefix ${selected} remaining` }, { aliases: remaps });
  await operation.finish();
  const saved = { ...remapped, content: `Longer prefix ${selected} changed suffix` };
  editor.refresh(saved, { aliases: remaps });

  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  expect(operation.request.mock.calls.map(([, text]) => text)).toEqual([selected, selected]);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));

  expect(editor.savedRow()).toEqual({ ...saved, content: `Longer prefix ${suggestion} changed suffix` });
  expect(editor.onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: editor.initial }), undefined);
});

it('rejects Accept at the writer when a saved change inside the selection has not reached the editor', async () => {
  const editor = renderVaultEditor();
  const operation = await expandBody(editor);
  editor.refresh(remapped, { aliases: remaps });
  await operation.finish();
  const saved = { ...remapped, content: 'Common saved-only text remaining' };
  editor.refresh(saved, { aliases: remaps, displayed: false });

  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));

  expect(editor.savedRow()).toEqual(saved);
  expect(editor.write).not.toHaveBeenCalled();
  expect(editor.onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: editor.initial }), undefined);
});

const refreshOrderings = [
  ['before the response', false],
  ['after the response', false],
  ['before the response', true],
  ['after the response', true],
] as const;

it.each(refreshOrderings)('keeps the surviving duplicate untouched %s (verified remap: %s)', async (timing, remap) => {
  const editor = renderVaultEditor({ ...original, content: 'Top\nalpha\nmiddle\nalpha\nomega' });
  const operation = await expandBody(editor, 'Top\n'.length, 'Top\nalpha\n'.length);
  const afterResponse = timing === 'after the response';
  if (afterResponse) await operation.finish();
  const saved = { ...(remap ? remapped : original), content: 'Top\nalpha\nomega' };
  editor.refresh(saved, { aliases: remap ? remaps : undefined });
  if (!afterResponse) await operation.finish();

  const retry = screen.queryByRole('button', { name: /Retry/ });
  if (retry && remap) await act(async () => fireEvent.click(retry));
  const accept = screen.queryByRole('button', { name: /Accept/ });
  if (accept) await act(async () => fireEvent.click(accept));

  expect(editor.savedRow()).toEqual(saved);
  expect(editor.write).not.toHaveBeenCalled();
  expect(operation.request).toHaveBeenCalledOnce();
  expect(accept).toBeNull();
  expect(retry).toBeNull();
  expect(editor.view().state.readOnly).toBe(false);
  if (!afterResponse) expect(operation.abort).toHaveBeenCalledOnce();
});

const spacedCopies = 'Top\nalpha\nMiddle boundary\nalpha\nomega';
const singleCopy = 'Top\nalpha\nMiddle boundary\nomega';

it.each(refreshOrderings)('dismisses an indistinguishable duplicate deletion snapshot %s (verified remap: %s)', async (timing, remap) => {
  const editor = renderVaultEditor({ ...original, content: spacedCopies });
  const operation = await expandBody(editor, 'Top\n'.length, 'Top\nalpha\n'.length);
  if (timing === 'after the response') await operation.finish();
  const saved = { ...(remap ? remapped : original), content: singleCopy };
  editor.refresh(saved, { aliases: remap ? remaps : undefined });
  if (timing === 'before the response') await operation.finish();

  const accept = screen.queryByRole('button', { name: /Accept/ });
  if (accept) await act(async () => fireEvent.click(accept));
  expect(editor.savedRow()).toEqual(saved);
  expect(accept).toBeNull();
  expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
});

it.each([[false, true], [true, true], [false, false], [true, false]])(
  'uses exact ranges for equal snapshots (selected copy deleted: %s, revision displayed: %s)', async (deleted, displayed) => {
  const editor = renderVaultEditor({ ...original, content: spacedCopies });
  const first = spacedCopies.indexOf('alpha');
  const second = spacedCopies.lastIndexOf('alpha');
  const end = second + 'alpha\n'.length;
  const operation = await expandBody(editor, first, first + 'alpha\n'.length);
  await operation.finish();
  await editor.saveRanges(singleCopy, deleted
    ? [{ from: first, to: second }, { from: end, insert: 'Middle boundary\n' }]
    : { from: second, to: end });
  if (displayed) await act(async () => editor.displayReadBack());

  if (deleted && displayed) {
    expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
    expect(editor.savedRow().content).toBe(singleCopy);
  } else {
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request.mock.calls.map(([, body]) => body)).toEqual(['alpha\n', 'alpha\n']);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
    expect(editor.savedRow().content).toBe(deleted ? singleCopy : 'Top\nExpanded body\nMiddle boundary\nomega');
  }
});

it.each(refreshOrderings.flatMap(([timing, remap]) =>
  ([false, true] as const).flatMap(intermediate => (['Accept', 'Retry'] as const)
    .map(action => [timing, remap, intermediate, action] as const))))(
  'dismisses a proposal after an exact deletion and a snapshot-only refresh %s (verified remap: %s, intermediate read: %s, action: %s)',
  async (timing, remap, intermediate, action) => {
    const editor = renderVaultEditor({ ...original, content: spacedCopies });
    const first = spacedCopies.indexOf('alpha');
    const second = spacedCopies.lastIndexOf('alpha');
    const end = second + 'alpha\n'.length;
    const operation = await expandBody(editor, first, first + 'alpha\n'.length);
    if (timing === 'after the response') await operation.finish();
    await editor.saveRanges(singleCopy, [{ from: first, to: second }, { from: end, insert: 'Middle boundary\n' }]);
    expect(editor.savedRow().content).toBe(singleCopy);
    if (intermediate) await act(async () => editor.displayReadBack());

    const saved = { ...(remap ? remapped : original), content: action === 'Accept' ? spacedCopies : spacedCopies + '!' };
    editor.refresh(saved, { aliases: remap ? remaps : undefined });
    if (timing === 'before the response') await operation.finish();

    const preview = editor.view().state.field(aiGhostPreviewField);
    const retry = screen.queryByRole('button', { name: /Retry/ });
    if (action === 'Retry' && retry) await act(async () => fireEvent.click(retry));
    const accept = screen.queryByRole('button', { name: /Accept/ });
    if (accept) await act(async () => fireEvent.click(accept));
    expect({ preview, retry: !!retry, accept: !!accept, requests: operation.request.mock.calls.length, durable: editor.savedRow() })
      .toEqual({ preview: null, retry: false, accept: false, requests: 1, durable: saved });
  },
);

it.each(refreshOrderings)(
  'keeps a proposal across a disjoint exact edit and a snapshot-only refresh %s (verified remap: %s)', async (timing, remap) => {
    const editor = renderVaultEditor();
    const selected = 'original-only text';
    const from = original.content.indexOf(selected);
    const operation = await expandBody(editor, from, from + selected.length);
    if (timing === 'after the response') await operation.finish();
    const prefix = 'New prefix ';
    await editor.saveRanges(prefix + original.content, { from: 0, insert: prefix });
    const saved = { ...(remap ? remapped : original), content: prefix + original.content + '!' };
    editor.refresh(saved, { aliases: remap ? remaps : undefined });
    if (timing === 'before the response') await operation.finish();

    const mapped = prefix.length + from;
    expect(editor.view().state.field(aiGhostPreviewField)).toMatchObject({ from: mapped, to: mapped + selected.length });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request.mock.calls.map(([, text]) => text)).toEqual([selected, selected]);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
    expect(editor.savedRow()).toEqual({ ...saved, content: saved.content.replace(selected, suggestion) });
  },
);

it.each(refreshOrderings.flatMap(([timing, remap]) =>
  (['skipped', 'displayed'] as const).flatMap(gap => (['Accept', 'Retry'] as const)
    .map(action => [timing, remap, gap, action] as const))))(
  'dismisses a proposal when an exact deletion follows a snapshot-only save %s (verified remap: %s, snapshot read-back: %s, action: %s)',
  async (timing, remap, gap, action) => {
    const editor = renderVaultEditor({ ...original, content: spacedCopies });
    const first = spacedCopies.indexOf('alpha');
    const second = spacedCopies.lastIndexOf('alpha');
    const end = second + 'alpha\n'.length;
    const operation = await expandBody(editor, first, first + 'alpha\n'.length);
    if (timing === 'after the response') await operation.finish();

    await editor.saveSnapshot(spacedCopies + '!');
    if (gap === 'displayed') await act(async () => editor.displayReadBack());
    await editor.saveRanges(singleCopy + '!', [{ from: first, to: second }, { from: end, insert: 'Middle boundary\n' }]);
    await editor.saveRanges(spacedCopies + '!', { from: singleCopy.indexOf('omega'), insert: 'alpha\n' });
    const saved = { ...(remap ? remapped : original), content: spacedCopies + '!' };
    if (remap) editor.refresh(saved, { aliases: remaps });
    else await act(async () => editor.displayReadBack());
    if (timing === 'before the response') await operation.finish();

    const preview = editor.view().state.field(aiGhostPreviewField);
    const retry = screen.queryByRole('button', { name: /Retry/ });
    if (action === 'Retry' && retry) await act(async () => fireEvent.click(retry));
    const accept = screen.queryByRole('button', { name: /Accept/ });
    if (accept) await act(async () => fireEvent.click(accept));
    expect({ preview, retry: !!retry, accept: !!accept, requests: operation.request.mock.calls.length, durable: editor.savedRow() })
      .toEqual({ preview: null, retry: false, accept: false, requests: 1, durable: saved });
  },
);

it.each(refreshOrderings)(
  'preserves a proposal through skipped snapshot and exact disjoint edits %s (verified remap: %s)', async (timing, remap) => {
    const editor = renderVaultEditor();
    const selected = 'original-only text';
    const from = original.content.indexOf(selected);
    const operation = await expandBody(editor, from, from + selected.length);
    if (timing === 'after the response') await operation.finish();
    const prefix = 'New prefix ';
    await editor.saveSnapshot(prefix + original.content);
    const content = prefix + original.content + '!';
    await editor.saveRanges(content, { from: prefix.length + original.content.length, insert: '!' });
    const saved = { ...(remap ? remapped : original), content };
    if (remap) editor.refresh(saved, { aliases: remaps });
    else await act(async () => editor.displayReadBack());
    if (timing === 'before the response') await operation.finish();

    const mapped = prefix.length + from;
    expect(editor.view().state.field(aiGhostPreviewField)).toMatchObject({ from: mapped, to: mapped + selected.length });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request.mock.calls.map(([, text]) => text)).toEqual([selected, selected]);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
    expect(editor.savedRow()).toEqual({ ...saved, content: content.replace(selected, suggestion) });
  },
);

it('uses the committed ranges from another writer to distinguish adjacent copies', async () => {
  const content = 'alpha\nalpha\nomega';
  const editor = renderVaultEditor({ ...original, content });
  const operation = await expandBody(editor, 0, 'alpha\n'.length);
  await operation.finish();
  await editor.removeSecondCopy();
  await act(async () => editor.displayReadBack());

  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  expect(operation.request.mock.calls.map(([, body]) => body)).toEqual(['alpha\n', 'alpha\n']);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  expect(editor.savedRow().content).toBe('Expanded body\nomega');
  expect(editor.write).toHaveBeenCalledTimes(2);
});

it.each([15, 16, 30].flatMap(count => (['Accept', 'Retry'] as const).map(action => [count, action] as const)))(
  'dismisses a deleted selection after %s unread metadata revisions (%s)', async (count, action) => {
    const editor = renderVaultEditor({ ...original, content: spacedCopies });
    const first = spacedCopies.indexOf('alpha');
    const second = spacedCopies.lastIndexOf('alpha');
    const end = second + 'alpha\n'.length;
    const operation = await expandBody(editor, first, first + 'alpha\n'.length);
    await operation.finish();
    await editor.saveRanges(singleCopy, [{ from: first, to: second }, { from: end, insert: 'Middle boundary\n' }]);
    await editor.saveRanges(spacedCopies + '!', [
      { from: singleCopy.indexOf('omega'), insert: 'alpha\n' }, { from: singleCopy.length, insert: '!' },
    ]);
    for (let index = 0; index < count; index++) await editor.saveScanDepth(index + 1);
    await act(async () => editor.displayReadBack());

    if (action === 'Retry') {
      const retry = screen.queryByRole('button', { name: /Retry/ });
      if (retry) await act(async () => fireEvent.click(retry));
    }
    const accept = screen.queryByRole('button', { name: /Accept/ });
    if (accept) await act(async () => fireEvent.click(accept));
    expect({ accept: !!accept, requests: operation.request.mock.calls.length, content: editor.savedRow().content })
      .toEqual({ accept: false, requests: 1, content: spacedCopies + '!' });
  },
);

it.each(['Accept', 'Retry'] as const)('clears a proposal when another context replaces the selected copy (%s)', async action => {
  const editor = renderVaultEditor({ ...original, content: spacedCopies }, true);
  const first = spacedCopies.indexOf('alpha');
  const operation = await expandBody(editor, first, first + 'alpha\n'.length);
  await operation.finish();
  await editor.writeWithoutLocalHistory(singleCopy);
  await editor.writeWithoutLocalHistory(spacedCopies + '!');
  await act(async () => editor.displayReadBack());

  const retry = screen.queryByRole('button', { name: /Retry/ });
  if (action === 'Retry' && retry) await act(async () => fireEvent.click(retry));
  const accept = screen.queryByRole('button', { name: /Accept/ });
  if (accept) await act(async () => fireEvent.click(accept));
  expect({ accept: !!accept, retry: !!retry, requests: operation.request.mock.calls.length, body: editor.savedRow().content })
    .toEqual({ accept: false, retry: false, requests: 1, body: spacedCopies + '!' });
});

it('keeps an exact disjoint edit through a long metadata interval and a read-back inside it', async () => {
  const editor = renderVaultEditor(original, true);
  const selected = 'original-only text';
  const from = original.content.indexOf(selected);
  const operation = await expandBody(editor, from, from + selected.length);
  await operation.finish();
  const prefix = 'New prefix ';
  await editor.saveRanges(prefix + original.content, { from: 0, insert: prefix });
  for (let index = 0; index < 20; index++) {
    await editor.saveScanDepth(index + 1);
    if (index === 2) await act(async () => editor.displayReadBack());
  }
  await act(async () => editor.displayReadBack());
  expect(editor.view().state.field(aiGhostPreviewField)).toMatchObject({ from: prefix.length + from, to: prefix.length + from + selected.length });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  expect(operation.request.mock.calls.map(([, text]) => text)).toEqual([selected, selected]);
  expect(editor.savedRow().content).toBe(prefix + original.content.replace(selected, suggestion));
});

it('keeps a proposal through metadata-only updates from another context', async () => {
  const editor = renderVaultEditor(original, true);
  const selected = 'original-only text';
  const from = original.content.indexOf(selected);
  const operation = await expandBody(editor, from, from + selected.length);
  await operation.finish();
  const previous = editor.bodyRevision();
  await characterDb.updateLorebook(editor.initial.id, { tags: ['remote'] });
  expect(editor.bodyRevision()).not.toBe(previous);
  await act(async () => editor.displayReadBack());
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  expect(editor.savedRow().content).toBe(original.content.replace(selected, suggestion));
});

it.each([false, true])('keeps a recoverable manual draft after an unread body change (preview: %s)', async withPreview => {
  const editor = renderVaultEditor(original, true);
  const local = original.content + ' + local draft';
  const remote = 'Remote prefix. ' + original.content;
  act(() => {
    const view = editor.view();
    view.focus();
    view.dispatch({ changes: { from: original.content.length, insert: ' + local draft' } });
  });
  if (withPreview) {
    const from = original.content.indexOf('original-only text');
    const operation = await expandBody(editor, from, from + 'original-only text'.length);
    await operation.finish();
  }
  await editor.writeWithoutLocalHistory(remote);
  await act(async () => editor.displayReadBack());
  await act(async () => flushLorebookDraft());

  expect(editor.savedRow().content).toBe(remote);
  expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
  expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Unsaved lorebook body' })).value).toBe(local);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Use draft body' })));
  expect(editor.savedRow().content).toBe(local);
  expect(screen.queryByRole('textbox', { name: 'Unsaved lorebook body' })).toBeNull();
});

it.each([false, true])('does not flush a stale manual draft onto identical replacement text (read back first: %s)', async readBack => {
  const editor = renderVaultEditor({ ...original, content: spacedCopies }, true);
  const from = spacedCopies.indexOf('alpha');
  const local = spacedCopies.replace('alpha', 'First local edit');
  act(() => editor.view().dispatch({ changes: { from, to: from + 'alpha'.length, insert: 'First local edit' } }));
  await editor.writeWithoutLocalHistory(singleCopy);
  await editor.writeWithoutLocalHistory(spacedCopies);
  if (readBack) await act(async () => editor.displayReadBack());
  await act(async () => flushLorebookDraft());

  expect(editor.savedRow().content).toBe(spacedCopies);
  expect((await screen.findByRole<HTMLTextAreaElement>('textbox', { name: 'Unsaved lorebook body' })).value).toBe(local);
  fireEvent.click(screen.getByRole('button', { name: 'Keep saved body' }));
  expect(screen.queryByRole('textbox', { name: 'Unsaved lorebook body' })).toBeNull();
  expect(editor.savedRow().content).toBe(spacedCopies);
});

it('rebases a manual draft onto verified disjoint ranges before the new revision is displayed', async () => {
  const editor = renderVaultEditor(original, true);
  const prefix = 'Remote prefix. ';
  const suffix = ' + local draft';
  act(() => editor.view().dispatch({ changes: { from: original.content.length, insert: suffix } }));
  await editor.saveRanges(prefix + original.content, { from: 0, insert: prefix });
  await act(async () => flushLorebookDraft());
  expect(editor.savedRow().content).toBe(prefix + original.content + suffix);
  expect(screen.queryByRole('textbox', { name: 'Unsaved lorebook body' })).toBeNull();
});

it.each(refreshOrderings)('keeps a surviving copy when a new boundary favors the wrong alignment %s (verified remap: %s)', async (timing, remap) => {
  const editor = renderVaultEditor({ ...original, content: 'Top\nalpha\nMiddle boundary\nalpha\nomega' });
  const operation = await expandBody(editor, 'Top\n'.length, 'Top\nalpha\n'.length);
  if (timing === 'after the response') await operation.finish();

  const saved = { ...(remap ? remapped : original), content: 'Top\nalpha\nNew boundary\nomega' };
  editor.refresh(saved, { aliases: remap ? remaps : undefined });
  if (timing === 'before the response') await operation.finish();

  const retry = screen.queryByRole('button', { name: /Retry/ });
  if (retry && remap) await act(async () => fireEvent.click(retry));
  const accept = screen.queryByRole('button', { name: /Accept/ });
  if (accept) await act(async () => fireEvent.click(accept));

  expect(editor.savedRow()).toEqual(saved);
  expect(editor.write).not.toHaveBeenCalled();
  expect(operation.request).toHaveBeenCalledOnce();
  expect(accept).toBeNull();
  expect(retry).toBeNull();
  expect(editor.view().state.readOnly).toBe(false);
});

it.each(refreshOrderings)('checks a competing equal-body deletion batched with the first draft flush %s (verified remap: %s)', async (timing, remap) => {
  const editor = renderVaultEditor({ ...original, content: 'alpha\nalpha\nomega' });
  const save = editor.onSave.getMockImplementation()!;
  let resumeSave!: () => void;
  const gate = new Promise<void>(resolve => { resumeSave = resolve; });
  editor.onSave.mockImplementationOnce(async edit => {
    await gate;
    return save(edit);
  });
  act(() => editor.view().dispatch({ changes: { from: 'alpha\n'.length, to: 'alpha\nalpha\n'.length } }));
  const operation = await expandBody(editor, 0, 'alpha\n'.length);
  if (timing === 'after the response') await operation.finish();

  const saved = { ...(remap ? remapped : original), content: 'alpha\nomega' };
  await act(async () => {
    flushLorebookDraft();
    editor.refresh(saved, { aliases: remap ? remaps : undefined });
  });
  await act(async () => resumeSave());
  if (timing === 'before the response') await operation.finish();

  const retry = screen.queryByRole('button', { name: /Retry/ });
  if (retry && remap) await act(async () => fireEvent.click(retry));
  const accept = screen.queryByRole('button', { name: /Accept/ });
  if (accept) await act(async () => fireEvent.click(accept));

  expect(editor.savedRow()).toEqual(saved);
  expect(editor.write).toHaveBeenCalledExactlyOnceWith(editor.initial.id, expect.objectContaining({
    book: expect.objectContaining({ entries: [saved] }),
  }));
  expect(editor.onSave).toHaveBeenCalledOnce();
  expect(operation.request).toHaveBeenCalledOnce();
  expect(accept).toBeNull();
  expect(retry).toBeNull();
  expect(editor.view().state.readOnly).toBe(false);
});

it.each([false, true])('dismisses an equal-body competing deletion during an optimistic save (metadata read first: %s)', async metadataFirst => {
  const editor = renderVaultEditor({ ...original, content: 'alpha\nalpha\nomega' });
  const save = editor.onSave.getMockImplementation()!;
  let resumeSave!: () => void;
  const gate = new Promise<void>(resolve => { resumeSave = resolve; });
  editor.onSave.mockImplementationOnce(async edit => {
    await gate;
    return save(edit);
  });
  act(() => editor.view().dispatch({ changes: { from: 'alpha\n'.length, to: 'alpha\nalpha\n'.length } }));
  await act(async () => flushLorebookDraft());
  const operation = await expandBody(editor, 0, 'alpha\n'.length);
  await operation.finish();

  const saved = { ...original, content: 'alpha\nomega' };
  editor.refresh(saved, { displayed: false });
  if (metadataFirst) {
    await editor.saveTags();
    await act(async () => editor.displayReadBack());
  }
  await act(async () => resumeSave());
  const accept = screen.queryByRole('button', { name: /Accept/ });
  if (accept) await act(async () => fireEvent.click(accept));

  expect(editor.savedRow()).toEqual(saved);
  expect(editor.onSave).toHaveBeenCalledOnce();
  expect(accept).toBeNull();
  expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  expect(editor.view().state.readOnly).toBe(false);
});

it.each([
  [true, false, false], [true, false, true], [true, true, false], [true, true, true], [false, false, false],
])('fences queued Accept (competing deletion: %s, verified remap: %s, Retry: %s)', async (competing, remap, retry) => {
  const initialRow = { ...original, content: 'alpha\nalpha\nomega' };
  const editor = renderVaultEditor(initialRow);
  if (remap) editor.refresh({ ...initialRow, entryIdentity: remapped.entryIdentity }, { aliases: remaps });
  const save = editor.onSave.getMockImplementation()!;
  let release!: () => void;
  let queue: Promise<unknown> = new Promise<void>(resolve => { release = resolve; });
  editor.onSave.mockImplementation(edit => {
    const next = queue.then(() => save(edit));
    queue = next.catch(() => undefined);
    return next;
  });

  act(() => editor.view().dispatch({ changes: { from: 'alpha\n'.length, to: initialRow.content.lastIndexOf('omega') } }));
  await act(async () => flushLorebookDraft());
  const operation = await expandBody(editor, 0, 'alpha\n'.length);
  if (competing) await editor.saveRanges('alpha\nomega', { from: 0, to: 'alpha\n'.length });
  await operation.finish();
  if (retry) await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  expect(editor.onSave).toHaveBeenCalledTimes(2);
  await act(async () => { release(); await queue; });

  expect(editor.savedRow().content).toBe(competing ? 'alpha\nomega' : 'Expanded body\nomega');
  expect(editor.write.mock.calls.map(([, input]) => input.book?.entries[0].content))
    .toEqual(competing ? ['alpha\nomega', 'alpha\nomega'] : ['alpha\nomega', 'Expanded body\nomega']);
});

it.each(['buffered', 'queued', 'queued with a buffered header'] as const)(
  'accepts a draft while its new entry is still waiting to save (%s)', async mode => {
    const editor = renderVaultEditor();
    const save = editor.onSave.getMockImplementation()!;
    let release!: () => void;
    let queue: Promise<unknown> = new Promise<void>(resolve => { release = resolve; });
    editor.onSave.mockImplementation(edit => {
      const next = queue.then(() => save(edit));
      queue = next.catch(() => undefined);
      return next;
    });

    fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
    const view = editor.view();
    const selected = 'unique draft';
    const header = mode === 'queued with a buffered header' ? 'Header\n' : '';
    expect(view.state.doc.toString()).toBe('');
    act(() => view.dispatch({ changes: { from: 0, insert: selected } }));
    if (mode !== 'buffered') await act(async () => flushLorebookDraft());
    if (header) act(() => view.dispatch({ changes: { from: 0, insert: header } }));
    expect(editor.onSave).toHaveBeenCalledTimes(mode === 'buffered' ? 1 : 2);
    expect(editor.savedRows()).toEqual([original]);

    const operation = await expandBody(editor, header.length, header.length + selected.length);
    await operation.finish();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request.mock.calls.map(([, body]) => body)).toEqual([selected, selected]);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
    expect(editor.onSave).toHaveBeenCalledTimes(mode === 'buffered' ? 2 : 3);
    expect(editor.write).not.toHaveBeenCalled();
    await act(async () => { release(); await queue; });
    await act(async () => editor.displayReadBack());

    expect(editor.savedRows().map(row => row.content)).toEqual([original.content, header + suggestion]);
  },
);

it.each(refreshOrderings.flatMap(([timing, remap]) =>
  [true, false].map(competing => [timing, remap, competing] as const)))(
  'checks which copy was deleted on a new row %s (verified remap: %s, competing deletion: %s)', async (timing, remap, competing) => {
    const editor = renderVaultEditor();
    const save = editor.onSave.getMockImplementation()!;
    let acknowledge!: () => void;
    const callbacks = new Promise<void>(resolve => { acknowledge = resolve; });
    let releaseDeletion!: () => void;
    const deletion = new Promise<void>(resolve => { releaseDeletion = resolve; });
    let committed: Promise<unknown>;
    const holdCallback = async (edit: VaultBookEdit) => {
      const saved = save(edit);
      committed = saved;
      const result = await saved;
      await callbacks;
      return result;
    };
    editor.onSave.mockImplementationOnce(holdCallback).mockImplementationOnce(holdCallback)
      .mockImplementationOnce(edit => {
        const saved = deletion.then(() => save(edit));
        committed = saved;
        return saved.then(async result => { await callbacks; return result; });
      });

    fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
    await committed!;
    const initial = 'alpha\nalpha\nomega';
    const copy = 'alpha\n';
    act(() => editor.view().dispatch({ changes: { from: 0, insert: initial } }));
    await act(async () => { flushLorebookDraft(); await committed; });
    const added = editor.savedRows()[1];
    expect(added.content).toBe(initial);

    act(() => editor.view().dispatch({ changes: { from: copy.length, to: copy.length * 2 } }));
    await act(async () => flushLorebookDraft());
    const operation = await expandBody(editor, 0, copy.length);
    if (timing === 'after the response') await operation.finish();
    if (competing) await editor.saveRanges('alpha\nomega', { from: 0, to: copy.length }, added.id);
    await act(async () => { releaseDeletion(); await committed; });
    expect(editor.savedRows()[1].content).toBe('alpha\nomega');
    if (remap) editor.updateAddedRowIdentity(true);
    await act(async () => editor.displayReadBack());
    await act(async () => acknowledge());
    if (timing === 'before the response') await operation.finish();

    if (competing) {
      const retry = screen.queryByRole('button', { name: /Retry/ });
      const accept = screen.queryByRole('button', { name: /Accept/ });
      if (retry) await act(async () => fireEvent.click(retry));
      if (accept) await act(async () => fireEvent.click(accept));
      expect(editor.savedRows()[1].content).toBe('alpha\nomega');
      expect(operation.request).toHaveBeenCalledOnce();
      expect(retry).toBeNull();
      expect(accept).toBeNull();
      expect(editor.view().state.readOnly).toBe(false);
      return;
    }

    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request.mock.calls.map(([, body]) => body)).toEqual([copy, copy]);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
    expect(editor.savedRows()[1].content).toBe('Expanded body\nomega');
  },
);

it.each(refreshOrderings)('keeps a new draft through a creation-only read-back %s (verified remap: %s)', async (timing, remap) => {
  const editor = renderVaultEditor();
  const save = editor.onSave.getMockImplementation()!;
  let releaseCreation!: () => void;
  let acknowledgeCreation!: () => void;
  let releaseDraft!: () => void;
  const creationGate = new Promise<void>(resolve => { releaseCreation = resolve; });
  const creationCallback = new Promise<void>(resolve => { acknowledgeCreation = resolve; });
  const draftGate = new Promise<void>(resolve => { releaseDraft = resolve; });
  let created: Promise<VaultLorebook>;
  editor.onSave.mockImplementationOnce(edit => {
    created = creationGate.then(() => save(edit));
    return created.then(async saved => { await creationCallback; return saved; });
  })
    .mockImplementationOnce(async edit => { await draftGate; return save(edit); });

  fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
  const selected = 'unique draft';
  act(() => editor.view().dispatch({ changes: { from: 0, insert: selected } }));
  await act(async () => flushLorebookDraft());
  expect(editor.savedRows()).toEqual([original]);
  const operation = await expandBody(editor);
  if (timing === 'after the response') await operation.finish();

  await act(async () => {
    releaseCreation();
    expect((await created).book.entries[1].content).toBe('');
    if (remap) editor.updateAddedRowIdentity(true);
    await editor.displayReadBack();
  });
  expect(editor.view().state.doc.toString()).toBe(selected);
  if (timing === 'before the response') await operation.finish();
  expect(editor.view().state.field(aiGhostPreviewField)).toMatchObject({ from: 0, to: selected.length, content: suggestion });
  await act(async () => acknowledgeCreation());
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  expect(operation.request.mock.calls.map(([, body]) => body)).toEqual([selected, selected]);
  await act(async () => { releaseDraft(); await editor.onSave.mock.results[1].value; await editor.displayReadBack(); });
  expect(editor.view().state.field(aiGhostPreviewField)).toMatchObject({ from: 0, to: selected.length, content: suggestion });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  expect(editor.savedRows().map(row => row.content)).toEqual([original.content, suggestion]);
});

it('fences the queued draft and preview when storage replaces a new row', async () => {
  const editor = renderVaultEditor();
  const save = editor.onSave.getMockImplementation()!;
  let acknowledgeCreation!: () => void;
  let releaseDraft!: () => void;
  const creation = new Promise<void>(resolve => { acknowledgeCreation = resolve; });
  const draftGate = new Promise<void>(resolve => { releaseDraft = resolve; });
  let created: Promise<VaultLorebook>;
  editor.onSave.mockImplementationOnce(edit => {
    created = save(edit);
    return created.then(async saved => { await creation; return saved; });
  }).mockImplementationOnce(async edit => { await draftGate; return save(edit); });

  fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
  act(() => editor.view().dispatch({ changes: { from: 0, insert: 'unique draft' } }));
  await act(async () => { flushLorebookDraft(); await created; });
  const operation = await expandBody(editor);
  await operation.finish();
  await act(async () => { editor.updateAddedRowIdentity(false); await editor.displayReadBack(); });

  expect(editor.view().state.doc.toString()).toBe('');
  expect(screen.queryByRole('button', { name: /Accept|Retry/ })).toBeNull();
  await act(async () => {
    acknowledgeCreation();
    releaseDraft();
    await expect(editor.onSave.mock.results[1].value).rejects.toThrow('changed while an edit was pending');
  });
  expect(editor.savedRows()[1]).toMatchObject({ entryIdentity: replacement.entryIdentity, content: '' });
});

it.each([true, false])('duplicates only a validated source body (competing deletion: %s)', async competing => {
  const editor = renderVaultEditor({ ...original, content: 'alpha\nalpha\nomega' });
  const save = editor.onSave.getMockImplementation()!;
  let release!: () => void;
  let queue: Promise<unknown> = new Promise<void>(resolve => { release = resolve; });
  editor.onSave.mockImplementation(edit => {
    const next = queue.then(() => save(edit));
    queue = next.catch(() => undefined);
    return next;
  });

  const copy = 'alpha\n';
  act(() => editor.view().dispatch({ changes: { from: copy.length, to: copy.length * 2 } }));
  await act(async () => flushLorebookDraft());
  const operation = await expandBody(editor, 0, copy.length);
  if (competing) await editor.saveRanges('alpha\nomega', { from: 0, to: copy.length });
  await operation.finish();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  expect(editor.view().state.doc.toString()).toBe('Expanded body\nomega');
  const openDuplicate = () => fireEvent.click(screen.getAllByRole('button', { name: 'Duplicate entry' })[0]);
  const confirmDuplicate = () => fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Duplicate' }));
  openDuplicate();
  confirmDuplicate();
  await act(async () => { release(); await queue; });

  expect(editor.savedRows().map(row => row.content))
    .toEqual(competing ? ['alpha\nomega'] : ['Expanded body\nomega', 'Expanded body\nomega']);
  if (competing) {
    await expect(editor.onSave.mock.results[2].value).rejects.toThrow('Open the action again to confirm');
    await act(async () => editor.displayReadBack());
    openDuplicate();
    await act(async () => confirmDuplicate());
    expect(editor.savedRows().map(row => row.content)).toEqual(['alpha\nomega', 'alpha\nomega']);
  }
});

it.each([[false, false], [true, false], [false, true], [true, true]])(
  'keeps a selection created by a committed draft through a disjoint body save (callback first: %s, buffered overlay: %s)', async (callbackFirst, overlay) => {
  const editor = renderVaultEditor({ ...original, content: 'alpha\nalpha\nomega' });
  const save = editor.onSave.getMockImplementation()!;
  let acknowledge!: () => void;
  const gate = new Promise<void>(resolve => { acknowledge = resolve; });
  editor.onSave.mockImplementationOnce(async edit => {
    const saved = await save(edit);
    await gate;
    return saved;
  });
  const from = 'alpha\n'.length;
  const selected = 'unique draft';
  const header = overlay ? 'Local header\n' : '';
  act(() => editor.view().dispatch({ changes: { from, to: from + 'alpha'.length, insert: selected } }));
  let operation = overlay ? undefined : await expandBody(editor, from, from + selected.length);
  await act(async () => flushLorebookDraft());
  const draft = `alpha\n${selected}\nomega`;
  expect(editor.savedRow().content).toBe(draft);
  if (overlay) act(() => editor.view().dispatch({ changes: { from: 0, insert: header } }));
  const selectedFrom = from + header.length;
  operation ??= await expandBody(editor, selectedFrom, selectedFrom + selected.length);

  if (callbackFirst) await act(async () => acknowledge());
  await editor.saveRanges(`${draft}!`, { from: draft.length, insert: '!' });
  await act(async () => editor.displayReadBack());
  if (!callbackFirst) await act(async () => acknowledge());
  await operation.finish();

  expect(editor.view().state.doc.toString()).toBe(`${header}${draft}!`);
  expect(editor.view().state.field(aiGhostPreviewField)).toMatchObject({
    from: selectedFrom, to: selectedFrom + selected.length, content: suggestion,
  });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  expect(operation.request.mock.calls.map(([, body]) => body)).toEqual([selected, selected]);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  expect(editor.savedRow().content).toBe(`${header}alpha\nExpanded body\nomega!`);
});

it.each([false, true])('keeps a committed draft through a metadata save (callback first: %s)', async callbackFirst => {
  const editor = renderVaultEditor({ ...original, content: 'alpha\nalpha\nomega' });
  const save = editor.onSave.getMockImplementation()!;
  let acknowledge!: () => void;
  const gate = new Promise<void>(resolve => { acknowledge = resolve; });
  editor.onSave.mockImplementationOnce(async edit => {
    const saved = await save(edit);
    await gate;
    return saved;
  });
  act(() => editor.view().dispatch({ changes: { from: 'alpha\n'.length, to: 'alpha\nalpha\n'.length } }));
  const operation = await expandBody(editor, 0, 'alpha\n'.length);
  await act(async () => flushLorebookDraft());
  expect(editor.savedRow().content).toBe('alpha\nomega');

  if (callbackFirst) await act(async () => acknowledge());
  await editor.saveTags();
  await act(async () => editor.displayReadBack());
  if (!callbackFirst) await act(async () => acknowledge());
  await operation.finish();

  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  expect(operation.request.mock.calls.map(([, body]) => body)).toEqual(['alpha\n', 'alpha\n']);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  expect(editor.savedRow().content).toBe('Expanded body\nomega');
  expect(editor.write).toHaveBeenCalledTimes(3);
});

it('keeps the original occurrence when a disjoint local deletion reaches the view before its acknowledgement', async () => {
  const editor = renderVaultEditor({ ...original, content: 'alpha\nalpha\nomega' });
  const save = editor.onSave.getMockImplementation()!;
  let acknowledge!: () => void;
  const gate = new Promise<void>(resolve => { acknowledge = resolve; });
  editor.onSave.mockImplementationOnce(async edit => {
    const saved = await save(edit);
    await gate;
    return saved;
  });
  act(() => editor.view().dispatch({ changes: { from: 'alpha\n'.length, to: 'alpha\nalpha\n'.length } }));
  const operation = await expandBody(editor, 0, 'alpha\n'.length);
  await act(async () => flushLorebookDraft());
  expect(editor.savedRow().content).toBe('alpha\nomega');
  editor.displaySaved();
  await act(async () => acknowledge());
  await operation.finish();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));

  expect(editor.savedRow().content).toBe('Expanded body\nomega');
});

it.each(refreshOrderings)('keeps a proposal through a read-back of the committed draft %s (verified remap: %s)', async (timing, remap) => {
  const initialRow = { ...original, content: 'alpha\nalpha\nomega' };
  const editor = renderVaultEditor(initialRow);
  const save = editor.onSave.getMockImplementation()!;
  let acknowledge!: () => void;
  const gate = new Promise<void>(resolve => { acknowledge = resolve; });
  editor.onSave.mockImplementationOnce(async edit => {
    const saved = await save(edit);
    await gate;
    return saved;
  });
  act(() => editor.view().dispatch({ changes: { from: 'alpha\n'.length, to: 'alpha\nalpha\n'.length } }));
  const operation = await expandBody(editor, 0, 'alpha\n'.length);
  if (timing === 'after the response') await operation.finish();
  if (remap) editor.refresh({ ...initialRow, entryIdentity: remapped.entryIdentity }, { aliases: remaps });
  await act(async () => flushLorebookDraft());
  expect(editor.savedRow().content).toBe('alpha\nomega');

  await act(async () => editor.displayReadBack());
  await act(async () => acknowledge());
  if (timing === 'before the response') await operation.finish();
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  expect(operation.request.mock.calls.map(([, body]) => body)).toEqual(['alpha\n', 'alpha\n']);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));

  expect(editor.savedRow()).toEqual({ ...(remap ? remapped : original), content: 'Expanded body\nomega' });
  expect(editor.write).toHaveBeenCalledTimes(2);
});

it.each(refreshOrderings.flatMap(([timing, remap]) =>
  (['callback held', 'deletion read back first', 'callback settled'] as const).map(order => [timing, remap, order] as const)))(
  'accepts a selection after an exact header restoration %s (verified remap: %s, %s)', async (timing, remap, order) => {
    const editor = renderVaultEditor();
    const header = 'Header\n';
    const selected = 'unique draft';
    fireEvent.click(screen.getByRole('button', { name: /New Entry/ }));
    await act(async () => editor.onSave.mock.results[0].value);
    act(() => editor.view().dispatch({ changes: { from: 0, insert: header + selected } }));
    await act(async () => flushLorebookDraft());
    await act(async () => editor.displayReadBack());
    const added = editor.savedRows()[1];
    expect(added.content).toBe(header + selected);

    const save = editor.onSave.getMockImplementation()!;
    let acknowledge!: () => void;
    const callback = new Promise<void>(resolve => { acknowledge = resolve; });
    let queue: Promise<unknown> = callback;
    let committed: Promise<VaultLorebook>;
    editor.onSave.mockImplementation(edit => {
      const saved = queue.then(() => save(edit));
      queue = saved.catch(() => undefined);
      return saved;
    }).mockImplementationOnce(async edit => {
      committed = save(edit);
      const result = await committed;
      await callback;
      return result;
    });
    act(() => editor.view().dispatch({ changes: { from: 0, to: header.length } }));
    await act(async () => { flushLorebookDraft(); await committed; });
    expect(editor.savedRows()[1].content).toBe(selected);

    const operation = await expandBody(editor, 0, selected.length);
    if (timing === 'after the response') await operation.finish();
    if (order === 'deletion read back first') {
      await act(async () => editor.displayReadBack());
      fireEvent.click(screen.getByRole('button', { name: 'Constant' }));
      expect(editor.savedRows()[1].constant).toBeFalsy();
    }
    await editor.saveRanges(header + selected, { from: 0, insert: header }, added.id);
    if (remap) editor.updateAddedRowIdentity(true);
    await act(async () => editor.displayReadBack());
    if (timing === 'before the response') await operation.finish();
    if (order === 'callback settled') await act(async () => acknowledge());
    if (order === 'deletion read back first') {
      expect(screen.getByRole('button', { name: 'Constant' }).getAttribute('aria-pressed')).toBe('true');
    }

    const displayed = editor.view().state.doc.toString();
    const preview = editor.view().state.field(aiGhostPreviewField);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request.mock.calls.map(([, body]) => body)).toEqual([selected, selected]);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
    if (order !== 'callback settled') {
      expect(editor.savedRows()[1].content).toBe(header + selected);
      await act(async () => { acknowledge(); await queue; });
    }
    expect(editor.savedRows()[1].content).toBe(header + suggestion);
    if (order === 'deletion read back first') expect(editor.savedRows()[1].constant).toBe(true);
    expect(displayed).toBe(header + selected);
    expect(preview).toMatchObject({ from: header.length, to: header.length + selected.length, content: suggestion });
  },
);

it.each(refreshOrderings.flatMap(([timing, remap]) =>
  (['disjoint', 'overlapping', 'intermediate read-back'] as const).map(followUp => [timing, remap, followUp] as const)))(
  'maps a committed insertion through a snapshot-only refresh %s (verified remap: %s, %s)', async (timing, remap, followUp) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const header = 'Header\n';
    const selected = 'unique draft';
    const editor = renderVaultEditor({ ...original, content: `${header}omega` });
    const save = editor.onSave.getMockImplementation()!;
    let acknowledge!: () => void;
    const callback = new Promise<void>(resolve => { acknowledge = resolve; });
    let committed: Promise<VaultLorebook>;
    editor.onSave.mockImplementationOnce(async edit => {
      committed = save(edit);
      const result = await committed;
      await callback;
      return result;
    });
    act(() => editor.view().dispatch({ changes: { from: header.length, insert: `${selected}\n` } }));
    const operation = await expandBody(editor, header.length, header.length + selected.length);
    if (timing === 'after the response') await operation.finish();
    await act(async () => { flushLorebookDraft(); await committed; });
    expect(editor.savedRow().content).toBe(`${header}${selected}\nomega`);
    if (followUp === 'intermediate read-back') await act(async () => editor.displayReadBack());

    const overlapping = followUp === 'overlapping';
    const saved = { ...(remap ? remapped : original), content: `${header}${overlapping ? 'unique saved draft' : selected}\nomega!` };
    editor.refresh(saved, { aliases: remap ? remaps : undefined, displayed: false });
    await act(async () => editor.displayReadBack());
    if (timing === 'before the response') await operation.finish();
    const preview = editor.view().state.field(aiGhostPreviewField);
    await act(async () => acknowledge());
    expect(editor.view().state.doc.toString()).toBe(saved.content);
    if (overlapping) {
      expect(preview).toBeNull();
      expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
      expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
      expect(editor.savedRow()).toEqual(saved);
      return;
    }
    expect(preview).toMatchObject({ from: header.length, to: header.length + selected.length, content: suggestion });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request.mock.calls.map(([, body]) => body)).toEqual([selected, selected]);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
    expect(editor.savedRow()).toEqual({ ...saved, content: `${header}${suggestion}\nomega!` });
  },
);

it.each(refreshOrderings)('dismisses a saved overlap behind a buffered draft %s (verified remap: %s)', async (timing, remap) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const editor = renderVaultEditor();
  const view = editor.view();
  const suffix = ' with a local suffix';
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: suffix } }));
  const selected = 'original-only text';
  const from = original.content.indexOf(selected);
  const operation = await expandBody(editor, from, from + selected.length);
  const afterResponse = timing === 'after the response';
  if (afterResponse) await operation.finish();
  const oldRetry = screen.queryByRole('button', { name: /Retry/ });
  const saved = { ...(remap ? remapped : original), content: 'Common saved-only text remaining' };
  expect(editor.onSave).not.toHaveBeenCalled();
  editor.refresh(saved, { aliases: remap ? remaps : undefined });
  if (!afterResponse) await operation.finish();
  const retry = screen.queryByRole('button', { name: /Retry/ });
  if (retry ?? oldRetry) await act(async () => fireEvent.click((retry ?? oldRetry)!));
  await act(async () => flushLorebookDraft());

  expect(operation.request).toHaveBeenCalledOnce();
  expect(retry).toBeNull();
  expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull();
  expect(view.state.readOnly).toBe(false);
  expect(view.state.doc.toString()).toBe(saved.content + suffix);
  expect(editor.savedRow()).toEqual({ ...saved, content: saved.content + suffix });
  if (!afterResponse) expect(operation.abort).toHaveBeenCalledOnce();
});

it.each(refreshOrderings)('moves the proposal through a combined prefix and suffix refresh %s (verified remap: %s)', async (timing, remap) => {
  const editor = renderVaultEditor();
  const selected = 'original-only text';
  const from = original.content.indexOf(selected);
  const operation = await expandBody(editor, from, from + selected.length);
  const afterResponse = timing === 'after the response';
  if (afterResponse) await operation.finish();
  const saved = { ...(remap ? remapped : original), content: `New prefix ${selected} new ending` };
  editor.refresh(saved, { aliases: remap ? remaps : undefined });
  if (!afterResponse) await operation.finish();

  const movedFrom = saved.content.indexOf(selected);
  expect(editor.view().state.field(aiGhostPreviewField)).toMatchObject({
    from: movedFrom, to: movedFrom + selected.length, content: suggestion,
  });

  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  expect(operation.request.mock.calls.map(([, text]) => text)).toEqual([selected, selected]);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));

  expect(editor.savedRow()).toEqual({ ...saved, content: `New prefix ${suggestion} new ending` });
  expect(editor.onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: editor.initial }), undefined);
});

const boundaryCases = [
  ['none', 160, 0, 0],
  ['edges', 160, 0, 0],
  [2_099, 160, 0, 0],
  [100, 160, 0, 0],
  ['50 repeats', 160, 50, 0],
  ['long runs', 160, 1_000, 1_000],
  ['long left run', 160, 1_000, 0],
  ['long right run', 160, 0, 1_000],
  ['wide edges', 330, 0, 0],
  ['wide edges with runs', 330, 50, 50],
] as const;

it.each(refreshOrderings.flatMap(([timing, remap]) =>
  boundaryCases.map(([shared, edge, leftRun, rightRun]) => [timing, remap, shared, edge, leftRun, rightRun] as const)))(
  'preserves the interior selection in a 4,538-character snapshot %s (verified remap: %s, shared characters: %s)',
  async (timing, remap, shared, edge, leftRun, rightRun) => {
    const selected = 'original-only text';
    const side = 2_260 - edge;
    const left = typeof shared === 'number' ? 'l'.repeat(shared) + 'A' + 'l'.repeat(side - shared - 1)
      : 'B'.repeat(leftRun) + 'l'.repeat(side - leftRun);
    const right = 'r'.repeat(side - rightRun) + 'A'.repeat(rightRun);
    const content = 'A'.repeat(edge) + left + selected + right + 'B'.repeat(edge);
    expect(content).toHaveLength(4_538);
    const editor = renderVaultEditor({ ...original, content });
    const from = edge + left.length;
    const operation = await expandBody(editor, from, from + selected.length);
    if (timing === 'after the response') await operation.finish();

    const prefix = (shared === 'none' ? 'C' : 'B').repeat(edge + 1) + left;
    const suffix = right + (shared === 'none' ? 'D' : 'A').repeat(edge - 1);
    const saved = { ...(remap ? remapped : original), content: prefix + selected + suffix };
    editor.refresh(saved, { aliases: remap ? remaps : undefined });
    if (timing === 'before the response') await operation.finish();

    expect(editor.view().state.field(aiGhostPreviewField)).toMatchObject({
      from: prefix.length, to: prefix.length + selected.length, content: suggestion,
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request.mock.calls.map(([, body]) => body)).toEqual([selected, selected]);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
    expect(editor.savedRow()).toEqual({ ...saved, content: prefix + suggestion + suffix });
  },
);

it.each(refreshOrderings.flatMap(([timing, remap]) =>
  (['forward', 'backward'] as const).flatMap(direction => ([1, 2] as const)
    .map(substitutions => [timing, remap, direction, substitutions] as const))))(
  'preserves the proposal across swapped edges and disjoint substitutions %s (verified remap: %s, %s, substitutions: %s)',
  async (timing, remap, direction, substitutions) => {
    const selected = 'original-only text';
    const before = 'A'.repeat(160) + 'l'.repeat(2_100) + selected + 'r'.repeat(2_100) + 'B'.repeat(160);
    const right = substitutions === 1 ? 'r'.repeat(2_100) : 'r'.repeat(81) + 'l' + 'r'.repeat(2_018);
    const after = 'B'.repeat(161) + 'l'.repeat(2_000) + 'r' + 'l'.repeat(99) + selected + right + 'A'.repeat(159);
    const [source, target] = direction === 'forward' ? [before, after] : [after, before];
    const editor = renderVaultEditor({ ...original, content: source });
    const from = source.indexOf(selected);
    const operation = await expandBody(editor, from, from + selected.length);
    if (timing === 'after the response') await operation.finish();
    const saved = { ...(remap ? remapped : original), content: target };
    editor.refresh(saved, { aliases: remap ? remaps : undefined });
    if (timing === 'before the response') await operation.finish();

    const mapped = target.indexOf(selected);
    expect(editor.view().state.doc.toString()).toBe(target);
    expect(editor.view().state.field(aiGhostPreviewField)).toMatchObject({
      from: mapped, to: mapped + selected.length, content: suggestion,
    });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
    expect(operation.request.mock.calls.map(([, body]) => body)).toEqual([selected, selected]);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
    expect(editor.savedRow()).toEqual({ ...saved, content: target.replace(selected, suggestion) });
  },
);

it('retries and accepts a selection with disjoint buffered and saved edits', async () => {
  const editor = renderVaultEditor();
  const view = editor.view();
  const suffix = ' with a local suffix';
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: suffix } }));
  const selected = 'original-only text';
  const from = original.content.indexOf(selected);
  const operation = await expandBody(editor, from, from + selected.length);
  await operation.finish();
  const saved = { ...remapped, content: `New prefix ${selected} remaining` };
  editor.refresh(saved, { aliases: remaps });

  expect(view.state.doc.toString()).toBe(saved.content + suffix);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Retry/ })));
  expect(operation.request.mock.calls.map(([, text]) => text)).toEqual([selected, selected]);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));

  expect(editor.savedRow()).toEqual({ ...saved, content: `New prefix ${suggestion} remaining${suffix}` });
  expect(editor.onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ revision: editor.initial }), undefined);
});

it.each(['undo', 'redo'] as const)('cannot %s an outgoing body edit after replacement', async (command) => {
  const editor = renderVaultEditor();
  editBody(editor.view());
  const next = command === 'undo' ? replacement : { ...replacement, content: original.content };
  if (command === 'redo') {
    act(() => { expect(undo(editor.view())).toBe(true); });
    expect(redoDepth(editor.view().state)).toBe(1);
  }
  editor.refresh(next);

  let applied = false;
  act(() => { applied = (command === 'undo' ? undo : redo)(editor.view()); });
  await act(async () => flushLorebookDraft());

  expect(editor.savedRow()).toEqual(next);
  expect(applied).toBe(false);
  expect(undoDepth(editor.view().state)).toBe(0);
  expect(redoDepth(editor.view().state)).toBe(0);
});

it('keeps Undo and Redo across a verified remap', async () => {
  const editor = renderVaultEditor();
  const view = editor.view();
  editBody(view);
  editor.refresh(remapped, { aliases: remaps });
  expect(editor.view()).toBe(view);
  expect(undoDepth(view.state)).toBe(1);
  act(() => { expect(undo(view)).toBe(true); });
  expect(view.state.doc.toString()).toBe(original.content);
  expect(redoDepth(view.state)).toBe(1);
  await act(async () => {
    expect(redo(view)).toBe(true);
    flushLorebookDraft();
  });
  expect(editor.savedRow()).toEqual({ ...remapped, content: draft });
});

it('starts with empty history for a replacement owner with the same row identity and text', async () => {
  const editor = renderVaultEditor();
  editBody(editor.view());
  editor.refresh({ ...original, content: draft }, { newOwner: true });
  await act(async () => flushLorebookDraft());

  expect(undoDepth(editor.view().state)).toBe(0);
  expect(redoDepth(editor.view().state)).toBe(0);
  expect(editor.savedRow()).toEqual({ ...original, content: draft });
  expect(editor.write).not.toHaveBeenCalled();
});

it.each(['unchanged', 'untracked body', 'verified overlap'] as const)('retains manual text when accepting against %s', async outcome => {
  const editor = renderVaultEditor(original, true);
  const suffix = ' + unsaved manual suffix';
  const local = original.content + suffix;
  act(() => editor.view().dispatch({ changes: { from: original.content.length, insert: suffix } }));
  const selected = 'original-only text';
  const from = original.content.indexOf(selected);
  const operation = await expandBody(editor, from, from + selected.length);
  await operation.finish();
  const remote = outcome === 'verified overlap' ? original.content.replace(selected, 'Saved replacement')
    : 'Independent prefix. ' + original.content;
  if (outcome === 'untracked body') await editor.writeWithoutLocalHistory(remote);
  if (outcome === 'verified overlap') await editor.saveRanges(remote, { from, to: from + selected.length, insert: 'Saved replacement' });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: /Accept/ })));
  await act(async () => flushLorebookDraft());
  await act(async () => editor.displayReadBack());
  if (outcome === 'untracked body') {
    expect.soft(editor.savedRow().content).toBe(remote);
    expect(screen.queryByRole<HTMLTextAreaElement>('textbox', { name: 'Unsaved lorebook body' })?.value).toBe(local);
  } else if (outcome === 'verified overlap') {
    expect(editor.savedRow().content).toBe(remote + suffix);
    expect(screen.queryByRole('textbox', { name: 'Unsaved lorebook body' })).toBeNull();
  } else {
    expect(editor.savedRow().content).toBe(original.content.replace(selected, suggestion) + suffix);
  }
});
