import type { ToolSet } from 'ai';
import { describe, expect, it } from 'vitest';

import { createToolContext } from '../../testing/create-tool-context';
import type { AgentToolGroup, AgentToolPhase } from '../tools/agent-tool';
import { AgentToolRegistry } from './agent-tool.registry';

const fakeTool = (n: string) => ({ [n]: { description: n } }) as ToolSet;

function group(
  name: string,
  opts: { phases: AgentToolPhase[]; toolName?: string }
): AgentToolGroup {
  return {
    name,
    availableIn: (p) => opts.phases.includes(p),
    build: () => fakeTool(opts.toolName ?? name),
  };
}

const ctx = (phase: AgentToolPhase) => createToolContext({ phase });

describe('AgentToolRegistry', () => {
  it('should exclude groups not available in the phase', async () => {
    const registry = new AgentToolRegistry([
      group('read', { phases: ['full', 'readonly'] }),
      group('mutate', { phases: ['full'] }),
    ]);
    const tools = await registry.resolve(ctx('readonly'));
    expect(Object.keys(tools)).toEqual(['read']);
  });

  it('should include a group available in the phase', async () => {
    const registry = new AgentToolRegistry([
      group('web', { phases: ['full'] }),
    ]);
    expect(Object.keys(await registry.resolve(ctx('full')))).toEqual(['web']);
  });

  it('should wait for a group that answers its availability later, keeping the registration order', async () => {
    const registry = new AgentToolRegistry([
      { ...group('off', { phases: [] }), availableIn: async () => false },
      { ...group('late', { phases: [] }), availableIn: async () => true },
      group('web', { phases: ['full'] }),
    ]);

    expect(Object.keys(await registry.resolve(ctx('full')))).toEqual([
      'late',
      'web',
    ]);
  });

  it('should throw when two groups expose the same tool name', async () => {
    const registry = new AgentToolRegistry([
      group('groupA', { phases: ['full'], toolName: 'shared' }),
      group('groupB', { phases: ['full'], toolName: 'shared' }),
    ]);
    await expect(registry.resolve(ctx('full'))).rejects.toThrow(
      /Duplicate agent tool name: shared/
    );
  });
});
