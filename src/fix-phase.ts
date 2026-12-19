import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { mkdir, dirname, resolve, save, terminal, record, testFile, slug,
  defaultFixer, previousDiff, escapePattern, shellQuote } from './phase-common.js';
import type { HuntFlake, HuntPhaseContext } from './phase-common.js';
import type { FixResult } from './fixer.js';
import { stopRecordedWorker, workerRecordPath } from './worker-process.js';
import { createWorktree, resetWorktree } from './worktrees.js';
import { log } from './log.js';

export async function fixPhase(
  context: HuntPhaseContext, flake: HuntFlake, attempt: number,
): Promise<void> {
  await stopRecordedWorker(workerRecordPath(context.id));
  if (terminal(context, flake, 'fix', attempt)) return;
  const diagnosisPhase = context.ledger.phase(context.id, flake.name, 'diagnose', attempt);
  if (!diagnosisPhase || diagnosisPhase.state !== 'completed') return;
  const previous = attempt > 1
    ? context.ledger.phase(context.id, flake.name, 'prove', attempt - 1) ??
      context.ledger.phase(context.id, flake.name, 'inspect', attempt - 1) ??
      context.ledger.phase(context.id, flake.name, 'fix', attempt - 1)
    : undefined;
  const previousGate = attempt > 1
    ? context.ledger.phase(context.id, flake.name, 'gate', attempt - 1) : undefined;
  const gateFailed = previousGate?.state === 'failed' &&
    previousGate.verdict.includes('"status":"ERROR"');
  const retrySource = gateFailed ? previousGate : previous;
  if (attempt > 1 && (!retrySource || !['rejected', 'failed'].includes(retrySource.state))) return;
  const started = Date.now();
  const phase = record(flake, 'fix', attempt);
  context.ledger.setPhase(context.id, phase);
  try {
    await context.beforePhase?.('fix', flake, attempt);
    const base = previousGate?.commitId ?? context.ledger.getRun(context.id)?.commitId;
    if (!base) throw new Error(`Run ${context.id} has no recorded commit`);
    const tree = createWorktree({ target: context.target, runId: context.id,
      testName: flake.name, commitId: base });
    resetWorktree(tree);
    const previousProof = attempt > 1
      ? context.ledger.proofResults(context.id, flake.name, attempt - 1) : [];
    const failedProof = previousProof.filter((item) => item.outcome === 'failed');
    let diagnosis: {
      diagnosis: { cause: string; evidence: string[]; suggestedFix: string; file: string };
    };
    try {
      diagnosis = JSON.parse(diagnosisPhase.verdict);
    } catch (error) {
      await log(context.id, `Failed to parse saved diagnosis verdict: ${error instanceof Error ? error.message : String(error)}; using evidence-only fallback`);
      const fallbackEvidence = context.ledger.failures(context.id, flake.name);
      diagnosis = {
        diagnosis: {
          cause: 'No diagnosis model was available; investigate the recorded failures.',
          evidence: fallbackEvidence.length > 0 ? fallbackEvidence.slice(0, 10) : [failedProof[0]?.reason ?? 'test failed'],
          suggestedFix: 'Make the test deterministic and preserve its assertions.',
          file: testFile(flake.name),
        },
      };
    }
    const previousReason = attempt > 1
      ? (gateFailed ? previousGate?.verdict : previous?.verdict)
        ?.split('\nPrevious diff:\n')[0] ?? '' : '';
    const previousInspect = attempt > 1
      ? context.ledger.phase(context.id, flake.name, 'inspect', attempt - 1) : undefined;
    const rejectedDiff = previousInspect?.verdict.split('\nPrevious diff:\n')[1] ?? '';
    const oldDiff = previousDiff(context, previousInspect?.commitId) || rejectedDiff;
    const separator = flake.name.indexOf(' :: ');
    const testLabel = separator < 0 ? flake.name :
      flake.name.slice(separator + 4).replaceAll(' :: ', ' > ');
    const pattern = `^${escapePattern(testLabel)}$`;
    const run = context.ledger.getRun(context.id);
    const nodeArgs = run?.nodeArgs.map((value) => ` ${shellQuote(value)}`).join('') ?? '';
    const file = shellQuote(testFile(flake.name));
    const command = `node --test${nodeArgs} --test-name-pattern=${shellQuote(pattern)} ${file}`;
    const nameHash = createHash('sha256').update(flake.name).digest('hex').slice(0, 10);
    const reproducePhaseRecord = context.ledger.phase(context.id, flake.name, 'reproduce', 1);
    if (!reproducePhaseRecord || reproducePhaseRecord.state !== 'completed') {
      throw new Error(`No completed reproduce record for ${flake.name}`);
    }
    const reproduceResult = JSON.parse(reproducePhaseRecord.verdict) as { scope?: string; condition?: string; failures?: number; runs?: number };
    const briefPath = resolve('.coinflip', 'work', context.id,
      `${attempt}-${slug(flake.name)}-${nameHash}.md`);
    await mkdir(dirname(briefPath), { recursive: true });
    const fixer = context.fixer ?? defaultFixer;
    const runRecord = context.ledger.getRun(context.id);
    const workerModels = runRecord?.workerModels ?? [];
    const exhausted = new Set(context.ledger.exhaustedModels(context.id));
    const availableModels = workerModels.filter((model) => !exhausted.has(model));

    let result: FixResult | undefined;
    let selectedWorkerModel = '';
    const delays = [60_000, 120_000, 240_000, 480_000, 900_000];
    let permissionDeniedCount = 0;

    while (permissionDeniedCount < 3) {
      const briefLines = [
        `Repair flaky test ${flake.name}.`, `Diagnosis: ${diagnosis.diagnosis.cause}`,
        `Evidence: ${diagnosis.diagnosis.evidence.join('; ')}`,
        `Suggested fix: ${diagnosis.diagnosis.suggestedFix}`,
        `Suspected bug file: ${diagnosis.diagnosis.file}`,
        `Previous rejection: ${previousReason || 'none'}`,
        `Control condition: ${reproduceResult.condition ?? 'normal'}, scope: ${reproduceResult.scope ?? 'file'}, failed ${reproduceResult.failures ?? flake.failed} of ${reproduceResult.runs ?? flake.total} runs.`,
        reproduceResult.scope === 'run' ? 'The test does not fail when it is run alone, so a passing single run proves nothing.' : '',
        `Failure rates per condition: ${context.ledger.conditionCounts(context.id, flake.name)
          .map((row) => `${row.profile}: failed ${row.failed} of ${row.total}`)
          .join(', ') || 'none'}.`,
        `Previous proof: failed ${failedProof.length} of ${previousProof.length} runs.`,
        `Failure message: ${failedProof[0]?.reason ?? 'none recorded'}`,
        `Previous diff:\n${oldDiff || 'none recorded'}`,
        attempt > 1 ? 'The same fix failed before; try a different cause.' : '',
        'Everything needed is installed. Do not run npm install or any other command that needs the network: it is blocked and ends your session.',
        permissionDeniedCount > 0 ? 'Your last session was ended because it ran a command that is not allowed.' : '',
        'The bug may be in the code under test. Prefer fixing that code. ' +
        'Do not change any assertion. ' +
        'Keep every test. Do not skip tests, add retries, or change other files. Other tests may ' +
        'be flaky; they are not your job. Check only this test with the exact command: ' +
        `\`${command}\`. Do not create or delete files, use git, or run anything else.`,
      ].filter(Boolean);
      const brief = briefLines.join('\n');
      await writeFile(briefPath, brief);

      if (workerModels.length === 0 || availableModels.length > 0) {
        const modelsToTry = workerModels.length === 0 ? [''] : availableModels;
        for (const model of modelsToTry) {
          resetWorktree(tree);
          let providerProfile: string | undefined;
          let baseModel: string | undefined;
          if (model) {
            const slash = model.indexOf('/');
            providerProfile = model.slice(0, slash);
            baseModel = model.slice(slash + 1);
          }
          let delayIndex = 0;
          let rateLimitCount = 0;
          let modelResult: FixResult;
          while (true) {
            modelResult = await fixer({
              worktree: tree.path, briefPath, testName: flake.name, attempt,
              providerProfile, baseModel,
            });
            if (modelResult.status === 'connection_lost') {
              if (delayIndex >= delays.length) {
                phase.state = 'interrupted';
                phase.verdict = 'connection lost; run can be resumed';
                await save(context, phase, started);
                throw new Error(`Worker connection lost; run ${context.id} can be resumed`);
              }
              const delay = delays[delayIndex++];
              await (context.connectionDelay ?? ((milliseconds) =>
                new Promise((done) => setTimeout(done, milliseconds))))(delay);
              continue;
            }
            if (modelResult.status === 'rate_limited') {
              if (rateLimitCount >= 5) {
                break;
              }
              rateLimitCount++;
              await (context.connectionDelay ?? ((milliseconds) =>
                new Promise((done) => setTimeout(done, milliseconds))))(70_000);
              continue;
            }
            break;
          }
          if (modelResult.status === 'usage_limit') {
            if (model) {
              await log(context.id, `worker model ${model} exhausted quota`);
              context.ledger.addExhaustedModel(context.id, model);
            }
            continue;
          }
          if (modelResult.status === 'rate_limited') {
            continue;
          }
          result = modelResult;
          selectedWorkerModel = model;
          break;
        }
      }

      if (result?.status === 'permission_denied') {
        permissionDeniedCount++;
        if (permissionDeniedCount < 3) {
          continue;
        }
      }
      break;
    }

    if (result?.status === 'permission_denied') {
      phase.state = 'failed';
      phase.verdict = 'permission_denied';
      await save(context, phase, started);
      return;
    }

    if (!result) {
      phase.state = 'interrupted';
      phase.verdict = 'usage_limit';
      await save(context, phase, started);
      throw new Error(`Usage limit reached; run ${context.id} can be resumed`);
    }

    phase.state = result.changed && ['finished', 'failed'].includes(result.status)
      ? 'completed' : 'failed';
    if (result.output.includes('worker stopped early')) phase.flags = ['worker stopped early'];
    phase.finalText = result.finalText;
    phase.tokenUsage = result.tokenUsage;
    phase.modelRequests = result.modelRequests;
    phase.workerModel = selectedWorkerModel;
    phase.verdict = result.status === 'finished' ? 'finished' :
      result.status === 'failed' && result.changed
        ? 'finished early, continuing to inspection' : result.status;
    await save(context, phase, started);
  } catch (error) {
    if (phase.state === 'running') {
      phase.verdict = error instanceof Error ? error.message : String(error);
      await save(context, phase, started);
    }
    throw error;
  }
}

