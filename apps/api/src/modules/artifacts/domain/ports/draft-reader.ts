export interface HtmlDraft {
  noteId: string;
  title: string;
  html: string;
  tainted: boolean;
  model: string | null;
  turnId: string | null;
}

export interface DraftReader {
  /** Answers null for a conversation the user does not own. */
  findDraft(
    userId: string,
    conversationId: string,
    toolCallId: string
  ): Promise<HtmlDraft | null>;
}

export const DRAFT_READER = Symbol('DRAFT_READER');
