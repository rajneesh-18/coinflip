import { diagnose } from './detective.js';
import { record, save, terminal, testFile, previousDiff } from './phase-common.js';
import type { HuntFlake, HuntPhaseContext } from './phase-common.js';
import { log, readFile, resolve } from './phase-common.js';
import { dirname, isAbsolute, relative, resolve as resolvePath } from 'node:path';

async function importedModules(
  source: string, sourcePath: string, target: string,
): Promise<Array<{ path: string; source: string }>> {
  const importPattern = /(?:from\s*|import\s*|require\s*\()(['"])(\.\.?\/[^'"]+)\1/g;
  const imports = [...source.matchAll(importPattern)];
  const modules: Array<{ path: string; source: string }> = [];
  let total = 0;
  for (const match of imports) {
    const specifier = match[2];
    if (!specifier || modules.length >= 5) break;
    const base = resolvePath(dirname(sourcePath), specifier);
    const withoutJs = base.endsWith('.js') ? base.slice(0, -3) : base;
    const candidates = [base, `${withoutJs}.ts`, `${withoutJs}.tsx`, `${withoutJs}.js`,
      `${withoutJs}.mjs`, `${withoutJs}.cjs`, `${withoutJs}/index.ts`,
      `${withoutJs}/index.js`];
    for (const candidate of candidates) {
      const path = relative(target, candidate);
      if (path.startsWith('..') || isAbsolute(path)) continue;
      const content = await readFile(candidate, 'utf8').catch(() => '');
      if (!content) continue;
      const bounded = content.slice(0, 20_000 - total);
      modules.push({ path, source: bounded });
      total += bounded.length;
      break;
    }
    if (total >= 20_000) break;
  }
  return modules;
}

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
    const reproducePhaseRecord = context.ledger.phase(context.id, flake.name, 'reproduce', 1);
    if (!reproducePhaseRecord || reproducePhaseRecord.state !== 'completed') {
      throw new Error(`No completed reproduce record for ${flake.name}`);
    }
    const reproduceResult = JSON.parse(reproducePhaseRecord.verdict) as { scope?: string; condition?: string; failures?: number; runs?: number };
    const input = {
      testIdentity: flake.name,
      failureCount: priorFailures.length > 0 ? priorFailures.length : reproduceResult.failures ?? flake.failed,
      totalRuns: previousProof.length > 0 ? previousProof.length : reproduceResult.runs ?? flake.total,
      conditionRates: context.ledger.conditionCounts(context.id, flake.name).map((row) => ({
        condition: row.profile, failed: row.failed, total: row.total,
      })),
      failureMessages: [
        `Control: failed ${reproduceResult.failures ?? flake.failed} of ${reproduceResult.runs ?? flake.total} runs under ${reproduceResult.condition ?? 'normal'} with scope ${reproduceResult.scope ?? 'file'}.`,
        reproduceResult.scope === 'run' ? 'The test does not fail when it is run alone, so a passing single run proves nothing.' : '',
        ...context.ledger.failures(context.id, flake.name),
        ...priorFailures.map((item) => item.reason ?? 'test failed'),
        ...previousReview,
        ...gateFeedback,
        ...(oldDiff ? [`Previous diff:\n${oldDiff}`] : []),
      ].filter(Boolean).slice(-20),
      testSource: source,
      modules: await importedModules(source, sourcePath, context.target),
    };
    const diagnosis = await diagnose(input, context.diagnoseCall, undefined, undefined,
      (model, reason) => log(context.id,
        `model skipped model=${model} reason=${reason.replace(/\s+/g, ' ').slice(0, 160)}`));
    diagnosis.diagnosis.cause = diagnosis.diagnosis.cause.slice(0, 1500);
    diagnosis.diagnosis.suggestedFix = diagnosis.diagnosis.suggestedFix.slice(0, 1500);
    diagnosis.diagnosis.evidence = diagnosis.diagnosis.evidence
      .slice(0, 10)
      .map((entry) => entry.slice(0, 500));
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
