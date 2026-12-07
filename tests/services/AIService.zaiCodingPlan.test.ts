import { afterEach, describe, expect, it, vi } from 'vitest';
import { isRetryableError } from '../../src/agent/core/retry';
import { DEFAULT_SETTINGS, type AIConfig } from '../../src/db/characterTypes';
import { AIService, type ChatMessage } from '../../src/services/AIService';
import { ZAI_CODING_PLAN_BASE_URL } from '../../src/services/providers';
import { getAIEndpointMode, setAIEndpointMode } from '../../src/utils/aiBaseUrl';

const regularBase = 'https://api.z.ai/api/paas/v4';
const messagesUrl = 'https://api.z.ai/api/anthropic/v1/messages';
const apiKey = 'test-api-key';
const userMessage: ChatMessage = { role: 'user', content: 'Write a card.' };
const messagesConfig = setAIEndpointMode(config(), 'anthropic');

function config(overrides: Partial<AIConfig> = {}): AIConfig {
  return {
    ...DEFAULT_SETTINGS.ai,
    baseUrl: `${ZAI_CODING_PLAN_BASE_URL}/`,
    modelId: 'glm-5.4',
    apiKey,
    ...overrides,
  };
}

function service(ai = config()): AIService {
  return new AIService(ai, DEFAULT_SETTINGS.sampler);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Z.ai Coding Plan', () => {
  it.each([undefined, 'fixture-proxy-token'])('preserves both protocols with proxy token %s', async (token) => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'glm-5.4' }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OpenAI response' } }] }))
      .mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: 'Messages response' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const proxyBase = 'https://zai-proxy.example/v1';
    const selected = config({ zaiCodingPlanProxyUrl: `${proxyBase}/`, zaiCodingPlanProxyToken: token });
    const openAI = service(selected);
    const anthropic = service(setAIEndpointMode(selected, 'anthropic'));
    const openAIPreview = openAI.previewOperationRequest('rewrite', 'Text', []);
    const messagesPreview = anthropic.previewOperationRequest('rewrite', 'Text', []);
    expect(openAIPreview.endpoint).toBe(`${proxyBase}/chat/completions`);
    expect(openAIPreview.headers.Authorization).toBe('Bearer ***');
    expect(messagesPreview.endpoint).toBe(`${proxyBase}/messages`);
    expect(messagesPreview.headers).toMatchObject({ 'x-api-key': '***', 'anthropic-version': '2023-06-01' });
    expect(messagesPreview.headers.Authorization).toBeUndefined();
    expect(JSON.stringify([openAIPreview, messagesPreview])).not.toContain(apiKey);
    if (token) {
      expect(JSON.stringify([openAIPreview, messagesPreview])).not.toContain(token);
      expect(openAIPreview.headers['X-CV-Proxy-Token']).toBe('***');
      expect(messagesPreview.headers['X-CV-Proxy-Token']).toBe('***');
    }
    await expect(openAI.fetchModels()).resolves.toEqual([{ id: 'glm-5.4', name: 'glm-5.4' }]);
    await expect(openAI.chat([userMessage])).resolves.toMatchObject({ content: 'OpenAI response' });
    await expect(anthropic.chat([userMessage])).resolves.toMatchObject({ content: 'Messages response' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${proxyBase}/models`, openAIPreview.endpoint, messagesPreview.endpoint,
    ]);
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ Authorization: `Bearer ${apiKey}` });
    expect(fetchMock.mock.calls[2][1]?.headers).toMatchObject({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' });
    expect(new Headers(fetchMock.mock.calls[2][1]?.headers).has('authorization')).toBe(false);
    for (const [, init] of fetchMock.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('x-cv-proxy-token')).toBe(token ?? null);
      expect(headers.get('user-agent')).toBe(token ? null : 'SillyTavern');
      expect(headers.has('x-opencode-client')).toBe(false);
      expect(init?.redirect).toBe('error');
    }
  });

  it('keeps the base path for OpenAI-style model discovery and completions', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'glm-5.4' }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'Card' } }] }));
    vi.stubGlobal('fetch', fetchMock);

    const ai = service(config({ zaiCodingPlanProxyToken: 'orphan-token' }));
    await expect(ai.fetchModels()).resolves.toEqual([{ id: 'glm-5.4', name: 'glm-5.4' }]);
    await expect(ai.chat([userMessage])).resolves.toMatchObject({ content: 'Card' });
    expect(fetchMock).toHaveBeenNthCalledWith(1, `${ZAI_CODING_PLAN_BASE_URL}/models`, expect.objectContaining({
      method: 'GET',
      headers: expect.objectContaining({ Authorization: `Bearer ${apiKey}`, 'User-Agent': 'SillyTavern' }),
    }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, `${ZAI_CODING_PLAN_BASE_URL}/chat/completions`, expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${apiKey}`, 'User-Agent': 'SillyTavern' }),
    }));
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).has('x-cv-proxy-token')).toBe(false);
      expect(init?.redirect).toBeUndefined();
    }
  });

  it('distinguishes proxy auth failures from provider auth and redacts echoed tokens', async () => {
    const token = 'fixture-echoed-token';
    const openAI = service(config({ zaiCodingPlanProxyUrl: 'https://fixture.example/zai-coding/v1', zaiCodingPlanProxyToken: token }));
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'proxy_auth_failed' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'proxy_auth_failed' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'invalid_api_key' } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: { message: `Bad token: ${token}` } }, { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(openAI.fetchModels()).rejects.toMatchObject({ message: 'Invalid trusted proxy token', statusCode: 401 });
    await expect(openAI.chat([userMessage])).rejects.toThrow('Invalid trusted proxy token');
    await expect(openAI.chat([userMessage])).rejects.toThrow('Invalid API key');
    await expect(openAI.chat([userMessage])).rejects.toThrow('Bad token: ***');
  });

  it.each(['chat-completions', 'anthropic'] as const)('redacts authenticated proxy SSE diagnostics for %s', async (mode) => {
    const token = 'fixture-stream-token';
    const selected = setAIEndpointMode(config({
      enableStreaming: true, zaiCodingPlanProxyUrl: 'https://fixture.example/zai-coding/v1', zaiCodingPlanProxyToken: token,
    }), mode === 'anthropic' ? 'anthropic' : undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = { message: `Provider echoed ${token}`, code: 503 };
    const event = mode === 'anthropic' ? { type: 'error', error } : { error };
    const body = `data: malformed ${token}\n\ndata: ${JSON.stringify(event)}\n\n`;
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);

    const failure = await service(selected).chat([userMessage], undefined, vi.fn()).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: 'AIError', message: 'API error: Provider echoed ***', type: 'server', statusCode: 503 });
    expect(isRetryableError(failure)).toBe(true);
    expect(warn.mock.calls).toEqual([['[AIService] Failed to parse streaming chunk']]);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('x-cv-proxy-token')).toBe(token);
  });

  it.each(['error object', 'finish reason', 'Messages'] as const)('rejects a mixed SSE error frame before emitting its deltas (%s)', async (mode) => {
    const token = 'fixture-stream-token';
    const selected = config({
      enableStreaming: true, zaiCodingPlanProxyUrl: 'https://fixture.example/zai-coding/v1', zaiCodingPlanProxyToken: token,
    });
    const hasErrorObject = mode !== 'finish reason';
    const error = { message: `Provider echoed ${token}`, code: 503 };
    const frame = mode === 'Messages' ? { type: 'content_block_delta', delta: { type: 'text_delta', text: token }, error }
      : {
        ...(hasErrorObject && { error }),
        choices: [{ delta: { content: token, reasoning_content: token } }, { finish_reason: 'error' }],
      };
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(`data: ${JSON.stringify(frame)}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })));
    const onChunk = vi.fn();
    const protocol = mode === 'Messages' ? setAIEndpointMode(selected, 'anthropic') : selected;
    const failure = await service(protocol).chat([userMessage], undefined, onChunk).catch((error: unknown) => error);
    expect(failure).toMatchObject(hasErrorObject
      ? { name: 'AIError', message: 'API error: Provider echoed ***', type: 'server', statusCode: 503 }
      : { name: 'AIError', message: expect.any(String), type: 'server' });
    expect(String(failure)).not.toContain(token);
    if (hasErrorObject) expect(isRetryableError(failure)).toBe(true);
    expect(onChunk).not.toHaveBeenCalled();
  });

  it('preserves regular Z.ai traffic and omits v1 hints for both valid v4 bases', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ error: { message: 'Provider error' } }, { status: 403 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(service().chat([userMessage])).rejects.toThrow(/^API error: Provider error$/);
    const regular = service(config({ baseUrl: regularBase }));
    await expect(regular.fetchModels()).rejects.toThrow(/^Failed to fetch models: HTTP 403$/);
    await expect(regular.chat([userMessage])).rejects.toThrow(/^API error: Provider error$/);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${ZAI_CODING_PLAN_BASE_URL}/chat/completions`,
      `${regularBase}/models`,
      `${regularBase}/chat/completions`,
    ]);
    expect(new Headers(fetchMock.mock.calls[2][1]?.headers).has('user-agent')).toBe(false);
  });

  it('stores the protocol under the normalized preset URL and uses known Messages models offline', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    expect(messagesConfig.endpointModesByBaseUrl).toEqual({ [ZAI_CODING_PLAN_BASE_URL]: 'anthropic' });
    expect(getAIEndpointMode({ ...messagesConfig, baseUrl: regularBase })).toBeUndefined();
    await expect(service(messagesConfig).fetchModels()).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'glm-5.4' })]),
    );
    expect(getAIEndpointMode(setAIEndpointMode(messagesConfig))).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses the same Messages URL, auth, and body conversion in request previews and real requests', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      content: [
        { type: 'thinking', thinking: 'Outline' },
        { type: 'text', text: 'Part one. ' },
        { type: 'text', text: 'Part two.' },
        { type: 'tool_use', id: 'tool-2', name: 'lookup_entry', input: { entryId: 2 } },
      ],
      stop_reason: 'max_tokens',
      usage: { input_tokens: 20, cache_creation_input_tokens: 1, cache_read_input_tokens: 3 },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const ai = service({ ...messagesConfig, enableStreaming: false });
    const preview = ai.previewOperationRequest('expand', 'Text', []);
    expect(preview).toMatchObject({
      endpoint: messagesUrl,
      headers: { 'x-api-key': '***', 'anthropic-version': '2023-06-01', 'User-Agent': 'SillyTavern' },
      body: { system: expect.any(String), messages: [{ role: 'user', content: [{ type: 'text', text: expect.stringContaining('Text') }] }] },
    });
    expect(preview.headers.Authorization).toBeUndefined();
    expect(JSON.stringify(preview)).not.toContain(apiKey);

    const result = await ai.chat([
      { role: 'system', content: 'Write prose.' },
      userMessage,
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tool-1', function: { name: 'lookup_entry', arguments: '{"entryId":1}' } }],
      },
      { role: 'tool', tool_call_id: 'tool-1', content: 'Entry text' },
    ], undefined, undefined, { tools: [{ name: 'lookup_entry', parameters: { type: 'object' } }], maxTokens: 250 });
    const [endpoint, init] = fetchMock.mock.calls[0];
    expect(endpoint).toBe(messagesUrl);
    expect(init?.headers).toMatchObject({
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'User-Agent': 'SillyTavern',
    });
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      system: 'Write prose.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Write a card.' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'lookup_entry', input: { entryId: 1 } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'Entry text' }] },
      ],
      tools: [{ name: 'lookup_entry', input_schema: { type: 'object' } }],
      max_tokens: 250,
      stream: false,
    });
    expect(result).toMatchObject({
      content: 'Part one. Part two.',
      reasoning: 'Outline',
      finishReason: 'length',
      toolCalls: [{ id: 'tool-2', name: 'lookup_entry', arguments: '{"entryId":2}' }],
      usage: { promptTokens: 24, cachedTokens: 3 },
    });
  });

  it('streams signed thinking, text and tool arguments through an authenticated proxy', async () => {
    const selected = { ...messagesConfig, zaiCodingPlanProxyUrl: 'https://fixture.example/zai-coding/v1', zaiCodingPlanProxyToken: 'fixture-signed-token' };
    const events = [
      { type: 'message_start', message: { usage: { input_tokens: 20 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Outline' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'fixture-signed-token' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Card' } },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'tool-1', name: 'lookup_entry', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"id":' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '1}' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ];
    const sse = events.map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join('');
    const cancel = vi.fn();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse.slice(0, 50)));
        controller.enqueue(encoder.encode(sse.slice(50)));
      },
      cancel,
    });
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(new Response(body)));

    const onChunk = vi.fn();
    await expect(service(selected).chat([userMessage], undefined, onChunk)).resolves.toMatchObject({
      content: 'Card',
      reasoning: 'Outline',
      anthropicContent: expect.arrayContaining([{ type: 'thinking', thinking: 'Outline', signature: 'fixture-signed-token' }]),
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'tool-1', name: 'lookup_entry', arguments: '{"id":1}' }],
      usage: { promptTokens: 20 },
    });
    expect(onChunk).toHaveBeenCalledTimes(2);
    expect(onChunk).toHaveBeenNthCalledWith(1, { reasoning: 'Outline', content: undefined });
    expect(onChunk).toHaveBeenNthCalledWith(2, { content: 'Card', reasoning: undefined });
    expect(cancel).toHaveBeenCalledOnce();
  });
});
