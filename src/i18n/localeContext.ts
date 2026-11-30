import { createContext } from 'react';
import { resolveUILanguage, type Language } from './languages';
import { translate, type Translate } from './translate';

export interface Locale {
  language: Language;
  t: Translate;
}

export function getBrowserLocale(): Language {
  return resolveUILanguage('auto', typeof navigator === 'undefined' ? '' : navigator.language);
}

export function createLocale(language: Language): Locale {
  return { language, t: (source, values) => translate(language, source, values) };
}

export const LocaleContext = createContext(createLocale(getBrowserLocale()));
