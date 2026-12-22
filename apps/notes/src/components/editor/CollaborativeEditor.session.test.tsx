import type { ReactNode } from 'react';

import { QueryClientProvider } from '@tanstack/react-query';

import { ROUTES } from '@/config';
import { queryClient } from '@/lib/query-client';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { notesApi } from '@knowtis/api-client';
import {
  notesQueryKeys,
  useDeleteNote,
  useNote,
} from '@knowtis/data-access-notes';

import { CollaborativeEditor } from './CollaborativeEditor';

const authApi = vi.hoisted(() => ({ logout: vi.fn() }));
const performSessionLogout = vi.fn();
const navigate = vi.fn();
let accessChanged: (() => void) | undefined;
let expireSession: (() => void) | undefined;
let connectedAs: string | undefined;

vi.mock('@/auth/setup', () => ({
  authApi,
  authStore: { getState: () => ({}) },
  refreshAccessToken: vi.fn(),
}));
vi.mock('@/auth/perform-session-logout', () => ({
  performSessionLogout: (...a: unknown[]) => performSessionLogout(...a),
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigate,
}));
vi.mock('@jovandyaz/auth-react', () => ({
  useAuthUser: () => ({ id: 'user-1', isAnonymous: false }),
}));
vi.mock('@/collaboration/useHocuspocusCollaboration', () => ({
  getCollaborationServerUrl: () => 'ws://test/collaboration',
  isWebSocketEnabled: () => true,
  useHocuspocusCollaboration: (opts: {
    userId?: string;
    onSessionExpired?: () => void;
    onAccessChanged?: () => void;
  }) => {
    connectedAs = opts.userId;
    expireSession = opts.onSessionExpired;
    accessChanged = opts.onAccessChanged;
    return {
      status: 'connected',
      isConnected: true,
      isSynced: true,
      readOnly: false,
      awareness: null,
    };
  },
}));
vi.mock('@/hooks', () => ({
  useCollaborativeEditor: () => ({
    yDoc: {},
    yXmlFragment: null,
    currentUser: { name: 'Tester', color: '#000' },
    isReady: false,
  }),
  useActiveCollaborators: () => [],
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/stores/ai.store', () => ({ useAIStore: () => false }));
vi.mock('@/stores/ai-menu.store', () => ({ useAIMenuStore: () => undefined }));

describe('CollaborativeEditor session expiry', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    expireSession = undefined;
    accessChanged = undefined;
    connectedAs = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it('invalidates both detail and share-route permission snapshots after access changes', () => {
    queryClient.setQueryData([...notesQueryKeys.all, 'people', 'n1'], []);
    queryClient.setQueryData(
      [...notesQueryKeys.all, 'sharing-authority', 'n1'],
      { permission: 'editor' }
    );
    queryClient.setQueryData(notesQueryKeys.detail('n1'), {
      permission: 'editor',
    });
    queryClient.setQueryData(notesQueryKeys.sharedNote('tok'), {
      permission: 'editor',
    });
    render(
      <CollaborativeEditor
        noteId="n1"
        shareToken="tok"
        initialContent=""
        onUpdate={vi.fn()}
      />
    );
    accessChanged?.();
    expect(
      queryClient.getQueryState(notesQueryKeys.detail('n1'))?.isInvalidated
    ).toBe(true);
    expect(
      queryClient.getQueryState(notesQueryKeys.sharedNote('tok'))?.isInvalidated
    ).toBe(true);
    expect(
      queryClient.getQueryState([...notesQueryKeys.all, 'people', 'n1'])
        ?.isInvalidated
    ).toBe(true);
    expect(
      queryClient.getQueryState([
        ...notesQueryKeys.all,
        'sharing-authority',
        'n1',
      ])?.isInvalidated
    ).toBe(true);
  });

  it('refreshes every notes query but never fetches a note it is deleting when access changes', async () => {
    vi.spyOn(notesApi, 'delete').mockReturnValue(new Promise(() => undefined));
    const noteRead = vi
      .spyOn(notesApi, 'getById')
      .mockReturnValue(new Promise(() => undefined));
    queryClient.setQueryData(notesQueryKeys.detail('n1'), {
      permission: 'editor',
    });
    queryClient.setQueryData(notesQueryKeys.sharedNote('tok'), {
      permission: 'editor',
    });
    render(
      <CollaborativeEditor noteId="n1" initialContent="" onUpdate={vi.fn()} />
    );
    const { result } = renderHook(
      () => ({ note: useNote('n1'), deleteNote: useDeleteNote() }),
      {
        wrapper: ({ children }: { children: ReactNode }) => (
          <QueryClientProvider client={queryClient}>
            {children}
          </QueryClientProvider>
        ),
      }
    );
    act(() => result.current.deleteNote.mutate('n1'));
    await waitFor(() => expect(result.current.deleteNote.isPending).toBe(true));
    expect(accessChanged).toBeDefined();

    accessChanged?.();

    expect(
      queryClient.getQueryState(notesQueryKeys.sharedNote('tok'))?.isInvalidated
    ).toBe(true);
    expect(noteRead).not.toHaveBeenCalled();
  });

  it('connects as the signed-in user', () => {
    render(
      <CollaborativeEditor noteId="n1" initialContent="" onUpdate={vi.fn()} />
    );

    expect(connectedAs).toBe('user-1');
  });

  it('sends a signed-in user to the login page', () => {
    render(
      <CollaborativeEditor noteId="n1" initialContent="" onUpdate={vi.fn()} />
    );

    expireSession?.();

    expect(performSessionLogout).toHaveBeenCalledTimes(1);
    const [{ authApi: sessionApi, redirect }] = performSessionLogout.mock
      .calls[0] as [{ authApi: unknown; redirect?: () => void }];
    expect(sessionApi).toBe(authApi);
    expect(redirect).toBeTypeOf('function');
    redirect?.();
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: ROUTES.LOGIN })
    );
  });

  it('keeps a share-link visitor on the note and never offers a redirect', () => {
    const onEditDenied = vi.fn();
    render(
      <CollaborativeEditor
        noteId="n1"
        initialContent=""
        onUpdate={vi.fn()}
        shareToken="tok"
        onEditDenied={onEditDenied}
      />
    );

    expireSession?.();

    expect(performSessionLogout).toHaveBeenCalledTimes(1);
    const [args] = performSessionLogout.mock.calls[0] as [
      { redirect?: () => void },
    ];
    expect(args.redirect).toBeUndefined();
    expect(navigate).not.toHaveBeenCalled();
    expect(onEditDenied).toHaveBeenCalledTimes(1);
  });
});
