import type { AgentMessage } from '../../domain/agent-message';
import { readsForeignContent } from '../../domain/memory-taint';
import type { AgentRunInput } from '../../domain/ports/agent-orchestrator.port';

/**
 * Whether the model had read content someone other than the user may have written before the step now
 * running. A step is recorded once it ends: its calls were written before its own results came back.
 */
export class ForeignContentTracker {
  private seen: boolean;

  constructor(
    input: Pick<AgentRunInput, 'messages' | 'historyReadForeignContent'>
  ) {
    this.seen =
      input.historyReadForeignContent === true ||
      readsForeignContent(input.messages);
  }

  get readForeignContent(): boolean {
    return this.seen;
  }

  recordStep(messages: readonly AgentMessage[]): void {
    this.seen ||= readsForeignContent(messages);
  }
}
