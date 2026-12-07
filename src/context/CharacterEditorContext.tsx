/**
 * @fileoverview Character editor context provider component.
 * @module context/CharacterEditorContext
 */

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { characterDb } from '../db/CharacterDatabase';
import { characterContextChunks } from '../services/OrionSessionRunner';
import type { Character, CharacterBook, CharacterSection, SnapshotMetadata, SnapshotDiffEntry, CustomContextMeta, UpdateCharacterInput } from '../db/characterTypes';
import type {
  SamplerSettings,
  AIConfig,
  PromptSettings,
  PromptModelBinding,
  PromptModelMap,
  MacroHighlightSettings,
  RoleplayHighlightSettings,
  AgentSkill,
  SpellcheckSettings,
  ToolbarConfig,
} from '../db/characterTypes';
import {
  DEFAULT_SETTINGS,
  DEFAULT_SECTION_ORDER,
  CHARACTER_SECTIONS,
  DEFAULT_SPELLCHECK_SETTINGS,
  DEFAULT_MARKDOWN_IMAGE_OPEN_LINKS,
  DEFAULT_REQUIRE_AGENT_REVIEW,
  DEFAULT_AGENT_KEEP_EDITS,
  DEFAULT_CREATOR_NOTES_REMOTE_WARNING,
  DEFAULT_MACRO_AUTO_CONVERT,
  EMPTY_CUSTOM_CONTEXT_META,
  lorebookAttachmentIdentity,
  sameLorebookAttachment,
  normalizeDefaultChatPanel,
  normalizeMacroHighlight,
  normalizeRoleplayHighlight,
} from '../db/characterTypes';
import { activeAgentSkills } from '../services/agentSkills';
import { applyModelBinding, normalizePromptModelMap } from '../services/resolveOperationConfig';
import { applyMacroHighlightColors } from '../editor/extensions/macroHighlight';
import { setMacroAutoConvert } from '../editor/extensions/characterMacroHelper';
import type { SectionMeta } from '../db/characterTypes';
import { bindSpellcheckCallbacks } from '../editor/extensions/spellcheck';
import { useCharacterContext } from './useCharacterContext';
import { CharacterEditorContext, type CharacterEditorContextValue, type SaveStatus, type AIOperation, type ManualSnapshotResult } from './characterEditorContextTypes';
import { characterSettingsService } from '../services/CharacterSettingsService';
import { characterSnapshotService } from '../services/CharacterSnapshotService';
import {
  customContextService,
  formatCustomContextChunk,
} from '../services/CustomContextService';
import { loadSnapshotDiff, openHistoryAfterFlush } from '../services/historyLifecycle';
import {
  captureEmbeddedDraftBase, EmbeddedBookDecisionExpired, EmbeddedDraftConflict, lorebookAttachmentService,
  mergeEmbeddedDraftBases, rebaseEmbeddedBookEdits,
  type EmbeddedBookReplacementDecision, type EmbeddedDraftBase, type SavedEmbeddedSync,
} from '../services/LorebookAttachmentService';
import { BodyAcceptanceExpired, BodyChangeTracker, cardBodyRevision } from '../services/lorebookBodyChanges';
import {
  diffEmbeddedBook, discardExpiredEntryConfirmation, EntryConfirmationExpired, remapEmbeddedBookEdit,
  splitDependentEntryEdits, type EmbeddedBookEdit,
} from '../services/embeddedBookEdits';
import { generateThumbnail } from '../utils/thumbnail';
import { showEphemeralToast } from '../utils/ephemeralToast';
import { registerPendingSaveDiscard } from '../utils/characterPendingSaveDiscard';
import { useSaveEditorFontSize } from '../hooks/useSaveEditorFontSize';

const CENTRAL_SAVE_DEBOUNCE_MS = 500;

interface BlockedEmbeddedDraft {
  characterId: string;
  input: UpdateCharacterInput;
  draft?: EmbeddedDraftBase;
  conflict: EmbeddedDraftConflict;
}

interface CharacterUpdateBatch {
  input: UpdateCharacterInput;
  draft?: EmbeddedDraftBase;
  ownerCreatedAt?: string;
  extensionsDraft?: ExtensionsDraft;
  result: Promise<Character>;
  resolve: (character: Character) => void;
  reject: (error: unknown) => void;
}

interface ExtensionsDraft {
  characterId: string;
  createdAt: string;
  text: string;
}

interface CharacterBookSync {
  characterId: string;
  queue: Promise<void>;
  failure?: { save?: SavedEmbeddedSync; error: unknown };
}

function setBatchBookEdits(batch: Pick<CharacterUpdateBatch, 'input' | 'draft'>, edits: EmbeddedBookEdit[]) {
  if (edits.length && batch.draft) {
    batch.draft = { ...batch.draft, edits };
    return;
  }
  const data = { ...batch.input.data };
  delete data.characterBook;
  batch.input = { ...batch.input };
  if (Object.keys(data).length) batch.input.data = data;
  else delete batch.input.data;
  batch.draft = undefined;
}

/**
 * Props for the CharacterEditorProvider component
 */
interface CharacterEditorProviderProps {
  children: React.ReactNode;
}

/**
 * CharacterEditorProvider - Provides character editor state and operations
 * 
 * Features:
 * - Current character management
 * - Debounced save functionality
 * - Save status tracking
 * - AI settings and context management
 * 
 * @param props - Component props
 * @returns React element
 */
export default function CharacterEditorProvider({ children }: CharacterEditorProviderProps): React.ReactElement {
  const {
    currentCharacter,
    updateCharacter: updateCharacterBase,
    updateSpecField: updateSpecFieldBase,
    settings,
  } = useCharacterContext();
  const currentCharacterId = currentCharacter?.id ?? null;
  const observedAttachment = useLiveQuery(async () => currentCharacterId ? {
    characterId: currentCharacterId,
    identity: lorebookAttachmentIdentity(await characterDb.getCharacterLorebookAttachments(currentCharacterId)),
  } : undefined, [currentCharacterId]);
  const lorebookAttachment = observedAttachment?.characterId === currentCharacterId ? observedAttachment.identity : undefined;
  
  const [activeSection, setActiveSection] = useState<CharacterSection>('name');
  const [isDirty, setIsDirty] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved');
  const blockedDraftsRef = useRef<BlockedEmbeddedDraft[]>([]);
  const [blockedDrafts, setBlockedDrafts] = useState<BlockedEmbeddedDraft[]>([]);
  const blockedDraft = blockedDrafts.find(draft => draft.characterId === currentCharacterId);
  const [fontSize, setFontSizeState] = useState(16);
  const [sectionOrder, setSectionOrder] = useState<CharacterSection[]>([...DEFAULT_SECTION_ORDER]);
  const [hiddenSections, setHiddenSections] = useState<CharacterSection[]>([]);
  const [spellcheck, setSpellcheckState] = useState<SpellcheckSettings>({ ...DEFAULT_SPELLCHECK_SETTINGS });
  const [markdownImageOpenLinks, setMarkdownImageOpenLinks] = useState(DEFAULT_MARKDOWN_IMAGE_OPEN_LINKS);
  const [defaultChatPanel, setDefaultChatPanel] = useState(() =>
    normalizeDefaultChatPanel(settings?.ui.defaultChatPanel),
  );
  const [requireAgentReview, setRequireAgentReview] = useState(
    () => settings?.ui.requireAgentReview ?? DEFAULT_REQUIRE_AGENT_REVIEW,
  );
  const [agentKeepEdits, setAgentKeepEdits] = useState(
    () => settings?.ui.agentKeepEdits ?? DEFAULT_AGENT_KEEP_EDITS,
  );
  const [agentSkills, setAgentSkills] = useState<readonly AgentSkill[]>(
    () => activeAgentSkills(settings),
  );
  const [creatorNotesRemoteWarning, setCreatorNotesRemoteWarning] = useState(
    () => settings?.ui.creatorNotesRemoteWarning ?? DEFAULT_CREATOR_NOTES_REMOTE_WARNING,
  );
  const [roleplayHighlight, setRoleplayHighlight] = useState<RoleplayHighlightSettings>(() =>
    normalizeRoleplayHighlight(settings?.ui.roleplayHighlight),
  );
  const [macroHighlight, setMacroHighlight] = useState<MacroHighlightSettings>(() =>
    normalizeMacroHighlight(settings?.ui.macroHighlight),
  );
  
  // AI-related state
  const [selectedText, setSelectedText] = useState('');
  /** User-selected AI context pins (global settings; not auto-tied to active section) */
  const [contextSectionIds, setContextSectionIdsState] = useState<CharacterSection[]>([]);
  /** Lightweight custom-context meta only (no body text in memory) */
  const [customContextMeta, setCustomContextMeta] = useState<CustomContextMeta>({
    ...EMPTY_CUSTOM_CONTEXT_META,
  });
  const [aiConfig, setAIConfig] = useState<AIConfig>(DEFAULT_SETTINGS.ai);
  const [samplerSettings, setSamplerSettings] = useState<SamplerSettings>(DEFAULT_SETTINGS.sampler);
  const [promptSettings, setPromptSettings] = useState<PromptSettings>(DEFAULT_SETTINGS.prompts);
  const [promptModels, setPromptModels] = useState<PromptModelMap>({});
  const [toolbarConfig, setToolbarConfig] = useState<ToolbarConfig>(DEFAULT_SETTINGS.toolbar);
  const [agentModel, setAgentModel] = useState<PromptModelBinding | undefined>(undefined);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [isOpeningHistory, setIsOpeningHistory] = useState(false);
  const isOpeningHistoryRef = useRef(false);
  const [snapshotMetadata, setSnapshotMetadata] = useState<SnapshotMetadata[]>([]);
  const [isSnapshotsLoading, setIsSnapshotsLoading] = useState(false);
  const specWritesRef = useRef<Map<string, Promise<Character>>>(new Map());
  const specSaveTimerRef = useRef<Map<string, number>>(new Map());
  // Boxed so each queued edit has its own identity: a commit clears only the entry it wrote,
  // even when a later edit queued the same string.
  const specPendingValueRef = useRef<Map<string, { value: string | string[]; createdAt: string }>>(new Map());
  const failedSpecWritesRef = useRef<Map<string, { error: unknown }>>(new Map());
  const [specDrafts, setSpecDrafts] = useState<Record<string, { value: string | string[]; failed: boolean }>>({});
  const specPendingResolversRef = useRef<Map<string, {
    resolve: Array<(value: Character) => void>;
    reject: Array<(reason?: unknown) => void>;
  }>>(new Map());
  const updateCharacterSaveTimerRef = useRef<Map<string, number>>(new Map());
  const pendingCharacterUpdatesRef = useRef<Map<string, CharacterUpdateBatch>>(new Map());
  const readyCharacterUpdatesRef = useRef<Map<string, CharacterUpdateBatch[]>>(new Map());
  const characterWritesRef = useRef<Map<string, Promise<Character>>>(new Map());
  const failedCharacterWritesRef = useRef<Map<string, { batch: CharacterUpdateBatch; error: unknown }>>(new Map());
  const [failedCharacterOwner, setFailedCharacterOwner] = useState<string | null>(null);
  const [discardedExtensionsRevision, setDiscardedExtensionsRevision] = useState(0);
  const [extensionsDraft, setExtensionsDraft] = useState<ExtensionsDraft | null>(null);
  /** Request keys whose last save failed; cleared when that key saves again. */
  const failedSaveKeysRef = useRef<Set<string>>(new Set());
  const lastGreetingIndexRef = useRef<Map<string, number>>(new Map());
  const creatorNotesDockedRef = useRef<Set<string>>(new Set());
  const openedCharacterIdRef = useRef<string | null>(null);
  const currentCharacterRef = useRef<Character | null>(currentCharacter);
  const selectedTextRef = useRef(selectedText);
  const isHistoryOpenRef = useRef(isHistoryOpen);
  const linkedBookSyncRef = useRef<CharacterBookSync | null>(null);
  const [failedLinkedSyncOwner, setFailedLinkedSyncOwner] = useState<string | null>(null);

  useEffect(() => {
    currentCharacterRef.current = currentCharacter;
  }, [currentCharacter]);

  useEffect(() => {
    selectedTextRef.current = selectedText;
  }, [selectedText]);

  useEffect(() => {
    isHistoryOpenRef.current = isHistoryOpen;
  }, [isHistoryOpen]);

  const refreshSnapshotsForCharacter = useCallback(async (characterId: string) => {
    setIsSnapshotsLoading(true);
    try {
      const metadata = await characterSnapshotService.listSnapshotMetadata(characterId);
      setSnapshotMetadata(metadata);
    } catch (error) {
      console.error('Failed to load snapshots:', error);
    } finally {
      setIsSnapshotsLoading(false);
    }
  }, []);

  const refreshSnapshots = useCallback(async () => {
    if (!currentCharacterId) {
      setSnapshotMetadata([]);
      return;
    }

    await refreshSnapshotsForCharacter(currentCharacterId);
  }, [currentCharacterId, refreshSnapshotsForCharacter]);

  const createSnapshotFromCharacter = useCallback(async (character: Character, source: 'manual' | 'rollback') => {
    try {
      const snapshot = await characterSnapshotService.createSnapshot(character, source);
      if (isHistoryOpenRef.current) {
        await refreshSnapshotsForCharacter(character.id);
      }
      return snapshot;
    } catch (error) {
      console.error(`Failed to create ${source} snapshot:`, error);
      return null;
    }
  }, [refreshSnapshotsForCharacter]);

  // One field finishing must not report "Saved" while another is still queued or has failed.
  const settleSaveStatus = useCallback(() => {
    if (failedSaveKeysRef.current.size > 0) {
      setSaveStatus('error');
      return;
    }
    const hasPending =
      updateCharacterSaveTimerRef.current.size > 0
      || specSaveTimerRef.current.size > 0
      || pendingCharacterUpdatesRef.current.size > 0
      || readyCharacterUpdatesRef.current.size > 0
      || characterWritesRef.current.size > 0
      || specPendingValueRef.current.size > 0;
    if (hasPending) {
      setSaveStatus('saving');
      return;
    }
    setIsDirty(false);
    setSaveStatus('saved');
  }, []);

  const enqueueLinkedBookSync = useCallback((sync: CharacterBookSync, save?: SavedEmbeddedSync) => {
    sync.queue = sync.queue.then(async () => {
      if (save && sync.failure) {
        sync.failure.save = save;
        return;
      }
      let pending = save ?? sync.failure?.save;
      try {
        const vaultConflict = !pending && await lorebookAttachmentService.resumeVaultCopyToCard(sync.characterId);
        pending ??= await lorebookAttachmentService.readPendingEmbeddedSync(sync.characterId);
        const result = pending && await lorebookAttachmentService.syncSavedEmbedded(pending);
        if ((vaultConflict || result?.conflict) && linkedBookSyncRef.current === sync) {
          showEphemeralToast({
            type: 'info', title: 'Linked lorebook sync is pending',
            message: 'The linked lorebook changed. Reopen it from the character to review the replacement again.',
          });
        }
        sync.failure = undefined;
        if (linkedBookSyncRef.current === sync) setFailedLinkedSyncOwner(null);
      } catch (error) {
        sync.failure = { save: pending, error };
        if (linkedBookSyncRef.current === sync) setFailedLinkedSyncOwner(sync.characterId);
      }
    });
    return sync.queue;
  }, []);

  useEffect(() => {
    linkedBookSyncRef.current = null;
    setFailedLinkedSyncOwner(null);
    if (!currentCharacterId || !currentCharacterRef.current?.data.characterBook) return;
    const sync = { characterId: currentCharacterId, queue: Promise.resolve() };
    linkedBookSyncRef.current = sync;
    void enqueueLinkedBookSync(sync);
  }, [currentCharacterId, enqueueLinkedBookSync]);

  const retryLinkedBookSync = useCallback(async () => {
    const sync = linkedBookSyncRef.current;
    if (sync?.characterId === currentCharacterRef.current?.id && sync?.failure) {
      await enqueueLinkedBookSync(sync);
    }
  }, [enqueueLinkedBookSync]);

  const clearResolvedLinkedSync = useCallback(async () => {
    const sync = linkedBookSyncRef.current;
    const failure = sync?.failure;
    if (!sync || !failure) return;
    const queue = sync.queue;
    const link = await characterDb.getCharacterLorebookAttachments(sync.characterId);
    const attachment = lorebookAttachmentIdentity(link);
    if (attachment && [link?.pendingEmbeddedSync, link?.pendingVaultSync]
      .some(job => sameLorebookAttachment(job?.attachment, attachment))) return;
    if (linkedBookSyncRef.current !== sync || sync.failure !== failure || sync.queue !== queue) return;
    sync.failure = undefined;
    setFailedLinkedSyncOwner(null);
  }, []);

  const saveCharacter = useCallback(async (
    characterId: string,
    input: UpdateCharacterInput,
    replace = false,
    draft?: EmbeddedDraftBase,
    ownerCreatedAt?: string,
  ): Promise<Character> => {
    if (replace) {
      const sync = linkedBookSyncRef.current;
      await sync?.queue;
      if (sync?.failure) {
        await clearResolvedLinkedSync();
        if (sync.failure) throw sync.failure.error;
      }
      return updateCharacterBase(characterId, input, true);
    }
    return updateCharacterBase(characterId, input, false, (save) => {
      let sync = linkedBookSyncRef.current;
      if (!sync || sync.characterId !== characterId) {
        sync = { characterId, queue: Promise.resolve() };
        linkedBookSyncRef.current = sync;
      }
      void enqueueLinkedBookSync(sync, save);
    }, draft, ownerCreatedAt);
  }, [clearResolvedLinkedSync, enqueueLinkedBookSync, updateCharacterBase]);

  const updateBlockedDrafts = useCallback((update: (drafts: BlockedEmbeddedDraft[]) => BlockedEmbeddedDraft[]) => {
    blockedDraftsRef.current = update(blockedDraftsRef.current);
    setBlockedDrafts(blockedDraftsRef.current);
  }, []);

  const claimCharacterUpdate = useCallback((requestKey: string) => {
    window.clearTimeout(updateCharacterSaveTimerRef.current.get(requestKey));
    updateCharacterSaveTimerRef.current.delete(requestKey);
    const pending = pendingCharacterUpdatesRef.current.get(requestKey);
    const ready = readyCharacterUpdatesRef.current.get(requestKey) ?? [];
    if (pending) {
      pendingCharacterUpdatesRef.current.delete(requestKey);
      ready.push(pending);
      readyCharacterUpdatesRef.current.set(requestKey, ready);
    }
    return ready.at(-1);
  }, []);

  const saveWithConfirmationRecovery = useCallback(async (
    requestKey: string,
    characterId: string,
    batch: Pick<CharacterUpdateBatch, 'input' | 'draft' | 'ownerCreatedAt'>,
    reviewed?: Pick<CharacterUpdateBatch, 'input' | 'draft'>,
  ) => {
    for (;;) {
      const attempt = reviewed ?? batch;
      if (!Object.keys(attempt.input).length) {
        const character = await characterDb.getCharacter(characterId);
        if (!character) throw new Error('Character deleted');
        return character;
      }
      try {
        return await saveCharacter(characterId, attempt.input, false, attempt.draft, batch.ownerCreatedAt);
      } catch (error) {
        const draft = batch.draft;
        const expired = error instanceof BodyAcceptanceExpired ? error.row : error instanceof EntryConfirmationExpired ? error.entry : undefined;
        if (!expired || !draft?.edits) throw error;
        const discarded = discardExpiredEntryConfirmation(draft.edits, expired);
        if (!discarded) throw error;
        setBatchBookEdits(batch, discarded.remaining);
        const ready = readyCharacterUpdatesRef.current.get(requestKey) ?? [];
        const pending = pendingCharacterUpdatesRef.current.get(requestKey);
        for (const later of pending ? [...ready, pending] : ready) {
          if (later.draft?.edits && later.draft.revision?.createdAt === draft.revision?.createdAt) {
            setBatchBookEdits(later, discarded.filterEdits(later.draft.edits));
          }
        }
        reviewed = undefined;
        if (error instanceof Error) showEphemeralToast({ type: 'error', title: error.message });
      }
    }
  }, [saveCharacter]);

  const commitQueuedCharacterUpdates = useCallback(async (requestKey: string, characterId: string, through?: CharacterUpdateBatch) => {
    for (;;) {
      const ready = readyCharacterUpdatesRef.current.get(requestKey);
      if (!ready?.length || (through && !ready.includes(through))) return;
      const inFlight = characterWritesRef.current.get(requestKey);
      if (inFlight) {
        await inFlight.catch(() => {});
        continue;
      }
      const blocked = blockedDraftsRef.current.find(draft => draft.characterId === characterId);
      if (blocked) throw blocked.conflict;
      const retained = failedCharacterWritesRef.current.get(requestKey);
      if (retained) {
        settleSaveStatus();
        throw retained.error;
      }
      const batch = ready.shift()!;
      if (!ready.length) readyCharacterUpdatesRef.current.delete(requestKey);
      const write = saveWithConfirmationRecovery(requestKey, characterId, batch);
      characterWritesRef.current.set(requestKey, write);
      try {
        batch.resolve(await write);
        if (batch.extensionsDraft) {
          setExtensionsDraft(draft => draft === batch.extensionsDraft ? null : draft);
        }
        failedSaveKeysRef.current.delete(requestKey);
      } catch (error) {
        const expired = error instanceof EntryConfirmationExpired || error instanceof EmbeddedBookDecisionExpired;
        if (error instanceof EmbeddedDraftConflict) {
          updateBlockedDrafts(drafts => [...drafts, { characterId, input: batch.input, draft: batch.draft, conflict: error }]);
        } else if ((batch.draft || batch.input.data?.extensions !== undefined) && !expired) {
          failedCharacterWritesRef.current.set(requestKey, { batch, error });
          failedSaveKeysRef.current.add(requestKey);
          setFailedCharacterOwner(characterId);
          throw error;
        } else if (!expired) {
          failedSaveKeysRef.current.add(requestKey);
        }
        batch.reject(error);
        if (!expired || batch === through) throw error;
      } finally {
        characterWritesRef.current.delete(requestKey);
        settleSaveStatus();
      }
      if (batch === through) return;
    }
  }, [saveWithConfirmationRecovery, settleSaveStatus, updateBlockedDrafts]);

  const resolveEmbeddedDraft = useCallback(async (choice: 'saved' | 'draft') => {
    const blockedDraft = blockedDraftsRef.current.find(draft => draft.characterId === currentCharacterId);
    if (!blockedDraft) return;
    const { characterId, input, conflict } = blockedDraft;
    if (choice === 'draft' && !conflict.draftChoice) return;
    const requestKey = `${characterId}:updateCharacter`;
    if (characterWritesRef.current.has(requestKey)) return;
    const ready = readyCharacterUpdatesRef.current.get(requestKey) ?? [];
    const pending = pendingCharacterUpdatesRef.current.get(requestKey);
    const later = pending ? [...ready, pending] : ready;
    let combined = blockedDraft.draft;
    let resolving = blockedDraft;
    if (combined?.edits && conflict.draftChoice && !conflict.review?.manualBodyConflicts?.length) {
      const pendingEdits: { batch: CharacterUpdateBatch; remaining: EmbeddedBookEdit[] }[] = [];
      let expandedDraft = combined;
      for (const batch of later) {
        const base = batch.draft;
        if (!base?.edits || base.revision?.createdAt !== expandedDraft.revision?.createdAt) continue;
        const { dependent, remaining } = splitDependentEntryEdits(base.edits, expandedDraft.edits!);
        if (dependent.length) {
          expandedDraft = mergeEmbeddedDraftBases(expandedDraft, { ...base, edits: dependent })!;
          pendingEdits.push({ batch, remaining });
        }
        if (remaining.some(edit => !edit.before || !edit.after)) break;
      }
      if (pendingEdits.length) {
        const { book, revision, lorebookBodyRevisions, entryIdentityRemaps = [] } = conflict.currentBase;
        const tracker = revision && new BodyChangeTracker(cardBodyRevision(characterId, { ...revision, lorebookBodyRevisions }), book);
        try {
          const edits = expandedDraft.edits!.map(edit => remapEmbeddedBookEdit(edit, entryIdentityRemaps));
          const rebased = rebaseEmbeddedBookEdits(
            book, edits, conflict.review?.requiredEntries, conflict.fields.includes('book'), tracker,
          );
          const review = rebased.review ?? conflict.review;
          const expandedReview = review && {
            ...review, edits: rebased.review?.edits ?? expandedDraft.edits!,
            conflicts: new Map([...(conflict.review?.conflicts ?? []), ...review.conflicts]),
          };
          const expanded = new EmbeddedDraftConflict(rebased.fields, conflict.currentBase, rebased.savedChoice,
            rebased.draftChoice ?? { book: rebased.savedChoice }, expandedReview);
          for (const { batch, remaining } of pendingEdits) setBatchBookEdits(batch, remaining);
          combined = expandedDraft;
          resolving = { ...blockedDraft, draft: combined, conflict: expanded };
          updateBlockedDrafts(drafts => drafts.map(draft => draft === blockedDraft ? resolving : draft));
          if (expanded.fields.some(field => !conflict.fields.includes(field))) return;
        } catch (error) {
          if (!(error instanceof BodyAcceptanceExpired || error instanceof EntryConfirmationExpired)) throw error;
          // The writer can recheck the original choice while the follow-up edits stay queued.
        }
      }
    }
    const characterBook = choice === 'saved' ? resolving.conflict.savedChoice : resolving.conflict.draftChoice?.book;
    const resolution = { ...input, data: { ...input.data, characterBook } };
    const base = resolving.conflict.resolutionBase(choice);
    if (combined) base.attachment = combined.attachment;
    const batch = { input, draft: combined };
    const write = saveWithConfirmationRecovery(requestKey, characterId, batch, { input: resolution, draft: base });
    characterWritesRef.current.set(requestKey, write);
    try {
      await write;
      failedSaveKeysRef.current.delete(requestKey);
      updateBlockedDrafts(drafts => drafts.filter(draft => draft !== resolving));
    } catch (error) {
      if (!(error instanceof EmbeddedDraftConflict)) throw error;
      if (batch.input !== input || batch.draft !== combined) {
        updateBlockedDrafts(drafts => drafts.map(draft => draft === resolving ? { ...batch, characterId, conflict: error } : draft));
        return;
      }
      const keepsProposal = error.review || (error.draftChoice && error.fields.includes('book'));
      const edit = keepsProposal ? undefined : diffEmbeddedBook(base.book, characterBook);
      const updated = keepsProposal ? { ...resolving, conflict: error } : {
        characterId, input: resolution, draft: { ...base, resolution: undefined, edits: edit ? [edit] : [] }, conflict: error,
      };
      updateBlockedDrafts(drafts => drafts.map(draft => draft === resolving ? updated : draft));
      return;
    } finally {
      characterWritesRef.current.delete(requestKey);
      settleSaveStatus();
    }
    void commitQueuedCharacterUpdates(requestKey, characterId).catch(() => {});
  }, [commitQueuedCharacterUpdates, currentCharacterId, saveWithConfirmationRecovery, settleSaveStatus, updateBlockedDrafts]);

  const commitQueuedSpecFieldUpdate = useCallback(async function commit(
    requestKey: string,
    characterId: string,
    field: keyof Character['data']['spec'],
  ): Promise<Character | null> {
    const writing = specWritesRef.current.get(requestKey);
    if (writing) {
      await writing.catch(() => undefined);
      return commit(requestKey, characterId, field);
    }
    const retained = failedSpecWritesRef.current.get(requestKey);
    if (retained) throw retained.error;
    const queued = specPendingValueRef.current.get(requestKey);
    if (!queued) return null;
    const currentResolvers = specPendingResolversRef.current.get(requestKey);
    specPendingResolversRef.current.delete(requestKey);
    const write = updateSpecFieldBase(characterId, field, queued.value, queued.createdAt);
    specWritesRef.current.set(requestKey, write);
    try {
      const updated = await write;
      if (specPendingValueRef.current.get(requestKey) === queued) {
        specPendingValueRef.current.delete(requestKey);
        failedSaveKeysRef.current.delete(requestKey);
        setSpecDrafts(values => requestKey in values
          ? Object.fromEntries(Object.entries(values).filter(([key]) => key !== requestKey)) : values);
      }
      currentResolvers?.resolve.forEach(fn => fn(updated));
      return updated;
    } catch (error) {
      if (specPendingValueRef.current.get(requestKey) === queued) {
        failedSpecWritesRef.current.set(requestKey, { error });
        setSpecDrafts(values => ({ ...values, [requestKey]: { value: queued.value, failed: true } }));
        failedSaveKeysRef.current.add(requestKey);
      }
      currentResolvers?.reject.forEach(fn => fn(error));
      throw error;
    } finally {
      specWritesRef.current.delete(requestKey);
      settleSaveStatus();
    }
  }, [settleSaveStatus, updateSpecFieldBase]);

  const flushPendingSaves = useCallback(async (mode: 'all' | 'local' = 'all'): Promise<Character | null> => {
    const character = currentCharacterRef.current;
    if (!character) {
      return null;
    }

    const characterId = character.id;
    const updates: Array<Promise<unknown>> = [];
    const characterRequestKey = `${characterId}:updateCharacter`;
    const retainedCharacter = failedCharacterWritesRef.current.get(characterRequestKey);
    if (retainedCharacter) throw retainedCharacter.error;
    const inFlight = characterWritesRef.current.get(characterRequestKey);
    if (inFlight) updates.push(inFlight);
    for (const [key, write] of specWritesRef.current) {
      if (key.startsWith(`${characterId}:`) && !specSaveTimerRef.current.has(key)) updates.push(write);
    }

    const claimed = claimCharacterUpdate(characterRequestKey);
    if (claimed) updates.push(claimed.result, commitQueuedCharacterUpdates(characterRequestKey, characterId, claimed));

    for (const [requestKey, timerId] of specSaveTimerRef.current.entries()) {
      if (!requestKey.startsWith(`${characterId}:`)) {
        continue;
      }

      window.clearTimeout(timerId);
      specSaveTimerRef.current.delete(requestKey);
      const field = requestKey.slice(characterId.length + 1) as keyof Character['data']['spec'];
      updates.push(commitQueuedSpecFieldUpdate(requestKey, characterId, field));
    }

    await Promise.all(updates);
    for (const [key, failure] of failedSpecWritesRef.current) {
      if (key.startsWith(`${characterId}:`)) throw failure.error;
    }
    const blocked = blockedDraftsRef.current.find(draft => draft.characterId === characterId);
    if (blocked) throw blocked.conflict;
    const sync = linkedBookSyncRef.current;
    if (sync?.characterId === characterId) {
      await sync.queue;
      if (sync.failure && mode === 'all') {
        await clearResolvedLinkedSync();
        if (sync.failure) throw sync.failure.error;
      }
    }
    return await characterDb.getCharacter(characterId) ?? null;
  }, [claimCharacterUpdate, clearResolvedLinkedSync, commitQueuedCharacterUpdates, commitQueuedSpecFieldUpdate]);

  const recoverCharacterSave = useCallback(async (retry: boolean) => {
    const character = currentCharacterRef.current;
    if (!character) return;
    const prefix = `${character.id}:`;
    const requestKey = `${prefix}updateCharacter`;
    const attempts: Promise<unknown>[] = [];
    const retainedCharacter = failedCharacterWritesRef.current.get(requestKey);
    if (retainedCharacter) {
      failedCharacterWritesRef.current.delete(requestKey);
      failedSaveKeysRef.current.delete(requestKey);
      setFailedCharacterOwner(null);
      claimCharacterUpdate(requestKey);
      const ready = readyCharacterUpdatesRef.current.get(requestKey) ?? [];
      if (retry) {
        readyCharacterUpdatesRef.current.set(requestKey, [retainedCharacter.batch, ...ready]);
        attempts.push(commitQueuedCharacterUpdates(requestKey, character.id));
      } else {
        retainedCharacter.batch.resolve(character);
        if (retainedCharacter.batch.input.data?.extensions !== undefined || ready.some(batch => batch.input.data?.extensions !== undefined)) {
          setExtensionsDraft(draft => draft?.characterId === character.id ? null : draft);
          setDiscardedExtensionsRevision(revision => revision + 1);
        }
        for (const batch of ready) batch.resolve(character);
        readyCharacterUpdatesRef.current.delete(requestKey);
      }
    }
    const clearedFields = new Set<string>();
    for (const key of failedSpecWritesRef.current.keys()) {
      if (!key.startsWith(prefix)) continue;
      failedSpecWritesRef.current.delete(key);
      failedSaveKeysRef.current.delete(key);
      clearedFields.add(key);
      if (retry) {
        const field = key.slice(prefix.length) as keyof Character['data']['spec'];
        attempts.push(commitQueuedSpecFieldUpdate(key, character.id, field));
      } else {
        specPendingValueRef.current.delete(key);
      }
    }
    if (!retry && clearedFields.size) setSpecDrafts(values =>
      Object.fromEntries(Object.entries(values).filter(([key]) => !clearedFields.has(key))));
    settleSaveStatus();
    await Promise.allSettled(attempts);
  }, [claimCharacterUpdate, commitQueuedCharacterUpdates, commitQueuedSpecFieldUpdate, settleSaveStatus]);

  const replaceEmbeddedLorebook = useCallback(async (decision: EmbeddedBookReplacementDecision, book: CharacterBook): Promise<void> => {
    const saved = await lorebookAttachmentService.replaceEmbeddedBook(decision, book);
    const { characterId } = decision;
    if (currentCharacterRef.current?.id === characterId) currentCharacterRef.current = saved;
  }, []);

  const discardPendingSaves = useCallback((characterId: string): void => {
    updateBlockedDrafts(drafts => drafts.filter(draft => draft.characterId !== characterId));
    const prefix = `${characterId}:`;
    const rejection = new Error('Character deleted');
    const requestKey = `${characterId}:updateCharacter`;
    failedCharacterWritesRef.current.get(requestKey)?.batch.reject(rejection);
    failedCharacterWritesRef.current.delete(requestKey);
    setFailedCharacterOwner(owner => owner === characterId ? null : owner);
    setExtensionsDraft(draft => draft?.characterId === characterId ? null : draft);
    setSpecDrafts(values => Object.fromEntries(Object.entries(values).filter(([key]) => !key.startsWith(prefix))));
    failedSaveKeysRef.current.delete(requestKey);
    claimCharacterUpdate(requestKey);
    readyCharacterUpdatesRef.current.get(requestKey)?.forEach(batch => batch.reject(rejection));
    readyCharacterUpdatesRef.current.delete(requestKey);
    for (const [requestKey, timerId] of specSaveTimerRef.current.entries()) {
      if (!requestKey.startsWith(prefix)) continue;
      window.clearTimeout(timerId);
      specSaveTimerRef.current.delete(requestKey);
      specPendingValueRef.current.delete(requestKey);
      const resolvers = specPendingResolversRef.current.get(requestKey);
      specPendingResolversRef.current.delete(requestKey);
      resolvers?.reject.forEach(fn => fn(rejection));
    }
    for (const key of failedSpecWritesRef.current.keys()) {
      if (!key.startsWith(prefix)) continue;
      failedSpecWritesRef.current.delete(key);
      specPendingValueRef.current.delete(key);
      failedSaveKeysRef.current.delete(key);
    }
  }, [claimCharacterUpdate, updateBlockedDrafts]);

  useEffect(() => registerPendingSaveDiscard(discardPendingSaves), [discardPendingSaves]);

  const getLastGreetingIndex = useCallback(
    (characterId: string) => lastGreetingIndexRef.current.get(characterId) ?? 0,
    [],
  );
  const rememberGreetingIndex = useCallback((characterId: string, index: number) => {
    lastGreetingIndexRef.current.set(characterId, index);
  }, []);
  const isCreatorNotesDocked = useCallback(
    (characterId: string) => creatorNotesDockedRef.current.has(characterId),
    [],
  );
  const rememberCreatorNotesDocked = useCallback((characterId: string, docked: boolean) => {
    if (docked) creatorNotesDockedRef.current.add(characterId);
    else creatorNotesDockedRef.current.delete(characterId);
  }, []);

  /**
   * Visible sections: sectionOrder minus hiddenSections.
   * Any new sections not in sectionOrder are appended.
   */
  const visibleSections = React.useMemo<SectionMeta[]>(() => {
    const visible = sectionOrder.filter(id => !hiddenSections.includes(id));
    return visible
      .map(id => CHARACTER_SECTIONS.find(s => s.id === id))
      .filter((s): s is SectionMeta => s !== undefined);
  }, [sectionOrder, hiddenSections]);

  // Function to reload settings from database
  const reloadSettings = useCallback(async () => {
    try {
      const [config, sampler, prompts, models, toolbar, agentBinding, settings, secOrder, secHidden, spell, contextIds] = await Promise.all([
        characterSettingsService.getAISettings(),
        characterSettingsService.getSamplerSettings(),
        characterSettingsService.getPromptSettings(),
        characterSettingsService.getPromptModels(),
        characterSettingsService.getToolbarConfig(),
        characterSettingsService.getAgentModel(),
        characterSettingsService.getSettings(),
        characterSettingsService.getSectionOrder(),
        characterSettingsService.getHiddenSections(),
        characterSettingsService.getSpellcheckSettings(),
        characterSettingsService.getContextSectionIds(),
      ]);
      setAIConfig(config);
      setSamplerSettings(sampler);
      setPromptSettings(prompts);
      setPromptModels(models);
      setToolbarConfig(toolbar);
      setAgentModel(agentBinding);
      setFontSizeState(settings.ui.editorFontSize);
      setSectionOrder(secOrder);
      setHiddenSections(secHidden);
      setSpellcheckState(spell);
      setMarkdownImageOpenLinks(
        settings.ui.markdownImageOpenLinks ?? DEFAULT_MARKDOWN_IMAGE_OPEN_LINKS,
      );
      setDefaultChatPanel(normalizeDefaultChatPanel(settings.ui.defaultChatPanel));
      setRequireAgentReview(settings.ui.requireAgentReview ?? DEFAULT_REQUIRE_AGENT_REVIEW);
      setAgentKeepEdits(settings.ui.agentKeepEdits ?? DEFAULT_AGENT_KEEP_EDITS);
      setAgentSkills(activeAgentSkills(settings));
      setCreatorNotesRemoteWarning(
        settings.ui.creatorNotesRemoteWarning ?? DEFAULT_CREATOR_NOTES_REMOTE_WARNING,
      );
      setRoleplayHighlight(normalizeRoleplayHighlight(settings.ui.roleplayHighlight));
      setMacroHighlight(normalizeMacroHighlight(settings.ui.macroHighlight));
      setMacroAutoConvert(settings.ui.macroAutoConvert ?? DEFAULT_MACRO_AUTO_CONVERT);
      setContextSectionIdsState(contextIds);
    } catch (error) {
      console.error('Failed to load settings:', error);
    }
  }, []);

  // Initialize settings when component mounts (defer to avoid setState in render warning)
  useEffect(() => {
    const timeoutId = setTimeout(() => {
      void reloadSettings();
    }, 0);
    return () => clearTimeout(timeoutId);
  }, [reloadSettings]);

  // Update CSS variable when font size changes
  useEffect(() => {
    document.documentElement.style.setProperty('--editor-font-size', `${fontSize}px`);
  }, [fontSize]);

  // Push name-macro colors to every editor via CSS vars (idempotent across mounts)
  useEffect(() => {
    applyMacroHighlightColors(macroHighlight);
  }, [macroHighlight]);

  useEffect(() => {
    if (!currentCharacter || !currentCharacterId) {
      openedCharacterIdRef.current = null;
      setSnapshotMetadata([]);
      setIsHistoryOpen(false);
      setCustomContextMeta({ ...EMPTY_CUSTOM_CONTEXT_META });
      // Clear all editor state to free memory
      setActiveSection('name');
      setIsDirty(false);
      setSaveStatus('saved');
      failedSaveKeysRef.current.clear();
      setSelectedText('');
      // Context pins are global settings — leave them so they restore for the next character
      // Clear any pending debounce timers
      specSaveTimerRef.current.forEach(timerId => window.clearTimeout(timerId));
      specSaveTimerRef.current.clear();
      specPendingValueRef.current.clear();
      specPendingResolversRef.current.clear();
      failedSpecWritesRef.current.clear();
      setSpecDrafts({});
      failedCharacterWritesRef.current.forEach(({ batch }) => batch.reject(new Error('Character closed')));
      failedCharacterWritesRef.current.clear();
      setFailedCharacterOwner(null);
      setExtensionsDraft(null);
      updateCharacterSaveTimerRef.current.forEach(timerId => window.clearTimeout(timerId));
      updateCharacterSaveTimerRef.current.clear();
      const cancellation = new Error('Character closed');
      pendingCharacterUpdatesRef.current.forEach(batch => batch.reject(cancellation));
      readyCharacterUpdatesRef.current.forEach(batches => batches.forEach(batch => batch.reject(cancellation)));
      pendingCharacterUpdatesRef.current.clear();
      readyCharacterUpdatesRef.current.clear();
      return;
    }

    if (openedCharacterIdRef.current === currentCharacterId) {
      return;
    }

    openedCharacterIdRef.current = currentCharacterId;
    // Load custom-context meta only (no body) for the newly opened character
    setCustomContextMeta({ ...EMPTY_CUSTOM_CONTEXT_META });
    void customContextService.getMeta(currentCharacterId).then((meta) => {
      if (openedCharacterIdRef.current === currentCharacterId) {
        setCustomContextMeta(meta);
      }
    });
    // Note: 'open' snapshots are created by openCharacter() in useCharacter.ts
    // We don't create them here to avoid creating snapshots for newly created blank characters
    if (isHistoryOpenRef.current) {
      void refreshSnapshots();
    } else {
      setSnapshotMetadata([]);
    }
  }, [currentCharacter, currentCharacterId, refreshSnapshots]);

  useEffect(() => {
    if (!isHistoryOpen) {
      setSnapshotMetadata([]);
      setIsSnapshotsLoading(false);
      return;
    }

    if (!currentCharacterId) {
      setSnapshotMetadata([]);
      return;
    }

    void refreshSnapshotsForCharacter(currentCharacterId);
  }, [currentCharacterId, isHistoryOpen, refreshSnapshotsForCharacter]);

  /**
   * Update the character
   */
  const updateCharacter = useCallback(async (
    input: UpdateCharacterInput, draft?: EmbeddedDraftBase, extensionsText?: string,
  ): Promise<Character> => {
    const character = currentCharacterRef.current;
    if (!character) {
      throw new Error('No character is currently open');
    }

    const characterId = character.id;
    const requestKey = `${characterId}:updateCharacter`;
    const submittedExtensions = extensionsText === undefined ? undefined : {
      characterId, createdAt: character.createdAt, text: extensionsText,
    };
    if (submittedExtensions) setExtensionsDraft(submittedExtensions);
    setIsDirty(true);
    setSaveStatus('saving');

    let acceptedDraft: EmbeddedDraftBase | undefined;
    if (input.data && 'characterBook' in input.data) {
      const base = draft?.revision ? draft : captureEmbeddedDraftBase(character, draft ? draft.attachment : lorebookAttachment);
      const edit = base.edits ? undefined : diffEmbeddedBook(base.book, input.data.characterBook);
      acceptedDraft = { ...base, edits: base.edits ?? (edit ? [edit] : []) };
    }
    let batch = pendingCharacterUpdatesRef.current.get(requestKey);
    if (batch && (batch.draft?.unlink || acceptedDraft?.unlink)) {
      claimCharacterUpdate(requestKey);
      batch = undefined;
    }
    const previousInput = batch?.input;
    const nextInput: UpdateCharacterInput = {
      ...previousInput,
      ...input,
      data: input.data ? { ...previousInput?.data, ...input.data } : previousInput?.data,
    };
    if (batch) {
      batch.input = nextInput;
      batch.draft = mergeEmbeddedDraftBases(batch.draft, acceptedDraft);
      if (submittedExtensions) batch.extensionsDraft = submittedExtensions;
    } else {
      let resolve!: CharacterUpdateBatch['resolve'];
      let reject!: CharacterUpdateBatch['reject'];
      const result = new Promise<Character>((onSaved, onFailed) => { resolve = onSaved; reject = onFailed; });
      batch = {
        input: nextInput, draft: acceptedDraft, ownerCreatedAt: character.createdAt,
        extensionsDraft: submittedExtensions, result, resolve, reject,
      };
      pendingCharacterUpdatesRef.current.set(requestKey, batch);
    }

    window.clearTimeout(updateCharacterSaveTimerRef.current.get(requestKey));
    const timerId = window.setTimeout(() => {
      const claimed = claimCharacterUpdate(requestKey);
      if (claimed) void commitQueuedCharacterUpdates(requestKey, characterId, claimed).catch(() => {});
    }, CENTRAL_SAVE_DEBOUNCE_MS);
    updateCharacterSaveTimerRef.current.set(requestKey, timerId);
    return batch.result;
  }, [claimCharacterUpdate, commitQueuedCharacterUpdates, lorebookAttachment]);

  /**
   * Update a specific spec field
   */
  const updateSpecField = useCallback(async (
    field: keyof Character['data']['spec'],
    value: string | string[]
  ): Promise<Character> => {
    const character = currentCharacterRef.current;
    if (!character) {
      throw new Error('No character is currently open');
    }

    const requestKey = `${character.id}:${String(field)}`;
    const characterId = character.id;
    failedSpecWritesRef.current.delete(requestKey);
    setSpecDrafts(values => ({ ...values, [requestKey]: { value, failed: false } }));
    failedSaveKeysRef.current.delete(requestKey);
    specPendingValueRef.current.set(requestKey, { value, createdAt: character.createdAt });
    setIsDirty(true);
    setSaveStatus('saving');

    if (specSaveTimerRef.current.has(requestKey)) {
      window.clearTimeout(specSaveTimerRef.current.get(requestKey));
    }

    return new Promise<Character>((resolve, reject) => {
      const pendingResolvers = specPendingResolversRef.current.get(requestKey) ?? { resolve: [], reject: [] };
      pendingResolvers.resolve.push(resolve);
      pendingResolvers.reject.push(reject);
      specPendingResolversRef.current.set(requestKey, pendingResolvers);

      const timerId = window.setTimeout(async () => {
        specSaveTimerRef.current.delete(requestKey);
        try {
          await commitQueuedSpecFieldUpdate(requestKey, characterId, field);
        } catch {
          // Errors are forwarded to pending resolvers by commitQueuedSpecFieldUpdate.
        }
      }, CENTRAL_SAVE_DEBOUNCE_MS);

      specSaveTimerRef.current.set(requestKey, timerId);
    });
  }, [commitQueuedSpecFieldUpdate]);

  const saveFontSize = useSaveEditorFontSize();

  /**
   * Set font size
   */
  const setFontSize = useCallback((size: number) => {
    setFontSizeState(size);

    // Update CSS variable
    document.documentElement.style.setProperty('--editor-font-size', `${size}px`);

    saveFontSize(size);
  }, [saveFontSize]);

  /**
   * Update spellcheck settings (merged with current values).
   */
  const updateSpellcheck = useCallback((updates: Partial<SpellcheckSettings>) => {
    setSpellcheckState((prev) => {
      const next: SpellcheckSettings = {
        ...DEFAULT_SPELLCHECK_SETTINGS,
        ...prev,
        ...updates,
        ignoredWords: updates.ignoredWords ?? prev.ignoredWords,
        customWords: updates.customWords ?? prev.customWords,
      };
      void characterSettingsService.saveSpellcheckSettings(updates);
      return next;
    });
  }, []);

  const addIgnoredWord = useCallback(async (word: string) => {
    const trimmed = word.trim().toLowerCase();
    if (!trimmed) return;
    setSpellcheckState((prev) => {
      if (prev.ignoredWords.includes(trimmed)) return prev;
      const next = { ...prev, ignoredWords: [...prev.ignoredWords, trimmed] };
      void characterSettingsService.addIgnoredWord(trimmed);
      return next;
    });
  }, []);

  const addCustomWord = useCallback(async (word: string) => {
    const trimmed = word.trim().toLowerCase();
    if (!trimmed) return;
    setSpellcheckState((prev) => {
      if (prev.customWords.includes(trimmed)) return prev;
      const next = { ...prev, customWords: [...prev.customWords, trimmed] };
      void characterSettingsService.addCustomWord(trimmed);
      return next;
    });
  }, []);

  // Bind spellcheck callbacks so the editor's tooltip can push ignore/add
  // actions back into context state without a one-off prop chain per editor.
  useEffect(() => {
    void bindSpellcheckCallbacks({
      ignoreWord: (word) => {
        void addIgnoredWord(word);
      },
      addWord: (word) => {
        void addCustomWord(word);
      },
    });
  }, [addIgnoredWord, addCustomWord]);

  /**
   * Update section order and/or hidden sections (local state only; persisted on Settings Save)
   */
  const updateSectionLayout = useCallback((updates: {
    sectionOrder?: CharacterSection[];
    hiddenSections?: CharacterSection[];
  }) => {
    if (updates.sectionOrder !== undefined) {
      setSectionOrder(updates.sectionOrder);
    }
    if (updates.hiddenSections !== undefined) {
      setHiddenSections(updates.hiddenSections);
    }
  }, []);

  /**
   * Reset section layout to defaults (local state only; persisted on Settings Save)
   */
  const resetSectionLayoutLocal = useCallback(() => {
    setSectionOrder([...DEFAULT_SECTION_ORDER]);
    setHiddenSections([]);
  }, []);

  /**
   * Replace the full AI context selection (user-driven; not tied to active section)
   */
  const setContextSectionIdsCallback = useCallback((ids: CharacterSection[] | ((prev: CharacterSection[]) => CharacterSection[])) => {
    setContextSectionIdsState(prev => {
      const newIds = typeof ids === 'function' ? ids(prev) : ids;
      const unique = [...new Set(newIds)];
      void characterSettingsService.saveContextSectionIds(unique);
      return unique;
    });
  }, []);

  /**
   * Add a section to AI context
   */
  const addContextSection = useCallback((sectionId: CharacterSection) => {
    setContextSectionIdsState(prev => {
      if (prev.includes(sectionId)) return prev;
      const newIds = [...prev, sectionId];
      void characterSettingsService.addContextSection(sectionId);
      return newIds;
    });
  }, []);

  /**
   * Remove a section from AI context
   */
  const removeContextSection = useCallback((sectionId: CharacterSection) => {
    setContextSectionIdsState(prev => {
      if (!prev.includes(sectionId)) return prev;
      const newIds = prev.filter(id => id !== sectionId);
      void characterSettingsService.removeContextSection(sectionId);
      return newIds;
    });
  }, []);

  /**
   * Update AI configuration
   */
  const updateAIConfig = useCallback((config: Partial<AIConfig>) => {
    setAIConfig(prev => {
      const newConfig = { ...prev, ...config };
      void characterSettingsService.saveAISettings(newConfig);
      return newConfig;
    });
  }, []);

  /**
   * Update sampler settings
   */
  const updateSamplerSettings = useCallback((settings: Partial<SamplerSettings>) => {
    setSamplerSettings(prev => {
      const newSettings = { ...prev, ...settings };
      void characterSettingsService.saveSamplerSettings(newSettings);
      return newSettings;
    });
  }, []);

  /**
   * Update prompt settings
   */
  const updatePromptSettings = useCallback((settings: Partial<PromptSettings>) => {
    setPromptSettings(prev => {
      const newSettings = { ...prev, ...settings };
      void characterSettingsService.savePromptSettings(newSettings);
      return newSettings;
    });
  }, []);

  /**
   * Update per-operation model routing
   */
  const updatePromptModels = useCallback((next: PromptModelMap) => {
    const normalized = normalizePromptModelMap(next);
    setPromptModels(normalized);
    void characterSettingsService.savePromptModels(normalized);
  }, []);

  const agentAiConfig = useMemo(
    () => applyModelBinding(aiConfig, agentModel),
    [aiConfig, agentModel],
  );

  const createManualSnapshot = useCallback(async (): Promise<ManualSnapshotResult> => {
    const character = currentCharacterRef.current;
    if (!character) {
      return 'skipped';
    }

    const latestCharacter = await flushPendingSaves();
    const snapshot = await createSnapshotFromCharacter(latestCharacter ?? character, 'manual');
    return snapshot ? 'created' : 'skipped';
  }, [createSnapshotFromCharacter, flushPendingSaves]);

  const openHistory = useCallback(async (): Promise<boolean> => {
    return openHistoryAfterFlush({
      flush: flushPendingSaves,
      setOpen: setIsHistoryOpen,
      isOpening: isOpeningHistoryRef.current,
      setIsOpening: (busy) => {
        isOpeningHistoryRef.current = busy;
        setIsOpeningHistory(busy);
      },
    });
  }, [flushPendingSaves]);

  const getSnapshotDiff = useCallback(async (snapshotId: string) => {
    const character = currentCharacterRef.current;
    if (!character) {
      return { snapshot: null, entries: [] as SnapshotDiffEntry[] };
    }

    return loadSnapshotDiff(snapshotId, character, characterSnapshotService);
  }, []);

  const deleteSnapshot = useCallback(async (snapshotId: string) => {
    const metadata = snapshotMetadata.find(entry => entry.id === snapshotId);
    if (!metadata) {
      return;
    }

    try {
      await characterSnapshotService.deleteSnapshotById(snapshotId);
      await refreshSnapshotsForCharacter(metadata.characterId);
    } catch (error) {
      console.error('Failed to delete snapshot:', error);
      throw error;
    }
  }, [refreshSnapshotsForCharacter, snapshotMetadata]);

  const restoreSnapshot = useCallback(async (
    snapshotId: string,
    scope: 'whole' | 'section',
    targetSection?: CharacterSection,
  ) => {
    const character = currentCharacterRef.current;
    if (!character) {
      throw new Error('No character is currently open');
    }

    // Load the full snapshot payload lazily from DB
    const snapshot = await characterSnapshotService.loadSnapshotPayload(snapshotId);
    if (!snapshot || snapshot.characterId !== character.id) {
      throw new Error('The selected revision is no longer available.');
    }

    setSaveStatus('saving');

    try {
      let restoredCharacter: Character;

      if (scope === 'whole') {
        const input = await characterSnapshotService.restoreWholeCharacter(character, snapshot);
        restoredCharacter = await saveCharacter(character.id, input, true);
      } else {
        const sectionToRestore = targetSection;
        if (!sectionToRestore) {
          setSaveStatus('saved');
          return;
        }

        const action = await characterSnapshotService.restoreSection(character, snapshot, sectionToRestore);
        if (!action) {
          setSaveStatus('saved');
          return;
        }

        if (action.kind === 'image') {
          const thumbnailData = action.value ? await generateThumbnail(action.value) : '';
          restoredCharacter = await saveCharacter(character.id, { imageData: action.value, thumbnailData });
        } else if (action.kind === 'spec') {
          restoredCharacter = await updateSpecFieldBase(character.id, action.field, action.value);
        } else {
          restoredCharacter = await saveCharacter(
            character.id, action.input, sectionToRestore === 'lorebook',
          );
        }
      }

      setIsDirty(false);
      setSaveStatus('saved');
      await createSnapshotFromCharacter(restoredCharacter, 'rollback');
    } catch (error) {
      console.error('Failed to restore snapshot:', error);
      setSaveStatus('error');
      throw error;
    }
  }, [
    createSnapshotFromCharacter,
    saveCharacter,
    updateSpecFieldBase,
  ]);

  const updateBaselineSnapshot = useCallback(async (snapshotId: string) => {
    const character = currentCharacterRef.current;
    if (!character) {
      return;
    }

    // Validate the target is actually the baseline ('open') snapshot.
    const target = snapshotMetadata.find(meta => meta.id === snapshotId);
    if (!target || target.source !== 'open') {
      return;
    }

    setSaveStatus('saving');

    try {
      const latestCharacter = await flushPendingSaves();
      await characterSnapshotService.overwriteSnapshot(snapshotId, latestCharacter ?? character);
      await refreshSnapshotsForCharacter(character.id);
      setSaveStatus('saved');
    } catch (error) {
      console.error('Failed to update baseline snapshot:', error);
      setSaveStatus('error');
      throw error;
    }
  }, [flushPendingSaves, refreshSnapshotsForCharacter, snapshotMetadata]);

  const getContextContent = useCallback((sectionIds: CharacterSection[]): string[] => {
    const character = currentCharacterRef.current;
    return character ? characterContextChunks(character, sectionIds) : [];
  }, []);

  /**
   * Section chunks + enabled custom context (body loaded from IDB ephemerally).
   */
  const resolveContextForAI = useCallback(async (sectionIds: CharacterSection[]): Promise<string[]> => {
    const chunks = getContextContent(sectionIds);
    const characterId = currentCharacterRef.current?.id;
    if (!characterId) return chunks;

    try {
      // Body is loaded only for this request; callers should drop the array after use
      const customBody = await customContextService.getEnabledContent(characterId);
      if (customBody) {
        chunks.push(formatCustomContextChunk(customBody));
      }
    } catch (error) {
      console.error('Failed to load custom context for AI:', error);
    }

    return chunks;
  }, [getContextContent]);

  const setCustomContextEnabled = useCallback(async (enabled: boolean): Promise<void> => {
    const characterId = currentCharacterRef.current?.id;
    if (!characterId) return;

    // Optimistic meta update avoids loading the body just to flip a flag
    setCustomContextMeta((prev) => {
      if (prev.charLength === 0) return prev;
      return {
        ...prev,
        enabled,
        updatedAt: new Date().toISOString(),
      };
    });

    try {
      const updated = await customContextService.setEnabled(characterId, enabled);
      if (!updated && openedCharacterIdRef.current === characterId) {
        setCustomContextMeta({ ...EMPTY_CUSTOM_CONTEXT_META });
      }
    } catch (error) {
      console.error('Failed to update custom context enabled flag:', error);
      if (openedCharacterIdRef.current === characterId) {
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
    const characterId = currentCharacterRef.current?.id;
    if (!characterId) return;
    try {
      const meta = await customContextService.save(characterId, input);
      if (openedCharacterIdRef.current === characterId) {
        setCustomContextMeta(meta);
      }
    } catch (error) {
      console.error('Failed to save custom context:', error);
      throw error;
    }
  }, []);

  const clearCustomContext = useCallback(async (): Promise<void> => {
    const characterId = currentCharacterRef.current?.id;
    if (!characterId) return;
    try {
      await customContextService.clear(characterId);
      if (openedCharacterIdRef.current === characterId) {
        setCustomContextMeta({ ...EMPTY_CUSTOM_CONTEXT_META });
      }
    } catch (error) {
      console.error('Failed to clear custom context:', error);
      throw error;
    }
  }, []);

  /**
   * Handle AI operation result
   */
  const handleAIOperation = useCallback((result: string, operation: AIOperation, originalSelectedText?: string) => {
    const character = currentCharacterRef.current;
    if (!character || !activeSection) return;
    
    // Get current field value
    const spec = character.data.spec;
    let currentValue: string;
    
    switch (activeSection) {
      case 'name':
        currentValue = spec.name;
        break;
      case 'description':
        currentValue = spec.description;
        break;
      case 'personality':
        currentValue = spec.personality;
        break;
      case 'scenario':
        currentValue = spec.scenario;
        break;
      case 'first_mes':
        currentValue = spec.first_mes;
        break;
      case 'mes_example':
        currentValue = spec.mes_example;
        break;
      case 'system_prompt':
        currentValue = spec.system_prompt;
        break;
      case 'post_history_instructions':
        currentValue = spec.post_history_instructions;
        break;
      case 'alternate_greetings':
        currentValue = spec.alternate_greetings.join('\n---\n');
        break;
      case 'physical_description':
        currentValue = spec.physical_description;
        break;
      // V3 spec fields
      case 'avatar':
        currentValue = spec.avatar || '';
        break;
      case 'creator_notes':
        currentValue = spec.creator_notes || '';
        break;
      case 'creator':
        currentValue = spec.creator || '';
        break;
      case 'character_version':
        currentValue = spec.character_version || '';
        break;
      case 'tags':
        currentValue = spec.tags?.join(', ') || '';
        break;
      default:
        return;
    }
    
    // Use the passed original selected text, or fall back to state (for backwards compatibility)
    const textToReplace = originalSelectedText ?? selectedTextRef.current;
    
    let newContent: string;
    
    switch (operation) {
      case 'ask':
        // For ask operation, just insert at cursor or append
        newContent = currentValue + '\n\n' + result;
        break;
      case 'expand':
      case 'rewrite':
      case 'instruct':
      default:
        // Replace selected text with result (also covers polish + custom toolbar ops)
        if (textToReplace) {
          // Find the first occurrence of the selected text and replace it
          const index = currentValue.indexOf(textToReplace);
          
          if (index !== -1) {
            newContent =
              currentValue.substring(0, index) +
              result +
              currentValue.substring(index + textToReplace.length);
          } else {
            // Text not found - try with trimmed whitespace
            const trimmedSearch = textToReplace.trim();
            const trimmedIndex = currentValue.indexOf(trimmedSearch);
            
            if (trimmedIndex !== -1) {
              newContent =
                currentValue.substring(0, trimmedIndex) +
                result +
                currentValue.substring(trimmedIndex + trimmedSearch.length);
            } else {
              // Still not found - append as fallback
              console.warn('AI operation: Selected text not found in content, appending instead');
              newContent = currentValue + '\n\n' + result;
            }
          }
        } else {
          // No text selected - append result
          newContent = currentValue + '\n\n' + result;
        }
        break;
    }
    
    // Update the spec field
    if (activeSection === 'alternate_greetings') {
      void updateSpecField(activeSection, newContent.split('\n---\n').filter(g => g.trim())).catch(() => undefined);
    } else if (activeSection === 'tags') {
      // Convert comma-separated string to array for tags
      void updateSpecField(activeSection, newContent.split(',').map(t => t.trim()).filter(t => t)).catch(() => undefined);
    } else {
      void updateSpecField(activeSection, newContent).catch(() => undefined);
    }
    
    // Clear selected text
    setSelectedText('');
  }, [activeSection, updateSpecField]);

  const value: CharacterEditorContextValue = {
    currentCharacter,
    activeSection,
    isDirty: isDirty || !!blockedDraft,
    saveStatus: blockedDraft ? 'error' : saveStatus,
    fontSize,
    selectedText,
    contextSectionIds,
    customContextMeta,
    aiConfig,
    samplerSettings,
    promptSettings,
    promptModels,
    toolbarConfig,
    agentModel,
    agentAiConfig,
    isHistoryOpen,
    isOpeningHistory,
    snapshotMetadata,
    isSnapshotsLoading,
    sectionOrder,
    hiddenSections,
    visibleSections,
    spellcheck,
    markdownImageOpenLinks,
    defaultChatPanel,
    requireAgentReview,
    agentKeepEdits,
    agentSkills,
    creatorNotesRemoteWarning,
    roleplayHighlight,
    macroHighlight,
    setActiveSection,
    updateCharacter,
    lorebookAttachment,
    embeddedDraftConflict: blockedDraft?.conflict,
    hasFailedSave: !!currentCharacterId && (failedCharacterOwner === currentCharacterId
      || Object.entries(specDrafts).some(([key, draft]) => draft.failed && key.startsWith(`${currentCharacterId}:`))),
    specDraftValue: specDrafts[`${currentCharacterId}:${activeSection}`]?.value,
    hasFailedLinkedSync: !!currentCharacterId && failedLinkedSyncOwner === currentCharacterId,
    retryLinkedBookSync,
    clearResolvedLinkedSync,
    discardedExtensionsRevision,
    extensionsDraftText: extensionsDraft?.characterId === currentCharacterId && extensionsDraft.createdAt === currentCharacter?.createdAt
      ? extensionsDraft.text : undefined,
    recoverCharacterSave,
    resolveEmbeddedDraft,
    updateSpecField,
    flushPendingSaves,
    replaceEmbeddedLorebook,
    getLastGreetingIndex,
    rememberGreetingIndex,
    isCreatorNotesDocked,
    rememberCreatorNotesDocked,
    setFontSize,
    setSelectedText,
    setContextSectionIds: setContextSectionIdsCallback,
    addContextSection,
    removeContextSection,
    setCustomContextEnabled,
    saveCustomContext,
    clearCustomContext,
    updateAIConfig,
    updateSamplerSettings,
    updatePromptSettings,
    updatePromptModels,
    updateSpellcheck,
    addIgnoredWord,
    addCustomWord,
    setIsHistoryOpen,
    openHistory,
    createManualSnapshot,
    refreshSnapshots,
    deleteSnapshot,
    restoreSnapshot,
    updateBaselineSnapshot,
    getSnapshotDiff,
    handleAIOperation,
    getContextContent,
    resolveContextForAI,
    reloadSettings,
    updateSectionLayout,
    resetSectionLayoutLocal,
  };

  return (
    <CharacterEditorContext.Provider value={value}>
      {children}
    </CharacterEditorContext.Provider>
  );
}

// Named export for the provider
export { CharacterEditorProvider };
