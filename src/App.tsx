/**
 * @fileoverview Root component with routing and tutorial gate.
 * @module App
 */

import { useState, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import { CharacterProvider, useCharacterContext, LorebookProvider, useLorebookContext } from './context';
import { CharacterWorkspace, LorebookWorkspace } from './components/workspace';
import { WelcomeTutorial } from './components/WelcomeTutorial';
import { CharacterSelectionView } from './components/vault';
import { StagingTesterNotes } from './components/StagingTesterNotes';
import { ImportPage } from './pages/ImportPage';
import { AICreationStudio } from './pages/ai-creation-studio/AICreationStudio';
import { agentSessionService, type ChatWorkspaceIntent } from './agent';
import type { ChatRun } from './db/chatRunTypes';
import { ChatActivity } from './components/chat/ChatActivity';
import { blockStrayFileDrop } from './utils/strayFileDrop';
import { translateDocument } from './i18n/translateDocument';
import { showEphemeralToast } from './utils/ephemeralToast';
import {
  beginChatEditorOpen, ChatEditorHandoffSuperseded, enqueueChatEditorHandoff, invalidateChatEditorOpens,
  type ChatEditorOpenRequest,
} from './utils/chatSessionFlush';
import { EmbeddedBookDecisionExpired } from './services/LorebookAttachmentService';

interface DirectLinkSelection {
  ownerType: ChatRun['ownerType'];
  id: string;
  createdAt?: string;
}

function AppContent({ chatIntent, onMobileAgentOpenChange }: {
  chatIntent: (ChatWorkspaceIntent & { ownerType: ChatRun['ownerType'] }) | undefined;
  onMobileAgentOpenChange: (open: boolean) => void;
}): React.ReactNode {
  const { isCharacterOpen } = useCharacterContext();
  const { isLorebookOpen } = useLorebookContext();
  const [isReady, setIsReady] = useState(false);
  const [showTutorial, setShowTutorial] = useState(false);
  const [isInitialTutorial, setIsInitialTutorial] = useState(false);

  useEffect(() => {
    const completed = WelcomeTutorial.isCompleted?.() ?? false;
    const shouldShow = !completed;
    requestAnimationFrame(() => {
      setShowTutorial(shouldShow);
      setIsInitialTutorial(shouldShow);
      setIsReady(true);
    });
  }, []);

  const handleTutorialComplete = useCallback(() => {
    setShowTutorial(false);
  }, []);

  const handleReplayTutorial = useCallback(() => {
    WelcomeTutorial.reset?.();
    setIsInitialTutorial(false);
    setShowTutorial(true);
  }, []);

  if (!isReady) {
    return null;
  }

  return (
    <>
      {showTutorial && (
        <WelcomeTutorial
          onComplete={handleTutorialComplete}
          skipEntranceAnimation={isInitialTutorial}
        />
      )}
      {isLorebookOpen ? (
        <LorebookWorkspace chatIntent={chatIntent?.ownerType === 'lorebook' ? chatIntent : undefined} onMobileAgentOpenChange={onMobileAgentOpenChange} />
      ) : isCharacterOpen ? (
        <CharacterWorkspace chatIntent={chatIntent?.ownerType === 'character' ? chatIntent : undefined} onMobileAgentOpenChange={onMobileAgentOpenChange} />
      ) : (
        <CharacterSelectionView onReplayTutorial={handleReplayTutorial} />
      )}
    </>
  );
}

function AppRoutes() {
  const navigate = useNavigate();
  const location = useLocation();
  const { currentCharacter, openCharacter } = useCharacterContext();
  const { currentLorebook, openLorebook } = useLorebookContext();
  const owners = useRef({ character: currentCharacter, lorebook: currentLorebook });
  useLayoutEffect(() => {
    owners.current = { character: currentCharacter, lorebook: currentLorebook };
  }, [currentCharacter, currentLorebook]);
  const [mobileAgentOpen, setMobileAgentOpen] = useState(false);
  const [intent, setIntent] = useState<(ChatWorkspaceIntent & { ownerType: ChatRun['ownerType'] })>();

  const committedLocation = useRef<typeof location | undefined>(undefined);
  const cleanupEntry = useRef<string | undefined>(undefined);
  const cleanupSequence = useRef(0);

  const openDirectLink = useCallback(async function open(
    selection: DirectLinkSelection, request: ChatEditorOpenRequest = beginChatEditorOpen(),
  ): Promise<void> {
    const title = selection.ownerType === 'character' ? 'Could not open character' : 'Could not open lorebook';
    try {
      const options = {
        request,
        createdAt: selection.createdAt,
        onSelect: (createdAt: string) => { selection.createdAt = createdAt; },
      };
      request.assertCurrent();
      if (selection.ownerType === 'character') {
        if (!await openCharacter(selection.id, options)) throw new Error(title);
      } else {
        await openLorebook(selection.id, options);
      }
      request.assertCurrent();
      if (committedLocation.current?.pathname !== '/') await navigate('/');
    } catch (error) {
      if (!request.isCurrent() || error instanceof ChatEditorHandoffSuperseded) return;
      showEphemeralToast({
        type: 'error',
        title: translateDocument(title),
        message: error instanceof Error ? translateDocument(error.message) : undefined,
        durationMs: 10000,
        action: error instanceof EmbeddedBookDecisionExpired ? undefined
          : { label: translateDocument('Retry'), onClick: () => void open(selection) },
      });
    }
  }, [navigate, openCharacter, openLorebook]);

  const dispatchDirectLink = useEffectEvent((destination: typeof location) => {
    if (destination.pathname !== '/') return;
    const params = new URLSearchParams(destination.search);
    const cardId = params.get('char');
    const bookId = params.get('lorebook');
    const selection: DirectLinkSelection | undefined = cardId
      ? { ownerType: 'character', id: cardId, createdAt: params.get('charCreatedAt') ?? undefined }
      : bookId ? { ownerType: 'lorebook', id: bookId, createdAt: params.get('lorebookCreatedAt') ?? undefined } : undefined;
    if (!selection) return;
    const request = beginChatEditorOpen();
    for (const key of ['char', 'charCreatedAt', 'lorebook', 'lorebookCreatedAt']) params.delete(key);
    // The router subscribes to history in its layout effect on the initial mount.
    const sequence = ++cleanupSequence.current;
    queueMicrotask(() => {
      if (committedLocation.current !== destination || sequence !== cleanupSequence.current) return;
      const entry = `${destination.key}:${sequence}`;
      cleanupEntry.current = entry;
      void navigate({ pathname: destination.pathname, search: params.toString(), hash: destination.hash }, {
        replace: true, state: { directLinkCleanup: entry },
      });
      void openDirectLink(selection, request);
    });
  });

  useLayoutEffect(() => () => {
    committedLocation.current = undefined;
    cleanupEntry.current = undefined;
    invalidateChatEditorOpens();
  }, []);

  useLayoutEffect(() => {
    if (committedLocation.current === location) return;
    committedLocation.current = location;
    const ownCleanup = cleanupEntry.current !== undefined && location.state?.directLinkCleanup === cleanupEntry.current;
    cleanupEntry.current = undefined;
    if (ownCleanup) return;
    invalidateChatEditorOpens();
    dispatchDirectLink(location);
  }, [location]);

  const openChat = useCallback(async (run: ChatRun) => {
    const ownerCreatedAt = run.ownerBase?.createdAt;
    const request = beginChatEditorOpen();
    const alreadyOpen = await enqueueChatEditorHandoff(request, () => {
      const owner = owners.current[run.ownerType];
      return owner?.id === run.ownerId && (!ownerCreatedAt || owner.createdAt === ownerCreatedAt);
    });
    request.assertCurrent();
    if (!alreadyOpen) {
      if (run.ownerType === 'character') {
        if (!await openCharacter(run.ownerId, { request, createdAt: ownerCreatedAt })) throw new Error('Could not open character');
      } else {
        await openLorebook(run.ownerId, { request, createdAt: ownerCreatedAt });
      }
    }
    request.assertCurrent();
    setIntent({
      ownerType: run.ownerType,
      ownerId: run.ownerId,
      panel: run.panel,
      acknowledge: () => {
        setIntent(undefined);
        void agentSessionService.dismiss(run).catch(console.error);
      },
    });
    if (committedLocation.current?.pathname !== '/') await navigate('/');
  }, [navigate, openCharacter, openLorebook]);

  return (
    <>
      <Routes>
        <Route path="/" element={<AppContent chatIntent={intent} onMobileAgentOpenChange={setMobileAgentOpen} />} />
        <Route path="/import" element={<ImportPage />} />
        <Route path="/ai-create" element={<AICreationStudio />} />
      </Routes>
      <ChatActivity onOpen={openChat} inert={mobileAgentOpen} />
    </>
  );
}

function App(): React.ReactElement {
  useEffect(() => {
    window.addEventListener('dragover', blockStrayFileDrop);
    window.addEventListener('drop', blockStrayFileDrop);
    return () => {
      window.removeEventListener('dragover', blockStrayFileDrop);
      window.removeEventListener('drop', blockStrayFileDrop);
    };
  }, []);

  return (
    <CharacterProvider>
      <LorebookProvider>
        <AppRoutes />
        <StagingTesterNotes />
      </LorebookProvider>
    </CharacterProvider>
  );
}

export default App;
