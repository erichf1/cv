import { version } from '../../../package.json';
import type { AIConfig } from '../../db/characterTypes';
import { getAIEndpointMode, normalizeBaseUrl } from '../../utils/aiBaseUrl';
import { OpenAICompatProvider } from './OpenAICompatProvider';
import { normalizeTrustedProxyUrl, type TrustedProxy } from './trustedProxy';
import type { ExtendedAIModelInfo, FetchModelsOptions, MessagesEndpoint } from './types';

export const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1';
const CLIENT_IDENTITY = `charcode/${version}`;
const CATALOG_TTL_MS = 5 * 60 * 1000;
const NON_CHAT_MODEL = 'OpenCode Go only supports chat models here. Select a different model in AI Settings.';
const UNAVAILABLE_MODEL = 'The selected model is unavailable in the OpenCode Go catalog. Select a different model in AI Settings.';

interface GoCatalog {
  baseUrl: string;
  apiKey: string;
  proxyToken?: string;
  loadedAt: number;
  excluded: Set<string>;
  models: ExtendedAIModelInfo[];
}

export function isOpenCodeGoBaseUrl(baseUrl: string): boolean {
  return normalizeBaseUrl(baseUrl) === OPENCODE_GO_BASE_URL;
}

// Update these Messages routes as the Go catalog changes.
const MESSAGES_MODEL_PREFIXES = ['claude-'];
const MESSAGES_MODEL_IDS = new Set([
  'minimax-m2.5',
  'minimax-m2.7',
  'minimax-m3',
  'qwen3.6-plus',
  'qwen3.7-max',
  'qwen3.7-plus',
  'qwen3.8-flash',
  'qwen3.8-max',
  'qwen4-max',
]);

export function usesOpenCodeGoMessages(config: AIConfig): boolean {
  if (!isOpenCodeGoBaseUrl(config.baseUrl) || getAIEndpointMode(config) !== 'per-model') return false;
  const modelId = config.modelId.toLowerCase();
  return MESSAGES_MODEL_IDS.has(modelId) ||
    MESSAGES_MODEL_PREFIXES.some((prefix) => modelId.startsWith(prefix));
}

export function normalizeOpenCodeGoProxyUrl(value: string | undefined): string | undefined {
  return normalizeTrustedProxyUrl(value, 'opencode.ai');
}

export function createProviderSessionId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `ses_${hex}`;
}

function sessionHeaders(sessionId?: string): Record<string, string> {
  return {
    'User-Agent': CLIENT_IDENTITY,
    'x-opencode-session': sessionId ?? createProviderSessionId(),
    'x-opencode-client': CLIENT_IDENTITY,
  };
}

export class OpenCodeGoProvider extends OpenAICompatProvider {
  private catalog?: GoCatalog;
  private latestCatalogRequest?: symbol;

  matches(baseUrl: string): boolean {
    return isOpenCodeGoBaseUrl(baseUrl);
  }

  getRequestBaseUrl(config: AIConfig): string {
    const proxy = this.getTrustedProxy(config);
    if (config.openCodeGoProxyUrl?.trim() && !proxy) {
      throw new Error('Enter a valid OpenCode Go proxy URL.');
    }
    return proxy?.baseUrl ?? OPENCODE_GO_BASE_URL;
  }

  getTrustedProxy(config: AIConfig): TrustedProxy | undefined {
    const baseUrl = normalizeOpenCodeGoProxyUrl(config.openCodeGoProxyUrl);
    if (baseUrl) return { baseUrl, token: config.openCodeGoProxyToken?.trim() || undefined };
  }

  getChatHeaders(config: AIConfig, sessionId?: string): Record<string, string> {
    if (typeof window === 'undefined' || this.getRequestBaseUrl(config) !== OPENCODE_GO_BASE_URL) {
      return sessionHeaders(sessionId);
    }
    return { 'User-Agent': CLIENT_IDENTITY };
  }

  protected getModelHeaders(baseUrl: string, options: FetchModelsOptions): Record<string, string> {
    // The public catalog only permits Content-Type and Authorization on browser preflight.
    return typeof window !== 'undefined' && baseUrl === OPENCODE_GO_BASE_URL
      ? {}
      : sessionHeaders(options.sessionId);
  }

  private async loadCatalog(baseUrl: string, apiKey: string, options: FetchModelsOptions): Promise<GoCatalog> {
    const request = Symbol();
    this.latestCatalogRequest = request;
    const rows = await this.fetchCatalog(baseUrl, apiKey, options);
    const excluded = new Set(rows
      .filter(({ type }) => type != null && type !== 'chat')
      .map(({ id }) => id.toLowerCase()));
    const models = rows.filter(({ id }) => !excluded.has(id.toLowerCase())).map(({ id }) => ({ id, name: id }));
    const catalog = {
      baseUrl, apiKey, proxyToken: options.trustedProxy?.token, loadedAt: Date.now(), excluded, models,
    };
    if (this.latestCatalogRequest === request && !options.signal?.aborted) this.catalog = catalog;
    return catalog;
  }

  async fetchModels(baseUrl: string, apiKey: string, options: FetchModelsOptions = {}) {
    return (await this.loadCatalog(baseUrl, apiKey, options)).models;
  }

  private getCachedCatalog(baseUrl: string, apiKey: string, proxyToken?: string): GoCatalog | undefined {
    const catalog = this.catalog;
    if (catalog?.baseUrl === baseUrl && catalog.apiKey === apiKey && catalog.proxyToken === proxyToken &&
        Date.now() - catalog.loadedAt < CATALOG_TTL_MS) {
      return catalog;
    }
  }

  private resolveCatalogModelId(catalog: GoCatalog, modelId: string): string {
    const id = modelId.toLowerCase();
    if (catalog.excluded.has(id)) throw new Error(NON_CHAT_MODEL);
    const model = catalog.models.find((model) => model.id === modelId)
      ?? catalog.models.find((model) => model.id.toLowerCase() === id);
    if (!model) throw new Error(UNAVAILABLE_MODEL);
    return model.id;
  }

  resolveCachedChatModelId(config: AIConfig): string {
    const catalog = this.getCachedCatalog(this.getRequestBaseUrl(config), config.apiKey, this.getTrustedProxy(config)?.token);
    return catalog ? this.resolveCatalogModelId(catalog, config.modelId) : config.modelId;
  }

  async resolveChatModelId(config: AIConfig, options: FetchModelsOptions): Promise<string> {
    const baseUrl = this.getRequestBaseUrl(config);
    let catalog = this.getCachedCatalog(baseUrl, config.apiKey, options.trustedProxy?.token);
    if (!catalog) {
      try {
        catalog = await this.loadCatalog(baseUrl, config.apiKey, options);
      } catch (error) {
        if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
        // Model eligibility is unknown when discovery fails. Let inference report its own result.
        return config.modelId;
      }
    }
    return this.resolveCatalogModelId(catalog, config.modelId);
  }

  getMessagesEndpoint(config: AIConfig): MessagesEndpoint | undefined {
    return usesOpenCodeGoMessages(config) ? { url: `${this.getRequestBaseUrl(config)}/messages` } : undefined;
  }
}
