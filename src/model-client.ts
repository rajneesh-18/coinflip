import { agent, chatCompletionsModel, runAgent } from '@future-agi/omega-core';

export const MODEL_ORDER = ['gemini-3.6-flash', 'gemini-3.5-flash-lite'];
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
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return JSON.parse((fenced?.[1] ?? text).trim());
}

export function redactKey(value: string, key: string): string {
  return key ? value.replaceAll(key, '[REDACTED]') : value;
}

export const MODEL_TIMEOUT_MS = 45_000;
export const MODEL_RETRYABLE = /(?:\b429\b|\b503\b)/;
export const MODEL_RETRY_DELAY_MS = 1_000;
