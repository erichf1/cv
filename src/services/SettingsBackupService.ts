import type {
  AgentSkill,
  AIConfig,
  CharacterSection,
  CharacterVaultSettings,
  DefaultChatPanel,
  MacroHighlightSettings,
  OpenRouterOptions,
  PromptModelBinding,
  PromptModelMap,
  PromptSettings,
  RoleplayHighlightSettings,
  SamplerSettings,
  SpellcheckSettings,
  StudioSettings,
  ToolbarConfig,
} from '../db/characterTypes';
import {
  CHARACTER_SECTIONS,
  DEFAULT_AGENT_KEEP_EDITS,
  DEFAULT_AGENT_SKILLS_ENABLED,
  DEFAULT_CHARACTER_VAULT_SETTINGS,
  DEFAULT_CREATOR_NOTES_REMOTE_WARNING,
  DEFAULT_EXPORT_CHECKLIST,
  DEFAULT_MACRO_AUTO_CONVERT,
  DEFAULT_SECTION_ORDER,
  DEFAULT_SETTINGS,
  DEFAULT_SPELLCHECK_SETTINGS,
  OPENROUTER_QUANT_FLOORS,
  OPENROUTER_SORTS,
  clampContextLength,
  normalizeDefaultChatPanel,
  normalizeMacroHighlight,
  normalizeRoleplayHighlight,
  normalizeStudioSettings,
  normalizeToolbarConfig,
} from '../db/characterTypes';
import {
  getStoredApiKey,
  normalizeBaseUrl,
  normalizeCustomBaseUrlPresets,
  normalizeEndpointModes,
} from '../utils/aiBaseUrl';
import { downloadBlob } from '../utils/downloadBlob';
import { MAX_FONT_SIZE, MIN_FONT_SIZE } from '../editor/extensions/fontSizeControl';
import { normalizeAgentSkills, resolveAgentSkills } from './agentSkills';
import { INITIAL_DEFAULT_AGENT_SKILLS } from '../db/defaultAgentSkills';
import { characterSettingsService, persistableAIConfig } from './CharacterSettingsService';
import { normalizeModelBinding, normalizePromptModelMap } from './resolveOperationConfig';
import { prunePromptModelsForToolbar } from './toolbarConfig';
import { normalizeCardTargetLanguage, normalizeUILanguage, type UILanguage } from '../i18n/languages';
import { getProxyProviderScope } from './providers';

export const SETTINGS_BACKUP_KIND = 'charactervault-settings';
export const SETTINGS_BACKUP_VERSION = 1;

export interface StudioFavoriteRef {
  category: string;
  tag: string;
}

type BackupSpellcheck = Pick<SpellcheckSettings, 'enabled' | 'language'>
  & Partial<Pick<SpellcheckSettings, 'ignoredWords' | 'customWords'>>;

export interface SettingsBackupData {
  ai: AIConfig;
  sampler: SamplerSettings;
  prompts: PromptSettings;
  promptModels: PromptModelMap;
  toolbar: ToolbarConfig;
  agentModel: PromptModelBinding | null;
  studio: StudioSettings;
  studioFavorites: StudioFavoriteRef[];
  ui: Omit<CharacterVaultSettings['ui'], 'spellcheck'> & { spellcheck: BackupSpellcheck };
  sectionOrder: CharacterSection[];
  hiddenSections: CharacterSection[];
  contextSectionIds: CharacterSection[];
  /** Missing in backups made before skills existed; restoring one keeps the current skills. */
  agentSkills?: AgentSkill[];
  agentSkillsImplicit?: boolean;
}

export interface SettingsBackupFile {
  kind: typeof SETTINGS_BACKUP_KIND;
  version: typeof SETTINGS_BACKUP_VERSION;
  exportedAt: string;
  includeKeys: boolean;
  clearedRouting?: RoutingField[];
  settings: SettingsBackupData;
}

const ROUTING_FIELDS = ['selectedProvider', 'openRouter.sort', 'openRouter.minQuantization'] as const;
type RoutingField = (typeof ROUTING_FIELDS)[number];
const suppliedSettings = new WeakMap<SettingsBackupFile, Record<string, unknown>>();
const nestedSettings = new Set(['ai', 'ai.openRouter', 'sampler', 'prompts', 'studio', 'studio.enabledFields',
  'studio.prompts', 'studio.tags', 'ui', 'ui.spellcheck', 'ui.roleplayHighlight', 'ui.macroHighlight']);

function supplyRoutingClears(settings: Record<string, unknown>, clears: readonly RoutingField[] = []) {
  if (clears.length === 0) return settings;
  const ai = isRecord(settings.ai) ? { ...settings.ai } : {};
  const openRouter = isRecord(ai.openRouter) ? { ...ai.openRouter } : {};
  for (const field of clears) {
    if (field === 'selectedProvider') ai.selectedProvider ??= null;
    else {
      const key = field === 'openRouter.sort' ? 'sort' : 'minQuantization';
      openRouter[key] ??= null;
      ai.openRouter = openRouter;
    }
  }
  return { ...settings, ai };
}

function replaceSuppliedSettings(
  current: Record<string, unknown>, normalized: Record<string, unknown>, supplied: Record<string, unknown>, path = '',
): Record<string, unknown> {
  const next = { ...current };
  for (const [key, raw] of Object.entries(supplied)) {
    if (!Object.hasOwn(normalized, key) || raw === undefined) continue;
    const field = path ? `${path}.${key}` : key;
    const value = normalized[key];
    const saved = current[key];
    next[key] = nestedSettings.has(field) && isRecord(raw) && isRecord(value)
      ? replaceSuppliedSettings(isRecord(saved) ? saved : {}, value, raw, field)
      : value;
  }
  return next;
}

export function backupSuppliesFavorites(backup: SettingsBackupFile): boolean {
  return (suppliedSettings.get(backup) ?? backup.settings).studioFavorites !== undefined;
}

export async function commitSettingsBackup(
  backup: SettingsBackupFile, expectedRevision?: number,
): Promise<{ settings: CharacterVaultSettings; applied: boolean }> {
  return characterSettingsService.runSettingsTransaction(async () => {
    const current = await characterSettingsService.getSettings();
    const revision = current.aiResetRevision ?? 0;
    if (expectedRevision !== undefined && revision !== expectedRevision) return { settings: current, applied: false };
    const supplied = suppliedSettings.get(backup) ?? supplyRoutingClears({ ...backup.settings }, backup.clearedRouting);
    const { studioFavorites: omittedFavorites, agentSkillsImplicit, ...values } = normalizeBackupData(backup.settings);
    void omittedFavorites;
    const currentAI: AIConfig = current.ai ?? DEFAULT_SETTINGS.ai;
    const settings = replaceSuppliedSettings(current as unknown as Record<string, unknown>, values, supplied) as unknown as CharacterVaultSettings;
    if (supplied.ai !== undefined) {
      const imported = { ...currentAI, ...settings.ai };
      const activeUrl = normalizeBaseUrl(imported.baseUrl);
      const currentUrl = normalizeBaseUrl(currentAI.baseUrl);
      const rawAI = isRecord(supplied.ai) ? supplied.ai : {};
      const keys: Record<string, string> = {
        ...(backup.includeKeys && rawAI.apiKeysByBaseUrl !== undefined ? imported.apiKeysByBaseUrl : currentAI.apiKeysByBaseUrl),
      };
      if (activeUrl && currentAI.apiKey && currentUrl && !Object.hasOwn(keys, currentUrl)
        && !(backup.includeKeys && rawAI.apiKeysByBaseUrl !== undefined)) keys[currentUrl] = currentAI.apiKey;
      if (backup.includeKeys && rawAI.apiKey !== undefined && activeUrl) {
        if (imported.apiKey) keys[activeUrl] = imported.apiKey;
        else delete keys[activeUrl];
      }
      settings.ai = persistableAIConfig({
        ...imported,
        apiKey: activeUrl ? getStoredApiKey(keys, activeUrl) : backup.includeKeys && rawAI.apiKey !== undefined ? imported.apiKey : '',
        apiKeysByBaseUrl: keys,
        openCodeGoProxyUrl: currentAI.openCodeGoProxyUrl,
        openCodeGoProxyToken: currentAI.openCodeGoProxyToken,
        zaiCodingPlanProxyUrl: currentAI.zaiCodingPlanProxyUrl,
        zaiCodingPlanProxyToken: currentAI.zaiCodingPlanProxyToken,
      });
    }
    if (agentSkillsImplicit) settings.agentSkills = undefined;
    if (settings.agentModel === null) delete settings.agentModel;
    settings.aiResetRevision = revision + 1;
    settings.settingsRestoreRevision = revision + 1;
    await characterSettingsService.saveSettings(settings);
    return { settings, applied: true };
  });
}

const VALID_SECTIONS = new Set<string>(CHARACTER_SECTIONS.map((s) => s.id));
const VALID_REASONING_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asStringMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function asWordList(value: unknown, label: 'ignoredWords' | 'customWords'): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string' && entry.trim())) {
    throw new Error(label === 'ignoredWords'
      ? 'Invalid spellcheck ignored words list.'
      : 'Invalid spellcheck custom words list.');
  }
  return [...new Set(value.map(entry => entry.trim().toLowerCase()))];
}

function normalizeSectionList(value: unknown): CharacterSection[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: CharacterSection[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !VALID_SECTIONS.has(entry) || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry as CharacterSection);
  }
  return out;
}

function normalizeSectionOrder(value: unknown): CharacterSection[] {
  return Array.isArray(value) ? normalizeSectionList(value) : [...DEFAULT_SECTION_ORDER];
}

function normalizeFavoriteRefs(value: unknown): StudioFavoriteRef[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: StudioFavoriteRef[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { category, tag } = entry;
    if (typeof category !== 'string' || typeof tag !== 'string') continue;
    if (!category || !tag) continue;
    const key = `${category}:${tag}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ category, tag });
  }
  return out;
}

function normalizeBackupAI(value: unknown): AIConfig {
  const raw = isRecord(value) ? value : {};
  const base: AIConfig = {
    ...DEFAULT_SETTINGS.ai,
    baseUrl: asString(raw.baseUrl, DEFAULT_SETTINGS.ai.baseUrl),
    cardTargetLanguage: normalizeCardTargetLanguage(raw.cardTargetLanguage),
    ...(raw.endpointModesByBaseUrl !== undefined && {
      endpointModesByBaseUrl: normalizeEndpointModes(raw.endpointModesByBaseUrl),
    }),
    apiKey: asString(raw.apiKey, ''),
    apiKeysByBaseUrl: asStringMap(raw.apiKeysByBaseUrl),
    modelId: asString(raw.modelId, ''),
    modelIdsByBaseUrl: asStringMap(raw.modelIdsByBaseUrl),
    availableModels: [],
    enableStreaming: asBoolean(raw.enableStreaming, DEFAULT_SETTINGS.ai.enableStreaming),
    enableReasoning: asBoolean(raw.enableReasoning, DEFAULT_SETTINGS.ai.enableReasoning),
    showReasoning: asBoolean(raw.showReasoning, DEFAULT_SETTINGS.ai.showReasoning),
    reasoningEffort:
      typeof raw.reasoningEffort === 'string' && VALID_REASONING_EFFORTS.has(raw.reasoningEffort)
        ? (raw.reasoningEffort as AIConfig['reasoningEffort'])
        : DEFAULT_SETTINGS.ai.reasoningEffort,
    lastCustomBaseUrl: asString(raw.lastCustomBaseUrl, ''),
    customBaseUrlPresets: normalizeCustomBaseUrlPresets(raw.customBaseUrlPresets),
    selectedProvider: typeof raw.selectedProvider === 'string' ? raw.selectedProvider : undefined,
    providerByModelId: asStringMap(raw.providerByModelId),
    subscriptionModelsOnly: asBoolean(
      raw.subscriptionModelsOnly,
      DEFAULT_SETTINGS.ai.subscriptionModelsOnly ?? false
    ),
    billingMode: raw.billingMode === 'paygo' ? 'paygo' : 'sub',
    enableCacheProviderRouting: asBoolean(
      raw.enableCacheProviderRouting,
      DEFAULT_SETTINGS.ai.enableCacheProviderRouting ?? false
    ),
    openRouter: normalizeBackupOpenRouter(raw.openRouter),
  };
  return persistableAIConfig(base);
}

function normalizeBackupOpenRouter(value: unknown): OpenRouterOptions {
  const raw = isRecord(value) ? value : {};
  return {
    providerByModelId: asStringMap(raw.providerByModelId),
    pinnedHostOnly: asBoolean(raw.pinnedHostOnly, false),
    sort: OPENROUTER_SORTS.find((sort) => sort === raw.sort),
    denyDataCollection: asBoolean(raw.denyDataCollection, false),
    zdrOnly: asBoolean(raw.zdrOnly, false),
    minQuantization: OPENROUTER_QUANT_FLOORS.find((floor) => floor === raw.minQuantization),
    hideUnknownQuant: asBoolean(raw.hideUnknownQuant, false),
    freeModelsOnly: asBoolean(raw.freeModelsOnly, false),
    exactoForAgent: asBoolean(raw.exactoForAgent, false),
  };
}

function normalizeBackupSampler(value: unknown): SamplerSettings {
  const raw = isRecord(value) ? value : {};
  const d = DEFAULT_SETTINGS.sampler;
  return {
    temperature: asNumber(raw.temperature, d.temperature),
    topP: asNumber(raw.topP, d.topP),
    contextLength: clampContextLength(asNumber(raw.contextLength, d.contextLength)),
    maxTokens: Math.min(asNumber(raw.maxTokens, d.maxTokens), 8192),
  };
}

function normalizeBackupPrompts(value: unknown): PromptSettings {
  const raw = isRecord(value) ? value : {};
  const d = DEFAULT_SETTINGS.prompts;
  return {
    expand: asString(raw.expand, d.expand),
    rewrite: asString(raw.rewrite, d.rewrite),
    instruct: asString(raw.instruct, d.instruct),
    shorten: asString(raw.shorten, d.shorten),
    lengthen: asString(raw.lengthen, d.lengthen),
    vivid: asString(raw.vivid, d.vivid),
    emotion: asString(raw.emotion, d.emotion),
    grammar: asString(raw.grammar, d.grammar),
  };
}

function normalizeBackupUi(value: unknown): SettingsBackupData['ui'] {
  const raw = isRecord(value) ? value : {};
  const defaults = DEFAULT_CHARACTER_VAULT_SETTINGS.ui;
  const spellRaw = isRecord(raw.spellcheck) ? raw.spellcheck : {};
  const theme = raw.theme === 'light' || raw.theme === 'dark' || raw.theme === 'system' ? raw.theme : defaults.theme;
  return {
    theme,
    ...(raw.language !== undefined && { language: normalizeUILanguage(raw.language) }),
    editorFontSize: Math.min(
      MAX_FONT_SIZE,
      Math.max(MIN_FONT_SIZE, asNumber(raw.editorFontSize, defaults.editorFontSize))
    ),
    sidebarWidth: asNumber(raw.sidebarWidth, defaults.sidebarWidth),
    showLuckyVortex: asBoolean(raw.showLuckyVortex, true),
    markdownImageOpenLinks: asBoolean(raw.markdownImageOpenLinks, true),
    defaultChatPanel: normalizeDefaultChatPanel(raw.defaultChatPanel),
    requireAgentReview: asBoolean(raw.requireAgentReview, false),
    agentKeepEdits: asBoolean(raw.agentKeepEdits, DEFAULT_AGENT_KEEP_EDITS),
    agentSkillsEnabled: asBoolean(raw.agentSkillsEnabled, DEFAULT_AGENT_SKILLS_ENABLED),
    creatorNotesRemoteWarning: asBoolean(
      raw.creatorNotesRemoteWarning,
      DEFAULT_CREATOR_NOTES_REMOTE_WARNING,
    ),
    exportChecklist: asBoolean(raw.exportChecklist, DEFAULT_EXPORT_CHECKLIST),
    roleplayHighlight: normalizeRoleplayHighlight(
      isRecord(raw.roleplayHighlight) ? raw.roleplayHighlight : undefined,
    ),
    macroHighlight: normalizeMacroHighlight(
      isRecord(raw.macroHighlight) ? raw.macroHighlight : undefined,
    ),
    macroAutoConvert: asBoolean(raw.macroAutoConvert, DEFAULT_MACRO_AUTO_CONVERT),
    spellcheck: {
      enabled: asBoolean(spellRaw.enabled, DEFAULT_SPELLCHECK_SETTINGS.enabled),
      language: asString(spellRaw.language, DEFAULT_SPELLCHECK_SETTINGS.language) || 'en',
      ignoredWords: asWordList(spellRaw.ignoredWords, 'ignoredWords'),
      customWords: asWordList(spellRaw.customWords, 'customWords'),
    },
  };
}

export function normalizeBackupData(value: unknown): SettingsBackupData {
  const raw = isRecord(value) ? value : {};
  const toolbar = normalizeToolbarConfig(raw.toolbar);
  const agentSkills = normalizeAgentSkills(raw.agentSkills);
  const hadInitialDefaults = Array.isArray(raw.agentSkills) && raw.agentSkills.length === INITIAL_DEFAULT_AGENT_SKILLS.length
    && agentSkills?.length === INITIAL_DEFAULT_AGENT_SKILLS.length
    && INITIAL_DEFAULT_AGENT_SKILLS.every((skill, index) => {
      const candidate = agentSkills[index];
      return candidate.id === skill.id && candidate.name === skill.name && candidate.description === skill.description
        && candidate.content === skill.content && candidate.enabled !== false;
    });
  const agentSkillsImplicit = typeof raw.agentSkillsImplicit === 'boolean' ? raw.agentSkillsImplicit
    : hadInitialDefaults ? true : undefined;
  return {
    ai: normalizeBackupAI(raw.ai),
    sampler: normalizeBackupSampler(raw.sampler),
    prompts: normalizeBackupPrompts(raw.prompts),
    promptModels: prunePromptModelsForToolbar(
      normalizePromptModelMap(
        isRecord(raw.promptModels) ? (raw.promptModels as PromptModelMap) : undefined,
      ),
      toolbar,
    ),
    agentModel: normalizeModelBinding(
      isRecord(raw.agentModel) ? (raw.agentModel as unknown as PromptModelBinding) : undefined
    ) ?? null,
    toolbar,
    studio: normalizeStudioSettings(isRecord(raw.studio) ? raw.studio : undefined),
    studioFavorites: normalizeFavoriteRefs(raw.studioFavorites),
    ui: normalizeBackupUi(raw.ui),
    sectionOrder: normalizeSectionOrder(raw.sectionOrder),
    hiddenSections: normalizeSectionList(raw.hiddenSections),
    contextSectionIds: normalizeSectionList(raw.contextSectionIds),
    agentSkills,
    ...(agentSkillsImplicit !== undefined && { agentSkillsImplicit }),
  };
}

export function buildSettingsBackup(
  saved: CharacterVaultSettings,
  includeKeys: boolean,
  favorites: readonly StudioFavoriteRef[] = []
): SettingsBackupFile {
  const ai = persistableAIConfig(saved.ai ?? DEFAULT_SETTINGS.ai);
  ai.endpointModesByBaseUrl ??= {};
  const data = normalizeBackupData({
    ai: includeKeys
      ? ai
      : { ...ai, apiKey: '', apiKeysByBaseUrl: {} },
    sampler: saved.sampler,
    prompts: saved.prompts,
    promptModels: saved.promptModels,
    agentModel: saved.agentModel,
    toolbar: saved.toolbar,
    studio: saved.studio,
    studioFavorites: [...favorites],
    ui: {
      ...saved.ui,
      language: normalizeUILanguage(saved.ui.language),
      spellcheck: {
        ...saved.ui.spellcheck,
        ignoredWords: saved.ui.spellcheck?.ignoredWords ?? [],
        customWords: saved.ui.spellcheck?.customWords ?? [],
      },
    },
    sectionOrder: saved.sectionOrder,
    hiddenSections: saved.hiddenSections,
    contextSectionIds: saved.contextSectionIds,
    agentSkills: resolveAgentSkills(saved.agentSkills),
    agentSkillsImplicit: saved.agentSkills === undefined,
  });
  data.ai.availableModels = [];
  const clearedRouting = ROUTING_FIELDS.filter(field => {
    if (field === 'selectedProvider') return data.ai.selectedProvider === undefined;
    const key = field === 'openRouter.sort' ? 'sort' : 'minQuantization';
    return data.ai.openRouter?.[key] === undefined;
  });
  return {
    kind: SETTINGS_BACKUP_KIND,
    version: SETTINGS_BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    includeKeys,
    ...(clearedRouting.length && { clearedRouting }),
    settings: data,
  };
}

export function parseSettingsBackup(input: unknown): SettingsBackupFile {
  if (!isRecord(input)) throw new Error('That file is not a CharacterVault settings backup.');
  if (input.kind !== SETTINGS_BACKUP_KIND) {
    throw new Error('That file is not a CharacterVault settings backup.');
  }
  if (input.version !== SETTINGS_BACKUP_VERSION) {
    throw new Error(`Unsupported backup version (${String(input.version)}). Expected version 1.`);
  }
  if (!isRecord(input.settings)) throw new Error('Backup is missing its settings payload.');
  const clears = Array.isArray(input.clearedRouting) ? input.clearedRouting : [];
  const clearedRouting = ROUTING_FIELDS.filter(field => clears.includes(field));
  const supplied = supplyRoutingClears(input.settings, clearedRouting);
  const backup: SettingsBackupFile = {
    kind: SETTINGS_BACKUP_KIND,
    version: SETTINGS_BACKUP_VERSION,
    exportedAt: asString(input.exportedAt, new Date().toISOString()),
    includeKeys: asBoolean(input.includeKeys, false),
    ...(clearedRouting.length && { clearedRouting }),
    settings: normalizeBackupData(supplied),
  };
  suppliedSettings.set(backup, supplied);
  return backup;
}

export function buildBackupFilename(now: Date = new Date()): string {
  const stamp = now.toISOString().slice(0, 10);
  return `charactervault-settings-${stamp}.json`;
}

export function downloadSettingsBackup(file: SettingsBackupFile, filename: string): void {
  const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
  downloadBlob(blob, filename);
}

export interface BackupDraftTarget {
  ai: AIConfig;
  sampler: SamplerSettings;
  prompts: PromptSettings;
  promptModels: PromptModelMap;
  toolbar: ToolbarConfig;
  agentModel: PromptModelBinding | undefined;
  showLuckyVortex: boolean;
  uiLanguage: UILanguage;
  editorFontSize: number;
  markdownImageOpenLinks: boolean;
  defaultChatPanel: DefaultChatPanel;
  requireAgentReview: boolean;
  agentKeepEdits: boolean;
  agentSkillsEnabled: boolean;
  agentSkills: AgentSkill[];
  agentSkillsExplicit: boolean;
  creatorNotesRemoteWarning: boolean;
  exportChecklist: boolean;
  roleplayHighlight: RoleplayHighlightSettings;
  macroHighlight: MacroHighlightSettings;
  macroAutoConvert: boolean;
  spellcheckEnabled: boolean;
  spellcheckLanguage: string;
  spellcheckIgnoredWords: string[];
  spellcheckCustomWords: string[];
  sectionOrder: CharacterSection[];
  hiddenSections: CharacterSection[];
  contextSectionIds: CharacterSection[];
  studioFavorites: StudioFavoriteRef[];
  studio: StudioSettings;
}

export function applyBackupToDraft<T extends BackupDraftTarget>(
  prev: T,
  backup: SettingsBackupFile
): T {
  const { settings, includeKeys } = backup;
  const spellcheck = settings.ui.spellcheck;
  const sameBaseUrl = normalizeBaseUrl(prev.ai.baseUrl) === normalizeBaseUrl(settings.ai.baseUrl);
  const ai: AIConfig = {
    ...settings.ai,
    openCodeGoProxyUrl: prev.ai.openCodeGoProxyUrl,
    openCodeGoProxyToken: prev.ai.openCodeGoProxyToken,
    zaiCodingPlanProxyUrl: prev.ai.zaiCodingPlanProxyUrl,
    zaiCodingPlanProxyToken: prev.ai.zaiCodingPlanProxyToken,
    ...(!includeKeys
      ? {
          apiKey: getStoredApiKey(prev.ai.apiKeysByBaseUrl, settings.ai.baseUrl),
          apiKeysByBaseUrl: prev.ai.apiKeysByBaseUrl,
        }
      : {}),
  };
  ai.availableModels = sameBaseUrl && getProxyProviderScope(ai) === getProxyProviderScope(prev.ai)
    ? prev.ai.availableModels : [];
  return {
    ...prev,
    ai,
    sampler: { ...settings.sampler },
    prompts: { ...settings.prompts },
    promptModels: { ...settings.promptModels },
    toolbar: normalizeToolbarConfig(settings.toolbar),
    agentModel: settings.agentModel ?? undefined,
    showLuckyVortex: settings.ui.showLuckyVortex ?? true,
    uiLanguage: settings.ui.language ?? prev.uiLanguage,
    editorFontSize: settings.ui.editorFontSize,
    markdownImageOpenLinks: settings.ui.markdownImageOpenLinks ?? true,
    defaultChatPanel: normalizeDefaultChatPanel(settings.ui.defaultChatPanel),
    requireAgentReview: settings.ui.requireAgentReview ?? false,
    agentKeepEdits: settings.ui.agentKeepEdits ?? DEFAULT_AGENT_KEEP_EDITS,
    agentSkillsEnabled: settings.ui.agentSkillsEnabled ?? DEFAULT_AGENT_SKILLS_ENABLED,
    agentSkills: settings.agentSkillsImplicit
      ? resolveAgentSkills(undefined)
      : settings.agentSkills ? resolveAgentSkills(settings.agentSkills) : prev.agentSkills,
    agentSkillsExplicit: !settings.agentSkillsImplicit && (settings.agentSkills !== undefined || prev.agentSkillsExplicit),
    creatorNotesRemoteWarning:
      settings.ui.creatorNotesRemoteWarning ?? DEFAULT_CREATOR_NOTES_REMOTE_WARNING,
    exportChecklist: settings.ui.exportChecklist ?? DEFAULT_EXPORT_CHECKLIST,
    roleplayHighlight: normalizeRoleplayHighlight(settings.ui.roleplayHighlight),
    macroHighlight: normalizeMacroHighlight(settings.ui.macroHighlight),
    macroAutoConvert: settings.ui.macroAutoConvert ?? DEFAULT_MACRO_AUTO_CONVERT,
    spellcheckEnabled: spellcheck.enabled,
    spellcheckLanguage: spellcheck.language,
    spellcheckIgnoredWords: [...(spellcheck.ignoredWords ?? prev.spellcheckIgnoredWords)],
    spellcheckCustomWords: [...(spellcheck.customWords ?? prev.spellcheckCustomWords)],
    sectionOrder: [...settings.sectionOrder],
    hiddenSections: [...settings.hiddenSections],
    contextSectionIds: [...settings.contextSectionIds],
    studioFavorites: settings.studioFavorites.map((f) => ({ ...f })),
    studio: {
      enabledFields: { ...settings.studio.enabledFields },
      prompts: { ...settings.studio.prompts },
      tags: {
        hideNsfw: settings.studio.tags.hideNsfw,
        hiddenCategories: [...settings.studio.tags.hiddenCategories],
        customTags: { ...settings.studio.tags.customTags },
      },
    },
  };
}
