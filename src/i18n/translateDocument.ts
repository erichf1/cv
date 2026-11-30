import { translate, type Translate } from './translate';

export const translateDocument: Translate = (source, values) =>
  translate(typeof document !== 'undefined' && document.documentElement.lang === 'ko' ? 'ko' : 'en', source, values);
