import { AppConfig } from '../config/config';
import { OpenAiChatClient } from './openai-chat.client';
import { LlmProvider, LlmRequest, LlmResponse } from './llm.types';

/** Any OpenAI-protocol endpoint (open-weight models served by vLLM/Ollama/OpenRouter/…). Selected with LLM_PROVIDER=openai-compatible. */
export class OpenAiCompatibleProvider extends LlmProvider {
  readonly name = 'openai-compatible';
  private client: OpenAiChatClient;
  constructor(cfg: AppConfig) { super(); this.client = new OpenAiChatClient(cfg); }
  async complete(req: LlmRequest): Promise<LlmResponse> {
    const r = await this.client.chat({ messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.prompt }], maxTokens: req.maxTokens, timeoutMs: req.timeoutMs, json: /json/i.test(req.prompt.slice(-400)) });
    if (!r.content.trim()) throw new Error('The model returned an empty answer');
    return { text: r.content, usage: r.usage };
  }
}
