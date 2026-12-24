import type {
  AgentArtifactDraft,
  AgentStopReason,
} from '@knowtis/shared-types';

import type { AIDomainError } from '../../ai/domain/errors/ai.errors';
import type { AgentMessage } from './agent-message';
import type { ProposedMutation } from './proposed-mutation';

export interface AgentTurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly model: string;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export interface AgentSource {
  readonly id: string;
  readonly title: string;
}

export interface WebSource {
  readonly title: string;
  readonly url: string;
}

export interface AgentCommitResult {
  readonly noteId: string;
  readonly title: string;
  readonly kind: 'create' | 'update' | 'share';
}

export type AgentEvent =
  | { readonly type: 'thinking'; readonly text: string }
  | { readonly type: 'chunk'; readonly text: string }
  | { readonly type: 'artifact-draft'; readonly draft: AgentArtifactDraft }
  | { readonly type: 'step'; readonly messages: readonly AgentMessage[] }
  | {
      readonly type: 'done';
      readonly usage: AgentTurnUsage;
      readonly sources: readonly AgentSource[];
      readonly webSources: readonly WebSource[];
      readonly stopReason: AgentStopReason;
    }
  | {
      readonly type: 'proposal';
      readonly proposal: ProposedMutation;
      /** Share proposals only: the model had read content someone other than the user may have written when it proposed. */
      readonly readForeignContent?: boolean;
      readonly usage: AgentTurnUsage;
    }
  | { readonly type: 'aborted'; readonly usage: AgentTurnUsage }
  | {
      readonly type: 'error';
      readonly error: AIDomainError | { code: string; message: string };
      readonly usage?: AgentTurnUsage;
    };
