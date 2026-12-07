/**
 * @fileoverview Barrel export for AI provider adapters.
 * @module @services/providers
 */

export { NanoGPTProvider } from './NanoGPTProvider';
export {
  OpenCodeGoProvider,
  OPENCODE_GO_BASE_URL,
  createProviderSessionId,
  isOpenCodeGoBaseUrl,
  normalizeOpenCodeGoProxyUrl,
} from './OpenCodeGoProvider';
export { OpenAICompatProvider } from './OpenAICompatProvider';
export { ZAI_CODING_PLAN_BASE_URL, getKnownZaiModels, isZaiCodingPlanBaseUrl } from './ZaiCodingPlanProvider';
export {
  OpenRouterProvider,
  buildOpenRouterProviderPrefs,
  filterOpenRouterModels,
  getOpenRouterPinnedHost,
  isFreeOpenRouterModel,
  isOpenRouterBaseUrl,
  mapOpenRouterCatalog,
  mapOpenRouterEndpoints,
  mapOpenRouterZdrModelIds,
  meetsOpenRouterQuantFilter,
  normalizeOpenRouterKey,
  openRouterAllowedQuantizations,
  openRouterAppHeaders,
  openRouterDataPolicyHint,
  openRouterEndpointsUrl,
  openRouterExactoModelId,
  openRouterKeyUrl,
  openRouterZdrUrl,
  resolveOpenRouterNextUrl,
  type OpenRouterProviderPrefs,
} from './OpenRouterProvider';
export {
  SyntheticProvider,
  isSyntheticBaseUrl,
  mapSyntheticCatalog,
  normalizeSyntheticQuotas,
  syntheticQuotasUrl,
} from './SyntheticProvider';
export type {
  IProviderAdapter,
  MessagesEndpoint,
  ModelProvider,
  ModelProviderInfo,
  ExtendedAIModelInfo,
  FetchModelsOptions,
  NanoGPTSubscriptionState,
  NanoGPTQuotaWindow,
  NanoGPTSubscriptionUsage,
  NanoGPTBalance,
  OpenRouterKeyInfo,
  SyntheticQuotas,
  SyntheticQuotaWindow,
  SyntheticRollingFiveHourLimit,
  SyntheticSubscriptionQuota,
  SyntheticWeeklyTokenLimit,
} from './types';

import { NanoGPTProvider } from './NanoGPTProvider';
import { OpenCodeGoProvider } from './OpenCodeGoProvider';
import { OpenAICompatProvider } from './OpenAICompatProvider';
import { OpenRouterProvider } from './OpenRouterProvider';
import { SyntheticProvider } from './SyntheticProvider';
import { ZaiCodingPlanProvider } from './ZaiCodingPlanProvider';
import type { IProviderAdapter } from './types';
import type { AIConfig } from '../../db/characterTypes';
import { getAIEndpointMode, normalizeBaseUrl } from '../../utils/aiBaseUrl';

// Ordered list: more specific providers first, fallback last
const providers: IProviderAdapter[] = [
  new NanoGPTProvider(),
  new SyntheticProvider(),
  new OpenRouterProvider(),
  new ZaiCodingPlanProvider(),
  new OpenCodeGoProvider(),
  new OpenAICompatProvider(), // fallback — must be last
];

/**
 * Resolve the appropriate provider adapter for the given base URL.
 * Returns the first adapter whose matches() returns true.
 */
export function resolveProvider(baseUrl: string): IProviderAdapter {
  return providers.find((p) => p.matches(baseUrl)) ?? new OpenAICompatProvider();
}

export function getProxyProviderScope(config: AIConfig, baseUrl = normalizeBaseUrl(config.baseUrl), apiKey = config.apiKey): string | undefined {
  const provider = resolveProvider(baseUrl);
  if (!provider.getTrustedProxy) return undefined;
  const proxy = provider.getTrustedProxy(config);
  const rawProxyUrl = provider instanceof OpenCodeGoProvider ? config.openCodeGoProxyUrl : config.zaiCodingPlanProxyUrl;
  return JSON.stringify([baseUrl, proxy?.baseUrl ?? rawProxyUrl?.trim(), proxy?.token, apiKey, getAIEndpointMode(config, baseUrl)]);
}

/**
 * Return the configured provider-selection ID only for APIs that support it.
 * Generic OpenAI-compatible endpoints like LM Studio should not display stale
 * NanoGPT provider selections in response stats.
 *
 * OpenRouter reports the host that actually served the request (`servedProvider`).
 * A pinned host is not proof: blocked or down hosts are skipped when fallbacks are on.
 */
export function getProviderSelectionId(
  config: AIConfig,
  servedProvider?: string
): string | undefined {
  if (!config.modelId) {
    return undefined;
  }

  const provider = resolveProvider(config.baseUrl);
  if (provider instanceof OpenRouterProvider) {
    return servedProvider || undefined;
  }
  if (!provider.maySupportProviderSelection(config.modelId)) {
    return undefined;
  }

  return (config.providerByModelId?.[config.modelId] ?? config.selectedProvider) || undefined;
}
