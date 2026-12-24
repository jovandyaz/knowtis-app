import { describe, expect, it } from 'vitest';

import type { AgentMessage } from '../../domain/agent-message';
import { ForeignContentTracker } from './foreign-content-tracker';

const QUESTION: AgentMessage = { role: 'user', content: 'Chart my budget.' };
const WEB_READ: AgentMessage = {
  role: 'tool',
  content: '',
  parts: [
    {
      type: 'tool-result',
      toolCallId: 'c1',
      toolName: 'webSearch',
      output: { results: [] },
      outputType: 'json',
    },
  ],
};

describe('ForeignContentTracker', () => {
  it('starts clean for a turn that read nothing', () => {
    const tracker = new ForeignContentTracker({ messages: [QUESTION] });

    expect(tracker.readForeignContent).toBe(false);
  });

  it('counts what the replayed messages hold and what the loaded history says it read', () => {
    expect(
      new ForeignContentTracker({ messages: [QUESTION, WEB_READ] })
        .readForeignContent
    ).toBe(true);
    expect(
      new ForeignContentTracker({
        messages: [QUESTION],
        historyReadForeignContent: true,
      }).readForeignContent
    ).toBe(true);
  });

  it('turns on with the step that read foreign content and stays on', () => {
    const tracker = new ForeignContentTracker({ messages: [QUESTION] });

    tracker.recordStep([WEB_READ]);
    tracker.recordStep([{ role: 'assistant', content: 'Here it is.' }]);

    expect(tracker.readForeignContent).toBe(true);
  });
});
