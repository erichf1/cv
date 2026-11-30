import { ko } from './ko';
import type { Language } from './languages';

export type TranslationValues = Readonly<Record<string, string | number>>;
export type Translate = (source: string, values?: TranslationValues) => string;

const korean: Readonly<Record<string, string>> = ko;

export function translate(language: Language, source: string, values?: TranslationValues): string {
  const message = language === 'ko' && Object.hasOwn(korean, source) ? korean[source] : source;
  if (!values) return message;
  return message.replace(/(?<![{$])\{([a-zA-Z][\w]*)\}(?!\})/g, (token, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : token,
  );
}
