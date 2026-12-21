import type { ToolDef } from '../tools';

export interface ToolCall { id: string; name: string; args: Record<string, unknown> }
export type Msg =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text?: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface LLMResult { text?: string; toolCalls: ToolCall[] }
export interface LLMClient {
  chat(system: string, messages: Msg[], tools: ToolDef[], signal: AbortSignal): Promise<LLMResult>;
}
