import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';

import { StudyToolsTab } from '@/components/artifacts/StudyToolsTab';
import { CollaborativeEditor } from '@/components/editor/CollaborativeEditor';
import type { DocumentConnectionState } from '@/components/editor/CollaborativeEditor.types';
import { DocumentConnectionStatus } from '@/components/editor/DocumentConnectionStatus';
import { MobileEditorHeader } from '@/components/editor/MobileEditorHeader';
import {
  NoteControlsPortal,
  type NoteSaveState,
} from '@/components/editor/NoteControlsPortal';
import { NoteEditorSkeleton } from '@/components/editor/NoteEditorSkeleton';
import { NotePropertiesRow } from '@/components/organization/NotePropertiesRow';
import { OrganizeSuggestionCard } from '@/components/organization/OrganizeSuggestionCard';
import { VoiceNoteRecorder } from '@/components/voice-note/VoiceNoteRecorder';
import { WorkspaceTabBar } from '@/components/workspace/WorkspaceTabBar';
import { WorkspaceTabBarSkeleton } from '@/components/workspace/WorkspaceTabBarSkeleton';
import { WorkspaceTabPanel } from '@/components/workspace/WorkspaceTabPanel';
import { ROUTES } from '@/config';
import { useAutoTitle } from '@/hooks/useAutoTitle';
import { useNotesListRefresh } from '@/hooks/useNotesListRefresh';
import { useNoteSuggestion } from '@/hooks/useNoteSuggestion';
import { useStudyArtifactParam } from '@/hooks/useStudyArtifactParam';
import { useWorkspaceTabReset } from '@/hooks/useWorkspaceTabReset';
import { canPerformNoteAction, DEBOUNCE_DELAYS } from '@/lib';
import { TERMINAL_ACCESS_STATUSES } from '@/lib/access-status';
import { captureProductEvent } from '@/lib/analytics/product-events';
import { hasMeaningfulText } from '@/lib/html-text';
import { sanitizeAiHtml } from '@/lib/sanitize-ai-html';
import { useAIStore } from '@/stores/ai.store';
import { useArtifactSidebarStore } from '@/stores/artifact-sidebar.store';
import { useNoteEditorStore } from '@/stores/note-editor.store';
import { useVoiceNoteEditorStore } from '@/stores/voice-note-editor.store';
import { useWorkspaceStore } from '@/stores/workspace.store';
import { useAuthUser } from '@jovandyaz/auth-react';
import type { Editor } from '@tiptap/react';
import { toast } from 'sonner';

import { ApiClientError } from '@knowtis/api-client';
import { docStateToBase64, useYjs } from '@knowtis/crdt';
import { useArtifacts } from '@knowtis/data-access-artifacts';
import { useFeatureFlags } from '@knowtis/data-access-feature-flags';
import {
  useNote,
  useUpdateNote,
  whenNoteCreated,
} from '@knowtis/data-access-notes';
import { Button, ErrorState, Input } from '@knowtis/design-system';
import { useDebouncedMerge, useLatestRef } from '@knowtis/shared-hooks';
import {
  ACCESS,
  type GeneralAccessLevel,
  type NoteAccessLevel,
  type ParaBucket,
  type PermissionLevel,
  type Supertag,
  type SupertagFields,
} from '@knowtis/shared-types';

type NoteLoadErrorKey =
  | 'editor.notFound'
  | 'editor.permissionDenied'
  | 'editor.loadErrorGeneric';

const GENERIC_NOTE_LOAD_ERROR_KEY: NoteLoadErrorKey = 'editor.loadErrorGeneric';

const NOTE_LOAD_ERROR_KEYS: Record<string, NoteLoadErrorKey> = {
  NOTE_NOT_FOUND: 'editor.notFound',
  PERMISSION_DENIED: 'editor.permissionDenied',
};

function noteLoadErrorKey(error: unknown): NoteLoadErrorKey {
  if (!ApiClientError.isApiClientError(error) || error.code === undefined) {
    return GENERIC_NOTE_LOAD_ERROR_KEY;
  }
  return NOTE_LOAD_ERROR_KEYS[error.code] ?? GENERIC_NOTE_LOAD_ERROR_KEY;
}

interface NoteUpdateDraft {
  title: string;
  content: string;
}

// Mirrors --animate-fade-out in apps/notes/src/index.css (2.5s) so a
// reduced-motion "Saved" label still disappears without the CSS animation.
export const SAVED_STATE_DISPLAY_MS = 2500;

interface NoteEditorProps {
  noteId: string;
  initialTitle: string;
  initialContent: string;
  accessLevel: NoteAccessLevel;
  bucket: ParaBucket | null;
  tags: string[];
  supertag: Supertag | null;
  supertagFields: SupertagFields | null;
  generalAccess: GeneralAccessLevel;
  generalAccessPermission: PermissionLevel;
  shareToken: string | null;
  editorsCanShare: boolean;
}

function NoteEditor({
  noteId,
  initialTitle,
  initialContent,
  accessLevel,
  bucket,
  tags,
  supertag,
  supertagFields,
  generalAccess,
  generalAccessPermission,
  shareToken,
  editorsCanShare,
}: NoteEditorProps) {
  const { t } = useTranslation('notes');
  const navigate = useNavigate();
  const isAnonymous = useAuthUser()?.isAnonymous ?? false;
  const canEdit = canPerformNoteAction(accessLevel, 'update');
  const isOwner = accessLevel === ACCESS.OWNER;
  const aiEnabled = useAIStore((s) => s.aiEnabled);
  const suggestionsEnabled = aiEnabled && !isAnonymous && isOwner;
  const suggestion = useNoteSuggestion({
    noteId,
    bucket,
    isOwner,
    enabled: suggestionsEnabled,
  });
  const reportEditRef = useRef(suggestion.reportEdit);
  useEffect(() => {
    reportEditRef.current = suggestion.reportEdit;
  }, [suggestion.reportEdit]);
  const updateNote = useUpdateNote();
  const queryClient = useQueryClient();
  const { getYDoc } = useYjs();
  const refreshNotesList = useNotesListRefresh();
  const isNewNote = useMemo(() => !initialContent, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [saveState, setSaveState] = useState<NoteSaveState>('idle');
  const [isShareDialogOpen, setIsShareDialogOpen] = useState(false);
  const [connectionState, setConnectionState] =
    useState<DocumentConnectionState | null>(null);
  const contentRef = useRef(initialContent);
  const [initiallyEmpty] = useState(() => !hasMeaningfulText(initialContent));
  const activationCapturedRef = useRef(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const isLiveCollabRef = useRef(false);
  const handleLiveCollaborationChange = useCallback((isLive: boolean) => {
    isLiveCollabRef.current = isLive;
  }, []);

  const requestSuggestion = suggestion.request;
  // The editor buffer, not contentRef: before the collab socket syncs, edits
  // never reach contentRef, so a visibly full note would measure as empty.
  const handleSuggest = useCallback(
    () => requestSuggestion(editorRef.current?.getHTML() ?? contentRef.current),
    [requestSuggestion]
  );

  const debouncedSave = useDebouncedMerge<NoteUpdateDraft>((updates) => {
    setSaveState('saving');
    void whenNoteCreated(queryClient, noteId).then((created) => {
      if (!created) {
        setSaveState('idle');
        return;
      }
      // Content saves carry the doc's own CRDT state: the server stores it
      // verbatim, so it never mints a parallel history from the HTML — the
      // root cause of notes duplicating on reload.
      updateNote.mutate(
        {
          id: noteId,
          input: updates,
          ...(updates.content !== undefined
            ? { yjsState: docStateToBase64(getYDoc(noteId)) }
            : {}),
        },
        {
          // A newer edit queued mid-flight leaves the state on `pending`, and
          // this success does not speak for it.
          onSuccess: () =>
            setSaveState((current) =>
              current === 'saving' ? 'saved' : current
            ),
          onError: () => setSaveState('error'),
        }
      );
    });
  }, DEBOUNCE_DELAYS.AUTO_SAVE);

  const queueSave = useCallback(
    (updates: Partial<NoteUpdateDraft>) => {
      setSaveState('pending');
      debouncedSave(updates);
    },
    [debouncedSave]
  );

  // Reduced motion drops the CSS fade that used to hide "Saved"; this timer
  // is what clears it instead. A newer save or an error changes `saveState`
  // away from `saved` before the timeout fires, which cleans up this effect.
  useEffect(() => {
    if (saveState !== 'saved') {
      return;
    }
    const timeoutId = setTimeout(() => {
      setSaveState((current) => (current === 'saved' ? 'idle' : current));
    }, SAVED_STATE_DISPLAY_MS);
    return () => clearTimeout(timeoutId);
  }, [saveState]);

  const defaultTitle = t('sidebar.untitled');
  const {
    title,
    handleTitleChange: onTitleChange,
    deriveAutoTitle,
  } = useAutoTitle({
    initialTitle,
    defaultTitle,
    onAutoTitleChange: (newTitle) => queueSave({ title: newTitle }),
  });

  const attachLiveEditor = useNoteEditorStore((s) => s.attach);
  const setLiveTitle = useNoteEditorStore((s) => s.setTitle);
  const detachLiveEditor = useNoteEditorStore((s) => s.detach);
  const titleRef = useLatestRef(title);

  useEffect(() => {
    setLiveTitle(noteId, title);
  }, [noteId, title, setLiveTitle]);

  useEffect(() => () => detachLiveEditor(noteId), [noteId, detachLiveEditor]);

  const setActiveNoteId = useArtifactSidebarStore((s) => s.setActiveNoteId);
  const { data: noteArtifacts } = useArtifacts(aiEnabled ? noteId : undefined);
  const { isPending: flagsPending } = useFeatureFlags();

  useWorkspaceTabReset(noteId);
  const { selectedArtifactId, selectArtifact } = useStudyArtifactParam();
  const setWorkspaceTab = useWorkspaceStore((s) => s.setTab);

  // Run after useWorkspaceTabReset so its mount reset cannot override the study tab.
  useEffect(() => {
    if (selectedArtifactId !== null) {
      setWorkspaceTab('study');
    }
  }, [selectedArtifactId, setWorkspaceTab]);

  useEffect(() => {
    setActiveNoteId(noteId);
    return () => setActiveNoteId(null);
  }, [noteId, setActiveNoteId]);

  const voiceNoteOpen = useVoiceNoteEditorStore((s) => s.isOpen);
  const voiceNoteClose = useVoiceNoteEditorStore((s) => s.close);
  const voiceNoteEditorOpen = useVoiceNoteEditorStore((s) => s.open);
  const insertPosition = useVoiceNoteEditorStore((s) => s.insertPosition);
  const preAcquiredStream = useVoiceNoteEditorStore((s) => s.preAcquiredStream);

  useEffect(() => {
    return () => {
      voiceNoteClose();
    };
  }, [voiceNoteClose]);

  useEffect(() => {
    const originalTitle = document.title;
    document.title = `${title} · Knowtis`;
    return () => {
      document.title = originalTitle;
    };
  }, [title]);

  const handleTitleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!canEdit) {
      return;
    }
    const newTitle = e.target.value;
    onTitleChange(newTitle);
    queueSave({ title: newTitle });
  };

  const handleContentChange = useCallback(
    (newContent: string) => {
      if (!canEdit) {
        return;
      }
      if (newContent === contentRef.current) {
        return;
      }
      if (
        initiallyEmpty &&
        !activationCapturedRef.current &&
        hasMeaningfulText(newContent)
      ) {
        activationCapturedRef.current = true;
        captureProductEvent('note activated', { source: 'editor' });
      }
      contentRef.current = newContent;
      if (!isLiveCollabRef.current) {
        // Live CRDT already holds these edits and persists them via Hocuspocus
        // onStoreDocument; a REST content write would echo back and reset the caret.
        queueSave({ content: newContent });
      } else {
        refreshNotesList();
      }
      reportEditRef.current(newContent);
      deriveAutoTitle(newContent);
    },
    [canEdit, deriveAutoTitle, initiallyEmpty, queueSave, refreshNotesList]
  );

  const handleEditorReady = useCallback(
    (editor: Editor) => {
      editorRef.current = editor;
      attachLiveEditor(noteId, editor, titleRef.current);
    },
    [attachLiveEditor, noteId, titleRef]
  );

  const handleVoiceInsert = useCallback(
    (htmlContent: string) => {
      const editor = editorRef.current;
      if (!editor || editor.isDestroyed) {
        return;
      }

      const pos = insertPosition ?? editor.state.selection.to;
      editor
        .chain()
        .focus()
        .setTextSelection(pos)
        .insertContent(sanitizeAiHtml(htmlContent))
        .run();
    },
    [insertPosition]
  );

  const handleVoiceNoteClick = useCallback(async () => {
    const editor = editorRef.current;
    const pos = editor && !editor.isDestroyed ? editor.state.selection.to : 0;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      voiceNoteEditorOpen(pos, stream);
    } catch (e) {
      console.warn('[NoteEditorPage] Microphone access failed:', e);
      toast.error(t('ai.voice.micGenericError'));
    }
  }, [voiceNoteEditorOpen, t]);

  const openShareDialog = () => setIsShareDialogOpen(true);
  const showVoiceNote = canEdit && aiEnabled;

  return (
    <div className="mx-auto max-w-4xl">
      <MobileEditorHeader
        noteId={noteId}
        noteTitle={title}
        accessLevel={accessLevel}
        editorsCanShare={editorsCanShare}
        onShareClick={openShareDialog}
        onBack={() => navigate({ to: ROUTES.DASHBOARD })}
      />

      {connectionState !== null && (
        <div className="mb-3 flex justify-end md:hidden">
          <DocumentConnectionStatus state={connectionState} />
        </div>
      )}

      <NoteControlsPortal
        note={{
          id: noteId,
          title,
          accessLevel,
          editorsCanShare,
          generalAccess,
          generalAccessPermission,
          shareToken,
        }}
        connectionState={connectionState}
        saveState={saveState}
        shareDialogOpen={isShareDialogOpen}
        onShareDialogOpenChange={setIsShareDialogOpen}
      />

      {flagsPending ? <WorkspaceTabBarSkeleton /> : null}
      {aiEnabled && <WorkspaceTabBar studyCount={noteArtifacts?.length ?? 0} />}

      <WorkspaceTabPanel tab="note" tabbed={aiEnabled}>
        <div className="mb-4">
          <Input
            ref={titleInputRef}
            value={title}
            onChange={handleTitleChange}
            readOnly={!canEdit}
            placeholder={t('editor.titlePlaceholder')}
            className="border-0 bg-transparent px-0 text-2xl md:text-2xl font-bold focus-visible:ring-0 focus-visible:ring-offset-0"
          />
        </div>

        {!isAnonymous && (
          <NotePropertiesRow
            noteId={noteId}
            bucket={bucket}
            tags={tags}
            supertag={supertag}
            supertagFields={supertagFields}
            isOwner={accessLevel === ACCESS.OWNER}
            {...(suggestionsEnabled ? { onSuggest: handleSuggest } : {})}
            isSuggesting={suggestion.isPending}
          />
        )}

        {suggestion.suggestion && (
          <OrganizeSuggestionCard
            suggestion={suggestion.suggestion}
            currentBucket={bucket}
            currentTags={tags}
            onDismiss={suggestion.dismiss}
          />
        )}

        <CollaborativeEditor
          noteId={noteId}
          initialContent={initialContent}
          onUpdate={handleContentChange}
          editable={canEdit}
          canTag={!isAnonymous && accessLevel === ACCESS.OWNER}
          autoFocus={canEdit && isNewNote}
          localFirst={isNewNote}
          onEditorReady={handleEditorReady}
          onVoiceNote={showVoiceNote ? handleVoiceNoteClick : undefined}
          onLiveCollaborationChange={handleLiveCollaborationChange}
          onConnectionStateChange={setConnectionState}
        />

        {showVoiceNote && (
          <VoiceNoteRecorder
            mode="insert"
            open={voiceNoteOpen}
            onClose={voiceNoteClose}
            onInsert={handleVoiceInsert}
            preAcquiredStream={preAcquiredStream}
          />
        )}
      </WorkspaceTabPanel>

      {aiEnabled && (
        <WorkspaceTabPanel tab="study" tabbed>
          <StudyToolsTab
            noteId={noteId}
            selectedArtifactId={selectedArtifactId}
            onSelectArtifact={selectArtifact}
          />
        </WorkspaceTabPanel>
      )}
    </div>
  );
}

export function NoteEditorPage() {
  const { noteId } = useParams({ from: '/_app/notes/$noteId' });
  const navigate = useNavigate();
  const { t } = useTranslation('notes');

  const {
    data: note,
    isLoading,
    isError,
    error,
    isFetching,
    refetch,
  } = useNote(noteId);
  const terminalError =
    ApiClientError.isApiClientError(error) &&
    TERMINAL_ACCESS_STATUSES.has(error.status);

  if (isLoading) {
    return <NoteEditorSkeleton label={t('editor.loadingNote')} />;
  }

  if (isError && (!note || terminalError)) {
    return (
      <ErrorState
        title={t('editor.failedToLoad')}
        message={t(noteLoadErrorKey(error))}
        onRetry={() => navigate({ to: ROUTES.DASHBOARD })}
        retryLabel={t('editor.backToNotes')}
      />
    );
  }

  if (!note) {
    return null;
  }

  return (
    <>
      {isError ? (
        <div
          role="alert"
          className="mx-auto mb-4 flex max-w-4xl flex-wrap items-center justify-between gap-3 rounded-lg border border-(--border) p-4"
        >
          <p className="text-sm text-(--muted-foreground)">
            {t('editor.refreshError')}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={isFetching}
            onClick={() => {
              void refetch();
            }}
          >
            {t('editor.retryRefresh')}
          </Button>
        </div>
      ) : null}
      <NoteEditor
        key={note.id}
        noteId={note.id}
        initialTitle={note.title}
        initialContent={note.content}
        accessLevel={note.accessLevel}
        bucket={note.bucket}
        tags={note.tags}
        supertag={note.supertag}
        supertagFields={note.supertagFields}
        generalAccess={note.generalAccess}
        generalAccessPermission={note.generalAccessPermission}
        shareToken={note.shareToken}
        editorsCanShare={note.editorsCanShare}
      />
    </>
  );
}
