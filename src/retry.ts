export type Delay = (milliseconds: number) => Promise<void>;

export const MAX_BATCH_ATTEMPTS = 5;
export const INITIAL_RETRY_DELAY_MS = 1_000;

export async function retryBatch<T>(options: {
  attempts?: number;
  delay: Delay;
  onRetry: (attempt: number) => Promise<void>;
  execute: () => Promise<T>;
  allInfrastructure: (value: T) => boolean;
}): Promise<T> {
  const attempts = options.attempts ?? MAX_BATCH_ATTEMPTS;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = await options.execute();
    if (!options.allInfrastructure(result)) return result;
    if (attempt === attempts) throw new Error('Infrastructure failed; run can be resumed');
    await options.onRetry(attempt);
    await options.delay(INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1));
  }
  throw new Error('Infrastructure retry exhausted');
}
