import { loadConfig } from '../src/config/config';
import { OpenAiCompatibleProvider } from '../src/llm/openai-compatible.provider';
import { LlmService, createProvider } from '../src/llm/llm.service';
import { z } from 'zod';
import { startFakeOpenAi } from './support/fake-openai';

const cfgFor = (url: string, extra: Record<string, string> = {}) => loadConfig({ ...process.env, LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: url, LLM_MODEL: 'open-model-7b', LLM_API_KEY: 'sk-test', ...extra } as any);

describe('OpenAI-compatible provider', () => {
  it('is selected by LLM_PROVIDER, sends model, key and both messages, and maps the reply and usage', async () => {
    const s = await startFakeOpenAi(() => ({ content: 'hello', usage: { prompt_tokens: 11, completion_tokens: 3 } }));
    const p = createProvider(cfgFor(s.url)); expect(p).toBeInstanceOf(OpenAiCompatibleProvider); expect(p.name).toBe('openai-compatible');
    const r = await p.complete({ system: 'be brief', prompt: 'say hi', purpose: 't', maxTokens: 50 });
    expect(r).toEqual({ text: 'hello', usage: { inputTokens: 11, outputTokens: 3 } });
    expect(s.requests[0]).toMatchObject({ model: 'open-model-7b', max_tokens: 50, messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'say hi' }] });
    expect(s.headers[0].authorization).toBe('Bearer sk-test'); await s.close();
  });
  it('works with no key (local servers) and sends no Authorization header', async () => {
    const s = await startFakeOpenAi(() => ({ content: 'x' }));
    await createProvider(cfgFor(s.url, { LLM_API_KEY: '' })).complete({ system: 's', prompt: 'p', purpose: 't' });
    expect(s.headers[0].authorization).toBeUndefined(); await s.close();
  });
  it('retries a server error and then succeeds; does NOT retry a client error', async () => {
    const s = await startFakeOpenAi((_b, n) => (n === 1 ? { status: 503, error: 'busy' } : { content: 'ok' }));
    expect((await createProvider(cfgFor(s.url)).complete({ system: 's', prompt: 'p', purpose: 't' })).text).toBe('ok'); expect(s.requests.length).toBe(2); await s.close();
    const bad = await startFakeOpenAi(() => ({ status: 401, error: 'bad key' }));
    await expect(createProvider(cfgFor(bad.url)).complete({ system: 's', prompt: 'p', purpose: 't' })).rejects.toThrow(/HTTP 401.*bad key/); expect(bad.requests.length).toBe(1); await bad.close();
  });
  it('an empty answer is an error, not silently accepted', async () => {
    const s = await startFakeOpenAi(() => ({ content: '   ' }));
    await expect(createProvider(cfgFor(s.url)).complete({ system: 's', prompt: 'p', purpose: 't' })).rejects.toThrow(/empty/); await s.close();
  });
  it('LlmService.json validates a fenced JSON answer and repairs once when the first one is invalid', async () => {
    const s = await startFakeOpenAi((_b, n) => ({ content: n === 1 ? 'Sure! not json' : 'Here:\n```json\n{"a": 5}\n```' }));
    const svc = new LlmService(createProvider(cfgFor(s.url)), cfgFor(s.url));
    expect(await svc.json(z.object({ a: z.number() }), { system: 's', prompt: 'p', purpose: 't' })).toEqual({ a: 5 }); expect(s.requests.length).toBe(2); await s.close();
  });
  it('response_format is only sent when LLM_JSON_MODE=true', async () => {
    const s = await startFakeOpenAi(() => ({ content: '{}' }));
    await createProvider(cfgFor(s.url)).complete({ system: 's', prompt: 'return JSON', purpose: 't' });
    await createProvider(cfgFor(s.url, { LLM_JSON_MODE: 'true' })).complete({ system: 's', prompt: 'return JSON', purpose: 't' });
    expect(s.requests[0].response_format).toBeUndefined(); expect(s.requests[1].response_format).toEqual({ type: 'json_object' }); await s.close();
  });
  it('a missing base URL or model is reported clearly', () => {
    expect(() => createProvider(loadConfig({ ...process.env, LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: '', LLM_MODEL: 'm' } as any))).toThrow(/LLM_BASE_URL/);
    expect(() => createProvider(loadConfig({ ...process.env, LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: 'http://x', LLM_MODEL: '' } as any))).toThrow(/LLM_MODEL/);
  });
});

describe('structured calls can switch a reasoning model\'s thinking off (without touching the agent loop)', () => {
  it('LLM_STRUCTURED_EXTRA_BODY is sent with complete() but not with agent chat requests', async () => {
    const { OpenAiCompatibleProvider } = require('../src/llm/openai-compatible.provider'); const { OpenAiChatClient } = require('../src/llm/openai-chat.client');
    const { startFakeOpenAi } = require('./support/fake-openai'); const { loadConfig } = require('../src/config/config');
    const srv = await startFakeOpenAi(() => ({ content: '{"ok":true}' }));
    try {
      const cfg = loadConfig({ ...process.env, LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: srv.url, LLM_MODEL: 'm', LLM_STRUCTURED_EXTRA_BODY: '{"reasoning":{"enabled":false}}' } as any);
      await new OpenAiCompatibleProvider(cfg).complete({ system: 's', prompt: 'Return JSON {"ok":true}', purpose: 'reviewer', maxTokens: 100 } as any);
      expect(srv.requests[0].reasoning).toEqual({ enabled: false });
      await new OpenAiChatClient(cfg).chat({ messages: [{ role: 'user', content: 'hi' }] });
      expect(srv.requests[1].reasoning).toBeUndefined();                                   // the coding agent keeps its thinking
    } finally { await srv.close(); }
  });
});
