/**
 * Shared lorebook editor (character section + standalone vault).
 * Two-panel: entry list sidebar + detail editor.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChangeSet } from '@codemirror/state';
import {
  AlertCircle,
  Book,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Copy,
  Download,
  Eye,
  EyeOff,
  GitFork,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import type { Character, CharacterBook, LorebookEntry, LorebookEntryIdentityRemap, VaultLorebook } from '../../../db/characterTypes';
import { identifyLorebookEntry, resolveLorebookEntryIdentity, sameLorebookEntry, uniqueLorebookEntries } from '../../../db/lorebookEntryIdentity';
import { downloadBlob } from '../../../utils/downloadBlob';
import { formatDownloadFilename } from '../../../utils/downloadFilename';
import { convertToSTLorebook } from '../../../services/LorebookConverter';
import { estimateTokens, BYTES_PER_TOKEN } from '../../../services/AIService';
import { estimateCustomContextTokensFromCharLength } from '../../../services/CustomContextService';
import { CustomContextBlock } from '../../ai/CustomContextBlock';
import {
  DeleteEmbeddedLorebookButton,
  LorebookAttachmentButton,
  LorebookAttachmentProvider,
} from '../CharacterLorebookAttachments';
import { LorebookEntryDetail } from './LorebookEntryDetail';
import { ConfirmDeleteDialog } from '../ConfirmDeleteDialog';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { MemoizedLorebookEntryListItem } from './LorebookEntryListItem';
import { RecursionMapModal } from './RecursionMapModal';
import {
  applyEntryFlagPatch,
  buildRecursionGraph,
  parseKeyList,
  type RecursionEntryPatch,
} from './recursionGraph';
import { flushLorebookDraft, registerLorebookDraftFlush } from './draftFlush';
import type { EntryActionTarget, EntryPatchCapture, LorebookEditorProps, LorebookKeyField, VaultKeyDraft } from './types';
import { FIELD_HELP } from './fieldHelp';
import { FieldInfoTip, FieldLabel } from './FieldInfoTip';
import {
  computeContextUsage,
  createBlankLorebookEntry,
  hasNonDefaultOptions,
  isEntryContextEnabled,
  nextAvailableEntryId,
  normalizeCharacterBook,
} from './utils';
import { useLocale } from '../../../i18n';
import { normalizeEditorText } from '../../../editor/externalSync';
import { captureEmbeddedDraftBase, type EmbeddedDraftBase, type VaultBookEdit, type VaultBookRevision } from '../../../services/LorebookAttachmentService';
import { applyEmbeddedBookEdit, diffEmbeddedBook, hasLorebookEntryGeneration, remapEmbeddedBookEdit, restoreDetachedEmbeddedEntry, type EmbeddedBookEdit } from '../../../services/embeddedBookEdits';
import { cardBodyRevision, getCommittedBodyPath, hasCommittedBodyToken, ManualBodyConflict, matchesBodyChange, retainManualBodyConflict, vaultBodyRevision, type BodyDraftStep, type BodyRevision } from '../../../services/lorebookBodyChanges';

export type { LorebookEditorProps } from './types';

const optimisticEditOptions = { preserveReplacements: true, preserveSavedContent: true };

interface KeyDraftOrigin {
  entry: LorebookEntry;
  base?: EmbeddedDraftBase;
  wasSaved: boolean;
}

interface BufferedKeyDraft {
  entry: LorebookEntry;
  base?: EmbeddedDraftBase;
  field: LorebookKeyField;
  text: string;
  origin: KeyDraftOrigin;
  vaultRevision?: VaultBookRevision;
  detached?: true;
}

interface EntryConfirmation extends EntryActionTarget {
  action: 'delete' | 'duplicate';
}

interface PendingBookEdit {
  edit: EmbeddedBookEdit;
  base: BodyRevision | undefined;
}

function changedKeyList({ entry, field, text }: BufferedKeyDraft): string[] | undefined {
  const parsed = parseKeyList(text);
  const original = entry[field] ?? [];
  if (parsed.length !== original.length || parsed.some((key, i) => key !== original[i])) return parsed;
}

function pendingAddedEntry(edits: readonly PendingBookEdit[], entry: LorebookEntry) {
  for (const { edit, base } of edits) {
    const added = edit.before
      ? edit.entries.flatMap(change => change.before.length ? [] : change.after) : edit.after?.entries;
    const row = added?.find(row => sameLorebookEntry(row, entry));
    if (row) return { row, base };
  }
}

function bodyDraftSteps(edits: readonly EmbeddedBookEdit[], base: LorebookEntry, displayed: LorebookEntry) {
  let body = base.content;
  const steps: BodyDraftStep[] = [];
  for (const edit of edits) {
    const row = edit.entries.find(row =>
      row.before.length === 1 && sameLorebookEntry(row.before[0], base) && row.fields.some(({ field }) => field === 'content'));
    const after = row?.after[0]?.content;
    if (!row || after === undefined || row.before[0].content !== body || body === after) continue;
    if (!row.bodyChange?.token || !matchesBodyChange(body, after, row.bodyChange.changes)) return;
    steps.push({ changes: row.bodyChange.changes, token: row.bodyChange.token });
    body = after;
  }
  if (body === displayed.content) return steps;
}

export function LorebookEditor(props: LorebookEditorProps): React.ReactElement {
  const owner = props.vaultDraft?.revision;
  const key = owner ? JSON.stringify(['vault', owner.id, owner.createdAt]) : JSON.stringify([
    'embedded', props.draftBase?.characterId ?? props.attachment?.characterId ?? props.customContext?.ownerId,
    props.draftBase?.revision?.createdAt,
  ]);
  return <LorebookEditorInner key={key} {...props} />;
}

function LorebookEditorInner({
  lorebook,
  onChange,
  deleteDraft,
  setSelectedText,
  contextSectionIds,
  aiConfig,
  samplerSettings,
  promptSettings,
  promptModels,
  getContextContent,
  fontSize,
  onFontSizeChange,
  characterName,
  spellcheck,
  markdownImageOpenLinks,
  roleplayHighlight,
  customContext,
  attachment,
  draftBase,
  vaultDraft,
  onExport,
  focusEntry,
}: LorebookEditorProps): React.ReactElement {
  const { t } = useLocale();
  const [standalone, setStandalone] = useState({ source: lorebook, draft: lorebook });
  const [acknowledged, setAcknowledged] = useState<EmbeddedDraftBase>();
  const [vaultAcknowledged, setVaultAcknowledged] = useState<VaultLorebook>();
  const [pendingEdits, setPendingEdits] = useState<PendingBookEdit[]>([]);
  const [bodyConflicts, setBodyConflicts] = useState<ManualBodyConflict[]>([]);
  const [keyDrafts, setKeyDrafts] = useState<BufferedKeyDraft[]>([]);
  const keyDraftsRef = useRef(keyDrafts);
  const detailFlushRef = useRef<(() => void) | null>(null);
  const [requestedEntryId, setRequestedEntryId] = useState<number>();
  const [isBookSettingsOpen, setIsBookSettingsOpen] = useState(false);
  const [isMobileViewOpen, setIsMobileViewOpen] = useState(false);
  const [isRecursionMapOpen, setIsRecursionMapOpen] = useState(false);
  const [isOptionsOpen, setIsOptionsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [confirmation, setConfirmation] = useState<EntryConfirmation>();
  const [confirmationExpired, setConfirmationExpired] = useState(false);

  const embedded = !!draftBase?.revision;
  if (!embedded && !vaultDraft && standalone.source !== lorebook) setStandalone({ source: lorebook, draft: lorebook });
  const awaitingRefresh = !!acknowledged?.revision && !!draftBase?.revision
    && (!draftBase.characterId || acknowledged.characterId === draftBase.characterId)
    && acknowledged.revision.createdAt === draftBase.revision.createdAt
    && (acknowledged.revision.embeddedBookRevision ?? 0) > (draftBase.revision.embeddedBookRevision ?? 0);
  if (acknowledged && !awaitingRefresh) setAcknowledged(undefined);
  const displayedBase = useMemo(() => awaitingRefresh
    ? { ...acknowledged, attachment: draftBase?.attachment }
    : draftBase, [acknowledged, awaitingRefresh, draftBase]);
  const awaitingVaultRefresh = vaultAcknowledged && vaultDraft && vaultAcknowledged.id === vaultDraft.revision.id
    && vaultAcknowledged.createdAt === vaultDraft.revision.createdAt && vaultAcknowledged.updatedAt > vaultDraft.revision.updatedAt;
  if (vaultAcknowledged && !awaitingVaultRefresh) setVaultAcknowledged(undefined);
  const savedBook = awaitingRefresh ? acknowledged.book : awaitingVaultRefresh ? vaultAcknowledged.book : lorebook;
  const vaultRevision = awaitingVaultRefresh ? vaultAcknowledged : vaultDraft?.revision;
  const savedRevision = useMemo(() => vaultRevision ? vaultBodyRevision(vaultRevision)
    : displayedBase?.characterId && displayedBase.revision ? cardBodyRevision(displayedBase.characterId, {
      ...displayedBase.revision, lorebookBodyRevisions: displayedBase.lorebookBodyRevisions,
    }) : undefined,
  [vaultRevision, displayedBase]);
  const entryRemaps = vaultRevision?.entryIdentityRemaps ?? displayedBase?.entryIdentityRemaps;
  const replayEdits = useMemo(() => {
    if (!pendingEdits.length) return [];
    const savedRows = uniqueLorebookEntries(savedBook);
    return pendingEdits.map(({ edit, base }) => {
      const replay = entryRemaps?.length ? remapEmbeddedBookEdit(edit, entryRemaps) : edit;
      if (!savedRevision) return replay;
      const entries = replay.entries.flatMap(row => {
        const token = row.bodyChange?.token;
        const origin = row.bodyChange?.base ?? base;
        const saved = token && savedRows.get(row.id);
        if (!token || !origin || !saved || row.before.length !== 1 || !sameLorebookEntry(row.before[0], saved)
          || !hasCommittedBodyToken(origin, savedRevision, saved, token, entryRemaps)) return [row];
        const fields = row.fields.filter(({ field }) => field !== 'content');
        return fields.length ? [{ ...row, fields, bodyChange: undefined, bodyAcceptance: undefined, bodyDraft: undefined }] : [];
      });
      return { ...replay, entries };
    });
  }, [pendingEdits, entryRemaps, savedBook, savedRevision]);
  const guarded = embedded || !!vaultDraft;
  const optimisticBook = useMemo(() => guarded
    ? replayEdits.reduce((book, edit) => applyEmbeddedBookEdit(book, edit, optimisticEditOptions), savedBook)
    : standalone.draft, [guarded, replayEdits, savedBook, standalone.draft]);
  const draftLorebook = useMemo(() => normalizeCharacterBook(optimisticBook), [optimisticBook]);
  const draftBookRef = useRef(optimisticBook);
  draftBookRef.current = optimisticBook;

  const entries = draftLorebook.entries;
  const lostEntry = (draft: BufferedKeyDraft) => !draft.detached && (
    !entries.some(entry => entry.id === draft.entry.id)
    || (draft.origin.wasSaved && (!hasLorebookEntryGeneration(entries, draft.entry) || !hasLorebookEntryGeneration(savedBook?.entries, draft.entry)))
  );
  if (keyDrafts.some(lostEntry)) {
    setKeyDrafts(keyDrafts.map(draft => lostEntry(draft) ? { ...draft, detached: true } : draft));
  }
  useLayoutEffect(() => { keyDraftsRef.current = keyDrafts; }, [keyDrafts]);
  const matchingEntryIndex = useCallback((target: EntryActionTarget, current: LorebookEntry[]) => {
    if (target.base?.characterId !== displayedBase?.characterId || target.base?.revision?.createdAt !== displayedBase?.revision?.createdAt
      || target.vaultRevision?.id !== vaultRevision?.id || target.vaultRevision?.createdAt !== vaultRevision?.createdAt) return -1;
    const resolved = resolveLorebookEntryIdentity(target.entry, entryRemaps ?? []);
    if (!resolved || !hasLorebookEntryGeneration(current, resolved)
      || (target.wasSaved && !hasLorebookEntryGeneration(savedBook?.entries, resolved))) return -1;
    return current.findIndex(entry => sameLorebookEntry(entry, resolved));
  }, [displayedBase, entryRemaps, savedBook, vaultRevision]);
  if (confirmation && matchingEntryIndex(confirmation, entries) < 0) {
    setConfirmation(undefined);
    setConfirmationExpired(true);
  }
  const entriesRef = useRef(entries);
  useLayoutEffect(() => {
    entriesRef.current = entries;
  }, [entries]);
  const bookName = draftLorebook.name ?? '';
  const bookDescription = draftLorebook.description ?? '';
  const safeSelectedIndex = requestedEntryId === undefined ? 0 : Math.max(0, entries.findIndex(entry => entry.id === requestedEntryId));
  const selectedEntry = entries[safeSelectedIndex];
  const savedEntry = selectedEntry && savedBook?.entries.find(row => sameLorebookEntry(row, selectedEntry));
  const getBodyPath = useCallback((base: BodyRevision, row: LorebookEntry, wasSaved: boolean) =>
    savedRevision && savedEntry && hasLorebookEntryGeneration(savedBook?.entries, savedEntry)
      ? getCommittedBodyPath(base, row, savedRevision, savedEntry, wasSaved, entryRemaps) : undefined,
  [savedRevision, savedBook, savedEntry, entryRemaps]);
  const addedEntry = useMemo(() => selectedEntry && !savedEntry ? pendingAddedEntry(pendingEdits, selectedEntry) : undefined,
    [pendingEdits, savedEntry, selectedEntry]);
  const bodyBase = savedEntry ?? addedEntry?.row;
  const optimisticBodySteps = useMemo(() => bodyBase && selectedEntry && bodyDraftSteps(replayEdits, bodyBase, selectedEntry),
    [replayEdits, bodyBase, selectedEntry]);
  const matchesEntryCapture = useCallback((capture: EntryActionTarget) =>
    matchingEntryIndex(capture, entries) === safeSelectedIndex, [matchingEntryIndex, entries, safeSelectedIndex]);
  const selectedEntryId = selectedEntry?.id;
  const [previousSelectedEntryId, setPreviousSelectedEntryId] = useState(selectedEntryId);
  if (previousSelectedEntryId !== selectedEntryId) {
    setPreviousSelectedEntryId(selectedEntryId);
    setRequestedEntryId(selectedEntryId);
    setIsOptionsOpen(false);
  }
  if (isRecursionMapOpen && entries.length === 0) {
    setIsRecursionMapOpen(false);
  }

  useEffect(() => {
    if (!focusEntry) return;
    const index = entriesRef.current.findIndex((entry) => entry.id === focusEntry.id);
    if (index < 0) return;
    setRequestedEntryId(focusEntry.id);
    setIsMobileViewOpen(true);
  }, [focusEntry]);

  const handleOpenRecursionMap = useCallback(() => {
    if (entries.length === 0) return;
    flushLorebookDraft();
    setIsRecursionMapOpen(true);
  }, [entries.length]);

  const handleCloseRecursionMap = useCallback(() => {
    setIsRecursionMapOpen(false);
  }, []);

  // If the book is emptied while the map is open, drop the open flag so it
  // does not reappear when the next entry is added.
  const showRecursionMap = isRecursionMapOpen && entries.length > 0;

  const buildUpdatedLorebook = useCallback(
    (
      newEntries: LorebookEntry[],
      newName: string,
      newDesc: string,
      extras?: Partial<Pick<CharacterBook, 'scan_depth' | 'token_budget' | 'recursive_scanning'>>,
    ): CharacterBook => ({
      ...draftLorebook,
      name: newName,
      description: newDesc,
      entries: newEntries,
      ...extras,
    }),
    [draftLorebook],
  );

  const dismissVaultBodyConflict = vaultDraft?.dismissBodyConflict;
  const rememberBodyConflict = useCallback((error: unknown) => {
    if (error instanceof ManualBodyConflict && !dismissVaultBodyConflict) setBodyConflicts(conflicts => retainManualBodyConflict(conflicts, error));
  }, [dismissVaultBodyConflict]);

  const dismissBodyConflict = useCallback((conflict: ManualBodyConflict) => {
    if (dismissVaultBodyConflict) dismissVaultBodyConflict(conflict);
    else setBodyConflicts(conflicts => conflicts.filter(candidate => candidate !== conflict));
  }, [dismissVaultBodyConflict]);

  const submitEdit = useCallback((edit: EmbeddedBookEdit, base: EmbeddedDraftBase, save: () => void | Promise<Character | void>) => {
    draftBookRef.current = applyEmbeddedBookEdit(draftBookRef.current, edit, optimisticEditOptions);
    const pending = { edit, base: base.characterId && base.revision ? cardBodyRevision(base.characterId, base.revision) : undefined };
    setPendingEdits(edits => [...edits, pending]);
    const acknowledge = (committed: Character | void) => {
      if (committed) setAcknowledged(captureEmbeddedDraftBase(committed, undefined));
      setPendingEdits(edits => edits.filter(item => item !== pending));
    };
    void Promise.resolve(save()).then(acknowledge, error => {
      rememberBodyConflict(error);
      acknowledge(undefined);
    });
  }, [rememberBodyConflict]);

  const submitVaultEdit = useCallback((save: VaultBookEdit, edits: EmbeddedBookEdit[], drafts?: VaultKeyDraft[], resolvedBody?: ManualBodyConflict) => {
    if (!vaultDraft) return;
    for (const edit of edits) {
      draftBookRef.current = applyEmbeddedBookEdit(draftBookRef.current, edit, optimisticEditOptions);
    }
    const base = 'revision' in save ? vaultBodyRevision(save.revision) : undefined;
    const submitted = edits.map(edit => ({ edit, base }));
    setPendingEdits(pending => [...pending, ...submitted]);
    const settle = (committed?: VaultLorebook) => {
      if (committed) setVaultAcknowledged(committed);
      if (committed && resolvedBody) dismissBodyConflict(resolvedBody);
      setPendingEdits(pending => pending.filter(item => !submitted.includes(item)));
    };
    void vaultDraft.onSave(save, drafts).then(settle, error => {
      rememberBodyConflict(error);
      settle();
    });
  }, [dismissBodyConflict, rememberBodyConflict, vaultDraft]);

  const persistLorebook = useCallback((updated: CharacterBook, base = displayedBase, original = vaultRevision ? optimisticBook : draftBookRef.current,
    options?: Pick<EmbeddedBookEdit, 'confirmedEntry' | 'duplicate'> & { vaultRevision?: VaultBookRevision; optimisticRemap?: LorebookEntryIdentityRemap; bodyEdit?: EntryPatchCapture }) => {
    const revision = options?.vaultRevision ?? vaultRevision;
    const confirmedEntry = options?.confirmedEntry;
    const optimistic = (edit: EmbeddedBookEdit) => options?.optimisticRemap ? remapEmbeddedBookEdit(edit, [options.optimisticRemap]) : edit;
    const makeEdit = () => {
      const edit = diffEmbeddedBook(original, updated);
      if (!edit) return;
      if (confirmedEntry) edit.confirmedEntry = confirmedEntry;
      if (options?.duplicate) edit.duplicate = options.duplicate;
      const bodyEdit = options?.bodyEdit;
      const row = bodyEdit && edit.entries.find(row => row.id === bodyEdit.entry.id);
      if (row) {
        row.bodyAcceptance = bodyEdit?.bodyAcceptance;
        row.bodyDraft = bodyEdit?.bodyDraft;
      }
      if (row && bodyEdit?.bodyChanges) {
        row.bodyChange = { changes: bodyEdit.bodyChanges, token: bodyEdit.bodyToken ?? Symbol(), base: bodyEdit.bodyRevision };
      }
      return edit;
    };
    if (revision) {
      const change = makeEdit();
      if (change) submitVaultEdit({ revision, change }, [optimistic(change)], undefined, options?.bodyEdit?.resolvedBodyConflict);
      return;
    }
    if (!base?.revision) {
      draftBookRef.current = updated;
      setStandalone({ source: lorebook, draft: updated });
      void onChange?.(updated, base);
      return;
    }
    const edit = makeEdit();
    if (edit) submitEdit(optimistic(edit), base, () => onChange?.(updated, { ...base, edits: [edit] }));
  }, [displayedBase, lorebook, onChange, optimisticBook, submitEdit, submitVaultEdit, vaultRevision]);

  const handleEntryPersistUpdate = useCallback(
    (id: number, patch: Partial<LorebookEntry>, draft?: EmbeddedDraftBase, capture?: EntryPatchCapture) => {
      const current = draftBookRef.current;
      const original = current?.entries.some(entry => entry.id === id) ? current : draft?.book;
      if (!original) return;
      const guarded = draft?.revision || vaultRevision;
      if (capture && !guarded && !hasLorebookEntryGeneration(original.entries, capture.entry)) return;
      const before = capture && guarded
        ? { ...original, entries: original.entries.map(entry => entry.id === id ? capture.entry : entry) }
        : original;
      const updated = { ...before, entries: before.entries.map(entry => entry.id === id ? { ...entry, ...patch } : entry) };
      persistLorebook(updated, draft, before, {
        vaultRevision: capture?.vaultRevision, optimisticRemap: capture?.optimisticRemap, bodyEdit: patch.content !== undefined ? capture : undefined,
      });
    },
    [persistLorebook, vaultRevision],
  );

  const bodyConflict = (vaultDraft?.bodyConflicts ?? bodyConflicts).find(({ revision }) => savedRevision && revision.id === savedRevision.id
    && revision.kind === savedRevision.kind && revision.createdAt === savedRevision.createdAt);
  const resolveBodyConflict = (useDraft: boolean) => {
    if (!bodyConflict) return;
    const { current, draft, revision } = bodyConflict;
    if (!useDraft || !current || !vaultDraft || normalizeEditorText(current.content) === draft) dismissBodyConflict(bodyConflict);
    if (!useDraft || !current || normalizeEditorText(current.content) === draft) return;
    const before = normalizeEditorText(current.content);
    const bodyChanges = ChangeSet.of({ from: 0, to: before.length, insert: draft }, before.length);
    handleEntryPersistUpdate(current.id, { content: draft }, displayedBase, {
      entry: current, vaultRevision, bodyChanges, bodyRevision: revision,
      bodyDraft: { base: revision, row: current, wasSaved: true, queued: [], reviewRequired: true },
      resolvedBodyConflict: bodyConflict,
    });
  };

  const applyGeneratedKeys = useCallback((target: EntryActionTarget, keys: string[]) => {
    const original = draftBookRef.current;
    if (!original) return;
    const index = matchingEntryIndex(target, original.entries);
    if (index < 0) return;

    const { id, entryIdentity } = original.entries[index];
    const base = target.base;
    const owner = base?.characterId && base.revision ? { id: base.characterId, createdAt: base.revision.createdAt } : undefined;
    const generatedKeys = { entry: { id, entryIdentity }, keys, wasSaved: target.wasSaved, owner };
    const optimistic: EmbeddedBookEdit = {
      before: original, after: original, fields: [], entries: [], generatedKeys,
    };
    const updated = applyEmbeddedBookEdit(original, optimistic);
    if (!updated) return;
    optimistic.after = updated;
    const captured = { ...optimistic, generatedKeys: { ...generatedKeys, entry: target.entry } };
    if (target.vaultRevision) {
      submitVaultEdit({ revision: target.vaultRevision, change: captured }, [optimistic]);
    } else if (base?.revision) {
      submitEdit(optimistic, base, () => onChange?.(updated, { ...base, edits: [captured] }));
    } else if (updated !== original) {
      persistLorebook(updated);
    }
  }, [matchingEntryIndex, onChange, persistLorebook, submitEdit, submitVaultEdit]);
  const applyGeneratedKeysRef = useRef(applyGeneratedKeys);
  useLayoutEffect(() => { applyGeneratedKeysRef.current = applyGeneratedKeys; }, [applyGeneratedKeys]);
  const captureEntry = (entry: LorebookEntry, base = displayedBase): EntryActionTarget => ({
    entry, wasSaved: hasLorebookEntryGeneration(savedBook?.entries, entry), base, vaultRevision,
  });
  const beginKeyGeneration = (entry: LorebookEntry) => {
    const target = captureEntry(entry);
    return (keys: string[]) => applyGeneratedKeysRef.current(target, keys);
  };

  const updateKeyDrafts = (drafts: BufferedKeyDraft[]) => {
    keyDraftsRef.current = drafts;
    setKeyDrafts(drafts);
  };

  const changeKeyInput = (field: LorebookKeyField, text: string, entry: LorebookEntry) => {
    const drafts = keyDraftsRef.current;
    const attached = drafts.filter(draft => !draft.detached && sameLorebookEntry(draft.entry, entry));
    const pending = attached.find(draft => draft.field === field);
    const base = displayedBase?.revision ? { ...displayedBase, book: draftBookRef.current } : displayedBase;
    const wasSaved = guarded && hasLorebookEntryGeneration(savedBook?.entries, entry);
    const origin = attached[0]?.origin ?? { entry, base, wasSaved };
    const revision = vaultRevision && { id: vaultRevision.id, createdAt: vaultRevision.createdAt, updatedAt: vaultRevision.updatedAt };
    updateKeyDrafts(pending ? drafts.map(draft => draft === pending ? { ...draft, text } : draft) : [
      ...drafts, { entry, field, text, base, origin, vaultRevision: revision },
    ]);
  };

  const persistKeyDraft = useCallback((draft: BufferedKeyDraft) => {
    const { entry, field, base } = draft;
    const parsed = changedKeyList(draft);
    if (parsed) handleEntryPersistUpdate(entry.id, { [field]: parsed }, base, draft);
  }, [handleEntryPersistUpdate]);

  const persistKeyDrafts = useCallback((drafts: BufferedKeyDraft[]) => {
    if (vaultDraft) {
      const edits = drafts.flatMap(draft => {
        const keys = changedKeyList(draft);
        const { vaultRevision: revision, entry, field, text } = draft;
        return revision && keys ? [{ revision, entry, field, text, keys }] : [];
      });
      if (!edits.length) return;
      const book = draftBookRef.current;
      const optimisticEdits = book ? edits.flatMap(({ entry, field, keys }) => {
        const before = { ...book, entries: [entry] };
        const change = diffEmbeddedBook(before, { ...before, entries: [{ ...entry, [field]: keys }] });
        return change ? [change] : [];
      }) : [];
      submitVaultEdit({ keys: edits }, optimisticEdits, edits);
      return;
    }
    const detached = new Map<KeyDraftOrigin, LorebookEntry>();
    for (const draft of drafts) {
      if (!draft.detached) {
        persistKeyDraft(draft);
        continue;
      }
      const parsed = changedKeyList(draft);
      if (parsed) {
        const updated = detached.get(draft.origin) ?? draft.origin.entry;
        detached.set(draft.origin, { ...updated, [draft.field]: parsed });
      }
    }
    for (const [{ entry, base }, updated] of detached) {
      if (!base?.revision || !base.book) continue;
      const edit = restoreDetachedEmbeddedEntry(base.book, entry, updated);
      void Promise.resolve(onChange?.(edit.after, { ...base, edits: [edit] })).catch(() => {});
    }
  }, [onChange, persistKeyDraft, submitVaultEdit, vaultDraft]);

  const flushKey = (entry: LorebookEntry, field: LorebookKeyField) => {
    const drafts = keyDraftsRef.current;
    const pending = drafts.filter(draft => draft.entry.id === entry.id && draft.field === field);
    const attached = pending.find(draft => !draft.detached && sameLorebookEntry(draft.entry, entry))
      ?? pending.find(draft => !draft.detached);
    const origins = new Set(pending.filter(draft => draft.detached).map(draft => draft.origin));
    const flushing = drafts.filter(draft => draft === attached || (draft.detached && origins.has(draft.origin)));
    if (!flushing.length) return;
    updateKeyDrafts(drafts.filter(draft => !flushing.includes(draft)));
    persistKeyDrafts(flushing);
  };

  useEffect(() => registerLorebookDraftFlush(() => {
    detailFlushRef.current?.();
    const drafts = keyDraftsRef.current;
    if (!drafts.length) return;
    updateKeyDrafts([]);
    persistKeyDrafts(drafts);
  }), [persistKeyDrafts]);

  const handleDeleteBook = (decision: EmbeddedDraftBase) => {
    if (!deleteDraft) return;
    const edit = diffEmbeddedBook(decision.book, undefined);
    if (edit) submitEdit(edit, decision, () => deleteDraft.save(decision));
    else void deleteDraft.save(decision);
  };

  const handleAddEntry = useCallback(() => {
    const newEntry = identifyLorebookEntry(createBlankLorebookEntry(nextAvailableEntryId(entries)));
    const newEntries = [...entries, newEntry];
    persistLorebook(buildUpdatedLorebook(newEntries, bookName, bookDescription));
    setRequestedEntryId(newEntry.id);
    setIsMobileViewOpen(true);
  }, [entries, bookName, bookDescription, buildUpdatedLorebook, persistLorebook]);

  const openEntryConfirmation = useCallback((action: EntryConfirmation['action'], index: number) => {
    const entry = entries[index];
    if (!entry) return;
    setConfirmationExpired(false);
    setConfirmation({ action, entry, wasSaved: hasLorebookEntryGeneration(savedBook?.entries, entry), base: displayedBase, vaultRevision });
  }, [entries, savedBook, displayedBase, vaultRevision]);
  const handleDuplicateEntry = useCallback((index: number) => openEntryConfirmation('duplicate', index), [openEntryConfirmation]);
  const handleDeleteEntry = useCallback((index: number) => openEntryConfirmation('delete', index), [openEntryConfirmation]);

  const confirmEntryAction = () => {
    if (!confirmation) return;
    setConfirmation(undefined);
    const original = draftBookRef.current;
    const current = original?.entries ?? [];
    const index = matchingEntryIndex(confirmation, current);
    if (!original || index < 0) {
      setConfirmationExpired(true);
      return;
    }
    const entry = current[index];
    const entries = [...current];
    let duplicate: EmbeddedBookEdit['duplicate'];
    if (confirmation.action === 'delete') {
      entries.splice(index, 1);
      if (selectedEntryId === entry.id) setRequestedEntryId(entries[Math.min(index, entries.length - 1)]?.id);
    } else {
      const id = nextAvailableEntryId(current);
      const savedSource = savedBook?.entries.find(row => sameLorebookEntry(row, entry));
      const addedSource = !savedSource ? pendingAddedEntry(pendingEdits, entry) : undefined;
      const sourceBase = savedSource ?? addedSource?.row;
      const sourceRevision = addedSource?.base ?? savedRevision;
      const queued = sourceBase && bodyDraftSteps(replayEdits, sourceBase, entry);
      duplicate = { id, draft: sourceRevision && sourceBase && queued?.length !== 0
        ? { base: sourceRevision, row: sourceBase, wasSaved: !!savedSource, queued } : undefined };
      entries.splice(index + 1, 0, identifyLorebookEntry({
        ...entry, id, keys: [...(entry.keys || [])],
        secondary_keys: entry.secondary_keys ? [...entry.secondary_keys] : undefined,
        extensions: { ...entry.extensions },
      }));
      setRequestedEntryId(id);
      setIsMobileViewOpen(true);
    }
    const { id, entryIdentity } = confirmation.entry;
    persistLorebook({ ...original, entries }, confirmation.base, original, {
      confirmedEntry: { id, entryIdentity }, duplicate, vaultRevision: confirmation.vaultRevision,
    });
  };

  const filteredEntries = useMemo(() => {
    const sorted = [...entries].sort((a, b) => a.id - b.id);
    if (!searchQuery.trim()) return sorted;
    const query = searchQuery.toLowerCase();
    return sorted.filter(
      (entry) =>
        (entry.name?.toLowerCase() || '').includes(query) ||
        (entry.comment?.toLowerCase() || '').includes(query) ||
        (entry.content?.toLowerCase() || '').includes(query) ||
        entry.keys.some((key) => key.toLowerCase().includes(query)),
    );
  }, [entries, searchQuery]);

  const entryIndexById = useMemo(() => {
    const indexById = new Map<number, number>();
    entries.forEach((entry, index) => {
      indexById.set(entry.id, index);
    });
    return indexById;
  }, [entries]);

  // Rows get stable handlers that call the latest logic, so a content save only re-renders the edited row.
  const rowActionsRef = useRef<Record<'remove' | 'duplicate' | 'toggleContext', (index: number) => void> | null>(null);
  useLayoutEffect(() => {
    rowActionsRef.current = {
      remove: handleDeleteEntry,
      duplicate: handleDuplicateEntry,
      toggleContext: (index) => {
        const entry = entries[index];
        if (!entry) return;
        const newEntries = [...entries];
        newEntries[index] = {
          ...entry,
          extensions: { ...entry.extensions, context_enabled: !isEntryContextEnabled(entry) },
        };
        persistLorebook(buildUpdatedLorebook(newEntries, bookName, bookDescription));
      },
    };
  }, [bookDescription, bookName, buildUpdatedLorebook, entries, handleDeleteEntry, handleDuplicateEntry, persistLorebook]);
  const rowHandlers = useMemo(() => {
    const indexOf = (id: number) => entriesRef.current.findIndex((entry) => entry.id === id);
    return {
      onSelect: (id: number) => {
        const index = indexOf(id);
        if (index < 0) return;
        setRequestedEntryId(id);
        setIsMobileViewOpen(true);
      },
      onDelete: (id: number) => rowActionsRef.current?.remove(indexOf(id)),
      onDuplicate: (id: number) => rowActionsRef.current?.duplicate(indexOf(id)),
      onToggleContext: (id: number) => rowActionsRef.current?.toggleContext(indexOf(id)),
    };
  }, []);

  const handleUpdateRecursionFlags = useCallback(
    (
      ids: number[],
      patch: Parameters<typeof applyEntryFlagPatch>[2],
    ) => {
      const newEntries = applyEntryFlagPatch(entries, ids, patch);
      persistLorebook(buildUpdatedLorebook(newEntries, bookName, bookDescription));
    },
        [entries, bookName, bookDescription, buildUpdatedLorebook, persistLorebook],
  );

  const handlePatchRecursionEntry = useCallback(
    (id: number, patch: RecursionEntryPatch) => {
      handleUpdateRecursionFlags([id], patch);
    },
    [handleUpdateRecursionFlags],
  );
  const contentTokens = useMemo(() => entries.map((entry) => estimateTokens(entry.content)), [entries]);
  const selectedEntryTokenCount = selectedEntry ? (contentTokens[safeSelectedIndex] ?? 0) : null;

  const customContextTokens =
    customContext?.meta.enabled && customContext.meta.charLength > 0
      ? estimateCustomContextTokensFromCharLength(customContext.meta.charLength)
      : 0;

  const contextSummary = useMemo(
    () =>
      computeContextUsage(
        entries,
        draftLorebook.token_budget,
        samplerSettings.contextLength,
        customContextTokens,
      ),
    [entries, draftLorebook.token_budget, samplerSettings.contextLength, customContextTokens],
  );

  // Only build the full graph while the map is open; glance stats rebuild in detail.
  const recursionGraph = useMemo(
    () => (showRecursionMap ? buildRecursionGraph(entries) : null),
    [entries, showRecursionMap],
  );

  const handleEnableAllContext = useCallback(() => {
    const newEntries = entries.map((entry) => ({
      ...entry,
      extensions: { ...entry.extensions, context_enabled: true },
    }));
    persistLorebook(buildUpdatedLorebook(newEntries, bookName, bookDescription));
  }, [entries, bookName, bookDescription, buildUpdatedLorebook, persistLorebook]);

  const handleDisableAllContext = useCallback(() => {
    const newEntries = entries.map((entry) => ({
      ...entry,
      extensions: { ...entry.extensions, context_enabled: false },
    }));
    persistLorebook(buildUpdatedLorebook(newEntries, bookName, bookDescription));
  }, [entries, bookName, bookDescription, buildUpdatedLorebook, persistLorebook]);

  const canExport = entries.length > 0 || !!(vaultDraft && onExport);
  const handleExport = useCallback(() => {
    if (!canExport) return;
    if (onExport) {
      void onExport();
      return;
    }

    const exportData = convertToSTLorebook(draftLorebook);
    const blob = new Blob([JSON.stringify(exportData)], { type: 'application/json' });
    const name = bookName.trim() ? bookName : `${characterName || 'character'}'s Lorebook`;
    downloadBlob(blob, formatDownloadFilename(name, '.json', 'lorebook'));
  }, [draftLorebook, bookName, characterName, canExport, onExport]);

  const usageColorClass =
    contextSummary.status === 'good'
      ? 'text-success'
      : contextSummary.status === 'warning'
        ? 'text-warning'
        : 'text-danger';
  const usageBarClass =
    contextSummary.status === 'good'
      ? 'bg-success'
      : contextSummary.status === 'warning'
        ? 'bg-yellow-500'
        : 'bg-danger';

  const editor = (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {bodyConflict && (
        <section className="shrink-0 space-y-2 border-b border-danger/40 bg-danger-soft p-3 text-sm">
          <p role="alert">{t(bodyConflict.message)}</p>
          {bodyConflict.current && (
            <textarea readOnly rows={2} aria-label={t('Saved lorebook body')} value={bodyConflict.current.content}
              className="w-full rounded-md border border-border bg-surface p-2" />
          )}
          <textarea readOnly rows={2} aria-label={t('Unsaved lorebook body')} value={bodyConflict.draft}
            className="w-full rounded-md border border-border bg-surface p-2" />
          <div className="flex flex-wrap gap-2">
            <button type="button" className="rounded-md border border-border px-3 py-1" onClick={() => resolveBodyConflict(false)}>
              {t('Keep saved body')}
            </button>
            {bodyConflict.current && (
              <button type="button" className="rounded-md border border-border px-3 py-1" onClick={() => resolveBodyConflict(true)}>
                {t('Use draft body')}
              </button>
            )}
          </div>
        </section>
      )}
      <div className="flex min-h-0 flex-1 overflow-hidden md:flex-row">
      <div
        className={`
          flex min-h-0 w-full flex-col overflow-hidden border-border bg-muted/40
          md:w-72 md:shrink-0 md:border-r
          ${isMobileViewOpen ? 'hidden md:flex' : 'flex flex-1 md:flex-none'}
        `}
      >
        <div className="shrink-0 border-b border-border">
          <div className="flex items-center gap-1.5 px-3 py-2">
            <button
              type="button"
              onClick={() => setIsBookSettingsOpen(!isBookSettingsOpen)}
              className="flex min-w-0 flex-1 items-center justify-between py-1 text-sm font-medium text-fg-muted transition-colors hover:text-fg touch-manipulation"
            >
              <div className="flex min-w-0 items-center gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface">
                  <Settings className="h-4 w-4" />
                </div>
                <div className="min-w-0 text-left">
                  <p className="text-sm font-semibold text-fg">{t('Lorebook')}</p>
                  <p className="text-xs font-normal text-fg-muted">
                    {entries.length} entr{entries.length === 1 ? 'y' : 'ies'}
                    {isBookSettingsOpen ? '' : t(' · Settings')}
                  </p>
                </div>
              </div>
              {isBookSettingsOpen ? (
                <ChevronUp className="h-4 w-4 shrink-0" />
              ) : (
                <ChevronDown className="h-4 w-4 shrink-0" />
              )}
            </button>
            {attachment ? (
              <div className="shrink-0 md:hidden">
                <LorebookAttachmentButton />
              </div>
            ) : null}
          </div>

          {isBookSettingsOpen && (
            <div className="max-h-[min(40vh,16rem)] space-y-3 overflow-y-auto overscroll-contain px-3 pb-3 [-webkit-overflow-scrolling:touch]">
              <div>
                <label className="mb-1 block text-xs font-medium text-fg-muted">{t('Book Name')}</label>
                <input
                  type="text"
                  value={bookName}
                  onChange={(e) =>
                    persistLorebook(buildUpdatedLorebook(entries, e.target.value, bookDescription))
                  }
                  placeholder={t('Character Lorebook')}
                  className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-xs text-fg placeholder:text-fg-subtle outline-none focus:ring-2 focus:ring-accent/20"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-fg-muted">{t('Description')}</label>
                <input
                  type="text"
                  value={bookDescription}
                  onChange={(e) =>
                    persistLorebook(buildUpdatedLorebook(entries, bookName, e.target.value))
                  }
                  placeholder={t('Brief description')}
                  className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-xs text-fg placeholder:text-fg-subtle outline-none focus:ring-2 focus:ring-accent/20"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <FieldLabel
                    help={FIELD_HELP.scanDepth}
                    className="mb-1 flex items-center gap-1 text-xs font-medium normal-case tracking-normal text-fg-muted"
                  >
                    {t('Scan Depth')}
                  </FieldLabel>
                  <input
                    type="number"
                    min={0}
                    value={draftLorebook.scan_depth ?? ''}
                    onChange={(e) => {
                      const num = parseInt(e.target.value, 10);
                      persistLorebook(
                        buildUpdatedLorebook(entries, bookName, bookDescription, {
                          scan_depth: Number.isNaN(num) ? undefined : num,
                        }),
                      );
                    }}
                    placeholder="-"
                    className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-xs text-fg placeholder:text-fg-subtle outline-none focus:ring-2 focus:ring-accent/20"
                  />
                </div>
                <div>
                  <FieldLabel
                    help={FIELD_HELP.tokenBudget}
                    className="mb-1 flex items-center gap-1 text-xs font-medium normal-case tracking-normal text-fg-muted"
                  >
                    {t('Token Budget')}
                  </FieldLabel>
                  <input
                    type="number"
                    min={0}
                    value={draftLorebook.token_budget ?? ''}
                    onChange={(e) => {
                      const num = parseInt(e.target.value, 10);
                      persistLorebook(
                        buildUpdatedLorebook(entries, bookName, bookDescription, {
                          token_budget: Number.isNaN(num) ? undefined : num,
                        }),
                      );
                    }}
                    placeholder="-"
                    className="w-full rounded-lg border border-border bg-surface px-2.5 py-2 text-xs text-fg placeholder:text-fg-subtle outline-none focus:ring-2 focus:ring-accent/20"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-fg-muted">
                  <input
                    type="checkbox"
                    checked={draftLorebook.recursive_scanning ?? false}
                    onChange={(e) =>
                      persistLorebook(
                        buildUpdatedLorebook(entries, bookName, bookDescription, {
                          recursive_scanning: e.target.checked,
                        }),
                      )
                    }
                    className="h-3.5 w-3.5 rounded border-border-strong text-accent focus:ring-accent"
                  />
                  {t('Recursive scanning')}
                  <FieldInfoTip
                    text={FIELD_HELP.recursiveScanning}
                    label={t('About Recursive scanning')}
                  />
                </label>
                {entries.length > 0 && (
                  <button
                    type="button"
                    onClick={() => handleOpenRecursionMap()}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-2 py-1 text-[11px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg touch-manipulation"
                    title={t('Open whole-book recursion map')}
                  >
                    <GitFork className="h-3.5 w-3.5" />
                    {t('Map')}
                  </button>
                )}
              </div>
              {deleteDraft && (
                <div className="border-t border-border pt-2">
                  <DeleteEmbeddedLorebookButton
                    prepare={deleteDraft.prepare}
                    onDelete={handleDeleteBook}
                  />
                </div>
              )}
            </div>
          )}
        </div>

        {(entries.length > 0 || customContext) && (
          <div className="shrink-0 space-y-1.5 border-b border-border px-3 py-2">
            {entries.length > 0 && (
              <>
                <div className="relative">
                  <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-subtle" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder={t('Search {length} entries...', { length: entries.length })}
                    className="w-full rounded-lg border border-border bg-surface py-2 pl-8 pr-7 text-xs text-fg placeholder:text-fg-subtle outline-none focus:ring-2 focus:ring-accent/20"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery('')}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-subtle hover:text-fg"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                {searchQuery && (
                  <p className="text-[11px] text-fg-muted">
                    {filteredEntries.length}{' '}{t('of')}{' '}{entries.length}{' '}{t('entries')}
                  </p>
                )}
              </>
            )}
            <div className="space-y-1.5 rounded-lg border border-border/80 bg-surface/80 px-2.5 py-1.5">
              {entries.length > 0 && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1">
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">
                        {t('AI context')}
                      </p>
                      <FieldInfoTip text={FIELD_HELP.aiContext} label={t('About AI context')} />
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={handleEnableAllContext}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-fg-muted transition-colors hover:bg-hover hover:text-fg touch-manipulation"
                        title={t('Include all entries in AI context')}
                      >
                        <Eye className="h-3.5 w-3.5" />
                        {t('All')}
                      </button>
                      <button
                        type="button"
                        onClick={handleDisableAllContext}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-fg-muted transition-colors hover:bg-hover hover:text-fg touch-manipulation"
                        title={t('Exclude all entries from AI context')}
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                        {t('None')}
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="text-fg-muted">
                        {contextSummary.included}{' '}{t('of')}{' '}{entries.length}{' '}{t('entries')}
                        {customContextTokens > 0 ? t(' + custom') : ''}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <span className={`font-medium tabular-nums ${usageColorClass}`}>
                          {contextSummary.tokens.toLocaleString()} /{' '}
                          {contextSummary.limit.toLocaleString()}
                        </span>
                        <FieldInfoTip
                          side="left"
                          label={t('About token usage')}
                          text={`Token estimate uses bytes ÷ ${BYTES_PER_TOKEN} (rounded up) for included entries${customContext ? ' and custom context' : ''}. Limit uses the book token budget when set, otherwise sampler context length.`}
                        />
                        {contextSummary.status === 'danger' && (
                          <span className="flex items-center text-danger" title={t('Near or over limit')}>
                            <AlertCircle className="h-3.5 w-3.5" />
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-hover">
                      <div
                        className={`h-full transition-all duration-300 ${usageBarClass}`}
                        style={{ width: `${contextSummary.percentage}%` }}
                      />
                    </div>
                  </div>
                </>
              )}
              {customContext && (
                <div className={entries.length > 0 ? 'border-t border-border/60 pt-1.5' : ''}>
                  <CustomContextBlock
                    key={customContext.ownerId}
                    ownerId={customContext.ownerId}
                    owner="lorebook"
                    meta={customContext.meta}
                    contextLength={contextSummary.limit}
                    onSetEnabled={customContext.onSetEnabled}
                    onSave={customContext.onSave}
                    onClear={customContext.onClear}
                    density="compact"
                  />
                </div>
              )}
            </div>
          </div>
        )}

        <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto p-2.5">
          {entries.length === 0 ? (
            <div className="flex h-full min-h-40 flex-col items-center justify-center px-4 py-10 text-center text-fg-subtle">
              <Book className="mb-3 h-10 w-10 opacity-40" />
              <p className="text-sm font-medium text-fg-muted">{t('No entries yet')}</p>
              <p className="mt-1 text-xs">{t('Add lore entries to build this book.')}</p>
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="flex h-full min-h-32 flex-col items-center justify-center px-4 py-10 text-center text-fg-subtle">
              <Search className="mb-3 h-10 w-10 opacity-40" />
              <p className="text-sm font-medium text-fg-muted">{t('No entries match')}</p>
              <p className="mt-1 text-xs">{t('Try a different search term.')}</p>
            </div>
          ) : (
            filteredEntries.map((entry) => {
              const originalIndex = entryIndexById.get(entry.id) ?? 0;
              return (
                <MemoizedLorebookEntryListItem
                  key={entry.id}
                  entry={entry}
                  index={originalIndex}
                  tokenCount={contentTokens[originalIndex] ?? 0}
                  isSelected={originalIndex === safeSelectedIndex}
                  isContextEnabled={isEntryContextEnabled(entry)}
                  onSelect={rowHandlers.onSelect}
                  onDelete={rowHandlers.onDelete}
                  onDuplicate={rowHandlers.onDuplicate}
                  onToggleContext={rowHandlers.onToggleContext}
                />
              );
            })
          )}
        </div>

        <div className="shrink-0 border-t border-border p-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleExport}
              disabled={!canExport}
              className="inline-flex min-h-10 items-center justify-center gap-1.5 rounded-xl border border-border bg-surface px-2.5 py-2 text-sm font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 touch-manipulation"
              title={t('Export lorebook to JSON file')}
            >
              <Download className="h-4 w-4" />
              <span className="hidden sm:inline">{t('Export')}</span>
            </button>
            <button
              type="button"
              onClick={handleAddEntry}
              className="inline-flex min-h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-dashed border-border-strong bg-surface px-2.5 py-2 text-sm font-medium text-fg-muted transition-colors hover:border-accent/50 hover:bg-accent-soft hover:text-accent touch-manipulation"
            >
              <Plus className="h-4 w-4" />
              <span className="hidden sm:inline">{t('New Entry')}</span>
              <span className="sm:hidden">{t('New')}</span>
            </button>
          </div>
        </div>
      </div>

      <div
        className={`
          min-h-0 min-w-0 flex-1 overflow-hidden bg-surface
          ${!isMobileViewOpen ? 'hidden md:flex md:flex-col' : 'flex flex-col'}
        `}
      >
        {selectedEntry ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="mb-0 flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2.5 sm:px-4 md:px-6 kb-open:py-1">
              <button
                type="button"
                onClick={() => setIsMobileViewOpen(false)}
                className="inline-flex items-center justify-center rounded-lg p-2 text-fg-muted transition-colors hover:bg-hover hover:text-fg md:hidden touch-manipulation"
                aria-label={t('Back to entry list')}
                title={t('Back to entry list')}
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <div className="min-w-0 flex-1 md:block">
                <input
                  type="text"
                  value={selectedEntry.comment || ''}
                  onChange={(e) =>
                    handleEntryPersistUpdate(selectedEntry.id, { comment: e.target.value })
                  }
                  placeholder={selectedEntry.name || t('Entry #{id}', { id: selectedEntry.id })}
                  aria-label={t('Entry title')}
                  className="w-full min-w-0 truncate bg-transparent text-sm font-semibold text-fg outline-none placeholder:text-fg-subtle focus:ring-0"
                />
                {selectedEntryTokenCount !== null && (
                  <p className="text-xs text-fg-muted kb-open:hidden">
                    {selectedEntryTokenCount.toLocaleString()}{' '}{t('tokens')}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1 md:gap-1.5">
                {attachment ? <LorebookAttachmentButton /> : null}
                <button
                  type="button"
                  onClick={() => setIsOptionsOpen((open) => !open)}
                  className={`inline-flex items-center justify-center gap-0 rounded-lg border p-2 text-xs font-medium transition-colors touch-manipulation md:gap-1.5 md:px-2.5 md:py-1.5 ${
                    isOptionsOpen
                      ? 'border-accent bg-accent text-accent-fg'
                      : 'border-border text-fg-muted hover:bg-hover hover:text-fg'
                  }`}
                  aria-expanded={isOptionsOpen}
                  aria-controls="lorebook-entry-options"
                  aria-label={t('Entry options')}
                  title={t('Entry options')}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  <span className="hidden md:inline">{t('Options')}</span>
                  {!isOptionsOpen && hasNonDefaultOptions(selectedEntry) ? (
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-accent"
                      aria-label={t('Non-default options')}
                    />
                  ) : null}
                </button>
                <button
                  type="button"
                  onClick={() => handleDuplicateEntry(safeSelectedIndex)}
                  className="inline-flex shrink-0 items-center justify-center gap-0 rounded-lg border p-2 text-xs font-medium text-fg-muted transition-colors hover:border-accent/40 hover:bg-accent-soft hover:text-accent touch-manipulation md:gap-1.5 md:px-2.5 md:py-1.5"
                  aria-label={t('Duplicate entry')}
                  title={t('Duplicate entry')}
                >
                  <Copy className="h-3.5 w-3.5" />
                  <span className="hidden md:inline">{t('Duplicate')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteEntry(safeSelectedIndex)}
                  className="inline-flex shrink-0 items-center justify-center gap-0 rounded-lg border p-2 text-xs font-medium text-fg-muted transition-colors hover:border-danger/40 hover:bg-danger-soft hover:text-danger touch-manipulation md:gap-1.5 md:px-2.5 md:py-1.5"
                  aria-label={t('Delete entry')}
                  title={t('Delete entry')}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span className="hidden md:inline">{t('Delete')}</span>
                </button>
              </div>
            </div>
            <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden px-3 py-2 sm:px-4 md:px-6 md:py-3 kb-open:px-1 kb-open:py-1">
              <LorebookEntryDetail
                key={selectedEntry.id}
                entry={selectedEntry}
                savedEntry={guarded ? savedEntry : undefined}
                addedEntry={addedEntry}
                savedRevision={savedRevision}
                getBodyPath={getBodyPath}
                optimisticBodySteps={optimisticBodySteps}
                focusEditorNonce={focusEntry?.focusEditor && focusEntry.id === selectedEntry.id ? focusEntry.nonce : undefined}
                allEntries={entries}
                onPersistUpdate={handleEntryPersistUpdate}
                captureEntry={captureEntry}
                matchesEntryCapture={matchesEntryCapture}
                beginKeyGeneration={beginKeyGeneration}
                draftBase={guarded ? { ...displayedBase, attachment: displayedBase?.attachment, book: optimisticBook } : displayedBase}
                draftFlushRef={detailFlushRef}
                keyInputs={Object.fromEntries(keyDrafts.filter(draft => !draft.detached && sameLorebookEntry(draft.entry, selectedEntry))
                  .map(draft => [draft.field, draft.text]))}
                onKeyChange={changeKeyInput}
                onKeyBlur={(field) => flushKey(selectedEntry, field)}
                onOpenRecursionMap={() => handleOpenRecursionMap()}
                aiConfig={aiConfig}
                samplerSettings={samplerSettings}
                promptSettings={promptSettings}
                promptModels={promptModels}
                getContextContent={getContextContent}
                contextSectionIds={contextSectionIds}
                setSelectedText={setSelectedText}
                fontSize={fontSize}
                onFontSizeChange={onFontSizeChange}
                spellcheck={spellcheck}
                markdownImageOpenLinks={markdownImageOpenLinks}
                roleplayHighlight={roleplayHighlight}
                isOptionsOpen={isOptionsOpen}
                onOptionsOpenChange={setIsOptionsOpen}
              />
            </div>
          </div>
        ) : (
          <div className="flex h-full min-h-0 flex-col">
            {attachment ? (
              <div className="flex shrink-0 justify-end border-b border-border px-3 py-2.5 sm:px-4 md:px-6">
                <LorebookAttachmentButton />
              </div>
            ) : null}
            <div className="flex min-h-0 flex-1 items-center justify-center text-fg-subtle">
              <div className="px-6 text-center">
                <Book className="mx-auto mb-3 h-12 w-12 opacity-40" />
                <p className="text-sm font-medium text-fg-muted">{t('Select an entry to edit')}</p>
                <p className="mt-1 text-xs">{t('Or create a new one to get started')}</p>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>

      {showRecursionMap && recursionGraph && (
        <RecursionMapModal
          focusEntry={selectedEntry ?? null}
          entries={entries}
          graph={recursionGraph}
          bookRecursiveScanning={draftLorebook.recursive_scanning}
          onClose={handleCloseRecursionMap}
          onUpdateEntries={handleUpdateRecursionFlags}
          onPatchEntry={handlePatchRecursionEntry}
        />
      )}

      {confirmationExpired && (
        <p role="status" className="px-3 py-2 text-sm text-fg-muted">
          {t('The lorebook entry changed. Open the action again to confirm.')}
        </p>
      )}
      <ConfirmDeleteDialog
        open={confirmation?.action === 'delete'}
        title={t('Delete lorebook entry?')}
        message={
          (() => {
            const pending = confirmation?.entry;
            return pending
              ? `“${pending.comment || pending.name || `Entry ${pending.id}`}” will be removed immediately. This cannot be undone.`
              : 'This entry will be removed immediately. This cannot be undone.';
          })()
        }
        onConfirm={confirmEntryAction}
        onCancel={() => setConfirmation(undefined)}
      />
      <ConfirmDialog
        open={confirmation?.action === 'duplicate'}
        title={t('Duplicate lorebook entry?')}
        message={
          (() => {
            const pending = confirmation?.entry;
            const nextId = nextAvailableEntryId(entries);
            return pending
              ? `A copy of “${pending.comment || pending.name || `Entry ${pending.id}`}” will be created as entry #${nextId}.`
              : 'A copy will be created with the next available entry ID.';
          })()
        }
        confirmLabel={t('Duplicate')}
        onConfirm={confirmEntryAction}
        onCancel={() => setConfirmation(undefined)}
      />
    </div>
  );

  if (!attachment) return editor;

  return (
    <LorebookAttachmentProvider
      characterId={attachment.characterId}
      embeddedBook={attachment.embeddedBook}
      onCopyIntoEmbedded={attachment.onCopyIntoEmbedded}
      closeSignal={isOptionsOpen}
      onMenuOpen={() => setIsOptionsOpen(false)}
    >
      {editor}
    </LorebookAttachmentProvider>
  );
}

export default LorebookEditor;
