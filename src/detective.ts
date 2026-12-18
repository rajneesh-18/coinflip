import {
  callModel, MODEL_ORDER, MODEL_RETRYABLE, MODEL_RETRY_DELAY_MS, MODEL_TIMEOUT_MS,
  parseModelJson, redactKey,
} from './model-client.js';

export interface DiagnosisInput {
  testIdentity: string;
  failureCount: number;
  totalRuns: number;
  failureMessages: string[];
  testSource: string;
}

export interface Diagnosis {
  cause: string;
  evidence: string[];
  suggestedFix: string;
  category: string;
}

export interface DiagnosisResult {
  diagnosis: Diagnosis;
  model: string;
  modelUsed: boolean;
}

export type DiagnoseCall = (
  model: string, prompt: string, key: string, signal?: AbortSignal,
) => Promise<string>;
const MODELS = MODEL_ORDER;

function validate(value: unknown): Diagnosis {
  if (!value || typeof value !== 'object') throw new Error('invalid diagnosis object');
  const item = value as Record<string, unknown>;
  if (typeof item.cause !== 'string' || !Array.isArray(item.evidence) ||
    !item.evidence.every((entry) => typeof entry === 'string') ||
    typeof item.suggestedFix !== 'string' || typeof item.category !== 'string') {
    throw new Error('invalid diagnosis fields');
  }
  return {
    cause: item.cause, evidence: item.evidence as string[],
    suggestedFix: item.suggestedFix, category: item.category,
  };
}

function promptFor(input: DiagnosisInput): string {
  return `Return only JSON with cause, evidence (string array), suggestedFix, category.\n` +
    `${JSON.stringify(input)}`;
}

export async function callOmegaModel(
  modelName: string, prompt: string, key: string, signal?: AbortSignal,
): Promise<string> {
  return callModel(
    modelName, 'Coinflip Detective',
    'Diagnose flaky tests. Output a single JSON object only.', prompt, key, signal,
  );
}

function sanitized(error: unknown, key: string): Error {
  const value = error instanceof Error ? error.message : String(error);
  return new Error(redactKey(value, key));
}

function fallback(input: DiagnosisInput): Diagnosis {
  return {
    cause: 'No diagnosis model was available; investigate the recorded failures.',
    evidence: input.failureMessages.slice(0, 10),
    suggestedFix: 'Make the test deterministic and preserve its assertions.',
    category: 'unknown',
  };
}

export async function diagnose(
  input: DiagnosisInput,
  call: DiagnoseCall = callOmegaModel,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
  timeoutMs = MODEL_TIMEOUT_MS,
): Promise<DiagnosisResult> {
  const key = process.env.GEMINI_API_KEY ?? '';
  if (!key) return { diagnosis: fallback(input), model: 'none', modelUsed: false };
  const prompt = promptFor(input);
  for (const modelName of MODELS) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await Promise.race([
          call(modelName, prompt, key, controller.signal),
          new Promise<never>((_, reject) => controller.signal.addEventListener(
            'abort', () => reject(new Error('model call timed out')), { once: true })),
        ]);
        try {
          return { diagnosis: validate(parseModelJson(response)), model: modelName, modelUsed: true };
        } catch {
          if (attempt === 0) continue;
          break;
        }
      } catch (error) {
        const message = sanitized(error, key).message;
        const retryable = MODEL_RETRYABLE.test(message);
        if (retryable && attempt === 0) {
          await wait(MODEL_RETRY_DELAY_MS);
          continue;
        }
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return { diagnosis: fallback(input), model: 'none', modelUsed: false };
}

export const detectiveModels = MODELS;
