import { config } from '../../../config';
import { anthropicClient } from './anthropic';
import { openAiClient } from './openai';
import type { LLMClient } from './types';

/** Returns null when no provider is configured => deterministic fallback is used. */
export function getLLM(): LLMClient | null {
  const { provider, apiKey, model, baseUrl } = config.ai;
  const key = apiKey?.trim();
  if (provider === 'none' || !key) return null;
  if (provider === 'openai') return openAiClient({ apiKey: key, model: model?.trim() || 'gpt-4o-mini', baseUrl });
  return anthropicClient({ apiKey: key, model: model?.trim() || 'claude-3-5-haiku-latest', baseUrl });
}
