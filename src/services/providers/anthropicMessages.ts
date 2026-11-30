import type {
  ChatCompletionChunk,
  ChatCompletionRequestBody,
  ChatCompletionResponse,
  ChatMessage,
  ChatToolCall,
} from '../AIService';
import type { ToolCallDelta } from '../toolCallStream';
import type { NativeToolCall } from '../../agent/core/types';
import { buildAnthropicThinking, type AnthropicThinkingMode } from './anthropicThinking';

export type AnthropicThinkingBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

export type AnthropicAssistantBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | AnthropicThinkingBlock;

type MessageBlock =
  | AnthropicAssistantBlock
  | { type: 'tool_result'; tool_use_id: string; content: string };

interface Message {
  role: 'user' | 'assistant';
  content: MessageBlock[];
}

interface Tool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

export interface AnthropicMessagesRequest {
  model: string;
  messages: Message[];
  system?: string;
  max_tokens: number;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  tools?: Tool[];
  [key: string]: unknown;
}

function toolInput(args: string): Record<string, unknown> {
  try {
    const input = JSON.parse(args) as unknown;
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      return input as Record<string, unknown>;
    }
  } catch {
    // The tool loop can retain a malformed call along with its error result.
  }
  return {};
}

function messageBlocks(message: ChatMessage): MessageBlock[] {
  if (message.role === 'assistant' && message.tool_calls?.length && message.anthropicContent?.length) {
    return [...message.anthropicContent];
  }
  if (message.role === 'tool' && message.tool_call_id) {
    return [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content ?? '' }];
  }

  const blocks: MessageBlock[] = [];
  if (message.content) blocks.push({ type: 'text', text: message.content });
  for (const call of message.tool_calls ?? []) {
    blocks.push({
      type: 'tool_use',
      id: call.id,
      name: call.function.name,
      input: toolInput(call.function.arguments),
    });
  }
  return blocks;
}

export function buildAnthropicMessagesRequest(
  request: ChatCompletionRequestBody,
  thinkingMode?: AnthropicThinkingMode,
  reasoning?: { enabled: boolean; effort: NonNullable<ChatCompletionRequestBody['reasoning_effort']> },
): AnthropicMessagesRequest {
  const system: string[] = [];
  const messages: Message[] = [];
  for (const message of request.messages) {
    if (message.role === 'system') {
      if (message.content) system.push(message.content);
      continue;
    }
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const blocks = messageBlocks(message);
    if (!blocks.length) continue;
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }

  const tools = (request.tools as Array<{ function: { name: string; description?: string; parameters: Record<string, unknown> } }> | undefined)
    ?.map(({ function: tool }) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }));

  // Some Messages models accept only one sampling control.
  const sampling = request.top_p !== undefined && request.top_p < 1 &&
      (request.temperature === undefined || request.temperature === 1)
    ? { top_p: request.top_p }
    : { temperature: request.temperature === undefined ? undefined : Math.min(1, request.temperature) };
  const maxTokens = request.max_tokens ?? (request.max_completion_tokens as number | undefined) ?? 2048;
  const thinking = buildAnthropicThinking(thinkingMode, !!reasoning?.enabled, reasoning?.effort ?? 'medium', maxTokens);
  const omitSampling = (thinkingMode?.type === 'adaptive' && thinkingMode.modern) ||
    (thinking.thinking && thinking.thinking.type !== 'disabled');

  return {
    model: request.model,
    messages,
    system: system.length ? system.join('\n\n') : undefined,
    max_tokens: maxTokens,
    stream: request.stream,
    ...(tools?.length ? { tools } : {}),
    ...(omitSampling ? {} : sampling),
    ...thinking,
  };
}

interface AnthropicUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

function normalizeUsage(usage: AnthropicUsage | undefined): unknown {
  if (typeof usage?.input_tokens !== 'number') return undefined;
  const cached = usage.cache_read_input_tokens;
  return {
    prompt_tokens: usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (cached ?? 0),
    ...(cached !== undefined ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };
}

function normalizeStopReason(reason: string | null | undefined): string | null {
  switch (reason) {
    case 'end_turn':
    case 'stop_sequence': return 'stop';
    case 'max_tokens': return 'length';
    case 'tool_use': return 'tool_calls';
    case 'refusal': return 'content_filter';
    default: return reason ?? null;
  }
}

interface ResponseBlock {
  type: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  text?: string;
  thinking?: string;
  signature?: string;
  data?: string;
}

function isThinkingBlock(block: ResponseBlock): block is AnthropicThinkingBlock {
  return (block.type === 'thinking' && typeof block.thinking === 'string' &&
    typeof block.signature === 'string' && block.signature.length > 0)
    || (block.type === 'redacted_thinking' && typeof block.data === 'string');
}

function replayableContent(blocks: ResponseBlock[]): AnthropicAssistantBlock[] | undefined {
  if (!blocks.some(isThinkingBlock)) return undefined;
  const content: AnthropicAssistantBlock[] = [];
  for (const block of blocks) {
    if (isThinkingBlock(block)) content.push(block);
    else if (block.type === 'text' && block.text) content.push({ ...block, type: 'text', text: block.text });
    else if (block.type === 'tool_use' && block.id && block.name) {
      content.push({ ...block, type: 'tool_use', id: block.id, name: block.name, input: block.input ?? {} });
    }
  }
  return content;
}

interface AnthropicResponse {
  content?: ResponseBlock[];
  stop_reason?: string | null;
  usage?: AnthropicUsage;
}

export function normalizeAnthropicResponse(data: AnthropicResponse): ChatCompletionResponse {
  if (!Array.isArray(data?.content)) return { choices: [] };
  const content: string[] = [];
  const reasoning: string[] = [];
  const toolCalls: ChatToolCall[] = [];
  for (const block of data.content) {
    if (block.type === 'text' && block.text) content.push(block.text);
    if (block.type === 'thinking' && block.thinking) reasoning.push(block.thinking);
    if (block.type === 'tool_use' && block.id && block.name) {
      toolCalls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      });
    }
  }
  return {
    choices: [{
      message: {
        role: 'assistant',
        content: content.join(''),
        reasoning_content: reasoning.join('') || undefined,
        tool_calls: toolCalls,
        anthropicContent: replayableContent(data.content),
      },
      finish_reason: normalizeStopReason(data.stop_reason),
    }],
    usage: normalizeUsage(data?.usage),
  };
}

interface AnthropicEvent {
  type: string;
  index?: number;
  message?: AnthropicResponse;
  content_block?: ResponseBlock;
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: AnthropicUsage;
  error?: { message?: string };
}

interface StreamingTool {
  index: number;
  hasInput: boolean;
}

export class AnthropicStreamAdapter {
  private tools = new Map<number, StreamingTool>();
  private blocks = new Map<number, ResponseBlock>();
  private nextToolIndex = 0;

  getReplayContent(toolCalls: NativeToolCall[]): AnthropicAssistantBlock[] | undefined {
    const callsById = new Map(toolCalls.map((call) => [call.id, call]));
    const blocks = [...this.blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => {
      const call = block.id && callsById.get(block.id);
      return call ? { ...block, input: toolInput(call.arguments) } : block;
    });
    return replayableContent(blocks);
  }

  normalize(event: AnthropicEvent): ChatCompletionChunk | 'done' | undefined {
    switch (event.type) {
      case 'message_start':
        return this.chunk({}, null, normalizeUsage(event.message?.usage));
      case 'message_delta':
        return this.chunk({}, normalizeStopReason(event.delta?.stop_reason), normalizeUsage(event.usage));
      case 'message_stop':
        return 'done';
      case 'content_block_start': {
        const block = event.content_block;
        if (block && event.index !== undefined) this.blocks.set(event.index, { ...block });
        if (block?.type === 'text') return this.chunk({ content: block.text });
        if (block?.type === 'thinking') return this.chunk({ reasoning_content: block.thinking });
        if (block?.type === 'tool_use' && event.index !== undefined && block.id && block.name) {
          const input = block.input && Object.keys(block.input).length ? JSON.stringify(block.input) : undefined;
          const tool = { index: this.nextToolIndex++, hasInput: !!input };
          this.tools.set(event.index, tool);
          return this.toolChunk({ index: tool.index, id: block.id, function: { name: block.name, arguments: input } });
        }
        break;
      }
      case 'content_block_delta': {
        const delta = event.delta;
        const block = event.index === undefined ? undefined : this.blocks.get(event.index);
        if (delta?.type === 'text_delta') {
          if (block && delta.text) block.text = (block.text ?? '') + delta.text;
          return this.chunk({ content: delta.text });
        }
        if (delta?.type === 'thinking_delta') {
          if (block && delta.thinking) block.thinking = (block.thinking ?? '') + delta.thinking;
          return this.chunk({ reasoning_content: delta.thinking });
        }
        if (delta?.type === 'signature_delta' && block && delta.signature) {
          block.signature = (block.signature ?? '') + delta.signature;
        }
        const tool = event.index === undefined ? undefined : this.tools.get(event.index);
        if (delta?.type === 'input_json_delta' && delta.partial_json && tool) {
          tool.hasInput = true;
          return this.toolChunk({ index: tool.index, function: { arguments: delta.partial_json } });
        }
        break;
      }
      case 'content_block_stop': {
        const tool = event.index === undefined ? undefined : this.tools.get(event.index);
        if (tool && !tool.hasInput) {
          return this.toolChunk({ index: tool.index, function: { arguments: '{}' } });
        }
        break;
      }
      case 'error':
        return { ...this.chunk({}), error: event.error ?? {} };
    }
  }

  private toolChunk(delta: ToolCallDelta): ChatCompletionChunk {
    return this.chunk({ tool_calls: [delta] });
  }

  private chunk(
    delta: ChatCompletionChunk['choices'][number]['delta'],
    finish_reason: string | null = null,
    usage?: unknown,
  ): ChatCompletionChunk {
    return { id: '', object: '', created: 0, model: '', choices: [{ index: 0, delta, finish_reason }], usage };
  }
}
