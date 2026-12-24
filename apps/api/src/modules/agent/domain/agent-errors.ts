import {
  AGENT_CONVERSATION_NOT_FOUND_CODE,
  AGENT_EMAIL_NOT_VERIFIED_CODE,
  AGENT_PROPOSAL_EXPIRED_CODE,
  AGENT_TURN_ERROR_CODE,
  AGENT_TURN_NOT_CONTINUABLE_CODE,
  ANONYMOUS_LIMITS,
  ANONYMOUS_NOTE_LIMIT_CODE,
  type HtmlArtifactRejection,
} from '@knowtis/shared-types';

import type { NoteContentStatus } from './retrieval';

export const CONVERSATION_NOT_FOUND_MESSAGE = 'Conversation not found';

export interface AgentDomainError {
  readonly code: string;
  readonly message: string;
}

const make = (code: string, message: string): AgentDomainError => ({
  code,
  message,
});

const MAX_ECHOED_EDIT_CHARS = 200;

const EDIT_WOULD_LOSE_CONTENT = 'AGENT_EDIT_WOULD_LOSE_CONTENT';

const echo = (text: string): string =>
  text.length <= MAX_ECHOED_EDIT_CHARS
    ? text
    : `${text.slice(0, MAX_ECHOED_EDIT_CHARS)}…`;

const cutOffMidText = (field: string, maxChars: number): string =>
  `${field} is exactly ${maxChars} characters, the most one call accepts, so it was almost certainly cut off mid-text; nothing was proposed.`;

const sendShorter = (maxChars: number): string =>
  `Send it again shorter than ${maxChars} characters: condense it, or propose part of it now and tell the user the rest can follow once they confirm.`;

export const AgentErrors = {
  invalidProposal: (reason: string) =>
    make('AGENT_INVALID_PROPOSAL', `Invalid proposal: ${reason}`),
  staleNote: (noteId: string) =>
    make(
      'AGENT_STALE_NOTE',
      `Note ${noteId} changed since the proposal was created`
    ),
  proposalExpired: () =>
    make(AGENT_PROPOSAL_EXPIRED_CODE, 'This proposal expired; ask again'),
  proposalAlreadyPending: () =>
    make(
      'AGENT_PROPOSAL_ALREADY_PENDING',
      'Nothing was proposed: this reply already proposed a change, and only one change at a time can wait for the user. Tell the user what else you would change; they can ask for it once they decide on the pending one.'
    ),
  artifactAlreadyDrafted: () =>
    make(
      'AGENT_ARTIFACT_ALREADY_DRAFTED',
      'Nothing was drafted: this reply already drafted an HTML artifact, and one reply drafts only one. Tell the user what else you would draft; they can ask for it next.'
    ),
  artifactRejected: ({ code, detail }: HtmlArtifactRejection) =>
    make(
      'AGENT_ARTIFACT_REJECTED',
      `Nothing was drafted: the HTML was rejected (${code}): ${detail}. Fix that and call the tool again with the whole document.`
    ),
  permissionDenied: () =>
    make('AGENT_PERMISSION_DENIED', 'You cannot perform this action'),
  anonymousNoteLimit: () =>
    make(
      ANONYMOUS_NOTE_LIMIT_CODE,
      `Guest accounts can keep up to ${ANONYMOUS_LIMITS.maxNotes} notes; create a free account to save more`
    ),
  emailNotVerified: () =>
    make(
      AGENT_EMAIL_NOT_VERIFIED_CODE,
      'Verify your email address before sharing this note'
    ),
  commitFailed: (code: string, message: string) =>
    make(
      'AGENT_COMMIT_FAILED',
      `Could not apply the change (${code}): ${message}`
    ),
  sanitizeRejected: () =>
    make('AGENT_SANITIZE_REJECTED', 'Generated content could not be sanitized'),
  noteNotFound: (noteId: string) =>
    make('AGENT_NOTE_NOT_FOUND', `Note ${noteId} not found or not accessible`),
  conversationNotFound: () =>
    make(AGENT_CONVERSATION_NOT_FOUND_CODE, CONVERSATION_NOT_FOUND_MESSAGE),
  turnIdReused: () =>
    make(
      AGENT_TURN_ERROR_CODE.TURN_ID_REUSED,
      'This turn id was already used for a different message'
    ),
  turnInProgress: () =>
    make(AGENT_TURN_ERROR_CODE.TURN_IN_PROGRESS, 'This turn is still running'),
  turnNotContinuable: () =>
    make(AGENT_TURN_NOT_CONTINUABLE_CODE, 'This turn cannot be continued'),
  turnClaimUnavailable: () =>
    make(
      AGENT_TURN_ERROR_CODE.TURN_CLAIM_UNAVAILABLE,
      'The turn could not be started right now; send it again'
    ),
  editTextNotFound: (position: number, oldText: string) =>
    make(
      'AGENT_EDIT_TEXT_NOT_FOUND',
      `Edit ${position}: this text is not in the note: "${echo(oldText)}". Call getNote again and copy the text exactly as it appears, including Markdown punctuation. If an earlier edit in this call already changed it, target the new text instead.`
    ),
  editTextAmbiguous: (position: number, oldText: string, matches: number) =>
    make(
      'AGENT_EDIT_TEXT_AMBIGUOUS',
      `Edit ${position}: this text appears ${matches} times in the note: "${echo(oldText)}". Include more of the surrounding text so it matches exactly once.`
    ),
  editWouldLoseContent: (nodes: readonly string[]) =>
    make(
      EDIT_WOULD_LOSE_CONTENT,
      `This note holds something the edit path cannot rebuild without dropping it (${nodes.join(', ')}), so the edit was refused rather than applied — approving it would have deleted that from parts of the note nobody asked to change. Tell the user the note has to be edited by hand for now.`
    ),
  aiBlockWouldBeLost: (nodes: readonly string[]) =>
    make(
      EDIT_WOULD_LOSE_CONTENT,
      `This note holds an AI block the user has not inserted or discarded yet (${nodes.join(', ')}). The Markdown you read has no form for it, so you never saw it, and this change would delete it; it was refused rather than proposed. Ask the user to insert or discard the AI block in the note, then try again.`
    ),
  markdownAtLimit: (field: string, maxChars: number) =>
    make(
      'AGENT_MARKDOWN_AT_LIMIT',
      `${cutOffMidText(field, maxChars)} ${sendShorter(maxChars)}`
    ),
  editFieldAtLimit: (
    position: number,
    field: 'oldText' | 'newText',
    maxChars: number
  ) =>
    make(
      'AGENT_MARKDOWN_AT_LIMIT',
      `Edit ${position}: ${cutOffMidText(field, maxChars)} ${
        field === 'oldText'
          ? 'oldText has to stay an exact copy of the note, so do not shorten it by rewording: split the change into several edits, each with a shorter oldText copied exactly from getNote that still appears only once.'
          : sendShorter(maxChars)
      }`
    ),
  wholeBodyUpdateRefused: (status: Exclude<NoteContentStatus, 'complete'>) =>
    make(
      'AGENT_WHOLE_BODY_UPDATE_REFUSED',
      status === 'truncated'
        ? 'You only received part of this note, so replacing its whole body would delete the rest. Use proposeEditNote to change the part you can see, or its appendMarkdown to add to the end.'
        : 'The content of this note was withheld from you, so its body cannot be replaced.'
    ),
} as const;
