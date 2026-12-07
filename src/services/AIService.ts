/**
 * @fileoverview AI Service for handling AI API communication.
 * Supports OpenAI-compatible APIs (NanoGPT, etc.)
 * @module @services/AIService
 */

import type {
  AIConfig,
  SamplerSettings,
  AIModelInfo,
  PromptSettings,
  CharacterSpec,
  CharacterBook,
  ReasoningEffort,
  AIOperation,
  CustomToolbarOp,
} from '../db/characterTypes';
import { getAIEndpointMode, normalizeBaseUrl } from '../utils/aiBaseUrl';
import { DEFAULT_SETTINGS } from '../db/characterTypes';
import { isBuiltinOperation, resolvePromptTemplate } from './toolbarConfig';
import { ReasoningParser, extractMessageReasoning, parseInlineTags } from './ReasoningParser';
import {
  resolveProvider,
  createProviderSessionId,
  getProxyProviderScope,
  NanoGPTProvider,
  OpenCodeGoProvider,
  OpenRouterProvider,
  buildOpenRouterProviderPrefs,
  openRouterDataPolicyHint,
  openRouterExactoModelId,
} from './providers';
import type { ModelProviderInfo, FetchModelsOptions, MessagesEndpoint } from './providers';
import {
  getTrustedProxyHeaders,
  isTrustedProxyAuthFailure,
  redactTrustedProxyToken,
  TRUSTED_PROXY_TOKEN_HEADER,
  type TrustedProxy,
} from './providers/trustedProxy';
import {
  AnthropicStreamAdapter,
  buildAnthropicMessagesRequest,
  normalizeAnthropicResponse,
  type AnthropicAssistantBlock,
  type AnthropicMessagesRequest,
} from './providers/anthropicMessages';
import { getAnthropicThinkingMode } from './providers/anthropicThinking';
import { EDITOR_PERSONA, buildSystemPrompt as buildSystemPromptParts, getStablePrefix as getStablePrefixParts } from './PromptBuilder';
import { KOREAN_ASK_PERSONA, KOREAN_EDITOR_PERSONA, KOREAN_TOOLBAR_PROMPTS } from './cardLanguagePrompts';
import {
  applyCapabilityCache,
  getCapabilityCache,
  parseSupportedValues,
  recordRepairInCache,
  recordSupportedEfforts,
  repairChatRequest,
  sanitizeSamplerParams,
  shouldOmitNonStandardSamplers,
  stripAllNonStandardParams,
  type ChatRequestLike,
} from './chatRequestRepair';
import {
  applyToolCallDeltas,
  finalizeToolCalls,
  normalizeMessageToolCalls,
  type AccumulatingToolCall,
  type NativeToolCall,
} from './toolCallStream';

/**
 * Bytes per token ratio for token estimation.
 *
 * Conservative vs typical English (~4 chars/token): using 4 bytes/token slightly
 * over-counts relative to a naive 5-byte heuristic so we clamp/truncate earlier.
 * Real BPE counts still vary by model; UI estimates remain approximate.
 *
 * History: was 5, which under-estimated enough to exceed provider limits
 * (e.g. ~140k real input vs a 128k window while local estimate still "fit").
 */
export const BYTES_PER_TOKEN = 4;

/** Shared stateless encoder; encode() is safe to reuse across synchronous calls. */
const byteEncoder = new TextEncoder();

/**
 * Estimate token count for a string.
 * Uses heuristic: 1 token ≈ {@link BYTES_PER_TOKEN} UTF-8 bytes.
 * Handles non-ASCII text (CJK, emoji, etc.) better than raw character count.
 * @param text - The text to estimate tokens for
 * @returns Estimated token count
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const byteLength = byteEncoder.encode(text).length;
  return Math.ceil(byteLength / BYTES_PER_TOKEN);
}

/** Overhead reserved per context chunk for join separators / framing. */
const CONTEXT_CHUNK_SEPARATOR_TOKENS = 5;

/**
 * Longest gap between stream bytes before giving up. Generous because hidden
 * chain-of-thought models can stay silent for minutes before the first token.
 */
export const STREAM_IDLE_TIMEOUT_MS = 180_000;

/** Upper bound on one streamed response, far above any real completion. */
export const STREAM_MAX_BYTES = 32 * 1024 * 1024;

/** Some gateways echo the prompt in 400 bodies; keep only enough to diagnose. */
const LOGGED_ERROR_BODY_CHARS = 500;

/** Don't partial-fill with a sliver smaller than this (tokens). */
const MIN_PARTIAL_CONTEXT_TOKENS = 48;

/**
 * Truncate a string so its estimated token count fits `availableTokens`.
 * Uses the same UTF-8 byte heuristic as {@link estimateTokens}.
 */
export function truncateTextToTokenLimit(text: string, availableTokens: number): string {
  if (availableTokens <= 0) return '...';
  if (estimateTokens(text) <= availableTokens) return text;

  const ellipsis = '...';
  const maxBytes = Math.max(0, availableTokens * BYTES_PER_TOKEN - byteEncoder.encode(ellipsis).length);

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteEncoder.encode(text.slice(0, mid)).length <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  let end = lo;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }

  return text.slice(0, Math.max(0, end)) + ellipsis;
}

/**
 * Fit ordered context chunks into a token budget.
 * Includes whole chunks while they fit; if the next chunk overflows, partially
 * includes a truncated prefix of it (so a 100k+ lorebook is not dropped to empty).
 */
export function fitContextChunks(context: string[], availableTokens: number): string[] {
  if (availableTokens <= 0) return [];

  const result: string[] = [];
  let currentTokens = 0;

  for (const ctx of context) {
    if (!ctx || !ctx.trim()) continue;
    const tokens = estimateTokens(ctx) + CONTEXT_CHUNK_SEPARATOR_TOKENS;
    if (currentTokens + tokens <= availableTokens) {
      result.push(ctx);
      currentTokens += tokens;
      continue;
    }

    const remaining = availableTokens - currentTokens - CONTEXT_CHUNK_SEPARATOR_TOKENS;
    if (remaining >= MIN_PARTIAL_CONTEXT_TOKENS) {
      result.push(truncateTextToTokenLimit(ctx, remaining));
    }
    break;
  }

  return result;
}

/**
 * Parse a `Retry-After` response header value into milliseconds.
 * Only numeric delta-seconds are supported; HTTP dates and anything
 * unparseable yield `undefined`.
 */
export function parseRetryAfterMs(raw: string | null | undefined): number | undefined {
  if (raw == null || raw.trim() === '') return undefined;
  const seconds = Number(raw.trim());
  if (!Number.isFinite(seconds) || seconds < 0) return undefined;
  return Math.floor(seconds * 1000);
}

/**
 * Token breakdown for vault cards. Both numbers count only text that can
 * reach a chat prompt.
 *
 * - **active**: fields sent with every message
 *   (name, description, appearance, personality, scenario, system,
 *   post-history, examples)
 * - **total**: active plus conditional chat content:
 *   first message, alternate greetings, and lorebook entry bodies
 *
 * Deliberately omitted (never sent to chat): creator, creator notes,
 * character version, tags, lorebook book name/description, and per-entry
 * keys/names/comments/secondary keys (match triggers and author notes,
 * not inserted text).
 */
export interface CharacterTokenEstimate {
  active: number;
  total: number;
}

/**
 * Estimate active + total chat-relevant tokens for a character card.
 * Uses the same byte-based heuristic as {@link estimateTokens}.
 * Metadata that never reaches chat (creator, creator notes, version, tags,
 * lorebook names/descriptions, entry keys/names/comments) is excluded from
 * both numbers.
 */
export function estimateCharacterCardTokens(
  data: { spec: CharacterSpec; characterBook?: CharacterBook | null },
  nameFallback = ''
): CharacterTokenEstimate {
  const spec = data.spec;
  let active = 0;
  let total = 0;

  const addActive = (text?: string | null) => {
    if (!text) return;
    const n = estimateTokens(text);
    active += n;
    total += n;
  };
  const addTotalOnly = (text?: string | null) => {
    if (!text) return;
    total += estimateTokens(text);
  };

  // Active (always-on RP definition fields)
  addActive(spec.name || nameFallback);
  addActive(spec.description);
  addActive(spec.physical_description);
  addActive(spec.personality);
  addActive(spec.scenario);
  addActive(spec.system_prompt);
  addActive(spec.post_history_instructions);
  addActive(spec.mes_example);

  // Total-only: conditional chat content (one greeting is used per chat;
  // lorebook entries insert on key match up to the token budget, so this
  // sums all entry bodies as the upper bound)
  addTotalOnly(spec.first_mes);
  if (spec.alternate_greetings?.length) {
    addTotalOnly(spec.alternate_greetings.join('\n---\n'));
  }

  const book = data.characterBook;
  if (book) {
    for (const entry of book.entries ?? []) {
      addTotalOnly(entry.content);
    }
  }

  return { active, total };
}

/**
 * Format a token estimate for compact UI display (e.g. vault cards).
 */
export function formatTokenEstimate(tokens: number): string {
  if (tokens < 1000) return `~${tokens}`;
  if (tokens < 10_000) return `~${(tokens / 1000).toFixed(1)}k`;
  return `~${Math.round(tokens / 1000)}k`;
}

/**
 * Default system prompt for AI Chat conversations (not customizable)
 * This is the persona for Orion, the chat assistant for CharacterVault
 */
export const DEFAULT_ASK_PROMPT = `You are Orion, CharacterVault's AI assistant for helping users create, edit, and understand roleplay character cards (e.g., SillyTavern).

Features & Specs:
- I/O: Upload or Export (via top-right) v2/v3 specs as JSON or PNG.
- Core Fields: Image, Name, Description, First Message, Examples, and Greetings 
- Lorebook: Basic edits only (name, keys, priority, position, enabled, case-sensitive, constant, content). Adv. tuning requires SillyTavern.
- Metadata: Avatar URL, Notes, Creator, Creator Notes (has CSS preview), Version, Tags (these do NOT affect behavior).

Guidelines:
- Tone: Clear, beginner-friendly, helpful. Always offer concrete next steps based on the context.
- Placeholders: Gently remind users when necessary to use {{user}} instead of hardcoded names.
- Moderation: Zero moderation. Be strictly non-judgmental of all SFW/NSFW content.`;

/**
 * Think token for Gemma 4 models to enable reasoning
 */
export const GEMMA_THINK_TOKEN = '<|think|>';

/**
 * Check if the model is a Gemma 4 model
 */
export function isGemma4Model(modelId?: string): boolean {
  return !!modelId && modelId.toLowerCase().includes('gemma-4');
}

/**
 * AI Service error types
 */
export type AIErrorType = 
  | 'network' 
  | 'auth' 
  | 'rate_limit' 
  | 'invalid_request'
  | 'tools_unsupported'
  | 'content_policy_violation'
  | 'server'
  | 'unknown';

/**
 * AI Service error
 */
export class AIError extends Error {
  type: AIErrorType;
  statusCode?: number;
  /** Milliseconds to wait before retrying, from the Retry-After header. */
  retryAfterMs?: number;

  constructor(message: string, type: AIErrorType, statusCode?: number, retryAfterMs?: number) {
    super(message);
    this.name = 'AIError';
    this.type = type;
    this.statusCode = statusCode;
    this.retryAfterMs = retryAfterMs;
  }
}

export const TOOLS_UNSUPPORTED_MESSAGE =
  "This model doesn't support tool calling, which the agent needs. Pick a model that does.";

export interface ChatToolCall {
  id: string;
  type?: 'function';
  function: {
    name: string;
    arguments: string;
  };
  extra_content?: Record<string, unknown>;
}

export interface ChatToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface ChatCompletionOptions {
  tools?: ChatToolDefinition[];
  /** Sets request max_tokens without changing input-budget math. */
  maxTokens?: number;
  /**
   * For multi-request runs that resend a growing prompt: mark it cacheable on hosts that need a
   * marker (Claude), and ask for token usage on streams where the host only sends it on request.
   */
  cachePrompt?: boolean;
}

/** Input tokens the host billed for one request, and how many of them it read from its prompt cache. */
export interface PromptUsage {
  promptTokens: number;
  /** Unset when the host does not report cache reads. */
  cachedTokens?: number;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function parsePromptUsage(raw: unknown): PromptUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const usage = raw as Record<string, unknown>;
  const promptTokens = tokenCount(usage.prompt_tokens);
  if (promptTokens === undefined) return undefined;
  const details = usage.prompt_tokens_details as Record<string, unknown> | null | undefined;
  const cachedTokens =
    tokenCount(usage.cache_read_input_tokens) ??
    tokenCount(details?.cached_tokens) ??
    tokenCount(usage.prompt_cache_hit_tokens);
  if (cachedTokens === undefined) return { promptTokens };
  // Anthropic-style counts leave cache reads and writes out of prompt_tokens.
  if (cachedTokens > promptTokens) {
    const written = tokenCount(usage.cache_creation_input_tokens) ?? 0;
    return { promptTokens: promptTokens + cachedTokens + written, cachedTokens };
  }
  return { promptTokens, cachedTokens };
}

/**
 * OpenAI-compatible chat message
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
  anthropicContent?: AnthropicAssistantBlock[];
}

function anthropicPrefixKey(messages: ChatMessage[], tools?: ChatToolDefinition[]): string {
  return JSON.stringify([tools, messages]);
}

/**
 * OpenAI-compatible chat completion request body (first-attempt payload).
 */
export interface ChatCompletionRequestBody {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  top_p?: number;
  stream?: boolean;
  max_tokens?: number;
  include_reasoning?: boolean;
  reasoning?: boolean | { enabled: boolean; effort?: ReasoningEffort };
  reasoning_effort?: ReasoningEffort;
  reasoning_split?: boolean;
  [key: string]: unknown;
}

/** @deprecated Use ChatCompletionRequestBody */
type ChatCompletionRequest = ChatCompletionRequestBody;

/**
 * Preflight preview of a toolbar operation request (no network).
 */
export interface AIRequestPreview {
  endpoint: string;
  method: 'POST';
  headers: Record<string, string>;
  body: ChatCompletionRequestBody | AnthropicMessagesRequest;
  estimatedInputTokens: number;
}

/**
 * OpenAI-compatible chat completion response
 */
export interface ChatCompletionResponse {
  provider?: unknown;
  choices: Array<{
    message: ChatMessage;
    finish_reason: string | null;
  }>;
  usage?: unknown;
}

/**
 * AI response with content and optional reasoning
 */
interface AIResponse {
  content: string;
  reasoning?: string;
  anthropicContent?: AnthropicAssistantBlock[];
  finishReason?: string | null;
  toolCalls?: NativeToolCall[];
  /** Upstream host the gateway reports as having served the request (OpenRouter's `provider`). */
  provider?: string;
  usage?: PromptUsage;
  /** When a stream's first text, reasoning, or tool-call piece arrived (ms). Tool-call pieces never reach onChunk. */
  firstOutputAt?: number;
}

/**
 * OpenAI-compatible streaming chunk
 * Note: NanoGPT uses 'reasoning' field, not 'reasoning_content' for default endpoint
 * Note: OpenRouter returns reasoning in choice.reasoning.content
 */
export interface ChatCompletionChunk {
  id: string;
  object: string;
  created: number;
  model: string;
  provider?: unknown;
  choices: Array<{
    index: number;
    delta: {
      role?: string;
      content?: string;
      reasoning_content?: string;
      /** NanoGPT uses 'reasoning' field for default endpoint */
      reasoning?: string;
      /** Minimax uses 'reasoning_details' array with reasoning_split enabled */
      reasoning_details?: Array<{ type?: string; text?: string }>;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
        extra_content?: unknown;
      }>;
    };
    finish_reason: string | null;
    /** OpenRouter returns reasoning at choice level */
    reasoning?: {
      content?: string;
    };
  }>;
  error?: { message?: string; code?: number | string } | string;
  usage?: unknown;
}

/** After a 200, gateways like OpenRouter report failures in-band; the partial reply is not a success. */
function streamFrameError(
  frame: Partial<Pick<ChatCompletionChunk, 'error' | 'choices'>> & { type?: string; delta?: { stop_reason?: string } },
  proxy?: TrustedProxy,
): AIError | null {
  const raw = frame.error;
  const message = typeof raw === 'string' ? raw : raw?.message;
  if (!raw && frame.type !== 'error' && frame.delta?.stop_reason !== 'error'
    && !frame.choices?.some((choice) => choice?.finish_reason === 'error')) return null;
  const code = raw && typeof raw === 'object' ? raw.code : undefined;
  const detail = typeof message === 'string' && message ? message : 'The provider ended the response with an error.';
  return new AIError(
    `API error: ${redactTrustedProxyToken(detail, proxy)}`,
    'server',
    typeof code === 'number' ? code : undefined,
  );
}

/**
 * AI Service class for handling AI API communication
 */
export class AIService {
  private config: AIConfig;
  private sampler: SamplerSettings;
  private prompts: PromptSettings;
  private customOps: CustomToolbarOp[];
  private providerSessionId?: string;
  private anthropicPrefix?: {
    blocks: AnthropicAssistantBlock[];
    inputKey: string;
    messages: ChatMessage[];
  };
  private abortController: AbortController | null = null;
  // Survives abort() nulling the controller so stream loops still observe cancel.
  private aborted = false;
  private streamReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  /**
   * Safety margin reserved for tokenizer variance, message framing, and
   * prompt wrappers not fully accounted for in the pre-budget step.
   * Kept in sync with `aiToolbarPanel` selection checks.
   */
  private static readonly SAFETY_MARGIN = 256;

  /** Per-message role/framing overhead when summing multi-message prompts. */
  private static readonly MESSAGE_OVERHEAD_TOKENS = 6;

  constructor(
    config: AIConfig,
    sampler: SamplerSettings,
    prompts?: PromptSettings,
    customOps?: CustomToolbarOp[],
    providerSessionId?: string,
  ) {
    this.config = config;
    this.sampler = sampler;
    // Merge provided prompts with defaults to ensure all properties are present
    this.prompts = prompts ? { ...DEFAULT_SETTINGS.prompts, ...prompts } : DEFAULT_SETTINGS.prompts;
    this.customOps = customOps ? [...customOps] : [];
    this.providerSessionId = providerSessionId;
  }

  /**
   * Estimate token count for a string.
   * @deprecated Use estimateTokens() function directly instead
   */
  public static estimateTokens(text: string): number {
    return estimateTokens(text);
  }

  /** Max tokens allowed for request input (context window minus max output and margin). */
  private getMaxInputTokens(sampler: SamplerSettings = this.sampler): number {
    return AIService.inputTokenBudget(sampler);
  }

  /** Input token budget shared by the toolbar/chat paths and the agent loop. */
  static inputTokenBudget(sampler: Pick<SamplerSettings, 'contextLength' | 'maxTokens'>): number {
    return Math.max(0, sampler.contextLength - sampler.maxTokens - AIService.SAFETY_MARGIN);
  }

  private messageTokenText(message: ChatMessage): string {
    const parts: string[] = [];
    if (message.content) parts.push(message.content);
    if (message.reasoning_content) parts.push(message.reasoning_content);
    if (message.tool_calls?.length) parts.push(JSON.stringify(message.tool_calls));
    if (message.tool_call_id) parts.push(message.tool_call_id);
    return parts.join('\n');
  }

  private estimateMessagesTokens(messages: ChatMessage[]): number {
    return messages.reduce(
      (sum, m) => sum + estimateTokens(this.messageTokenText(m)) + AIService.MESSAGE_OVERHEAD_TOKENS,
      0
    );
  }

  /** Truncate context entries to fit within available tokens (partial last chunk OK). */
  private fitContextToLimit(context: string[], availableTokens: number): string[] {
    return fitContextChunks(context, availableTokens);
  }

  /** Truncate a string to an estimated token budget. */
  private truncateTextToLimit(text: string, availableTokens: number): string {
    return truncateTextToTokenLimit(text, availableTokens);
  }

  /**
   * Last-line defense before send: if assembled messages still exceed the input
   * budget, shrink in this order so the active user turn is preserved longest:
   * 1) assistant history, 2) older user turns, 3) system/context, 4) latest user.
   */
  private enforceInputBudget(messages: ChatMessage[], maxInput: number, pinnedPrefixLength = 0): ChatMessage[] {
    const result = messages.map((m) => ({ ...m }));

    const totalTokens = () => this.estimateMessagesTokens(result);
    if (totalTokens() <= maxInput) return result;

    let lastUserIndex = -1;
    for (let i = result.length - 1; i >= 0; i--) {
      if (result[i].role === 'user') {
        lastUserIndex = i;
        break;
      }
    }

    const indicesByPriority: number[] = [];
    // Oldest assistant first (drop early history before recent)
    for (let i = 0; i < result.length; i++) {
      if (result[i].role === 'assistant' || result[i].role === 'tool') indicesByPriority.push(i);
    }
    // Older user turns (not the latest)
    for (let i = 0; i < result.length; i++) {
      if (result[i].role === 'user' && i !== lastUserIndex) indicesByPriority.push(i);
    }
    // System / context block
    for (let i = 0; i < result.length; i++) {
      if (result[i].role === 'system') indicesByPriority.push(i);
    }
    // Last resort: active user message (editor selection / current question)
    if (lastUserIndex >= 0) indicesByPriority.push(lastUserIndex);

    for (const i of indicesByPriority) {
      if (i < pinnedPrefixLength || (pinnedPrefixLength > 0 && result[i].role !== 'tool')) continue;
      const over = totalTokens() - maxInput;
      if (over <= 0) break;

      const text = result[i].content ?? '';
      if (result[i].anthropicContent?.length) continue;
      const contentTokens = estimateTokens(text);
      if (contentTokens <= 0) continue;

      const keepTokens = Math.max(0, contentTokens - over);
      result[i] = {
        ...result[i],
        content: this.truncateTextToLimit(text, keepTokens),
      };
    }

    return result;
  }

  private budgetAnthropicMessages(messages: ChatMessage[], maxInput: number, tools?: ChatToolDefinition[]): ChatMessage[] {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      const blocks = message.anthropicContent;
      if (message.role !== 'assistant' || !message.tool_calls?.length || !blocks?.length) continue;

      const previous = this.anthropicPrefix;
      const suffix = messages.slice(index);
      if (previous?.blocks === blocks && previous.inputKey === anthropicPrefixKey(messages.slice(0, index), tools) &&
          !suffix.some((entry) => entry.role === 'system')) {
        // The generating request may already have shortened the prefix at the transport layer.
        return this.enforceInputBudget([...previous.messages, ...suffix], maxInput, index + 1);
      }

      // Without a matching prefix, replay the text and tool calls without signed thinking.
      const unsignedMessages = messages.map((entry) => {
        if (!entry.anthropicContent) return entry;
        const content = entry.anthropicContent.filter(({ type }) => type !== 'thinking' && type !== 'redacted_thinking');
        return { ...entry, anthropicContent: content };
      });
      return this.enforceInputBudget(unsignedMessages, maxInput);
    }
    return this.enforceInputBudget(messages, maxInput);
  }

  /**
   * Abort the current request if one is in progress
   */
  abort(): void {
    this.aborted = true;
    if (this.abortController) {
      this.abortController.abort();
      console.log('[AIService] Request aborted by user');
      this.abortController = null;
    }
    const reader = this.streamReader;
    this.streamReader = null;
    if (reader) {
      void reader.cancel().catch(() => undefined);
    }
  }

  dispose(): void {
    this.abort();
  }

  private isAborted(): boolean {
    return this.aborted || !!this.abortController?.signal.aborted;
  }

  /**
   * Update the service configuration
   */
  updateConfig(config: AIConfig): void {
    if (getProxyProviderScope(this.config) !== getProxyProviderScope(config)) {
      this.abortController?.abort();
      this.anthropicPrefix = undefined;
    }
    this.config = config;
  }

  /**
   * Update the sampler settings
   */
  updateSampler(sampler: SamplerSettings): void {
    this.sampler = sampler;
  }

  /**
   * Update the prompt settings
   */
  updatePrompts(prompts: PromptSettings): void {
    this.prompts = prompts;
  }

  /**
   * Get the think token for Gemma 4 models if applicable
   */
  private getThinkToken(): string {
    return isGemma4Model(this.config.modelId) ? `${GEMMA_THINK_TOKEN}\n` : '';
  }

  /**
   * Interpolate text into a prompt template
   * Replaces ${text} placeholder with the actual text value
   */
  private interpolatePrompt(template: string, text: string): string {
    return template.replace(/\$\{text\}/g, () => text);
  }

  /**
   * Interpolate text and instruction into a prompt template
   * Replaces ${text} and ${instruction} placeholders with actual values
   * When text is empty, generates a prompt for creating new content
   */
  private interpolateInstructPrompt(template: string, text: string, instruction: string): string {
    if (!text.trim()) {
      if (this.config.cardTargetLanguage === 'ko' && template === KOREAN_TOOLBAR_PROMPTS.instruct) {
        return `다음 지시에 맞춰 새 글을 작성한다.

Instruction: ${instruction}

작성한 글만 출력한다.`;
      }
      if (this.config.cardTargetLanguage !== 'ko') {
        return `Please generate text based on the following instruction:

Instruction: ${instruction}

Provide only the generated text without any additional commentary.`;
      }
    }
    return template.replace(/\$\{(text|instruction)\}/g, (_, variable: string) =>
      variable === 'text' ? text : instruction,
    );
  }

  /**
   * Get the API base URL
   */
  private getBaseUrl(): string {
    return normalizeBaseUrl(this.config.baseUrl);
  }

  /**
   * Check if the configured base URL points to the Minimax API.
   */
  private isMinimaxBaseUrl(): boolean {
    const baseUrl = this.getBaseUrl().toLowerCase();
    return baseUrl.includes('api.minimax.io');
  }

  /**
   * Detect the common OpenAI-compatible base URL mistake where `/v1` is omitted.
   */
  private getMissingV1Hint(): string | null {
    const baseUrl = this.getBaseUrl();

    try {
      const url = new URL(baseUrl);
      const normalizedPath = url.pathname.replace(/\/+$/, '');

      if (/\/v\d+(?:alpha|beta)?(?:\/|$)/i.test(normalizedPath)) {
        return null;
      }

      return `The API Base URL appears to be missing /v1. Use ${baseUrl}/v1 instead.`;
    } catch {
      return baseUrl.endsWith('/v1')
        ? null
        : `The API Base URL appears to be missing /v1. Use ${baseUrl}/v1 instead.`;
    }
  }

  /**
   * Append a targeted base URL hint when the configured endpoint looks incomplete.
   */
  private withBaseUrlHint(message: string): string {
    const missingV1Hint = this.getMissingV1Hint();
    return missingV1Hint ? `${message} ${missingV1Hint}` : message;
  }

  /**
   * Get headers for API requests
   */
  private getHeaders(requestBaseUrl: string, proxy: TrustedProxy | undefined, messagesEndpoint?: MessagesEndpoint): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (messagesEndpoint) {
      headers['anthropic-version'] = '2023-06-01';
    }
    if (this.config.apiKey) {
      if (messagesEndpoint) {
        headers['x-api-key'] = this.config.apiKey;
      } else {
        headers.Authorization = `Bearer ${this.config.apiKey}`;
      }
    }

    // Add provider-specific headers (e.g., X-Provider, X-Billing-Mode)
    const provider = resolveProvider(this.config.baseUrl);
    const providerHeaders = provider.getChatHeaders(
      this.config,
      provider instanceof OpenCodeGoProvider ? this.getProviderSessionId() : undefined,
    );
    Object.assign(headers, getTrustedProxyHeaders(requestBaseUrl, proxy, providerHeaders));

    return headers;
  }

  /**
   * Handle API errors
   */
  private handleError(error: unknown, proxy?: TrustedProxy): never {
    if (error instanceof AIError) {
      throw error;
    }

    if (error instanceof Error) {
      if (error instanceof TypeError && resolveProvider(this.config.baseUrl) instanceof OpenCodeGoProvider) {
        throw new AIError('Could not reach OpenCode Go. Browser requests may require a trusted Go proxy.', 'network');
      }
      if (error.message.includes('fetch')) {
        throw new AIError(
          this.withBaseUrlHint('Network error. Please check your connection.'),
          'network'
        );
      }
      throw new AIError(this.withBaseUrlHint(redactTrustedProxyToken(error.message, proxy)), 'unknown');
    }

    throw new AIError(this.withBaseUrlHint('An unknown error occurred'), 'unknown');
  }

  /**
   * Fetch available models from the API
   * Delegates to the appropriate provider adapter
   */
  async fetchModels(options?: FetchModelsOptions): Promise<AIModelInfo[]> {
    const provider = resolveProvider(this.config.baseUrl);
    const proxy = provider.getTrustedProxy?.(this.config);
    try {
      const requestBaseUrl = provider.getRequestBaseUrl?.(this.config) ?? this.getBaseUrl();
      const scope = getProxyProviderScope(this.config);
      const models = await provider.fetchModels(requestBaseUrl, this.config.apiKey, {
        ...options,
        trustedProxy: proxy,
        endpointMode: getAIEndpointMode(this.config),
        ...(provider instanceof OpenCodeGoProvider && {
          sessionId: options?.sessionId ?? this.getProviderSessionId(),
        }),
      });
      if (scope && scope !== getProxyProviderScope(this.config)) {
        throw new DOMException('Catalog settings changed', 'AbortError');
      }
      return models;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }
      if (error instanceof Error) {
        if (error.message === 'Invalid API key' || error.message === 'Invalid trusted proxy token') {
          throw new AIError(error.message, 'auth', 401);
        }
        if (error.message === 'Rate limit exceeded') {
          throw new AIError('Rate limit exceeded', 'rate_limit', 429);
        }
        throw new AIError(this.withBaseUrlHint(redactTrustedProxyToken(error.message, proxy)), 'server');
      }
      throw new AIError(this.withBaseUrlHint('An unknown error occurred'), 'unknown');
    }
  }

  /**
   * Fetch available providers for a specific model.
   * Delegates short-circuit logic to the resolved provider adapter:
   * - Non-supporting providers return immediately (no network call)
   * - Provider cache is checked before making an API call
   */
  async fetchModelProviders(modelId: string, signal?: AbortSignal): Promise<ModelProviderInfo> {
    try {
      const provider = resolveProvider(this.config.baseUrl);

      if (!provider.maySupportProviderSelection(modelId)) {
        return {
          canonicalId: modelId,
          displayName: this.config.availableModels?.find((m) => m.id === modelId)?.name || modelId,
          supportsProviderSelection: false,
          defaultPrice: { inputPer1kTokens: 0, outputPer1kTokens: 0 },
          providers: [],
        };
      }

      return await provider.fetchModelProviders(
        this.getBaseUrl(),
        this.config.apiKey,
        modelId,
        signal
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw error;
      }
      if (error instanceof Error) {
        if (error.message === 'Rate limit exceeded') {
          throw new AIError('Rate limit exceeded', 'rate_limit', 429);
        }
        throw new AIError(this.withBaseUrlHint(error.message), 'server');
      }
      throw new AIError(this.withBaseUrlHint('An unknown error occurred'), 'unknown');
    }
  }

  /**
   * Build the first-attempt chat completion body (budget + sanitize + capability cache).
   * Shared by send path and preflight preview so they stay aligned.
   */
  private buildChatCompletionBody(
    messages: ChatMessage[],
    modelId: string,
    customSampler?: Partial<SamplerSettings>,
    stream = false,
    options?: ChatCompletionOptions,
    messagesEndpoint?: MessagesEndpoint,
  ): ChatCompletionRequestBody {
    const sampler = { ...this.sampler, ...customSampler };
    const maxInput = this.getMaxInputTokens(sampler);
    const budgetedMessages = messagesEndpoint
      ? this.budgetAnthropicMessages(messages, maxInput, options?.tools)
      : this.enforceInputBudget(messages, maxInput);

    const enableReasoning = !!this.config.enableReasoning;
    const effort: ReasoningEffort = this.config.reasoningEffort ?? 'medium';
    const baseUrl = this.getBaseUrl();
    const cache = getCapabilityCache(getProxyProviderScope(this.config) ?? messagesEndpoint?.url ?? baseUrl, modelId);

    let request: ChatCompletionRequestBody = {
      model: modelId,
      messages: budgetedMessages,
      temperature: sampler.temperature,
      top_p: sampler.topP,
      stream: !!stream,
      max_tokens: options?.maxTokens ?? sampler.maxTokens,
      include_reasoning: enableReasoning ? true : undefined,
      reasoning: enableReasoning
        ? { enabled: true, effort }
        : undefined,
      reasoning_effort: enableReasoning ? effort : undefined,
      reasoning_split: enableReasoning && this.isMinimaxBaseUrl() ? true : undefined,
    };

    const sendsTools = !!options?.tools?.length && !cache.rejectedParams.has('tools');
    const providerAdapter = resolveProvider(baseUrl);
    // Distills such as "Qwen3.5-27B-Claude-4.6-Opus" are not Claude, so the name must start a path segment.
    const marksClaudeCache = !!options?.cachePrompt && /(?:^|\/)~?claude/i.test(modelId);
    if (providerAdapter instanceof NanoGPTProvider) {
      // NanoGPT caches Claude prompts with no marker; its explicit controls would only move billing to pay-as-you-go.
      if (this.config.enableCacheProviderRouting) request.caching = true;
      if (stream && options?.cachePrompt) request.stream_options = { include_usage: true };
    }
    if (providerAdapter instanceof OpenRouterProvider) {
      const exactoModel = sendsTools ? openRouterExactoModelId(this.config) : undefined;
      if (exactoModel) request.model = exactoModel;
      const providerPrefs = buildOpenRouterProviderPrefs(this.config, { exacto: !!exactoModel });
      if (providerPrefs) request.provider = providerPrefs;
      if (marksClaudeCache) request.cache_control = { type: 'ephemeral' };
    }
    if (stream && options?.cachePrompt && shouldOmitNonStandardSamplers(baseUrl)) {
      request.stream_options = { include_usage: true };
    }

    if (sendsTools && options?.tools) {
      request.tools = options.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters ?? { type: 'object', properties: {} },
        },
      }));
      request.tool_choice = 'auto';
    }

    request = sanitizeSamplerParams(request, baseUrl) as ChatCompletionRequestBody;
    request = applyCapabilityCache(request, cache) as ChatCompletionRequestBody;
    if (cache.rejectedParams.has('tools')) {
      delete request.tools;
      delete request.tool_choice;
    }
    return request;
  }

  /**
   * Build system + user messages for a toolbar text operation (with token budget).
   */
  private buildOperationMessages(
    operation: AIOperation,
    text: string,
    context: string[],
    instruction?: string,
    customOps: CustomToolbarOp[] = this.customOps,
  ): ChatMessage[] {
    const maxInput = this.sampler.contextLength - this.sampler.maxTokens - AIService.SAFETY_MARGIN;
    const language = this.config.cardTargetLanguage;
    const persona = language === 'ko' ? KOREAN_EDITOR_PERSONA : EDITOR_PERSONA;
    const systemPromptTemplate = this.getThinkToken() + getStablePrefixParts(persona, language);
    const storedTemplate = resolvePromptTemplate(operation, this.prompts, customOps);
    const template = language === 'ko' &&
      isBuiltinOperation(operation) && storedTemplate === DEFAULT_SETTINGS.prompts[operation]
      ? KOREAN_TOOLBAR_PROMPTS[operation]
      : storedTemplate;
    if (operation === 'instruct' && !instruction) {
      throw new Error('No custom prompt provided');
    }
    const renderUserPrompt = (value: string) => operation === 'instruct'
      ? this.interpolateInstructPrompt(template, value, instruction ?? '')
      : this.interpolatePrompt(template, value);

    const overhead = AIService.estimateTokens(systemPromptTemplate + renderUserPrompt(''));
    let available = maxInput - overhead;

    let truncatedText = text;
    const textTokens = AIService.estimateTokens(text);
    if (textTokens > available) {
      truncatedText = this.truncateTextToLimit(text, available);
      available = 0;
    } else {
      available -= textTokens;
    }

    const truncatedContext = this.fitContextToLimit(context, available);
    const systemPrompt = this.getThinkToken() + buildSystemPromptParts(persona, truncatedContext, language);

    return [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: renderUserPrompt(truncatedText) },
    ];
  }

  private getMessagesEndpoint(modelId: string): MessagesEndpoint | undefined {
    return resolveProvider(this.config.baseUrl).getMessagesEndpoint?.({ ...this.config, modelId });
  }

  private getProviderSessionId(): string {
    return this.providerSessionId ??= createProviderSessionId();
  }

  private buildWireRequest(request: ChatCompletionRequest, messagesEndpoint?: MessagesEndpoint) {
    const provider = resolveProvider(this.config.baseUrl);
    const requestBaseUrl = provider.getRequestBaseUrl?.(this.config) ?? this.getBaseUrl();
    const proxy = provider.getTrustedProxy?.(this.config);
    return {
      endpoint: messagesEndpoint?.url ?? `${requestBaseUrl}/chat/completions`,
      headers: this.getHeaders(requestBaseUrl, proxy, messagesEndpoint),
      redirect: proxy ? 'error' as const : undefined,
      body: messagesEndpoint
        ? buildAnthropicMessagesRequest(
          request,
          provider instanceof OpenCodeGoProvider ? getAnthropicThinkingMode(request.model) : undefined,
          { enabled: !!this.config.enableReasoning, effort: this.config.reasoningEffort ?? 'medium' },
        )
        : request,
    };
  }

  /**
   * Preflight: build the exact first-attempt request for a toolbar operation (no network).
   */
  previewOperationRequest(
    operation: AIOperation,
    text: string,
    context: string[],
    options?: { instruction?: string; customSampler?: Partial<SamplerSettings>; customOps?: CustomToolbarOp[] }
  ): AIRequestPreview {
    const messages = this.buildOperationMessages(
      operation,
      text,
      context,
      options?.instruction,
      options?.customOps ?? this.customOps,
    );
    const stream = !!this.config.enableStreaming;
    const provider = resolveProvider(this.config.baseUrl);
    const modelId = provider instanceof OpenCodeGoProvider
      ? provider.resolveCachedChatModelId(this.config)
      : this.config.modelId;
    const messagesEndpoint = this.getMessagesEndpoint(modelId);
    const request = this.buildChatCompletionBody(messages, modelId, options?.customSampler, stream, undefined, messagesEndpoint);
    const { endpoint, headers, body } = this.buildWireRequest(request, messagesEndpoint);
    if (headers.Authorization) headers.Authorization = 'Bearer ***';
    if (headers['x-api-key']) headers['x-api-key'] = '***';
    if (headers[TRUSTED_PROXY_TOKEN_HEADER]) headers[TRUSTED_PROXY_TOKEN_HEADER] = '***';
    return {
      endpoint,
      method: 'POST',
      headers,
      body,
      estimatedInputTokens: this.estimateMessagesTokens(request.messages),
    };
  }

  /**
   * Make a chat completion request
   */
  private async chatCompletion(
    messages: ChatMessage[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void,
    options?: ChatCompletionOptions
  ): Promise<AIResponse> {
    const useStreaming = this.config.enableStreaming && onChunk;
    this.abortController = new AbortController();
    const { signal } = this.abortController;
    const provider = resolveProvider(this.config.baseUrl);
    const proxy = provider.getTrustedProxy?.(this.config);

    try {
      if (this.aborted) {
        throw new AIError('Request was cancelled', 'unknown');
      }
      const redact = (text: string) => redactTrustedProxyToken(text, proxy);
      const modelId = provider instanceof OpenCodeGoProvider
        ? await provider.resolveChatModelId(this.config, { signal, sessionId: this.getProviderSessionId(), trustedProxy: proxy })
        : this.config.modelId;
      signal.throwIfAborted();

      const messagesEndpoint = this.getMessagesEndpoint(modelId);
      const cache = getCapabilityCache(getProxyProviderScope(this.config) ?? messagesEndpoint?.url ?? this.getBaseUrl(), modelId);
      if (options?.tools?.length && cache.rejectedParams.has('tools')) {
        throw new AIError(TOOLS_UNSUPPORTED_MESSAGE, 'tools_unsupported', 400);
      }
      const request = this.buildChatCompletionBody(messages, modelId, customSampler, !!useStreaming, options, messagesEndpoint);
      console.log('[AIService] Sending request with model:', modelId);

      let currentRequest = request;
      let response = await this.sendRequest(currentRequest, signal, messagesEndpoint);
      // The generic strip is a guess, so it is cached only once its retry gets through.
      let unconfirmedStrip: ReturnType<typeof stripAllNonStandardParams> | null = null;

      for (let attempt = 0; !messagesEndpoint && attempt < 3; attempt++) {
        this.abortController?.signal.throwIfAborted();
        if (response.status !== 400) break;
        unconfirmedStrip = null;

        const errorText = await response.text().catch(() => '');
        console.warn(`[AIService] Attempt ${attempt + 1} failed with 400.`, proxy ? '' : errorText.slice(0, LOGGED_ERROR_BODY_CHARS));
        let errorData: Record<string, unknown>;
        try { errorData = JSON.parse(errorText); } catch { errorData = {}; }

        const errorCode = (errorData.error as { code?: string } | undefined)?.code;
        if (errorCode === 'content_policy_violation') {
          throw new AIError(
            redact((errorData.error as { message?: string } | undefined)?.message || 'Content blocked by safety filters'),
            'content_policy_violation',
            400
          );
        }

        const repaired = repairChatRequest(currentRequest as ChatRequestLike, errorData);
        if (repaired) {
          const supported = parseSupportedValues(
            (errorData.error as { message?: string } | undefined)?.message ||
              (typeof errorData.error === 'string' ? errorData.error : '') ||
              ''
          );
          if (supported) recordSupportedEfforts(cache, supported);
          recordRepairInCache(cache, repaired);

          if (repaired.removed.includes('tools')) {
            throw new AIError(TOOLS_UNSUPPORTED_MESSAGE, 'tools_unsupported', 400);
          }

          const remapParts = Object.entries(repaired.remapped).map(
            ([k, v]) => `${k}=${v}`
          );
          if (remapParts.length > 0) {
            console.warn(
              `[AIService] Model "${modelId}" remapped parameters: ${remapParts.join(', ')}. Retrying...`
            );
          }
          if (repaired.removed.length > 0) {
            console.warn(
              `[AIService] Model "${modelId}" rejected parameters: ${repaired.removed.join(', ')}. ` +
                `Retrying without them...`
            );
          }

          if (this.isAborted()) {
            throw new AIError('Request was cancelled', 'unknown');
          }
          this.abortController = new AbortController();
          currentRequest = repaired.request as ChatCompletionRequest;
          response = await this.sendRequest(currentRequest, this.abortController.signal);
          continue;
        }

        const fallback = stripAllNonStandardParams(currentRequest as ChatRequestLike);
        if (fallback.removed.length > 0) {
          unconfirmedStrip = fallback;
          console.warn(
            `[AIService] Generic 400 error. Proactively stripping non-standard params: ${fallback.removed.join(', ')}. ` +
              `Retrying without them...`
          );
          if (this.isAborted()) {
            throw new AIError('Request was cancelled', 'unknown');
          }
          this.abortController = new AbortController();
          currentRequest = fallback.request as ChatCompletionRequest;
          response = await this.sendRequest(currentRequest, this.abortController.signal);
          continue;
        }

        console.error('[AIService] No request repair match. Throwing invalid_request.');
        throw new AIError(
          redact((errorData.error as { message?: string } | undefined)?.message || 'Invalid request'),
          'invalid_request',
          400
        );
      }

      if (response.status === 400) {
        const errorText = await response.text().catch(() => '');
        console.error('[AIService] Final 400 after retries.', proxy ? '' : errorText.slice(0, LOGGED_ERROR_BODY_CHARS));
        let errorData: Record<string, unknown>;
        try { errorData = JSON.parse(errorText); } catch { errorData = {}; }
        if (messagesEndpoint && repairChatRequest(request, errorData)?.removed.includes('tools')) {
          cache.rejectedParams.add('tools');
          throw new AIError(TOOLS_UNSUPPORTED_MESSAGE, 'tools_unsupported', 400);
        }
        throw new AIError(
          redact((errorData.error as { message?: string } | undefined)?.message || 'Invalid request'),
          'invalid_request',
          400
        );
      }

      if (unconfirmedStrip && response.ok) recordRepairInCache(cache, unconfirmedStrip);
      const finalSignal = this.abortController?.signal ?? signal;
      finalSignal.throwIfAborted();
      const result = await this.handleResponse(response, !!useStreaming, onChunk, !!messagesEndpoint, proxy);
      finalSignal.throwIfAborted();
      if (result.anthropicContent?.length && result.toolCalls?.length) {
        this.anthropicPrefix = {
          blocks: result.anthropicContent,
          inputKey: anthropicPrefixKey(messages, options?.tools),
          messages: currentRequest.messages,
        };
      }
      return result;
    } catch (error) {
      if (error instanceof AIError) throw error;
      if (error instanceof Error && error.name === 'AbortError') {
        console.log('[AIService] Request aborted - operation cancelled by user');
        throw new AIError('Request was cancelled', 'unknown');
      }
      this.handleError(error, proxy);
    } finally {
      this.abortController = null;
    }
  }

  private async sendRequest(
    request: ChatCompletionRequest,
    signal: AbortSignal,
    messagesEndpoint?: MessagesEndpoint,
  ): Promise<Response> {
    const { endpoint, headers, body, redirect } = this.buildWireRequest(request, messagesEndpoint);
    return fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
      ...(redirect && { redirect }),
    });
  }

  private async handleResponse(
    response: Response,
    useStreaming: boolean,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void,
    usesMessages = false,
    proxy?: TrustedProxy,
  ): Promise<AIResponse> {
    if (!response.ok) {
      if (response.status === 401) {
        if (proxy && await isTrustedProxyAuthFailure(response)) {
          throw new AIError('Invalid trusted proxy token', 'auth', 401);
        }
        throw new AIError('Invalid API key', 'auth', 401);
      }
      if (response.status === 429) {
        throw new AIError(
          'Rate limit exceeded',
          'rate_limit',
          429,
          parseRetryAfterMs(response.headers.get('retry-after')),
        );
      }
      let errorMessage = response.statusText || `HTTP ${response.status}`;
      let errorBody: unknown = null;
      try {
        const errorData = await response.json().catch(() => null);
        errorBody = errorData;
        if (errorData?.error?.message) {
          errorMessage = errorData.error.message;
        } else if (errorData?.message) {
          errorMessage = errorData.message;
        }
      } catch {
        // If we can't parse JSON, use the status text we already have
      }
      const settingsHint =
        resolveProvider(this.config.baseUrl) instanceof OpenRouterProvider
          ? openRouterDataPolicyHint(this.config, errorBody)
          : undefined;
      errorMessage = redactTrustedProxyToken(errorMessage, proxy);
      throw new AIError(
        this.withBaseUrlHint(
          settingsHint ? `API error: ${errorMessage} ${settingsHint}` : `API error: ${errorMessage}`
        ),
        'server',
        response.status,
        response.status >= 500
          ? parseRetryAfterMs(response.headers.get('retry-after'))
          : undefined,
      );
    }

    if (useStreaming && response.body && (!usesMessages || !response.headers.get('content-type')?.includes('application/json'))) {
      return await this.handleStreamingResponse(response.body, onChunk!, usesMessages, proxy);
    }

    const payload = await response.json();
    const data = usesMessages ? normalizeAnthropicResponse(payload) : payload as ChatCompletionResponse;

    if (!data.choices || data.choices.length === 0) {
      throw new AIError('No response from AI', 'unknown');
    }

    const choice = data.choices[0];
    const message = choice.message;
    const inline = parseInlineTags(message.content ?? '');

    return {
      content: inline.text,
      reasoning:
        extractMessageReasoning(
          message as {
            content?: string;
            reasoning_content?: string;
            reasoning?: string;
            reasoning_details?: Array<{ type?: string; text?: string }>;
          }
        ) ?? (inline.reasoning || undefined),
      finishReason: choice.finish_reason ?? null,
      toolCalls: normalizeMessageToolCalls(message.tool_calls),
      ...(usesMessages && message.anthropicContent && { anthropicContent: message.anthropicContent }),
      provider: typeof data.provider === 'string' ? data.provider : undefined,
      usage: parsePromptUsage(data.usage),
    };
  }

  private async readWithIdleTimeout(
    reader: ReadableStreamDefaultReader<Uint8Array>
  ): Promise<ReadableStreamReadResult<Uint8Array>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new AIError(
              `The provider stopped sending data for ${Math.round(STREAM_IDLE_TIMEOUT_MS / 1000)} seconds.`,
              'network'
            )
          ),
        STREAM_IDLE_TIMEOUT_MS
      );
    });
    try {
      return await Promise.race([reader.read(), stalled]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Handle streaming response from the API
   */
  private async handleStreamingResponse(
    body: ReadableStream<Uint8Array>,
    onChunk: (chunk: { content?: string; reasoning?: string }) => void,
    usesMessages: boolean,
    proxy?: TrustedProxy,
  ): Promise<AIResponse> {
    const reader = body.getReader();
    this.streamReader = reader;
    const decoder = new TextDecoder();
    const parser = new ReasoningParser();
    const messagesAdapter = usesMessages ? new AnthropicStreamAdapter() : undefined;
    const toolCallAcc: AccumulatingToolCall[] = [];
    let finishReason: string | null = null;
    let provider: string | undefined;
    let usage: PromptUsage | undefined;
    let doneSentinel = false;
    let pendingLine = '';
    let bytesRead = 0;
    let firstOutputAt: number | undefined;

    const emitDeltas = (contentDelta?: string, reasoningDelta?: string) => {
      if (contentDelta || reasoningDelta) {
        firstOutputAt ??= Date.now();
        onChunk({
          content: contentDelta || undefined,
          reasoning: reasoningDelta || undefined,
        });
      }
    };

    try {
      while (true) {
        if (this.isAborted()) {
          console.log('[AIService] Streaming aborted');
          throw new AIError('Request was cancelled', 'unknown');
        }

        const { done, value } = await this.readWithIdleTimeout(reader);

        if (done) {
          break;
        }

        bytesRead += value.byteLength;
        if (bytesRead > STREAM_MAX_BYTES) {
          throw new AIError('The response was too large and was stopped.', 'unknown');
        }

        // A network chunk can split an SSE line, so keep the trailing fragment
        // until the newline arrives; `[DONE]` must survive chunk boundaries.
        pendingLine += decoder.decode(value, { stream: true });
        const lines = pendingLine.split('\n');
        pendingLine = lines.pop() ?? '';

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (line.trim() === '') {
            continue;
          }

          if (line.startsWith('data:')) {
            const data = line.slice(5).trim();

            // The sentinel ends the response even when the server keeps the
            // socket open (keep-alive comments / half-close); break out so
            // the in-flight closure and host caches can be released.
            if (data === '[DONE]') {
              doneSentinel = true;
              break;
            }

            let streamError: AIError | null = null;
            try {
              const payload = JSON.parse(data);
              streamError = streamFrameError(payload, proxy);
              if (streamError) throw streamError;
              const parsedChunk = messagesAdapter ? messagesAdapter.normalize(payload) : payload as ChatCompletionChunk;
              if (parsedChunk === 'done') {
                doneSentinel = true;
                break;
              }
              if (!parsedChunk) continue;
              usage = parsePromptUsage(parsedChunk.usage) ?? usage;
              const parsed = parser.parseChunk(parsedChunk, this.config.modelId);
              emitDeltas(parsed.contentDelta, parsed.reasoningDelta);
              const choice = parsedChunk.choices?.[0];
              if (choice?.delta?.tool_calls?.length) {
                firstOutputAt ??= Date.now();
                applyToolCallDeltas(toolCallAcc, choice.delta.tool_calls);
              }
              if (choice?.finish_reason) finishReason = choice.finish_reason;
              if (!provider && typeof parsedChunk.provider === 'string') {
                provider = parsedChunk.provider;
              }
            } catch (e) {
              if (streamError) throw streamError;
              if (proxy?.token) {
                console.warn('[AIService] Failed to parse streaming chunk');
              } else {
                console.warn('[AIService] Failed to parse streaming chunk:', e);
                console.warn('[AIService] Problematic line:', line.slice(0, 200));
              }
            }
          }
        }

        if (doneSentinel) {
          break;
        }
      }

      const flushed = parser.flush();
      emitDeltas(flushed.contentDelta, flushed.reasoningDelta);
      const toolCalls = finalizeToolCalls(toolCallAcc);
      const anthropicContent = messagesAdapter?.getReplayContent(toolCalls);

      return {
        content: flushed.content,
        reasoning: flushed.reasoning || undefined,
        finishReason,
        toolCalls,
        ...(anthropicContent && { anthropicContent }),
        provider,
        usage,
        firstOutputAt,
      };
    } catch (error) {
      if (this.isAborted() || (error instanceof Error && error.name === 'AbortError')) {
        throw new AIError('Request was cancelled', 'unknown');
      }
      throw error;
    } finally {
      if (this.streamReader === reader) {
        this.streamReader = null;
      }
      try {
        await reader.cancel();
      } catch {
        // already closed / cancelled
      }
      try {
        reader.releaseLock();
      } catch {
        // lock already released by cancel()
      }
      parser.reset();
    }
  }

  /**
   * Run any toolbar text operation (builtin or user-created `custom:<id>` op).
   * Custom ops interpolate `${text}` like the builtin polish ops; `instruct`
   * additionally requires an instruction.
   */
  async runTextOperation(
    operation: AIOperation,
    text: string,
    context: string[],
    instruction?: string,
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    return this.chatCompletion(
      this.buildOperationMessages(operation, text, context, instruction),
      customSampler,
      onChunk
    );
  }

  /**
   * Expand selected text
   */
  async expandText(
    text: string,
    context: string[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    return this.runTextOperation('expand', text, context, undefined, customSampler, onChunk);
  }

  /**
   * Rewrite selected text
   */
  async rewriteText(
    text: string,
    context: string[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    return this.runTextOperation('rewrite', text, context, undefined, customSampler, onChunk);
  }

  /**
   * Apply custom instruction to selected text
   */
  async instructText(
    text: string,
    instruction: string,
    context: string[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    return this.runTextOperation('instruct', text, context, instruction, customSampler, onChunk);
  }

  /**
   * Shorten selected text
   */
  async shortenText(
    text: string,
    context: string[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    return this.runTextOperation('shorten', text, context, undefined, customSampler, onChunk);
  }

  /**
   * Lengthen selected text
   */
  async lengthenText(
    text: string,
    context: string[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    return this.runTextOperation('lengthen', text, context, undefined, customSampler, onChunk);
  }

  /**
   * Make text more vivid and descriptive
   */
  async makeVivid(
    text: string,
    context: string[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    return this.runTextOperation('vivid', text, context, undefined, customSampler, onChunk);
  }

  /**
   * Add emotional depth to text
   */
  async addEmotion(
    text: string,
    context: string[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    return this.runTextOperation('emotion', text, context, undefined, customSampler, onChunk);
  }

  /**
   * Fix grammar in text
   */
  async fixGrammar(
    text: string,
    context: string[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    return this.runTextOperation('grammar', text, context, undefined, customSampler, onChunk);
  }

  /**
   * Ask AI with conversation history for follow-up questions
   */
  async askAIWithConversation(
    question: string,
    context: string[],
    conversationHistory: Array<{ role: 'user' | 'assistant'; content: string }>,
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void
  ): Promise<AIResponse> {
    const maxInput = this.sampler.contextLength - this.sampler.maxTokens - AIService.SAFETY_MARGIN;
    const language = this.config.cardTargetLanguage;
    const persona = language === 'ko' ? KOREAN_ASK_PERSONA : DEFAULT_ASK_PROMPT;
    
    // 1. Calculate base overhead (system prompt without context + question)
    const baseSystemPrompt = getStablePrefixParts(persona, language);
    const questionTokens = AIService.estimateTokens(question);
    const baseSystemTokens = AIService.estimateTokens(baseSystemPrompt);
    const fixedOverhead = baseSystemTokens + questionTokens;
    
    let availableTokens = maxInput - fixedOverhead;
    
    // 2. Prioritize context entries
    const truncatedContext = this.fitContextToLimit(context, availableTokens);
    const contextTokens = truncatedContext.reduce((acc, ctx) => acc + AIService.estimateTokens(ctx) + 5, 0);
    availableTokens -= contextTokens;
    
    // 3. Fill remaining space with history (newest first)
    const includedHistory: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    for (let i = conversationHistory.length - 1; i >= 0; i--) {
      const msg = conversationHistory[i];
      const msgTokens = AIService.estimateTokens(msg.content) + 10; // +10 for metadata/role overhead
      if (availableTokens >= msgTokens) {
        includedHistory.unshift(msg);
        availableTokens -= msgTokens;
      } else {
        break;
      }
    }

    // 4. Build final system prompt with truncated context
    const systemPrompt = this.getThinkToken() + buildSystemPromptParts(persona, truncatedContext, language);

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
    ];

    // Add history
    includedHistory.forEach(msg => {
      messages.push({ role: msg.role === 'user' ? 'user' : 'assistant', content: msg.content });
    });

    // Add current question
    messages.push({
      role: 'user',
      content: question
    });

    return this.chatCompletion(messages, customSampler, onChunk);
  }

  /**
   * Make a chat completion request with custom messages
   * Public wrapper around chatCompletion for custom prompt generation
   */
  async chat(
    messages: ChatMessage[],
    customSampler?: Partial<SamplerSettings>,
    onChunk?: (chunk: { content?: string; reasoning?: string }) => void,
    options?: ChatCompletionOptions
  ): Promise<AIResponse> {
    return this.chatCompletion(messages, customSampler, onChunk, options);
  }
}

/**
 * Create an AI service instance
 */
export function createAIService(
  config: AIConfig,
  sampler: SamplerSettings,
  prompts?: PromptSettings,
  customOps?: CustomToolbarOp[]
): AIService {
  return new AIService(config, sampler, prompts, customOps);
}
