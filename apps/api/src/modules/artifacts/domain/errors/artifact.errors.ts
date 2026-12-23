export interface ArtifactDomainError {
  readonly code: string;
  readonly message: string;
}

export const ArtifactErrorCodes = {
  INVALID_ARTIFACT_TYPE: 'INVALID_ARTIFACT_TYPE',
  ARTIFACT_NOT_FOUND: 'ARTIFACT_NOT_FOUND',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  GENERATION_FAILED: 'GENERATION_FAILED',
  EMPTY_CONTENT: 'EMPTY_CONTENT',
  CONTENT_TOO_LARGE: 'CONTENT_TOO_LARGE',
  PROMPT_INJECTION_DETECTED: 'PROMPT_INJECTION_DETECTED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  INVALID_QUIZ_SCOPE: 'INVALID_QUIZ_SCOPE',
  INVALID_QUIZ_ANSWER: 'INVALID_QUIZ_ANSWER',
  INVALID_CARD_INDEX: 'INVALID_CARD_INDEX',
  ARTIFACT_DRAFT_NOT_FOUND: 'ARTIFACT_DRAFT_NOT_FOUND',
  ARTIFACT_VERSION_NOT_FOUND: 'ARTIFACT_VERSION_NOT_FOUND',
  ARTIFACT_NOTE_NOT_FOUND: 'ARTIFACT_NOTE_NOT_FOUND',
  HTML_ARTIFACT_REJECTED: 'HTML_ARTIFACT_REJECTED',
} as const;

export type ArtifactErrorCode =
  (typeof ArtifactErrorCodes)[keyof typeof ArtifactErrorCodes];

function createArtifactError(
  code: ArtifactErrorCode,
  message: string
): ArtifactDomainError {
  return { code, message };
}

export const ArtifactErrors = {
  invalidType: (type: string) =>
    createArtifactError(
      ArtifactErrorCodes.INVALID_ARTIFACT_TYPE,
      `Invalid artifact type: ${type}`
    ),

  notFound: (id: string) =>
    createArtifactError(
      ArtifactErrorCodes.ARTIFACT_NOT_FOUND,
      `Artifact not found: ${id}`
    ),

  permissionDenied: (message = 'Permission denied') =>
    createArtifactError(ArtifactErrorCodes.PERMISSION_DENIED, message),

  emptyContent: () =>
    createArtifactError(
      ArtifactErrorCodes.EMPTY_CONTENT,
      'Cannot generate artifact: the note has no content. Write some content first.'
    ),

  contentTooLarge: (maxChars: number) =>
    createArtifactError(
      ArtifactErrorCodes.CONTENT_TOO_LARGE,
      `Note content is too large to generate an artifact (max ${maxChars} characters). Split the note into smaller ones and try again.`
    ),

  promptInjectionDetected: () =>
    createArtifactError(
      ArtifactErrorCodes.PROMPT_INJECTION_DETECTED,
      'Cannot generate artifact: the note contains text that reads like instructions to the AI. Remove it and try again.'
    ),

  generationFailed: (reason: string) =>
    createArtifactError(
      ArtifactErrorCodes.GENERATION_FAILED,
      `Artifact generation failed: ${reason}`
    ),

  internalError: (message: string) =>
    createArtifactError(
      ArtifactErrorCodes.INTERNAL_ERROR,
      `Internal error: ${message}`
    ),

  invalidQuizScope: (reason: string) =>
    createArtifactError(
      ArtifactErrorCodes.INVALID_QUIZ_SCOPE,
      `Invalid quiz attempt scope: ${reason}`
    ),

  invalidQuizAnswer: (reason: string) =>
    createArtifactError(
      ArtifactErrorCodes.INVALID_QUIZ_ANSWER,
      `Invalid quiz answer: ${reason}`
    ),

  invalidCardIndex: (cardIndex: number) =>
    createArtifactError(
      ArtifactErrorCodes.INVALID_CARD_INDEX,
      `Card ${cardIndex} is not part of this deck`
    ),

  draftNotFound: (toolCallId: string) =>
    createArtifactError(
      ArtifactErrorCodes.ARTIFACT_DRAFT_NOT_FOUND,
      `Artifact draft not found: ${toolCallId}`
    ),

  versionNotFound: (version: number) =>
    createArtifactError(
      ArtifactErrorCodes.ARTIFACT_VERSION_NOT_FOUND,
      `Artifact version not found: ${version}`
    ),

  noteNotFound: (noteId: string) =>
    createArtifactError(
      ArtifactErrorCodes.ARTIFACT_NOTE_NOT_FOUND,
      `Note not found: ${noteId}`
    ),

  htmlRejected: (reason: string) =>
    createArtifactError(
      ArtifactErrorCodes.HTML_ARTIFACT_REJECTED,
      `The HTML cannot be saved: ${reason}`
    ),
} as const;
