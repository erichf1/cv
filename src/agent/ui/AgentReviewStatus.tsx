import type { ReactElement } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useLocale } from '../../i18n';

export function AgentReviewStatus({
  requireReview,
  pendingCount,
  onOpen,
}: {
  requireReview: boolean;
  pendingCount: number | null;
  onOpen: () => void;
}): ReactElement | null {
  const { t } = useLocale();
  if (pendingCount != null) {
    return (
      <button
        type="button"
        onClick={onOpen}
        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-warning-soft px-2 py-1 text-xs font-medium text-warning-soft-fg"
        title={t('{pendingCount} agent edit{value2} waiting for review', { pendingCount, value2: pendingCount === 1 ? '' : 's' })}
      >
        <ShieldCheck className="h-3.5 w-3.5" />
        {t('Review')}{' '}{pendingCount}
      </button>
    );
  }
  if (!requireReview) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-lg bg-accent-soft p-1.5 text-accent"
      title={t('Agent edits need your review before they are applied (Settings → Character Workspace)')}
      aria-label={t('Review required')}
      role="img"
    >
      <ShieldCheck className="h-3.5 w-3.5" />
    </span>
  );
}
