// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentHost } from '../../../src/agent/core/types';
import { AGENT_MIN_CONTEXT_LENGTH } from '../../../src/agent/ui/agentSampler';
import { useAgentSession } from '../../../src/agent/ui/useAgentSession';
import { DEFAULT_SETTINGS } from '../../../src/db/characterTypes';
import { OPENCODE_GO_BASE_URL } from '../../../src/services/providers';
import type { AnthropicMessagesRequest } from '../../../src/services/providers/anthropicMessages';
import { setAIEndpointMode } from '../../../src/utils/aiBaseUrl';

const thinking = { type: 'thinking', thinking: '  Look up the entry.\n', signature: 'signed-payload' };
const redacted = { type: 'redacted_thinking', data: 'redacted-payload' };
const text = { type: 'text', text: 'Checking.' };
const call = { type: 'tool_use', id: 'toolu_1', name: 'read_entry', input: { id: 4 } };
const assistantContent = [thinking, redacted, text, call];
const host: AgentHost = {
  toolNames: ['read_entry'],
  tools: [{ name: 'read_entry', description: 'Read an entry', parameters: { type: 'object' } }],
  buildSystemPrompt: () => 'Use the entry.',
  extraContextChunks: async () => [],
  execute: async (action) => ({ ok: true, toolName: action.name, message: 'Entry 4' }),
};

function streamingReply() {
  const block = (index: number, content_block: object) => ({
    type: 'content_block_start', index, content_block,
  });
  const delta = (index: number, delta: object) => ({ type: 'content_block_delta', index, delta });
  const events = [
    { type: 'message_start' },
    block(0, { type: 'thinking', thinking: '', signature: '' }),
    delta(0, { type: 'thinking_delta', thinking: '  Look up ' }),
    delta(0, { type: 'thinking_delta', thinking: 'the entry.\n' }),
    delta(0, { type: 'signature_delta', signature: 'signed-' }),
    delta(0, { type: 'signature_delta', signature: 'payload' }),
    { type: 'content_block_stop', index: 0 },
    block(1, redacted),
    { type: 'content_block_stop', index: 1 },
    block(2, { type: 'text', text: '' }),
    delta(2, { type: 'text_delta', text: text.text }),
    { type: 'content_block_stop', index: 2 },
    block(3, { ...call, input: {} }),
    delta(3, { type: 'input_json_delta', partial_json: '{"id":' }),
    delta(3, { type: 'input_json_delta', partial_json: '4}' }),
    { type: 'content_block_stop', index: 3 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  ];
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([false, true])('replays signed and redacted thinking through a tool continuation (streaming=%s)', async (streaming) => {
  const proxy = streaming ? 'https://sse.example/v1' : 'https://json.example/v1';
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'claude-haiku-5-5', type: 'chat' }] }))
    .mockResolvedValueOnce(streaming ? streamingReply() : Response.json({
      content: assistantContent, stop_reason: 'tool_use',
    }))
    .mockResolvedValueOnce(Response.json({
      content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn',
    }));
  vi.stubGlobal('fetch', fetchMock);
  const { result } = renderHook(() => useAgentSession({
    aiConfig: setAIEndpointMode({
      ...DEFAULT_SETTINGS.ai,
      baseUrl: OPENCODE_GO_BASE_URL,
      openCodeGoProxyUrl: proxy,
      modelId: 'claude-haiku-5-5',
      enableStreaming: streaming,
      enableReasoning: true,
      reasoningEffort: 'xhigh',
    }, 'per-model'),
    samplerSettings: DEFAULT_SETTINGS.sampler,
    promptSettings: DEFAULT_SETTINGS.prompts,
    createHost: () => host,
    flushDraft: () => undefined,
    lookupToolNames: new Set(host.toolNames),
    chatOwnerType: 'lorebook',
    chatOwnerId: '',
  }));
  await act(async () => {
    await result.current.handleAsk('Check the entry.');
  });

  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    `${proxy}/models`, `${proxy}/messages`, `${proxy}/messages`,
  ]);
  const first = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
  const next = JSON.parse(String(fetchMock.mock.calls[2][1]?.body));
  expect(first.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
  expect(first.output_config).toEqual({ effort: 'xhigh' });
  expect(first.temperature).toBeUndefined();
  expect(next.thinking).toEqual(first.thinking);
  expect(next.output_config).toEqual(first.output_config);
  expect(next.messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'Check the entry.' }] },
    { role: 'assistant', content: assistantContent },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: 'Entry 4' }] },
  ]);
  expect(result.current.chatHistory.at(-1)?.content).toBe('Done.');
});

it('keeps an existing exchange in the signed prompt when Agent pruning shortens a large tool result', async () => {
  const proxy = 'https://budgeted-agent.example/v1';
  const toolResult = 'Entry details. '.repeat(20000);
  let signedPrefix: AnthropicMessagesRequest;
  const fetchMock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'claude-haiku-5-5' }] }))
    .mockResolvedValueOnce(Response.json({
      content: [{ type: 'text', text: 'Earlier reply.' }], stop_reason: 'end_turn',
    }))
    .mockImplementationOnce(async (_url, options) => {
      signedPrefix = JSON.parse(String(options?.body));
      return Response.json({ content: assistantContent, stop_reason: 'tool_use' });
    })
    .mockImplementationOnce(async (_url, options) => {
      const request: AnthropicMessagesRequest = JSON.parse(String(options?.body));
      const prefix = [request.system, request.tools, request.messages.slice(0, signedPrefix.messages.length)];
      if (JSON.stringify(prefix) !== JSON.stringify([signedPrefix.system, signedPrefix.tools, signedPrefix.messages])) {
        return Response.json({ error: { message: 'Signed thinking prefix changed' } }, { status: 400 });
      }
      return Response.json({ content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' });
    });
  vi.stubGlobal('fetch', fetchMock);
  const { result } = renderHook(() => useAgentSession({
    aiConfig: setAIEndpointMode({
      ...DEFAULT_SETTINGS.ai,
      baseUrl: OPENCODE_GO_BASE_URL,
      openCodeGoProxyUrl: proxy,
      modelId: 'claude-haiku-5-5',
      enableStreaming: false,
      enableReasoning: true,
    }, 'per-model'),
    samplerSettings: { ...DEFAULT_SETTINGS.sampler, contextLength: AGENT_MIN_CONTEXT_LENGTH, maxTokens: 1024 },
    promptSettings: DEFAULT_SETTINGS.prompts,
    createHost: () => ({
      ...host,
      execute: async (action) => ({ ok: true, toolName: action.name, message: toolResult }),
    }),
    flushDraft: () => undefined,
    lookupToolNames: new Set(host.toolNames),
    chatOwnerType: 'lorebook',
    chatOwnerId: '',
  }));
  await act(async () => {
    await result.current.handleAsk('Earlier request.');
  });
  await act(async () => {
    await result.current.handleAsk('Check the entry.');
  });

  expect(fetchMock).toHaveBeenCalledTimes(4);
  const previous: AnthropicMessagesRequest = JSON.parse(String(fetchMock.mock.calls[2][1]?.body));
  expect(previous.messages).toHaveLength(3);
  const continuation: AnthropicMessagesRequest = JSON.parse(String(fetchMock.mock.calls[3][1]?.body));
  expect(continuation.messages[3]).toEqual({ role: 'assistant', content: assistantContent });
  const [resultBlock] = continuation.messages[4].content;
  expect(resultBlock.type === 'tool_result' && resultBlock.tool_use_id === call.id).toBe(true);
  expect(resultBlock.type === 'tool_result' && resultBlock.content.endsWith('[truncated to fit context]')).toBe(true);
  expect(result.current.chatHistory.at(-1)?.content).toBe('Done.');
});
