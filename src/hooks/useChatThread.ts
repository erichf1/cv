import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { agentSessionService } from '../agent';
import type { ChatOwnerType, ChatPanel } from '../db/characterTypes';

export function useChatThread(ownerType: ChatOwnerType, ownerId: string, panel: ChatPanel, durable = true) {
  const thread = useMemo(() => agentSessionService.open({ ownerType, ownerId, panel }, durable), [ownerType, ownerId, panel, durable]);
  const subscribe = useCallback((listener: () => void) => agentSessionService.attach(thread, listener), [thread]);
  const snapshot = useSyncExternalStore(subscribe, thread.getSnapshot, thread.getSnapshot);
  return { thread, snapshot };
}
