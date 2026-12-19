import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Ledger, PhaseRecord } from './ledger.js';

function parseVerdict<T>(verdict: string | undefined): T | undefined {
  if (!verdict) return undefined;
  try {
    return JSON.parse(verdict) as T;
  } catch {
    return undefined;
  }
}

function phaseFor(phases: PhaseRecord[], name: string): PhaseRecord | undefined {
  return [...phases].reverse().find((phase) => phase.phase === name);
}

function causeFor(phase: PhaseRecord | undefined): string {
  try {
    const value = JSON.parse(phase?.verdict ?? '{}') as {
      diagnosis?: { cause?: string; evidence?: string[] };
    };
    return value.diagnosis?.cause ?? 'cause not recorded';
  } catch {
    return 'cause not recorded';
  }
}

function evidenceFor(phase: PhaseRecord | undefined): string {
  try {
    const value = JSON.parse(phase?.verdict ?? '{}') as {
      diagnosis?: { evidence?: string[] };
    };
    return value.diagnosis?.evidence?.join('; ') ?? 'no evidence recorded';
  } catch {
    return 'no evidence recorded';
  }
}


function reportTest(ledger: Ledger, id: string, name: string): string[] {
  const phases = ledger.phases(id).filter((phase) => phase.testName === name);
  const run = ledger.getRun(id);
  const proof = [...phases].reverse().find((phase) => phase.phase === 'prove');
  const outcome = ledger.outcome(id, name);
  const inspect = phaseFor(phases, 'inspect');
  const gate = phaseFor(phases, 'gate');
  const publish = phaseFor(phases, 'publish');
  const reproducePhaseRecord = phaseFor(phases, 'reproduce');
  const reproduceResult = parseVerdict<{ scope?: string; condition?: string; failures?: number; runs?: number }>(reproducePhaseRecord?.verdict);
  const flags = [...new Set(phases.flatMap((phase) => phase.flags))];
  const flake = ledger.savedFlakes(id).find((item) => item.name === name);
  const shortName = name.split(' :: ').at(-1) ?? name;
  const rawCause = causeFor(phaseFor(phases, 'diagnose')).replace(/\s+/g, ' ');
  const cause = (rawCause.split(/(?<=[.!?])\s+/)[0] ?? rawCause).slice(0, 200);
  const lines = [`### ${shortName}`, `Cause: ${cause}`];
  if (reproducePhaseRecord) {
    if (reproducePhaseRecord.state === 'failed') {
      lines.push('Control: could not reproduce the failure on the original code.');
    } else if (reproduceResult) {
      const controlFailures = reproduceResult.failures ?? flake?.failed ?? 0;
      const controlRuns = reproduceResult.runs ?? flake?.total ?? 0;
      const controlCondition = reproduceResult.condition ?? 'normal';
      const controlScope = reproduceResult.scope ?? 'file';
      lines.push(`Control: the original failed ${controlFailures} of ${controlRuns} runs under ${controlCondition} with ${controlScope === 'run' ? 'all test files' : 'the file of the test'}.`);
    }
  }
  if (proof) {
    const proofResult = parseVerdict<{ reason?: string; condition?: string; n?: number; total?: number }>(proof.verdict);
    if (proofResult?.reason === 'too rare to prove') {
      lines.push('Proof: not run, the failure is too rare to prove a fix.');
    } else if (proofResult) {
      const p = (reproduceResult?.runs ?? 0) > 0 ? (reproduceResult!.failures ?? 0) / (reproduceResult!.runs ?? 1) : 0;
      const n = proofResult.n ?? 0;
      const total = proofResult.total ?? 0;
      const failingRuns = proof.afterCount ?? 0;
      const normalRuns = total - n;
      lines.push(`Proof: the repaired code failed ${failingRuns} of ${total} runs (${n} under ${proofResult.condition ?? 'unknown'} condition, ${normalRuns} under normal condition).`);
      if (failingRuns === 0) {
        const chance = Math.min(100, Math.max(0.001, Math.pow(1 - p, n) * 100));
        lines.push(`A fix that does nothing would pass this with a chance of about ${chance < 0.1 ? 'less than 0.1%' : `${chance.toFixed(1)}%`}.`);
      }
    } else {
      lines.push(`Proof: the repaired code failed ${proof.afterCount} of ${proof.afterTotal || run?.proveRuns || 0} runs under the same conditions.`);
      if ((proof.afterCount ?? 0) === 0) {
        const p = (reproduceResult?.runs ?? 0) > 0 ? (reproduceResult!.failures ?? 0) / (reproduceResult!.runs ?? 1) : 0;
        const n = proof.afterTotal || run?.proveRuns || 300;
        const chance = Math.min(100, Math.max(0.001, Math.pow(1 - p, n) * 100));
        lines.push(`A fix that does nothing would pass this with a chance of about ${chance < 0.1 ? 'less than 0.1%' : `${chance.toFixed(1)}%`}.`);
      }
    }
  } else {
    lines.push(`Before: failed ${flake?.failed ?? 0} of ${flake?.total ?? 0}.`);
    lines.push('After: not proved.');
  }
  const conditionCounts = ledger.conditionCounts(id, name);
  if (conditionCounts.length > 0) {
    lines.push(`Conditions: ${conditionCounts.map((row) =>
      `failed ${row.failed} of ${row.total} ${row.profile}`).join(', ')}.`);
  }
  if (ledger.conditionDependent(id).some((item) => item.name === name)) {
    lines.push('Classification: depends on conditions.');
  }
  const workerModels = phases.map((phase) => phase.workerModel).filter(Boolean);
  if (workerModels.length > 0) {
    lines.push(`Worker model: ${[...new Set(workerModels)].join(', ')}.`);
  }
  const gateStatus = gate ? gateStatusOf(gate) : 'not run';
  lines.push(`Gate: ${gateStatus}.`);
  if (run?.publish) {
    if (!publish) {
      lines.push('Pull request: none recorded');
    } else {
      try {
        const pr = JSON.parse(publish.verdict) as { url?: string };
        lines.push(`Pull request: ${pr.url ?? 'not recorded'}`);
      } catch { lines.push('Pull request: not recorded'); }
    }
  }
  if (proof) {
    const marker = proof.verdict.indexOf('proof condition ');
    lines.push(`Proof conditions: ${marker < 0 ? 'recorded' : proof.verdict.slice(marker)}.`);
  }
  if (inspect?.flags.includes('model review skipped')) flags.push('model review skipped');
  lines.push(`Flags: ${[...new Set(flags)].join(', ') || 'none'}.`);
  const orig = ledger.monitoringBranchStats(id, 'original', name);
  const rep = ledger.monitoringBranchStats(id, name, name);
  if (orig.total > 0 || rep.total > 0) {
    lines.push(`While monitoring: original failed ${orig.failed} of ${orig.total}, repaired ${rep.failed} of ${rep.total}.`);
  }
  let plainOutcome: string = outcome;
  const failedWhileMonitoring = rep.failed > 0;
  const hasUsageLimit = phases.some((p) => p.phase === 'fix' && p.state === 'interrupted' && p.verdict === 'usage_limit');
  if (failedWhileMonitoring) {
    plainOutcome = 'failed again while monitoring, needs human attention';
  } else if (outcome === 'ready_for_review') plainOutcome = 'proved; review required';
  else if (outcome === 'fixed_in_test_code') {
    plainOutcome = 'fixed in test code; check for a hidden bug';
  } else if (outcome === 'fixed_not_published') plainOutcome = 'proved fixed';
  else if (outcome === 'needs_you') plainOutcome = 'needs human attention';
  else if (outcome === 'pending' && hasUsageLimit) {
    plainOutcome = 'not finished, the free model limit was reached';
  }
  lines.push(`Outcome: ${plainOutcome}.`);
  if (outcome === 'needs_you' || outcome === 'pending') {
    lines.push(`Evidence: ${evidenceFor(phaseFor(phases, 'diagnose'))}`);
  }
  return lines;
}

function gateStatusOf(phase: PhaseRecord): string {
  try {
    const result = JSON.parse(phase.verdict) as { status?: string };
    return result.status ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export type ReportOpening = (facts: string[]) => Promise<string | undefined>;

function openingWithModel(
  fallback: string, facts: string[], candidate: string | undefined,
): string {
  if (!candidate?.trim()) return fallback;
  const numbers = candidate.match(/[-+]?\d+(?:\.\d+)?/g) ?? [];
  const known = facts.flatMap((fact) => fact.match(/[-+]?\d+(?:\.\d+)?/g) ?? []);
  if (numbers.some((number) => !known.includes(number))) return fallback;
  const text = candidate.trim();
  if (text.split(/\s+/).length > 35 || (text.match(/[.!?](?:\s|$)/g) ?? []).length > 2) {
    return fallback;
  }
  return text;
}

export async function writeReport(
  ledger: Ledger, id: string, modelOpening?: ReportOpening,
): Promise<string> {
  try {
    const run = ledger.getRun(id);
  if (!run) throw new Error(`Unknown run: ${id}`);
  const flakes = ledger.savedFlakes(id);
  const failedWhileMonitoring = (flakeName: string) =>
    ledger.monitoringBranchStats(id, flakeName, flakeName).failed > 0;
  const fixed = flakes.filter((flake) => {
    const outcome = ledger.outcome(id, flake.name);
    return !failedWhileMonitoring(flake.name) && (outcome === 'fixed' || outcome === 'fixed_not_published' ||
      outcome === 'ready_for_review');
  }).length;
  const testOnly = flakes.filter((flake) =>
    ledger.outcome(id, flake.name) === 'fixed_in_test_code').length;
  const needs = flakes.filter((flake) => {
    const outcome = ledger.outcome(id, flake.name);
    return failedWhileMonitoring(flake.name) || outcome === 'needs_you';
  }).length;
  const notFinished = flakes.filter((flake) => {
    const outcome = ledger.outcome(id, flake.name);
    const phases = ledger.phases(id).filter((p) => p.testName === flake.name);
    const hasUsageLimit = phases.some((p) => p.phase === 'fix' && p.state === 'interrupted' && p.verdict === 'usage_limit');
    return outcome === 'pending' && hasUsageLimit;
  }).length;
  const stats = ledger.reportStats(id);
  const fallback = flakes.length === 0 ? 'No flakes were found.' :
    `${fixed} fixed, ${testOnly} fixed in test code, check that no bug is hidden, ` +
      `${needs} needs you${notFinished > 0 ? `, ${notFinished} not finished` : ''}.`;
  const facts = [
    `Flakes: ${flakes.length}`, `Fixed: ${fixed}`, `Fixed in test code: ${testOnly}`,
    `Needs you: ${needs}`,
    ...(notFinished > 0 ? [`Not finished: ${notFinished}`] : []),
    `Test runs: ${stats.results}`, `Infrastructure failures: ${stats.infrastructure}`,
  ];
  const candidate = modelOpening ? await modelOpening(facts).catch(() => undefined) : undefined;
  const opening = openingWithModel(fallback, facts, candidate);
  const content = [
    `# ${opening}`,
    '',
    ...(!run.publish ? ['not published', ''] : []),
    ...flakes.flatMap((flake) => reportTest(ledger, id, flake.name)),
    flakes.length === 0 ? 'No test failure was proved.' : '',
    `${ledger.cleanTestRuns(id).length} stable tests had no failures.`,
    '',
    '## Run facts',
    `Total test runs: ${stats.results}.`,
    `Running time: ${Math.floor(stats.elapsedMs / 1000)} seconds.`,
    `Monitoring test results: ${ledger.monitoringCount(id)}.`,
    `Crashes survived (resumes): ${ledger.resumeCount(id)}.`,
    `Infrastructure failures: ${stats.infrastructure}.`,
    `Model calls: ${stats.modelCalls}.`,
    `Tirion: ${stats.modelCalls} model requests; input tokens ${stats.inputTokens ?? 'unknown'}; ` +
      `output tokens ${stats.outputTokens ?? 'unknown'}.`,
    `Zero failures in ${run.proveRuns} runs means a failure rate probably below ${3 / run.proveRuns} (95% confidence), not zero.`,
    '',
  ].filter((line) => line !== '').join('\n');
  await mkdir('runs', { recursive: true });
  const path = resolve('runs', `${id}.report.md`);
  await writeFile(path, content);
  return path;
  } catch (err) {
    throw err;
  }
}


