import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { makeApp, makeOrchRepo } from './support/orch';
import { BrowserCheckService } from '../src/orchestration/browser-check.service';
import { loadConfig } from '../src/config/config';

process.env.BROWSER_CHECK = 'auto'; process.env.EVIDENCE_FILES = 'true'; process.env.AGENT_MODE = 'agent'; process.env.REQUIRE_TESTS = 'false';
jest.setTimeout(240_000);

// A tiny web app: serves public/ and prints its URL like a real dev server. /boom answers 500.
const files = (over: Record<string, string> = {}): Record<string, string> => ({
  'package.json': JSON.stringify({ name: 'web', version: '1.0.0', scripts: { dev: 'node server.js', test: 'node -e "process.exit(0)"' } }),
  'server.js': `const http = require('http'), fs = require('fs'), path = require('path');
const types = { '.html': 'text/html', '.js': 'text/javascript' };
const s = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/boom') { res.writeHead(500, { 'content-type': 'text/html' }); return res.end('<h1>boom</h1>'); }
  let f = path.join(__dirname, 'public', u === '/' ? 'index.html' : u); if (!path.extname(f)) f += '.html';
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end('nope'); }
  res.writeHead(200, { 'content-type': types[path.extname(f)] || 'text/plain' }); res.end(fs.readFileSync(f));
});
s.listen(0, () => console.log('  Local: http://localhost:' + s.address().port + '/'));
`,
  'public/index.html': '<!doctype html><title>Home</title><h1 id="h">Home</h1><a href="/about">About</a> <a href="/logout">Log out</a><script src="/app.js"></script>',
  'public/about.html': '<!doctype html><title>About</title><p>About us</p>',
  'public/app.js': "document.getElementById('h').textContent = 'Home ready';\n",
  ...over,
});
const tmpRepo = (over: Record<string, string> = {}) => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'bc-'));
  for (const [f, c] of Object.entries(files(over))) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), c); }
  return dir;
};
const isListening = (port: number) => new Promise<boolean>((r) => { const s = net.connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });

describe('real-browser smoke check (Chromium, no model)', () => {
  const svc = new BrowserCheckService(loadConfig());
  const run = (dir: string, changed: string[], extra: Partial<Parameters<BrowserCheckService['check']>[0]> = {}) => svc.check({ root: dir, changedFiles: changed, env: { ...process.env }, taskId: 'task1234567890', log: () => undefined, ...extra });

  it('opens the home page and linked pages, screenshots them, passes, and stops the app afterwards', async () => {
    const dir = tmpRepo(); const logs: string[] = [];
    const r = await run(dir, ['public/app.js'], { log: (m) => { logs.push(String(m)); } });
    expect(r.status).toBe('passed');
    expect(r.pages.map((p) => new URL(p.url).pathname).sort()).toEqual(['/', '/about']);   // "Log out" is never visited
    for (const p of r.pages) { expect(p.screenshot).toBeTruthy(); expect(fs.statSync(path.join(dir, p.screenshot!)).size).toBeGreaterThan(500); }
    expect(r.pages[0].title).toBe('Home');
    expect(fs.existsSync(path.join(dir, 'factory-logs/task-task123456/browser/report.json'))).toBe(true);
    const port = Number(new URL(r.baseUrl!).port); await new Promise((x) => setTimeout(x, 500));
    expect(await isListening(port)).toBe(false);                                         // the dev server process tree was killed
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an uncaught JavaScript error seen in the browser fails, with the message the agent needs', async () => {
    const dir = tmpRepo({ 'public/app.js': "document.getElementById('h').textContent = 'x';\nnull.explode();\n" });
    const r = await run(dir, ['public/app.js']);
    expect(r.status).toBe('failed');
    expect(r.feedback).toMatch(/uncaught error/i); expect(r.feedback).toMatch(/explode|null/); expect(r.feedback).toMatch(/DO NOT: hide the error/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an HTTP 500 on a page fails', async () => {
    const dir = tmpRepo({ 'public/index.html': '<!doctype html><title>Home</title><a href="/boom">Boom</a>' });
    const r = await run(dir, ['public/index.html']);
    expect(r.status).toBe('failed'); expect(r.feedback).toMatch(/HTTP 500/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is skipped, never failed, when it cannot apply: backend-only change, no dev script, app that never starts', async () => {
    const dir = tmpRepo();
    expect((await run(dir, ['src/service.ts'])).status).toBe('skipped');
    const nodev = tmpRepo({ 'package.json': JSON.stringify({ name: 'x', scripts: { test: 'true' } }) });
    expect((await run(nodev, ['public/app.js'])).reason).toMatch(/no dev\/start script/);
    const dead = tmpRepo({ 'package.json': JSON.stringify({ name: 'x', scripts: { dev: 'node -e "console.error(\'crashed\');process.exit(1)"' } }) });
    const r = await run(dead, ['public/app.js']); expect(r.status).toBe('skipped'); expect(r.reason).toMatch(/did not answer|exited/);
    for (const d of [dir, nodev, dead]) fs.rmSync(d, { recursive: true, force: true });
  });
});

describe('browser check inside the task loop', () => {
  let t: Awaited<ReturnType<typeof makeApp>>;
  beforeAll(async () => { t = await makeApp(); });
  afterAll(async () => { await t.close(); });

  it('a page error found in the browser sends the agent back once; the fix ships together with the screenshots', async () => {
    const r = makeOrchRepo('web1', { remote: true, files: files() });
    try {
      t.llm.reset(); t.agent.reset();
      t.agent.handler = (_i, n) => ({ files: { 'public/app.js': n === 1 ? "null.explode();\n" : "document.getElementById('h').textContent = 'fixed';\n" }, text: 'Updated the page.\nCOMMIT: feat(web): update the home page' });
      const repo = await t.register(r.dir, `web-${Date.now()}`);
      const done = await t.waitFor((await t.runner.submit(repo.id, 'Update the home page')).id, t.terminal);
      expect(done.status).toBe('COMPLETED'); expect(t.agent.runs).toHaveLength(2); expect(t.agent.runs[1].prompt).toMatch(/real browser/);
      const ev = (await t.events(done.id)).map((e) => e.message);
      expect(ev.some((m) => /Browser check failed/.test(m))).toBe(true); expect(ev.some((m) => /Browser check passed/.test(m))).toBe(true);
      expect(t.llm.calls.filter((c) => c.purpose === 'reviewer')).toHaveLength(1);        // the browser failure never reached the reviewer: no wasted model call
      const { execFileSync } = require('child_process');
      const names = execFileSync('git', ['show', '--name-only', '--format=', done.workBranch!], { cwd: r.remote, encoding: 'utf8' }).split('\n');
      expect(names.some((n: string) => /factory-logs\/task-[^/]+\/browser\/.*\.png$/.test(n))).toBe(true);
    } finally { r.cleanup(); }
  });
});
