import React, { useImperativeHandle, useRef, useState } from 'react';
import type { EmbeddedDraftBase } from '../../../services/LorebookAttachmentService';

export interface NumberFieldHandle {
  flush: () => void;
}

/**
 * Integer input that keeps the typed text while focused, so clearing or typing "-"
 * doesn't snap to a fallback. Valid in-range values commit as you type. Blur and
 * draft flush commit the fallback or clamp a buffered value.
 */
export function NumberField({
  value,
  onCommit,
  draftBase,
  ref,
  fallback,
  min,
  max,
  className,
  ariaLabel,
}: {
  value: number;
  onCommit: (next: number, base?: EmbeddedDraftBase) => void;
  draftBase?: EmbeddedDraftBase;
  ref?: React.Ref<NumberFieldHandle>;
  fallback: number;
  min?: number;
  max?: number;
  className?: string;
  ariaLabel?: string;
}): React.ReactElement {
  const [draft, setDraft] = useState<string | null>(null);
  const buffered = useRef<{ text: string; base?: EmbeddedDraftBase } | null>(null);

  const clamp = (num: number) =>
    Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min ?? Number.NEGATIVE_INFINITY, num));

  const flush = () => {
    const pending = buffered.current;
    buffered.current = null;
    setDraft(null);
    if (!pending) return;
    const num = parseInt(pending.text, 10);
    const next = Number.isNaN(num) ? fallback : clamp(num);
    if (next !== value) onCommit(next, pending.base);
  };
  useImperativeHandle(ref, () => ({ flush }));

  return (
    <input
      type="number"
      min={min}
      max={max}
      aria-label={ariaLabel}
      value={draft ?? String(value)}
      onChange={(e) => {
        const text = e.target.value;
        const base = buffered.current ? buffered.current.base : draftBase;
        setDraft(text);
        const num = parseInt(text, 10);
        if (Number.isNaN(num) || num !== clamp(num)) {
          buffered.current = { text, base };
          return;
        }
        buffered.current = null;
        if (num !== value) onCommit(num, base);
      }}
      onBlur={flush}
      className={className}
    />
  );
}
