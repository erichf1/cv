/**
 * @fileoverview Settings Service for managing AI and application settings for CharacterVault.
 * @module @services/CharacterSettingsService
 */

import { liveQuery } from 'dexie';
import type { CharacterVaultSettings } from '../db/characterTypes';
import type {
  AIConfig,
  SamplerSettings,
  PromptSettings,
  PromptModelBinding,
  PromptModelMap,
  MacroHighlightSettings,
  RoleplayHighlightSettings,
  SpellcheckSettings,
  StudioSettings,
  ToolbarConfig,
} from '../db/characterTypes';
import { DEFAULT_SETTINGS } from '../db/characterTypes';
import {
  DEFAULT_CHARACTER_VAULT_SETTINGS,
  DEFAULT_MARKDOWN_IMAGE_OPEN_LINKS,
  DEFAULT_SECTION_ORDER,
  DEFAULT_SPELLCHECK_SETTINGS,
  DEFAULT_STUDIO_SETTINGS,
  normalizeMacroHighlight,
  normalizeRoleplayHighlight,
  normalizeStudioSettings,
  normalizeToolbarConfig,
} from '../db/characterTypes';
import { characterDb } from '../db/CharacterDatabase';
import type { CharacterSection } from '../db/characterTypes';
import { normalizeModelBinding, normalizePromptModelMap } from './resolveOperationConfig';
import { normalizeEndpointModes } from '../utils/aiBaseUrl';
import { normalizeCardTargetLanguage } from '../i18n/languages';
import { normalizeOpenCodeGoProxyUrl } from './providers/OpenCodeGoProvider';
import { normalizeZaiCodingPlanProxyUrl } from './providers/ZaiCodingPlanProvider';

/** Drop ephemeral UI-only fields so model catalogs never land in IndexedDB. */
export function persistableAIConfig(aiConfig: AIConfig): AIConfig {
  return {
    ...DEFAULT_SETTINGS.ai,
    ...aiConfig,
    openCodeGoProxyToken: normalizeOpenCodeGoProxyUrl(aiConfig.openCodeGoProxyUrl)
      ? aiConfig.openCodeGoProxyToken?.trim() || undefined : undefined,
    zaiCodingPlanProxyToken: normalizeZaiCodingPlanProxyUrl(aiConfig.zaiCodingPlanProxyUrl)
      ? aiConfig.zaiCodingPlanProxyToken?.trim() || undefined : undefined,
    cardTargetLanguage: normalizeCardTargetLanguage(aiConfig.cardTargetLanguage),
    ...(aiConfig.endpointModesByBaseUrl && {
      endpointModesByBaseUrl: normalizeEndpointModes(aiConfig.endpointModesByBaseUrl),
    }),
    availableModels: [],
  };
}

/**
 * Settings Service class for managing application settings in CharacterVault
 */
export class CharacterSettingsService {
  runSettingsTransaction<T>(operation: () => Promise<T>): Promise<T> {
    return characterDb.transaction('rw', characterDb.settings, operation);
  }

  private updateStoredSettings<T extends CharacterVaultSettings>(update: (current: CharacterVaultSettings) => T): Promise<T> {
    return this.runSettingsTransaction(async () => {
      const current = await this.getSettings();
      const next = update(current);
      if (next !== current) await characterDb.settings.put(next);
      return next;
    });
  }

  watchAISettings(onChange: (state: { ai: AIConfig; revision: number; restored?: CharacterVaultSettings }) => void): () => void {
    const subscription = liveQuery(() => characterDb.settings.get('app-settings')).subscribe({
      next: row => {
        if (row) onChange({
          ai: row.ai ?? DEFAULT_SETTINGS.ai, revision: row.aiResetRevision ?? 0,
          ...(row.settingsRestoreRevision !== undefined && row.settingsRestoreRevision === row.aiResetRevision && { restored: row }),
        });
      },
      error: () => {},
    });
    return () => subscription.unsubscribe();
  }

  /**
   * Get all settings
   */
  async getSettings(): Promise<CharacterVaultSettings> {
    const settings = await characterDb.getSettings();

    if (!settings) {
      // Create default settings if none exist
      const defaultSettings: CharacterVaultSettings = {
        id: 'app-settings',
        ui: {
          ...DEFAULT_CHARACTER_VAULT_SETTINGS.ui,
        },
        version: 1,
      };
      await characterDb.settings.add(defaultSettings);
      return defaultSettings;
    }

    return {
      ...settings,
      ui: {
        ...settings.ui,
        spellcheck: settings.ui.spellcheck ?? { ...DEFAULT_SPELLCHECK_SETTINGS },
        markdownImageOpenLinks: settings.ui.markdownImageOpenLinks ?? DEFAULT_MARKDOWN_IMAGE_OPEN_LINKS,
      },
    };
  }

  /** Whether Markdown image links open on click in editors. */
  async getMarkdownImageOpenLinks(): Promise<boolean> {
    const settings = await this.getSettings();
    return settings.ui.markdownImageOpenLinks ?? DEFAULT_MARKDOWN_IMAGE_OPEN_LINKS;
  }

  /** Persist the Markdown image click-to-open Studio preference. */
  async saveMarkdownImageOpenLinks(enabled: boolean): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, ui: { ...settings.ui, markdownImageOpenLinks: enabled } }));
  }

  async saveEditorFontSize(size: number): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, ui: { ...settings.ui, editorFontSize: size } }));
  }

  /** Roleplay prose colors, merged with defaults so all fields exist. */
  async getRoleplayHighlight(): Promise<RoleplayHighlightSettings> {
    const settings = await this.getSettings();
    return normalizeRoleplayHighlight(settings.ui.roleplayHighlight);
  }

  /** Persist roleplay prose colors (merging with existing values). */
  async saveRoleplayHighlight(updates: Partial<RoleplayHighlightSettings>): Promise<void> {
    await this.updateStoredSettings(settings => ({
      ...settings, ui: { ...settings.ui, roleplayHighlight: normalizeRoleplayHighlight({ ...settings.ui.roleplayHighlight, ...updates }) },
    }));
  }

  /** Name-macro colors, merged with defaults so all fields exist. */
  async getMacroHighlight(): Promise<MacroHighlightSettings> {
    const settings = await this.getSettings();
    return normalizeMacroHighlight(settings.ui.macroHighlight);
  }

  /** Persist name-macro colors (merging with existing values). */
  async saveMacroHighlight(updates: Partial<MacroHighlightSettings>): Promise<void> {
    await this.updateStoredSettings(settings => ({
      ...settings, ui: { ...settings.ui, macroHighlight: normalizeMacroHighlight({ ...settings.ui.macroHighlight, ...updates }) },
    }));
  }

  /**
    * Get spellcheck settings, merging with defaults so all fields exist.
    */
  async getSpellcheckSettings(): Promise<SpellcheckSettings> {
    const settings = await this.getSettings();
    return {
      ...DEFAULT_SPELLCHECK_SETTINGS,
      ...(settings.ui.spellcheck ?? {}),
    };
  }

  /**
   * Persist spellcheck settings (merging with existing values).
   */
  async saveSpellcheckSettings(updates: Partial<SpellcheckSettings>): Promise<void> {
    await this.updateStoredSettings(settings => {
      const current = settings.ui.spellcheck ?? DEFAULT_SPELLCHECK_SETTINGS;
      const spellcheck: SpellcheckSettings = {
        ...DEFAULT_SPELLCHECK_SETTINGS,
        ...current,
        ...updates,
        ignoredWords: updates.ignoredWords ?? current.ignoredWords ?? [],
        customWords: updates.customWords ?? current.customWords ?? [],
      };
      return { ...settings, ui: { ...settings.ui, spellcheck } };
    });
  }

  /**
   * Add a word to the user's ignore list (lowercased, deduped).
   */
  async addIgnoredWord(word: string): Promise<void> {
    await this.runSettingsTransaction(async () => {
      const trimmed = word.trim().toLowerCase();
      if (!trimmed) return;
      const current = await this.getSpellcheckSettings();
      if (current.ignoredWords.includes(trimmed)) return;
      await this.saveSpellcheckSettings({
        ignoredWords: [...current.ignoredWords, trimmed],
      });
    });
  }

  /**
   * Add a word to the personal dictionary (lowercased, deduped).
   */
  async addCustomWord(word: string): Promise<void> {
    await this.runSettingsTransaction(async () => {
      const trimmed = word.trim().toLowerCase();
      if (!trimmed) return;
      const current = await this.getSpellcheckSettings();
      if (current.customWords.includes(trimmed)) return;
      await this.saveSpellcheckSettings({
        customWords: [...current.customWords, trimmed],
      });
    });
  }

  /**
   * Save all settings
   */
  async saveSettings(settings: CharacterVaultSettings): Promise<void> {
    await characterDb.settings.put(settings);
  }

  /**
   * Get AI configuration
   */
  async getAISettings(): Promise<AIConfig> {
    const settings = await this.getSettings();
    return persistableAIConfig(settings.ai ?? DEFAULT_SETTINGS.ai);
  }

  /**
   * Save AI configuration
   */
  async saveAISettings(aiConfig: AIConfig): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, ai: persistableAIConfig(aiConfig) }));
  }

  /**
   * Get current sampler settings
   */
  async getSamplerSettings(): Promise<SamplerSettings> {
    const settings = await this.getSettings();
    // Merge with defaults to ensure all properties exist
    return {
      ...DEFAULT_SETTINGS.sampler,
      ...settings.sampler,
    };
  }

  /**
   * Save sampler settings
   */
  async saveSamplerSettings(sampler: SamplerSettings): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, sampler: { ...DEFAULT_SETTINGS.sampler, ...sampler } }));
  }

  /**
   * Get context panel section IDs (for AI context)
   */
  async getContextSectionIds(): Promise<CharacterSection[]> {
    const settings = await this.getSettings();
    return settings.contextSectionIds || [];
  }

  /**
   * Save context panel section IDs
   */
  async saveContextSectionIds(sectionIds: CharacterSection[]): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, contextSectionIds: sectionIds }));
  }

  /**
   * Add a section to the context panel
   */
  async addContextSection(sectionId: CharacterSection): Promise<void> {
    await this.updateStoredSettings(settings => {
      const current = settings.contextSectionIds ?? [];
      return current.includes(sectionId) ? settings : { ...settings, contextSectionIds: [...current, sectionId] };
    });
  }

  /**
   * Remove a section from the context panel
   */
  async removeContextSection(sectionId: CharacterSection): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, contextSectionIds: (settings.contextSectionIds ?? []).filter(id => id !== sectionId) }));
  }

  /**
   * Get AI prompt settings
   */
  async getPromptSettings(): Promise<PromptSettings> {
    const settings = await this.getSettings();
    // Merge with defaults to ensure all properties exist
    return {
      ...DEFAULT_SETTINGS.prompts,
      ...settings.prompts,
    };
  }

  /**
   * Get per-operation model routing map
   */
  async getPromptModels(): Promise<PromptModelMap> {
    const settings = await this.getSettings();
    return normalizePromptModelMap(settings.promptModels);
  }

  async getAgentModel(): Promise<PromptModelBinding | undefined> {
    const settings = await this.getSettings();
    return normalizeModelBinding(settings.agentModel);
  }

  async getStudioSettings(): Promise<StudioSettings> {
    const settings = await this.getSettings();
    return normalizeStudioSettings(settings.studio ?? DEFAULT_STUDIO_SETTINGS);
  }

  async saveStudioSettings(studio: StudioSettings): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, studio: normalizeStudioSettings(studio) }));
  }

  /**
   * Save AI prompt settings
   */
  async savePromptSettings(prompts: PromptSettings): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, prompts: { ...DEFAULT_SETTINGS.prompts, ...prompts } }));
  }

  /**
   * Save per-operation model routing map
   */
  async savePromptModels(promptModels: PromptModelMap): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, promptModels: normalizePromptModelMap(promptModels) }));
  }

  /**
   * Get toolbar button layout + user-created ops
   */
  async getToolbarConfig(): Promise<ToolbarConfig> {
    const settings = await this.getSettings();
    return normalizeToolbarConfig(settings.toolbar);
  }

  /**
   * Save toolbar button layout + user-created ops
   */
  async saveToolbarConfig(toolbar: ToolbarConfig): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, toolbar: normalizeToolbarConfig(toolbar) }));
  }

  /**
   * Save all AI-related settings at once (avoids race conditions)
   */
  async saveAllAISettings(
    aiConfig: AIConfig,
    sampler: SamplerSettings,
    prompts: PromptSettings,
    promptModels?: PromptModelMap,
    agentModel?: PromptModelBinding | null,
    toolbar?: ToolbarConfig,
  ): Promise<void> {
    await this.updateStoredSettings(settings => ({
      ...settings,
      ai: persistableAIConfig(aiConfig),
      sampler: {
        ...DEFAULT_SETTINGS.sampler,
        ...sampler,
      },
      prompts: {
        ...DEFAULT_SETTINGS.prompts,
        ...prompts,
      },
      promptModels:
        promptModels !== undefined
          ? normalizePromptModelMap(promptModels)
          : normalizePromptModelMap(settings.promptModels),
      agentModel:
        agentModel !== undefined
          ? normalizeModelBinding(agentModel)
          : normalizeModelBinding(settings.agentModel),
      toolbar:
        toolbar !== undefined
          ? normalizeToolbarConfig(toolbar)
          : normalizeToolbarConfig(settings.toolbar),
    }));
  }

  /**
   * Apply a sampler preset by ID
   */
  async applySamplerPreset(presetId: string): Promise<void> {
    const presets = DEFAULT_SETTINGS.samplerPresets;
    const preset = presets.find(p => p.id === presetId);
    
    if (!preset) {
      throw new Error(`Preset with ID "${presetId}" not found`);
    }
    
    await this.saveSamplerSettings(preset.settings);
  }

  /**
   * Reset settings to defaults
   */
  async resetToDefaults(): Promise<CharacterVaultSettings> {
    return this.updateStoredSettings(settings => ({
      ...DEFAULT_CHARACTER_VAULT_SETTINGS,
      id: 'app-settings',
      aiResetRevision: (settings.aiResetRevision ?? 0) + 1,
      ai: DEFAULT_SETTINGS.ai,
      sampler: DEFAULT_SETTINGS.sampler,
      prompts: DEFAULT_SETTINGS.prompts,
      promptModels: {},
      toolbar: normalizeToolbarConfig(DEFAULT_SETTINGS.toolbar),
      contextSectionIds: [],
      studio: {
        enabledFields: { ...DEFAULT_STUDIO_SETTINGS.enabledFields },
        prompts: { ...DEFAULT_STUDIO_SETTINGS.prompts },
        tags: {
          hideNsfw: false,
          hiddenCategories: [],
          customTags: {},
        },
      },
    }));
  }

  /**
   * Get section tab order. Falls back to DEFAULT_SECTION_ORDER if not set.
   * Any sections not in the saved list are appended at the end.
   */
  async getSectionOrder(): Promise<CharacterSection[]> {
    const settings = await this.getSettings();
    const saved = settings.sectionOrder;
    if (!saved) return [...DEFAULT_SECTION_ORDER];

    // Append any new sections not in the saved list
    const missing = DEFAULT_SECTION_ORDER.filter(id => !saved.includes(id));
    return [...saved, ...missing];
  }

  /**
   * Save custom section tab order.
   */
  async saveSectionOrder(sectionOrder: CharacterSection[]): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, sectionOrder }));
  }

  /**
   * Get hidden section IDs. Falls back to empty (all visible).
   */
  async getHiddenSections(): Promise<CharacterSection[]> {
    const settings = await this.getSettings();
    return settings.hiddenSections || [];
  }

  /**
   * Save hidden section IDs.
   */
  async saveHiddenSections(hiddenSections: CharacterSection[]): Promise<void> {
    await this.updateStoredSettings(settings => ({ ...settings, hiddenSections }));
  }

  /**
   * Reset section layout (order + hidden) to defaults.
   */
  async resetSectionLayout(): Promise<void> {
    await this.updateStoredSettings(settings => {
      const reset = { ...settings };
      delete reset.sectionOrder;
      delete reset.hiddenSections;
      return reset;
    });
  }

  /**
   * Clear only AI-related settings while preserving characters and other data.
   * This removes the API key and other sensitive AI configuration from storage.
   */
  async clearAISettings(): Promise<{ ai: AIConfig; revision: number }> {
    const { ai, aiResetRevision } = await this.updateStoredSettings(settings => ({
      ...settings,
      ai: {
        ...DEFAULT_SETTINGS.ai,
        cardTargetLanguage: normalizeCardTargetLanguage(settings.ai?.cardTargetLanguage),
        customBaseUrlPresets: settings.ai?.customBaseUrlPresets ?? [],
      },
      aiResetRevision: (settings.aiResetRevision ?? 0) + 1,
      sampler: settings.sampler ?? DEFAULT_SETTINGS.sampler,
      prompts: settings.prompts ?? DEFAULT_SETTINGS.prompts,
      promptModels: normalizePromptModelMap(settings.promptModels),
      agentModel: normalizeModelBinding(settings.agentModel),
      toolbar: normalizeToolbarConfig(settings.toolbar),
    }));
    return { ai, revision: aiResetRevision };
  }
}

/**
 * Singleton instance of the character settings service
 */
export const characterSettingsService = new CharacterSettingsService();
