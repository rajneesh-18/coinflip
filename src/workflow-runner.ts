import {
  AgentWorkflowRunner, OmegaRuntime, ToolRegistry,
} from '@future-agi/omega-core';
import type { AgentWorkflowCheckpoint, ToolDefinition } from '@future-agi/omega-core';
import { loadCheckpoint, saveCheckpoint } from './runner.js';

export async function runCheckpointedWorkflow(options: {
  id: string;
  checkpointPath: string;
  steps: number;
  tools: ToolDefinition[];
  workflow: unknown;
  resume: boolean;
  restartOnResumeFailure?: boolean;
}): Promise<void> {
  const registry = new ToolRegistry();
  for (const tool of options.tools) registry.register(tool);
  const createRunner = () => new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools: registry }),
    // Ledger-backed tools are safe to repeat, so no tool journal is required.
    journal: false,
    maxSupersteps: options.steps + 2,
    onCheckpoint: (checkpoint: AgentWorkflowCheckpoint) =>
      saveCheckpoint(options.checkpointPath, checkpoint),
  });
  const runner = createRunner();
  const checkpoint = options.resume ? await loadCheckpoint(options.checkpointPath) : undefined;
  try {
    const result = checkpoint
      ? await runner.resume(options.workflow as never, { input: {} }, { checkpoint })
      : await runner.run(options.workflow as never, { input: {} });
    if (result.status !== 'succeeded') {
      const failures = result.steps
        .map((step) => `${step.nodeId}:${step.status}:${step.error ?? ''}`).join('; ');
      throw new Error(`Workflow ended with status ${result.status}: ${failures}`);
    }
  } catch (error) {
    if (!checkpoint || !options.restartOnResumeFailure) throw error;
    // Re-run from the beginning when Omega cannot schedule the failed checkpoint node;
    // ledger-backed phase tools make already-finished steps return immediately.
    const fresh = createRunner();
    const result = await fresh.run(options.workflow as never, { input: {} });
    if (result.status !== 'succeeded') {
      const failures = result.steps
        .map((step) => `${step.nodeId}:${step.status}:${step.error ?? ''}`).join('; ');
      throw new Error(`Workflow ended with status ${result.status}: ${failures}`);
    }
  }
}

