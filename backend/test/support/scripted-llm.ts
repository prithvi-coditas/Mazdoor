import { LlmProvider, LlmRequest, LlmResponse } from '../../src/llm/llm.types';

/** TEST DOUBLE ONLY. Deterministic stand-in for a real model so engine behaviour (reuse, invalidation, call counts) can be asserted. */
export class ScriptedLlm extends LlmProvider {
  readonly name = 'scripted-test-double';
  calls: Array<{ purpose: string; path?: string }> = [];
  failFor = new Set<string>();           // paths whose index.file call should throw
  handlers: Record<string, (req: LlmRequest) => unknown> = {};

  async complete(req: LlmRequest): Promise<LlmResponse> {
    const path = req.prompt.match(/<untrusted_repository_content path="([^"]+)"/)?.[1];
    this.calls.push({ purpose: req.purpose, path });
    let body: unknown;
    const hk = Object.keys(this.handlers).find((k) => k === req.purpose || (k.endsWith('.*') && req.purpose.startsWith(k.slice(0, -1))));
    if (hk) body = this.handlers[hk](req);
    else if (req.purpose === 'index.file') {
      if (path && this.failFor.has(path)) throw new Error(`simulated LLM outage for ${path}`);
      const names: string[] = JSON.parse(req.prompt.match(/Describe exactly these symbols \(.*?\): (\[.*\])\./)?.[1] ?? '[]');
      const ver = require('crypto').createHash('sha256').update(req.prompt.split('<untrusted_repository_content')[1] ?? '').digest('hex').slice(0, 6);   // description depends on the source it saw, like a real model's would
      body = { purpose: `Purpose of ${path} @${ver}`, responsibilities: [`handles ${path}`], businessLogic: '', externalInteractions: [], databaseInteractions: [], apiInteractions: [], symbols: names.map((q) => ({ qualifiedName: q, responsibilities: `does ${q} @${ver}`, businessLogic: '', sideEffects: [], validationRules: [], relatedSymbols: [] })), relationships: [] };
    } else if (req.purpose === 'index.architecture') body = { summary: 'Test architecture', modules: [], conventions: ['ts'] };
    else if (req.purpose === 'researcher.select') {
      const terms = (req.prompt.match(/<requirement>([\s\S]*?)<\/requirement>/)?.[1] ?? '').toLowerCase().split(/\W+/);
      const lines = (req.prompt.split('Catalog (path | purpose | symbols):\n')[1] ?? '').split('\n').map((l) => l.split(' | ')[0]).filter(Boolean);
      body = { files: lines.filter((p) => terms.some((t) => t.length > 3 && p.toLowerCase().includes(t))).slice(0, 3).map((p) => ({ path: p, reason: 'name match' })) };
    } else throw new Error(`ScriptedLlm: no handler for ${req.purpose}`);
    return { text: JSON.stringify(body), usage: { inputTokens: 100, outputTokens: 50 } };
  }
  count(purpose: string) { return this.calls.filter((c) => c.purpose === purpose).length; }
  reset() { this.calls = []; }
}
