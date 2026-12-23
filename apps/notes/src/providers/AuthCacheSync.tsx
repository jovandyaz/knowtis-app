import { useEffect } from 'react';

import { authStore, tokenStorage } from '@/auth/setup';
import { queryClient } from '@/lib/query-client';
import { needsRefreshOnResume, onAppResume } from '@/native/use-app-resume';
import { keepsDraftAcrossSwitch, useAgentStore } from '@/stores/agent.store';

import { agentClient, aiClient } from '@knowtis/api-client';

export function AuthCacheSync() {
  useEffect(() => {
    return authStore.subscribe((state, prevState) => {
      const previousUserId = prevState.user?.id;
      const userChanged =
        Boolean(previousUserId) && previousUserId !== state.user?.id;
      const sessionEnded = prevState.isAuthenticated && !state.isAuthenticated;
      if (userChanged) {
        agentClient.disconnect();
        aiClient.disconnect();
        if (state.user) {
          useAgentStore.getState().newConversation({
            keepDraft: keepsDraftAcrossSwitch(prevState.user, state.user),
          });
        }
      }
      if (userChanged || sessionEnded) {
        queryClient.cancelQueries();
        queryClient.clear();
      }
      if (sessionEnded) {
        useAgentStore.getState().newConversation();
      }
    });
  }, []);

  useEffect(
    () =>
      onAppResume(() => {
        if (
          needsRefreshOnResume(tokenStorage.getAccessToken()) &&
          !agentClient.canResume()
        ) {
          agentClient.disconnect();
        }
      }),
    []
  );

  return null;
}
