import Anthropic from '@anthropic-ai/sdk';
import { LlmProvider, LlmRequest, LlmResponse } from './llm.types';

export class AnthropicApiProvider extends LlmProvider {
  readonly name = 'anthropic';
  private client: Anthropic;
  constructor(apiKey: string, private model: string) {
    super();
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is required when LLM_PROVIDER=anthropic');
    this.client = new Anthropic({ apiKey });
  }
  async complete(req: LlmRequest): Promise<LlmResponse> {
    const res = await this.client.messages.create(
      { model: this.model, max_tokens: req.maxTokens ?? 8000, system: req.system, messages: [{ role: 'user', content: req.prompt }] },
      { timeout: req.timeoutMs ?? 300_000 },
    );
    const text = res.content.map((b: any) => (b.type === 'text' ? b.text : '')).join('');
    return { text, usage: { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens } };
  }
}
