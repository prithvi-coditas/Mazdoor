import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { Inject, Injectable } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';

export interface BrowserPage { url: string; title: string; httpStatus: number | null; problems: string[]; warnings: string[]; screenshot?: string }
export interface BrowserResult { status: 'passed' | 'failed' | 'skipped'; reason?: string; baseUrl?: string; script?: string; pages: BrowserPage[]; feedback?: string }
type Log = (m: string) => void | Promise<void>;

const FRONTEND_FILE = /\.(tsx|jsx|vue|svelte|html|css|scss|sass|less)$|(^|\/)(web|frontend|client|ui|public|static|components|pages|views)\//i;
const URL_IN_OUTPUT = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):(\d+)/g;
const LOGOUT = /log-?out|sign-?out|delete|remove/i;

/**
 * A small, deterministic smoke test in a REAL browser (Chromium via Playwright). No model is involved.
 * It starts the app with its own dev/start script, opens the home page, the routes found in the changed files and a few same-origin links,
 * takes a screenshot of each, and reports uncaught page errors and HTTP 5xx answers. Anything that cannot be started or reached is "skipped",
 * never "failed": only problems actually seen in the browser can send the agent back.
 */
@Injectable()
export class BrowserCheckService {
  constructor(@Inject(CONFIG) private cfg: AppConfig) {}

  static isFrontendChange(files: string[]) { return files.some((f) => FRONTEND_FILE.test(f)); }

  async check(i: { root: string; changedFiles: string[]; env: NodeJS.ProcessEnv; taskId: string; log: Log; signal?: AbortSignal }): Promise<BrowserResult> {
    const skip = (reason: string): BrowserResult => ({ status: 'skipped', reason, pages: [] });
    if (this.cfg.BROWSER_CHECK === 'off') return skip('BROWSER_CHECK=off');
    if (!BrowserCheckService.isFrontendChange(i.changedFiles)) return skip('no frontend files changed');
    let pw: any; try { pw = require('playwright'); } catch { return skip('playwright is not installed'); }
    const pkg = this.readJson(path.join(i.root, 'package.json'));
    const script = ['dev', 'start', 'preview'].find((s) => pkg?.scripts?.[s]);
    if (!script) return skip('the project has no dev/start script to run the app with');

    const out: string[] = []; const ports: number[] = [];
    const child = spawn('npm', ['run', script], { cwd: i.root, env: { ...i.env, BROWSER: 'none', FORCE_COLOR: '0', NO_COLOR: '1' }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const onData = (b: Buffer) => { const t = b.toString(); out.push(t); for (const m of t.matchAll(URL_IN_OUTPUT)) { const p = Number(m[1]); if (!ports.includes(p)) ports.push(p); } };
    child.stdout.on('data', onData); child.stderr.on('data', onData);
    let exited = false; child.on('exit', () => { exited = true; });
    const stop = async () => {
      if (exited) return;
      try { if (child.pid) process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
      await new Promise((r) => setTimeout(r, 1500));
      if (!exited) { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
    };
    const tail = () => out.join('').slice(-1200).trim();
    try {
      await i.log(`Browser check: starting the app with "npm run ${script}"`);
      const baseUrl = await this.waitForApp(ports, () => exited, i.signal);
      if (!baseUrl) return { ...skip(`the app did not answer with a web page within ${Math.round(this.cfg.BROWSER_START_TIMEOUT_MS / 1000)}s (${exited ? 'the process exited' : 'no web server found'}). Output: ${tail().slice(-300)}`), script };
      await i.log(`Browser check: app is up at ${baseUrl}`);
      // screenshots are committed evidence only when EVIDENCE_FILES is on; otherwise they stay outside the repository
      const evidenceRoot = this.cfg.EVIDENCE_FILES ? i.root : fs.mkdtempSync(path.join(os.tmpdir(), 'factory-browser-'));
      const outDir = path.join(evidenceRoot, 'factory-logs', `task-${i.taskId.slice(0, 10)}`, 'browser');
      fs.mkdirSync(outDir, { recursive: true });
      let browser: any;
      try { browser = await pw.chromium.launch({ headless: true }); }
      catch (e: any) { return { ...skip(`Chromium could not be started (${String(e.message).split('\n')[0]}); run "npx playwright install chromium"`), script, baseUrl }; }
      const pages: BrowserPage[] = [];
      try {
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await ctx.newPage();
        let current: BrowserPage | null = null;
        page.on('pageerror', (e: Error) => current?.problems.push(`uncaught error: ${String(e.message).slice(0, 300)}`));
        page.on('console', (m: any) => { if (m.type() === 'error') current?.warnings.push(String(m.text()).slice(0, 200)); });
        page.on('response', (r: any) => { const t = r.request().resourceType(); if (r.status() >= 500 && ['document', 'xhr', 'fetch', 'script'].includes(t)) current?.problems.push(`HTTP ${r.status()} from ${r.request().method()} ${r.url().replace(baseUrl, '')}`.slice(0, 250)); });
        const visit = async (url: string, n: number) => {
          current = { url, title: '', httpStatus: null, problems: [], warnings: [] }; pages.push(current);
          try {
            const resp = await page.goto(url, { waitUntil: 'load', timeout: 20_000 });
            current.httpStatus = resp?.status() ?? null;
            await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => undefined);
            await page.waitForTimeout(500);
            current.title = (await page.title().catch(() => '')) || '';
            const file = `${String(n).padStart(2, '0')}-${(new URL(url).pathname.replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || 'home')}.png`;
            await page.screenshot({ path: path.join(outDir, file), fullPage: true });
            current.screenshot = path.relative(evidenceRoot, path.join(outDir, file));
          } catch (e: any) { current.warnings.push(`could not open the page: ${String(e.message).split('\n')[0].slice(0, 160)}`); }
        };
        await visit(baseUrl, 1);
        const targets = new Set<string>();
        for (const r of this.routesFromChangedFiles(i.root, i.changedFiles)) targets.add(new URL(r, baseUrl).toString());
        try {
          const hrefs: string[] = await page.$$eval('a[href]', (as: any[]) => as.map((a) => a.href));
          for (const h of hrefs) { try { const u = new URL(h); if (u.origin === new URL(baseUrl).origin && !LOGOUT.test(u.pathname) && !/\.\w{2,5}$/.test(u.pathname)) { u.hash = ''; targets.add(u.toString()); } } catch { /* ignore */ } }
        } catch { /* page closed */ }
        targets.delete(baseUrl); targets.delete(baseUrl.replace(/\/$/, ''));
        let n = 2; for (const t of [...targets].slice(0, 6)) { if (i.signal?.aborted) break; await visit(t, n++); }
      } finally { await browser.close().catch(() => undefined); }

      const problems = pages.flatMap((p) => p.problems.map((x) => `${new URL(p.url).pathname || '/'}: ${x}`));
      const result: BrowserResult = { status: problems.length ? 'failed' : 'passed', baseUrl, script, pages };
      if (problems.length) result.feedback = `WHAT FAILED: the app was started with "npm run ${script}" and opened in a real browser (Chromium). Problems seen:\n- ${[...new Set(problems)].slice(0, 8).join('\n- ')}\nLIKELY CAUSE: a runtime error in the code you changed (it passes typecheck and tests but breaks in the browser)\nDO: find the cause from the messages above, fix it, and run the project's tests again\nDO NOT: hide the error, catch-and-ignore it, or change unrelated files`;
      fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({ baseUrl, script, status: result.status, pages }, null, 2));
      await i.log(`Browser check ${result.status}: ${pages.length} page(s) opened, ${problems.length} problem(s); screenshots in ${path.relative(evidenceRoot, outDir)}`);
      return result;
    } finally { await stop(); }
  }

  /** Polls the ports the dev server printed until one answers with an HTML page. If it never prints a URL, the usual default ports are tried after 15 s. */
  private async waitForApp(printed: number[], hasExited: () => boolean, signal?: AbortSignal): Promise<string | null> {
    const defaults = [5173, 5174, 4173, 8080, 3001].filter((p) => p !== this.cfg.PORT);   // never 3000/4000: that is the factory's own UI and API
    const start = Date.now(); const deadline = start + this.cfg.BROWSER_START_TIMEOUT_MS;
    while (Date.now() < deadline && !signal?.aborted) {
      const candidates = printed.filter((x) => x !== this.cfg.PORT && x !== 4000);
      if (!printed.length && Date.now() - start > 15_000) candidates.push(...defaults);
      for (const p of candidates) {
        for (const host of ['localhost', '127.0.0.1']) {
          try {
            const r = await fetch(`http://${host}:${p}/`, { signal: AbortSignal.timeout(2_000), redirect: 'follow' });
            if (r.status < 500 && /text\/html/i.test(r.headers.get('content-type') ?? '')) return `http://${host}:${p}/`;
          } catch { /* not up yet */ }
        }
      }
      if (hasExited() && !printed.length) return null;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return null;
  }

  /** Static routes mentioned in the changed frontend files: path="/x" or path: '/x' (parameterised routes are skipped). */
  private routesFromChangedFiles(root: string, files: string[]): string[] {
    const found = new Set<string>();
    for (const f of files.filter((x) => /\.(tsx|jsx|ts|js|vue|svelte)$/.test(x)).slice(0, 30)) {
      let src = ''; try { src = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
      for (const m of src.matchAll(/\bpath\s*[:=]\s*\{?\s*["'`](\/[\w\-/]*)["'`]/g)) if (!/[:*]/.test(m[1]) && !LOGOUT.test(m[1])) found.add(m[1]);
    }
    return [...found].slice(0, 4);
  }
  private readJson(f: string) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } }
}
