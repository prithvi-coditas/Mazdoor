import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

export const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

export const FIXTURE_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'fixture-app', version: '1.0.0', scripts: { test: 'node test/run.js', typecheck: 'node -e "process.exit(0)"' }, dependencies: { '@nestjs/common': '^11.0.0' } }, null, 2),
  'README.md': '# Fixture app\nA tiny auth service.\n',
  'src/auth/auth.controller.ts': `import { Controller, Post, Body } from '@nestjs/common';
import { AuthService } from './auth.service';
@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}
  @Post('login')
  async login(@Body() dto: { email: string; password: string }): Promise<{ token: string }> {
    return this.authService.login(dto.email, dto.password);
  }
}
`,
  'src/auth/auth.service.ts': `import { UserRepository } from '../users/user.repository';
import { PasswordService } from './password.service';
export class AuthService {
  constructor(private users: UserRepository, private passwords: PasswordService) {}
  async login(email: string, password: string): Promise<{ token: string }> {
    const user = await this.users.findByEmail(email);
    if (!user) throw new Error('invalid credentials');
    if (!(await this.passwords.compare(password, user.hash))) throw new Error('invalid credentials');
    return { token: 'tok-' + user.id };
  }
}
`,
  'src/auth/password.service.ts': `export class PasswordService {
  async compare(plain: string, hash: string): Promise<boolean> { return 'h:' + plain === hash; }
  hash(plain: string): string { return 'h:' + plain; }
}
`,
  'src/users/user.repository.ts': `import { PrismaClient } from '@prisma/client';
export interface User { id: string; email: string; hash: string }
export class UserRepository {
  constructor(private prisma: PrismaClient) {}
  async findByEmail(email: string): Promise<User | null> { return (this.prisma as any).user.findUnique({ where: { email } }); }
}
`,
  'src/util/format.ts': `export const slug = (s: string): string => s.toLowerCase().replace(/\\s+/g, '-');\n`,
  'src/util/math.ts': `export function add(a: number, b: number): number {\n  return a + b;\n}\n\nexport function sub(a: number, b: number): number {\n  return a - b;\n}\n\nexport function mul(a: number, b: number): number {\n  return a * b;\n}\n\nexport function div(a: number, b: number): number {\n  if (b === 0) throw new Error('division by zero');\n  return a / b;\n}\n\nexport function mod(a: number, b: number): number {\n  return a % b;\n}\n`,
  'src/auth/auth.service.spec.ts': `import { AuthService } from './auth.service';\ndescribe('AuthService', () => { it('exists', () => expect(AuthService).toBeDefined()); });\n`,
  'test/run.js': `console.log('1 passing'); process.exit(0);\n`,
  'dist/bundle.js': 'console.log(1)',
  'node_modules/x/index.js': 'x',
  'package-lock.json': '{}',
};

export function makeFixtureRepo(opts: { remote?: boolean } = {}): { dir: string; remote?: string; cleanup: () => void } {
  const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-fixture-'));
  const dir = path.join(base, 'app');
  fs.mkdirSync(dir);
  git(dir, 'init', '-b', 'main');
  for (const [p, c] of Object.entries(FIXTURE_FILES)) { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), c); }
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules\ndist\n');
  git(dir, 'add', '-A'); git(dir, 'commit', '-m', 'initial');
  let remote: string | undefined;
  if (opts.remote) {
    remote = path.join(base, 'remote.git');
    git(base, 'init', '--bare', '-b', 'main', remote);
    git(dir, 'remote', 'add', 'origin', remote);
    git(dir, 'push', '-u', 'origin', 'main');
  }
  return { dir, remote, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
