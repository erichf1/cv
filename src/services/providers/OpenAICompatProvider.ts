/**
 * @fileoverview Generic OpenAI-compatible provider adapter.
 * @module @services/providers/OpenAICompatProvider
 */

import { normalizeBaseUrl } from '../../utils/aiBaseUrl';
import type { AIConfig } from '../../db/characterTypes';
import { getTrustedProxyHeaders, isTrustedProxyAuthFailure, redactTrustedProxyToken } from './trustedProxy';
import type {
  IProviderAdapter,
  FetchModelsOptions,
  ExtendedAIModelInfo,
  ModelProviderInfo,
} from './types';

/**
 * OpenAI-compatible models list response
 */
interface CatalogModel {
  id: string;
  type?: string | null;
}

/**
 * Generic OpenAI-compatible provider adapter.
 * Works with LM Studio and any standard OpenAI-compatible API.
 * Provider selection is not supported.
 */
export class OpenAICompatProvider implements IProviderAdapter {
  /**
   * This is the fallback provider - matches any URL
   */
  matches(baseUrl: string): boolean {
    return typeof baseUrl === 'string';
  }

  protected getModelHeaders(baseUrl: string, options: FetchModelsOptions): Record<string, string>;
  protected getModelHeaders(): Record<string, string> {
    return {};
  }

  /**
   * Get headers for API requests
   */
  private getHeaders(apiKey: string, baseUrl: string, options: FetchModelsOptions): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...getTrustedProxyHeaders(baseUrl, options.trustedProxy, this.getModelHeaders(baseUrl, options)),
    };

    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    return headers;
  }

  /**
   * Fetch available models from the OpenAI-compatible API
   */
  async fetchModels(
    baseUrl: string,
    apiKey: string,
    options: FetchModelsOptions = {}
  ): Promise<ExtendedAIModelInfo[]> {
    const models = await this.fetchCatalog(baseUrl, apiKey, options);
    return models.map(({ id }) => ({ id, name: id }));
  }

  protected async fetchCatalog(
    baseUrl: string,
    apiKey: string,
    options: FetchModelsOptions,
  ): Promise<CatalogModel[]> {
    const normalizedUrl = normalizeBaseUrl(baseUrl);
    const useProxy = options.trustedProxy?.baseUrl === normalizedUrl;

    const response = await fetch(`${normalizedUrl}/models`, {
      method: 'GET',
      headers: this.getHeaders(apiKey, normalizedUrl, options),
      signal: options.signal,
      ...(useProxy && { redirect: 'error' }),
    });

    if (!response.ok) {
      if (response.status === 401) {
        if (useProxy && await isTrustedProxyAuthFailure(response)) {
          throw new Error('Invalid trusted proxy token');
        }
        throw new Error('Invalid API key');
      }
      if (response.status === 429) {
        throw new Error('Rate limit exceeded');
      }
      const reason = response.statusText || `HTTP ${response.status}`;
      throw new Error(`Failed to fetch models: ${redactTrustedProxyToken(reason, useProxy ? options.trustedProxy : undefined)}`);
    }

    const data = (await response.json()) as { data?: CatalogModel[] };

    if (!Array.isArray(data.data)) {
      throw new Error('Invalid response format: expected data array');
    }

    return data.data.sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Provider selection is not supported by generic OpenAI-compatible APIs.
   * Returns a response indicating no provider selection support.
   */
  async fetchModelProviders(
    _baseUrl: string,
    _apiKey: string,
    modelId: string
  ): Promise<ModelProviderInfo> {
    return {
      canonicalId: modelId,
      displayName: modelId,
      supportsProviderSelection: false,
      defaultPrice: { inputPer1kTokens: 0, outputPer1kTokens: 0 },
      providers: [],
    };
  }

  /**
   * Provider selection is not supported by generic OpenAI-compatible APIs.
   */
  maySupportProviderSelection(): boolean {
    return false;
  }

  /**
   * No extra headers for generic OpenAI-compatible APIs
   */
  getChatHeaders(config: AIConfig, sessionId?: string): Record<string, string>;
  getChatHeaders(): Record<string, string> {
    return {};
  }
}
