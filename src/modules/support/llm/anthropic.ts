import type { LLMClient, Msg } from './types';

/** Anthropic Messages API with tool use. */
export function anthropicClient(opts: { apiKey: string; model: string; baseUrl?: string }): LLMClient {
  const base = (opts.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
  return {
    async chat(system, messages, tools, signal) {
      const wire: { role: 'user' | 'assistant'; content: unknown }[] = [];
      for (const m of messages as Msg[]) {
        if (m.role === 'user') wire.push({ role: 'user', content: m.text });
        else if (m.role === 'assistant') {
          const blocks: unknown[] = [];
          if (m.text) blocks.push({ type: 'text', text: m.text });
          for (const t of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: t.id, name: t.name, input: t.args });
          wire.push({ role: 'assistant', content: blocks });
        } else {
          const block = { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content };
          const last = wire[wire.length - 1];
          // consecutive tool results must share ONE user message
          if (last && last.role === 'user' && Array.isArray(last.content)) (last.content as unknown[]).push(block);
          else wire.push({ role: 'user', content: [block] });
        }
      }
      const res = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': opts.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: opts.model,
          max_tokens: 600,
          temperature: 0,
          system,
          messages: wire,
          tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
        }),
        signal,
      });
      if (!res.ok) throw new Error(`anthropic provider returned HTTP ${res.status}`);
      const json = (await res.json()) as { content?: { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }[] };
      const blocks = json.content ?? [];
      return {
        text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim() || undefined,
        toolCalls: blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id!, name: b.name!, args: b.input ?? {} })),
      };
    },
  };
}
