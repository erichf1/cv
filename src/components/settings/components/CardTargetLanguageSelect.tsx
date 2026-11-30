import { useLocale } from '../../../i18n';
import { normalizeCardTargetLanguage, type Language } from '../../../i18n/languages';

interface CardTargetLanguageSelectProps {
  value: Language;
  onChange: (value: Language) => void;
  disabled?: boolean;
}

export function CardTargetLanguageSelect({ value, onChange, disabled }: CardTargetLanguageSelectProps) {
  const { t } = useLocale();
  return (
    <label className="flex items-center justify-between gap-3 text-sm font-medium text-fg">
      <span>{t('Card target language')}</span>
      <select
        value={value}
        onChange={(event) => onChange(normalizeCardTargetLanguage(event.target.value))}
        disabled={disabled}
        className="rounded-lg border border-border-strong bg-bg px-3 py-2 text-sm text-fg focus:outline-none focus:ring-2 focus:ring-accent/50 disabled:opacity-50"
      >
        <option value="en" lang="en">English</option>
        <option value="ko" lang="ko">한국어</option>
      </select>
    </label>
  );
}
