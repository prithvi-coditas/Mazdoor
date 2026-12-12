import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { CODE_AGENT_RUNNER, ClaudeCodeRunner } from '../src/agents/code-agent.runner';
import { LlmToolAgentRunner } from '../src/agents/llm-agent.runner';
import { LlmService } from '../src/llm/llm.service';

jest.setTimeout(60_000);
const boot = async (env: Record<string, string>) => {
  const saved: Record<string, string | undefined> = {}; for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === '__unset__') delete process.env[k]; else process.env[k] = v; }
  try { const m = await Test.createTestingModule({ imports: [AppModule] }).compile(); const runner = m.get(CODE_AGENT_RUNNER, { strict: false }); const provider = m.get(LlmService, { strict: false }).providerName; await m.close(); return { runner, provider }; }
  finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

describe('the real module graph picks the right pieces from env alone', () => {
  it('default setup (no LLM_* settings): Claude CLI provider and Claude CLI runner, app boots fine', async () => {
    const r = await boot({ LLM_PROVIDER: '__unset__', LLM_BASE_URL: '__unset__', LLM_MODEL: '__unset__', AGENT_RUNNER: '__unset__' });
    expect(r.provider).toBe('claude-cli'); expect(r.runner).toBeInstanceOf(ClaudeCodeRunner);
  });
  it('LLM_PROVIDER=openai-compatible switches BOTH the model calls and the coding step; AGENT_RUNNER can pin the CLI', async () => {
    const e = { LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: 'http://127.0.0.1:1/v1', LLM_MODEL: 'm' };
    const a = await boot({ ...e, AGENT_RUNNER: '__unset__' }); expect(a.provider).toBe('openai-compatible'); expect(a.runner).toBeInstanceOf(LlmToolAgentRunner);
    const b = await boot({ ...e, AGENT_RUNNER: 'claude-cli' }); expect(b.runner).toBeInstanceOf(ClaudeCodeRunner);
  });
});
