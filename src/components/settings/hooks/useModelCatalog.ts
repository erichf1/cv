/**
 * @fileoverview Model list caching and fetch helpers for AI settings.
 * @module components/settings/hooks/useModelCatalog
 */

import { translateDocument as t } from '../../../i18n/translateDocument';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AIConfig,
  AIModelInfo,
  CustomBaseUrlPreset,
  SamplerSettings,
} from '../../../db/characterTypes';
import { AIService, AIError } from '../../../services/AIService';
import {
  OpenRouterProvider,
  ZAI_CODING_PLAN_BASE_URL,
  createProviderSessionId,
  filterOpenRouterModels,
  getKnownZaiModels,
  getProxyProviderScope,
  isOpenCodeGoBaseUrl,
  isOpenRouterBaseUrl,
  isZaiCodingPlanBaseUrl,
  type ModelProvider,
} from '../../../services/providers';
import {
  AI_BASE_URL_PRESETS,
  MODEL_CACHE_STALENESS_MS,
  SAVED_PRESET_PREFIX,
  addSavedPreset,
  builtinPresetForUrl,
  findSavedPreset,
  getStoredApiKey,
  getStoredModelId,
  isPresetUrl,
  normalizeBaseUrl,
  removeSavedPreset,
} from '../config/aiBaseUrlPresets';
import type { AddToast, SettingsDraft } from '../types';

const openRouterProvider = new OpenRouterProvider();
const OPENROUTER_BASE_URL = AI_BASE_URL_PRESETS.find((preset) => preset.id === 'openrouter')
  ?.baseUrl;

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

interface CachedModels {
  models: AIModelInfo[];
  fetchedAt: number;
  subscriptionOnly: boolean;
  scope?: string;
}

function catalogScope(ai: AIConfig, url: string, apiKey?: string): string | undefined {
  return getProxyProviderScope(ai, url, apiKey ?? (normalizeBaseUrl(ai.baseUrl) === url
    ? ai.apiKey
    : getStoredApiKey(ai.apiKeysByBaseUrl, url)));
}

export interface FetchModelsCallOptions {
  subscriptionOnly?: boolean;
}

interface UseModelCatalogOptions {
  isOpen: boolean;
  isLoading: boolean;
  draft: SettingsDraft;
  setDraft: React.Dispatch<React.SetStateAction<SettingsDraft>>;
  addToast: AddToast;
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

function moveEntry(
  record: Record<string, string>,
  from: string,
  to: string,
  value: string
): Record<string, string> {
  const next = withoutKey(record, from);
  return to && value ? { ...next, [to]: value } : next;
}

export function useModelCatalog({
  isOpen,
  isLoading,
  draft,
  setDraft,
  addToast,
}: UseModelCatalogOptions) {
  const [manualFetch, setManualFetch] = useState<{ url: string; scope?: string } | null>(null);
  const [modelsByBaseUrl, setModelsByBaseUrl] = useState<Record<string, CachedModels>>({});
  const [modelFetchErrorByBaseUrl, setModelFetchErrorByBaseUrl] = useState<Record<string, { message: string; scope?: string }>>({});
  const [fetchingModelsByBaseUrl, setFetchingModelsByBaseUrl] = useState<Record<string, { scope?: string }>>(
    {}
  );
  const [modelProviders, setModelProviders] = useState<ModelProvider[]>([]);
  const [isFetchingProviders, setIsFetchingProviders] = useState(false);
  const [supportsProviderSelection, setSupportsProviderSelection] = useState(false);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const modelsByBaseUrlRef = useRef(modelsByBaseUrl);
  modelsByBaseUrlRef.current = modelsByBaseUrl;
  const fetchingModelsByBaseUrlRef = useRef(fetchingModelsByBaseUrl);
  fetchingModelsByBaseUrlRef.current = fetchingModelsByBaseUrl;
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  // A built-in picked from the dropdown stays selected even when its model matches a saved preset.
  const [pickedBuiltinId, setPickedBuiltinId] = useState<string | null>(null);
  const catalogAbortRef = useRef<AbortController | null>(null);
  const catalogSessionIdRef = useRef<string | undefined>(undefined);
  /** Skip setState after unmount when in-flight model/provider fetches complete */
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setPickedBuiltinId(null);
      catalogSessionIdRef.current = undefined;
      catalogAbortRef.current?.abort();
      catalogAbortRef.current = null;
      setModelsByBaseUrl({});
      setFetchingModelsByBaseUrl({});
      setModelProviders([]);
      setSupportsProviderSelection(false);
      setManualFetch(null);
      setIsFetchingProviders(false);
      setDraft((prev) =>
        prev.ai.availableModels?.length
          ? { ...prev, ai: { ...prev.ai, availableModels: [] } }
          : prev
      );
      return;
    }

    const controller = new AbortController();
    catalogAbortRef.current = controller;
    return () => {
      controller.abort();
      if (catalogAbortRef.current === controller) {
        catalogAbortRef.current = null;
      }
    };
  }, [isOpen, setDraft]);

  const isCacheStale = (normalizedUrl: string, subscriptionOnly: boolean): boolean => {
    const cached = modelsByBaseUrlRef.current[normalizedUrl];
    if (!cached || cached.scope !== catalogScope(draftRef.current.ai, normalizedUrl)) return true;
    if (cached.subscriptionOnly !== subscriptionOnly) return true;
    return Date.now() - cached.fetchedAt > MODEL_CACHE_STALENESS_MS;
  };

  const fetchModelsForUrl = useCallback(
    async (
      baseUrl: string,
      apiKey: string,
      options?: FetchModelsCallOptions
    ): Promise<AIModelInfo[]> => {
      const normalizedUrl = normalizeBaseUrl(baseUrl);
      const scope = catalogScope(draftRef.current.ai, normalizedUrl, apiKey);
      const isCurrent = () => scope === catalogScope(draftRef.current.ai, normalizedUrl);
      const cached = modelsByBaseUrlRef.current[normalizedUrl];
      const cachedModels = cached?.scope === scope ? cached?.models ?? [] : [];
      const subscriptionOnly =
        options?.subscriptionOnly ?? !!draftRef.current.ai.subscriptionModelsOnly;
      if (!isOpenRef.current || !mountedRef.current) {
        return cachedModels;
      }
      const fetching = fetchingModelsByBaseUrlRef.current[normalizedUrl];
      if (fetching && fetching.scope === scope) {
        return cachedModels;
      }
      const signal = catalogAbortRef.current?.signal;
      if (signal?.aborted) {
        return cachedModels;
      }
      const request = { scope };
      setFetchingModelsByBaseUrl((prev) => ({ ...prev, [normalizedUrl]: request }));
      try {
        const aiService = new AIService(
          { ...draftRef.current.ai, baseUrl, apiKey, subscriptionModelsOnly: subscriptionOnly },
          draftRef.current.sampler
        );
        const models = await aiService.fetchModels({
          subscriptionOnly,
          detailed: true,
          signal,
          ...(isOpenCodeGoBaseUrl(normalizedUrl) && {
            sessionId: catalogSessionIdRef.current ??= createProviderSessionId(),
          }),
        });
        if (!isCurrent()) return [];
        if (mountedRef.current && isOpenRef.current && !signal?.aborted) {
          setModelsByBaseUrl((prev) => ({
            ...prev,
            [normalizedUrl]: { models, fetchedAt: Date.now(), subscriptionOnly, scope },
          }));
          setModelFetchErrorByBaseUrl((prev) => withoutKey(prev, normalizedUrl));
        }
        return models;
      } catch (err) {
        if (isAbortError(err)) {
          return isCurrent() ? cachedModels : [];
        }
        if (mountedRef.current && isOpenRef.current && !signal?.aborted && isCurrent()) {
          const message = err instanceof AIError ? err.message : 'Failed to fetch models';
          setModelFetchErrorByBaseUrl((prev) => ({ ...prev, [normalizedUrl]: { message, scope } }));
        }
        return [];
      } finally {
        if (mountedRef.current && isOpenRef.current) {
          setFetchingModelsByBaseUrl((prev) => prev[normalizedUrl] === request
            ? withoutKey(prev, normalizedUrl) : prev);
        }
      }
    },
    []
  );

  const fetchModelsForUrlRef = useRef(fetchModelsForUrl);
  fetchModelsForUrlRef.current = fetchModelsForUrl;

  const showModelsIfCurrent = useCallback(
    (normalizedUrl: string, models: AIModelInfo[], scope?: string) => {
      setDraft((prev) =>
        normalizeBaseUrl(prev.ai.baseUrl) === normalizedUrl && !getKnownZaiModels(prev.ai) &&
          scope === catalogScope(prev.ai, normalizedUrl)
          ? { ...prev, ai: { ...prev.ai, availableModels: models } }
          : prev
      );
    },
    [setDraft]
  );

  // Auto-fetch models for presets with stored keys when panel opens
  useEffect(() => {
    if (!isOpen || isLoading) return;

    const autoFetch = async () => {
      const fetches: Promise<void>[] = [];

      const presetUrls = new Set([
        ...AI_BASE_URL_PRESETS.map((preset) => normalizeBaseUrl(preset.baseUrl)),
        ...(draftRef.current.ai.customBaseUrlPresets ?? []).map((preset) =>
          normalizeBaseUrl(preset.baseUrl)
        ),
      ]);
      for (const presetUrl of presetUrls) {
        const normalizedUrl = normalizeBaseUrl(presetUrl);
        const apiKey = draftRef.current.ai.apiKeysByBaseUrl?.[normalizedUrl];

        if (!apiKey || getKnownZaiModels(draftRef.current.ai, normalizedUrl)) continue;

        const subscriptionOnly = !!draftRef.current.ai.subscriptionModelsOnly;

        if (!isCacheStale(normalizedUrl, subscriptionOnly)) {
          const cached = modelsByBaseUrlRef.current[normalizedUrl];
          if (
            normalizeBaseUrl(draftRef.current.ai.baseUrl) === normalizedUrl &&
            cached
          ) {
            showModelsIfCurrent(normalizedUrl, cached.models, cached.scope);
          }
          continue;
        }

        const scope = catalogScope(draftRef.current.ai, normalizedUrl, apiKey);
        fetches.push(
          fetchModelsForUrl(presetUrl, apiKey, { subscriptionOnly }).then((models) => {
            if (!mountedRef.current || !isOpenRef.current) return;
            showModelsIfCurrent(normalizedUrl, models, scope);
          })
        );
      }

      await Promise.allSettled(fetches);
    };

    void autoFetch();
  }, [isOpen, isLoading, fetchModelsForUrl, showModelsIfCurrent]);

  const fetchModels = useCallback(
    async (options?: FetchModelsCallOptions) => {
      const fetchedUrl = normalizeBaseUrl(draftRef.current.ai.baseUrl);
      const scope = catalogScope(draftRef.current.ai, fetchedUrl);
      if (!mountedRef.current || !isOpenRef.current || getKnownZaiModels(draftRef.current.ai, fetchedUrl)) return;
      const request = { url: fetchedUrl, scope };
      setManualFetch(request);
      try {
        const { ai, sampler } = draftRef.current;
        const subscriptionOnly =
          options?.subscriptionOnly !== undefined
            ? options.subscriptionOnly
            : !!ai.subscriptionModelsOnly;

        if (options?.subscriptionOnly !== undefined) {
          draftRef.current = {
            ...draftRef.current,
            ai: { ...ai, subscriptionModelsOnly: options.subscriptionOnly },
          };
        }

        const signal = catalogAbortRef.current?.signal;
        const aiService = new AIService(
          { ...draftRef.current.ai, subscriptionModelsOnly: subscriptionOnly },
          sampler
        );
        const models = await aiService.fetchModels({
          subscriptionOnly,
          detailed: true,
          signal,
          ...(isOpenCodeGoBaseUrl(fetchedUrl) && {
            sessionId: catalogSessionIdRef.current ??= createProviderSessionId(),
          }),
        });
        if (!mountedRef.current || !isOpenRef.current || signal?.aborted ||
            scope !== catalogScope(draftRef.current.ai, fetchedUrl)) return;
        showModelsIfCurrent(fetchedUrl, models, scope);
        setModelsByBaseUrl((prev) => ({
          ...prev,
          [fetchedUrl]: { models, fetchedAt: Date.now(), subscriptionOnly, scope },
        }));
        setModelFetchErrorByBaseUrl((prev) => withoutKey(prev, fetchedUrl));
        addToast('success', t('Fetched {count} models', { count: models.length }));
      } catch (err) {
        if (!mountedRef.current || !isOpenRef.current || isAbortError(err) ||
            scope !== catalogScope(draftRef.current.ai, fetchedUrl)) return;
        const message = err instanceof AIError ? err.message : 'Failed to fetch models';
        setModelFetchErrorByBaseUrl((prev) => ({ ...prev, [fetchedUrl]: { message, scope } }));
        addToast('error', message);
      } finally {
        if (mountedRef.current && isOpenRef.current) {
          setManualFetch((prev) => prev === request ? null : prev);
        }
      }
    },
    [addToast, showModelsIfCurrent]
  );

  const fetchModelProviders = useCallback(
    async (modelId: string, ai: AIConfig, sampler: SamplerSettings) => {
      if (!modelId) return;

      if (mountedRef.current) setIsFetchingProviders(true);
      try {
        const signal = catalogAbortRef.current?.signal;
        const aiService = new AIService(ai, sampler);
        const providerInfo = await aiService.fetchModelProviders(modelId, signal);

        if (!mountedRef.current || !isOpenRef.current || signal?.aborted) return;

        setSupportsProviderSelection(providerInfo.supportsProviderSelection);

        if (providerInfo.supportsProviderSelection) {
          setModelProviders(providerInfo.providers);
          const currentProvider = draftRef.current.ai.selectedProvider;
          if (
            !isOpenRouterBaseUrl(ai.baseUrl) &&
            currentProvider &&
            !providerInfo.providers.some((p) => p.provider === currentProvider)
          ) {
            setDraft((prev) => ({
              ...prev,
              ai: {
                ...prev.ai,
                selectedProvider: '',
                providerByModelId: { ...(prev.ai.providerByModelId ?? {}) },
              },
            }));
          }
        } else {
          setModelProviders([]);
        }
      } catch (err) {
        if (isAbortError(err) || !mountedRef.current || !isOpenRef.current) return;
        console.error('Failed to fetch model providers:', err);
        setModelProviders([]);
        setSupportsProviderSelection(false);
      } finally {
        if (mountedRef.current && isOpenRef.current) setIsFetchingProviders(false);
      }
    },
    [setDraft]
  );

  // Fetch providers when model changes
  useEffect(() => {
    if (!isOpen || isLoading) return;

    if (!draft.ai.modelId) {
      setModelProviders([]);
      setSupportsProviderSelection(false);
      return;
    }

    void fetchModelProviders(draft.ai.modelId, draft.ai, draft.sampler);
    // Intentionally depend on modelId primarily; full ai/sampler passed into fetch
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, isLoading, draft.ai.modelId, fetchModelProviders]);

  const handleBaseUrlChange = useCallback(
    (baseUrl: string, loadStoredProfile: boolean) => {
      const normalizedUrl = normalizeBaseUrl(baseUrl);
      const subscriptionOnly = !!draftRef.current.ai.subscriptionModelsOnly;
      const cached = modelsByBaseUrl[normalizedUrl];
      const cachedModels =
        !cached || isCacheStale(normalizedUrl, subscriptionOnly) ? [] : cached.models;

      setDraft((prev) => {
        const shouldSaveAsCustom =
          prev.ai.baseUrl &&
          !isPresetUrl(prev.ai.baseUrl, prev.ai.customBaseUrlPresets) &&
          baseUrl !== prev.ai.baseUrl;

        return {
          ...prev,
          ai: {
            ...prev.ai,
            baseUrl,
            lastCustomBaseUrl: shouldSaveAsCustom
              ? normalizeBaseUrl(prev.ai.baseUrl)
              : prev.ai.lastCustomBaseUrl,
            modelId: loadStoredProfile
              ? getStoredModelId(prev.ai.modelIdsByBaseUrl, baseUrl)
              : prev.ai.modelId,
            apiKey: loadStoredProfile
              ? getStoredApiKey(prev.ai.apiKeysByBaseUrl, baseUrl)
              : prev.ai.apiKey,
            availableModels: cachedModels,
          },
        };
      });

      if (cachedModels.length === 0) {
        const apiKey = draftRef.current.ai.apiKeysByBaseUrl?.[normalizedUrl];
        if (apiKey && !getKnownZaiModels(draftRef.current.ai, normalizedUrl)) {
          const scope = catalogScope(draftRef.current.ai, normalizedUrl, apiKey);
          void fetchModelsForUrl(baseUrl, apiKey, { subscriptionOnly }).then((models) => {
            if (!mountedRef.current || !isOpenRef.current) return;
            showModelsIfCurrent(normalizedUrl, models, scope);
          });
        }
      }
    },
    [modelsByBaseUrl, setDraft, fetchModelsForUrl, showModelsIfCurrent]
  );

  const handleCustomUrlChange = useCallback(
    (baseUrl: string) => {
      const normalizedUrl = normalizeBaseUrl(baseUrl);
      const subscriptionOnly = !!draftRef.current.ai.subscriptionModelsOnly;
      const cached = modelsByBaseUrl[normalizedUrl];
      const cachedModels =
        !cached || isCacheStale(normalizedUrl, subscriptionOnly) ? [] : cached.models;

      setDraft((prev) => {
        const prevUrl = normalizeBaseUrl(prev.ai.baseUrl);
        const storedKey = getStoredApiKey(prev.ai.apiKeysByBaseUrl, normalizedUrl);
        const storedModel = getStoredModelId(prev.ai.modelIdsByBaseUrl, normalizedUrl);
        const editingCustom =
          !!prevUrl &&
          !!normalizedUrl &&
          !isPresetUrl(prevUrl, prev.ai.customBaseUrlPresets) &&
          prevUrl !== normalizedUrl;
        const moveModel = editingCustom && !storedModel;
        const keepModel = moveModel || !normalizedUrl;
        const apiKey = prevUrl === normalizedUrl ? prev.ai.apiKey : storedKey;
        const modelId = keepModel ? prev.ai.modelId : storedModel;
        const modelIdsByBaseUrl = prev.ai.modelIdsByBaseUrl ?? {};

        return {
          ...prev,
          ai: {
            ...prev.ai,
            baseUrl,
            lastCustomBaseUrl: normalizedUrl,
            modelId,
            apiKey,
            modelIdsByBaseUrl: moveModel
              ? moveEntry(modelIdsByBaseUrl, prevUrl, normalizedUrl, modelId)
              : modelIdsByBaseUrl,
            availableModels: cachedModels,
          },
        };
      });

      if (cachedModels.length === 0 && normalizedUrl) {
        const apiKey = draftRef.current.ai.apiKeysByBaseUrl?.[normalizedUrl];
        if (apiKey && !getKnownZaiModels(draftRef.current.ai, normalizedUrl)) {
          const scope = catalogScope(draftRef.current.ai, normalizedUrl, apiKey);
          void fetchModelsForUrl(baseUrl, apiKey, { subscriptionOnly }).then((models) => {
            if (!mountedRef.current || !isOpenRef.current) return;
            showModelsIfCurrent(normalizedUrl, models, scope);
          });
        }
      }
    },
    [modelsByBaseUrl, setDraft, fetchModelsForUrl, showModelsIfCurrent]
  );

  const handleApiKeyChange = useCallback(
    (apiKey: string) => {
      setDraft((prev) => {
        const normalizedBaseUrl = normalizeBaseUrl(prev.ai.baseUrl);
        const apiKeysByBaseUrl = { ...(prev.ai.apiKeysByBaseUrl ?? {}) };

        if (normalizedBaseUrl) {
          if (apiKey) {
            apiKeysByBaseUrl[normalizedBaseUrl] = apiKey;
          } else {
            delete apiKeysByBaseUrl[normalizedBaseUrl];
          }
        }

        return {
          ...prev,
          ai: {
            ...prev.ai,
            apiKey,
            apiKeysByBaseUrl,
          },
        };
      });
    },
    [setDraft]
  );

  const applyModel = useCallback(
    (modelId: string, rememberForUrl: boolean) => {
      setDraft((prev) => {
        const normalizedBaseUrl = normalizeBaseUrl(prev.ai.baseUrl);
        const modelIdsByBaseUrl = { ...(prev.ai.modelIdsByBaseUrl ?? {}) };

        if (normalizedBaseUrl && rememberForUrl) {
          if (modelId) {
            modelIdsByBaseUrl[normalizedBaseUrl] = modelId;
          } else {
            delete modelIdsByBaseUrl[normalizedBaseUrl];
          }
        }

        if (modelId === prev.ai.modelId) {
          return {
            ...prev,
            ai: { ...prev.ai, modelIdsByBaseUrl },
          };
        }

        const savedProvider = prev.ai.providerByModelId?.[modelId];
        const providerToUse =
          savedProvider !== undefined ? savedProvider : prev.ai.selectedProvider;

        return {
          ...prev,
          ai: {
            ...prev.ai,
            modelId,
            modelIdsByBaseUrl,
            selectedProvider: providerToUse,
          },
        };
      });
    },
    [setDraft]
  );

  const handleModelChange = useCallback(
    (modelId: string) => applyModel(modelId, true),
    [applyModel]
  );

  const handleProviderChange = useCallback(
    (providerId: string) => {
      setDraft((prev) => {
        if (isOpenRouterBaseUrl(prev.ai.baseUrl)) {
          if (!prev.ai.modelId) return prev;
          const pins = { ...(prev.ai.openRouter?.providerByModelId ?? {}) };
          if (providerId) {
            pins[prev.ai.modelId] = providerId;
          } else {
            delete pins[prev.ai.modelId];
          }
          return {
            ...prev,
            ai: { ...prev.ai, openRouter: { ...prev.ai.openRouter, providerByModelId: pins } },
          };
        }

        const providerByModelId = { ...(prev.ai.providerByModelId ?? {}) };

        if (prev.ai.modelId) {
          if (providerId) {
            providerByModelId[prev.ai.modelId] = providerId;
          } else {
            delete providerByModelId[prev.ai.modelId];
          }
        }

        return {
          ...prev,
          ai: {
            ...prev.ai,
            selectedProvider: providerId,
            providerByModelId,
          },
        };
      });
    },
    [setDraft]
  );

  const savedPresets = draft.ai.customBaseUrlPresets ?? [];
  const savedPreset = findSavedPreset(savedPresets, draft.ai.baseUrl, draft.ai.modelId);
  const builtinForUrl = builtinPresetForUrl(draft.ai.baseUrl);
  const selectedBaseUrlPreset =
    pickedBuiltinId && builtinForUrl?.id === pickedBuiltinId
      ? pickedBuiltinId
      : savedPreset
        ? `${SAVED_PRESET_PREFIX}${savedPresets.indexOf(savedPreset)}`
        : (builtinForUrl?.id ?? 'custom');

  const selectBuiltinPreset = useCallback(
    (presetId: string) => {
      const preset = AI_BASE_URL_PRESETS.find((p) => p.id === presetId);
      if (!preset) return;
      setPickedBuiltinId(preset.id);
      handleBaseUrlChange(preset.baseUrl, true);
    },
    [handleBaseUrlChange]
  );

  const selectSavedPreset = useCallback(
    (preset: CustomBaseUrlPreset) => {
      setPickedBuiltinId(null);
      handleBaseUrlChange(preset.baseUrl, true);
      if (preset.modelId) applyModel(preset.modelId, false);
    },
    [handleBaseUrlChange, applyModel]
  );

  const saveCustomPreset = useCallback(
    (label: string) => {
      setPickedBuiltinId(null);
      setDraft((prev) => ({
        ...prev,
        ai: {
          ...prev.ai,
          customBaseUrlPresets: addSavedPreset(
            prev.ai.customBaseUrlPresets,
            label,
            prev.ai.baseUrl,
            prev.ai.modelId
          ),
        },
      }));
    },
    [setDraft]
  );

  const removeCustomPreset = useCallback(
    (preset: CustomBaseUrlPreset) => {
      setDraft((prev) => ({
        ...prev,
        ai: {
          ...prev.ai,
          customBaseUrlPresets: removeSavedPreset(prev.ai.customBaseUrlPresets, preset),
        },
      }));
    },
    [setDraft]
  );

  const resetProviderState = useCallback(() => {
    setModelProviders([]);
    setSupportsProviderSelection(false);
  }, []);

  const openRouterOptions = draft.ai.openRouter;
  const zaiModels = getKnownZaiModels(draft.ai, ZAI_CODING_PLAN_BASE_URL);
  const zdrOnly = !!openRouterOptions?.zdrOnly;
  const [zdrModelIds, setZdrModelIds] = useState<Set<string> | null>(null);

  useEffect(() => {
    if (!isOpen || !zdrOnly || !OPENROUTER_BASE_URL) return;
    const controller = new AbortController();
    openRouterProvider
      .fetchZdrModelIds(OPENROUTER_BASE_URL, controller.signal)
      .then((ids) => {
        if (!controller.signal.aborted) setZdrModelIds(ids);
      })
      .catch((err) => {
        if (!isAbortError(err)) console.warn('Failed to fetch OpenRouter ZDR endpoints:', err);
      });
    return () => controller.abort();
  }, [isOpen, zdrOnly]);

  const filterModelsForUrl = useCallback(
    (baseUrl: string, models: AIModelInfo[]) => {
      if (zaiModels && isZaiCodingPlanBaseUrl(baseUrl)) return zaiModels;
      return isOpenRouterBaseUrl(baseUrl)
        ? filterOpenRouterModels(models, openRouterOptions, zdrModelIds)
        : models;
    },
    [openRouterOptions, zaiModels, zdrModelIds]
  );

  const modelsByBaseUrlList = useMemo<Record<string, AIModelInfo[]>>(
    () => ({
      ...Object.fromEntries(
        Object.entries(modelsByBaseUrl)
          .filter(([url, cache]) => cache.scope === catalogScope(draft.ai, url))
          .map(([url, cache]) => [url, filterModelsForUrl(url, cache.models)])
      ),
      ...(zaiModels ? { [ZAI_CODING_PLAN_BASE_URL]: zaiModels } : {}),
    }),
    [draft.ai, modelsByBaseUrl, filterModelsForUrl, zaiModels]
  );

  const isFetchingModelsForUrl = useCallback(
    (baseUrl: string) => {
      const url = normalizeBaseUrl(baseUrl);
      const fetching = fetchingModelsByBaseUrl[url];
      return !(zaiModels && isZaiCodingPlanBaseUrl(url)) && !!fetching && fetching.scope === catalogScope(draft.ai, url);
    },
    [draft.ai, fetchingModelsByBaseUrl, zaiModels]
  );

  const modelFetchErrorForUrl = useCallback(
    (baseUrl: string) => {
      const url = normalizeBaseUrl(baseUrl);
      const error = modelFetchErrorByBaseUrl[url];
      return !(zaiModels && isZaiCodingPlanBaseUrl(url)) && error?.scope === catalogScope(draft.ai, url)
        ? error?.message ?? null : null;
    },
    [draft.ai, modelFetchErrorByBaseUrl, zaiModels]
  );

  const fetchModelsForUrlPublic = useCallback(
    async (baseUrl: string) => {
      const normalizedUrl = normalizeBaseUrl(baseUrl);
      if (!normalizedUrl || getKnownZaiModels(draftRef.current.ai, normalizedUrl)) return;
      const ai = draftRef.current.ai;
      const apiKey = normalizeBaseUrl(ai.baseUrl) === normalizedUrl
        ? ai.apiKey
        : getStoredApiKey(ai.apiKeysByBaseUrl, normalizedUrl);
      await fetchModelsForUrlRef.current(normalizedUrl, apiKey);
    },
    []
  );

  return {
    isFetchingModels: !!manualFetch && manualFetch.url === normalizeBaseUrl(draft.ai.baseUrl) &&
      manualFetch.scope === catalogScope(draft.ai, manualFetch.url),
    isFetchingModelsForCurrentUrl: isFetchingModelsForUrl(draft.ai.baseUrl),
    modelFetchErrorForCurrentUrl: modelFetchErrorForUrl(draft.ai.baseUrl),
    modelsByBaseUrl: modelsByBaseUrlList,
    filterModelsForUrl,
    isFetchingModelsForUrl,
    modelFetchErrorForUrl,
    modelProviders,
    isFetchingProviders,
    supportsProviderSelection,
    selectedBaseUrlPreset,
    fetchModels,
    /** Public single-arg fetch for Prompts tab helpers */
    fetchModelsForUrl: fetchModelsForUrlPublic,
    /** Ref form used by NanoGPT sign-in (baseUrl + apiKey) */
    fetchModelsForUrlRef,
    handleBaseUrlChange,
    handleCustomUrlChange,
    handleApiKeyChange,
    handleModelChange,
    handleProviderChange,
    selectBuiltinPreset,
    selectSavedPreset,
    saveCustomPreset,
    removeCustomPreset,
    resetProviderState,
  };
}
