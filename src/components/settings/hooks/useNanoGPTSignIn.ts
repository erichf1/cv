/**
 * @fileoverview NanoGPT OAuth callback handling for AI settings.
 * @module components/settings/hooks/useNanoGPTSignIn
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  startSignIn,
  exchangeCode,
  isOAuthCallbackMessage,
  isPendingSignInState,
  cancelPendingSignIn,
} from '../../../services/providers/NanoGPTAuth';
import { normalizeBaseUrl } from '../config/aiBaseUrlPresets';
import type { AddToast, SettingsDraft } from '../types';

interface UseNanoGPTSignInOptions {
  isOpen: boolean;
  baseUrl: string;
  setDraft: React.Dispatch<React.SetStateAction<SettingsDraft>>;
  fetchModelsForUrl: React.MutableRefObject<
    (baseUrl: string, apiKey: string) => Promise<import('../../../db/characterTypes').AIModelInfo[]>
  >;
  addToast: AddToast;
  readAIResetRevision?: () => number;
  commitKey?: (url: string, key: string, revision: number, signal: AbortSignal) => Promise<boolean>;
}

interface SignInAttempt {
  controller: AbortController;
  url: string;
  resetRevision?: number;
  popup?: Window;
  exchanging: boolean;
}

export function useNanoGPTSignIn({
  isOpen,
  baseUrl,
  setDraft,
  fetchModelsForUrl,
  addToast,
  readAIResetRevision,
  commitKey,
}: UseNanoGPTSignInOptions) {
  const [isSigningIn, setIsSigningIn] = useState(false);
  const draftBaseUrlRef = useRef(baseUrl);
  draftBaseUrlRef.current = baseUrl;
  const addToastRef = useRef(addToast);
  addToastRef.current = addToast;
  const setDraftRef = useRef(setDraft);
  setDraftRef.current = setDraft;
  const attemptRef = useRef<SignInAttempt | null>(null);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const cancelAttempt = useCallback(() => {
    const attempt = attemptRef.current;
    if (!attempt) return;
    attemptRef.current = null;
    attempt.controller.abort();
    attempt.popup?.close();
    cancelPendingSignIn();
  }, []);

  const cancelSignIn = useCallback(() => {
    cancelAttempt();
    setIsSigningIn(false);
  }, [cancelAttempt]);

  useEffect(() => cancelAttempt, [cancelAttempt]);
  useEffect(() => {
    if (!isOpen) cancelSignIn();
  }, [isOpen, cancelSignIn]);

  const isCurrent = useCallback((attempt: SignInAttempt) =>
    isOpenRef.current && attemptRef.current === attempt && attempt.resetRevision === readAIResetRevision?.(),
  [readAIResetRevision]);

  useEffect(() => {
    if (!isOpen || !isSigningIn) return;

    const onMessage = (event: MessageEvent) => {
      const attempt = attemptRef.current;
      const payload = isOAuthCallbackMessage(event);
      if (!attempt || attempt.exchanging || !isCurrent(attempt) || !payload || !isPendingSignInState(payload.state)) return;
      attempt.exchanging = true;
      void (async () => {
        try {
          const key = await exchangeCode(payload.code, payload.state, attempt.controller.signal);
          if (!isCurrent(attempt)) return;
          const isCurrentUrl = (url: string) => normalizeBaseUrl(url) === attempt.url;
          if (commitKey) {
            if (!await commitKey(attempt.url, key, attempt.resetRevision ?? 0, attempt.controller.signal)) return;
          } else setDraftRef.current((prev) => {
            if (attempt.controller.signal.aborted || attempt.resetRevision !== readAIResetRevision?.()) return prev;
            return {
              ...prev,
              ai: {
                ...prev.ai,
                apiKeysByBaseUrl: { ...(prev.ai.apiKeysByBaseUrl ?? {}), [attempt.url]: key },
                ...(isCurrentUrl(prev.ai.baseUrl) ? { apiKey: key } : {}),
              },
            };
          });
          if (!isCurrent(attempt)) return;
          const models = await fetchModelsForUrl.current(attempt.url, key);
          if (!isCurrent(attempt)) return;
          if (models.length > 0) {
            setDraftRef.current((prev) =>
              !attempt.controller.signal.aborted && attempt.resetRevision === readAIResetRevision?.() && isCurrentUrl(prev.ai.baseUrl)
                ? { ...prev, ai: { ...prev.ai, availableModels: models } }
                : prev
            );
            addToastRef.current('success', `Signed in. Fetched ${models.length} models.`);
          } else {
            addToastRef.current('success', 'Signed in. Choose a model!');
          }
        } catch (err) {
          if (isCurrent(attempt)) {
            addToastRef.current('error', err instanceof Error ? err.message : 'NanoGPT sign-in failed.');
          }
        } finally {
          if (attemptRef.current === attempt) {
            attemptRef.current = null;
            attempt.popup?.close();
            setIsSigningIn(false);
          }
        }
      })();
    };
    window.addEventListener('message', onMessage);

    const pollId = window.setInterval(() => {
      const attempt = attemptRef.current;
      if (attempt && (!isCurrent(attempt) || (!attempt.exchanging && attempt.popup?.closed))) cancelSignIn();
    }, 400);
    return () => {
      window.removeEventListener('message', onMessage);
      window.clearInterval(pollId);
    };
  }, [isOpen, isSigningIn, fetchModelsForUrl, cancelSignIn, isCurrent, readAIResetRevision, commitKey]);

  return {
    isSigningIn,
    cancelSignIn,
    startSignIn: () => {
      if (attemptRef.current) return;
      const attempt: SignInAttempt = {
        controller: new AbortController(), url: normalizeBaseUrl(draftBaseUrlRef.current),
        resetRevision: readAIResetRevision?.(), exchanging: false,
      };
      attemptRef.current = attempt;
      setIsSigningIn(true);
      void startSignIn(attempt.controller.signal)
        .then((popup) => {
          if (!isCurrent(attempt)) {
            popup?.close();
            if (attemptRef.current === attempt) cancelSignIn();
            return;
          }
          if (!popup || popup.closed) {
            cancelSignIn();
            addToastRef.current('error', 'NanoGPT sign-in window was blocked or closed.');
            return;
          }
          attempt.popup = popup;
        })
        .catch((err) => {
          if (!isCurrent(attempt)) return;
          cancelSignIn();
          addToastRef.current('error', err instanceof Error ? err.message : 'NanoGPT sign-in failed.');
        });
    },
  };
}
