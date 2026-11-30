// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, DEFAULT_STUDIO_SETTINGS } from '../../src/db/characterTypes';
import { useAIGeneration } from '../../src/pages/ai-creation-studio/useAIGeneration';
import { characterSettingsService } from '../../src/services/CharacterSettingsService';
import { OPENCODE_GO_BASE_URL } from '../../src/services/providers';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('uses one OpenCode Go session per Studio run and rotates it for a new run', async () => {
  const proxy = 'https://studio-proxy.example/v1';
  vi.spyOn(characterSettingsService, 'getAISettings').mockResolvedValue({
    ...DEFAULT_SETTINGS.ai,
    baseUrl: OPENCODE_GO_BASE_URL,
    openCodeGoProxyUrl: proxy,
    modelId: 'chat-model',
    enableStreaming: false,
  });
  vi.spyOn(characterSettingsService, 'getSamplerSettings').mockResolvedValue(DEFAULT_SETTINGS.sampler);
  vi.spyOn(characterSettingsService, 'getStudioSettings').mockResolvedValue({
    ...DEFAULT_STUDIO_SETTINGS,
    enabledFields: { name: true, description: true, first_mes: false, mes_example: false },
  });
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) =>
    url === `${proxy}/models`
      ? Response.json({ data: [{ id: 'chat-model', type: 'chat' }] })
      : Response.json({ choices: [{ message: { content: 'Studio output' } }] }),
  );
  vi.stubGlobal('fetch', fetchMock);
  const { result } = renderHook(useAIGeneration);
  await waitFor(() => expect(result.current.isConfigured).toBe(true));

  for (const concept of ['First concept', 'Second concept']) {
    await act(async () => {
      await result.current.start(concept, { perspective: 'third_person', tense: 'present_tense' });
    });
    expect(result.current.state.status).toBe('complete');
  }

  const ids = fetchMock.mock.calls
    .filter(([url]) => url === `${proxy}/chat/completions`)
    .map(([, init]) => new Headers(init?.headers).get('x-opencode-session'));
  expect(ids).toHaveLength(4);
  expect(ids[0]).toMatch(/^ses_[0-9a-f]+$/);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).toMatch(/^ses_[0-9a-f]+$/);
  expect(ids[2]).not.toBe(ids[0]);
  expect(ids[3]).toBe(ids[2]);
});
