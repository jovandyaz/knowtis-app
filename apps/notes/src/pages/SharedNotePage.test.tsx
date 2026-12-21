import type { ReactNode } from 'react';

import type { DocumentConnectionState } from '@/components/editor/CollaborativeEditor.types';
import {
  workspacePanelId,
  workspaceTabId,
} from '@/components/workspace/workspace-tab-ids';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { TooltipProvider } from '@knowtis/design-system';
import type { Artifact } from '@knowtis/shared-types';

import { SharedNotePage } from './SharedNotePage';

interface StudyToolsTabProps {
  noteId: string | null;
  artifacts?: Artifact[];
  readOnly?: boolean;
  selectedArtifactId: string | null;
  onSelectArtifact: (id: string | null) => void;
}

interface SharedNoteFixture {
  id: string;
  title: string;
  content: string;
  owner: { name: string };
  updatedAt: string;
  accessLevel: 'viewer' | 'editor';
}

const ensureGuestSession = vi.fn<() => Promise<boolean>>();
const toastError = vi.fn();
const {
  captureProductEvent,
  artifactFixtures,
  sharedArtifacts,
  studyToolsProps,
} = vi.hoisted(() => {
  const artifactFixtures = [
    {
      id: 'a1',
      userId: 'u1',
      sourceNoteId: 'note-1',
      title: 'Key ideas',
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
      type: 'summary',
      content: { summary: 'body', keyPoints: [] },
    },
    {
      id: 'a2',
      userId: 'u1',
      sourceNoteId: 'note-1',
      title: 'Practice quiz',
      createdAt: '2026-09-02T00:00:00.000Z',
      updatedAt: '2026-09-02T00:00:00.000Z',
      type: 'quiz',
      content: { questions: [] },
    },
  ] as Artifact[];

  return {
    captureProductEvent: vi.fn(),
    artifactFixtures,
    sharedArtifacts: { data: [] as Artifact[], isPending: false },
    studyToolsProps: { last: undefined as StudyToolsTabProps | undefined },
  };
});
const authUser = vi.fn<() => { isAnonymous?: boolean } | null>();
const authLoading = vi.fn<() => boolean>();
let denyEdit: (() => void) | undefined;
let reportUpdate: ((content: string) => void) | undefined;
let reportConnectionState:
  | ((state: DocumentConnectionState | null) => void)
  | undefined;
let token = 'tok';
let noteQuery: {
  data: SharedNoteFixture | undefined;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  refetch: ReturnType<typeof vi.fn>;
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ token }),
  Link: ({ children }: { children: ReactNode }) => (
    <a href="/login">{children}</a>
  ),
}));
vi.mock('@jovandyaz/auth-react', () => ({
  useAuthUser: () => authUser(),
  useAuthLoading: () => authLoading(),
}));
vi.mock('@/lib/analytics/product-events', () => ({ captureProductEvent }));
vi.mock('@/auth/setup', () => ({
  ensureGuestSession: () => ensureGuestSession(),
}));
vi.mock('sonner', () => ({
  toast: { error: (...a: unknown[]) => toastError(...a), success: vi.fn() },
}));
vi.mock('@/components/editor/CollaborativeEditor', () => ({
  CollaborativeEditor: ({
    noteId,
    shareToken,
    onUpdate,
    onEditDenied,
    onConnectionStateChange,
  }: {
    noteId: string;
    shareToken?: string;
    onUpdate: (content: string) => void;
    onEditDenied?: () => void;
    onConnectionStateChange?: (state: DocumentConnectionState | null) => void;
  }) => {
    denyEdit = onEditDenied;
    reportUpdate = onUpdate;
    reportConnectionState = onConnectionStateChange;
    return (
      <div
        data-testid="collaborative-editor"
        data-note-id={noteId}
        data-share-token={shareToken}
      />
    );
  },
}));
vi.mock('@knowtis/editor', () => ({
  ReadOnlyEditor: ({ content }: { content: string }) => (
    <div data-testid="read-only-editor">{content}</div>
  ),
}));
vi.mock('@knowtis/data-access-artifacts', () => ({
  useSharedNoteArtifacts: () => ({
    data: sharedArtifacts.data,
    isPending: sharedArtifacts.isPending,
  }),
}));
vi.mock('@/components/artifacts/StudyToolsTab', () => ({
  StudyToolsTab: (props: StudyToolsTabProps) => {
    studyToolsProps.last = props;
    return <div data-testid="study-tools-tab" />;
  },
}));
vi.mock('@knowtis/data-access-notes', () => ({
  useNoteByToken: () => noteQuery,
}));
const wrapper = ({ children }: { children: ReactNode }) => (
  <TooltipProvider>{children}</TooltipProvider>
);

const renderPage = () => render(<SharedNotePage />, { wrapper });

const clickEdit = () =>
  userEvent.click(screen.getByRole('button', { name: 'shared.editButton' }));

const signInLinks = () =>
  screen.queryAllByRole('link', { name: 'shared.signIn' });

const connectionStatus = () =>
  within(screen.getByRole('banner')).queryByRole('status');

beforeEach(() => {
  vi.clearAllMocks();
  denyEdit = undefined;
  reportUpdate = undefined;
  reportConnectionState = undefined;
  token = 'tok';
  sharedArtifacts.data = [];
  sharedArtifacts.isPending = false;
  studyToolsProps.last = undefined;
  useWorkspaceStore.setState({ activeTab: 'note' });
  authUser.mockReturnValue({ isAnonymous: true });
  authLoading.mockReturnValue(false);
  noteQuery = {
    data: {
      id: 'note-1',
      title: 'Shared note',
      content: '<p>body</p>',
      owner: { name: 'Owner' },
      updatedAt: '2026-08-14T00:00:00.000Z',
      accessLevel: 'editor',
    },
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  };
});

describe('SharedNotePage loading state', () => {
  beforeEach(() => {
    noteQuery = { ...noteQuery, data: undefined, isLoading: true };
  });

  it('shows the editor card skeleton while the shared note loads', () => {
    renderPage();

    expect(
      screen.getByRole('status', { name: 'shared.loadingSharedNote' })
    ).toBeInTheDocument();
  });

  it('skips the chrome the shared page never renders', () => {
    renderPage();

    const card = screen.getByRole('status', {
      name: 'shared.loadingSharedNote',
    }).parentElement;

    expect(card?.parentElement?.children).toHaveLength(1);
  });
});

describe('SharedNotePage layout', () => {
  it('ends the page where an on-screen keyboard begins, below the status bar', () => {
    renderPage();

    const page = screen.getByRole('main').parentElement?.parentElement;
    expect(page).toHaveClass(
      'h-[calc(100vh-var(--app-keyboard-inset,0px))]',
      'pt-[env(safe-area-inset-top)]'
    );
    expect(page).not.toHaveClass('h-screen');
  });
});

describe('SharedNotePage sign-in call to action', () => {
  it('offers sign-in to an anonymous visitor', () => {
    authUser.mockReturnValue({ isAnonymous: true });
    renderPage();
    expect(signInLinks()).toHaveLength(1);
  });

  it('offers sign-in to a visitor with no session at all', () => {
    authUser.mockReturnValue(null);
    renderPage();
    expect(signInLinks()).toHaveLength(1);
  });

  it('hides sign-in from a signed-in account', () => {
    authUser.mockReturnValue({ isAnonymous: false });
    renderPage();
    expect(signInLinks()).toHaveLength(0);
  });

  it('hides sign-in from an account whose profile has no isAnonymous flag', () => {
    authUser.mockReturnValue({});
    renderPage();
    expect(signInLinks()).toHaveLength(0);
  });

  it('shows nothing until the session has settled', () => {
    authUser.mockReturnValue({ isAnonymous: false });
    authLoading.mockReturnValue(true);
    renderPage();
    expect(signInLinks()).toHaveLength(0);
  });

  it('offers sign-in on the error screen to an anonymous visitor', () => {
    noteQuery = {
      ...noteQuery,
      data: undefined,
      isError: true,
      error: new Error(),
    };
    renderPage();
    expect(signInLinks()).toHaveLength(1);
  });

  it('hides sign-in on the error screen from a signed-in account', () => {
    authUser.mockReturnValue({ isAnonymous: false });
    noteQuery = {
      ...noteQuery,
      data: undefined,
      isError: true,
      error: new Error(),
    };
    renderPage();
    expect(signInLinks()).toHaveLength(0);
    expect(
      screen.getByRole('link', { name: 'shared.goToKnowtis' })
    ).toBeInTheDocument();
  });
});

describe('SharedNotePage editing as a visitor', () => {
  it.each([
    ['anonymous', true, 'editor'],
    ['registered', false, 'viewer'],
  ] as const)(
    'captures one successful %s shared view',
    async (actorType, isAnonymous, permission) => {
      authUser.mockReturnValue({ isAnonymous });
      if (!noteQuery.data) {
        throw new Error('expected resolved note fixture');
      }
      noteQuery.data = { ...noteQuery.data, accessLevel: permission };
      const { rerender } = render(<SharedNotePage />, { wrapper });

      await waitFor(() =>
        expect(captureProductEvent).toHaveBeenCalledWith('shared note viewed', {
          source: 'share_link',
          permission,
          actor_type: actorType,
        })
      );
      rerender(<SharedNotePage />);
      expect(captureProductEvent).toHaveBeenCalledTimes(1);
    }
  );

  it('attributes a profile without an isAnonymous flag as registered', async () => {
    authUser.mockReturnValue({});
    render(<SharedNotePage />, { wrapper });

    await waitFor(() =>
      expect(captureProductEvent).toHaveBeenCalledWith('shared note viewed', {
        source: 'share_link',
        permission: 'editor',
        actor_type: 'registered',
      })
    );
  });

  it('waits for the auth state before attributing the shared view', async () => {
    authLoading.mockReturnValue(true);
    authUser.mockReturnValue(null);
    const { rerender } = render(<SharedNotePage />, { wrapper });
    expect(captureProductEvent).not.toHaveBeenCalled();

    authLoading.mockReturnValue(false);
    authUser.mockReturnValue({ isAnonymous: false });
    rerender(<SharedNotePage />);

    await waitFor(() =>
      expect(captureProductEvent).toHaveBeenCalledWith('shared note viewed', {
        source: 'share_link',
        permission: 'editor',
        actor_type: 'registered',
      })
    );
    expect(captureProductEvent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['loading', { data: undefined, isLoading: true, isError: false }],
    ['missing data', { data: undefined, isLoading: false, isError: false }],
    [
      'error',
      { data: undefined, isLoading: false, isError: true, error: new Error() },
    ],
  ])('does not capture for %s shared-note state', (_label, state) => {
    noteQuery = { ...noteQuery, ...state };

    render(<SharedNotePage />, { wrapper });

    expect(captureProductEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['loading', { isLoading: true, isError: false }],
    ['error', { isLoading: false, isError: true, error: new Error() }],
  ])(
    'does not capture retained data while the query is %s',
    (_label, state) => {
      noteQuery = { ...noteQuery, ...state };

      render(<SharedNotePage />, { wrapper });

      expect(captureProductEvent).not.toHaveBeenCalled();
    }
  );

  it('gives an account-less visitor an identity before opening the editor', async () => {
    ensureGuestSession.mockResolvedValue(true);
    render(<SharedNotePage />, { wrapper });

    await clickEdit();

    await waitFor(() =>
      expect(screen.getByTestId('collaborative-editor')).toBeInTheDocument()
    );
    expect(ensureGuestSession).toHaveBeenCalledTimes(1);
  });

  it('keeps the note readable and says why when no session can be created', async () => {
    ensureGuestSession.mockResolvedValue(false);
    render(<SharedNotePage />, { wrapper });

    await clickEdit();

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('shared.editUnavailable')
    );
    expect(screen.getByTestId('read-only-editor')).toBeInTheDocument();
    expect(screen.queryByTestId('collaborative-editor')).toBeNull();
  });

  it('keeps collaboration mounted and notifies when the server denies editing', async () => {
    ensureGuestSession.mockResolvedValue(true);
    render(<SharedNotePage />, { wrapper });

    await clickEdit();
    await waitFor(() => expect(denyEdit).toBeDefined());
    act(() => denyEdit?.());

    expect(screen.getByTestId('collaborative-editor')).toBeInTheDocument();
    expect(toastError).toHaveBeenCalledWith('shared.editDenied');
  });
});

describe('SharedNotePage connection status', () => {
  const startEditing = async () => {
    await clickEdit();
    await waitFor(() =>
      expect(screen.getByTestId('collaborative-editor')).toBeInTheDocument()
    );
  };

  const openEditor = async () => {
    ensureGuestSession.mockResolvedValue(true);
    renderPage();
    await startEditing();
  };

  it('shows the live connection state in the header while editing', async () => {
    await openEditor();

    expect(connectionStatus()).toBeNull();
    act(() => reportConnectionState?.('connected'));

    expect(connectionStatus()).toHaveTextContent('editor.connection.connected');
  });

  it('drops the connection state from the header once editing stops', async () => {
    await openEditor();
    act(() => reportConnectionState?.('connected'));
    expect(connectionStatus()).toBeInTheDocument();

    await userEvent.click(
      screen.getByRole('button', { name: 'shared.viewButton' })
    );

    expect(connectionStatus()).toBeNull();
  });

  it('keeps the header quiet when editing restarts until the editor reports again', async () => {
    await openEditor();
    act(() => reportConnectionState?.('connected'));
    await userEvent.click(
      screen.getByRole('button', { name: 'shared.viewButton' })
    );

    await startEditing();

    expect(connectionStatus()).toBeNull();
  });
});

describe('SharedNotePage study tab', () => {
  const studyTab = () =>
    screen.getByRole('tab', { name: /workspace.tabs.study/ });
  const noteTab = () =>
    screen.getByRole('tab', { name: /workspace.tabs.note/ });
  const notePanel = () => document.getElementById(workspacePanelId('note'));
  const studyPanel = () => document.getElementById(workspacePanelId('study'));

  const tabStripPlaceholder = () =>
    screen.queryByRole('status', { name: 'workspace.tabsLoading' });

  it('reserves the tab strip height while the artifacts are still loading', () => {
    sharedArtifacts.isPending = true;
    renderPage();

    expect(tabStripPlaceholder()).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('drops the placeholder once the artifacts settle with none', () => {
    renderPage();

    expect(tabStripPlaceholder()).toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('leaves the page untabbed when the shared note has no artifacts', () => {
    renderPage();

    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tabpanel')).toBeNull();
    expect(screen.getByTestId('read-only-editor')).toBeInTheDocument();
  });

  it('offers a note and a study tab when the shared note has artifacts', () => {
    sharedArtifacts.data = artifactFixtures;
    renderPage();

    expect(screen.getByRole('tablist')).toBeInTheDocument();
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(studyTab()).toHaveTextContent('2');
    expect(notePanel()).toHaveAttribute('role', 'tabpanel');
    expect(notePanel()).toHaveAttribute(
      'aria-labelledby',
      workspaceTabId('note')
    );
    expect(notePanel()).not.toHaveClass('hidden');
    expect(studyPanel()).toHaveClass('hidden');
  });

  it('shows the study tools read-only without unmounting the note', async () => {
    sharedArtifacts.data = artifactFixtures;
    renderPage();

    await userEvent.click(studyTab());

    expect(studyPanel()).not.toHaveClass('hidden');
    expect(studyToolsProps.last).toEqual({
      noteId: 'note-1',
      artifacts: artifactFixtures,
      readOnly: true,
      selectedArtifactId: null,
      onSelectArtifact: expect.any(Function),
    });
    expect(notePanel()).toHaveClass('hidden');
    expect(screen.getByTestId('read-only-editor')).toBeInTheDocument();
  });

  it('opens on the note tab even when the workspace was left on study', () => {
    sharedArtifacts.data = artifactFixtures;
    useWorkspaceStore.setState({ activeTab: 'study' });

    renderPage();

    expect(
      screen.getByRole('tab', { name: /workspace.tabs.note/ })
    ).toHaveAttribute('aria-selected', 'true');
    expect(useWorkspaceStore.getState().activeTab).toBe('note');
  });

  it('returns the viewer to the note tab when editing starts', async () => {
    ensureGuestSession.mockResolvedValue(true);
    sharedArtifacts.data = artifactFixtures;
    renderPage();

    await userEvent.click(studyTab());
    expect(studyPanel()).not.toHaveClass('hidden');

    await clickEdit();

    await waitFor(() =>
      expect(screen.getByTestId('collaborative-editor')).toBeInTheDocument()
    );
    expect(noteTab()).toHaveAttribute('aria-selected', 'true');
    expect(notePanel()).not.toHaveClass('hidden');
  });

  it('returns the viewer to the note tab when editing stops', async () => {
    ensureGuestSession.mockResolvedValue(true);
    sharedArtifacts.data = artifactFixtures;
    renderPage();

    await clickEdit();
    await waitFor(() =>
      expect(screen.getByTestId('collaborative-editor')).toBeInTheDocument()
    );
    await userEvent.click(studyTab());
    expect(studyPanel()).not.toHaveClass('hidden');

    await userEvent.click(
      screen.getByRole('button', { name: 'shared.viewButton' })
    );

    expect(noteTab()).toHaveAttribute('aria-selected', 'true');
    expect(notePanel()).not.toHaveClass('hidden');
    expect(screen.getByTestId('read-only-editor')).toBeInTheDocument();
  });
});

describe('SharedNotePage following another share link', () => {
  const otherNote: SharedNoteFixture = {
    id: 'note-2',
    title: 'Other shared note',
    content: '<p>other body</p>',
    owner: { name: 'Other owner' },
    updatedAt: '2026-08-15T00:00:00.000Z',
    accessLevel: 'editor',
  };

  const followLink = (rerender: (ui: ReactNode) => void) => {
    token = 'tok-2';
    noteQuery = { ...noteQuery, data: otherNote };
    rerender(<SharedNotePage />);
  };

  const collaborativeEditor = () => screen.getByTestId('collaborative-editor');

  const openEditor = async () => {
    ensureGuestSession.mockResolvedValue(true);
    const view = renderPage();
    await clickEdit();
    await waitFor(() => expect(collaborativeEditor()).toBeInTheDocument());
    return view;
  };

  it('closes the previous note editor and opens the next note read-only', async () => {
    const { rerender } = await openEditor();
    const previousEditor = collaborativeEditor();
    act(() => reportConnectionState?.('connected'));

    followLink(rerender);

    expect(previousEditor).not.toBeInTheDocument();
    expect(screen.queryByTestId('collaborative-editor')).toBeNull();
    expect(screen.getByTestId('read-only-editor')).toHaveTextContent(
      '<p>other body</p>'
    );
    expect(
      screen.getByRole('button', { name: 'shared.editButton' })
    ).toBeInTheDocument();
    expect(connectionStatus()).toBeNull();
  });

  it('gives the next note a fresh editor that reports only its own connection', async () => {
    const { rerender } = await openEditor();
    const previousEditor = collaborativeEditor();
    act(() => reportConnectionState?.('connected'));
    followLink(rerender);

    await clickEdit();
    await waitFor(() => expect(collaborativeEditor()).toBeInTheDocument());

    expect(collaborativeEditor()).not.toBe(previousEditor);
    expect(collaborativeEditor()).toHaveAttribute('data-note-id', 'note-2');
    expect(collaborativeEditor()).toHaveAttribute('data-share-token', 'tok-2');
    expect(connectionStatus()).toBeNull();

    act(() => reportConnectionState?.('connecting'));
    expect(connectionStatus()).toHaveTextContent(
      'editor.connection.connecting'
    );
  });

  it('does not carry the previous note edits into the next note', async () => {
    const { rerender } = await openEditor();
    act(() => reportUpdate?.('<p>draft for the first note</p>'));
    await userEvent.click(
      screen.getByRole('button', { name: 'shared.viewButton' })
    );
    expect(screen.getByTestId('read-only-editor')).toHaveTextContent(
      '<p>draft for the first note</p>'
    );

    followLink(rerender);

    expect(screen.getByTestId('read-only-editor')).toHaveTextContent(
      '<p>other body</p>'
    );
  });

  it('keeps an edit request still pending for the previous note from opening the next one', async () => {
    let release: ((ready: boolean) => void) | undefined;
    ensureGuestSession.mockReturnValue(
      new Promise<boolean>((resolve) => {
        release = resolve;
      })
    );
    const { rerender } = renderPage();
    await clickEdit();

    followLink(rerender);
    await act(async () => {
      release?.(true);
    });

    expect(screen.queryByTestId('collaborative-editor')).toBeNull();
    expect(screen.getByTestId('read-only-editor')).toHaveTextContent(
      '<p>other body</p>'
    );
  });

  it('opens the next note study tools fresh, with nothing selected', () => {
    sharedArtifacts.data = artifactFixtures;
    const { rerender } = renderPage();
    const previousStudyTools = screen.getByTestId('study-tools-tab');
    act(() => studyToolsProps.last?.onSelectArtifact('a1'));
    expect(studyToolsProps.last?.selectedArtifactId).toBe('a1');

    followLink(rerender);

    expect(previousStudyTools).not.toBeInTheDocument();
    expect(studyToolsProps.last?.noteId).toBe('note-2');
    expect(studyToolsProps.last?.selectedArtifactId).toBeNull();
  });
});
