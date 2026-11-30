import { describe, expect, it } from 'vitest';
import { normalizeCardTargetLanguage, normalizeUILanguage, resolveUILanguage } from '../../src/i18n/languages';
import { translate } from '../../src/i18n/translate';
import { displayTag } from '../../src/i18n/tagGlossary';
import { FIELD_HELP } from '../../src/components/editor/lorebook/fieldHelp';

describe('UI languages', () => {
  it('detects Korean browser locales and respects explicit overrides', () => {
    expect(resolveUILanguage('auto', 'ko-KR')).toBe('ko');
    expect(resolveUILanguage('auto', 'de-DE')).toBe('en');
    expect(resolveUILanguage('en', 'ko-KR')).toBe('en');
    expect(resolveUILanguage('ko', 'en-US')).toBe('ko');
    expect(normalizeUILanguage(undefined)).toBe('auto');
    expect(normalizeCardTargetLanguage(undefined)).toBe('en');
  });

  it('translates known messages and falls back to English with literal macros', () => {
    expect(translate('ko', 'Cancel')).toBe('취소');
    expect(translate('en', 'Cancel')).toBe('Cancel');
    expect(translate('ko', 'Missing {value} {{char}} ${value}', { value: 'sample' })).toBe(
      'Missing sample {{char}} ${value}',
    );
  });

  it('localizes context help and all lorebook field help in Korean', () => {
    expect(translate('ko', 'Nothing selected. Pick sections below for {chat} and the AI toolbar.', {
      chat: 'Orion',
    })).toBe('선택된 섹션이 없습니다. 아래에서 Orion과 AI 도구 모음에 보낼 섹션을 선택하세요.');
    expect(translate('ko', 'Could not load custom context from storage.')).toBe('저장소에서 사용자 지정 컨텍스트를 불러오지 못했습니다.');
    expect(translate('ko', 'Non-recursable')).toBe('재귀 활성화 차단');
    const help = Object.values(FIELD_HELP).flatMap((value) =>
      typeof value === 'string' ? [value] : Object.values(value),
    );
    for (const text of help) expect(translate('ko', text)).not.toBe(text);
  });
});

describe('tag display', () => {
  it('keeps the original token and adds a Korean gloss for known tags', () => {
    expect(displayTag('male', 'ko')).toBe('male (남성)');
    expect(displayTag('sci_fi', 'ko', 'sci fi')).toBe('sci_fi (공상 과학)');
    expect(displayTag('sci_fi', 'en', 'sci fi')).toBe('sci fi');
    expect(displayTag('custom-tag', 'ko')).toBe('custom-tag');
  });
});
