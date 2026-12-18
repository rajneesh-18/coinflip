import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Ledger, PhaseRecord } from './ledger.js';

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

function reportTest(ledger: Ledger, id: string, name: string, proveRuns: number): string[] {
  const phases = ledger.phases(id).filter((phase) => phase.testName === name);
  const proof = [...phases].reverse().find((phase) => phase.phase === 'prove');
  const outcome = ledger.outcome(id, name);
  const inspect = phaseFor(phases, 'inspect');
  const gate = phaseFor(phases, 'gate');
  const publish = phaseFor(phases, 'publish');
  const flags = [...new Set(phases.flatMap((phase) => phase.flags))];
  const lines = [`### ${name}`, `Cause: ${causeFor(phaseFor(phases, 'diagnose'))}`];
  if (proof && proof.state === 'completed') {
    lines.push(`Before and after: failed ${proof.beforeCount} of ${proveRuns}, then ` +
      `${proof.afterCount} of ${proveRuns}.`);
  } else {
    const flake = ledger.savedFlakes(id).find((item) => item.name === name);
    lines.push(`Before: failed ${flake?.failed ?? 0} of ${flake?.total ?? 0}; ` +
      'after: not proved.');
  }
  if (publish) {
    try {
      const pr = JSON.parse(publish.verdict) as { url?: string };
      if (pr.url) lines.push(`Pull request: ${pr.url}`);
    } catch { /* Malformed ledger data is not presented as a link. */ }
  } else {
    lines.push('Pull request: none recorded');
  }
  if (proof?.state === 'completed' && proof.afterCount === 0) {
    lines.push(`Zero failures in ${proveRuns} runs means a failure rate probably below ` +
      `${3 / proveRuns} (95% confidence), not zero.`);
  }
  const gateStatus = gate ? gateStatusOf(gate) : 'unknown';
  lines.push(`Gate: ${gateStatus}`);
  if (gateStatus === 'unknown') lines.push('Gate unknown.');
  if (inspect?.flags.includes('model review skipped')) lines.push('Model review skipped.');
  lines.push(`Flags: ${flags.join(', ') || 'none'}`);
  if (outcome === 'needs_you' || outcome === 'pending') {
    lines.push(`Needs a human (${outcome}): ${causeFor(phaseFor(phases, 'diagnose'))}.`);
    lines.push(`Evidence: ${evidenceFor(phaseFor(phases, 'diagnose'))}`);
  } else if (outcome === 'fixed_in_test_code') {
    lines.push('Outcome: fixed in test code, check that no bug is hidden.');
  } else if (outcome === 'fixed_not_published' || outcome === 'fixed' ||
    outcome === 'ready_for_review') {
    const result = outcome === 'ready_for_review'
      ? 'proved, gate passed; human review remains' : outcome;
    lines.push(`Outcome: ${result}.`);
  } else {
    lines.push(`Outcome: ${outcome}; not proved fixed.`);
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
  const run = ledger.getRun(id);
  if (!run) throw new Error(`Unknown run: ${id}`);
  const flakes = ledger.savedFlakes(id);
  const fixed = flakes.filter((flake) => {
    const outcome = ledger.outcome(id, flake.name);
    return outcome === 'fixed' || outcome === 'fixed_not_published' ||
      outcome === 'ready_for_review';
  }).length;
  const testOnly = flakes.filter((flake) =>
    ledger.outcome(id, flake.name) === 'fixed_in_test_code').length;
  const needs = flakes.filter((flake) => ledger.outcome(id, flake.name) === 'needs_you').length;
  const stats = ledger.reportStats(id);
  const fallback = flakes.length === 0 ? 'No flakes were found.' :
    `${fixed} fixed, ${testOnly} fixed in test code, check that no bug is hidden, ` +
      `${needs} needs you.`;
  const facts = [
    `Flakes: ${flakes.length}`, `Fixed: ${fixed}`, `Fixed in test code: ${testOnly}`,
    `Needs you: ${needs}`,
    `Test runs: ${stats.results}`, `Infrastructure failures: ${stats.infrastructure}`,
  ];
  const candidate = modelOpening ? await modelOpening(facts).catch(() => undefined) : undefined;
  const opening = openingWithModel(fallback, facts, candidate);
  const content = [
    `# ${opening}`,
    '',
    ...flakes.flatMap((flake) => reportTest(ledger, id, flake.name, run.proveRuns)),
    flakes.length === 0 ? 'No test failure was proved.' : '',
    ...ledger.cleanTestRuns(id).map((item) =>
      `${item.name}: zero failures in ${item.total} runs means a failure rate probably ` +
      `below ${3 / item.total} (95% confidence), not zero.`),
    '',
    '## Run facts',
    `Total test runs: ${stats.results}.`,
    `Running time: ${Math.floor(stats.elapsedMs / 1000)} seconds.`,
    `Monitoring test results: ${ledger.monitoringCount(id)}.`,
    `Crashes survived (resumes): ${ledger.resumeCount(id)}.`,
    `Infrastructure failures: ${stats.infrastructure}.`,
    `Model calls: ${stats.modelCalls}.`,
    `Tirion runs and tokens: ${stats.modelCalls} calls; ` +
      `${stats.tokens || 'unknown'} tokens.`,
    '',
  ].filter((line) => line !== '').join('\n');
  await mkdir('runs', { recursive: true });
  const path = resolve('runs', `${id}.report.md`);
  await writeFile(path, content);
  return path;
}


