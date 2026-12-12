import * as http from 'http';
import { makeApp, makeOrchRepo } from './support/orch';

// Reporting contract (Factory Floor guide): POST /v1/events, Bearer token, JSON; pipeline at start, heartbeats, stage changes, done at the end.
process.env.AGENT_MODE = 'agent'; process.env.REQUIRE_TESTS = 'false';
jest.setTimeout(120_000);

describe('Factory Floor reporting (real task, mock server)', () => {
  const received: Array<{ auth?: string; ct?: string; url?: string; body: any }> = [];
  let srv: http.Server;
  beforeAll(async () => {
    srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { received.push({ auth: req.headers.authorization, ct: String(req.headers['content-type']), url: req.url, body: JSON.parse(b) }); res.statusCode = 202; res.end('{}'); }); });
    await new Promise<void>((r) => srv.listen(0, r));
    process.env.FACTORY_FLOOR_URL = `http://127.0.0.1:${(srv.address() as any).port}`;   // the /v1/events path is added when missing
    process.env.FACTORY_FLOOR_TOKEN = 'ft_test_token';
  });
  afterAll(() => new Promise<void>((r) => srv.close(() => r())));

  it('sends pipeline first, stage changes while working, then done with tokens, cost and test counts', async () => {
    const t = await makeApp();
    const r = makeOrchRepo('rep1', { remote: true, files: { 'test/check.js': "const fs=require('fs');const m=/FLAG = '(\\w+)'/.exec(fs.readFileSync(__dirname+'/../src/flag.ts','utf8'));if(!m||m[1]!=='ok'){process.exit(1)}console.log('# tests 1\\n# pass 1\\n# fail 0');\n" } });
    try {
      const repo = await t.register(r.dir, `rep-${Date.now()}`);
      const done = await t.waitFor((await t.runner.submit(repo.id, 'Set the flag to ok')).id, t.terminal);
      expect(done.status).toBe('COMPLETED');
      const end = Date.now() + 10_000; while (!received.some((m) => m.body.type === 'done') && Date.now() < end) await new Promise((x) => setTimeout(x, 100));
      expect(received.length).toBeGreaterThan(3);
      for (const m of received) { expect(m.url).toBe('/v1/events'); expect(m.auth).toBe('Bearer ft_test_token'); expect(m.ct).toBe('application/json'); }
      expect(received[0].body.type).toBe('pipeline');
      expect(received[0].body.stages).toEqual(['repo_sync', 'researcher', 'requirements', 'planner', 'impact', 'coder', 'tester', 'reviewer', 'publisher', 'context_sync']);
      const stages = new Set(received.map((m) => m.body.stage).filter(Boolean));
      for (const s of stages) expect(received[0].body.stages).toContain(s);             // never a stage that is not in the list (the server rejects those)
      expect(received.some((m) => m.body.type === 'stage_change' && m.body.stage === 'coder' && m.body.status === 'working')).toBe(true);
      const last = received[received.length - 1].body;
      expect(last.type).toBe('done'); expect(last.status).toBe('done');
      expect(last.usage.by_model[0].input_tokens).toBeGreaterThan(0); expect(last.usage.by_model[0].output_tokens).toBeGreaterThan(0);
      expect(last.usage.llm_calls).toBeGreaterThan(0);
      expect(last.tests).toEqual({ passed: 1, failed: 0 });
      expect(JSON.stringify(received.map((m) => m.body))).not.toMatch(/ft_test_token/);                      // the token is only ever in the header
    } finally { await t.close(); r.cleanup(); }
  });
});
