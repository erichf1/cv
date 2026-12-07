import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import { liveQuery } from 'dexie';

/** Keep explicit reads and local edits ordered with observed library updates. */
export function useLibraryList<T>(read: () => Promise<T[]>, onError: (error: Error) => void, errorMessage: string) {
  const [items, setItems] = useState<T[]>([]);
  const sequence = useRef(0);
  const published = useRef(0);

  const publish = useCallback((next: SetStateAction<T[]>) => {
    published.current = ++sequence.current;
    setItems(next);
  }, []);

  const refresh = useCallback(async () => {
    const ticket = ++sequence.current;
    try {
      const next = await read();
      if (ticket < published.current) return;
      published.current = ticket;
      setItems(next);
    } catch (error) {
      if (ticket >= published.current) onError(error instanceof Error ? error : new Error(errorMessage));
    }
  }, [errorMessage, onError, read]);

  const closeObservation = useCallback(() => {
    published.current = ++sequence.current;
  }, []);

  useEffect(() => {
    const subscription = liveQuery(read).subscribe({ next: publish, error: onError });
    return () => {
      closeObservation();
      subscription.unsubscribe();
    };
  }, [closeObservation, onError, publish, read]);

  return [items, refresh, publish] as const;
}
