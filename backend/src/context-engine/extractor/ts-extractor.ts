import * as path from 'path';
import { Project, Node, SyntaxKind, SourceFile, ClassDeclaration, FunctionDeclaration, MethodDeclaration, ParameterDeclaration, ArrowFunction, FunctionExpression, ConstructorDeclaration } from 'ts-morph';
import { sha256 } from '../../common/hash';
import { ExportInfo, ExtractedFile, ExtractedSymbol, ImportInfo, ParamInfo, Ref } from './types';

const DB_LIBS = ['@prisma/client', 'typeorm', 'pg', 'mysql', 'mysql2', 'mongoose', 'mongodb', 'knex', 'sequelize', 'drizzle-orm', 'ioredis', 'redis', 'better-sqlite3', '@nestjs/typeorm', '@nestjs/mongoose'];
const HTTP_CLIENTS = ['axios', 'node-fetch', 'got', 'undici', 'superagent', '@nestjs/axios'];
const ROUTE_DECORATORS = new Set(['Get', 'Post', 'Put', 'Delete', 'Patch', 'Options', 'Head', 'All']);
const HTTP_VERBS = new Set(['get', 'post', 'put', 'delete', 'patch', 'options', 'head', 'all', 'use']);

type Alias = { base: string | null; specifier: string; imported: string; kind: 'named' | 'default' | 'namespace' };

/** Normalises a relative import into a repo path without extension; null for packages. */
export function resolveBase(fromFile: string, specifier: string): string | null {
  if (specifier.startsWith('.')) return path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier)).replace(/\.(m|c)?(js|ts)x?$/, '');
  if (specifier.startsWith('@/') || specifier.startsWith('~/')) return path.posix.join('src', specifier.slice(2)).replace(/\.(m|c)?(js|ts)x?$/, '');
  return null;
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** The chunk hash ignores the symbol's own declared name, so a pure rename keeps its hash (and its semantics/embedding). */
export const maskName = (text: string, name: string) => (name && name !== 'default' ? text.replace(new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`), '\u0000NAME\u0000') : text);

export class TsExtractor {
  private project = new Project({
    useInMemoryFileSystem: true, skipAddingFilesFromTsConfig: true, skipFileDependencyResolution: true,
    compilerOptions: { allowJs: true, jsx: 4 /* ReactJSX */, target: 99 },
  });

  extract(filePath: string, content: string): ExtractedFile {
    const sf = this.project.createSourceFile('/' + filePath, content, { overwrite: true });
    try { return this.extractFile(filePath, sf); }
    finally { this.project.removeSourceFile(sf); }
  }

  private extractFile(filePath: string, sf: SourceFile): ExtractedFile {
    const imports: ImportInfo[] = [];
    const aliases = new Map<string, Alias>();
    const externals = new Set<string>();
    const refs: Ref[] = [];

    for (const imp of sf.getImportDeclarations()) {
      const specifier = imp.getModuleSpecifierValue();
      const base = resolveBase(filePath, specifier);
      const names: string[] = [];
      const def = imp.getDefaultImport(); if (def) { names.push('default'); aliases.set(def.getText(), { base, specifier, imported: 'default', kind: 'default' }); }
      const ns = imp.getNamespaceImport(); if (ns) { names.push('*'); aliases.set(ns.getText(), { base, specifier, imported: '*', kind: 'namespace' }); }
      for (const n of imp.getNamedImports()) {
        const imported = n.getName(); names.push(imported);
        aliases.set(n.getAliasNode()?.getText() ?? imported, { base, specifier, imported, kind: 'named' });
      }
      imports.push({ specifier, base, names, typeOnly: imp.isTypeOnly() });
      if (base === null) { externals.add(specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]); }
      refs.push({ fromSymbol: null, kind: 'imports', toBase: base, toSymbol: null, toExternal: base === null ? specifier : null, detail: names.join(',') });
    }
    // re-exports: export { x } from './y'
    for (const ex of sf.getExportDeclarations()) {
      const spec = ex.getModuleSpecifierValue();
      if (spec) { const base = resolveBase(filePath, spec); imports.push({ specifier: spec, base, names: ex.getNamedExports().map((n) => n.getName()), typeOnly: false }); refs.push({ fromSymbol: null, kind: 'imports', toBase: base, toSymbol: null, toExternal: base === null ? spec : null, detail: 're-export' }); }
    }

    const symbols: ExtractedSymbol[] = [];
    const localExports = new Set<string>();
    for (const ex of sf.getExportDeclarations()) if (!ex.getModuleSpecifierValue()) for (const n of ex.getNamedExports()) localExports.add(n.getName());
    for (const a of sf.getExportAssignments()) { const e = a.getExpression(); if (Node.isIdentifier(e)) localExports.add(e.getText()); }

    const dbHits = new Set<string>(), apiHits = new Set<string>();
    const classOf = new Map<ClassDeclaration, string>();

    const addSymbol = (s: Omit<ExtractedSymbol, 'signatureHash' | 'bodyHash' | 'chunkHash'> & { bodyText: string; sigHashBasis?: string; chunkBasis?: string }) => {
      const { bodyText, sigHashBasis, chunkBasis, ...rest } = s;
      symbols.push({ ...rest, signatureHash: sha256(sigHashBasis ?? rest.signature), bodyHash: sha256(bodyText), chunkHash: sha256(maskName(chunkBasis ?? bodyText, rest.name)) });
    };
    const params = (ps: ParameterDeclaration[]): ParamInfo[] => ps.map((p) => ({ name: p.getName(), type: p.getTypeNode()?.getText() ?? null, optional: p.isOptional() || p.hasInitializer() }));
    const paramsText = (ps: ParameterDeclaration[]) => ps.map((p) => oneLine(p.getText())).join(', ');
    const decos = (n: any): string[] => (n.getDecorators?.() ?? []).map((d: any) => oneLine(d.getText()));
    const isExp = (name: string, node: any) => (typeof node.isExported === 'function' && node.isExported()) || localExports.has(name);

    const fnSignature = (prefix: string, name: string, node: FunctionDeclaration | MethodDeclaration | ArrowFunction | FunctionExpression | ConstructorDeclaration) => {
      const tp = (node as any).getTypeParameters?.().map((t: any) => t.getText()).join(', ');
      const rt = (node as any).getReturnTypeNode?.()?.getText() ?? null;
      const async_ = (node as any).isAsync?.() ? 'async ' : '';
      return { text: oneLine(`${prefix}${async_}${name}${tp ? `<${tp}>` : ''}(${paramsText(node.getParameters())})${rt ? `: ${rt}` : ''}`), returnType: rt };
    };

    // ---- top-level functions
    for (const fn of sf.getFunctions()) {
      const name = fn.getName() ?? 'default';
      const sig = fnSignature(`${isExp(name, fn) ? 'export ' : ''}function `, name, fn);
      addSymbol({ name, qualifiedName: name, kind: 'function', signature: sig.text, params: params(fn.getParameters()), returnType: sig.returnType, startOffset: fn.getStart(), endOffset: fn.getEnd(), startLine: fn.getStartLineNumber(), endLine: fn.getEndLineNumber(), exported: isExp(name, fn), parentName: null, decorators: [], isPublic: true, bodyText: fn.getText() });
      this.collectRefs(fn, name, null, aliases, refs, filePath, new Map(fn.getParameters().map((p) => [p.getName(), p.getTypeNode()?.getText() ?? ''])), dbHits, apiHits, symbols);
    }
    // ---- const foo = () => {} / function expression
    for (const vs of sf.getVariableStatements()) for (const d of vs.getDeclarations()) {
      const init = d.getInitializer();
      if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) {
        const name = d.getName(); const exp = vs.isExported() || localExports.has(name);
        const sig = fnSignature(`${exp ? 'export ' : ''}const `, name, init);
        addSymbol({ name, qualifiedName: name, kind: 'function', signature: sig.text, params: params(init.getParameters()), returnType: sig.returnType, startOffset: vs.getStart(), endOffset: vs.getEnd(), startLine: vs.getStartLineNumber(), endLine: vs.getEndLineNumber(), exported: exp, parentName: null, decorators: [], isPublic: true, bodyText: vs.getText() });
        this.collectRefs(init, name, null, aliases, refs, filePath, new Map(init.getParameters().map((p) => [p.getName(), p.getTypeNode()?.getText() ?? ''])), dbHits, apiHits, symbols);
      } else if (vs.isExported() || localExports.has(d.getName())) {
        // exported constants/config are part of a module's public surface; the value is the "body", the declared type is the signature
        const name = d.getName(); const t = d.getTypeNode()?.getText();
        const sig = oneLine(`export const ${name}${t ? `: ${t}` : ''}`);
        addSymbol({ name, qualifiedName: name, kind: 'variable', signature: sig, params: [], returnType: t ?? null, startOffset: vs.getStart(), endOffset: vs.getEnd(), startLine: vs.getStartLineNumber(), endLine: vs.getEndLineNumber(), exported: true, parentName: null, decorators: [], isPublic: true, bodyText: vs.getText() });
        if (init) this.collectRefs(init, name, null, aliases, refs, filePath, new Map(), dbHits, apiHits, symbols);
      }
    }
    // ---- classes
    for (const cls of sf.getClasses()) {
      const cname = cls.getName() ?? 'default';
      classOf.set(cls, cname);
      const ext = cls.getExtends()?.getExpression().getText();
      const impls = cls.getImplements().map((i) => i.getText());
      const cdecos = decos(cls);
      const exp = isExp(cname, cls);
      const sig = oneLine(`${exp ? 'export ' : ''}${cls.isAbstract() ? 'abstract ' : ''}class ${cname}${ext ? ` extends ${ext}` : ''}${impls.length ? ` implements ${impls.join(', ')}` : ''}`);
      addSymbol({ name: cname, qualifiedName: cname, kind: 'class', signature: sig, params: [], returnType: null, startOffset: cls.getStart(), endOffset: cls.getEnd(), startLine: cls.getStartLineNumber(), endLine: cls.getEndLineNumber(), exported: exp, parentName: null, decorators: cdecos, isPublic: true, bodyText: cls.getText(), sigHashBasis: sig + cdecos.join('|'),
        chunkBasis: [sig, ...cdecos, ...cls.getProperties().map((p) => oneLine(p.getText())), ...cls.getConstructors().map((c) => `constructor(${paramsText(c.getParameters())})`), ...cls.getMethods().map((m) => `${m.getScope()} ${m.isStatic() ? 'static ' : ''}${m.getName()}(${paramsText(m.getParameters())}):${m.getReturnTypeNode()?.getText() ?? ''}|${decos(m).join(',')}`)].join('\n') });
      if (ext) this.pushTypeRef(refs, cname, 'extends', ext, aliases, filePath);
      for (const i of impls) this.pushTypeRef(refs, cname, 'implements', i.replace(/<.*$/, ''), aliases, filePath);

      // property/ctor-param types → used to resolve this.x.method() calls
      const propTypes = new Map<string, string>();
      for (const p of cls.getProperties()) { const t = p.getTypeNode()?.getText(); if (t) propTypes.set(p.getName(), t); }
      for (const c of cls.getConstructors()) for (const p of c.getParameters()) if (p.isParameterProperty()) { const t = p.getTypeNode()?.getText(); if (t) propTypes.set(p.getName(), t); }
      const ctorTypes = new Map<string, string>();
      for (const [k, v] of propTypes) ctorTypes.set(`this.${k}`, v);

      const routePrefix = cdecos.map((d) => d.match(/^@Controller\((?:['"`]([^'"`]*)['"`])?/)).find(Boolean)?.[1] ?? '';

      for (const c of cls.getConstructors()) {
        const sg = oneLine(`constructor(${paramsText(c.getParameters())})`);
        addSymbol({ name: 'constructor', qualifiedName: `${cname}.constructor`, kind: 'constructor', signature: sg, params: params(c.getParameters()), returnType: null, startOffset: c.getStart(), endOffset: c.getEnd(), startLine: c.getStartLineNumber(), endLine: c.getEndLineNumber(), exported: false, parentName: cname, decorators: [], isPublic: true, bodyText: c.getText() });
        for (const p of c.getParameters()) { const t = p.getTypeNode()?.getText(); if (t && p.isParameterProperty()) this.pushTypeRef(refs, cname, 'injects', t.replace(/<.*$/, ''), aliases, filePath); }
      }
      for (const m of cls.getMethods()) {
        const mname = m.getName();
        const scope = m.getScope();
        const mdecos = decos(m);
        const pre = `${scope !== 'public' ? scope + ' ' : ''}${m.isStatic() ? 'static ' : ''}`;
        const sg = fnSignature(pre, mname, m);
        addSymbol({ name: mname, qualifiedName: `${cname}.${mname}`, kind: 'method', signature: sg.text, params: params(m.getParameters()), returnType: sg.returnType, startOffset: m.getStart(), endOffset: m.getEnd(), startLine: m.getStartLineNumber(), endLine: m.getEndLineNumber(), exported: false, parentName: cname, decorators: mdecos, isPublic: scope === 'public', bodyText: m.getText(), sigHashBasis: sg.text + mdecos.join('|') });
        for (const d of mdecos) { const mm = d.match(/^@(\w+)\((?:['"`]([^'"`]*)['"`])?/); if (mm && ROUTE_DECORATORS.has(mm[1])) apiHits.add(`${mm[1].toUpperCase()} /${[routePrefix, mm[2] ?? ''].filter(Boolean).join('/').replace(/\/+/g, '/')}`); }
        const types = new Map(ctorTypes);
        for (const p of m.getParameters()) types.set(p.getName(), p.getTypeNode()?.getText() ?? '');
        this.collectRefs(m, `${cname}.${mname}`, cname, aliases, refs, filePath, types, dbHits, apiHits, symbols);
      }
    }
    // ---- interfaces / types / enums (public shape == signature)
    for (const i of sf.getInterfaces()) { const t = oneLine(i.getText()); addSymbol({ name: i.getName(), qualifiedName: i.getName(), kind: 'interface', signature: t.length > 600 ? t.slice(0, 600) + '…' : t, params: [], returnType: null, startOffset: i.getStart(), endOffset: i.getEnd(), startLine: i.getStartLineNumber(), endLine: i.getEndLineNumber(), exported: isExp(i.getName(), i), parentName: null, decorators: [], isPublic: true, bodyText: i.getText(), sigHashBasis: t }); }
    for (const t of sf.getTypeAliases()) { const x = oneLine(t.getText()); addSymbol({ name: t.getName(), qualifiedName: t.getName(), kind: 'type', signature: x.length > 600 ? x.slice(0, 600) + '…' : x, params: [], returnType: null, startOffset: t.getStart(), endOffset: t.getEnd(), startLine: t.getStartLineNumber(), endLine: t.getEndLineNumber(), exported: isExp(t.getName(), t), parentName: null, decorators: [], isPublic: true, bodyText: t.getText(), sigHashBasis: x }); }
    for (const e of sf.getEnums()) { const x = oneLine(e.getText()); addSymbol({ name: e.getName(), qualifiedName: e.getName(), kind: 'enum', signature: x.length > 600 ? x.slice(0, 600) + '…' : x, params: [], returnType: null, startOffset: e.getStart(), endOffset: e.getEnd(), startLine: e.getStartLineNumber(), endLine: e.getEndLineNumber(), exported: isExp(e.getName(), e), parentName: null, decorators: [], isPublic: true, bodyText: e.getText(), sigHashBasis: x }); }

    // Next.js style route handlers: app/**/route.ts exporting GET/POST...
    if (/(^|\/)route\.(t|j)sx?$/.test(filePath)) for (const s of symbols) if (s.exported && /^(GET|POST|PUT|DELETE|PATCH)$/.test(s.name)) apiHits.add(`${s.name} /${filePath.replace(/^(src\/)?app\//, '').replace(/\/route\.\w+$/, '')}`);

    for (const lib of externals) if (DB_LIBS.includes(lib)) dbHits.add(`lib:${lib}`);
    for (const lib of externals) if (HTTP_CLIENTS.includes(lib)) apiHits.add(`client:${lib}`);

    const exportsList: ExportInfo[] = symbols.filter((s) => s.exported).map((s) => ({ name: s.name, kind: s.kind, signatureHash: s.signatureHash }));
    // public shape of exported classes: include their public member signatures so adding/changing a method is a public change
    const publicMembers = symbols.filter((s) => s.parentName && s.isPublic && symbols.some((c) => c.name === s.parentName && c.exported)).map((s) => `${s.qualifiedName}:${s.signatureHash}`);
    const exportsHash = sha256(JSON.stringify([exportsList.map((e) => `${e.name}:${e.kind}:${e.signatureHash}`).sort(), publicMembers.sort()]));

    return {
      path: filePath, language: /\.(ts|tsx|mts|cts)$/.test(filePath) ? 'typescript' : 'javascript',
      imports, exports: exportsList, exportsHash, symbols,
      module: { startLine: 1, endLine: Math.max(1, sf.getEndLineNumber()), startOffset: 0, endOffset: sf.getEnd(), signature: `module ${filePath}`, chunkHash: sha256(JSON.stringify([sf.getImportDeclarations().map((i) => oneLine(i.getText())), exportsHash])) },
      facts: { refs: dedupeRefs(refs), interactions: { db: [...dbHits].sort(), api: [...apiHits].sort(), external: [...externals].sort() } },
    };
  }

  private pushTypeRef(refs: Ref[], from: string, kind: Ref['kind'], typeName: string, aliases: Map<string, Alias>, filePath: string) {
    const root = typeName.split('.')[0].trim();
    const a = aliases.get(root);
    if (a) refs.push({ fromSymbol: from, kind, toBase: a.base, toSymbol: a.kind === 'namespace' ? typeName.split('.').slice(1).join('.') || null : a.imported, toExternal: a.base === null ? a.specifier : null });
    else refs.push({ fromSymbol: from, kind, toBase: filePath.replace(/\.(m|c)?(js|ts)x?$/, ''), toSymbol: root, toExternal: null });
  }

  private collectRefs(node: Node, fromQualified: string, className: string | null, aliases: Map<string, Alias>, refs: Ref[], filePath: string, types: Map<string, string>, dbHits: Set<string>, apiHits: Set<string>, symbols: ExtractedSymbol[]) {
    const selfBase = filePath.replace(/\.(m|c)?(js|ts)x?$/, '');
    // external packages are captured via imports; call edges are only kept for repo-internal targets
    const add = (r: Omit<Ref, 'fromSymbol' | 'kind'>) => { if (r.toBase !== null) refs.push({ fromSymbol: fromQualified, kind: 'calls', ...r }); };
    const typeRoot = (t: string) => t.replace(/<.*$/, '').replace(/\[\]$/, '').trim();
    const resolveType = (t: string, method: string) => {
      const tr = typeRoot(t); const a = aliases.get(tr.split('.')[0]);
      if (a && a.kind !== 'namespace') add({ toBase: a.base, toSymbol: `${a.imported}.${method}`, toExternal: a.base === null ? a.specifier : null });
      else if (!a && tr) add({ toBase: selfBase, toSymbol: `${tr}.${method}`, toExternal: null });
    };
    const calls = [...node.getDescendantsOfKind(SyntaxKind.CallExpression), ...(Node.isCallExpression(node) ? [node] : [])];
    for (const call of calls) {
      if (call.getFirstAncestorByKind(SyntaxKind.Decorator)) continue;   // @Post('x') is metadata, not a call
      const callee = call.getExpression();
      const text = callee.getText();
      if (/^(this\.)?(prisma|db|knex|em|entityManager)\b/.test(text) || /^this\.\w*(prisma|db)\w*\./i.test(text)) dbHits.add(oneLine(text).slice(0, 80));
      if (text === 'fetch' || /^(axios|got|http|https|superagent)\./.test(text)) apiHits.add(`outbound:${oneLine(text)} ${(call.getArguments()[0]?.getText() ?? '').slice(0, 60)}`.trim());
      const route = text.match(/^(app|router|server)\.(\w+)$/);
      if (route && HTTP_VERBS.has(route[2])) { const a0 = call.getArguments()[0]; if (a0 && Node.isStringLiteral(a0)) apiHits.add(`${route[2].toUpperCase()} ${a0.getLiteralText()}`); }

      if (Node.isIdentifier(callee)) {
        const a = aliases.get(text);
        if (a && a.kind !== 'namespace') add({ toBase: a.base, toSymbol: a.imported === 'default' ? null : a.imported, toExternal: a.base === null ? a.specifier : null });
        else if (symbols.some((s) => s.qualifiedName === text) || !a) add({ toBase: selfBase, toSymbol: text, toExternal: null });
      } else if (Node.isPropertyAccessExpression(callee)) {
        const method = callee.getName();
        const objText = callee.getExpression().getText();
        if (objText === 'this' && className) add({ toBase: selfBase, toSymbol: `${className}.${method}`, toExternal: null });
        else if (types.has(objText)) resolveType(types.get(objText)!, method);
        else {
          const a = aliases.get(objText.split('.')[0]);
          if (a) {
            if (a.kind === 'namespace') add({ toBase: a.base, toSymbol: method, toExternal: a.base === null ? a.specifier : null });
            else add({ toBase: a.base, toSymbol: `${a.imported}.${method}`, toExternal: a.base === null ? a.specifier : null });
          }
        }
      }
    }
    for (const n of node.getDescendantsOfKind(SyntaxKind.NewExpression)) {
      const name = n.getExpression().getText(); const a = aliases.get(name);
      if (a && a.kind === 'named') add({ toBase: a.base, toSymbol: a.imported, toExternal: a.base === null ? a.specifier : null, detail: 'new' });
      else if (!a && /^[A-Z]/.test(name)) add({ toBase: selfBase, toSymbol: name, toExternal: null, detail: 'new' });
    }
  }
}

function dedupeRefs(refs: Ref[]): Ref[] {
  const seen = new Set<string>(); const out: Ref[] = [];
  for (const r of refs) { const k = JSON.stringify([r.fromSymbol, r.kind, r.toBase, r.toSymbol, r.toExternal]); if (!seen.has(k)) { seen.add(k); out.push(r); } }
  return out;
}
