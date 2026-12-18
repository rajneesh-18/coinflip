import { createHash } from 'node:crypto';

export const CONDITION_PROFILES = [
  'normal', 'low-cpu', 'disk-tmp', 'slow-disk', 'busy', 'order',
] as const;
export type ConditionProfile = typeof CONDITION_PROFILES[number];

export function parseConditions(value: string): ConditionProfile[] {
  const profiles = value.split(',').map((item) => item.trim());
  if (profiles.length === 0 || profiles.some((item) =>
    !CONDITION_PROFILES.includes(item as ConditionProfile))) {
    const names = CONDITION_PROFILES.join(', ');
    throw new Error(`--conditions must be a comma-separated list of ${names}`);
  }
  return [...new Set(profiles as ConditionProfile[])];
}

export function seedFor(runId: string, batch: number): number {
  const hash = createHash('sha256').update(`${runId}:${batch}`).digest();
  return hash.readUInt32BE(0);
}

export function shuffled<T>(items: T[], seed: number): T[] {
  const result = [...items];
  let state = seed >>> 0;
  for (let index = result.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const other = state % (index + 1);
    [result[index], result[other]] = [result[other]!, result[index]!];
  }
  return result;
}

export function profileForBatch(
  profiles: ConditionProfile[], batch: number,
): ConditionProfile {
  return profiles[batch % profiles.length] ?? 'normal';
}

export function proofProfile(failures: { profile: string; failed: number; total: number }[]):
  ConditionProfile {
  const ranked = [...failures].sort((left, right) => {
    const rate = right.failed / right.total - left.failed / left.total;
    return rate || left.profile.localeCompare(right.profile, 'en');
  });
  return (ranked[0]?.profile as ConditionProfile | undefined) ?? 'normal';
}

export function timeoutMultiplier(profile: ConditionProfile): number {
  return ['low-cpu', 'busy', 'slow-disk'].includes(profile) ? 2 : 1;
}
