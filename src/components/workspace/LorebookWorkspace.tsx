/**
 * Full-screen workspace for a standalone vault lorebook.
 * Layout: entry list (includes AI context toggles) | editor | optional Orion.
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { lorebookContextChunks } from '../../services/OrionSessionRunner';
import {
  ArrowLeft,
  Book,
  Download,
  History,
  Search,
  Loader2,
  MessageSquare,
  PanelRight,
  Settings,
} from 'lucide-react';
import { LorebookAgentChat, useAgentActivity, type AgentToolTarget, type ChatWorkspaceIntent } from '../../agent';
import { useCharacterContext, useLorebookContext } from '../../context';
import { LorebookEditor } from '../editor/LorebookEditor';
import { LorebookHistoryModal } from '../history/LorebookHistoryModal';
import { FindReplaceModal } from '../editor/FindReplaceModal';
import { showUndoneToast, showUndoRefusedToast, useFindReplace } from '../editor/useFindReplace';
import { invertBodyChanges, sameFindReplaceCard, type FindReplaceBodyChanges, type FindReplaceCard } from '../../services/findReplace';
import { BodyAcceptanceExpired, ManualBodyConflict, retainManualBodyConflict } from '../../services/lorebookBodyChanges';
import { CharacterSettingsPanel } from '../settings/CharacterSettingsPanel';
import { AIChatPanel } from '../ai/AIChatPanel';
import { ChatModeSwitch } from '../ai/ChatModeSwitch';
import { usePersistedPanelWidth } from '../ai/hooks/usePersistedPanelWidth';
import { LinkedCharactersMenu } from './LinkedCharactersMenu';
import { characterDb } from '../../db';
import { beginChatEditorOpen, ChatEditorHandoffSuperseded, completeChatEditorHandoff, registerChatEditor } from '../../utils/chatSessionFlush';
import { flushLorebookDraft } from '../editor/lorebook/draftFlush';
import type { VaultKeyDraft } from '../editor/lorebook/types';
import { estimateEntryTokens } from '../editor/lorebook/utils';
import type {
  CharacterBook,
  CharacterSection,
  CustomContextMeta,
  VaultLorebook,
} from '../../db/characterTypes';
import {
  createEmptyCharacterBook,
  DEFAULT_AGENT_KEEP_EDITS,
  DEFAULT_MACRO_AUTO_CONVERT,
  DEFAULT_SETTINGS,
  EMPTY_CUSTOM_CONTEXT_META,
  normalizeDefaultChatPanel,
  normalizeMacroHighlight,
  normalizeRoleplayHighlight,
} from '../../db/characterTypes';
import { applyMacroHighlightColors } from '../../editor/extensions/macroHighlight';
import { setMacroAutoConvert } from '../../editor/extensions/characterMacroHelper';
import { DEFAULT_FONT_SIZE } from '../../editor/extensions/fontSizeControl';
import { useChatPanelMode } from '../../hooks/useChatPanelMode';
import { useSaveEditorFontSize } from '../../hooks/useSaveEditorFontSize';
import { activeAgentSkills } from '../../services/agentSkills';
import { characterSettingsService } from '../../services/CharacterSettingsService';
import { applyModelBinding } from '../../services/resolveOperationConfig';
import {
  customContextService,
  formatCustomContextChunk,
} from '../../services/CustomContextService';
import {
  captureVaultRevision, EmbeddedBookDecisionExpired, lorebookAttachmentService, runLinkedLorebookTransaction,
  sameVaultBookRevision, validateVaultSource, VaultBookChanged,
  type DeferredLorebookCopy, type EmbeddedBookReplacementDecision, type VaultBookEdit, type VaultBookRevision,
  type LinkedCharacter,
} from '../../services/LorebookAttachmentService';
import { diffEmbeddedBook, EntryConfirmationExpired } from '../../services/embeddedBookEdits';
import { lorebookService } from '../../services/LorebookService';
import { lorebookSnapshotService, type VaultBookReplacementDecision } from '../../services/LorebookSnapshotService';
import { downloadBlob } from '../../utils/downloadBlob';
import { showEphemeralToast } from '../../utils/ephemeralToast';
import { showLinkedLorebookConflicts } from '../../utils/linkedLorebookFeedback';
import { useLocale } from '../../i18n';
import { ConfirmDialog } from '../ui/ConfirmDialog';

const LINKED_CHARACTER_SYNC_MS = 400;

const DESKTOP_MIN_WIDTH_PX = 1024;

const HEADER_ACTION_CLASS =
  'flex items-center gap-2 px-2 md:px-3 py-2 text-sm font-medium text-fg-muted hover:bg-accent-soft hover:text-accent rounded-xl transition-colors duration-200';

const REQUIRED_FIND_TARGETS = ['book:name'];

type RetriableBookEdit = Exclude<VaultBookEdit, { keys: unknown }>;
type LinkedCharacterSelection = Pick<LinkedCharacter, 'id' | 'createdAt' | 'attachment'>;

type VaultOwner = Pick<VaultLorebook, 'id' | 'createdAt'>;

interface LinkedDeliveryFailure extends VaultOwner {
  error: unknown;
  source?: VaultLorebook;
  outgoing?: DeferredLorebookCopy;
}

function sameVaultOwner(left: VaultOwner | null | undefined, right: VaultOwner | null | undefined): boolean {
  return !!left && !!right && left.id === right.id && left.createdAt === right.createdAt;
}

interface RetainedBookWrite {
  edit: RetriableBookEdit;
  resolve: (saved: VaultLorebook | undefined) => void;
  reject: (error: unknown) => void;
  failure?: unknown;
}

function bookWriteMatches(write: RetainedBookWrite, owner: VaultLorebook | null): boolean {
  const { id, createdAt } = write.edit.revision;
  return !!owner && id === owner.id && createdAt === owner.createdAt;
}

function cannotRetryBookWrite(error: unknown): boolean {
  return error instanceof ManualBodyConflict || error instanceof BodyAcceptanceExpired || error instanceof EntryConfirmationExpired || error instanceof VaultBookChanged;
}

function getIsMobileViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.matchMedia(`(max-width: ${DESKTOP_MIN_WIDTH_PX - 1}px)`).matches;
}

export function LorebookWorkspace({ chatIntent, onMobileAgentOpenChange }: {
  chatIntent?: ChatWorkspaceIntent;
  onMobileAgentOpenChange?: (open: boolean) => void;
} = {}): React.ReactElement {
  const { t } = useLocale();
  const {
    currentLorebook,
    pendingReplacement,
    dismissReplacement,
    closeLorebook,
    updateLorebook,
  } = useLorebookContext();
  const { settings, refreshSettings, openCharacter } = useCharacterContext();

  const [selectedText, setSelectedText] = useState('');
  const [fontSize, setFontSize] = useState(settings?.ui?.editorFontSize ?? DEFAULT_FONT_SIZE);
  const saveFontSize = useSaveEditorFontSize();
  const [historyOpen, setHistoryOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [replaceAttempt, setReplaceAttempt] = useState<{ decision: VaultBookReplacementDecision; error?: string } | null>(null);
  const replacingDecisionRef = useRef<VaultBookReplacementDecision | null>(null);
  const replacementCommitsRef = useRef(new Map<VaultBookReplacementDecision, Promise<void>>());
  const pendingReplacementRef = useRef(pendingReplacement);
  pendingReplacementRef.current = pendingReplacement;
  const activeReplaceAttempt = replaceAttempt?.decision === pendingReplacement ? replaceAttempt : null;
  const isReplacingFromEmbedded = !!activeReplaceAttempt && activeReplaceAttempt.error === undefined;
  const [linkedOpenFailure, setLinkedOpenFailure] = useState<{
    owner: Pick<VaultLorebook, 'id' | 'createdAt'>;
    selection: LinkedCharacterSelection;
    decision?: EmbeddedBookReplacementDecision;
    message: string;
  } | null>(null);
  const activeLinkedOpenFailure = linkedOpenFailure && linkedOpenFailure.owner.id === currentLorebook?.id
    && linkedOpenFailure.owner.createdAt === currentLorebook.createdAt ? linkedOpenFailure : null;
  const workspaceRef = useRef<HTMLDivElement>(null);
  const [keyReview, setKeyReview] = useState<VaultKeyDraft[]>([]);
  const keyReviewRef = useRef(keyReview);
  const [bodyConflicts, setBodyConflicts] = useState<ManualBodyConflict[]>([]);
  const bodyConflictsRef = useRef(bodyConflicts);
  const [retainedBookWrites, setRetainedBookWrites] = useState<RetainedBookWrite[]>([]);
  const retainedBookWritesRef = useRef(retainedBookWrites);
  const [titleDraft, setTitleDraft] = useState(currentLorebook?.name ?? '');
  const [isMobile, setIsMobile] = useState(getIsMobileViewport);
  const [isChatOpen, setIsChatOpen] = useState(() => !getIsMobileViewport());
  const lastMobile = useRef(isMobile);
  const defaultChatPanel = normalizeDefaultChatPanel(settings?.ui?.defaultChatPanel);
  const [agentMode, setAgentMode] = useChatPanelMode(
    defaultChatPanel,
    currentLorebook?.id ?? null,
  );
  const isMobileAgentOpen = isMobile && isChatOpen && agentMode;
  useLayoutEffect(() => {
    if (!isMobileAgentOpen) return;
    onMobileAgentOpenChange?.(true);
    return () => onMobileAgentOpenChange?.(false);
  }, [isMobileAgentOpen, onMobileAgentOpenChange]);

  const agentRunning = useAgentActivity('lorebook', currentLorebook?.id);
  const findReplace = useFindReplace(!isReplacingFromEmbedded);
  const [lorebookFocusEntry, setLorebookFocusEntry] = useState<{ id: number; nonce: number; focusEditor?: boolean } | null>(
    null,
  );
  const openAgentTarget = useCallback((target: AgentToolTarget) => {
    if (target.type !== 'entry') return;
    if (isMobileAgentOpen) setIsChatOpen(false);
    setLorebookFocusEntry({ id: target.id, nonce: Date.now(), focusEditor: isMobileAgentOpen });
  }, [isMobileAgentOpen]);
  const [customContextMeta, setCustomContextMeta] = useState<CustomContextMeta>({
    ...EMPTY_CUSTOM_CONTEXT_META,
  });
  const openedLorebookIdRef = useRef<string | null>(null);
  const currentLorebookIdRef = useRef<string | null>(currentLorebook?.id ?? null);
  const currentLorebookRef = useRef<VaultLorebook | null>(currentLorebook);
  const titleDraftRef = useRef(titleDraft);
  const titleDirtyRef = useRef(false);
  const titleOwnerRef = useRef(currentLorebook?.id);
  const titleBaseRef = useRef<VaultLorebook | null>(null);
  const pendingTitleRef = useRef<{ base: VaultLorebook; save: Promise<VaultLorebook> } | null>(null);
  const pendingSaveRef = useRef<Promise<VaultLorebook | null>>(Promise.resolve(null));
  const linkedSyncTimerRef = useRef<number | null>(null);
  const linkedSyncRef = useRef<DeferredLorebookCopy | null>(null);
  const [linkedSyncFailure, setLinkedSyncFailure] = useState<LinkedDeliveryFailure | null>(null);
  const linkedSyncFailureRef = useRef(linkedSyncFailure);
  const vaultSaveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const linkedSyncPromiseRef = useRef<Promise<void>>(Promise.resolve());
  currentLorebookIdRef.current = currentLorebook?.id ?? null;
  currentLorebookRef.current = currentLorebook;
  titleDraftRef.current = titleDraft;

  const {
    width: chatPanelWidth,
    isDragging: isChatResizing,
    onResizePointerDown: onChatResizePointerDown,
  } = usePersistedPanelWidth({
    storageKey: 'lorebookChatPanelWidth',
    enabled: !isMobile,
  });

  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${DESKTOP_MIN_WIDTH_PX - 1}px)`);

    const apply = (mobile: boolean) => {
      if (lastMobile.current === mobile) return;
      lastMobile.current = mobile;
      setIsMobile(mobile);
      // Close on mobile enter; open Orion on desktop enter (user can still hide it)
      setIsChatOpen(!mobile);
    };

    apply(mql.matches);
    const onChange = (event: MediaQueryListEvent) => apply(event.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (titleOwnerRef.current !== currentLorebook?.id) {
      titleOwnerRef.current = currentLorebook?.id;
      titleDirtyRef.current = false;
      titleBaseRef.current = null;
      pendingTitleRef.current = null;
    }
    if (!titleDirtyRef.current) setTitleDraft(currentLorebook?.name ?? '');
  }, [currentLorebook?.id, currentLorebook?.name]);

  useEffect(() => {
    const lorebookId = currentLorebook?.id ?? null;
    if (!lorebookId) {
      openedLorebookIdRef.current = null;
      setCustomContextMeta({ ...EMPTY_CUSTOM_CONTEXT_META });
      return;
    }
    if (openedLorebookIdRef.current === lorebookId) return;
    openedLorebookIdRef.current = lorebookId;
    setCustomContextMeta({ ...EMPTY_CUSTOM_CONTEXT_META });
    void customContextService.getMeta(lorebookId, 'lorebook').then((meta) => {
      if (openedLorebookIdRef.current === lorebookId) {
        setCustomContextMeta(meta);
      }
    });
  }, [currentLorebook?.id]);

  // Read from the database: the character editor saves settings without refreshing `settings`
  useEffect(() => {
    let cancelled = false;
    characterSettingsService
      .getSettings()
      .then((stored) => {
        if (cancelled) return;
        setFontSize(stored.ui.editorFontSize ?? DEFAULT_FONT_SIZE);
        setMacroAutoConvert(stored.ui.macroAutoConvert ?? DEFAULT_MACRO_AUTO_CONVERT);
      })
      .catch((error: unknown) => console.error('Failed to load font size:', error));
    return () => {
      cancelled = true;
    };
  }, []);

  const handleFontSizeChange = useCallback(
    (size: number) => {
      setFontSize(size);
      saveFontSize(size);
    },
    [saveFontSize],
  );

  const aiConfig = settings?.ai ?? DEFAULT_SETTINGS.ai;
  const samplerSettings = settings?.sampler ?? DEFAULT_SETTINGS.sampler;
  const promptSettings = settings?.prompts ?? DEFAULT_SETTINGS.prompts;
  const promptModels = settings?.promptModels;
  const agentAiConfig = useMemo(
    () => applyModelBinding(aiConfig, settings?.agentModel),
    [aiConfig, settings?.agentModel],
  );
  const spellcheck = settings?.ui?.spellcheck;
  const markdownImageOpenLinks = settings?.ui?.markdownImageOpenLinks;
  const roleplayHighlight = useMemo(
    () => normalizeRoleplayHighlight(settings?.ui?.roleplayHighlight),
    [settings?.ui?.roleplayHighlight],
  );
  const macroHighlight = useMemo(
    () => normalizeMacroHighlight(settings?.ui?.macroHighlight),
    [settings?.ui?.macroHighlight],
  );

  useEffect(() => {
    applyMacroHighlightColors(macroHighlight);
  }, [macroHighlight]);

  const macroAutoConvert = settings?.ui?.macroAutoConvert ?? DEFAULT_MACRO_AUTO_CONVERT;
  useEffect(() => {
    setMacroAutoConvert(macroAutoConvert);
  }, [macroAutoConvert]);
  const requireAgentReview = settings?.ui?.requireAgentReview ?? false;
  const agentKeepEdits = settings?.ui?.agentKeepEdits ?? DEFAULT_AGENT_KEEP_EDITS;
  const agentSkills = activeAgentSkills(settings);

  const entryCount = currentLorebook?.book?.entries?.length ?? 0;
  const totalTokens = useMemo(() => {
    const entries = currentLorebook?.book?.entries ?? [];
    return entries.reduce((sum, entry) => sum + estimateEntryTokens(entry), 0);
  }, [currentLorebook?.book?.entries]);

  const setCustomContextEnabled = useCallback(async (enabled: boolean): Promise<void> => {
    const lorebookId = currentLorebookIdRef.current;
    if (!lorebookId) return;

    setCustomContextMeta((prev) => {
      if (prev.charLength === 0) return prev;
      return {
        ...prev,
        enabled,
        updatedAt: new Date().toISOString(),
      };
    });

    try {
      const updated = await customContextService.setEnabled(lorebookId, enabled, 'lorebook');
      if (!updated && openedLorebookIdRef.current === lorebookId) {
        setCustomContextMeta({ ...EMPTY_CUSTOM_CONTEXT_META });
      }
    } catch (error) {
      console.error('Failed to update custom context enabled flag:', error);
      if (openedLorebookIdRef.current === lorebookId) {
        setCustomContextMeta((prev) => {
          if (prev.charLength === 0) return prev;
          return { ...prev, enabled: !enabled };
        });
      }
      throw error;
    }
  }, []);

  const saveCustomContext = useCallback(async (input: {
    content: string;
    enabled: boolean;
  }): Promise<void> => {
    const lorebookId = currentLorebookIdRef.current;
    if (!lorebookId) return;
    try {
      const meta = await customContextService.save(lorebookId, input, 'lorebook');
      if (openedLorebookIdRef.current === lorebookId) {
        setCustomContextMeta(meta);
      }
    } catch (error) {
      console.error('Failed to save custom context:', error);
      throw error;
    }
  }, []);

  const clearCustomContext = useCallback(async (): Promise<void> => {
    const lorebookId = currentLorebookIdRef.current;
    if (!lorebookId) return;
    try {
      await customContextService.clear(lorebookId, 'lorebook');
      if (openedLorebookIdRef.current === lorebookId) {
        setCustomContextMeta({ ...EMPTY_CUSTOM_CONTEXT_META });
      }
    } catch (error) {
      console.error('Failed to clear custom context:', error);
      throw error;
    }
  }, []);

  const setDeliveryFailure = useCallback((failure: LinkedDeliveryFailure | null) => {
    linkedSyncFailureRef.current = failure;
    setLinkedSyncFailure(failure);
  }, []);

  const getActiveDeliveryFailure = useCallback(async (owner: VaultOwner) => {
    const failure = linkedSyncFailureRef.current;
    if (!failure || !sameVaultOwner(failure, owner)) return;
    const pending = failure.source && await lorebookAttachmentService.hasPendingVaultDelivery(failure.source);
    if (linkedSyncFailureRef.current !== failure) return;
    if (pending) return failure;
    // This check precedes any writes in the transaction, so later rollback leaves the conclusion intact.
    if (linkedSyncRef.current === failure.outgoing) linkedSyncRef.current = null;
    setDeliveryFailure(null);
  }, [setDeliveryFailure]);

  const prepareLinkedVault = useCallback(async <T,>(
    expected: VaultOwner & Partial<VaultBookRevision>,
    operation: (prepared: Awaited<ReturnType<typeof lorebookAttachmentService.prepareVaultSource>>) => T | Promise<T>,
    retry = false,
  ) => {
    let previousFailure = linkedSyncFailureRef.current;
    let source: VaultLorebook | undefined;
    let outgoing: DeferredLorebookCopy | undefined;
    let recovering = false;
    let checkedPreviousFailure = false;
    try {
      const result = await runLinkedLorebookTransaction(async () => {
        previousFailure = linkedSyncFailureRef.current;
        recovering = true;
        source = await lorebookAttachmentService.readVaultDecision(expected.id, expected);
        const activeFailure = await getActiveDeliveryFailure(source);
        checkedPreviousFailure = true;
        if (activeFailure && !retry) {
          recovering = false;
          throw activeFailure.error;
        }
        previousFailure = linkedSyncFailureRef.current;
        const pending = linkedSyncRef.current;
        outgoing = pending && sameVaultOwner(pending.lorebook, source) ? pending : undefined;
        const prepared = await lorebookAttachmentService.prepareVaultSource(expected.id, expected, outgoing);
        try {
          return await operation(prepared);
        } catch (error) {
          recovering = false;
          throw error;
        }
      });
      if (outgoing && linkedSyncRef.current === outgoing) linkedSyncRef.current = null;
      if (sameVaultOwner(previousFailure, expected) && linkedSyncFailureRef.current === previousFailure) {
        setDeliveryFailure(null);
      }
      return result;
    } catch (error) {
      const retainQualifiedFailure = !checkedPreviousFailure && previousFailure?.source
        && sameVaultOwner(previousFailure, expected);
      if (recovering && !retainQualifiedFailure && !(error instanceof EmbeddedBookDecisionExpired)
        && linkedSyncFailureRef.current === previousFailure) {
        setDeliveryFailure({ id: expected.id, createdAt: expected.createdAt, source, error, outgoing });
      }
      throw error;
    }
  }, [getActiveDeliveryFailure, setDeliveryFailure]);

  const reportLinkedConflicts = useCallback((conflicts: readonly string[]) => {
    showLinkedLorebookConflicts(conflicts, t);
  }, [t]);

  const syncLinkedCharacters = useCallback(async (retry: boolean, selected?: VaultOwner) => {
    const owner = retry ? selected : linkedSyncRef.current?.lorebook ?? selected;
    if (!owner) return;
    try {
      const { conflicts } = await prepareLinkedVault({ id: owner.id, createdAt: owner.createdAt }, prepared => prepared, retry);
      reportLinkedConflicts(conflicts);
    } catch {
      // The matching failure is presented by the workspace's Retry control.
    }
  }, [prepareLinkedVault, reportLinkedConflicts]);

  const flushLinkedSync = useCallback((retry = false, selected?: VaultOwner) => {
    if (linkedSyncTimerRef.current !== null) window.clearTimeout(linkedSyncTimerRef.current);
    linkedSyncTimerRef.current = null;
    linkedSyncPromiseRef.current = linkedSyncPromiseRef.current.then(() => syncLinkedCharacters(retry, selected));
    return linkedSyncPromiseRef.current;
  }, [syncLinkedCharacters]);

  useEffect(() => () => {
    void vaultSaveQueue.current.then(() => flushLinkedSync());
  }, [flushLinkedSync]);

  const writeBookEdit = useCallback(async (edit: VaultBookEdit) => {
    const id = 'keys' in edit ? edit.keys[0].revision.id : edit.revision.id;
    if (linkedSyncRef.current && linkedSyncRef.current.lorebook.id !== id) await flushLinkedSync();
    if (linkedSyncTimerRef.current !== null) window.clearTimeout(linkedSyncTimerRef.current);
    linkedSyncTimerRef.current = null;
    await linkedSyncPromiseRef.current;
    try {
      const copy = await updateLorebook(id, {}, edit);
      const pending = linkedSyncRef.current;
      if (!copy.unchanged && (!pending || !sameVaultBookRevision(pending.lorebook, copy.lorebook))) {
        linkedSyncRef.current = copy;
      }
      if (currentLorebookIdRef.current === id) currentLorebookRef.current = copy.lorebook;
      return copy.lorebook;
    } finally {
      if (linkedSyncRef.current) {
        linkedSyncTimerRef.current = window.setTimeout(() => { void flushLinkedSync(); }, LINKED_CHARACTER_SYNC_MS);
      }
    }
  }, [flushLinkedSync, updateLorebook]);

  const queueBookWrite = useCallback(<T extends VaultLorebook | undefined>(write: () => Promise<T>) => {
    setIsSaving(true);
    const save = vaultSaveQueue.current.then(write);
    vaultSaveQueue.current = save.catch(() => undefined);
    const pending = save.then(updated => updated ?? currentLorebookRef.current, () => currentLorebookRef.current);
    pendingSaveRef.current = pending;
    void pending.then(() => {
      if (pendingSaveRef.current === pending) setIsSaving(false);
    });
    return save;
  }, []);

  const saveBookEdit = useCallback((edit: VaultBookEdit) => queueBookWrite(() => writeBookEdit(edit)), [queueBookWrite, writeBookEdit]);

  const updateRetainedBookWrites = useCallback((writes: RetainedBookWrite[]) => {
    retainedBookWritesRef.current = writes;
    setRetainedBookWrites(writes);
  }, []);

  const showSaveError = useCallback((error: unknown) => {
    showEphemeralToast({
      type: 'error',
      title: t('Could not save lorebook'),
      message: error instanceof Error ? t(error.message) : undefined,
    });
  }, [t]);

  const saveRetriableEdit = useCallback((edit: RetriableBookEdit) => new Promise<VaultLorebook | undefined>((resolve, reject) => {
    const write = { edit, resolve, reject };
    void queueBookWrite(async () => {
      const prior = retainedBookWritesRef.current.find(({ edit: saved }) =>
        saved.revision.id === edit.revision.id && saved.revision.createdAt === edit.revision.createdAt);
      if (prior) {
        updateRetainedBookWrites([...retainedBookWritesRef.current, write]);
        return;
      }
      try {
        const saved = await writeBookEdit(edit);
        resolve(saved);
        return saved;
      } catch (error) {
        if (cannotRetryBookWrite(error)) {
          reject(error);
        } else {
          updateRetainedBookWrites([...retainedBookWritesRef.current, { ...write, failure: error }]);
          showSaveError(error);
        }
      }
    }).catch(reject);
  }), [queueBookWrite, showSaveError, updateRetainedBookWrites, writeBookEdit]);

  const retryBookWrites = useCallback((owner: VaultLorebook) => queueBookWrite(async () => {
    let latest: VaultLorebook | undefined;
    const writes = retainedBookWritesRef.current.filter(write => bookWriteMatches(write, owner));
    for (const write of writes) {
      try {
        latest = await writeBookEdit(write.edit);
        write.resolve(latest);
      } catch (error) {
        if (!cannotRetryBookWrite(error)) {
          write.failure = error;
          showSaveError(error);
          break;
        }
        write.reject(error);
        updateRetainedBookWrites(retainedBookWritesRef.current.filter(pending => pending !== write));
        break;
      }
      updateRetainedBookWrites(retainedBookWritesRef.current.filter(pending => pending !== write));
    }
    return latest;
  }), [queueBookWrite, showSaveError, updateRetainedBookWrites, writeBookEdit]);

  const discardBookWrites = useCallback((owner: VaultLorebook) => queueBookWrite(async () => {
    const writes = retainedBookWritesRef.current.filter(write => bookWriteMatches(write, owner));
    updateRetainedBookWrites(retainedBookWritesRef.current.filter(write => !writes.includes(write)));
    for (const write of writes) write.resolve(undefined);
    return undefined;
  }), [queueBookWrite, updateRetainedBookWrites]);

  const updateKeyReview = useCallback((drafts: VaultKeyDraft[]) => {
    keyReviewRef.current = drafts;
    setKeyReview(drafts);
  }, []);

  const updateBodyConflicts = useCallback((conflicts: ManualBodyConflict[]) => {
    bodyConflictsRef.current = conflicts;
    setBodyConflicts(conflicts);
  }, []);

  const dismissBodyConflict = useCallback((conflict: ManualBodyConflict) => {
    updateBodyConflicts(bodyConflictsRef.current.filter(candidate => candidate !== conflict));
  }, [updateBodyConflicts]);

  const waitForReplacementCommit = useCallback(async ({ id, createdAt }: Pick<VaultBookRevision, 'id' | 'createdAt'>) => {
    for (;;) {
      const current = [...replacementCommitsRef.current].find(([{ vault }]) => vault.id === id && vault.createdAt === createdAt);
      if (!current) return;
      await current[1];
    }
  }, []);

  const handleVaultBookEdit = useCallback(async (edit: VaultBookEdit, drafts?: VaultKeyDraft[]) => {
    try {
      if (replacementCommitsRef.current.size) {
        await waitForReplacementCommit('keys' in edit ? edit.keys[0].revision : edit.revision);
      }
      if ('label' in edit || ('change' in edit && !edit.change.generatedKeys)) {
        return await saveRetriableEdit(edit);
      }
      return await saveBookEdit(edit);
    } catch (error) {
      if (error instanceof ManualBodyConflict) {
        updateBodyConflicts(retainManualBodyConflict(bodyConflictsRef.current, error));
        throw error;
      }
      if (drafts) {
        updateKeyReview([...keyReviewRef.current, ...drafts]);
      } else {
        showSaveError(error);
      }
    }
  }, [saveRetriableEdit, saveBookEdit, showSaveError, updateBodyConflicts, updateKeyReview, waitForReplacementCommit]);

  const getAgentBook = useCallback((): CharacterBook => {
    return currentLorebookRef.current?.book ?? createEmptyCharacterBook();
  }, []);

  const saveTitleDraft = useCallback(async (lorebook: VaultLorebook): Promise<VaultLorebook> => {
    const base = titleBaseRef.current;
    if (!titleDirtyRef.current || !base || base.id !== lorebook.id) return lorebook;
    const draft = titleDraftRef.current;
    const name = draft.trim();
    const rename = name && name !== base.name;
    const optimistic = rename ? { ...base, name, book: { ...base.book, name } } : base;
    titleBaseRef.current = optimistic;
    const finish = (saved: VaultLorebook) => {
      if (pendingTitleRef.current?.base === optimistic) pendingTitleRef.current = null;
      if (titleBaseRef.current === optimistic && titleDraftRef.current.trim() === name) {
        titleDirtyRef.current = false;
        titleBaseRef.current = null;
        titleDraftRef.current = saved.name;
        setTitleDraft(saved.name);
      }
      return saved;
    };
    if (rename) {
      const save = handleVaultBookEdit({ revision: base, label: { before: base.name, after: name } }).then(async saved =>
        finish(saved ?? await characterDb.getLorebook(lorebook.id) ?? lorebook));
      pendingTitleRef.current = { base: optimistic, save };
      void save.catch(showSaveError);
    }
    const pending = pendingTitleRef.current;
    if (pending?.base !== optimistic) return finish(lorebook);
    // The attempt settles immediately; the editor acknowledgement stays pending for Retry or Discard.
    await vaultSaveQueue.current;
    const retained = retainedBookWritesRef.current.find(write => bookWriteMatches(write, lorebook));
    if (retained) throw retained.failure ?? new Error('Review the unsaved lorebook edits before continuing.');
    return pending.save;
  }, [handleVaultBookEdit, showSaveError]);

  const handleTitleBlur = useCallback(async () => {
    const lorebook = currentLorebookRef.current;
    if (lorebook) await saveTitleDraft(lorebook).catch(() => undefined);
  }, [saveTitleDraft]);

  const isCurrentVault = useCallback(({ id, createdAt }: Pick<VaultLorebook, 'id' | 'createdAt'>) =>
    currentLorebookRef.current?.id === id && currentLorebookRef.current.createdAt === createdAt, []);
  const localDraftError = useCallback((owner: VaultBookRevision) => {
    const matches = (revision: Pick<VaultBookRevision, 'id' | 'createdAt'>) =>
      revision.id === owner.id && revision.createdAt === owner.createdAt;
    const retained = retainedBookWritesRef.current.find(({ edit }) => matches(edit.revision));
    if (retained || keyReviewRef.current.some(({ revision }) => matches(revision))
      || bodyConflictsRef.current.some(({ revision }) => matches(revision))) {
      return retained?.failure ?? new Error('Review the unsaved lorebook edits before continuing.');
    }
  }, []);

  const flushLocalLorebook = useCallback(async (owner = currentLorebookRef.current): Promise<VaultLorebook | null> => {
    if (!owner || !isCurrentVault(owner)) return null;
    flushLorebookDraft();
    await pendingSaveRef.current;
    await vaultSaveQueue.current;
    if (!isCurrentVault(owner)) return null;
    const beforeTitle = localDraftError(owner);
    if (beforeTitle) throw beforeTitle;
    const lorebook = await characterDb.getLorebook(owner.id);
    if (!isCurrentVault(owner) || lorebook?.createdAt !== owner.createdAt) return null;
    const saved = await saveTitleDraft(lorebook);
    if (!isCurrentVault(owner)) return null;
    const afterTitle = localDraftError(owner);
    if (afterTitle) throw afterTitle;
    return saved;
  }, [isCurrentVault, localDraftError, saveTitleDraft]);

  const withPreparedVault = useCallback(async <T,>(operation: (book: VaultLorebook) => T | Promise<T>) => {
    const owner = currentLorebookRef.current;
    await linkedSyncPromiseRef.current;
    const saved = await flushLocalLorebook(owner);
    if (!saved || !isCurrentVault(saved)) return;
    const result = await prepareLinkedVault(captureVaultRevision(saved), async ({ book, conflicts }) => {
      if (!isCurrentVault(book)) throw new EmbeddedBookDecisionExpired('The vault lorebook changed. Try again.');
      const value = await operation(book);
      const latest = await characterDb.getLorebook(book.id);
      return { value, latest, conflicts };
    });
    if (isCurrentVault(saved)) {
      if (result.latest) currentLorebookRef.current = result.latest;
      reportLinkedConflicts(result.conflicts);
    }
    return result;
  }, [flushLocalLorebook, isCurrentVault, prepareLinkedVault, reportLinkedConflicts]);

  const flushPendingLorebook = useCallback(async () =>
    (await withPreparedVault(book => book))?.value ?? null, [withPreparedVault]);

  const getContextContent = useCallback(async (sectionIds: CharacterSection[]): Promise<string[]> => {
    void sectionIds;
    const prepared = await withPreparedVault(async book => {
      const chunks = lorebookContextChunks(book);
      const customBody = await customContextService.getEnabledContent(book.id, 'lorebook').catch(error => {
        console.error('Failed to load custom context for AI:', error);
      });
      if (customBody) chunks.push(formatCustomContextChunk(customBody));
      return chunks;
    });
    return prepared?.value ?? [];
  }, [withPreparedVault]);

  const lorebookId = currentLorebook?.id;
  const lorebookCreatedAt = currentLorebook?.createdAt;
  const recoveredOnOpen = useRef<string | null>(null);
  useEffect(() => {
    const owner = lorebookId ? JSON.stringify([lorebookId, lorebookCreatedAt]) : null;
    if (recoveredOnOpen.current === owner) return;
    recoveredOnOpen.current = owner;
    // Linked replacement reviews already recover before opening. Dismissing one does not apply new deliveries.
    if (lorebookId && lorebookCreatedAt !== undefined && pendingReplacement?.vault.id !== lorebookId) {
      void flushLinkedSync(false, { id: lorebookId, createdAt: lorebookCreatedAt });
    }
  }, [flushLinkedSync, lorebookId, lorebookCreatedAt, pendingReplacement?.vault.id]);
  const displayedKeyReview = keyReview.filter(draft => draft.revision.id === lorebookId);
  const activeBookWriteFailure = retainedBookWrites.some(write => bookWriteMatches(write, currentLorebook));
  const unsavedMetadata = retainedBookWrites.some(write => bookWriteMatches(write, currentLorebook) && (
    'label' in write.edit || write.edit.change.fields.length > 0
    || write.edit.change.entries.some(row => row.fields.some(field => field.field !== 'content'))
    || !write.edit.change.entries.some(row => row.fields.some(field => field.field === 'content'))
  ));
  const isActiveDeliveryError = useCallback(async (error: unknown, owner: VaultOwner) => {
    if (!sameVaultOwner(linkedSyncFailureRef.current, owner)) return false;
    try {
      return await runLinkedLorebookTransaction(async () => {
        await lorebookAttachmentService.readVaultDecision(owner.id, { createdAt: owner.createdAt });
        const failure = await getActiveDeliveryFailure(owner);
        return !!failure && Object.is(failure.error, error);
      });
    } catch {
      return false;
    }
  }, [getActiveDeliveryFailure]);
  const handleExportLorebook = useCallback(async () => {
    try {
      const prepared = await withPreparedVault(book =>
        book.book.entries.length ? lorebookService.exportToSTBlob(book) : null);
      if (!prepared) return;
      if (!prepared.value) throw new Error('This lorebook has no entries to export.');
      downloadBlob(prepared.value.blob, prepared.value.filename);
    } catch (error) {
      showEphemeralToast({
        type: 'error',
        title: t('Could not export lorebook'),
        message: error instanceof Error ? t(error.message) : undefined,
      });
    }
  }, [t, withPreparedVault]);
  const handleReplaceFromEmbedded = useCallback(async () => {
    const decision = pendingReplacement;
    if (!decision || decision.vault.id !== lorebookId || replacingDecisionRef.current === decision) return;
    const attempt = { decision };
    replacingDecisionRef.current = decision;
    setReplaceAttempt(attempt);
    let releaseCommit: (() => void) | undefined;
    try {
      const saved = await flushLocalLorebook();
      if (pendingReplacementRef.current !== decision) return;
      if (!saved) throw new EmbeddedBookDecisionExpired('The vault lorebook changed. Try again.');
      // Keep late editor callbacks out of the committing revision. Earlier writes must settle first.
      replacementCommitsRef.current.set(decision, new Promise<void>(resolve => { releaseCommit = resolve; }));
      await vaultSaveQueue.current;
      const retained = localDraftError(decision.vault);
      if (retained) throw retained;
      await validateVaultSource(decision.vault, saved);
      const { conflicts } = await lorebookSnapshotService.replaceEmbeddedInVault(decision);
      dismissReplacement(decision);
      if (pendingReplacementRef.current === decision) reportLinkedConflicts(conflicts);
    } catch (error) {
      if (pendingReplacementRef.current !== decision) return;
      if (error instanceof EmbeddedBookDecisionExpired) dismissReplacement(decision);
      else if (!localDraftError(decision.vault)) setReplaceAttempt(current => current === attempt
        ? { decision, error: error instanceof Error ? error.message : 'Could not copy the lorebook.' } : current);
      showEphemeralToast({
        type: 'error',
        title: t('Could not replace vault lorebook'),
        message: error instanceof Error ? t(error.message) : t('Could not copy the lorebook.'),
      });
    } finally {
      replacementCommitsRef.current.delete(decision);
      releaseCommit?.();
      if (replacingDecisionRef.current === decision) replacingDecisionRef.current = null;
      setReplaceAttempt(current => current === attempt ? null : current);
    }
  }, [dismissReplacement, flushLocalLorebook, localDraftError, lorebookId,
    pendingReplacement, reportLinkedConflicts, t]);

  useEffect(() => {
    if (!lorebookId) return;
    let released = false;
    const flushEditor = async () => {
      if (released || currentLorebookIdRef.current !== lorebookId) return;
      await flushPendingLorebook();
      const owner = currentLorebookRef.current;
      if (owner?.id === lorebookId && localDraftError(owner)) throw new Error('Review the unsaved lorebook edits before continuing.');
    };
    const flushLocalEditor = async () => {
      if (!released && currentLorebookIdRef.current === lorebookId) await flushLocalLorebook();
    };
    const unregister = registerChatEditor('lorebook', lorebookId, flushEditor, () => workspaceRef.current, flushLocalEditor);
    return () => {
      released = true;
      if (currentLorebookIdRef.current === lorebookId) void flushLocalLorebook().catch(console.error);
      unregister();
    };
  }, [flushLocalLorebook, flushPendingLorebook, localDraftError, lorebookId]);

  const acknowledgedChatIntent = useRef<ChatWorkspaceIntent | undefined>(undefined);
  useEffect(() => {
    if (!chatIntent || chatIntent.ownerId !== lorebookId || acknowledgedChatIntent.current === chatIntent) return;
    const openAgent = chatIntent.panel === 'agent';
    if (isChatOpen && agentMode === openAgent) {
      acknowledgedChatIntent.current = chatIntent;
      chatIntent.acknowledge();
      return;
    }
    setAgentMode(openAgent);
    setIsChatOpen(true);
  }, [agentMode, chatIntent, isChatOpen, lorebookId, setAgentMode]);

  const loadFindReplaceBook = useCallback(async (): Promise<FindReplaceCard | null> => {
    try {
      const prepared = await withPreparedVault(book => ({ book: book.book, vault: captureVaultRevision(book) }));
      return prepared?.value ?? null;
    } catch (error) {
      showSaveError(error);
      return null;
    }
  }, [showSaveError, withPreparedVault]);

  const saveFindReplaceBook = useCallback(
    async (lorebook: VaultLorebook, book: CharacterBook, bodyChanges: FindReplaceBodyChanges): Promise<VaultLorebook> => {
      const change = diffEmbeddedBook(lorebook.book, book, bodyChanges);
      if (!change) return lorebook;
      const copy = await lorebookAttachmentService.stageVaultCopy(lorebook.id, {}, { revision: lorebook, change });
      await lorebookAttachmentService.writeDeferredVaultCopy(copy);
      return lorebookAttachmentService.readVaultDecision(lorebook.id, { createdAt: lorebook.createdAt });
    }, [],
  );

  const { showReplacedToast } = findReplace;
  const applyFindReplaceResult = useCallback(
    async (before: FindReplaceCard, after: FindReplaceCard, summary: { count: number; places: number }, bodyChanges: FindReplaceBodyChanges): Promise<boolean> => {
      if (!before.vault || !before.book || !after.book) return false;
      const { vault: selected, book: previousBook } = before;
      const replacement = after.book;
      try {
        await waitForReplacementCommit(selected);
        const applied = await withPreparedVault(async latest => {
          await validateVaultSource(selected, latest, true);
          if (!sameFindReplaceCard({ book: latest.book }, before)) return;
          await lorebookSnapshotService.createFromLorebook(latest, 'replace');
          return saveFindReplaceBook(latest, replacement, bodyChanges);
        });
        const saved = applied?.value;
        if (!saved) return false;
        showReplacedToast(summary, async () => {
          try {
            await waitForReplacementCommit(saved);
            const undone = await withPreparedVault(async current => {
              await validateVaultSource(captureVaultRevision(saved), current, true);
              return saveFindReplaceBook(current, previousBook, invertBodyChanges(previousBook, bodyChanges));
            });
            if (undone) showUndoneToast();
            else showUndoRefusedToast();
          } catch (error) {
            if (error instanceof EmbeddedBookDecisionExpired) showUndoRefusedToast();
            else showSaveError(error);
          }
        });
        return true;
      } catch (error) {
        if (!(error instanceof EmbeddedBookDecisionExpired)) showSaveError(error);
        return false;
      }
    },
    [saveFindReplaceBook, showReplacedToast, showSaveError, waitForReplacementCommit, withPreparedVault],
  );

  const openFindReplaceTarget = useCallback((targetId: string) => {
    const [kind, key] = targetId.split(':');
    if (kind === 'entry') setLorebookFocusEntry({ id: Number(key), nonce: Date.now() });
  }, []);

  const handleClose = useCallback(async () => {
    const owner = currentLorebookRef.current;
    if (!owner) return;
    const request = beginChatEditorOpen();
    try {
      await completeChatEditorHandoff(async () => owner, (closing) => {
        if (isCurrentVault(closing)) closeLorebook();
      }, { request });
    } catch (error) {
      if (error instanceof ChatEditorHandoffSuperseded || !request.isCurrent() || !isCurrentVault(owner) || localDraftError(owner)) return;
      const deliveryFailed = await isActiveDeliveryError(error, owner);
      if (!deliveryFailed && request.isCurrent() && isCurrentVault(owner)) showSaveError(error);
    }
  }, [closeLorebook, isActiveDeliveryError, isCurrentVault, localDraftError, showSaveError]);

  const handleOpenLinkedCharacter = useCallback(
    async (selection: LinkedCharacterSelection, expected?: EmbeddedBookReplacementDecision) => {
      const owner = currentLorebookRef.current;
      if (!owner) return;
      const request = beginChatEditorOpen();
      setLinkedOpenFailure(null);
      let decision = expected;
      try {
        if (!decision) {
          const prepared = await withPreparedVault(async vault => {
            request.assertCurrent();
            const { decision: linked } = await lorebookAttachmentService.prepareCharacterDecision(selection.id, {
              ...selection, vault: captureVaultRevision(vault),
            });
            request.assertCurrent();
            return linked;
          });
          if (!prepared) return;
          decision = prepared.value;
        }
        if (isCurrentVault(owner)) await openCharacter(selection.id, { linkedDecision: decision, request });
      } catch (error) {
        if (!request.isCurrent() || error instanceof ChatEditorHandoffSuperseded || !isCurrentVault(owner) || localDraftError(owner)) return;
        if (await isActiveDeliveryError(error, owner) || !request.isCurrent() || !isCurrentVault(owner)) return;
        if (!(error instanceof EmbeddedBookDecisionExpired)) {
          setLinkedOpenFailure({
            owner: { id: owner.id, createdAt: owner.createdAt },
            selection,
            decision,
            message: error instanceof Error ? error.message : 'Please try again.',
          });
        } else {
          showSaveError(error);
        }
      }
    },
    [isActiveDeliveryError, isCurrentVault, localDraftError, openCharacter, showSaveError, withPreparedVault],
  );

  const toggleChat = () => setIsChatOpen((open) => !open);

  const chatModeSwitch = (
    <ChatModeSwitch
      mode={agentMode ? 'agent' : 'orion'}
      onChange={(mode) => setAgentMode(mode === 'agent')}
    />
  );

  if (!currentLorebook) {
    return (
      <div className="flex h-dvh items-center justify-center bg-bg text-fg-muted">
        <Loader2 className="h-6 w-6 animate-spin" />
      </div>
    );
  }

  return (
    <div ref={workspaceRef} className="h-dvh w-full flex flex-col bg-bg overflow-hidden">
      <header className="h-16 flex items-center justify-between px-2 sm:px-4 md:px-6 bg-surface/60 backdrop-blur-xl border-b border-border/60 shrink-0 kb-open:[&:not(:focus-within)]:hidden">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3 md:gap-4">
          <button
            type="button"
            onClick={() => void handleClose()}
            className="p-2 text-fg-muted hover:text-accent hover:bg-accent-soft rounded-xl transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-accent active:scale-95 shrink-0"
            title={t('Back to vault')}
          >
            <ArrowLeft className="w-5 h-5" />
          </button>

          <div className="flex items-center gap-2 md:gap-3 min-w-0">
            <div className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-hover sm:flex md:h-10 md:w-10">
              <Book className="h-4 w-4 text-accent md:h-5 md:w-5" />
            </div>
            <div className="min-w-0">
              <input
                type="text"
                value={titleDraft}
                disabled={isReplacingFromEmbedded}
                onChange={(e) => {
                  if (replacingDecisionRef.current && replacingDecisionRef.current === pendingReplacementRef.current) return;
                  if (!titleDirtyRef.current) titleBaseRef.current = currentLorebook;
                  titleDirtyRef.current = true;
                  titleDraftRef.current = e.target.value;
                  setTitleDraft(e.target.value);
                }}
                onBlur={() => void handleTitleBlur()}
                className="w-full max-w-64 truncate bg-transparent font-semibold text-fg text-sm md:text-base outline-none focus:ring-0"
                aria-label={t('Lorebook name')}
              />
              <p className={`text-xs truncate ${agentRunning ? 'block' : 'hidden sm:block'}`}>
                <span className={`text-fg-muted ${agentRunning ? 'hidden sm:inline' : ''}`}>
                  {entryCount} entr{entryCount === 1 ? 'y' : 'ies'}
                  {totalTokens > 0 ? t(' · {value1} tokens', { value1: totalTokens.toLocaleString() }) : ''}
                  {isSaving ? t(' · Saving…') : ''}
                </span>
                {agentRunning ? (
                  <span
                    role="status"
                    aria-live="polite"
                    title={t('New entries appear when the run finishes. Use Snapshots to roll back.')}
                    className="text-accent animate-pulse sm:ml-2"
                  >
                    {t('Agent writing')}
                  </span>
                ) : null}
              </p>
            </div>
          </div>
        </div>

        <div inert={isReplacingFromEmbedded} className="flex shrink-0 items-center gap-0.5 sm:gap-1 md:gap-2">
          {isMobile ? (
            <button
              type="button"
              onClick={toggleChat}
              className={`p-2 rounded-lg transition-colors ${
                isChatOpen
                  ? 'bg-accent text-accent-fg'
                  : 'text-fg-muted hover:text-accent hover:bg-accent-soft'
              }`}
              title={isChatOpen ? t('Hide Ask AI Panel') : t('Show Ask AI Panel')}
              aria-pressed={isChatOpen}
            >
              <MessageSquare className="w-4 h-4 md:w-5 md:h-5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={toggleChat}
              className={`hidden lg:flex p-2 rounded-lg transition-colors ${
                isChatOpen
                  ? 'bg-accent text-accent-fg'
                  : 'text-fg-muted hover:text-accent hover:bg-accent-soft'
              }`}
              title={isChatOpen ? t('Hide Ask AI Panel') : t('Show Ask AI Panel')}
              aria-pressed={isChatOpen}
            >
              <PanelRight className="w-4 h-4" />
            </button>
          )}

          <div className="h-6 w-px bg-hover mx-1 hidden sm:block" />

          <LinkedCharactersMenu
            lorebookId={currentLorebook.id}
            onOpenCharacter={handleOpenLinkedCharacter}
          />

          <button
            type="button"
            onClick={findReplace.open}
            className={HEADER_ACTION_CLASS}
            title={t('Find & Replace (Ctrl+Shift+F)')}
          >
            <Search className="w-4 h-4" />
            <span className="hidden md:inline">{t('Find')}</span>
          </button>
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            className={HEADER_ACTION_CLASS}
            title={t('Open revisions')}
          >
            <History className="w-4 h-4" />
            <span className="hidden md:inline">{t('Snapshots')}</span>
          </button>
          <button
            type="button"
            onClick={() => setIsSettingsOpen(true)}
            className={HEADER_ACTION_CLASS}
            title={t('AI Settings')}
          >
            <Settings className="w-4 h-4" />
            <span className="hidden md:inline">{t('Settings')}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleExportLorebook()}
            className={HEADER_ACTION_CLASS}
            title={t('Export SillyTavern JSON')}
          >
            <Download className="w-4 h-4" />
            <span className="hidden md:inline">{t('Export')}</span>
          </button>
        </div>
      </header>

      {sameVaultOwner(linkedSyncFailure, currentLorebook) && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/40 bg-warning-soft px-4 py-2 text-sm text-warning-soft-fg">
          <p className="flex-1" role="alert">{t('Could not update linked characters.')}</p>
          <button type="button" className="rounded-lg px-3 py-1.5 hover:bg-hover" onClick={() => void flushLinkedSync(true, currentLorebook)}>
            {t('Retry linked sync')}
          </button>
        </div>
      )}

      {activeBookWriteFailure && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/40 bg-warning-soft px-4 py-2 text-sm text-warning-soft-fg">
          <p className="flex-1" role="alert">{t(unsavedMetadata ? 'Your lorebook edits are still unsaved.' : 'Your lorebook body edits are still unsaved.')}</p>
          <button type="button" disabled={isSaving} className="rounded-lg px-3 py-1.5 hover:bg-hover" onClick={() => void retryBookWrites(currentLorebook)}>
            {t('Retry lorebook save')}
          </button>
          <button type="button" disabled={isSaving} className="rounded-lg px-3 py-1.5 hover:bg-hover" onClick={() => void discardBookWrites(currentLorebook)}>
            {t(unsavedMetadata ? 'Discard unsaved edits' : 'Discard unsaved body edits')}
          </button>
        </div>
      )}

      {displayedKeyReview.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-start gap-2 border-b border-warning/40 bg-warning-soft px-4 py-2 text-sm text-warning-soft-fg">
          <div className="min-w-0 flex-1" role="alert">
            <p>{t('Review the unsaved lorebook keys before continuing.')}</p>
            <ul className="mt-1 space-y-1">
              {displayedKeyReview.map(({ entry, field, text }, index) => (
                <li key={index}>
                  <span className="font-semibold">{entry.comment || entry.name || t('Entry #{id}', { id: entry.id })} · {t(field === 'keys' ? 'Primary keys' : 'Secondary Keys')}</span>
                  <p className="whitespace-pre-wrap break-words">{text || t('(empty)')}</p>
                </li>
              ))}
            </ul>
          </div>
          <button type="button" className="rounded-lg px-3 py-1.5 hover:bg-hover" onClick={() => updateKeyReview(keyReviewRef.current.filter(draft => draft.revision.id !== lorebookId))}>
            {t('Keep saved values')}
          </button>
        </div>
      )}

      {pendingReplacement?.vault.id === currentLorebook.id && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-warning/40 bg-warning-soft px-4 py-2 text-sm text-warning-soft-fg">
          <p className="flex-1">
            {t('The embedded lorebook differs. Replacing this vault book will overwrite its entries and settings.')}
          </p>
          {activeReplaceAttempt?.error && <p role="alert">{t(activeReplaceAttempt.error)}</p>}
          <button type="button" disabled={isReplacingFromEmbedded} className="rounded-lg px-3 py-1.5 hover:bg-hover" onClick={() => dismissReplacement(pendingReplacement)}>
            {t(activeReplaceAttempt?.error ? 'Discard' : 'Keep vault book')}
          </button>
          <button type="button" disabled={isReplacingFromEmbedded} className="rounded-lg bg-danger px-3 py-1.5 text-white hover:opacity-90" onClick={() => void handleReplaceFromEmbedded()}>
            {t(activeReplaceAttempt?.error ? 'Retry' : 'Replace vault book')}
          </button>
        </div>
      )}
      <ConfirmDialog
        open={activeLinkedOpenFailure !== null}
        title={t('Could not open linked character')}
        message={activeLinkedOpenFailure?.message ?? ''}
        confirmLabel={t('Retry')}
        cancelLabel={t('Discard')}
        onConfirm={() => {
          if (activeLinkedOpenFailure) {
            void handleOpenLinkedCharacter(activeLinkedOpenFailure.selection, activeLinkedOpenFailure.decision);
          }
        }}
        onCancel={() => setLinkedOpenFailure(null)}
      />

      {isMobile && isChatOpen && (
        <button
          type="button"
          aria-label={t('Close AI panel')}
          className="fixed inset-0 z-30 bg-overlay backdrop-blur-sm lg:hidden"
          onClick={() => setIsChatOpen(false)}
        />
      )}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <main inert={isReplacingFromEmbedded} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <LorebookEditor
            lorebook={currentLorebook.book}
            vaultDraft={{ revision: currentLorebook, onSave: handleVaultBookEdit, bodyConflicts, dismissBodyConflict }}
            onExport={handleExportLorebook}
            setSelectedText={setSelectedText}
            contextSectionIds={['lorebook']}
            aiConfig={aiConfig}
            samplerSettings={samplerSettings}
            promptSettings={promptSettings}
            promptModels={promptModels}
            getContextContent={getContextContent}
            activeSection="lorebook"
            fontSize={fontSize}
            onFontSizeChange={handleFontSizeChange}
            characterName={currentLorebook.name}
            spellcheck={spellcheck}
            markdownImageOpenLinks={markdownImageOpenLinks}
            roleplayHighlight={roleplayHighlight}
            focusEntry={lorebookFocusEntry}
            customContext={{
              ownerId: currentLorebook.id,
              meta: customContextMeta,
              onSetEnabled: setCustomContextEnabled,
              onSave: saveCustomContext,
              onClear: clearCustomContext,
            }}
          />
        </main>

        <aside
          className={`
            relative z-40 flex shrink-0 flex-col bg-bg
            max-lg:fixed max-lg:inset-y-0 max-lg:right-0 max-lg:h-dvh max-lg:max-w-[min(24rem,90vw)] max-lg:shadow-2xl
            ${isChatOpen ? 'max-lg:translate-x-0' : 'max-lg:translate-x-full'}
            ${isChatOpen && !isMobile ? 'border-l border-border' : ''}
            ${!isChatOpen && !isMobile ? 'w-0 overflow-hidden opacity-0' : ''}
            ${isChatResizing ? '' : 'transition-all duration-300 ease-in-out'}
          `}
          style={
            !isMobile
              ? { width: isChatOpen ? chatPanelWidth : 0 }
              : isChatOpen
                ? { width: 'min(24rem, 90vw)' }
                : undefined
          }
        >
          {isChatOpen && !isMobile && (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label={t('Resize AI panel')}
              title={t('Drag to resize')}
              onPointerDown={onChatResizePointerDown}
              className="absolute bottom-0 left-0 top-0 z-10 -ml-0.5 w-1.5 cursor-col-resize touch-none group max-lg:hidden"
            >
              <div className="absolute inset-y-0 left-1/2 w-0.5 -translate-x-1/2 bg-transparent transition-colors group-hover:bg-accent/60 group-active:bg-accent" />
            </div>
          )}

          {isChatOpen && (
            <div key={currentLorebook.id} className="flex h-full min-h-0 w-full flex-col">
              {agentMode ? (
                <LorebookAgentChat
                  aiConfig={agentAiConfig}
                  samplerSettings={samplerSettings}
                  promptSettings={promptSettings}
                  getBook={getAgentBook}
                  entryIdentityRemaps={currentLorebook.entryIdentityRemaps}
                  chatOwnerId={currentLorebook.id}
                  customContextIncluded={
                    customContextMeta.enabled && customContextMeta.charLength > 0
                  }
                  customContextCharLength={
                    customContextMeta.enabled ? customContextMeta.charLength : 0
                  }
                  headerLeading={chatModeSwitch}
                  onClose={() => setIsChatOpen(false)}
                  onOpenTarget={openAgentTarget}
                  requireReview={requireAgentReview}
                  keepEdits={agentKeepEdits}
                  skills={agentSkills}
                />
              ) : (
                <AIChatPanel
                  selectedText={selectedText}
                  contextEntryIds={['lorebook']}
                  customContextIncluded={
                    customContextMeta.enabled && customContextMeta.charLength > 0
                  }
                  aiConfig={aiConfig}
                  samplerSettings={samplerSettings}
                  promptSettings={promptSettings}
                  onComplete={() => {}}
                  activeSection="lorebook"
                  onClose={() => setIsChatOpen(false)}
                  isMobile={isMobile}
                  chatOwnerType="lorebook"
                  chatOwnerId={currentLorebook.id}
                  headerLeading={chatModeSwitch}
                />
              )}
            </div>
          )}
        </aside>
      </div>

      {historyOpen && (
        <LorebookHistoryModal
          key={JSON.stringify([currentLorebook.id, currentLorebook.createdAt])}
          lorebookId={currentLorebook.id}
          onClose={() => setHistoryOpen(false)}
          withPreparedVault={withPreparedVault}
          onToast={(type, title, message) => {
            showEphemeralToast({ type, title, message, durationMs: 3500 });
          }}
        />
      )}

      <FindReplaceModal
        isOpen={findReplace.isOpen}
        onClose={findReplace.close}
        loadCard={loadFindReplaceBook}
        onApply={applyFindReplaceResult}
        onJump={openFindReplaceTarget}
        prefill={findReplace.prefill}
        requiredTargetIds={REQUIRED_FIND_TARGETS}
      />

      <CharacterSettingsPanel
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        reloadSettings={refreshSettings}
      />

      <span className="sr-only" aria-hidden>
        {selectedText}
      </span>
    </div>
  );
}
