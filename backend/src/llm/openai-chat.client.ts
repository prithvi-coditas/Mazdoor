import { AppConfig } from '../config/config';

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string };
export interface ChatTool { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }
export interface ChatResult { content: string; toolCalls: Array<{ id: string; name: string; arguments: string }>; usage: { inputTokens: number; outputTokens: number }; finishReason?: string }

export class ChatHttpError extends Error { constructor(public status: number, message: string) { super(message); } }

/**
 * Minimal client for any server that speaks the OpenAI chat-completions protocol (vLLM, Ollama, OpenRouter, LM Studio, hosted open-weight
 * models…). Used by BOTH the plain LLM provider and the tool-loop coding runner, so there is exactly one place that knows the wire format.
 */
export class OpenAiChatClient {
  constructor(private cfg: Pick<AppConfig, 'LLM_BASE_URL' | 'LLM_API_KEY' | 'LLM_MODEL' | 'LLM_TEMPERATURE' | 'LLM_JSON_MODE'>) {
    if (!cfg.LLM_BASE_URL) throw new Error('LLM_BASE_URL is required when LLM_PROVIDER=openai-compatible');
    if (!cfg.LLM_MODEL) throw new Error('LLM_MODEL is required when LLM_PROVIDER=openai-compatible');
  }

  async chat(i: { messages: ChatMessage[]; tools?: ChatTool[]; maxTokens?: number; timeoutMs?: number; signal?: AbortSignal; json?: boolean }): Promise<ChatResult> {
    const body: any = { model: this.cfg.LLM_MODEL, messages: i.messages, max_tokens: i.maxTokens ?? 4096, stream: false };
    if (this.cfg.LLM_TEMPERATURE !== undefined) body.temperature = this.cfg.LLM_TEMPERATURE;
    if (i.tools?.length) { body.tools = i.tools; body.tool_choice = 'auto'; }
    if (i.json && this.cfg.LLM_JSON_MODE) body.response_format = { type: 'json_object' };
    const url = `${this.cfg.LLM_BASE_URL.replace(/\/+$/, '')}/chat/completions`;
    let last: Error = new Error('no attempt made');
    for (let attempt = 0; attempt < 3; attempt++) {
      if (i.signal?.aborted) throw new Error('Cancelled');
      const ctl = new AbortController(); const onAbort = () => ctl.abort(); i.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => ctl.abort(), i.timeoutMs ?? 300_000);
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(this.cfg.LLM_API_KEY ? { authorization: `Bearer ${this.cfg.LLM_API_KEY}` } : {}) }, body: JSON.stringify(body), signal: ctl.signal });
        const text = await res.text();
        if (!res.ok) {
          const err = new ChatHttpError(res.status, `LLM endpoint returned HTTP ${res.status}: ${text.slice(0, 300)}`);
          if (res.status === 429 || res.status >= 500) { last = err; await new Promise((r) => setTimeout(r, 400 * (attempt + 1) ** 2)); continue; }
          throw err;
        }
        let d: any; try { d = JSON.parse(text); } catch { throw new Error(`LLM endpoint returned a non-JSON body: ${text.slice(0, 200)}`); }
        const m = d.choices?.[0]?.message; if (!m) throw new Error(`LLM endpoint returned no message: ${text.slice(0, 200)}`);
        return {
          content: typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p: any) => p?.text ?? '').join('') : '',
          toolCalls: (m.tool_calls ?? []).map((c: any, n: number) => ({ id: String(c.id ?? `call_${n}`), name: String(c.function?.name ?? ''), arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}) })),
          usage: { inputTokens: d.usage?.prompt_tokens ?? 0, outputTokens: d.usage?.completion_tokens ?? 0 }, finishReason: d.choices?.[0]?.finish_reason,
        };
      } catch (e: any) {
        if (i.signal?.aborted) throw new Error('Cancelled');
        if (e instanceof ChatHttpError) throw e;
        last = ctl.signal.aborted ? new Error(`LLM endpoint timed out after ${Math.round((i.timeoutMs ?? 300_000) / 1000)}s`) : e;
        if (attempt === 2) break;
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1) ** 2));
      } finally { clearTimeout(timer); i.signal?.removeEventListener('abort', onAbort); }
    }
    throw last;
  }
}
