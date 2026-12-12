import { makeApp, makeOrchRepo } from './support/orch';
import { ScriptedStep } from './support/scripted-agent';

process.env.AGENT_MODE = 'agent'; process.env.PUBLISH_MODE = 'branch'; process.env.INSTALL_DEPS = 'false'; process.env.REQUIRE_TESTS = 'false'; process.env.READINESS_ENABLED = 'false';
process.env.AGENT_RUN_TIMEOUT_MS = '1000';       // the coder stage budget is 1.25 × this + INSTALL_TIMEOUT_MS
process.env.INSTALL_TIMEOUT_MS = '1000';
jest.setTimeout(120_000);

describe('Stage budgets', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  const cleanups: Array<() => void> = [];
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t.close(); cleanups.forEach((c) => c()); });
  beforeEach(() => { t.llm.reset(); t.agent.reset(); });
  const fixture = async (name: string) => { const r = makeOrchRepo(name, { remote: true }); cleanups.push(r.cleanup); return { ...r, repo: await t.register(r.dir, `${name}-${Date.now()}`) }; };

  it('an expired budget STOPS the underlying work and is reported as a timeout, not as a user cancellation', async () => {
    const f = await fixture('to1');
    let aborted = false;
    t.agent.handler = (i): ScriptedStep => { i.signal?.addEventListener('abort', () => { aborted = true; }); return { text: 'never ends', hold: true }; };
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const done = await t.waitFor(task.id, t.terminal, 30_000);
    expect(done.status).toBe('FAILED'); expect(done.error).toMatch(/Stage coder timed out after \d+s of active work; the running processes were stopped/);
    expect(aborted).toBe(true);                                                  // the work was killed, not abandoned
    await t.lockFree();
  });

  it('time spent waiting for a human never counts against the stage budget', async () => {
    const f = await fixture('to2');
    t.agent.handler = (i, n): ScriptedStep => n === 1 ? { text: 'NEEDS_INPUT: Which value?\nOPTIONS: ok | no' } : { files: { 'src/flag.ts': "export const FLAG = 'ok';\n" }, text: 'Done.\nCOMMIT: feat: flag' };
    const task = await t.runner.submit(f.repo.id, 'Set the flag to ok');
    const a = await t.pendingApproval(task.id);
    await new Promise((r) => setTimeout(r, 4000));                               // far longer than the whole 2.25s stage budget
    expect((await t.prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe('AWAITING_INTERVENTION');
    await t.approvals.decide(a.id, 'APPROVED', 'ok');
    expect((await t.waitFor(task.id, t.terminal)).status).toBe('COMPLETED');
  });
});
