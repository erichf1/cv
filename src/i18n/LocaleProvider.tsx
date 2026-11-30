import { useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { liveQuery } from 'dexie';
import { characterDb } from '../db/CharacterDatabase';
import { DEFAULT_UI_LANGUAGE, normalizeUILanguage, type UILanguage } from './languages';
import { createLocale, getBrowserLocale, LocaleContext } from './localeContext';

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [browserLanguage, setBrowserLanguage] = useState(getBrowserLocale);
  const [preference, setPreference] = useState<UILanguage>(DEFAULT_UI_LANGUAGE);
  const language = preference === 'auto' ? browserLanguage : preference;
  const locale = useMemo(() => createLocale(language), [language]);

  useEffect(() => {
    const updateBrowserLanguage = () => setBrowserLanguage(getBrowserLocale());
    window.addEventListener('languagechange', updateBrowserLanguage);
    const subscription = liveQuery(() => characterDb.settings.get('app-settings')).subscribe({
      next: (settings) => {
        setPreference(normalizeUILanguage(settings?.ui?.language));
      },
      error: () => setPreference(DEFAULT_UI_LANGUAGE),
    });
    return () => {
      window.removeEventListener('languagechange', updateBrowserLanguage);
      subscription.unsubscribe();
    };
  }, []);

  useLayoutEffect(() => {
    document.documentElement.lang = locale.language;
  }, [locale.language]);

  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}
