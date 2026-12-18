import { diagnose } from './detective.js';
import { record, save, terminal, testFile, previousDiff } from './phase-common.js';
import type { HuntFlake, HuntPhaseContext } from './phase-common.js';
import { log, readFile, resolve } from './phase-common.js';

export async function diagnosePhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number,
): Promise<void> {
  if (terminal(context, flake, 'diagnose', attempt)) return;
  const started = Date.now();
  const phase = record(flake, 'diagnose', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('diagnose', flake, attempt);
    const sourcePath = resolve(context.target, testFile(flake.name));
    const source = await readFile(sourcePath, 'utf8').catch(() => '');
    const previousProof = attempt > 1
      ? context.ledger.proofResults(context.id, flake.name, attempt - 1) : [];
    const priorFailures = previousProof.filter((item) => item.outcome === 'failed');
    const previousInspect = attempt > 1
      ? context.ledger.phase(context.id, flake.name, 'inspect', attempt - 1) : undefined;
    const previousReview = previousInspect?.verdict
      ? [`Previous review: ${previousInspect.verdict}`] : [];
    const previousGate = attempt > 1
      ? context.ledger.phase(context.id, flake.name, 'gate', attempt - 1) : undefined;
    const gateFeedback = previousGate?.verdict
      ? [`Previous SonarQube gate: ${previousGate.verdict}`] : [];
    const oldDiff = previousDiff(context, previousInspect?.commitId);
    const input = {
      testIdentity: flake.name,
      failureCount: priorFailures.length > 0 ? priorFailures.length : flake.failed,
      totalRuns: previousProof.length > 0 ? previousProof.length : flake.total,
      failureMessages: [
        ...context.ledger.failures(context.id, flake.name),
        ...priorFailures.map((item) => item.reason ?? 'test failed'),
        ...previousReview,
        ...gateFeedback,
        ...(oldDiff ? [`Previous diff:\n${oldDiff}`] : []),
      ].slice(-20),
      testSource: source,
    };
    const diagnosis = await diagnose(input, context.diagnoseCall, undefined, undefined,
      (model, reason) => log(context.id,
        `model skipped model=${model} reason=${reason.replace(/\s+/g, ' ').slice(0, 160)}`));
    phase.state = 'completed';
    phase.beforeCount = input.failureCount;
    phase.model = diagnosis.model;
    phase.verdict = JSON.stringify(diagnosis);
    await save(context, phase, started);
  } catch (error) {
    phase.state = 'running';
    phase.verdict = error instanceof Error ? error.message : String(error);
    await save(context, phase, started);
    throw error;
  }
}
