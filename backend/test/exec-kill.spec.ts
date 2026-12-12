import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSafe } from '../src/common/exec';

describe('execFileSafe cancellation', () => {
  it('aborting kills the whole process tree (a child that spawns a grandchild)', async () => {
    const pidFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kill-')), 'grandchild.pid');
    // parent node spawns a long-running grandchild, records its pid, and waits (like npm → node → jest)
    const script = `const {spawn}=require('child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000);`;
    const ac = new AbortController();
    const p = execFileSafe(process.execPath, ['-e', script], { signal: ac.signal, timeoutMs: 30_000 });
    for (let i = 0; i < 50 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
    const gpid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(gpid, 0)).not.toThrow();            // grandchild is alive
    const t0 = Date.now(); ac.abort(); await p;
    expect(Date.now() - t0).toBeLessThan(3000);
    await new Promise((r) => setTimeout(r, 300));
    expect(() => process.kill(gpid, 0)).toThrow();                // and is gone: nothing keeps running after Cancel
  });
  it('an already-aborted signal never starts work that keeps running', async () => {
    const ac = new AbortController(); ac.abort();
    const t0 = Date.now(); const r = await execFileSafe(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { signal: ac.signal, timeoutMs: 30_000 });
    expect(Date.now() - t0).toBeLessThan(3000); expect(r.code).not.toBe(0);
  });
});
