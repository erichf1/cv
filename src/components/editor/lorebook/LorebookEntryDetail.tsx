import React, { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChangeSet } from '@codemirror/state';
import { GitFork, Sparkles, Square, X } from 'lucide-react';
import { AIService } from '../../../services/AIService';
import { buildLorebookKeyInstruction } from '../../../services/cardLanguagePrompts';
import { resolveConfigForOperation } from '../../../services/resolveOperationConfig';
import { getEntryOrder } from '../../../services/LorebookConverter';
import type { EmbeddedDraftBase } from '../../../services/LorebookAttachmentService';
import { matchingBodyDraftPrefix, rebaseBodyChanges, sameBodyRevision, type BodyAcceptance, type BodyDraftStep, type BodyRevision, type ManualBodyDraft } from '../../../services/lorebookBodyChanges';
import { useAIEditor } from '../../../hooks';
import type { UseAIEditorReturn } from '../../../hooks/useAIEditor';
import { changesOverlapRange, editorText, normalizeEditorText, snapshotPreservesSelection, verifiedSnapshotChanges, type EditorExternalChange, type EditorSelectionRange } from '../../../editor/externalSync';
import type {
  LorebookDepthRole,
  LorebookEntry,
  LorebookPosition,
  LorebookSelectiveLogic,
} from '../../../db/characterTypes';
import {
  DEPTH_ROLE_OPTIONS,
  FIELD_CLASS,
  POSITION_OPTIONS,
  SELECTIVE_LOGIC_OPTIONS,
} from './constants';
import { FIELD_HELP } from './fieldHelp';
import { FieldInfoTip, FieldLabel } from './FieldInfoTip';
import {
  buildRecursionGraph,
  getEgoStats,
  mergeEntryDraft,
} from './recursionGraph';
import type { EntryActionTarget, LorebookEntryDetailProps } from './types';
import { ToggleChip } from './ToggleChip';
import { NumberField, type NumberFieldHandle } from './NumberField';
import { useLocale } from '../../../i18n';

interface PendingContent extends EntryActionTarget {
  content: string;
  changes?: ChangeSet;
  bodyRevision?: BodyRevision;
  bodyAcceptance?: BodyAcceptance;
  bodyDraft?: ManualBodyDraft;
  conflicted?: boolean;
}

interface BodyView {
  body: string;
  saved: string;
  row?: LorebookEntry;
  revision?: BodyRevision;
  steps?: readonly BodyDraftStep[];
  wasSaved?: boolean;
}

function combineChanges(steps: readonly { changes: ChangeSet }[], length: number): ChangeSet {
  return steps.reduce((combined, step) => combined.compose(step.changes), ChangeSet.empty(length));
}

function mapRange({ from, to }: EditorSelectionRange, changes: ChangeSet): EditorSelectionRange {
  const start = changes.mapPos(from, 1);
  return { from: start, to: Math.max(start, changes.mapPos(to, -1)) };
}

function mapSelectionCheck(check: EditorExternalChange['preservesSelection'], rollback: ChangeSet) {
  if (!check) return;
  return (from: number, to: number) => {
    const range = mapRange({ from, to }, rollback);
    return check(range.from, range.to);
  };
}

function syncBody(
  previous: BodyView, next: BodyView, getBodyPath?: LorebookEntryDetailProps['getBodyPath'],
  selection?: EditorSelectionRange,
): EditorExternalChange | undefined {
  const path = previous.row && previous.revision && getBodyPath?.(previous.revision, previous.row, !!previous.wasSaved);
  if (path === null) return { before: previous.body, changes: null };
  const acknowledged = path && previous.steps ? matchingBodyDraftPrefix(previous.steps, path) : 0;
  const oldSaved = acknowledged ? combineChanges(previous.steps!.slice(0, acknowledged), previous.saved.length)
    .apply(editorText(previous.saved)).toString() : previous.saved;
  const oldSteps = previous.steps?.slice(acknowledged);
  const remaining = path?.slice(acknowledged) ?? [{ before: oldSaved, after: next.saved }];

  if (oldSaved === next.saved && (!path || !remaining.length)) {
    if (previous.body === next.body) return;
    // Both views can share already-applied local steps while a write settles.
    if (oldSteps && next.steps) {
      const common = matchingBodyDraftPrefix(oldSteps, next.steps);
      const base = combineChanges(oldSteps.slice(0, common), oldSaved.length).apply(editorText(oldSaved));
      const rollback = combineChanges(oldSteps.slice(common), base.length).invert(base);
      return { before: previous.body, changes: rollback.compose(combineChanges(next.steps.slice(common), base.length)) };
    }
    const changes = verifiedSnapshotChanges(previous.body, next.body, selection);
    return { before: previous.body, changes, preservesSelection: changes
      ? (from, to) => snapshotPreservesSelection(previous.body, changes, from, to) : undefined };
  }

  const oldOverlay = oldSteps ? combineChanges(oldSteps, oldSaved.length) : verifiedSnapshotChanges(oldSaved, previous.body);
  const newOverlay = next.steps ? combineChanges(next.steps, next.saved.length) : verifiedSnapshotChanges(next.saved, next.body);
  if (!oldOverlay || !newOverlay) return { before: previous.body, changes: null };
  const rollback = oldOverlay.invert(editorText(oldSaved));
  let mappedSelection = selection && mapRange(selection, rollback);
  let refresh = ChangeSet.empty(oldSaved.length);
  const mapped: { changes: ChangeSet; snapshotBefore?: string }[] = [];
  for (const step of remaining) {
    let changes: ChangeSet | null;
    let snapshotBefore: string | undefined;
    if ('changes' in step) {
      changes = step.changes;
    } else {
      if (step.before === step.after) return { before: previous.body, changes: null };
      snapshotBefore = normalizeEditorText(step.before);
      changes = verifiedSnapshotChanges(snapshotBefore, normalizeEditorText(step.after), mappedSelection);
    }
    if (!changes || changes.length !== refresh.newLength) return { before: previous.body, changes: null };
    mapped.push({ changes, snapshotBefore });
    refresh = refresh.compose(changes);
    if (mappedSelection) mappedSelection = mapRange(mappedSelection, changes);
  }
  const preservesSelection = (from: number, to: number) => {
    for (const { changes, snapshotBefore } of mapped) {
      if (changesOverlapRange(changes, from, to) || (snapshotBefore !== undefined
        && !snapshotPreservesSelection(snapshotBefore, changes, from, to))) return false;
      ({ from, to } = mapRange({ from, to }, changes));
    }
    return true;
  };
  return {
    before: previous.body,
    changes: rollback.compose(refresh).compose(newOverlay),
    preservesSelection: mapSelectionCheck(preservesSelection, rollback),
  };
}

export function LorebookEntryDetail({
  focusEditorNonce,
  entry,
  savedEntry,
  addedEntry,
  savedRevision,
  getBodyPath,
  optimisticBodySteps,
  allEntries,
  onPersistUpdate,
  captureEntry,
  matchesEntryCapture,
  beginKeyGeneration,
  draftBase,
  draftFlushRef,
  keyInputs,
  onKeyChange,
  onKeyBlur,
  onOpenRecursionMap,
  aiConfig,
  samplerSettings,
  promptSettings,
  promptModels,
  getContextContent,
  contextSectionIds,
  setSelectedText,
  fontSize,
  onFontSizeChange,
  spellcheck,
  markdownImageOpenLinks,
  roleplayHighlight,
  isOptionsOpen,
  onOptionsOpenChange,
}: LorebookEntryDetailProps): React.ReactElement {
  const { t } = useLocale();
  const [draftEntry, setDraftEntry] = useState(entry);
  const draftEntryRef = useRef(entry);
  const pendingContent = useRef<PendingContent | undefined>(undefined);
  const isMountedRef = useRef(true);
  const [document, setDocument] = useState(() => ({
    target: captureEntry(entry, draftBase), matches: matchesEntryCapture, version: 0,
  }));
  if (document.target.entry !== entry || document.matches !== matchesEntryCapture) {
    setDocument({
      target: captureEntry(entry, draftBase),
      matches: matchesEntryCapture,
      version: matchesEntryCapture(document.target) ? document.version : document.version + 1,
    });
  }
  const matchesEntryCaptureRef = useRef(matchesEntryCapture);
  useLayoutEffect(() => {
    matchesEntryCaptureRef.current = matchesEntryCapture;
  }, [matchesEntryCapture]);
  const updateDraftEntry = useCallback((next: LorebookEntry) => {
    draftEntryRef.current = next;
    if (isMountedRef.current) setDraftEntry(next);
  }, []);
  const persistPatch = useCallback((patch: Partial<LorebookEntry>, base?: EmbeddedDraftBase) => {
    const previous = draftEntryRef.current;
    updateDraftEntry({ ...previous, ...patch });
    onPersistUpdate(previous.id, patch, base, { entry: base?.book?.entries.find(row => row.id === previous.id) ?? previous });
  }, [onPersistUpdate, updateDraftEntry]);
  const pending = pendingContent.current;
  const detachedContent = !!pending && !matchesEntryCapture(pending);
  const body = normalizeEditorText(entry.content);
  const row = savedEntry ?? addedEntry?.row;
  const saved = normalizeEditorText(row?.content ?? entry.content);
  const bodyRevision = addedEntry?.base ?? savedRevision;
  const bodyView = useMemo<BodyView>(() => ({ body, saved, row, revision: bodyRevision, wasSaved: !!savedEntry,
    steps: optimisticBodySteps ?? (body === saved ? [] : undefined) }), [body, saved, row, bodyRevision, savedEntry, optimisticBodySteps]);
  const currentDraftBase = row && bodyRevision
    ? { base: bodyRevision, row, wasSaved: !!savedEntry, queued: bodyView.steps } : undefined;
  const deliveredBody = useRef({ ...bodyView, version: document.version });
  const flushedBody = useRef<{ body: string; steps?: BodyDraftStep[] } | undefined>(undefined);
  const readLockedSelection = useRef<UseAIEditorReturn['getLockedSelection']>(undefined);
  const delivered = deliveredBody.current;
  const flushed = flushedBody.current;
  const activeDraft = pending && !detachedContent && !pending.conflicted ? pending : undefined;
  // The view may already contain a flushed draft even when its optimistic render was skipped.
  const previous = flushed ? { ...delivered, body: flushed.body,
    steps: delivered.steps && flushed.steps && [...delivered.steps, ...flushed.steps] } : delivered;
  const lock = readLockedSelection.current?.();
  const selection = lock?.before === previous.body ? lock.range
    : activeDraft?.changes && lock?.before === activeDraft.content
      ? mapRange(lock.range, activeDraft.changes.invert(editorText(normalizeEditorText(activeDraft.entry.content))))
      : undefined;
  let externalChange = delivered.version === document.version ? syncBody(previous, bodyView, getBodyPath, selection) : undefined;
  let nextPending = pending;
  if (activeDraft) {
    const base = normalizeEditorText(activeDraft.entry.content);
    if (base !== body || externalChange) {
      const parentChange = externalChange?.before === base ? externalChange
        : syncBody({ body: base, saved: base }, { body, saved: body }, undefined, base === previous.body ? selection : undefined);
      const local = activeDraft.changes ?? verifiedSnapshotChanges(base, activeDraft.content);
      const remote = parentChange?.changes;
      const rebased = remote && local && rebaseBodyChanges(local, remote);
      if (rebased) {
        nextPending = {
          ...activeDraft,
          entry: { ...activeDraft.entry, content: entry.content },
          content: rebased.local.apply(editorText(body)).toString(),
          changes: rebased.local,
          bodyRevision,
          bodyDraft: activeDraft.bodyDraft ? currentDraftBase : undefined,
        };
      } else {
        nextPending = { ...activeDraft, conflicted: true, bodyDraft: activeDraft.bodyDraft && { ...activeDraft.bodyDraft, reviewRequired: true } };
      }
      const rollback = local?.invert(editorText(base));
      const changes = rebased ? rebased.saved : remote && rollback && rollback.compose(remote);
      externalChange = { before: activeDraft.content, changes: changes ?? null,
        preservesSelection: rollback && mapSelectionCheck(parentChange?.preservesSelection, rollback) };
    } else if (!sameBodyRevision(activeDraft.bodyRevision, bodyRevision)) {
      nextPending = { ...activeDraft, bodyRevision, bodyDraft: activeDraft.bodyDraft ? currentDraftBase : undefined };
    }
  }
  const content = nextPending && !nextPending.conflicted && !detachedContent ? nextPending.content : entry.content;

  useLayoutEffect(() => {
    deliveredBody.current = { ...bodyView, version: document.version };
    flushedBody.current = undefined;
    if (pendingContent.current === pending) pendingContent.current = nextPending;
    updateDraftEntry({ ...entry, content });
  }, [bodyView, document.version, pending, nextPending, entry, content, updateDraftEntry]);

  const { editorRef, payloadPreviewModal, flushPendingPersist, getLockedSelection } = useAIEditor<EntryActionTarget>({
    key: String(document.version),
    value: content,
    syncWhileFocused: true,
    externalChange,
    placeholder: t('Write entry content...'),
    captureAIEdit: () => {
      const target = captureEntry(entry, draftBase);
      return { target, isCurrent: () => matchesEntryCaptureRef.current(target) };
    },
    onImmediateChange: (value, origin, aiTarget, changes, accepted) => {
      if (origin !== 'local') return;
      let pending = pendingContent.current;
      const current = draftEntryRef.current;
      if (pending && (pending.conflicted || !matchesEntryCapture(pending))) {
        onPersistUpdate(pending.entry.id, { content: pending.content }, pending.base, { ...pending, bodyChanges: pending.changes });
        pending = undefined;
      }
      const flushed = flushedBody.current;
      const baseContent = flushed?.body ?? entry.content;
      const target = aiTarget
        ? { ...aiTarget, entry: { ...aiTarget.entry, content: pending?.entry.content ?? baseContent } }
        : pending ?? captureEntry({ ...current, content: baseContent }, draftBase);
      const localChanges = pending ? pending.changes && changes && pending.changes.compose(changes) : changes;
      const queued = optimisticBodySteps && (flushed
        ? flushed.steps && [...optimisticBodySteps, ...flushed.steps] : optimisticBodySteps);
      const bodyAcceptance = accepted && bodyRevision && {
        ...accepted, base: bodyRevision, row: row ?? entry, wasSaved: !!savedEntry,
        queued: !pending || pending.changes ? queued : undefined,
        buffered: pending?.changes,
        manual: pending?.bodyDraft && { draft: pending.bodyDraft, changes: pending.changes, before: pending.entry.content, content: pending.content },
      };
      pendingContent.current = {
        ...target, content: value, changes: localChanges, bodyRevision: pending?.bodyRevision ?? bodyRevision, bodyAcceptance,
        bodyDraft: bodyAcceptance ? undefined : pending?.bodyDraft ?? (currentDraftBase && { ...currentDraftBase, queued: queued ?? currentDraftBase.queued }),
      };
      updateDraftEntry({ ...current, content: value });
    },
    onPersistChange: (value) => {
      const pending = pendingContent.current;
      pendingContent.current = undefined;
      if (!pending) {
        persistPatch({ content: value });
        return;
      }
      const patch = { content: pending.content };
      const attached = matchesEntryCapture(pending);
      if (attached && !pending.conflicted) updateDraftEntry({ ...draftEntryRef.current, ...patch });
      const from = pending.entry.entryIdentity;
      const to = entry.entryIdentity;
      const optimisticRemap = attached && to && to !== from ? { id: entry.id, from, to } : undefined;
      const bodyToken = Symbol();
      if (attached && !pending.conflicted) {
        const flushed = flushedBody.current;
        flushedBody.current = { body: normalizeEditorText(pending.content), steps: pending.changes && (!flushed || flushed.steps)
          ? [...(flushed?.steps ?? []), { changes: pending.changes, token: bodyToken }] : undefined };
      }
      onPersistUpdate(pending.entry.id, patch, pending.base, { ...pending, optimisticRemap, bodyChanges: pending.changes, bodyToken });
    },
    saveMode: 'debounced',
    saveDebounceMs: 250,
    setSelectedText,
    aiConfig,
    samplerSettings,
    promptSettings,
    promptModels,
    getContextContent,
    contextSectionIds,
    minHeight: '100%',
    maxHeight: '100%',
    isActive: true,
    fontSize,
    onFontSizeChange,
    spellcheck,
    markdownImageOpenLinks,
    roleplayHighlight,
  });

  useLayoutEffect(() => { readLockedSelection.current = getLockedSelection; }, [getLockedSelection]);

  const insertionOrderField = useRef<NumberFieldHandle>(null);
  const depthField = useRef<NumberFieldHandle>(null);
  const probabilityField = useRef<NumberFieldHandle>(null);

  useEffect(() => {
    if (focusEditorNonce === undefined) return;
    const frame = requestAnimationFrame(() => {
      editorRef.current?.querySelector<HTMLElement>('.cm-content')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [editorRef, focusEditorNonce]);

  useImperativeHandle(draftFlushRef, () => () => {
    flushPendingPersist();
    insertionOrderField.current?.flush();
    depthField.current?.flush();
    probabilityField.current?.flush();
  }, [flushPendingPersist]);

  const [generatingKeys, setGeneratingKeys] = useState(false);
  const aiServiceRef = useRef<AIService | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyGenGenerationRef = useRef(0);

  const clearKeyGenTimeout = () => {
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
  };

  /** Abort network work and invalidate in-flight handlers (no setState). */
  const tearDownKeyGeneration = () => {
    keyGenGenerationRef.current += 1;
    clearKeyGenTimeout();
    aiServiceRef.current?.abort();
    aiServiceRef.current = null;
  };

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      tearDownKeyGeneration();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- unmount-only teardown
  }, []);

  React.useEffect(() => {
    // Only cancel AI when switching entries: prop identity changes on every
    // parent persist (including content debounce) and must not abort mid-gen.
    tearDownKeyGeneration();
    if (isMountedRef.current) {
      setGeneratingKeys(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- id-only abort
  }, [entry.id]);

  // Glance stats only while Options is open (avoids O(n²) rebuilds on every
  // keystroke when the panel is collapsed).
  const entriesForGraph = useMemo(
    () => (isOptionsOpen ? mergeEntryDraft(allEntries, draftEntry) : null),
    [allEntries, draftEntry, isOptionsOpen],
  );
  const recursionGraph = useMemo(
    () => (entriesForGraph ? buildRecursionGraph(entriesForGraph) : null),
    [entriesForGraph],
  );
  const egoStats = useMemo(
    () =>
      recursionGraph
        ? getEgoStats(recursionGraph, draftEntry.id)
        : { triggers: 0, triggeredBy: 0 },
    [recursionGraph, draftEntry.id],
  );

  useEffect(() => {
    if (!isOptionsOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onOptionsOpenChange(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOptionsOpen, onOptionsOpenChange]);

  const handleAbortGeneration = () => {
    tearDownKeyGeneration();
    if (isMountedRef.current) {
      setGeneratingKeys(false);
    }
  };

  const handleGenerateKeys = async () => {
    if (generatingKeys) {
      handleAbortGeneration();
      return;
    }
    const start = draftEntryRef.current;
    const contentSnapshot = start.content;
    if (!contentSnapshot.trim()) return;
    const applyKeys = beginKeyGeneration(start);

    const generation = ++keyGenGenerationRef.current;
    const isCurrent = () =>
      isMountedRef.current && generation === keyGenGenerationRef.current;

    setGeneratingKeys(true);
    const effectiveConfig = resolveConfigForOperation(aiConfig, 'instruct', promptModels);
    aiServiceRef.current = new AIService(effectiveConfig, samplerSettings, promptSettings);

    timeoutRef.current = setTimeout(() => {
      if (generation === keyGenGenerationRef.current) {
        handleAbortGeneration();
      }
    }, 15000);

    try {
      let context = await Promise.resolve(getContextContent(contextSectionIds));
      let result;
      try {
        const service = aiServiceRef.current;
        if (!service || !isCurrent()) return;
        result = await service.instructText(
          contentSnapshot,
          buildLorebookKeyInstruction(effectiveConfig.cardTargetLanguage),
          context,
        );
      } finally {
        context = [];
      }

      if (!isCurrent()) return;

      clearKeyGenTimeout();

      const parsedKeys = result.content
        .split(',')
        .map((k) => k.trim())
        .filter((k) => k);
      if (parsedKeys.length > 0) applyKeys(parsedKeys);
    } catch {
      // Silent fail or aborted
    } finally {
      if (generation === keyGenGenerationRef.current) {
        aiServiceRef.current = null;
        clearKeyGenTimeout();
      }
      if (isCurrent()) {
        setGeneratingKeys(false);
      }
    }
  };

  const handlePositionChange = (value: LorebookPosition) => {
    const restExt = { ...(draftEntry.extensions || {}) };
    delete restExt._st_position;
    persistPatch({
      position: value,
      extensions: restExt,
      depth: value === 'at_depth' ? (draftEntry.depth ?? 4) : draftEntry.depth,
      role: value === 'at_depth' ? (draftEntry.role ?? 0) : draftEntry.role,
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <FieldLabel
            help={FIELD_HELP.primaryKeys}
            className="mb-0 hidden shrink-0 items-center gap-1 text-xs font-semibold uppercase tracking-wider text-fg-subtle sm:flex"
          >
            {t('Keys')}
          </FieldLabel>
          <input
            type="text"
            value={keyInputs.keys ?? draftEntry.keys.join(', ')}
            onChange={(e) => onKeyChange('keys', e.target.value, draftEntryRef.current)}
            onBlur={() => onKeyBlur('keys')}
            placeholder={t('Primary keys, comma separated')}
            aria-label={t('Primary keys')}
            className={FIELD_CLASS}
          />
          <button
            type="button"
            onClick={() => void handleGenerateKeys()}
            disabled={!generatingKeys && !draftEntry.content.trim()}
            title={generatingKeys ? t('Stop generation') : t('Generate trigger keys with AI')}
            className={`shrink-0 rounded-lg p-2 transition-colors touch-manipulation ${
              generatingKeys
                ? 'animate-pulse text-danger hover:bg-danger-soft'
                : 'text-fg-subtle hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40'
            }`}
          >
            {generatingKeys ? (
              <Square className="h-3.5 w-3.5 fill-current" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 kb-open:hidden">
          <ToggleChip
            pressed={draftEntry.enabled}
            onPressedChange={(next) => persistPatch({ enabled: next })}
          >
            {t('Enabled')}
          </ToggleChip>
          <FieldInfoTip text={FIELD_HELP.enabled} label={t('About Enabled')} />
          <ToggleChip
            pressed={draftEntry.constant ?? false}
            onPressedChange={(next) => persistPatch({ constant: next })}
          >
            {t('Constant')}
          </ToggleChip>
          <FieldInfoTip text={FIELD_HELP.constant} label={t('About Constant')} />
        </div>
      </div>

      <div className="relative mt-2 flex min-h-0 flex-1 flex-col">
        <div
          ref={editorRef}
          className="relative z-0 min-h-0 w-full flex-1 overflow-hidden rounded-xl border border-border bg-bg shadow-inner"
        />

        {isOptionsOpen && (
          <div
            id="lorebook-entry-options"
            role="dialog"
            aria-label={t('Entry options')}
            className="absolute inset-0 z-30 flex flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-xl"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
              <p className="text-sm font-semibold text-fg">{t('Entry options')}</p>
              <button
                type="button"
                onClick={() => onOptionsOpenChange(false)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg touch-manipulation"
              >
                <X className="h-3.5 w-3.5" />
                {t('Done')}
              </button>
            </div>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3 [-webkit-overflow-scrolling:touch]">
          <div>
            <div className="mb-1.5 flex flex-wrap items-center gap-2">
              <FieldLabel
                help={FIELD_HELP.secondaryKeys}
                className="mb-0 flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-fg-subtle"
              >
                {t('Secondary Keys')}
              </FieldLabel>
              <ToggleChip
                pressed={draftEntry.selective ?? false}
                onPressedChange={(next) => persistPatch({ selective: next })}
              >
                {t('Selective')}
              </ToggleChip>
              <FieldInfoTip text={FIELD_HELP.selective} label={t('About Selective')} />
              {(draftEntry.selective ?? false) && (
                <>
                  <select
                    value={draftEntry.selectiveLogic ?? 0}
                    onChange={(e) =>
                      persistPatch({
                        selectiveLogic: Number(e.target.value) as LorebookSelectiveLogic,
                      })
                    }
                    className="rounded-lg border border-border bg-bg px-2 py-1.5 text-xs text-fg outline-none focus:ring-2 focus:ring-accent/20"
                  >
                    {SELECTIVE_LOGIC_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {t(opt.label)}
                      </option>
                    ))}
                  </select>
                  <FieldInfoTip
                    text={
                      FIELD_HELP.selectiveLogic[
                        (draftEntry.selectiveLogic ?? 0) as 0 | 1 | 2 | 3
                      ]
                    }
                    label={t('About selective logic')}
                  />
                </>
              )}
            </div>
            <input
              type="text"
              value={keyInputs.secondary_keys ?? (draftEntry.secondary_keys ?? []).join(', ')}
              onChange={(e) => onKeyChange('secondary_keys', e.target.value, draftEntryRef.current)}
              onBlur={() => onKeyBlur('secondary_keys')}
              placeholder={t('optional filter keys')}
              disabled={!(draftEntry.selective ?? false)}
              className={`${FIELD_CLASS} disabled:cursor-not-allowed disabled:opacity-50`}
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <FieldLabel help={FIELD_HELP.insertionOrder}>{t('Insertion Order')}</FieldLabel>
              <NumberField
                ref={insertionOrderField}
                draftBase={draftBase}
                value={getEntryOrder(draftEntry)}
                fallback={0}
                onCommit={(insertion_order, base) => persistPatch({ insertion_order }, base)}
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <FieldLabel help={FIELD_HELP.position}>{t('Position')}</FieldLabel>
              <select
                value={draftEntry.position || 'before_char'}
                onChange={(e) => handlePositionChange(e.target.value as LorebookPosition)}
                className={FIELD_CLASS}
              >
                {POSITION_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(opt.label)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {(draftEntry.position || 'before_char') === 'at_depth' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <FieldLabel help={FIELD_HELP.depth}>{t('Depth')}</FieldLabel>
                <NumberField
                  ref={depthField}
                  draftBase={draftBase}
                  value={draftEntry.depth ?? 4}
                  fallback={0}
                  min={0}
                  onCommit={(depth, base) => persistPatch({ depth }, base)}
                  className={FIELD_CLASS}
                />
              </div>
              <div>
                <FieldLabel help={FIELD_HELP.role}>{t('Role')}</FieldLabel>
                <select
                  value={draftEntry.role ?? 0}
                  onChange={(e) =>
                    persistPatch({ role: Number(e.target.value) as LorebookDepthRole })
                  }
                  className={FIELD_CLASS}
                >
                  {DEPTH_ROLE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {t(opt.label)}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          <div>
            <p className="mb-1.5 text-xs font-semibold uppercase tracking-wider text-fg-subtle">
              {t('Matching')}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <ToggleChip
                pressed={draftEntry.case_sensitive ?? false}
                onPressedChange={(next) => persistPatch({ case_sensitive: next })}
              >
                {t('Case sensitive')}
              </ToggleChip>
              <FieldInfoTip text={FIELD_HELP.caseSensitive} label={t('About Case Sensitive')} />
              <ToggleChip
                pressed={draftEntry.matchWholeWords ?? false}
                onPressedChange={(next) => persistPatch({ matchWholeWords: next })}
              >
                {t('Match whole words')}
              </ToggleChip>
              <FieldInfoTip text={FIELD_HELP.matchWholeWords} label={t('About Match Whole Words')} />
            </div>
          </div>

          <div>
            <FieldLabel help={FIELD_HELP.probability}>{t('Probability %')}</FieldLabel>
            <div className="flex items-center gap-3">
              <NumberField
                ref={probabilityField}
                draftBase={draftBase}
                value={draftEntry.probability ?? 100}
                fallback={100}
                min={0}
                max={100}
                onCommit={(probability, base) =>
                  persistPatch({
                    probability,
                    useProbability:
                      probability < 100 ? true : (draftEntryRef.current.useProbability ?? false),
                  }, base)
                }
                className={FIELD_CLASS}
              />
              <ToggleChip
                pressed={draftEntry.useProbability ?? (draftEntry.probability ?? 100) < 100}
                onPressedChange={(next) => persistPatch({ useProbability: next })}
              >
                {t('Use %')}
              </ToggleChip>
              <FieldInfoTip text={FIELD_HELP.useProbability} label={t('About Use %')} />
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">
                {t('Recursion')}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[11px] tabular-nums text-fg-muted">
                  {egoStats.triggers === 0 && egoStats.triggeredBy === 0 ? (
                    t('No recursion links')
                  ) : (
                    <>
                      {t('Triggers')}{' '}{egoStats.triggers}
                      <span className="text-fg-subtle"> · </span>
                      {t('Triggered by')}{' '}{egoStats.triggeredBy}
                    </>
                  )}
                </span>
                <button
                  type="button"
                  onClick={onOpenRecursionMap}
                  className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface px-2 py-1 text-[11px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg touch-manipulation"
                  title={t('Open recursion map')}
                >
                  <GitFork className="h-3.5 w-3.5" />
                  {t('Map')}
                </button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <ToggleChip
                pressed={draftEntry.excludeRecursion ?? false}
                onPressedChange={(next) => persistPatch({ excludeRecursion: next })}
              >
                {t('Non-recursable')}
              </ToggleChip>
              <FieldInfoTip text={FIELD_HELP.excludeRecursion} label={t('About Non-recursable')} />
              <ToggleChip
                pressed={draftEntry.preventRecursion ?? false}
                onPressedChange={(next) => persistPatch({ preventRecursion: next })}
              >
                {t('Prevent further')}
              </ToggleChip>
              <FieldInfoTip
                text={FIELD_HELP.preventRecursion}
                label={t('About Prevent further recursion')}
              />
              <ToggleChip
                pressed={draftEntry.delayUntilRecursion ?? false}
                onPressedChange={(next) => persistPatch({ delayUntilRecursion: next })}
              >
                {t('Delay until recursion')}
              </ToggleChip>
              <FieldInfoTip
                text={FIELD_HELP.delayUntilRecursion}
                label={t('About Delay until recursion')}
              />
            </div>
          </div>

          <div>
            <FieldLabel help={FIELD_HELP.internalNotes}>{t('Internal notes')}</FieldLabel>
            <input
              type="text"
              value={draftEntry.name || ''}
              onChange={(e) => persistPatch({ name: e.target.value })}
              placeholder={t('Optional notes (included in JSON exports)')}
              className={FIELD_CLASS}
            />
          </div>
            </div>
          </div>
        )}
      </div>

      {payloadPreviewModal}
    </div>
  );
}
