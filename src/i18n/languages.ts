export type Language = 'en' | 'ko';
export type UILanguage = 'auto' | Language;

export const DEFAULT_UI_LANGUAGE: UILanguage = 'auto';
export const DEFAULT_CARD_TARGET_LANGUAGE: Language = 'en';

export function normalizeUILanguage(value: unknown): UILanguage {
  return value === 'en' || value === 'ko' ? value : DEFAULT_UI_LANGUAGE;
}

export function normalizeCardTargetLanguage(value: unknown): Language {
  return value === 'ko' ? value : DEFAULT_CARD_TARGET_LANGUAGE;
}

export function resolveUILanguage(preference: UILanguage, browserLanguage: string): Language {
  if (preference !== 'auto') return preference;
  return /^ko(?:-|$)/i.test(browserLanguage) ? 'ko' : 'en';
}
