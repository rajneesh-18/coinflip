import {
  callModel, callModelsInOrder, MODEL_ORDER, redactKey,
} from './model-client.js';
import type { ModelSkip } from './model-client.js';

export interface DiagnosisInput {
  testIdentity: string;
  failureCount: number;
  totalRuns: number;
  conditionRates?: Array<{ condition: string; failed: number; total: number }>;
  failureMessages: string[];
  testSource: string;
  modules: Array<{ path: string; source: string }>;
}

export interface Diagnosis {
  cause: string;
  evidence: string[];
  suggestedFix: string;
  category: string;
  file: string;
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
    typeof item.suggestedFix !== 'string' || typeof item.category !== 'string' ||
    typeof item.file !== 'string') {
    throw new Error('invalid diagnosis fields');
  }
  return {
    cause: item.cause, evidence: item.evidence as string[],
    suggestedFix: item.suggestedFix, category: item.category, file: item.file,
  };
}

function promptFor(input: DiagnosisInput): string {
  return `Return only JSON with cause, evidence (string array), suggestedFix, category, file.\n` +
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
    category: 'unknown', file: input.testIdentity.split(' :: ')[0] ?? input.testIdentity,
  };
}

export async function diagnose(
  input: DiagnosisInput,
  call: DiagnoseCall = callOmegaModel,
  wait?: (ms: number) => Promise<void>,
  timeoutMs?: number,
  onSkip?: ModelSkip,
): Promise<DiagnosisResult> {
  const key = process.env.GEMINI_API_KEY ?? '';
  if (!key) {
    for (const model of MODELS) await onSkip?.(model, 'GEMINI_API_KEY is unavailable');
    return { diagnosis: fallback(input), model: 'none', modelUsed: false };
  }
  try {
    const response = await callModelsInOrder({
      prompt: promptFor(input), key, agentName: 'Coinflip Detective',
      instructions: 'Diagnose flaky tests. Output a single JSON object only.',
      validate, call: async (model, _agent, _instructions, promptText, apiKey, signal) =>
        call(model, promptText, apiKey, signal),
      models: MODELS, wait, timeoutMs, onSkip,
    });
    return { diagnosis: response.value, model: response.model, modelUsed: true };
  } catch (error) {
    sanitized(error, key);
    return { diagnosis: fallback(input), model: 'none', modelUsed: false };
  }
}

export const detectiveModels = MODELS;
