/**
 * @fileoverview Root component with routing and tutorial gate.
 * @module App
 */

import { useState, useCallback, useEffect } from 'react';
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
import { beginChatEditorOpen, ChatEditorHandoffSuperseded } from './utils/chatSessionFlush';

function AppContent({ chatIntent, onMobileAgentOpenChange }: {
  chatIntent: (ChatWorkspaceIntent & { ownerType: ChatRun['ownerType'] }) | undefined;
  onMobileAgentOpenChange: (open: boolean) => void;
}): React.ReactNode {
  const { isCharacterOpen, openCharacter } = useCharacterContext();
  const { isLorebookOpen, openLorebook } = useLorebookContext();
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

  useEffect(() => {
    const hash = window.location.hash;
    const queryIndex = hash.indexOf('?');
    if (queryIndex === -1) return;

    const queryString = hash.slice(queryIndex + 1);
    const params = new URLSearchParams(queryString);
    const charId = params.get('char');
    const lorebookId = params.get('lorebook');
    const open = charId ? openCharacter(charId) : lorebookId ? openLorebook(lorebookId) : undefined;
    if (open) {
      void open.then(opened => {
        if (opened === false) throw new Error('Could not open character');
      }).catch(error => {
        if (error instanceof ChatEditorHandoffSuperseded) return;
        showEphemeralToast({
          type: 'error',
          title: translateDocument(charId ? 'Could not open character' : 'Could not open lorebook'),
          message: error instanceof Error ? translateDocument(error.message) : undefined,
        });
      });
      const newHash = hash.slice(0, queryIndex);
      window.history.replaceState({}, document.title, window.location.pathname + newHash);
    }
  }, [openCharacter, openLorebook]);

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
  const { pathname } = useLocation();
  const { currentCharacter, openCharacter } = useCharacterContext();
  const characterId = currentCharacter?.id;
  const characterCreatedAt = currentCharacter?.createdAt;
  const { currentLorebook, openLorebook } = useLorebookContext();
  const lorebookId = currentLorebook?.id;
  const lorebookCreatedAt = currentLorebook?.createdAt;
  const [mobileAgentOpen, setMobileAgentOpen] = useState(false);
  const [intent, setIntent] = useState<(ChatWorkspaceIntent & { ownerType: ChatRun['ownerType'] })>();

  const openChat = useCallback(async (run: ChatRun) => {
    const ownerCreatedAt = run.ownerBase?.createdAt;
    const request = beginChatEditorOpen();
    if (run.ownerType === 'character' && (characterId !== run.ownerId
      || (ownerCreatedAt && characterCreatedAt !== ownerCreatedAt))) {
      if (!await openCharacter(run.ownerId, { request, createdAt: ownerCreatedAt })) throw new Error('Could not open character');
    } else if (run.ownerType === 'lorebook' && (lorebookId !== run.ownerId
      || (ownerCreatedAt && lorebookCreatedAt !== ownerCreatedAt))) {
      await openLorebook(run.ownerId, { request, createdAt: ownerCreatedAt });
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
    if (pathname !== '/') await navigate('/');
  }, [characterId, characterCreatedAt, lorebookId, lorebookCreatedAt, navigate, openCharacter, openLorebook, pathname]);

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
