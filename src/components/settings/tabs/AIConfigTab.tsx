/**
 * @fileoverview AI configuration tab (endpoint, key, model, NanoGPT options).
 * @module components/settings/tabs/AIConfigTab
 */

import React from 'react';
import {
  AlertCircle,
  Brain,
  Cpu,
  CreditCard,
  Gauge,
  Bookmark,
  Key,
  Loader2,
  LogIn,
  Route,
  Server,
  Shield,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  AI_BASE_URL_PRESETS,
  SAVED_PRESET_PREFIX,
  builtinPresetForUrl,
  getStoredApiKey,
  getStoredModelId,
  isPresetUrl,
  normalizeBaseUrl,
  suggestPresetLabel,
} from '../config/aiBaseUrlPresets';
import { ModelSelect } from '../components/ModelSelect';
import { NanoGPTAccountOverview } from '../components/NanoGPTAccountOverview';
import { OpenRouterAccountOverview } from '../components/OpenRouterAccountOverview';
import { SyntheticAccountOverview } from '../components/SyntheticAccountOverview';
import { ProviderSelect } from '../components/ProviderSelect';
import { SettingsCard } from '../components/SettingsCard';
import { PASSWORD_MANAGER_IGNORE_PROPS, SecretInput } from '../components/SecretInput';
import { SettingsToggle } from '../components/SettingsToggle';
import {
  OPENROUTER_QUANT_FLOORS,
  OPENROUTER_SORTS,
  type OpenRouterQuantFloor,
  type ReasoningEffort,
} from '../../../db/characterTypes';
import {
  getKnownZaiModels,
  getOpenRouterPinnedHost,
  isOpenRouterBaseUrl,
  meetsOpenRouterQuantFilter,
} from '../../../services/providers';
import { getAIEndpointMode, setAIEndpointMode } from '../../../utils/aiBaseUrl';
import { getHiddenChainOfThoughtNote } from '../../../services/reasoning/hiddenChainOfThought';
import { usesOpenCodeGoMessages } from '../../../services/providers/OpenCodeGoProvider';
import { getAnthropicThinkingMode } from '../../../services/providers/anthropicThinking';
import type { SettingsTabProps } from '../types';
import { useLocale } from '../../../i18n';

const QUANT_FLOOR_LABELS: Record<OpenRouterQuantFloor, { bits: string; quants: string }> = {
  fp4: { bits: '4-bit', quants: 'fp4, int4, nvfp4, mxfp4' },
  fp6: { bits: '6-bit', quants: 'fp6' },
  fp8: { bits: '8-bit', quants: 'fp8, int8, mxfp8' },
  fp16: { bits: '16-bit', quants: 'bf16, fp16' },
  fp32: { bits: '32-bit', quants: 'fp32' },
};

const smallButtonClass =
  'inline-flex items-center gap-1 px-2 py-1 text-xs font-medium rounded-md transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-accent/50';

export const AIConfigTab: React.FC<SettingsTabProps> = ({ draft, setDraft, helpers }) => {
  const { t } = useLocale();
  const [naming, setNaming] = React.useState<{ key: string; label: string } | null>(null);
  const [removingKey, setRemovingKey] = React.useState<string | null>(null);

  if (!helpers) return null;

  const {
    selectedBaseUrlPreset,
    isFetchingModels,
    isFetchingModelsForCurrentUrl,
    modelFetchErrorForCurrentUrl,
    modelProviders,
    isFetchingProviders,
    supportsProviderSelection,
    isSigningIn,
    showClearConfirm,
    setShowClearConfirm,
    isClearing,
    fetchModels,
    filterModelsForUrl,
    handleCustomUrlChange,
    handleApiKeyChange,
    handleModelChange,
    handleProviderChange,
    selectBuiltinPreset,
    selectSavedPreset,
    saveCustomPreset,
    removeCustomPreset,
    handleClearAISettings,
    startSignIn,
  } = helpers;

  const localAIConfig = draft.ai;
  const hiddenCotNote = getHiddenChainOfThoughtNote(localAIConfig.modelId);
  const isOpenRouter = isOpenRouterBaseUrl(localAIConfig.baseUrl);
  const openRouterPin = isOpenRouter ? getOpenRouterPinnedHost(localAIConfig) : undefined;
  const quantOptions = isOpenRouter ? localAIConfig.openRouter : undefined;
  const quantFloor = quantOptions?.minQuantization;
  const hostOptions = modelProviders.map((host) =>
    meetsOpenRouterQuantFilter(host.quantization, quantOptions)
      ? host
      : {
          ...host,
          available: false,
          unavailableReason:
            quantFloor && host.quantization
              ? `Below ${QUANT_FLOOR_LABELS[quantFloor].bits}`
              : 'Unknown quant',
        }
  );
  const savedPresets = localAIConfig.customBaseUrlPresets ?? [];
  const currentUrl = normalizeBaseUrl(localAIConfig.baseUrl);
  const currentModel = localAIConfig.modelId;
  const builtinPreset = builtinPresetForUrl(currentUrl);
  const builtinId = builtinPreset?.id;
  const proxyField = builtinId === 'zai-coding' ? 'zaiCodingPlanProxyUrl'
    : builtinId === 'opencode-go' ? 'openCodeGoProxyUrl' : undefined;
  const proxyTokenField = builtinId === 'zai-coding' ? 'zaiCodingPlanProxyToken' : 'openCodeGoProxyToken';
  const knownZaiModels = getKnownZaiModels(localAIConfig);
  const goMessages = usesOpenCodeGoMessages(localAIConfig);
  const thinkingMode = goMessages ? getAnthropicThinkingMode(currentModel) : undefined;
  const providerControlsThinking = (!!knownZaiModels || goMessages) && !thinkingMode;
  const alwaysThinks = thinkingMode?.type === 'adaptive' && !thinkingMode.off;
  const savedPreset = selectedBaseUrlPreset.startsWith(SAVED_PRESET_PREFIX)
    ? savedPresets[Number(selectedBaseUrlPreset.slice(SAVED_PRESET_PREFIX.length))]
    : undefined;
  const currentKey = `${currentUrl}
${currentModel}`;
  const savedPresetKey = savedPreset ? `${savedPreset.baseUrl}
${savedPreset.modelId ?? ''}` : '';
  const isAlreadySaved = savedPresets.some(
    (preset) =>
      normalizeBaseUrl(preset.baseUrl) === currentUrl && (preset.modelId ?? '') === currentModel
  );
  const canSavePreset = !!currentUrl && !isAlreadySaved && (!builtinPreset || !!currentModel);
  const isNaming = canSavePreset && naming?.key === currentKey;
  const isConfirmingRemove = !!savedPreset && removingKey === savedPresetKey;

  const commitPresetName = () => {
    if (!naming) return;
    saveCustomPreset(naming.label);
    setNaming(null);
  };

  return (
    <div className="space-y-5">
      <div className="bg-warning-soft rounded-xl p-4 border border-warning/30">
        <div className="flex items-start gap-3">
          <div className="p-1.5 rounded-md bg-warning-soft text-warning shrink-0">
            <Shield className="w-4 h-4" />
          </div>
          <div className="flex-1 min-w-0">
            <h4 className="text-sm font-semibold text-warning-soft-fg mb-1">
              {t('Security Notice')}
            </h4>
            <p className="text-xs text-warning-soft-fg leading-relaxed">
              {t('Your API key is stored locally in your browser\'s storage. This is convenient but means the key could be accessed by malicious browser extensions or if someone gains physical access to your unlocked computer.')}
            </p>
            <div className="mt-3 flex items-center gap-2">
              <button
                onClick={() => setShowClearConfirm(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-warning-soft-fg bg-warning-soft hover:opacity-90 rounded-lg transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-amber-500/50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {t('Clear AI Settings')}
              </button>
              <span className="text-xs text-warning">
                {t('(Your characters will not be affected)')}
              </span>
            </div>
          </div>
        </div>
      </div>

      {showClearConfirm && (
        <div className="bg-danger-soft rounded-xl p-4 border border-danger/30">
          <div className="flex items-start gap-3">
            <div className="p-1.5 rounded-md bg-danger-soft text-danger shrink-0">
              <AlertCircle className="w-4 h-4" />
            </div>
            <div className="flex-1 min-w-0">
              <h4 className="text-sm font-semibold text-danger-soft-fg mb-1">
                {t('Clear AI Settings?')}
              </h4>
              <p className="text-xs text-danger mb-3">
                {t('This will remove your API key, base URL, and model selection. Saved presets stay, without their keys. Your characters and other data will remain untouched.')}
              </p>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void handleClearAISettings()}
                  disabled={isClearing}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-danger hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed rounded-lg transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-red-500/50"
                >
                  {isClearing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                  {isClearing ? t('Clearing...') : t('Yes, Clear Settings')}
                </button>
                <button
                  onClick={() => setShowClearConfirm(false)}
                  disabled={isClearing}
                  className="inline-flex items-center px-3 py-1.5 text-xs font-medium text-danger-soft-fg hover:bg-danger-soft rounded-lg transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-red-500/50"
                >
                  {t('Cancel')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <SettingsCard>
        <div className="space-y-4">
          <div>
            <label className="flex items-center gap-2 text-sm font-semibold text-fg mb-2">
              <span className="p-1.5 rounded-md bg-muted text-fg-muted">
                <Server className="w-4 h-4" />
              </span>
              {t('API Base URL')}
            </label>
            <div className="space-y-3">
              <select
                value={selectedBaseUrlPreset}
                onChange={(e) => {
                  const selectedPreset = AI_BASE_URL_PRESETS.find(
                    (preset) => preset.id === e.target.value
                  );
                  if (selectedPreset) {
                    selectBuiltinPreset(selectedPreset.id);
                  } else if (e.target.value.startsWith(SAVED_PRESET_PREFIX)) {
                    const preset =
                      savedPresets[Number(e.target.value.slice(SAVED_PRESET_PREFIX.length))];
                    if (preset) selectSavedPreset(preset);
                  } else if (e.target.value === 'custom') {
                    setDraft((prev) => {
                      const lastCustom = prev.ai.lastCustomBaseUrl ?? '';
                      const customUrl = isPresetUrl(lastCustom, prev.ai.customBaseUrlPresets)
                        ? ''
                        : lastCustom;
                      return {
                        ...prev,
                        ai: {
                          ...prev.ai,
                          baseUrl: customUrl,
                          modelId: customUrl
                            ? getStoredModelId(prev.ai.modelIdsByBaseUrl, customUrl)
                            : prev.ai.modelId,
                          apiKey: customUrl
                            ? getStoredApiKey(prev.ai.apiKeysByBaseUrl, customUrl)
                            : prev.ai.apiKey,
                          availableModels: [],
                        },
                      };
                    });
                  }
                }}
                className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm font-medium focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
              >
                {AI_BASE_URL_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
                {savedPresets.length > 0 && (
                  <optgroup label={t('Saved')}>
                    {savedPresets.map((preset, index) => (
                      <option
                        key={`${preset.baseUrl}
${preset.modelId ?? ''}`}
                        value={`${SAVED_PRESET_PREFIX}${index}`}
                      >
                        {preset.label}
                      </option>
                    ))}
                  </optgroup>
                )}
                <option value="custom">{t('Custom URL')}</option>
              </select>
              <input
                type="text"
                value={localAIConfig.baseUrl}
                onChange={(e) => handleCustomUrlChange(e.target.value)}
                {...PASSWORD_MANAGER_IGNORE_PROPS}
                className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
                placeholder="https://nano-gpt.com/api/v1"
              />
              <p className="text-xs text-fg-muted">
                {selectedBaseUrlPreset === 'custom'
                  ? t('Pick a preset above or enter a custom OpenAI-compatible endpoint.')
                  : savedPreset
                    ? savedPreset.modelId
                      ? t('Saved preset: {modelId} on {value2}.', { modelId: savedPreset.modelId, value2: builtinPreset?.label ?? currentUrl })
                      : t('Saved endpoint.')
                    : builtinPreset && t(builtinPreset.helper)}
              </p>
              {savedPreset && (builtinId === 'zai-coding' || builtinId === 'opencode-go') && (
                <p className="text-xs text-fg-muted">{builtinPreset && t(builtinPreset.helper)}</p>
              )}
              {isNaming && naming ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    autoFocus
                    value={naming.label}
                    onChange={(e) => setNaming({ key: currentKey, label: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitPresetName();
                      } else if (e.key === 'Escape') {
                        e.stopPropagation();
                        setNaming(null);
                      }
                    }}
                    {...PASSWORD_MANAGER_IGNORE_PROPS}
                    aria-label={t('Preset name')}
                    placeholder={t('Preset name')}
                    className="flex-1 min-w-40 px-3 py-1.5 border border-border-strong rounded-lg bg-surface text-fg text-sm focus:outline-none focus:ring-2 focus:ring-accent/50"
                  />
                  <button
                    type="button"
                    onClick={commitPresetName}
                    className={`${smallButtonClass} bg-accent text-accent-fg hover:opacity-90`}
                  >
                    {t('Save preset')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setNaming(null)}
                    className={`${smallButtonClass} text-fg-muted hover:text-fg hover:bg-muted`}
                  >
                    {t('Cancel')}
                  </button>
                </div>
              ) : canSavePreset ? (
                <button
                  type="button"
                  onClick={() =>
                    setNaming({
                      key: currentKey,
                      label: suggestPresetLabel(currentUrl, currentModel),
                    })
                  }
                  className={`${smallButtonClass} text-accent hover:bg-accent-soft`}
                >
                  <Bookmark className="w-3.5 h-3.5" />
                  {t('Save as preset')}
                </button>
              ) : null}
              {savedPreset &&
                (isConfirmingRemove ? (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
                    <span className="basis-full">
                      {t('Remove “{name}” from saved presets? Your URL, key and model stay as they are.', { name: savedPreset.label })}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        removeCustomPreset(savedPreset);
                        setRemovingKey(null);
                      }}
                      className={`${smallButtonClass} text-white bg-danger hover:opacity-90`}
                    >
                      {t('Remove')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setRemovingKey(null)}
                      className={`${smallButtonClass} text-fg-muted hover:text-fg hover:bg-muted`}
                    >
                      {t('Cancel')}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setRemovingKey(savedPresetKey)}
                    className={`${smallButtonClass} text-fg-muted hover:text-danger hover:bg-danger-soft`}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    {t('Remove preset')}
                  </button>
                ))}
            </div>
          </div>

          {builtinId === 'zai-coding' && (
            <label className="block space-y-2 text-sm font-semibold text-fg">
              <span>{t('Protocol')}</span>
              <select
                value={knownZaiModels ? 'anthropic' : 'openai-compatible'}
                onChange={(e) => {
                  const mode = e.target.value === 'anthropic' ? 'anthropic' : undefined;
                  setDraft((prev) => ({ ...prev, ai: setAIEndpointMode(prev.ai, mode) }));
                }}
                className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm font-medium focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
              >
                <option value="openai-compatible">{t('OpenAI-compatible (default)')}</option>
                <option value="anthropic">Anthropic</option>
              </select>
            </label>
          )}

          {builtinId === 'opencode-go' && (
            <label className="block space-y-2 text-sm font-semibold text-fg">
              <span>{t('Endpoint routing')}</span>
              <select
                value={getAIEndpointMode(localAIConfig) ?? 'openai-compatible'}
                onChange={(event) => {
                  const mode = event.target.value === 'per-model' ? 'per-model' : undefined;
                  setDraft((prev) => ({ ...prev, ai: setAIEndpointMode(prev.ai, mode) }));
                }}
                className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm focus:outline-none focus:ring-2 focus:ring-accent/50"
              >
                <option value="openai-compatible">{t('OpenAI-compatible (default)')}</option>
                <option value="per-model">{t('Per-model (auto)')}</option>
              </select>
            </label>
          )}

          {proxyField && (
            <>
              <label className="block space-y-2 text-sm font-semibold text-fg">
                <span>{t(builtinId === 'zai-coding' ? 'Trusted Z.ai Coding Plan proxy URL' : 'Trusted Go proxy URL')}</span>
                <input
                  type="url"
                  value={localAIConfig[proxyField] ?? ''}
                  onChange={(event) => {
                    const proxyUrl = event.target.value;
                    setDraft((prev) => ({ ...prev, ai: { ...prev.ai, [proxyField]: proxyUrl } }));
                  }}
                  aria-describedby="provider-proxy-help"
                  {...PASSWORD_MANAGER_IGNORE_PROPS}
                  className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm focus:outline-none focus:ring-2 focus:ring-accent/50"
                  placeholder="https://proxy.example/v1"
                />
                <span id="provider-proxy-help" className="block text-xs font-normal text-fg-muted">
                  {t(builtinId === 'zai-coding'
                    ? 'This proxy receives your Z.ai API key and request content.'
                    : 'This proxy receives your Go API key and request content.')}
                </span>
              </label>
              <label className="block space-y-2 text-sm font-semibold text-fg">
                <span>{t('Trusted proxy token')}</span>
                <SecretInput
                  value={localAIConfig[proxyTokenField] ?? ''}
                  disabled={!localAIConfig[proxyField]?.trim()}
                  maxLength={256}
                  onChange={(event) => {
                    const token = event.target.value;
                    setDraft((prev) => ({ ...prev, ai: { ...prev.ai, [proxyTokenField]: token } }));
                  }}
                  className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm focus:outline-none focus:ring-2 focus:ring-accent/50"
                />
              </label>
            </>
          )}

          <div>
            <label className="flex items-center gap-2 text-sm font-semibold text-fg mb-2">
              <span className="p-1.5 rounded-md bg-muted text-fg-muted">
                <Key className="w-4 h-4" />
              </span>
              {t('API Key')}
              {builtinId === 'lmstudio' && (
                <span className="text-xs font-normal text-fg-muted">{t('(optional for local)')}</span>
              )}
              {(() => {
                const preset = builtinPreset;
                return (
                  <>
                    {preset?.keyUrl && (
                      <a
                        href={preset.keyUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs font-normal text-info hover:text-blue-400 hover:underline ml-1"
                      >
                        {t('Get your key ↗')}
                      </a>
                    )}
                    {preset?.referralUrl && (
                      <a
                        href={preset.referralUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        title={`${t('Referral link: signing up through it supports CharacterVault.')} ${preset.referralPerk ? t(preset.referralPerk) : ''}`.trim()}
                        className="text-xs font-normal text-fg-muted hover:text-info hover:underline"
                      >
                        {t('New? Sign up (referral) ↗')}
                      </a>
                    )}
                  </>
                );
              })()}
            </label>
            <SecretInput
              value={localAIConfig.apiKey}
              onChange={(e) => handleApiKeyChange(e.target.value)}
              className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
              placeholder={
                builtinId === 'lmstudio'
                  ? t('Optional for local endpoints')
                  : t('Enter your API key')
              }
            />
            {builtinId === 'nano-gpt' && (
              <>
                <div className="flex items-center gap-3 my-1">
                  <div className="h-px flex-1 bg-hover" />
                  <span className="text-xs text-fg-subtle">{t('or')}</span>
                  <div className="h-px flex-1 bg-hover" />
                </div>
                <button
                  type="button"
                  onClick={() => startSignIn()}
                  disabled={isSigningIn}
                  className="w-full flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium bg-accent text-accent-fg hover:opacity-90 active:scale-[0.99] transition-all duration-200 disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {isSigningIn ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <LogIn className="w-4 h-4" />
                  )}
                  {isSigningIn ? t('Signing in…') : t('Sign in with NanoGPT')}
                </button>
                <p className="text-xs text-fg-muted mt-1.5">
                  {t('Opens NanoGPT in a new window to approve access. The app can spend from your NanoGPT balance until you revoke or limit the key.')}
                </p>
              </>
            )}
          </div>

          <ModelSelect
            models={filterModelsForUrl(localAIConfig.baseUrl, localAIConfig.availableModels || [])}
            selectedModelId={localAIConfig.modelId}
            onSelect={handleModelChange}
            onFetch={knownZaiModels ? undefined : () => void fetchModels()}
            isFetching={!knownZaiModels && (isFetchingModels || isFetchingModelsForCurrentUrl)}
            disabled={false}
          />
          {knownZaiModels && (
            <label className="block space-y-2 text-sm font-semibold text-fg">
              <span>{t('Manual model ID')}</span>
              <input
                type="text"
                value={localAIConfig.modelId}
                onChange={(e) => handleModelChange(e.target.value.trim())}
                placeholder="glm-5.4"
                spellCheck={false}
                className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
              />
              <span className="block text-xs font-normal text-fg-muted">
                {t('Choose a known GLM model or enter the model ID from your Coding Plan.')}
              </span>
            </label>
          )}
          {!knownZaiModels && modelFetchErrorForCurrentUrl && !isFetchingModels && !isFetchingModelsForCurrentUrl && (
            <p role="alert" className="text-xs text-danger">
              {t('Couldn\'t load models:')}{' '}{modelFetchErrorForCurrentUrl}
            </p>
          )}

          {hiddenCotNote && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-lg border border-warning/30 bg-warning-soft px-3 py-2.5"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
              <p className="text-xs leading-relaxed text-warning-soft-fg">
                {hiddenCotNote}
              </p>
            </div>
          )}

          {localAIConfig.modelId && supportsProviderSelection && (
            <div className="relative">
              <ProviderSelect
                providers={hostOptions}
                selectedProvider={
                  isOpenRouter ? (openRouterPin ?? '') : (localAIConfig.selectedProvider ?? '')
                }
                onSelect={handleProviderChange}
                isLoading={isFetchingProviders}
                platformName={isOpenRouter ? 'OpenRouter' : 'NanoGPT'}
              />
              {isOpenRouter && (
                <p className="mt-1.5 text-xs text-fg-muted">
                  {t('Lists every host, including ones your OpenRouter account, key, or privacy options block. A blocked host is skipped, and a reply\'s info shows which host answered.')}
                </p>
              )}
            </div>
          )}

          {isOpenRouter && (
            <div>
              <label
                htmlFor="openrouter-min-quant"
                className="flex items-center gap-2 text-sm font-semibold text-fg mb-2"
              >
                <span className="p-1.5 rounded-md bg-muted text-fg-muted">
                  <Cpu className="w-4 h-4" />
                </span>
                {t('Minimum quantization')}
              </label>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <select
                  id="openrouter-min-quant"
                  value={localAIConfig.openRouter?.minQuantization ?? ''}
                  onChange={(e) => {
                    const minQuantization = OPENROUTER_QUANT_FLOORS.find(
                      (value) => value === e.target.value
                    );
                    setDraft((prev) => ({
                      ...prev,
                      ai: { ...prev.ai, openRouter: { ...prev.ai.openRouter, minQuantization } },
                    }));
                  }}
                  className="w-full min-w-0 sm:flex-1 px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm font-medium focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
                >
                  <option value="">{t('Any (default)')}</option>
                  {OPENROUTER_QUANT_FLOORS.map((floor) => (
                    <option key={floor} value={floor}>
                      {QUANT_FLOOR_LABELS[floor].bits}{' '}{t('or higher (')}{QUANT_FLOOR_LABELS[floor].quants})
                    </option>
                  ))}
                </select>
                <div className="shrink-0">
                  <SettingsToggle
                    checked={localAIConfig.openRouter?.hideUnknownQuant ?? false}
                    onChange={(checked) =>
                      setDraft((prev) => ({
                        ...prev,
                        ai: {
                          ...prev.ai,
                          openRouter: { ...prev.ai.openRouter, hideUnknownQuant: checked },
                        },
                      }))
                    }
                    label={t('Hide unknown')}
                  />
                </div>
              </div>
              <p className="mt-1.5 text-xs text-fg-muted">
                {t('Skips hosts below this precision. Hide unknown also skips hosts that don\'t list theirs.')}
              </p>
            </div>
          )}

          {openRouterPin && (
            <SettingsToggle
              stacked
              checked={localAIConfig.openRouter?.pinnedHostOnly ?? false}
              onChange={(checked) =>
                setDraft((prev) => ({
                  ...prev,
                  ai: {
                    ...prev.ai,
                    openRouter: { ...prev.ai.openRouter, pinnedHostOnly: checked },
                  },
                }))
              }
              label={t('Only use this host')}
              description={
                <>
                  {t('Fail the request instead of falling back to another host when this one is down or busy.')}
                </>
              }
            />
          )}
        </div>
      </SettingsCard>

      {builtinId === 'nano-gpt' && (
        <NanoGPTAccountOverview
          baseUrl={localAIConfig.baseUrl}
          apiKey={localAIConfig.apiKey}
          enabled
        />
      )}

      {builtinId === 'synthetic' && (
        <SyntheticAccountOverview
          baseUrl={localAIConfig.baseUrl}
          apiKey={localAIConfig.apiKey}
          enabled
        />
      )}

      {builtinId === 'openrouter' && (
        <OpenRouterAccountOverview
          baseUrl={localAIConfig.baseUrl}
          apiKey={localAIConfig.apiKey}
          enabled
        />
      )}

      {isOpenRouter && (
        <SettingsCard
          title={t('OpenRouter Options')}
          icon={<Route className="w-4 h-4 text-fg-muted" />}
        >
          <div className="space-y-4">
            <div>
              <label
                htmlFor="openrouter-host-priority"
                className="flex items-center gap-2 text-sm font-medium text-fg-muted mb-2"
              >
                <span className="p-1.5 rounded-md bg-muted text-fg-muted">
                  <Gauge className="w-4 h-4" />
                </span>
                {t('Host priority')}
              </label>
              <select
                id="openrouter-host-priority"
                value={localAIConfig.openRouter?.sort ?? ''}
                onChange={(e) => {
                  const sort = OPENROUTER_SORTS.find((value) => value === e.target.value);
                  setDraft((prev) => ({
                    ...prev,
                    ai: { ...prev.ai, openRouter: { ...prev.ai.openRouter, sort } },
                  }));
                }}
                className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm font-medium focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
              >
                <option value="">{t('Balanced: spread by price and uptime (default)')}</option>
                <option value="price">{t('Cheapest: lowest price first')}</option>
                <option value="throughput">{t('Fastest: most tokens per second')}</option>
                <option value="latency">{t('Quickest start: lowest time to first token')}</option>
              </select>
              <p className="mt-2 text-xs text-fg-muted">
                {t('Which hosts OpenRouter tries first. A model with a pinned host uses the pin instead. Any choice but Balanced also turns off Auto Exacto for Agent tool calls.')}
              </p>
            </div>
            <SettingsToggle
              stacked
              checked={localAIConfig.openRouter?.exactoForAgent ?? false}
              onChange={(checked) =>
                setDraft((prev) => ({
                  ...prev,
                  ai: {
                    ...prev.ai,
                    openRouter: { ...prev.ai.openRouter, exactoForAgent: checked },
                  },
                }))
              }
              label={t('Always use Exacto for the Agent')}
              description={
                <>
                  {t('OpenRouter\'s Auto Exacto already sends Agent tool calls to the hosts with the most reliable tool calls, unless a host priority is set. Turn this on to keep Exacto for the Agent anyway. A pinned host still comes first.')}
                  <span className="mt-1.5 block">
                    {t('Cache trade-off: Exacto can switch hosts partway through a run, which loses prompt-cache hits. If cache hits matter more, leave this off and set Host priority to Cheapest, or pin a host, so the Agent stays on one host.')}
                  </span>
                </>
              }
            />
            <SettingsToggle
              stacked
              checked={localAIConfig.openRouter?.denyDataCollection ?? false}
              onChange={(checked) =>
                setDraft((prev) => ({
                  ...prev,
                  ai: {
                    ...prev.ai,
                    openRouter: { ...prev.ai.openRouter, denyDataCollection: checked },
                  },
                }))
              }
              label={t('No training on prompts')}
              description={
                <>
                  {t('Skip hosts that may store and train on your prompts. Some allowed hosts still keep prompts for a short time, for example to check for abuse.')}
                </>
              }
            />
            <SettingsToggle
              stacked
              checked={localAIConfig.openRouter?.zdrOnly ?? false}
              onChange={(checked) =>
                setDraft((prev) => ({
                  ...prev,
                  ai: { ...prev.ai, openRouter: { ...prev.ai.openRouter, zdrOnly: checked } },
                }))
              }
              label={t('Zero data retention only')}
              description={
                <>
                  {t('Only use hosts that never store your prompts. Model lists hide models with no such host. Your OpenRouter privacy settings still apply on top.')}
                </>
              }
            />
            <SettingsToggle
              stacked
              checked={localAIConfig.openRouter?.freeModelsOnly ?? false}
              onChange={(checked) =>
                setDraft((prev) => ({
                  ...prev,
                  ai: {
                    ...prev.ai,
                    openRouter: { ...prev.ai.openRouter, freeModelsOnly: checked },
                  },
                }))
              }
              label={t('Free models only')}
              description={
                <>
                  {t('Show only $0 models in OpenRouter model lists. Free models have a daily request limit on your account.')}
                </>
              }
            />
          </div>
        </SettingsCard>
      )}

      {builtinId === 'nano-gpt' && (
        <SettingsCard
          title={t('NanoGPT Options')}
          icon={<CreditCard className="w-4 h-4 text-fg-muted" />}
        >
          <div className="space-y-4">
            <SettingsToggle
              stacked
              checked={localAIConfig.subscriptionModelsOnly ?? false}
              onChange={(subscriptionOnly) => {
                setDraft((prev) => ({
                  ...prev,
                  ai: { ...prev.ai, subscriptionModelsOnly: subscriptionOnly },
                }));
                if (localAIConfig.baseUrl && localAIConfig.apiKey) {
                  void fetchModels({ subscriptionOnly });
                }
              }}
              label={t('Subscription models only')}
              description={
                <>
                  {t('Show only models included in your NanoGPT subscription. Ignores the "Also show paid models" preference.')}
                </>
              }
            />
            <SettingsToggle
              stacked
              checked={localAIConfig.billingMode === 'paygo'}
              onChange={(checked) =>
                setDraft((prev) => ({
                  ...prev,
                  ai: {
                    ...prev.ai,
                    billingMode: checked ? 'paygo' : 'sub',
                  },
                }))
              }
              label={t('Pay-as-you-go billing')}
              description={
                <>
                  {t('Force pay-as-you-go pricing even with an active subscription. Required for provider selection on subscription-covered models.')}
                </>
              }
            />
            <SettingsToggle
              stacked
              checked={localAIConfig.enableCacheProviderRouting ?? false}
              onChange={(checked) =>
                setDraft((prev) => ({
                  ...prev,
                  ai: { ...prev.ai, enableCacheProviderRouting: checked },
                }))
              }
              label={t('Cache-capable provider routing')}
              description={
                <>
                  {t('Route requests to a provider that supports prompt caching for lower cost and latency. If no cache-capable provider is available for a model, the request will fail. Provider stickiness is on by default.')}
                </>
              }
            />
          </div>
        </SettingsCard>
      )}

      <SettingsCard
        title={t('Advanced Options')}
        icon={<Sparkles className="w-4 h-4 text-fg-muted" />}
      >
        <div className="flex flex-wrap items-center gap-6">
          <SettingsToggle
            checked={localAIConfig.enableStreaming}
            onChange={(checked) =>
              setDraft((prev) => ({
                ...prev,
                ai: { ...prev.ai, enableStreaming: checked },
              }))
            }
            label={t('Enable streaming')}
          />
          <SettingsToggle
            checked={alwaysThinks || (!!localAIConfig.enableReasoning && !providerControlsThinking)}
            disabled={providerControlsThinking || alwaysThinks}
            onChange={(checked) =>
              setDraft((prev) => ({
                ...prev,
                ai: {
                  ...prev.ai,
                  enableReasoning: checked,
                  reasoningEffort: checked
                    ? (prev.ai.reasoningEffort ?? 'medium')
                    : 'medium',
                },
              }))
            }
            label={t('Enable reasoning')}
          />
          <SettingsToggle
            checked={localAIConfig.showReasoning !== false}
            onChange={(checked) =>
              setDraft((prev) => ({
                ...prev,
                ai: { ...prev.ai, showReasoning: checked },
              }))
            }
            label={t('Show reasoning')}
          />
        </div>

        {providerControlsThinking && (
          <p className="mt-2 text-xs text-fg-muted">
            {t('This model uses provider defaults for reasoning on the Anthropic Messages route.')}
          </p>
        )}
        {alwaysThinks && (
          <p className="mt-2 text-xs text-fg-muted">{t('This model always uses reasoning. You can still adjust its effort.')}</p>
        )}
        {!providerControlsThinking && (alwaysThinks || localAIConfig.enableReasoning) && (
          <div className="mt-4 pt-4 border-t border-border">
            <label className="flex items-center gap-2 text-sm font-medium text-fg-muted mb-2">
              <span className="p-1.5 rounded-md bg-muted text-fg-muted">
                <Brain className="w-4 h-4" />
              </span>
              {t('Reasoning Effort')}
            </label>
            <select
              value={localAIConfig.reasoningEffort ?? 'medium'}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  ai: {
                    ...prev.ai,
                    reasoningEffort: e.target.value as ReasoningEffort,
                  },
                }))
              }
              className="w-full px-3 py-2.5 border border-border-strong rounded-lg bg-surface text-fg text-sm font-medium focus:outline-none focus:ring-2 focus:ring-accent/50 transition-all duration-200"
            >
              <option value="minimal">{t('Minimal: fastest, almost no thinking')}</option>
              <option value="low">{t('Low: light thinking')}</option>
              <option value="medium">{t('Medium: balanced (default)')}</option>
              <option value="high">{t('High: thorough thinking')}</option>
              <option value="xhigh">{t('Extra high: peak on OpenAI-style models')}</option>
              <option value="max">{t('Max: peak on DeepSeek, GLM, and similar')}</option>
            </select>
            <p className="mt-2 text-xs text-fg-muted">
              {t('How hard the model thinks when reasoning is on.')}{' '}
              <a
                href={`${import.meta.env.BASE_URL}docs/configuration/reasoning-effort`}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-fg-muted underline underline-offset-2 hover:text-fg"
              >
                {t('Read the reasoning effort guide')}
              </a>
              .
            </p>
            {thinkingMode?.type === 'budget' && draft.sampler.maxTokens <= 1024 && (
              <p className="mt-2 text-xs text-fg-muted">
                {t('Requests with Max Tokens set to 1,024 or less use this model without reasoning.')}
              </p>
            )}
          </div>
        )}
      </SettingsCard>
    </div>
  );
};
