import { createExecutionContext } from '../../ai/testing/create-execution-context';
import { ArtifactDraftCollector } from '../infrastructure/orchestrator/artifact-draft-collector';
import { ForeignContentTracker } from '../infrastructure/orchestrator/foreign-content-tracker';
import { ProposalCollector } from '../infrastructure/orchestrator/proposal-collector';
import { WebFetchAllowlist } from '../infrastructure/orchestrator/web-fetch-allowlist';
import { WebSourceCollector } from '../infrastructure/orchestrator/web-source.collector';
import type { AgentToolContext } from '../infrastructure/tools/agent-tool';

/** The context of a fresh run in the `full` phase that has read nothing. */
export function createToolContext(
  overrides: Partial<AgentToolContext> = {}
): AgentToolContext {
  return {
    phase: 'full',
    execution: createExecutionContext({ userId: 'u1' }),
    proposals: new ProposalCollector(),
    artifactDrafts: new ArtifactDraftCollector(),
    foreignContent: new ForeignContentTracker({ messages: [] }),
    webSources: new WebSourceCollector(),
    webFetchAllowlist: new WebFetchAllowlist(),
    ...overrides,
  };
}
