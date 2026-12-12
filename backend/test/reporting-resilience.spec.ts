import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { Subject } from 'rxjs';
import { FactoryReporter, repoWebUrl } from '../src/events/factory-reporter.service';

jest.setTimeout(30_000);

describe('repoWebUrl', () => {
  it('turns remotes into browsable branch links and never carries credentials', () => {
    expect(repoWebUrl('git@ssh.bitbucket.org:tgivault/thevault-be.git', 'factory/fix-x-ab12cd')).toBe('https://bitbucket.org/tgivault/thevault-be/branch/factory/fix-x-ab12cd');
    expect(repoWebUrl('git@github.com:acme/app.git', 'factory/a')).toBe('https://github.com/acme/app/tree/factory/a');
    expect(repoWebUrl('https://gitlab.com/acme/app.git', 'b')).toBe('https://gitlab.com/acme/app/-/tree/b');
    const withToken = repoWebUrl('https://oauth2:SECRET123@github.com/acme/app.git', 'x'); expect(withToken).toBe('https://github.com/acme/app/tree/x'); expect(withToken).not.toMatch(/SECRET|oauth2|@/);
    expect(repoWebUrl('ssh://git@git.example.com/team/app.git', 'x')).toBe('https://git.example.com/team/app');          // unknown host: repository root
    expect(repoWebUrl('git@github.com:acme/app.git')).toBe('https://github.com/acme/app');
  });
  it('gives nothing for local paths or garbage', () => { expect(repoWebUrl('/tmp/remote.git', 'x')).toBeNull(); expect(repoWebUrl(null)).toBeNull(); expect(repoWebUrl('not a url')).toBeNull(); });
});

describe('FactoryReporter resilience (mock Factory Floor server)', () => {
  type Msg = { type: string; [k: string]: any };
  let srv: http.Server; let got: Msg[]; let behave: (m: Msg, n: number) => { status: number; body?: string } | 'drop';
  const saved: Record<string, string | undefined> = {};
  const workdirs: string[] = [];
  beforeAll(async () => {
    srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      const m = JSON.parse(b); got.push(m); const r = behave(m, got.length);
      if (r === 'drop') return void req.socket.destroy();
      res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(r.body ?? '{}'); }); });
    await new Promise<void>((r) => srv.listen(0, r));
    for (const k of ['FACTORY_FLOOR_URL', 'FACTORY_FLOOR_TOKEN', 'FACTORY_FLOOR_SINCE']) saved[k] = process.env[k];
  });
  afterAll(async () => { await new Promise<void>((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } workdirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })); });
  beforeEach(() => { got = []; behave = () => ({ status: 202 }); delete process.env.FACTORY_FLOOR_SINCE; });

  const make = (opts: { token?: string; prisma?: any; workdir?: string } = {}) => {
    process.env.FACTORY_FLOOR_URL = `http://127.0.0.1:${(srv.address() as any).port}`; process.env.FACTORY_FLOOR_TOKEN = opts.token ?? 'ft_a';
    const workdir = opts.workdir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ff-')); if (!opts.workdir) workdirs.push(workdir);
    const bus: any = { stream: new Subject<any>() };
    const prisma = opts.prisma ?? { agentRun: { aggregate: async () => ({ _sum: {} }), findFirst: async () => null }, task: { findFirst: async () => null } };
    const r = new FactoryReporter(bus, { workdir, LLM_PROVIDER: 'claude-cli', ANTHROPIC_MODEL: 'm' } as any, prisma); r.retryBaseMs = 10;
    return { r, bus, workdir };
  };
  const until = async (pred: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!pred() && Date.now() < end) await new Promise((x) => setTimeout(x, 20)); return pred(); };

  it('a lost first stages message is retried until the server has it', async () => {
    behave = (m, n) => (n <= 2 ? 'drop' : { status: 202 });
    const { r } = make(); r.onModuleInit();
    expect(await until(() => got.filter((m) => m.type === 'pipeline').length >= 3)).toBe(true); r.onModuleDestroy();
  });

  it('when the server says "send your stages first", the stages are registered again and the heartbeat is repeated', async () => {
    let registered = false;
    behave = (m) => { if (m.type === 'pipeline') { registered = true; return { status: 202 }; } return registered ? { status: 202 } : { status: 400, body: JSON.stringify({ error: 'invalid event', problems: ['send your stages first (type "pipeline", or add "stages" to this event), then report a stage from that list'] }) }; };
    const { r } = make(); (r as any).url = (process.env.FACTORY_FLOOR_URL ?? '') + '/v1/events'; (r as any).token = 'ft_a';   // reporter active without running its boot registration: the server "forgot" us
    await (r as any).heartbeat();
    expect(got.map((m) => m.type)).toEqual(['heartbeat', 'pipeline', 'heartbeat']);
    expect(got[1].stages.length).toBe(10); expect(got[2].stage).toBeTruthy();
  });

  it('the compulsory done event survives server errors and network drops', async () => {
    behave = (m, n) => (m.type !== 'done' ? { status: 202 } : n % 3 === 1 ? { status: 503 } : n % 3 === 2 ? 'drop' : { status: 202 });
    const { r } = make(); (r as any).url = process.env.FACTORY_FLOOR_URL + '/v1/events';
    const ok = await (r as any).send({ type: 'done', message: 'x' });
    expect(ok).toBe(true); expect(got.filter((m) => m.type === 'done').length).toBe(3);
  });

  it('done carries the pushed branch link (no credentials), and later heartbeats keep it', async () => {
    const prisma = { agentRun: { aggregate: async () => ({ _sum: { tokensIn: 10, tokensOut: 5, llmCalls: 2, costUsd: 0 } }), findFirst: async () => null },
      task: { findFirst: async () => ({ workBranch: 'factory/fix-ab12cd', branch: 'factory/fix-ab12cd', repo: { remoteUrl: 'https://user:TOKEN@bitbucket.org/tgivault/thevault-be.git' } }) } };
    const { r } = make({ prisma }); r.onModuleInit(); await until(() => got.some((m) => m.type === 'pipeline'));
    (r as any).onEvent({ type: 'task.status', taskId: 't1', message: 'done', data: { status: 'COMPLETED' } });
    expect(await until(() => got.some((m) => m.type === 'done'))).toBe(true);
    const done = got.find((m) => m.type === 'done')!; expect(done.links).toEqual({ repo: 'https://bitbucket.org/tgivault/thevault-be/branch/factory/fix-ab12cd' });
    expect(done.usage.by_model[0]).not.toHaveProperty('cost_usd');
    await (r as any).heartbeat(); expect(got[got.length - 1].links.repo).toMatch(/bitbucket\.org\/tgivault/); expect(JSON.stringify(got)).not.toMatch(/TOKEN/);
    r.onModuleDestroy();
  });

  describe('usage totals belong to one run', () => {
    const sinceOf = (r: any) => r.since as Date;
    it('same token keeps the start; a new token (a new run) starts the totals again; a pre-existing marker without a token is kept', () => {
      const a = make({ token: 'ft_one' }); const first = (a.r as any).sinceMarker();
      const b = make({ token: 'ft_one', workdir: a.workdir }); expect((b.r as any).sinceMarker().toISOString()).toBe(first.toISOString());
      const c = make({ token: 'ft_two', workdir: a.workdir }); const reset = (c.r as any).sinceMarker(); expect(+reset).toBeGreaterThanOrEqual(+first);
      const f = path.join(a.workdir, 'factory-floor-since'); expect(fs.readFileSync(f, 'utf8').split('\n')[1]).toHaveLength(12);
      fs.writeFileSync(f, '2026-12-12T07:00:00.000Z\n');                                                   // old format: start only
      const d = make({ token: 'ft_two', workdir: a.workdir }); expect((d.r as any).sinceMarker().toISOString()).toBe('2026-12-12T07:00:00.000Z'); expect(fs.readFileSync(f, 'utf8').split('\n')[1]).toHaveLength(12);
      void sinceOf;
    });
    it('FACTORY_FLOOR_SINCE sets the start explicitly', () => {
      process.env.FACTORY_FLOOR_SINCE = '2026-12-12T09:30:00.000Z'; const a = make(); expect((a.r as any).sinceMarker().toISOString()).toBe('2026-12-12T09:30:00.000Z');
    });
  });
});
