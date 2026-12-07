import { useEffect, useId, useState } from 'react';
import { Activity, X } from 'lucide-react';
import { agentSessionService, useChatActivity } from '../../agent';
import { chatRunIsActive, type ChatRun, type ChatRunStatus } from '../../db/chatRunTypes';
import { useLocale } from '../../i18n';
import { ChatEditorHandoffSuperseded } from '../../utils/chatSessionFlush';

const statusText: Record<ChatRunStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  stopping: 'Stopping',
  needs_review: 'Needs review',
  completed: 'Completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
};

export function ChatActivity({ onOpen, inert }: { onOpen: (row: ChatRun) => Promise<void>; inert: boolean }) {
  const { t } = useLocale();
  const rows = useChatActivity();
  const [expanded, setExpanded] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState(false);
  const panelId = useId();
  const visible = rows.filter((row) => !row.dismissed).sort((left, right) =>
    Number(chatRunIsActive(right)) - Number(chatRunIsActive(left)) || right.updatedAt - left.updatedAt,
  );
  const active = visible.filter(chatRunIsActive).length;
  const showActivity = visible.length > 0 || (expanded && (opening || error));
  const announcement = visible.map((row) => `${row.ownerName} · ${t(statusText[row.status])}`).join(', ');

  useEffect(() => agentSessionService.start(), []);

  async function open(row: ChatRun) {
    setOpening(true);
    setError(false);
    try {
      await onOpen(row);
      setExpanded(false);
    } catch (error) {
      if (!(error instanceof ChatEditorHandoffSuperseded)) setError(true);
    } finally {
      setOpening(false);
    }
  }

  return (
    <div inert={inert} className={`fixed bottom-3 left-3 flex max-w-[calc(100vw-1.5rem)] flex-col items-start gap-2 ${inert ? 'z-30' : 'z-40'}`}>
      <span className="sr-only" aria-live="polite">{announcement}</span>
      {expanded && showActivity && (
        <section id={panelId} aria-label={t('Chat activity')} className="max-h-[60dvh] w-80 max-w-full overflow-y-auto rounded-lg border border-border bg-bg p-2 shadow-lg">
          {error && <p role="alert" className="px-2 py-1 text-sm">{t('Could not open this chat.')}</p>}
          <ul className="divide-y divide-border">
            {visible.map((row) => (
              <li key={row.id} className="flex items-center gap-1 py-1">
                <button type="button" disabled={opening} onClick={() => void open(row)} className="min-w-0 flex-1 rounded p-2 text-left hover:bg-hover focus-visible:outline">
                  <span className="block truncate text-sm font-medium">{row.ownerName} · {row.panel === 'agent' ? t('Agent') : 'Orion'}</span>
                  <span className="block truncate text-xs text-fg-muted">
                    {t(statusText[row.status])}
                    {row.detail && (row.status === 'running' || row.status === 'failed') ? ` · ${t(row.detail)}` : ''}
                  </span>
                </button>
                {chatRunIsActive(row) ? (
                  <button type="button" disabled={row.status === 'stopping'} onClick={() => void agentSessionService.stop(row).catch(() => setError(true))} className="rounded border border-border px-2 py-1 text-xs">
                    {t('Stop')}
                  </button>
                ) : !row.review && (
                  <button type="button" aria-label={t('Dismiss chat activity')} onClick={() => void agentSessionService.dismiss(row).catch(() => setError(true))} className="rounded p-1 hover:bg-hover">
                    <X size={16} />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {showActivity && (
        <button type="button" aria-label={t('Chat activity')} aria-expanded={expanded} aria-controls={expanded ? panelId : undefined} onClick={() => {
          if (expanded) setError(false);
          setExpanded(!expanded);
        }} className="flex items-center gap-2 rounded-full border border-border bg-bg px-3 py-2 text-sm shadow-lg">
          <Activity size={16} aria-hidden="true" />
          {active > 0 && <span>{active}</span>}
        </button>
      )}
    </div>
  );
}
