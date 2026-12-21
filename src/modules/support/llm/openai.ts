import type { LLMClient, Msg } from './types';

/** OpenAI-compatible Chat Completions (OpenAI, Azure-compatible gateways, Groq, OpenRouter, Gemini's OpenAI endpoint, ...). */
export function openAiClient(opts: { apiKey: string; model: string; baseUrl?: string }): LLMClient {
  const base = (opts.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
  return {
    async chat(system, messages, tools, signal) {
      const wire: unknown[] = [{ role: 'system', content: system }];
      for (const m of messages as Msg[]) {
        if (m.role === 'user') wire.push({ role: 'user', content: m.text });
        else if (m.role === 'assistant')
          wire.push({
            role: 'assistant',
            content: m.text ?? null,
            ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })) } : {}),
          });
        else wire.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
      }
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify({
          model: opts.model,
          temperature: 0,
          messages: wire,
          tools: tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
          tool_choice: 'auto',
        }),
        signal,
      });
      if (!res.ok) throw new Error(`openai-compatible provider returned HTTP ${res.status}`);
      const json = (await res.json()) as { choices?: { message?: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[] };
      const msg = json.choices?.[0]?.message;
      if (!msg) throw new Error('provider returned no message');
      return {
        text: msg.content ?? undefined,
        toolCalls: (msg.tool_calls ?? []).map((t) => ({ id: t.id, name: t.function.name, args: safeJson(t.function.arguments) })),
      };
    },
  };
}

function safeJson(s: string): Record<string, unknown> {
  try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}
