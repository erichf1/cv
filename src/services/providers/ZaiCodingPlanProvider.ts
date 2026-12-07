import type { AIConfig } from '../../db/characterTypes';
import { getAIEndpointMode, normalizeBaseUrl } from '../../utils/aiBaseUrl';
import { OpenAICompatProvider } from './OpenAICompatProvider';
import { normalizeTrustedProxyUrl, type TrustedProxy } from './trustedProxy';
import type { ExtendedAIModelInfo, FetchModelsOptions, MessagesEndpoint } from './types';

export const ZAI_CODING_PLAN_BASE_URL = 'https://api.z.ai/api/coding/paas/v4';

const KNOWN_GLM_MODELS: ExtendedAIModelInfo[] = ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'].map(
  (id) => ({ id, name: id.toUpperCase() }),
);

export function isZaiCodingPlanBaseUrl(baseUrl: string): boolean {
  return normalizeBaseUrl(baseUrl) === ZAI_CODING_PLAN_BASE_URL;
}

export function normalizeZaiCodingPlanProxyUrl(value: string | undefined): string | undefined {
  return normalizeTrustedProxyUrl(value, 'api.z.ai');
}

export function getKnownZaiModels(config: AIConfig, baseUrl = config.baseUrl): ExtendedAIModelInfo[] | undefined {
  if (isZaiCodingPlanBaseUrl(baseUrl) && getAIEndpointMode(config, baseUrl) === 'anthropic') {
    return KNOWN_GLM_MODELS;
  }
}

export class ZaiCodingPlanProvider extends OpenAICompatProvider {
  matches(baseUrl: string): boolean {
    return isZaiCodingPlanBaseUrl(baseUrl);
  }

  getRequestBaseUrl(config: AIConfig): string {
    const proxy = this.getTrustedProxy(config);
    if (config.zaiCodingPlanProxyUrl?.trim() && !proxy) {
      throw new Error('Enter a valid Z.ai Coding Plan proxy URL.');
    }
    return proxy?.baseUrl ?? ZAI_CODING_PLAN_BASE_URL;
  }

  getTrustedProxy(config: AIConfig): TrustedProxy | undefined {
    const baseUrl = normalizeZaiCodingPlanProxyUrl(config.zaiCodingPlanProxyUrl);
    if (baseUrl) return { baseUrl, token: config.zaiCodingPlanProxyToken?.trim() || undefined };
  }

  getChatHeaders(): Record<string, string> {
    return { 'User-Agent': 'SillyTavern' };
  }

  protected getModelHeaders(): Record<string, string> {
    return this.getChatHeaders();
  }

  getMessagesEndpoint(config: AIConfig): MessagesEndpoint | undefined {
    if (getAIEndpointMode(config) === 'anthropic') {
      const baseUrl = this.getRequestBaseUrl(config);
      return {
        url: baseUrl === ZAI_CODING_PLAN_BASE_URL
          ? 'https://api.z.ai/api/anthropic/v1/messages'
          : `${baseUrl}/messages`,
      };
    }
  }

  async fetchModels(baseUrl: string, apiKey: string, options?: FetchModelsOptions): Promise<ExtendedAIModelInfo[]> {
    options?.signal?.throwIfAborted();
    return options?.endpointMode === 'anthropic'
      ? KNOWN_GLM_MODELS
      : super.fetchModels(baseUrl, apiKey, options);
  }
}
