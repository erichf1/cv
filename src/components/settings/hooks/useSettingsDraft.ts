/**
 * @fileoverview Load / save / validate settings draft for the panel.
 * @module components/settings/hooks/useSettingsDraft
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AIConfig,
  CharacterVaultSettings,
  PromptModelBinding,
  PromptModelMap,
  PromptSettings,
  SamplerSettings,
  SpellcheckSettings,
  ToolbarConfig,
} from '../../../db/characterTypes';
import {
  DEFAULT_CHARACTER_VAULT_SETTINGS,
  DEFAULT_SETTINGS,
  DEFAULT_SECTION_ORDER,
  DEFAULT_SPELLCHECK_SETTINGS,
  DEFAULT_MARKDOWN_IMAGE_OPEN_LINKS,
  DEFAULT_CHAT_PANEL,
  DEFAULT_REQUIRE_AGENT_REVIEW,
  DEFAULT_AGENT_KEEP_EDITS,
  DEFAULT_AGENT_SKILLS_ENABLED,
  DEFAULT_CREATOR_NOTES_REMOTE_WARNING,
  DEFAULT_EXPORT_CHECKLIST,
  DEFAULT_MACRO_AUTO_CONVERT,
  DEFAULT_MACRO_HIGHLIGHT_SETTINGS,
  DEFAULT_ROLEPLAY_HIGHLIGHT_SETTINGS,
  DEFAULT_STUDIO_SETTINGS,
  normalizeMacroHighlight,
  normalizeRoleplayHighlight,
  normalizeStudioSettings,
  normalizeToolbarConfig,
  clampContextLength,
  normalizeDefaultChatPanel,
} from '../../../db/characterTypes';
import {
  cloneDefaultAgentSkills,
  resolveAgentSkills,
  storableAgentSkills,
  validateAgentSkills,
} from '../../../services/agentSkills';
import {
  characterSettingsService,
  persistableAIConfig,
} from '../../../services/CharacterSettingsService';
import { normalizeModelBinding, normalizePromptModelMap } from '../../../services/resolveOperationConfig';
import { normalizeOpenCodeGoProxyUrl } from '../../../services/providers/OpenCodeGoProvider';
import { normalizeZaiCodingPlanProxyUrl } from '../../../services/providers/ZaiCodingPlanProvider';
import { getProxyProviderScope } from '../../../services/providers';
import {
  prunePromptModelsForToolbar,
  toolbarButtonLabel,
  validateToolbarConfig,
} from '../../../services/toolbarConfig';
import { validateStudioPrompts } from '../../../pages/ai-creation-studio/generationPrompts';
import {
  getFavoriteTags,
  notifyFavoritesChanged,
  setFavoriteTags,
} from '../../../pages/ai-creation-studio/tags/tagData';
import { normalizeBaseUrl, rememberModelForUrl } from '../config/aiBaseUrlPresets';
import type { AddToast, SettingsDraft } from '../types';
import { DEFAULT_UI_LANGUAGE, normalizeUILanguage } from '../../../i18n/languages';
import {
  applyBackupToDraft, backupSuppliesFavorites, buildSettingsBackup, commitSettingsBackup, type SettingsBackupFile,
} from '../../../services/SettingsBackupService';
import { applyFieldEdits, diffFields, fieldValuesEqual } from '../../../utils/objectFieldEdits';
import { getStoredApiKey } from '../../../utils/aiBaseUrl';

export function createDefaultDraft(): SettingsDraft {
  return {
    ai: {
      ...DEFAULT_SETTINGS.ai,
      lastCustomBaseUrl: '',
    },
    sampler: { ...DEFAULT_SETTINGS.sampler },
    prompts: { ...DEFAULT_SETTINGS.prompts },
    promptModels: {},
    toolbar: normalizeToolbarConfig(DEFAULT_SETTINGS.toolbar),
    agentModel: undefined,
    showLuckyVortex: true,
    uiLanguage: DEFAULT_UI_LANGUAGE,
    editorFontSize: DEFAULT_CHARACTER_VAULT_SETTINGS.ui.editorFontSize,
    markdownImageOpenLinks: DEFAULT_MARKDOWN_IMAGE_OPEN_LINKS,
    defaultChatPanel: DEFAULT_CHAT_PANEL,
    requireAgentReview: DEFAULT_REQUIRE_AGENT_REVIEW,
    agentKeepEdits: DEFAULT_AGENT_KEEP_EDITS,
    agentSkillsEnabled: DEFAULT_AGENT_SKILLS_ENABLED,
    agentSkills: cloneDefaultAgentSkills(),
    agentSkillsExplicit: false,
    creatorNotesRemoteWarning: DEFAULT_CREATOR_NOTES_REMOTE_WARNING,
    exportChecklist: DEFAULT_EXPORT_CHECKLIST,
    roleplayHighlight: { ...DEFAULT_ROLEPLAY_HIGHLIGHT_SETTINGS },
    macroHighlight: { ...DEFAULT_MACRO_HIGHLIGHT_SETTINGS },
    macroAutoConvert: DEFAULT_MACRO_AUTO_CONVERT,
    spellcheckEnabled: DEFAULT_SPELLCHECK_SETTINGS.enabled,
    spellcheckLanguage: DEFAULT_SPELLCHECK_SETTINGS.language,
    spellcheckIgnoredWords: [],
    spellcheckCustomWords: [],
    sectionOrder: [...DEFAULT_SECTION_ORDER],
    hiddenSections: [],
    contextSectionIds: [],
    studioFavorites: [],
    studio: {
      enabledFields: { ...DEFAULT_STUDIO_SETTINGS.enabledFields },
      prompts: { ...DEFAULT_STUDIO_SETTINGS.prompts },
      tags: {
        hideNsfw: false,
        hiddenCategories: [],
        customTags: {},
      },
    },
  };
}

function sortObjectKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
}

/** Comparable form of a draft; the model list is a fetched cache, not a setting. */
function draftFingerprint(draft: SettingsDraft): string {
  return JSON.stringify({ ...draft, ai: { ...draft.ai, availableModels: [] } }, sortObjectKeys);
}

function mergeLoadedAIConfig(config: AIConfig): AIConfig {
  const sanitized = persistableAIConfig(config);
  const merged: AIConfig = {
    ...sanitized,
    apiKeysByBaseUrl: { ...(sanitized.apiKeysByBaseUrl ?? {}) },
    modelIdsByBaseUrl: { ...(sanitized.modelIdsByBaseUrl ?? {}) },
    availableModels: [],
  };
  const normalizedBaseUrl = normalizeBaseUrl(merged.baseUrl);

  if (normalizedBaseUrl && merged.apiKey) {
    merged.apiKeysByBaseUrl = {
      ...merged.apiKeysByBaseUrl,
      [normalizedBaseUrl]: merged.apiKey,
    };
  }

  merged.modelIdsByBaseUrl = rememberModelForUrl(
    merged.modelIdsByBaseUrl,
    merged.customBaseUrlPresets,
    normalizedBaseUrl,
    merged.modelId,
  );

  return merged;
}

function mergeLoadedSampler(sampler: SamplerSettings): SamplerSettings {
  return {
    temperature: sampler?.temperature ?? DEFAULT_SETTINGS.sampler.temperature,
    topP: sampler?.topP ?? DEFAULT_SETTINGS.sampler.topP,
    contextLength: clampContextLength(
      sampler?.contextLength ?? DEFAULT_SETTINGS.sampler.contextLength
    ),
    maxTokens: Math.min(sampler?.maxTokens ?? DEFAULT_SETTINGS.sampler.maxTokens, 8192),
  };
}

export function validatePrompts(prompts: PromptSettings): string | null {
  const errors: string[] = [];

  if (!prompts.expand.includes('${text}')) {
    errors.push('Expand prompt must contain ${text}');
  }
  if (!prompts.rewrite.includes('${text}')) {
    errors.push('Rewrite prompt must contain ${text}');
  }
  if (!prompts.instruct.includes('${text}')) {
    errors.push('Instruct prompt must contain ${text}');
  }
  if (!prompts.instruct.includes('${instruction}')) {
    errors.push('Instruct prompt must contain ${instruction}');
  }

  const polishPrompts = ['shorten', 'lengthen', 'vivid', 'emotion', 'grammar'] as const;
  for (const promptType of polishPrompts) {
    if (!prompts[promptType].includes('${text}')) {
      errors.push(
        `${promptType.charAt(0).toUpperCase() + promptType.slice(1)} prompt must contain \${text}`
      );
    }
  }

  return errors.length > 0 ? errors.join('\n') : null;
}

function bindingError(name: string, binding: PromptModelBinding): string | null {
  if (!binding.baseUrl?.trim()) {
    return `${name}: model routing is missing an endpoint`;
  }
  if (!binding.modelId?.trim()) {
    return `${name}: choose a model, or set the endpoint back to Default`;
  }
  return null;
}

/** Only bindings that survive save-time pruning are checked, so a deleted button can't block Save. */
export function validatePromptModels(
  promptModels: PromptModelMap,
  toolbar: ToolbarConfig
): string | null {
  const normalized = normalizeToolbarConfig(toolbar);
  const errors: string[] = [];
  for (const [key, binding] of Object.entries(prunePromptModelsForToolbar(promptModels, normalized))) {
    if (!binding) continue;
    const error = bindingError(`${toolbarButtonLabel(key, normalized.customOps)} prompt`, binding);
    if (error) errors.push(error);
  }
  return errors.length > 0 ? errors.join('\n') : null;
}

export function validateAgentModel(agentModel: PromptModelBinding | undefined): string | null {
  return agentModel ? bindingError('Agent', agentModel) : null;
}

export function validateDraft(draft: SettingsDraft): string | null {
  if (draft.ai.openCodeGoProxyUrl?.trim() && !normalizeOpenCodeGoProxyUrl(draft.ai.openCodeGoProxyUrl)) {
    return 'Enter a valid OpenCode Go proxy URL.';
  }
  if (draft.ai.zaiCodingPlanProxyUrl?.trim() && !normalizeZaiCodingPlanProxyUrl(draft.ai.zaiCodingPlanProxyUrl)) {
    return 'Enter a valid Z.ai Coding Plan proxy URL.';
  }
  return (
    validatePrompts(draft.prompts) ??
    validatePromptModels(draft.promptModels, draft.toolbar) ??
    validateToolbarConfig(draft.toolbar) ??
    validateAgentModel(draft.agentModel) ??
    validateAgentSkills(draft.agentSkills) ??
    validateStudioPrompts(draft.studio.prompts)
  );
}

const AUTOSAVE_DELAY_MS = 700;

interface UseSettingsDraftOptions {
  isOpen: boolean;
  reloadSettings: () => Promise<void>;
  addToast: AddToast;
  /** Textareas inside this element save on blur instead of on the debounce. */
  panelRef: React.RefObject<HTMLElement | null>;
}

interface SettingsRestore {
  date: string;
  fingerprint: string;
  pending: boolean;
  backup: SettingsBackupFile;
  aiResetRevision: number;
  committedRevision?: number;
}

function mergeChangedFields<T extends object>(current: T, before: Partial<T>, after: Partial<T>): T {
  return applyFieldEdits(current, diffFields(before, after).map(edit => {
    const saved = current[edit.field as keyof T];
    return isSettingsObject(edit.after)
      && (edit.before === undefined || isSettingsObject(edit.before))
      && (saved === undefined || isSettingsObject(saved))
      ? { ...edit, after: mergeChangedFields<Record<string, unknown>>(saved ?? {}, edit.before ?? {}, edit.after) }
      : edit;
  }));
}

function isSettingsObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function prepareDraftAI(ai: AIConfig): AIConfig {
  const normalizedBaseUrl = normalizeBaseUrl(ai.baseUrl);
  return persistableAIConfig({
    ...ai,
    openCodeGoProxyUrl: normalizeOpenCodeGoProxyUrl(ai.openCodeGoProxyUrl),
    zaiCodingPlanProxyUrl: normalizeZaiCodingPlanProxyUrl(ai.zaiCodingPlanProxyUrl),
    apiKeysByBaseUrl: {
      ...(ai.apiKeysByBaseUrl ?? {}),
      ...(normalizedBaseUrl && ai.apiKey ? { [normalizedBaseUrl]: ai.apiKey } : {}),
    },
    modelIdsByBaseUrl: rememberModelForUrl(ai.modelIdsByBaseUrl, ai.customBaseUrlPresets, normalizedBaseUrl, ai.modelId),
  });
}

function mergeDraftMap<T>(current?: Record<string, T>, before?: Record<string, T>, after?: Record<string, T>): Record<string, T> {
  const result = mergeChangedFields(current ?? {}, before ?? {}, after ?? {});
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined));
}

function mergeProxyToken(
  finalUrl: string | undefined, current: [string | undefined, string | undefined],
  before: [string | undefined, string | undefined], after: [string | undefined, string | undefined],
  onExpired?: () => void,
): string | undefined {
  if (!finalUrl) return undefined;
  const [draftUrl, draftToken] = after;
  const [previousUrl, previousToken] = before;
  const explicitlyEdited = draftUrl === previousUrl ? draftToken !== previousToken : draftToken !== undefined;
  if (finalUrl === draftUrl && explicitlyEdited) return draftToken;
  if (explicitlyEdited) onExpired?.();
  return finalUrl === current[0] ? current[1] : undefined;
}

function mergeDraftAI(current: AIConfig, before: AIConfig, after: AIConfig, onProxyExpired?: () => void): AIConfig {
  const merged = mergeChangedFields(current, before, after);
  merged.apiKeysByBaseUrl = mergeDraftMap(current.apiKeysByBaseUrl, before.apiKeysByBaseUrl, after.apiKeysByBaseUrl);
  merged.modelIdsByBaseUrl = mergeDraftMap(current.modelIdsByBaseUrl, before.modelIdsByBaseUrl, after.modelIdsByBaseUrl);
  merged.endpointModesByBaseUrl = mergeDraftMap(current.endpointModesByBaseUrl, before.endpointModesByBaseUrl, after.endpointModesByBaseUrl);
  const url = normalizeBaseUrl(merged.baseUrl);
  merged.apiKey = url ? getStoredApiKey(merged.apiKeysByBaseUrl, url) : after.apiKey;
  if (url !== normalizeBaseUrl(current.baseUrl)) merged.modelId = after.modelId;
  else if (url !== normalizeBaseUrl(after.baseUrl)) merged.modelId = current.modelId;
  merged.openCodeGoProxyToken = mergeProxyToken(merged.openCodeGoProxyUrl,
    [current.openCodeGoProxyUrl, current.openCodeGoProxyToken],
    [before.openCodeGoProxyUrl, before.openCodeGoProxyToken],
    [after.openCodeGoProxyUrl, after.openCodeGoProxyToken], onProxyExpired);
  merged.zaiCodingPlanProxyToken = mergeProxyToken(merged.zaiCodingPlanProxyUrl,
    [current.zaiCodingPlanProxyUrl, current.zaiCodingPlanProxyToken],
    [before.zaiCodingPlanProxyUrl, before.zaiCodingPlanProxyToken],
    [after.zaiCodingPlanProxyUrl, after.zaiCodingPlanProxyToken], onProxyExpired);
  return merged;
}

function draftUISettings(draft: SettingsDraft): Partial<CharacterVaultSettings['ui']> {
  return {
    showLuckyVortex: draft.showLuckyVortex,
    language: draft.uiLanguage,
    editorFontSize: draft.editorFontSize,
    markdownImageOpenLinks: draft.markdownImageOpenLinks,
    defaultChatPanel: draft.defaultChatPanel,
    requireAgentReview: draft.requireAgentReview,
    agentKeepEdits: draft.agentKeepEdits,
    agentSkillsEnabled: draft.agentSkillsEnabled,
    creatorNotesRemoteWarning: draft.creatorNotesRemoteWarning,
    exportChecklist: draft.exportChecklist,
    roleplayHighlight: normalizeRoleplayHighlight(draft.roleplayHighlight),
    macroHighlight: normalizeMacroHighlight(draft.macroHighlight),
    macroAutoConvert: draft.macroAutoConvert,
  };
}

function draftRowFields(draft: SettingsDraft): Partial<CharacterVaultSettings> {
  return {
    sectionOrder: draft.sectionOrder,
    hiddenSections: draft.hiddenSections,
    contextSectionIds: draft.contextSectionIds,
    studio: normalizeStudioSettings(draft.studio),
    agentSkills: draft.agentSkillsExplicit ? storableAgentSkills(draft.agentSkills) : undefined,
  };
}

function rebaseSettingsDraft(current: SettingsDraft, before: SettingsDraft, after: SettingsDraft): SettingsDraft {
  return {
    ...mergeChangedFields(current, before, after),
    ai: mergeDraftAI(prepareDraftAI(current.ai), prepareDraftAI(before.ai), prepareDraftAI(after.ai)),
  };
}

function draftFromSettings(settings: CharacterVaultSettings, favorites: SettingsDraft['studioFavorites']): SettingsDraft {
  const ui = settings.ui;
  const spell = ui.spellcheck ?? DEFAULT_SPELLCHECK_SETTINGS;
  const sectionOrder = settings.sectionOrder ?? DEFAULT_SECTION_ORDER;
  return {
    ai: mergeLoadedAIConfig(settings.ai ?? DEFAULT_SETTINGS.ai),
    sampler: mergeLoadedSampler({ ...DEFAULT_SETTINGS.sampler, ...settings.sampler }),
    prompts: { ...DEFAULT_SETTINGS.prompts, ...settings.prompts },
    promptModels: normalizePromptModelMap(settings.promptModels),
    toolbar: normalizeToolbarConfig(settings.toolbar),
    agentModel: normalizeModelBinding(settings.agentModel),
    showLuckyVortex: ui.showLuckyVortex ?? true,
    uiLanguage: normalizeUILanguage(ui.language),
    editorFontSize: ui.editorFontSize ?? DEFAULT_CHARACTER_VAULT_SETTINGS.ui.editorFontSize,
    markdownImageOpenLinks: ui.markdownImageOpenLinks ?? DEFAULT_MARKDOWN_IMAGE_OPEN_LINKS,
    defaultChatPanel: normalizeDefaultChatPanel(ui.defaultChatPanel),
    requireAgentReview: ui.requireAgentReview ?? DEFAULT_REQUIRE_AGENT_REVIEW,
    agentKeepEdits: ui.agentKeepEdits ?? DEFAULT_AGENT_KEEP_EDITS,
    agentSkillsEnabled: ui.agentSkillsEnabled ?? DEFAULT_AGENT_SKILLS_ENABLED,
    agentSkills: resolveAgentSkills(settings.agentSkills),
    agentSkillsExplicit: settings.agentSkills !== undefined,
    creatorNotesRemoteWarning: ui.creatorNotesRemoteWarning ?? DEFAULT_CREATOR_NOTES_REMOTE_WARNING,
    exportChecklist: ui.exportChecklist ?? DEFAULT_EXPORT_CHECKLIST,
    roleplayHighlight: normalizeRoleplayHighlight(ui.roleplayHighlight),
    macroHighlight: normalizeMacroHighlight(ui.macroHighlight),
    macroAutoConvert: ui.macroAutoConvert ?? DEFAULT_MACRO_AUTO_CONVERT,
    spellcheckEnabled: spell.enabled,
    spellcheckLanguage: spell.language,
    spellcheckIgnoredWords: spell.ignoredWords ?? [],
    spellcheckCustomWords: spell.customWords ?? [],
    sectionOrder: [...sectionOrder, ...DEFAULT_SECTION_ORDER.filter(id => !sectionOrder.includes(id))],
    hiddenSections: settings.hiddenSections ?? [],
    contextSectionIds: settings.contextSectionIds ?? [],
    studioFavorites: favorites,
    studio: normalizeStudioSettings(settings.studio),
  };
}

export function useSettingsDraft({ isOpen, reloadSettings, addToast, panelRef }: UseSettingsDraftOptions) {
  const [draft, setLoadedDraft] = useState<SettingsDraft>(createDefaultDraft);
  const setDraft = useCallback<React.Dispatch<React.SetStateAction<SettingsDraft>>>((update) => {
    setLoadedDraft((prev) => {
      const next = typeof update === 'function' ? update(prev) : update;
      if (next.ai === prev.ai) return next;

      const goUrl = normalizeOpenCodeGoProxyUrl(next.ai.openCodeGoProxyUrl);
      const zaiUrl = normalizeZaiCodingPlanProxyUrl(next.ai.zaiCodingPlanProxyUrl);
      const ai = {
        ...next.ai,
        openCodeGoProxyToken: goUrl && goUrl === normalizeOpenCodeGoProxyUrl(prev.ai.openCodeGoProxyUrl)
          ? next.ai.openCodeGoProxyToken : undefined,
        zaiCodingPlanProxyToken: zaiUrl && zaiUrl === normalizeZaiCodingPlanProxyUrl(prev.ai.zaiCodingPlanProxyUrl)
          ? next.ai.zaiCodingPlanProxyToken : undefined,
      };
      const prevScope = getProxyProviderScope(prev.ai);
      const nextScope = getProxyProviderScope(ai);
      if (prevScope && nextScope && prevScope !== nextScope &&
          normalizeBaseUrl(ai.baseUrl) === normalizeBaseUrl(prev.ai.baseUrl)) {
        ai.availableModels = [];
      }
      return { ...next, ai };
    });
  }, []);
  const [isLoading, setIsLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [savedDraft, setSavedDraft] = useState<SettingsDraft | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [hasUnreconciledSave, setHasUnreconciledSave] = useState(false);
  /** Tied to the draft it was raised for, so an edit hides it until the next save attempt. */
  const [saveError, setSaveError] = useState<{ fingerprint: string; message: string; retryable?: boolean } | null>(null);
  const [isEditingText, setIsEditingText] = useState(false);
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<SettingsRestore | null>(null);
  const mountedRef = useRef(true);
  const loadedFavoritesRef = useRef<SettingsDraft['studioFavorites']>([]);
  const appliedDraftRef = useRef<SettingsDraft | null>(null);
  const aiResetRevisionRef = useRef(0);
  const pendingRestoreRef = useRef<SettingsRestore | null>(null);
  const draftRef = useRef(draft);
  const savedDraftRef = useRef(savedDraft);
  const readyRef = useRef(false);
  const saveQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const failedSaveRef = useRef<{ fingerprint: string; restore: SettingsRestore | null } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useLayoutEffect(() => {
    savedDraftRef.current = savedDraft;
  }, [savedDraft]);

  useLayoutEffect(() => {
    pendingRestoreRef.current = restoreTarget?.pending ? restoreTarget : null;
  }, [restoreTarget]);

  useLayoutEffect(() => {
    readyRef.current = !isLoading && !loadFailed;
  }, [isLoading, loadFailed]);

  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;

    const loadSettings = async () => {
      setIsLoading(true);
      setLoadFailed(false);
      try {
        const fullSettings = await characterSettingsService.getSettings();
        if (cancelled || !mountedRef.current) return;
        aiResetRevisionRef.current = fullSettings.aiResetRevision ?? 0;
        loadedFavoritesRef.current = getFavoriteTags();
        const loaded = draftFromSettings(fullSettings, loadedFavoritesRef.current);
        appliedDraftRef.current = loaded;
        setLoadedDraft(loaded);
        setSavedDraft(loaded);
        failedSaveRef.current = null;
        setHasUnreconciledSave(false);
        setSaveError(null);
        setLastSavedAt(null);
        setRestoreTarget(null);
        setIsEditingText(false);
      } catch (err) {
        if (cancelled || !mountedRef.current) return;
        console.error('Failed to load settings:', err);
        setLoadFailed(true);
        addToast('error', 'Failed to load settings');
      } finally {
        if (!cancelled && mountedRef.current) {
          setIsLoading(false);
        }
      }
    };

    void loadSettings();
    return () => {
      cancelled = true;
    };
  }, [isOpen, addToast, loadAttempt]);

  const retryLoad = useCallback(() => setLoadAttempt((n) => n + 1), []);

  const readAIResetRevision = useCallback(() => aiResetRevisionRef.current, []);
  const applyAIReset = useCallback(({ ai: config, revision, restored }: {
    ai: AIConfig; revision: number; restored?: CharacterVaultSettings;
  }) => {
    if (revision <= aiResetRevisionRef.current) return;
    aiResetRevisionRef.current = revision;
    const ai = mergeLoadedAIConfig(config);
    if (restored) {
      loadedFavoritesRef.current = getFavoriteTags();
      const current = draftFromSettings(restored, loadedFavoritesRef.current);
      draftRef.current = appliedDraftRef.current = savedDraftRef.current = current;
      pendingRestoreRef.current = null;
      failedSaveRef.current = null;
      if (mountedRef.current) {
        setLoadedDraft(current);
        setSavedDraft(current);
        setRestoreTarget(null);
        setHasUnreconciledSave(false);
        setSaveError(null);
      }
      return;
    }
    const replaceAI = (previous: SettingsDraft): SettingsDraft => ({ ...previous, ai });
    draftRef.current = replaceAI(draftRef.current);
    if (appliedDraftRef.current) appliedDraftRef.current = replaceAI(appliedDraftRef.current);
    if (savedDraftRef.current) savedDraftRef.current = replaceAI(savedDraftRef.current);
    if (!mountedRef.current) return;
    setLoadedDraft(replaceAI);
    setSavedDraft(savedDraftRef.current);
  }, []);

  const persist = useCallback(async (target: SettingsDraft, saved: SettingsDraft, restore: SettingsRestore | null) => {
    const before = appliedDraftRef.current ?? saved;
    const expectedRevision = restore?.aiResetRevision ?? aiResetRevisionRef.current;
    let current: CharacterVaultSettings;
    if (restore) {
      const result = restore.committedRevision === undefined
        ? await commitSettingsBackup(restore.backup, expectedRevision)
        : await characterSettingsService.runSettingsTransaction(async () => {
          const settings = await characterSettingsService.getSettings();
          return { settings, applied: (settings.aiResetRevision ?? 0) === restore.committedRevision };
        });
      current = result.settings;
      const revision = current.aiResetRevision ?? 0;
      if (!result.applied) {
        const persisted = draftFromSettings(current, getFavoriteTags());
        applyAIReset({ ai: persisted.ai, revision, restored: current });
        if (mountedRef.current) addToast('error', 'Settings changed. Choose the backup again to confirm.');
        return { persisted, restoreApplied: false };
      }
      restore.committedRevision = revision;
      aiResetRevisionRef.current = revision;
      if (backupSuppliesFavorites(restore.backup)) {
        const favorites = restore.backup.settings.studioFavorites;
        if (!fieldValuesEqual(favorites, getFavoriteTags())) {
          const newer = await characterSettingsService.runSettingsTransaction(async () => {
            const latest = await characterSettingsService.getSettings();
            if ((latest.aiResetRevision ?? 0) !== revision) return latest;
            loadedFavoritesRef.current = setFavoriteTags(favorites, true);
            notifyFavoritesChanged();
          });
          if (newer) {
            const persisted = draftFromSettings(newer, getFavoriteTags());
            applyAIReset({ ai: persisted.ai, revision: newer.aiResetRevision ?? 0, restored: newer });
            if (mountedRef.current) addToast('error', 'Settings changed. Choose the backup again to confirm.');
            return { persisted, restoreApplied: false };
          }
        }
      }
      const persisted = draftFromSettings(current, getFavoriteTags());
      appliedDraftRef.current = persisted;
      await reloadSettings();
      if (pendingRestoreRef.current === restore) {
        const acknowledge = (latest: SettingsDraft) => latest === target ? persisted : rebaseSettingsDraft(persisted, target, latest);
        draftRef.current = acknowledge(draftRef.current);
        if (mountedRef.current) setLoadedDraft(acknowledge);
      }
      return { persisted, restoreApplied: true };
    }

    let proxyExpired = false;
    const result = await characterSettingsService.runSettingsTransaction(async () => {
      const current = await characterSettingsService.getSettings();
      const revision = current.aiResetRevision ?? 0;
      if (revision !== expectedRevision) return { current, stale: true };
      const ai = mergeDraftAI(prepareDraftAI(current.ai ?? DEFAULT_SETTINGS.ai), prepareDraftAI(before.ai), prepareDraftAI(target.ai),
        () => { proxyExpired = true; });
      const sampler: SamplerSettings = {
        ...target.sampler,
        contextLength: clampContextLength(target.sampler.contextLength),
        maxTokens: Math.min(target.sampler.maxTokens, 8192),
      };
      const toolbar = mergeChangedFields(normalizeToolbarConfig(current.toolbar ?? before.toolbar),
        before.toolbar, normalizeToolbarConfig(target.toolbar));
      const bindings = mergeDraftMap(current.promptModels, before.promptModels, target.promptModels);
      const promptModels = prunePromptModelsForToolbar(normalizePromptModelMap(bindings), toolbar);
      const agentModel = fieldValuesEqual(before.agentModel, target.agentModel) ? current.agentModel : target.agentModel;
      await characterSettingsService.saveAllAISettings(
        ai,
        mergeChangedFields(mergeLoadedSampler(current.sampler ?? before.sampler), before.sampler, sampler),
        mergeChangedFields(current.prompts ?? before.prompts, before.prompts, target.prompts),
        promptModels,
        normalizeModelBinding(agentModel) ?? null,
        toolbar,
      );

      const currentSettings = await characterSettingsService.getSettings();
      await characterSettingsService.saveSettings({
        ...mergeChangedFields(currentSettings, draftRowFields(before), draftRowFields(target)),
        ui: mergeChangedFields(currentSettings.ui, draftUISettings(before), draftUISettings(target)),
      });
      await characterSettingsService.saveSpellcheckSettings(mergeChangedFields<Partial<SpellcheckSettings>>({}, {
        enabled: before.spellcheckEnabled, language: before.spellcheckLanguage,
      }, { enabled: target.spellcheckEnabled, language: target.spellcheckLanguage }));
      return { current: await characterSettingsService.getSettings(), stale: false };
    });

    current = result.current;
    if (result.stale) {
      const persisted = draftFromSettings(current, getFavoriteTags());
      applyAIReset({ ai: persisted.ai, revision: current.aiResetRevision ?? 0, restored: current });
      return { persisted, restoreApplied: false };
    }
    if (!fieldValuesEqual(target.studioFavorites, before.studioFavorites)) {
      loadedFavoritesRef.current = setFavoriteTags(target.studioFavorites, true);
      notifyFavoritesChanged();
    }
    const persisted = draftFromSettings(current, getFavoriteTags());
    if (normalizeBaseUrl(persisted.ai.baseUrl) === normalizeBaseUrl(target.ai.baseUrl)
      && getProxyProviderScope(persisted.ai) === getProxyProviderScope(target.ai)) {
      persisted.ai.availableModels = target.ai.availableModels;
    }
    appliedDraftRef.current = persisted;
    await reloadSettings();
    if (proxyExpired && mountedRef.current) addToast('error', 'The proxy URL changed. Review the current URL before editing its token.');
    const acknowledge = (latest: SettingsDraft) => latest === target ? persisted : rebaseSettingsDraft(persisted, target, latest);
    draftRef.current = acknowledge(draftRef.current);
    if (mountedRef.current) setLoadedDraft(acknowledge);
    return { persisted, restoreApplied: true };
  }, [addToast, applyAIReset, reloadSettings]);

  const runSave = useCallback(async () => {
    const target = draftRef.current;
    const previous = savedDraftRef.current;
    // The draft is defaults or stale until a load succeeds; saving it would overwrite real settings.
    if (!readyRef.current || !previous) return true;
    const restore = pendingRestoreRef.current;
    const fingerprint = draftFingerprint(target);
    if (!failedSaveRef.current && !restore && fingerprint === draftFingerprint(previous)) return true;

    const validationError = validateDraft(target);
    if (validationError) {
      if (mountedRef.current) setSaveError({ fingerprint, message: validationError });
      return !failedSaveRef.current && !restore;
    }

    if (mountedRef.current) setIsSaving(true);
    try {
      const { persisted, restoreApplied } = await persist(target, previous, restore);
      savedDraftRef.current = persisted;
      failedSaveRef.current = null;
      if (restore && pendingRestoreRef.current === restore) {
        pendingRestoreRef.current = null;
        if (mountedRef.current) {
          setRestoreTarget(current => current === restore
            ? restoreApplied ? { ...restore, fingerprint: draftFingerprint(persisted), pending: false } : null
            : current);
        }
      }
      if (!mountedRef.current) return true;
      setSavedDraft(persisted);
      setHasUnreconciledSave(false);
      setSaveError(null);
      setLastSavedAt(Date.now());
      return true;
    } catch (err) {
      failedSaveRef.current = { fingerprint, restore };
      console.error('Failed to save settings:', err);
      if (mountedRef.current) {
        setHasUnreconciledSave(true);
        setSaveError({ fingerprint, message: 'Could not save settings.', retryable: true });
      }
      return false;
    } finally {
      if (mountedRef.current) setIsSaving(false);
    }
  }, [persist]);

  const drainSaves = useCallback(async (exporting = false): Promise<boolean> => {
    for (;;) {
      const target = draftRef.current;
      const failed = failedSaveRef.current;
      if (exporting && failed && failed.restore === pendingRestoreRef.current
        && failed.fingerprint === draftFingerprint(target)) return false;
      const saved = await runSave();
      if (!saved || target === draftRef.current || draftFingerprint(target) === draftFingerprint(draftRef.current)) return saved;
    }
  }, [runSave]);

  const queueSettingsOperation = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const next = saveQueueRef.current.then(operation);
    saveQueueRef.current = next.catch(() => undefined);
    return next;
  }, []);

  const saveNow = useCallback(() => {
    const generation = aiResetRevisionRef.current;
    return queueSettingsOperation(() => generation === aiResetRevisionRef.current ? drainSaves() : Promise.resolve(true));
  }, [drainSaves, queueSettingsOperation]);
  const commitNanoGPTKey = useCallback((url: string, key: string, expectedRevision: number, signal?: AbortSignal) =>
    queueSettingsOperation(async () => {
      const before = draftRef.current;
      const updateKey = (ai: AIConfig): AIConfig => ({
        ...ai,
        apiKeysByBaseUrl: { ...ai.apiKeysByBaseUrl, [url]: key },
        ...(normalizeBaseUrl(ai.baseUrl) === url && { apiKey: key }),
      });
      const committed = await characterSettingsService.runSettingsTransaction(async () => {
        const current = await characterSettingsService.getSettings();
        if (signal?.aborted || (current.aiResetRevision ?? 0) !== expectedRevision) return false;
        await characterSettingsService.saveAISettings(updateKey(prepareDraftAI(current.ai ?? DEFAULT_SETTINGS.ai)));
        return true;
      });
      if (!committed) return false;

      const acknowledge = (draft: SettingsDraft): SettingsDraft => ({ ...draft, ai: updateKey(draft.ai) });
      const keyForUrl = (ai: AIConfig) => normalizeBaseUrl(ai.baseUrl) === url
        ? ai.apiKey : getStoredApiKey(ai.apiKeysByBaseUrl, url);
      const acknowledgeDraft = (draft: SettingsDraft) => keyForUrl(draft.ai) === keyForUrl(before.ai)
        ? acknowledge(draft) : draft;
      if (appliedDraftRef.current) appliedDraftRef.current = acknowledge(appliedDraftRef.current);
      if (savedDraftRef.current) savedDraftRef.current = acknowledge(savedDraftRef.current);
      draftRef.current = acknowledgeDraft(draftRef.current);
      if (mountedRef.current) {
        setSavedDraft(savedDraftRef.current);
        setLoadedDraft(acknowledgeDraft);
      }
      await reloadSettings().catch(error => console.error('Could not refresh settings after NanoGPT sign-in:', error));
      return true;
    }), [queueSettingsOperation, reloadSettings]);
  const watchReset = !!savedDraft && !isLoading && !loadFailed && isOpen;
  useEffect(() => {
    if (!watchReset) return;
    return characterSettingsService.watchAISettings(state => {
      if (state.revision <= aiResetRevisionRef.current) return;
      void queueSettingsOperation(async () => { if (mountedRef.current) applyAIReset(state); });
    });
  }, [watchReset, applyAIReset, queueSettingsOperation]);
  const restoreSettingsBackup = useCallback((backup: SettingsBackupFile, expectedRevision = aiResetRevisionRef.current) => {
    if (expectedRevision !== aiResetRevisionRef.current) {
      addToast('error', 'Settings changed. Choose the backup again to confirm.');
      return;
    }
    const restored = applyBackupToDraft(draftRef.current, backup);
    const target: SettingsRestore = {
      date: backup.exportedAt,
      fingerprint: draftFingerprint(restored),
      pending: true,
      backup,
      aiResetRevision: expectedRevision,
    };
    pendingRestoreRef.current = target;
    setDraft(restored);
    setRestoreTarget(target);
  }, [addToast, setDraft]);
  const exportSettingsBackup = useCallback((includeKeys: boolean) => queueSettingsOperation(async () => {
    if (!await drainSaves(true)) return null;
    const savedDraft = savedDraftRef.current;
    if (!savedDraft || draftFingerprint(draftRef.current) !== draftFingerprint(savedDraft)) return null;
    const settings = await characterSettingsService.getSettings();
    return buildSettingsBackup(settings, includeKeys, getFavoriteTags());
  }), [drainSaves, queueSettingsOperation]);

  const isTextareaInPanel = useCallback(
    (el: EventTarget | null): el is HTMLTextAreaElement =>
      el instanceof HTMLTextAreaElement && !!panelRef.current?.contains(el),
    [panelRef]
  );

  const clearAISettings = useCallback(() => queueSettingsOperation(async () => {
    applyAIReset(await characterSettingsService.clearAISettings());
  }), [applyAIReset, queueSettingsOperation]);

  const currentFingerprint = useMemo(() => draftFingerprint(draft), [draft]);
  const isDirty = useMemo(
    () =>
      !isLoading &&
      !loadFailed &&
      savedDraft !== null &&
      (hasUnreconciledSave || !!restoreTarget?.pending || currentFingerprint !== draftFingerprint(savedDraft)),
    [currentFingerprint, savedDraft, isLoading, loadFailed, hasUnreconciledSave, restoreTarget]
  );

  useEffect(() => {
    if (!isOpen || !isDirty) return;
    const timeoutId = window.setTimeout(() => {
      // Prompts save on blur so half-typed text never reaches storage or flashes an error.
      if (isTextareaInPanel(document.activeElement)) return;
      void saveNow();
    }, AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(timeoutId);
  }, [isOpen, isDirty, draft, saveNow, isTextareaInPanel]);

  useEffect(() => {
    if (!isOpen) return;
    const handleFocusIn = (e: FocusEvent) => setIsEditingText(isTextareaInPanel(e.target));
    const handleFocusOut = (e: FocusEvent) => {
      if (!isTextareaInPanel(e.target)) return;
      setIsEditingText(false);
      void saveNow();
    };
    document.addEventListener('focusin', handleFocusIn);
    document.addEventListener('focusout', handleFocusOut);
    return () => {
      document.removeEventListener('focusin', handleFocusIn);
      document.removeEventListener('focusout', handleFocusOut);
    };
  }, [isOpen, saveNow, isTextareaInPanel]);

  return {
    draft,
    setDraft,
    isLoading,
    loadFailed,
    retryLoad,
    isDirty,
    isSaving,
    isEditingText,
    saveError: isDirty && saveError?.fingerprint === currentFingerprint ? saveError.message : null,
    canRetrySave: isDirty && saveError?.fingerprint === currentFingerprint && !!saveError.retryable,
    lastSavedAt,
    flush: saveNow,
    exportSettingsBackup,
    restoreSettingsBackup,
    restoredBackupDate: restoreTarget && !restoreTarget.pending && savedDraft && restoreTarget.fingerprint === draftFingerprint(savedDraft)
      ? restoreTarget.date : null,
    clearAISettings,
    readAIResetRevision,
    commitNanoGPTKey,
  };
}
