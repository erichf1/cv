import type { ChatMessage } from '../components/ai/types';
import { abortResponseStats, clipCommitReasoning, computeResponseStats, generateMessageId } from '../components/ai/utils';
import { characterDb } from '../db';
import type { AIConfig, Character, VaultLorebook } from '../db/characterTypes';
import type { ChatRun } from '../db/chatRunTypes';
import { chatRunRepository } from './ChatRunRepository';
import { customContextService, formatCustomContextChunk } from './CustomContextService';
import { AIError, type AIService } from './AIService';
import { normalizeCardBook } from './LorebookConverter';
import { validateVaultSource } from './LorebookAttachmentService';
import { getProviderSelectionId } from './providers';

export const ASSISTANT_TURN_START_DELAY_MS = 600;

/**
 * Get context content for AI from selected sections.
 *
 * Lorebook and alternate greetings are emitted as **multiple chunks** (one
 * per entry/greeting) so AIService can fit a prefix of them into the budget
 * instead of all-or-nothing dropping a 100k+ blob.
 */
export function characterContextChunks(character: Character, sectionIds: readonly string[]): string[] {
  const chunks: string[] = [];
  const push = (content: string) => {
    if (content && content.trim().length > 0) chunks.push(content);
  };

  for (const sectionId of sectionIds) {
    const spec = character.data.spec;
    switch (sectionId) {
      case 'name':
        push(`Character Name: ${spec.name}`);
        break;
      case 'description':
        push(`Description:\n${spec.description}`);
        break;
      case 'personality':
        push(`Personality:\n${spec.personality}`);
        break;
      case 'scenario':
        push(`Scenario:\n${spec.scenario}`);
        break;
      case 'first_mes':
        push(`First Message:\n${spec.first_mes}`);
        break;
      case 'mes_example':
        push(`Message Examples:\n${spec.mes_example}`);
        break;
      case 'system_prompt':
        push(`System Prompt:\n${spec.system_prompt}`);
        break;
      case 'post_history_instructions':
        push(`Post-History Instructions:\n${spec.post_history_instructions}`);
        break;
      case 'alternate_greetings': {
        const greetings = spec.alternate_greetings ?? [];
        const nonEmpty = greetings.filter((g) => g && g.trim().length > 0);
        if (nonEmpty.length === 0) break;
        // Separate chunks so a long greeting list can partially fit
        push('Alternate Greetings:');
        nonEmpty.forEach((greeting, index) => {
          push(`Greeting ${index + 1}:\n${greeting}`);
        });
        break;
      }
      case 'physical_description':
        push(`Physical Description:\n${spec.physical_description}`);
        break;
      case 'avatar':
        if (spec.avatar) push(`Avatar URL: ${spec.avatar}`);
        break;
      case 'creator_notes':
        if (spec.creator_notes) push(`Creator Notes:\n${spec.creator_notes}`);
        break;
      case 'creator':
        if (spec.creator) push(`Creator: ${spec.creator}`);
        break;
      case 'character_version':
        if (spec.character_version) push(`Version: ${spec.character_version}`);
        break;
      case 'tags':
        if (spec.tags?.length) push(`Tags: ${spec.tags.join(', ')}`);
        break;
      case 'lorebook': {
        const book = normalizeCardBook(character.data.characterBook);
        if (!book || book.entries.length === 0) break;

        const enabledEntries = book.entries.filter(
          (e) => e.enabled && e.extensions?.context_enabled !== false
        );
        if (enabledEntries.length === 0) break;

        // Header as its own small chunk, then one chunk per entry
        let header = `Lorebook: ${book.name || 'Character Lore'}`;
        if (book.description) header += `\n${book.description}`;
        push(header);

        for (const entry of enabledEntries) {
          let block = `[Entry ${entry.id}]`;
          if (entry.name) block += ` ${entry.name}`;
          block += '\n';
          block += `Keys: ${entry.keys.join(', ')}\n`;
          if (entry.comment) block += `Note: ${entry.comment}\n`;
          block += entry.content;
          push(block);
        }
        break;
      }
      default:
        break;
    }
  }

  return chunks;
}

export function lorebookContextChunks(lorebook: VaultLorebook): string[] {
  const book = normalizeCardBook(lorebook.book);
  const chunks: string[] = [];
  const header = `Standalone Lorebook: ${book.name || lorebook.name || 'World Info'}`;
  chunks.push(book.description ? `${header}\n${book.description}` : header);
  for (const entry of book.entries || []) {
    if (entry.extensions?.context_enabled === false) continue;
    if (!entry.enabled) continue;
    const title = entry.comment || entry.name || `Entry ${entry.id}`;
    const keys = entry.keys?.length ? `Keys: ${entry.keys.join(', ')}\n` : '';
    const secondary =
      entry.selective && entry.secondary_keys?.length
        ? `Secondary keys: ${entry.secondary_keys.join(', ')}\n`
        : '';
    chunks.push(`### ${title}\n${keys}${secondary}${entry.content || ''}`);
  }
  return chunks;
}

export interface OrionContextSelection {
  sectionIds: readonly string[];
  customContextIncluded: boolean;
}

export async function readSavedOrionContext(run: ChatRun, selection?: OrionContextSelection): Promise<string[]> {
  const owners = run.ownerType === 'character' ? characterDb.characters : characterDb.lorebooks;
  const customContext = run.ownerType === 'character' ? characterDb.characterCustomContext : characterDb.lorebookCustomContext;
  const includesVault = run.ownerType === 'lorebook' && selection?.sectionIds.includes('lorebook');
  const tables = [owners, characterDb.chatRuns, ...(selection?.customContextIncluded ? [customContext] : []),
    ...(includesVault ? [characterDb.characterLorebookAttachments, characterDb.characterListIndex] : [])];
  return characterDb.transaction('r', tables, async () => {
    const accepted = await chatRunRepository.guard(run, false);
    const owner = await owners.get(run.ownerId);
    if (!owner || owner.createdAt !== accepted.ownerBase?.createdAt || owner.updatedAt !== accepted.ownerBase.updatedAt) {
      throw new AIError('The chat owner changed before Orion could respond. Send again to use the updated context.', 'unknown');
    }
    if (includesVault && 'book' in owner) {
      await validateVaultSource({ id: run.ownerId, ...accepted.ownerBase }, owner, true);
    }
    const sections = selection?.sectionIds ?? [];
    const chunks = sections.length && 'data' in owner ? characterContextChunks(owner, sections)
      : sections.includes('lorebook') && 'book' in owner ? lorebookContextChunks(owner) : [];
    if (selection?.customContextIncluded) {
      const content = await customContextService.getEnabledContent(run.ownerId, run.ownerType);
      if (content) chunks.push(formatCustomContextChunk(content));
    }
    return chunks;
  });
}

export async function resolveContextAtCallTime(
  getContextContent: ((entryIds: string[]) => Promise<string[]>) | undefined,
  contextEntryIds: string[],
  customContextIncluded = false,
): Promise<string[]> {
  if (!getContextContent || (!contextEntryIds.length && !customContextIncluded)) return [];
  try {
    return await getContextContent(contextEntryIds);
  } catch (error) {
    console.error('Failed to resolve AI context:', error);
    return [];
  }
}

export async function runOrionTurn(options: {
  service: AIService;
  config: AIConfig;
  question: string;
  history: ChatMessage[];
  readContext: () => Promise<string[]>;
  signal: AbortSignal;
  beforeRequest: () => Promise<void>;
  onStreamStart: () => void;
  onChunk: (chunk: { content?: string; reasoning?: string }) => void;
  readStream: () => { content: string; reasoning: string };
  commit: (message: ChatMessage) => void;
}): Promise<void> {
  const { service, config, question, history, readContext, signal, beforeRequest, onStreamStart, onChunk, readStream, commit } = options;
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ASSISTANT_TURN_START_DELAY_MS);
    if (signal.aborted) finish();
    else signal.addEventListener('abort', finish, { once: true });
  });
  if (signal.aborted) return;

  const streaming = config.enableStreaming ?? true;
  const requestStartTime = Date.now();
  let firstTokenTime: number | null = null;
  const makeMessage = (content: string, reasoning: string | undefined): ChatMessage => ({
    id: generateMessageId(),
    role: 'assistant',
    content,
    reasoning: clipCommitReasoning(reasoning),
    timestamp: Date.now(),
    suppressInitialAnimation: streaming,
  });

  try {
    await beforeRequest();
    const context = await readContext();
    if (signal.aborted) return;
    onStreamStart();
    let acceptingChunks = true;
    const result = await service.askAIWithConversation(
      question, context, history.map(({ role, content }) => ({ role, content })), undefined,
      streaming ? (chunk) => {
        if (!acceptingChunks || signal.aborted) return;
        firstTokenTime ??= Date.now();
        onChunk(chunk);
      } : undefined,
    ).finally(() => { acceptingChunks = false; });
    if (signal.aborted) throw new AIError('Request was cancelled', 'unknown');
    const streamed = readStream();
    const content = result.content || streamed.content;
    const reasoning = streaming && streamed.reasoning ? streamed.reasoning : result.reasoning;
    commit({
      ...makeMessage(content, reasoning),
      stats: computeResponseStats({
        content, reasoning, requestStartTime, firstTokenTime,
        modelId: config.modelId,
        providerId: getProviderSelectionId(config, result.provider),
      }),
    });
  } catch (error) {
    if (!signal.aborted && !(error instanceof AIError && error.message === 'Request was cancelled')) throw error;
    const { content, reasoning } = readStream();
    if (content || reasoning) {
      commit({
        ...makeMessage(content, reasoning),
        stats: abortResponseStats({ requestStartTime, firstTokenTime, modelId: config.modelId, providerId: getProviderSelectionId(config) }),
      });
    }
  }
}
