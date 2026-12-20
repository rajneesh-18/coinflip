import { agent, chatCompletionsModel, runAgent } from '@future-agi/omega-core';

export type ModelSkip = (model: string, reason: string) => Promise<void> | void;

const timedOutModels = new Map<string, number>();

export async function callModelsInOrder<T>(options: {
  prompt: string;
  key: string;
  agentName: string;
  instructions: string;
  validate: (value: unknown) => T;
  call?: typeof callModel;
  models?: string[];
  timeoutMs?: number;
  wait?: (milliseconds: number) => Promise<void>;
  onSkip?: ModelSkip;
}): Promise<{ value: T; model: string }> {
  const call = options.call ?? callModel;
  const models = options.models ?? MODEL_ORDER;
  const timeoutMs = options.timeoutMs ?? MODEL_TIMEOUT_MS;
  const wait = options.wait ?? ((milliseconds) =>
    new Promise((done) => setTimeout(done, milliseconds)));
  for (const model of models) {
    const until = timedOutModels.get(model) ?? 0;
    if (until > Date.now()) {
      await options.onSkip?.(model, 'temporarily skipped after timeout');
      continue;
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      try {
        const response = await Promise.race([
          call(model, options.agentName, options.instructions, options.prompt,
            options.key, controller.signal),
          new Promise<never>((_resolve, reject) => controller.signal.addEventListener(
            'abort', () => reject(new Error('model call timed out')), { once: true })),
        ]);
        return { value: options.validate(parseModelJson(response)), model };
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const reason = redactKey(raw, options.key);
        if (timedOut || /timed out/i.test(reason)) {
          timedOutModels.set(model, Date.now() + MODEL_TIMEOUT_COOLDOWN_MS);
          await options.onSkip?.(model, reason);
          break;
        }
        const invalid = /invalid/i.test(reason) || error instanceof SyntaxError;
        const retryable = MODEL_RETRYABLE.test(reason);
        if (attempt === 0 && (invalid || retryable)) {
          const retryReason = invalid ? 'invalid JSON' : 'retryable response';
          await options.onSkip?.(model, `${retryReason}; retrying`);
          if (retryable) await wait(MODEL_RETRY_DELAY_MS);
          continue;
        }
        await options.onSkip?.(model, reason);
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  throw new Error('model unavailable');
}

export function resetModelTimeouts(): void {
  timedOutModels.clear();
}

export const MODEL_TIMEOUT_COOLDOWN_MS = 30 * 60 * 1000;

export const MODEL_ORDER = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const API_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';

export async function callModel(
  model: string,
  agentName: string,
  instructions: string,
  prompt: string,
  key: string,
  signal?: AbortSignal,
): Promise<string> {
  const provider = chatCompletionsModel({
    id: model, model, baseUrl: API_URL, apiKey: key, retry: false,
  });
  const result = await runAgent(agent({ name: agentName, model, instructions }), prompt, {
    providers: [provider], run: { signal },
  });
  return typeof result.content === 'string'
    ? result.content : result.content.map((part) => 'text' in part ? part.text : '').join('');
}

export function parseModelJson(text: string): unknown {
  const opening = text.indexOf('```');
  if (opening < 0) return JSON.parse(text.trim());
  const afterFence = text.slice(opening + 3);
  const closing = afterFence.indexOf('```');
  if (closing < 0) return JSON.parse(text.trim());
  let body = afterFence.slice(0, closing);
  if (body.startsWith('json')) body = body.slice(4);
  return JSON.parse(body.trim());
}

export function redactKey(value: string, key: string): string {
  return key ? value.replaceAll(key, '[REDACTED]') : value;
}

export const MODEL_TIMEOUT_MS = 45_000;
export const MODEL_RETRYABLE = /(?:\b429\b|\b503\b)/;
export const MODEL_RETRY_DELAY_MS = 1_000;
