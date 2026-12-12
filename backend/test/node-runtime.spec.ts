import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadConfig } from '../src/config/config';
import { NodeRuntimeService } from '../src/orchestration/node-runtime.service';

describe('NodeRuntimeService', () => {
  const svc = new NodeRuntimeService(loadConfig({ ...process.env } as any));
  const fake = [{ version: '22.5.0', binDir: '/n/22.5.0/bin' }, { version: '24.12.0', binDir: '/n/24.12.0/bin' }, { version: '24.13.0', binDir: '/n/24.13.0/bin' }, { version: '24.16.0', binDir: '/n/24.16.0/bin' }];
  const dirWith = (files: Record<string, string>) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-')); for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(d, f), c); return d; };

  it('never hands the factory\'s own settings or secrets to the target app (PORT would collide with the factory, LLM_API_KEY is a secret)', () => {
    Object.assign(process.env, { PORT: '4000', DATABASE_URL: 'postgres://factory@x/factory', LLM_API_KEY: 'secret-key', FACTORY_FLOOR_TOKEN: 'ft_secret', FRONTEND_ORIGIN: 'http://localhost:3000', HOME_MARKER: 'kept' });
    const env = svc.resolve(dirWith({ '.nvmrc': '24.13.0\n' }), fake).env;
    for (const k of ['PORT', 'DATABASE_URL', 'LLM_API_KEY', 'FACTORY_FLOOR_TOKEN', 'FRONTEND_ORIGIN']) expect(env[k]).toBeUndefined();
    expect(env.PATH).toBeTruthy(); expect(env.HOME_MARKER).toBe('kept');                          // ordinary environment is untouched
  });

  it('honours an exact .nvmrc and puts that Node first on PATH', () => {
    const r = svc.resolve(dirWith({ '.nvmrc': '24.13.0\n' }), fake);
    expect(r.version).toBe('24.13.0'); expect(r.env.PATH!.startsWith('/n/24.13.0/bin')).toBe(true); expect(r.source).toMatch(/\.nvmrc/);
  });
  it('resolves partial versions, v-prefixes, engines ranges and .tool-versions to the highest installed match', () => {
    expect(svc.resolve(dirWith({ '.nvmrc': 'v22' }), fake).version).toBe('22.5.0');
    expect(svc.resolve(dirWith({ '.nvmrc': '24' }), fake).version).toBe('24.16.0');
    expect(svc.resolve(dirWith({ 'package.json': JSON.stringify({ engines: { node: '>=24 <24.15' } }) }), fake).version).toBe('24.13.0');
    expect(svc.resolve(dirWith({ '.tool-versions': 'nodejs 22.5.0\n' }), fake).version).toBe('22.5.0');
  });
  it('falls back to the backend Node when nothing is pinned or the spec is lts/*', () => {
    expect(svc.resolve(dirWith({}), fake).source).toMatch(/does not pin/);
    expect(svc.resolve(dirWith({ '.nvmrc': 'lts/*' }), fake).version).toBe(process.version.replace(/^v/, ''));
  });
  it('fails with an actionable message when the required Node is not installed', () => {
    expect(() => svc.resolve(dirWith({ '.nvmrc': '18.0.0' }), fake)).toThrow(/requires Node 18\.0\.0.*nvm install 18\.0\.0.*Installed: 24\.16\.0/);
  });

  describe('a missing Node version is installed with nvm instead of stopping', () => {
    const withFakeNvm = (script: string) => { const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nvm-')); fs.writeFileSync(path.join(home, 'nvm.sh'), script); return home; };
    const OK = 'nvm() { v="$2"; case "$v" in *.*.*) ;; *) v="$v.9.0";; esac; mkdir -p "$NVM_DIR/versions/node/v$v/bin"; echo x > "$NVM_DIR/versions/node/v$v/bin/node"; }\n';
    const saved = process.env.NVM_DIR; afterEach(() => { if (saved === undefined) delete process.env.NVM_DIR; else process.env.NVM_DIR = saved; });

    it('installs the required major, logs it, and then resolves to it', async () => {
      process.env.NVM_DIR = withFakeNvm(OK); const logs: string[] = [];
      const r = await svc.ensure(dirWith({ '.nvmrc': '14\n' }), (m) => { logs.push(m); });
      expect(r.version).toBe('14.9.0'); expect(logs.join()).toMatch(/installing 14 with nvm/);
    });
    it('a range installs its lowest major; shell metacharacters in the spec never reach the shell', async () => {
      expect(svc.installTarget('>=15 <17', '>=15.0.0 <17.0.0')).toBe('15');
      expect(svc.installTarget('14; rm -rf /', '14.0.0')).toBe('14');                  // not a plain version: derived from the parsed range, never the raw text
    });
    it('falls back to the clear "install it yourself" error when nvm is absent or the install fails', async () => {
      process.env.NVM_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nonvm-'));
      await expect(svc.ensure(dirWith({ '.nvmrc': '13\n' }))).rejects.toThrow(/nvm was not found/);
      process.env.NVM_DIR = withFakeNvm('nvm() { echo boom >&2; return 1; }\n');
      await expect(svc.ensure(dirWith({ '.nvmrc': '13\n' }))).rejects.toThrow(/Automatic install of Node 13 failed: boom/);
    });
  });
});
