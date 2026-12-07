import { afterEach, describe, expect, it, vi } from 'vitest';
import { version } from '../../package.json';
import { DEFAULT_SETTINGS, type AIConfig } from '../../src/db/characterTypes';
import { AIService, type ChatMessage } from '../../src/services/AIService';
import { OPENCODE_GO_BASE_URL, normalizeOpenCodeGoProxyUrl } from '../../src/services/providers';
import type { AnthropicAssistantBlock, AnthropicMessagesRequest } from '../../src/services/providers/anthropicMessages';
import { getAIEndpointMode, setAIEndpointMode } from '../../src/utils/aiBaseUrl';

const proxyUrl = 'https://proxy.example/v1';
const userMessage: ChatMessage = { role: 'user', content: 'Write a card.' };
const apiKey = 'test-go-key';
const identity = `charcode/${version}`;

function config(overrides: Partial<AIConfig> = {}): AIConfig {
  return {
    ...DEFAULT_SETTINGS.ai,
    baseUrl: `${OPENCODE_GO_BASE_URL}/`,
    modelId: 'minimax-m3',
    apiKey,
    ...overrides,
  };
}

function service(ai: AIConfig, sessionId?: string): AIService {
  return new AIService(ai, DEFAULT_SETTINGS.sampler, undefined, undefined, sessionId);
}

function completions() {
  return Response.json({ choices: [{ message: { content: 'Card' } }] });
}

afterEach(() => vi.unstubAllGlobals());

describe('OpenCode Go', () => {
  it('defaults to chat completions and scopes the routing option to the normalized base', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'minimax-m3' }, { id: 'kimi-k3' }] }))
      .mockImplementation(async () => completions());
    vi.stubGlobal('fetch', fetchMock);

    const selected = config();
    await expect(service(selected).chat([userMessage])).resolves.toMatchObject({ content: 'Card' });
    const auto = setAIEndpointMode(selected, 'per-model');
    expect(auto.endpointModesByBaseUrl).toEqual({ [OPENCODE_GO_BASE_URL]: 'per-model' });
    expect(getAIEndpointMode({ ...auto, baseUrl: 'https://other.example/v1' })).toBeUndefined();
    await service({ ...auto, modelId: 'kimi-k3' }).chat([userMessage]);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${OPENCODE_GO_BASE_URL}/models`,
      `${OPENCODE_GO_BASE_URL}/chat/completions`,
      `${OPENCODE_GO_BASE_URL}/chat/completions`,
    ]);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('User-Agent')).toBe(identity);
  });

  it('keeps the required headers and one session on proxy catalog and completion requests', async () => {
    vi.stubGlobal('window', {});
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'minimax-m3' }] }))
      .mockImplementation(async () => completions());
    vi.stubGlobal('fetch', fetchMock);
    const selected = config({ openCodeGoProxyUrl: `${proxyUrl}/` });
    const ai = service(selected);
    await expect(ai.fetchModels()).resolves.toEqual([{ id: 'minimax-m3', name: 'minimax-m3' }]);
    await ai.chat([userMessage]);
    await ai.chat([userMessage]);
    await service(selected).chat([userMessage]);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${proxyUrl}/models`,
      `${proxyUrl}/chat/completions`,
      `${proxyUrl}/chat/completions`,
      `${proxyUrl}/chat/completions`,
    ]);
    const headers = fetchMock.mock.calls.map(([, options]) => new Headers(options?.headers));
    const sessionId = headers[0].get('x-opencode-session');
    expect(sessionId).toMatch(/^ses_[0-9a-f]+$/);
    for (const request of headers.slice(0, 3)) {
      expect(request.get('x-opencode-session')).toBe(sessionId);
      expect(request.get('User-Agent')).toBe(identity);
      expect(request.get('x-opencode-client')).toBe(identity);
      expect(request.get('Authorization')).toBe(`Bearer ${apiKey}`);
      expect(request.has('x-cv-proxy-token')).toBe(false);
    }
    expect(fetchMock.mock.calls.every(([, init]) => init?.redirect === 'error')).toBe(true);
    expect(headers[3].get('x-opencode-session')).not.toBe(sessionId);
  });

  it('authenticates cold catalog discovery and Messages with a redacted preview', async () => {
    const proxy = 'https://fixture.example/opencode-go/v1';
    const token = 'go-fixture-token';
    const selected = setAIEndpointMode(config({
      openCodeGoProxyUrl: proxy, openCodeGoProxyToken: token, modelId: 'MINIMAX-M3',
    }), 'per-model');
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'MiniMax-M3', type: 'chat' }] }))
      .mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: 'Card' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const ai = service(selected);
    const preview = ai.previewOperationRequest('rewrite', 'Text', []);
    expect(preview.headers['X-CV-Proxy-Token']).toBe('***');
    expect(JSON.stringify(preview)).not.toContain(token);
    await expect(ai.chat([userMessage])).resolves.toMatchObject({ content: 'Card' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${proxy}/models`, `${proxy}/messages`]);
    const [catalog, messages] = fetchMock.mock.calls.map(([, init]) => {
      expect(init?.redirect).toBe('error');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-cv-proxy-token')).toBe(token);
      expect(headers.get('x-opencode-client')).toBe(identity);
      expect(headers.get('user-agent')).toBeNull();
      return headers;
    });
    expect(catalog.get('authorization')).toBe(`Bearer ${apiKey}`);
    expect(messages.get('x-api-key')).toBe(apiKey);
    expect(messages.get('anthropic-version')).toBe('2023-06-01');
    expect(messages.get('x-opencode-session')).toBe(catalog.get('x-opencode-session'));
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).model).toBe('MiniMax-M3');
  });

  it('revalidates a cold catalog after a token or provider credential changes', async () => {
    const proxy = 'https://rotate.example/opencode-go/v1';
    const selected = config({ openCodeGoProxyUrl: proxy, openCodeGoProxyToken: 'first-token' });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) =>
      String(url).endsWith('/models') ? Response.json({ data: [{ id: 'minimax-m3' }] }) : completions());
    vi.stubGlobal('fetch', fetchMock);
    const ai = service(selected);
    await ai.fetchModels();
    ai.updateConfig({ ...selected, openCodeGoProxyToken: 'rotated-token' });
    await ai.chat([userMessage]);
    ai.updateConfig({ ...selected, openCodeGoProxyToken: 'rotated-token', apiKey: 'rotated-provider-key' });
    await ai.chat([userMessage]);
    const catalogs = fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/models'));
    expect(catalogs.map(([, init]) => new Headers(init?.headers).get('x-cv-proxy-token')))
      .toEqual(['first-token', 'rotated-token', 'rotated-token']);
    expect(new Headers(catalogs[2][1]?.headers).get('authorization')).toBe('Bearer rotated-provider-key');
  });

  it('does not send a configured proxy token to direct or unrelated targets', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ data: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const direct = config({ openCodeGoProxyToken: 'orphan-token' });
    const other = config({
      baseUrl: 'https://unrelated.example/v1',
      openCodeGoProxyUrl: 'https://unrelated.example/v1',
      openCodeGoProxyToken: 'mis-scoped-token',
    });
    await service(direct).fetchModels();
    await service(other).fetchModels();
    for (const [, init] of fetchMock.mock.calls) {
      expect(new Headers(init?.headers).has('x-cv-proxy-token')).toBe(false);
      expect(init?.redirect).toBeUndefined();
    }
  });

  it('discards an in-flight catalog result when its settings change', async () => {
    const selected = config({ openCodeGoProxyUrl: 'https://late.example/opencode-go/v1', openCodeGoProxyToken: 'first-token' });
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    const ai = service(selected);
    const models = ai.fetchModels();
    ai.updateConfig({ ...selected, openCodeGoProxyToken: 'changed-token' });
    finish(Response.json({ data: [{ id: 'minimax-m3' }] }));
    await expect(models).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('uses the legacy Messages authentication and conversion in auto mode', async () => {
    vi.stubGlobal('window', {});
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'MiniMax-M3', type: 'chat' }] }))
      .mockResolvedValueOnce(Response.json({
        content: [{ type: 'text', text: 'Card' }],
        stop_reason: 'end_turn',
      }));
    vi.stubGlobal('fetch', fetchMock);
    const messagesProxyUrl = 'https://messages-proxy.example/v1';
    const selected = setAIEndpointMode(config({ openCodeGoProxyUrl: messagesProxyUrl, modelId: 'MINIMAX-M3' }), 'per-model');
    const ai = service(selected, 'ses_example');
    const preview = ai.previewOperationRequest('rewrite', 'Text', []);
    expect(preview.endpoint).toBe(`${messagesProxyUrl}/messages`);
    expect(preview.headers['x-api-key']).toBe('***');
    expect(preview.headers.Authorization).toBeUndefined();

    await expect(ai.chat([{ role: 'system', content: 'System' }, userMessage])).resolves.toMatchObject({ content: 'Card' });
    const [url, options] = fetchMock.mock.calls[1];
    expect(url).toBe(`${messagesProxyUrl}/messages`);
    const headers = new Headers(options?.headers);
    expect(headers.get('x-api-key')).toBe(apiKey);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    expect(headers.get('x-opencode-session')).toBe('ses_example');
    expect(headers.get('x-opencode-client')).toBe(identity);
    expect(JSON.parse(String(options?.body))).toMatchObject({
      model: 'MiniMax-M3',
      system: 'System',
      messages: [{ role: 'user', content: [{ type: 'text', text: userMessage.content }] }],
    });
    expect(ai.previewOperationRequest('rewrite', 'Text', [])).toMatchObject({
      endpoint: `${messagesProxyUrl}/messages`,
      body: { model: 'MiniMax-M3' },
    });
  });

  it.each([
    { changeTools: false, title: 'keeps the wire prefix when transport trims a signed continuation' },
    { changeTools: true, title: 'omits signed thinking if the tool definition changes' },
  ])('$title', async ({ changeTools }) => {
    const modelId = 'claude-haiku-5-5';
    const proxy = `https://budgeted-transport-${changeTools ? 'changed' : 'unchanged'}.example/v1`;
    const assistantContent: AnthropicAssistantBlock[] = [
      { type: 'thinking', thinking: 'Check the entry.', signature: 'signed-payload' },
      { type: 'redacted_thinking', data: 'redacted-payload' },
      { type: 'text', text: 'Checking.' },
      { type: 'tool_use', id: 'tool-1', name: 'read_entry', input: {} },
    ];
    const [thinking, redacted, ...unsignedContent] = assistantContent;
    const requests: AnthropicMessagesRequest[] = [];
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: modelId }] }))
      .mockImplementation(async (_url, options) => {
        const request: AnthropicMessagesRequest = JSON.parse(String(options?.body));
        requests.push(request);
        if (requests.length === 1) {
          return Response.json({ content: assistantContent, stop_reason: 'tool_use' });
        }
        const [first] = requests;
        const replaysThinking = request.messages.some(({ content }) => content.some(({ type }) =>
          type === 'thinking' || type === 'redacted_thinking'));
        const prefix = [request.system, request.tools, request.messages.slice(0, first.messages.length)];
        if (replaysThinking && JSON.stringify(prefix) !== JSON.stringify([first.system, first.tools, first.messages])) {
          return Response.json({ error: { message: 'Signed thinking prefix changed' } }, { status: 400 });
        }
        return Response.json({ content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' });
      });
    vi.stubGlobal('fetch', fetchMock);
    const ai = new AIService(setAIEndpointMode(config({
      openCodeGoProxyUrl: proxy, modelId, enableReasoning: true, enableStreaming: false,
    }), 'per-model'), { ...DEFAULT_SETTINGS.sampler, contextLength: 4096, maxTokens: 1024 });
    const oldReply = 'Earlier detail. '.repeat(1000);
    const prefix: ChatMessage[] = [
      { role: 'system', content: 'Use the entry.' },
      { role: 'user', content: 'Earlier question.' },
      { role: 'assistant', content: oldReply },
      userMessage,
    ];
    const tools = [{ name: 'read_entry', description: 'Read an entry' }];
    const first = await ai.chat(prefix, { contextLength: 2048 }, undefined, { tools });
    const toolResult = 'Entry content. '.repeat(2000);

    await expect(ai.chat([
      ...prefix,
      {
        role: 'assistant',
        content: first.content,
        reasoning_content: first.reasoning,
        anthropicContent: first.anthropicContent,
        tool_calls: [{ id: 'tool-1', function: { name: 'read_entry', arguments: '{}' } }],
      },
      { role: 'tool', content: toolResult, tool_call_id: 'tool-1' },
    ], undefined, undefined, {
      tools: changeTools ? [{ name: 'read_entry', description: 'Read an entry by ID' }] : tools,
    })).resolves.toMatchObject({ content: 'Done.' });

    const [initial, next] = requests;
    expect(initial.messages[1].content).toEqual([{ type: 'text', text: expect.stringMatching(/\.\.\.$/) }]);
    if (!changeTools) expect(next.messages.slice(0, initial.messages.length)).toEqual(initial.messages);
    expect(next.messages[3].content).toEqual(changeTools ? unsignedContent : [thinking, redacted, ...unsignedContent]);
    expect(next.messages[4].content).toEqual([{
      type: 'tool_result', tool_use_id: 'tool-1', content: expect.stringMatching(/\.\.\.$/),
    }]);
  });

  it('fetches the public catalog in either mode with CORS-allowed headers', async () => {
    vi.stubGlobal('window', {});
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ data: [{ id: 'minimax-m3' }] }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const selected = config();
    for (const ai of [selected, setAIEndpointMode(selected, 'per-model')]) {
      await service(ai).fetchModels();
    }
    for (const [url, options] of fetchMock.mock.calls) {
      expect(url).toBe(`${OPENCODE_GO_BASE_URL}/models`);
      expect(options?.headers).toEqual({
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      });
    }
  });

  it('explains a browser fetch failure and rejects proxy URLs that may expose credentials', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Load failed')));
    await expect(service(config({ apiKey: 'different-key' })).chat([userMessage])).rejects.toThrow('trusted Go proxy');
    expect(normalizeOpenCodeGoProxyUrl('http://proxy.example/v1')).toBeUndefined();
    expect(normalizeOpenCodeGoProxyUrl('https://user:secret@proxy.example/v1')).toBeUndefined();
    expect(normalizeOpenCodeGoProxyUrl('https://proxy.example/v1?redirect=destination')).toBeUndefined();
    expect(normalizeOpenCodeGoProxyUrl('http://127.0.0.1:8888/go/v1/')).toBe('http://127.0.0.1:8888/go/v1');
  });

  it('filters all non-chat types and keeps catalog rows without a type', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      data: [
        { id: 'decision-model', type: 'decision' },
        { id: 'image-model', type: 'image' },
        { id: 'embedding-model', type: 'embedding' },
        { id: 'untyped-model' },
        { id: 'chat-model', type: 'chat' },
      ],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const selected = config({ openCodeGoProxyUrl: 'https://filtered.example/v1' });
    await expect(service(selected).fetchModels()).resolves.toEqual([
      { id: 'chat-model', name: 'chat-model' },
      { id: 'untyped-model', name: 'untyped-model' },
    ]);
    expect(() => service({ ...selected, modelId: 'image-model' })
      .previewOperationRequest('rewrite', 'Text', [])).toThrow('only supports chat models');
  });

  it('rejects a saved non-chat model before inference even with a cold catalog', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      data: [{ id: 'embedding-model', type: 'embedding' }],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const coldProxy = 'https://cold.example/v1';
    const selected = config({ openCodeGoProxyUrl: coldProxy, modelId: 'embedding-model' });
    await expect(service(selected).chat([userMessage])).rejects.toThrow('only supports chat models');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${coldProxy}/models`]);
  });

  it.each(['KIMI-K3', 'kimi-k3'])('sends the catalog ID for a saved %s model', async (savedModelId) => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'kimi-k3' }] }))
      .mockImplementationOnce(async (_url, options) => JSON.parse(String(options?.body)).model === 'kimi-k3'
        ? completions()
        : Response.json({ error: { message: 'Unknown model' } }, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const proxy = 'https://model-casing.example/v1';
    const selected = config({ openCodeGoProxyUrl: proxy, modelId: savedModelId, apiKey: savedModelId });
    const ai = service(selected);

    await expect(ai.chat([userMessage])).resolves.toMatchObject({ content: 'Card' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${proxy}/models`, `${proxy}/chat/completions`]);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).model).toBe('kimi-k3');
    expect(ai.previewOperationRequest('rewrite', 'Text', []).body.model).toBe('kimi-k3');
    expect(selected.modelId).toBe(savedModelId);
  });

  it('rejects a saved model absent from both fresh and cached catalogs', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      data: [{ id: 'another-model' }],
    }));
    vi.stubGlobal('fetch', fetchMock);
    const proxy = 'https://missing-model.example/v1';
    const ai = service(config({ openCodeGoProxyUrl: proxy, modelId: 'removed-model' }));
    const message = 'The selected model is unavailable in the OpenCode Go catalog. Select a different model in AI Settings.';

    await expect(ai.chat([userMessage])).rejects.toThrow(message);
    expect(() => ai.previewOperationRequest('rewrite', 'Text', [])).toThrow(message);
    await expect(ai.chat([userMessage])).rejects.toThrow(message);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${proxy}/models`]);
  });

  it('allows inference for a saved model listed without a type', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [{ id: 'untyped-model' }] }))
      .mockResolvedValueOnce(completions());
    vi.stubGlobal('fetch', fetchMock);
    const proxy = 'https://untyped.example/v1';
    const ai = service(config({ openCodeGoProxyUrl: proxy, modelId: 'untyped-model' }));

    await expect(ai.chat([userMessage])).resolves.toMatchObject({ content: 'Card' });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${proxy}/models`, `${proxy}/chat/completions`]);
  });

  it('allows inference after a failed catalog load and checks eligibility when discovery recovers', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(completions())
      .mockResolvedValueOnce(Response.json({ data: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const proxy = 'https://catalog-failure.example/v1';
    const ai = service(config({ openCodeGoProxyUrl: proxy }));

    await expect(ai.chat([userMessage])).resolves.toMatchObject({ content: 'Card' });
    await expect(ai.chat([userMessage])).rejects.toThrow('unavailable in the OpenCode Go catalog');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `${proxy}/models`, `${proxy}/chat/completions`, `${proxy}/models`,
    ]);
  });
});
