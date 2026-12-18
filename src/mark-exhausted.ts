import type { HuntFlake, HuntPhaseContext } from './phase-common.js';

export function markExhausted(context: HuntPhaseContext, flake: HuntFlake): void {
  context.ledger.setOutcome(context.id, flake.name, 'needs_you');
  const latest = context.ledger.phase(context.id, flake.name, 'prove', 3) ??
    context.ledger.phase(context.id, flake.name, 'inspect', 3) ??
    context.ledger.phase(context.id, flake.name, 'fix', 3);
  if (latest && latest.state !== 'completed') {
    context.ledger.setPhase(context.id, {
      ...latest, verdict: latest.verdict || 'three attempts exhausted',
    });
  }
}
