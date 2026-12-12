import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { AnthropicApiProvider } from './anthropic.provider';
import { ClaudeCodeCliProvider } from './claude-cli.provider';
import { OpenAiCompatibleProvider } from './openai-compatible.provider';
import { JsonSchema, LlmProvider, LlmRequest, LlmResponse, UNTRUSTED_NOTICE, extractJson, usageStore } from './llm.types';

export const LLM_PROVIDER = 'LLM_PROVIDER_TOKEN';

export function createProvider(cfg: AppConfig): LlmProvider {
  if (cfg.LLM_PROVIDER === 'openai-compatible') return new OpenAiCompatibleProvider(cfg);
  return cfg.LLM_PROVIDER === 'anthropic'
    ? new AnthropicApiProvider(cfg.ANTHROPIC_API_KEY, cfg.ANTHROPIC_MODEL)
    : new ClaudeCodeCliProvider(cfg.CLAUDE_CLI_PATH, cfg.workdir);
}

/** Adds usage accounting, concurrency limiting and validated-JSON completion on top of any provider. */
@Injectable()
export class LlmService {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(@Inject(LLM_PROVIDER) private provider: LlmProvider, @Inject(CONFIG) private cfg: AppConfig) {}

  get providerName() { return this.provider.name; }

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.cfg.LLM_CONCURRENCY) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    try { return await fn(); } finally { this.active--; this.waiters.shift()?.(); }
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const res = await this.slot(() => this.provider.complete({ ...req, system: `${req.system}\n\n${UNTRUSTED_NOTICE}` }));
    const u = usageStore.getStore();
    if (u) { u.calls++; u.costUsd += res.costUsd ?? 0; u.inputTokens += res.usage.inputTokens; u.outputTokens += res.usage.outputTokens; u.byPurpose[req.purpose] = (u.byPurpose[req.purpose] ?? 0) + 1; }
    return res;
  }

  /** Completes and validates against a zod schema; one repair retry that feeds the validation error back. */
  async json<T>(schema: JsonSchema<T>, req: LlmRequest): Promise<T> {
    let prompt = req.prompt + '\n\nRespond with ONLY a single JSON value matching the requested shape. No prose.';
    let lastErr = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.complete({ ...req, prompt });
      try { return schema.parse(extractJson(res.text)); }
      catch (e: any) {
        lastErr = e?.message?.slice(0, 600) ?? String(e);
        prompt = `${req.prompt}\n\nYour previous answer was invalid: ${lastErr}\nRespond again with ONLY valid JSON.`;
      }
    }
    throw new Error(`LLM output failed validation (${req.purpose}): ${lastErr}`);
  }
}
