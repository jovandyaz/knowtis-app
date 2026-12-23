import { act, render, type RenderResult } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

import { TooltipProvider } from '@knowtis/design-system';
import { YJS_XML_FRAGMENT_NAME } from '@knowtis/editor-schema';

import { CollaborativeEditor } from './CollaborativeEditor';

let keyboardInset = 0;
let activeEditor: Editor | null = null;
let doc: Y.Doc;

vi.mock('@/auth', () => ({
  authStore: { getState: () => ({}) },
  tokenStorage: {},
  performSessionLogout: vi.fn(),
  refreshAccessToken: vi.fn(),
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock('@jovandyaz/auth-react', () => ({
  useAuthUser: () => ({ isAnonymous: false }),
}));
vi.mock('@/collaboration/useHocuspocusCollaboration', () => ({
  getCollaborationServerUrl: () => 'ws://test/collaboration',
  isWebSocketEnabled: () => false,
  useHocuspocusCollaboration: () => ({
    status: 'connected',
    isConnected: true,
    isSynced: true,
    readOnly: false,
    awareness: null,
  }),
}));
vi.mock('@/hooks', () => ({
  useCollaborativeEditor: () => ({
    yDoc: doc,
    yXmlFragment: doc.getXmlFragment(YJS_XML_FRAGMENT_NAME),
    currentUser: { name: 'Tester', color: '#000' },
    isReady: true,
  }),
  useActiveCollaborators: () => [],
  useAISettings: () => ({ data: undefined }),
  useUpdateAISettings: () => ({ mutate: vi.fn() }),
}));
vi.mock('@/native/keyboard-height', () => ({
  useNativeKeyboardHeight: () => keyboardInset,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/stores/ai.store', () => {
  const useAIStore = (selector?: (s: object) => unknown) =>
    selector ? selector({ aiEnabled: false }) : false;
  useAIStore.getState = () => ({ aiEnabled: false });
  return { useAIStore };
});
vi.mock('@/stores/ai-menu.store', () => ({ useAIMenuStore: () => undefined }));

const KEYBOARD_HEIGHT = 328;

function editorElement() {
  return (
    <TooltipProvider>
      <CollaborativeEditor
        noteId="n1"
        initialContent="<p>The last line of a long note</p>"
        onUpdate={vi.fn()}
        onEditorReady={(editor) => {
          activeEditor = editor;
        }}
      />
    </TooltipProvider>
  );
}

async function mount(): Promise<RenderResult> {
  let view: RenderResult | undefined;
  await act(async () => {
    view = render(editorElement());
    await Promise.resolve();
  });
  if (!view || !activeEditor) {
    throw new Error('the editor did not mount');
  }
  return view;
}

function watchScrolls(editor: Editor, { focused }: { focused: boolean }) {
  vi.spyOn(editor, 'isFocused', 'get').mockReturnValue(focused);
  const dispatch = vi.spyOn(editor.view, 'dispatch');
  return () => dispatch.mock.calls.filter(([tr]) => tr.scrolledIntoView);
}

async function keyboardTo(view: RenderResult, inset: number) {
  keyboardInset = inset;
  await act(async () => {
    view.rerender(editorElement());
    await Promise.resolve();
  });
}

describe('CollaborativeEditor under an on-screen keyboard', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    keyboardInset = 0;
    activeEditor = null;
    doc = new Y.Doc();
  });

  it('brings the caret back into view once a keyboard covers the focused editor', async () => {
    const view = await mount();
    const scrolls = watchScrolls(activeEditor as Editor, { focused: true });

    await keyboardTo(view, KEYBOARD_HEIGHT);

    expect(scrolls()).toHaveLength(1);
  });

  it('leaves the scroll alone when the keyboard belongs to another field', async () => {
    const view = await mount();
    const scrolls = watchScrolls(activeEditor as Editor, { focused: false });

    await keyboardTo(view, KEYBOARD_HEIGHT);

    expect(scrolls()).toHaveLength(0);
  });

  it('leaves the scroll alone when the keyboard goes away', async () => {
    keyboardInset = KEYBOARD_HEIGHT;
    const view = await mount();
    const scrolls = watchScrolls(activeEditor as Editor, { focused: true });

    await keyboardTo(view, 0);

    expect(scrolls()).toHaveLength(0);
  });
});
