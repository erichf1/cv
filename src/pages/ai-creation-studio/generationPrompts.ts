/**
 * @fileoverview Prompt templates for AI character generation
 * @module @pages/ai-creation-studio/generationPrompts
 */

import type { GenerationStyleTags, PerspectiveTag, TenseTag } from './tags/tagData';
import { DEFAULT_STUDIO_PROMPTS, type CharacterSpec, type StudioPrompts } from '../../db/characterTypes';
import type { Language } from '../../i18n/languages';
import type { ChatMessage } from '../../services/AIService';
import { withCardTargetLanguage } from '../../services/cardLanguagePrompts';
import { KOREAN_STUDIO_PROMPTS } from './koreanStudioPrompts';
import type { GenerationField } from './types';

export type StudioPromptKey = keyof StudioPrompts;

export interface StudioTemplateVars {
  concept: string;
  name: string;
  description: string;
  styleBlock: string;
  narrationRule: string;
  firstMessageBlock: string;
}

export const STUDIO_PROMPT_REQUIRED_VARS: Record<StudioPromptKey, string[]> = {
  system: [],
  name: ['concept'],
  description: ['concept', 'name'],
  first_mes: ['concept', 'name', 'description'],
  mes_example: ['concept', 'name', 'description'],
};

export const STUDIO_PROMPT_OPTIONAL_VARS: Record<StudioPromptKey, Array<keyof StudioTemplateVars>> = {
  system: [],
  name: [],
  description: ['styleBlock'],
  first_mes: ['styleBlock', 'narrationRule'],
  mes_example: ['styleBlock', 'narrationRule', 'firstMessageBlock'],
};

export function renderStudioTemplate(
  template: string,
  vars: Partial<StudioTemplateVars>
): string {
  return template.replace(/\$\{(\w+)\}/g, (token, key: string) =>
    Object.hasOwn(vars, key) ? vars[key as keyof StudioTemplateVars] ?? '' : token,
  );
}

export function buildRevisionBlock(previous: string | undefined, note: string, language?: Language): string {
  const previousBlock = previous?.trim() ? `\n\nPrevious version:\n${previous.trim()}` : '';
  if (language === 'ko') {
    return `\n\n<revision>${previousBlock}\n\n다음 메모를 반영해 새 버전을 작성한다. ${note.trim()}\n메모가 바꾸라고 하지 않은 내용은 유지하고 위의 작성 규칙도 지킨다.\n</revision>`;
  }
  return `\n\n<revision>${previousBlock}\n\nWrite a new version that follows this note: ${note.trim()}\nKeep everything the note does not ask to change, and follow all the rules above.\n</revision>`;
}

export function replaceNameWithCharMacro(text: string, name: string): string {
  const full = name.trim();
  if (!full) return text;
  const parts = full.split(/\s+/).filter((part) => part !== full && part.length >= 3 && /^\p{Lu}/u.test(part));
  let out = text;
  for (const part of [full, ...parts]) {
    const escaped = part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'gu'), '{{char}}');
  }
  return out;
}

export function validateStudioPrompts(prompts: Partial<Record<StudioPromptKey, string>>): string | null {
  const errors: string[] = [];
  const keys = Object.keys(STUDIO_PROMPT_REQUIRED_VARS) as StudioPromptKey[];
  for (const key of keys) {
    const template = prompts[key] ?? '';
    if (!template.trim()) {
      errors.push(`Studio ${key} prompt must not be empty`);
      continue;
    }
    for (const variable of STUDIO_PROMPT_REQUIRED_VARS[key]) {
      if (!template.includes(`\${${variable}}`)) {
        errors.push(`Studio ${key} prompt must contain \${${variable}}`);
      }
    }
  }
  return errors.length > 0 ? errors.join('\n') : null;
}

const TENSE_RULES: Record<TenseTag, string> = {
  present_tense: 'Present tense for narration and actions ("she turns").',
  past_tense: 'Past tense for narration and actions ("she turned").',
};

const KOREAN_TENSE_RULES: Record<TenseTag, string> = {
  present_tense: '내레이션과 행동을 현재형으로 쓴다.',
  past_tense: '내레이션과 행동을 과거형으로 쓴다.',
};

const KOREAN_PERSPECTIVE_RULES: Record<PerspectiveTag, string> = {
  first_person: '캐릭터가 자신의 입장에서 말하는 1인칭으로 쓴다.',
  second_person: '2인칭으로 쓰며, 2인칭 표현은 {{user}}를 가리킨다.',
  third_person: '캐릭터를 관찰하는 3인칭으로 쓴다.',
  first_person_you: '캐릭터의 1인칭 시점으로 쓰고 {{user}}를 2인칭으로 부른다.',
};

const KOREAN_DESCRIPTION_PERSPECTIVE_RULES: Record<PerspectiveTag, string> = {
  first_person: '캐릭터가 자신을 소개하는 1인칭으로 쓴다.',
  first_person_you: '캐릭터의 1인칭 시점을 사용한다. 플레이어를 2인칭으로 부르지 않고 {{user}}라고 쓴다.',
  second_person: '캐릭터를 3인칭으로 묘사한다. 독자에게 직접 말을 걸지 않는다.',
  third_person: '캐릭터를 3인칭으로 묘사한다. 독자에게 직접 말을 걸지 않는다.',
};

function requireStyleTags(perspective: PerspectiveTag | null, tense: TenseTag | null): asserts perspective is PerspectiveTag {
  if (!perspective || !tense) {
    throw new Error('Generation style requires one perspective tag and one tense tag.');
  }
}

export function buildGenerationStyleInstructions(
  perspective: PerspectiveTag | null,
  tense: TenseTag | null,
  language?: Language,
): string {
  requireStyleTags(perspective, tense);
  if (language === 'ko') return `\n\nStyle:\n- ${KOREAN_PERSPECTIVE_RULES[perspective]}\n- ${KOREAN_TENSE_RULES[tense!]}`;
  const perspectiveRules: Record<PerspectiveTag, string> = {
    first_person: 'First person, as the character (I, me, my).',
    second_person: 'Second person: "you" is {{user}}.',
    third_person: 'Third person (he, she, they).',
    first_person_you: 'First person, as the character (I, me, my), calling {{user}} "you".',
  };
  return `\n\nStyle:\n- ${perspectiveRules[perspective]}\n- ${TENSE_RULES[tense!]}`;
}

export function buildDescriptionStyleInstructions(
  perspective: PerspectiveTag | null,
  tense: TenseTag | null,
  language?: Language,
): string {
  requireStyleTags(perspective, tense);
  if (language === 'ko') {
    const tenseRule = tense === 'present_tense' ? '현재형으로 쓴다.' : '과거형으로 쓴다.';
    return `\n\nStyle:\n- ${KOREAN_DESCRIPTION_PERSPECTIVE_RULES[perspective]}\n- ${tenseRule}`;
  }
  const perspectiveRules: Record<PerspectiveTag, string> = {
    first_person: 'First person, as the character (I, me, my).',
    first_person_you: 'First person, as the character (I, me, my). Call the player {{user}}, never "you".',
    second_person: 'Third person, describing the character. Never address the reader as "you".',
    third_person: 'Third person, describing the character. Never address the reader as "you".',
  };
  return `\n\nStyle:\n- ${perspectiveRules[perspective]}\n- ${tense === 'present_tense' ? 'Present tense.' : 'Past tense.'}`;
}

export function buildNarrationFormatInstruction(perspective: PerspectiveTag | null, language?: Language): string {
  switch (perspective) {
    case 'first_person':
    case 'third_person':
      return language === 'ko'
        ? '플레이어를 2인칭으로 부르지 않고 {{user}}로 표시한다.'
        : 'Refer to {{user}} as {{user}}, not "you".';
    case 'second_person':
      return language === 'ko'
        ? '{{user}}는 이미 장면에 있다. {{user}}가 보고 듣거나 몸으로 느끼는 것을 묘사할 때만 2인칭을 사용한다. {{user}}의 행동, 말, 결정은 대신 쓰지 않는다.'
        : '{{user}} is already in the scene. Use "you" only for what {{user}} sees, hears, or physically senses, never for what they do, say, or decide.';
    case 'first_person_you':
      return language === 'ko' ? '2인칭 표현은 {{user}}를 가리킨다.' : '"You" is {{user}}.';
    default:
      throw new Error('Generation style requires a valid perspective tag.');
  }
}

export function buildStudioMessages(
  prompts: StudioPrompts,
  field: GenerationField,
  concept: string,
  data: Partial<CharacterSpec>,
  style: GenerationStyleTags,
  language: Language,
  revision?: { previous?: string; note: string },
): ChatMessage[] {
  const template = (key: StudioPromptKey) =>
    language === 'ko' && prompts[key] === DEFAULT_STUDIO_PROMPTS[key]
      ? KOREAN_STUDIO_PROMPTS[key]
      : prompts[key];
  const { perspective, tense } = style;
  const vars: Partial<StudioTemplateVars> = { concept };
  if (field !== 'name') {
    vars.name = data.name || '';
    vars.styleBlock = field === 'description'
      ? buildDescriptionStyleInstructions(perspective, tense, language)
      : buildGenerationStyleInstructions(perspective, tense, language);
  }
  if (field === 'first_mes' || field === 'mes_example') {
    vars.description = data.description || '';
    vars.narrationRule = buildNarrationFormatInstruction(perspective, language);
    vars.firstMessageBlock = field === 'mes_example' && data.first_mes
      ? `\nOpening message:\n${data.first_mes}`
      : '';
  }
  const revisionBlock = revision ? buildRevisionBlock(revision.previous, revision.note, language) : '';
  return [
    { role: 'system', content: withCardTargetLanguage(template('system'), language) },
    { role: 'user', content: renderStudioTemplate(template(field), vars) + revisionBlock },
  ];
}
