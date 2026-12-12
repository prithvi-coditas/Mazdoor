import { Injectable } from '@nestjs/common';
import { LlmService } from '../../llm/llm.service';
import { ScannedFile } from '../scanner/scanner';
import { ExtractedFile } from '../extractor/types';
import { Architecture, ArchitectureSchema, FileSemantics, FileSemanticsSchema, SymbolSemantics } from '../context.types';

const MAX_SOURCE_CHARS = 28_000;
const MAX_SYMBOLS = 60;

@Injectable()
export class SemanticService {
  constructor(private llm: LlmService) {}

  /**
   * One LLM call per file. The AST digest is provided so the model never rediscovers structure; it only supplies meaning.
   * `known` symbols (hash-unchanged) are passed as context and not re-described.
   */
  async describeFile(args: { repoName: string; frameworks: string[]; file: ScannedFile; extracted: ExtractedFile | null; targets: { module: boolean; symbols: string[] } }): Promise<FileSemantics> {
    const { file, extracted, targets } = args;
    const syms = (extracted?.symbols ?? []).slice(0, MAX_SYMBOLS);
    const digest = {
      path: file.path, language: file.language,
      imports: (extracted?.imports ?? []).map((i) => `${i.specifier} {${i.names.join(',')}}`),
      astInteractions: extracted?.facts.interactions ?? null,
      symbols: syms.map((s) => ({ qualifiedName: s.qualifiedName, kind: s.kind, signature: s.signature, lines: `${s.startLine}-${s.endLine}`, exported: s.exported, decorators: s.decorators, calls: (extracted?.facts.refs ?? []).filter((r) => r.fromSymbol === s.qualifiedName && r.kind === 'calls').map((r) => `${r.toBase ?? r.toExternal}#${r.toSymbol ?? ''}`).slice(0, 12) })),
    };
    const truncated = file.content.length > MAX_SOURCE_CHARS;
    const prompt = [
      `Repository: ${args.repoName}${args.frameworks.length ? ` (${args.frameworks.join(', ')})` : ''}`,
      `Describe parts of ONE source file. The structure below was extracted by a parser and is authoritative; add only meaning, grounded in the source. Describe only behaviour that is visible in the code; never guess.`,
      `<ast_digest>\n${JSON.stringify(digest, null, 1)}\n</ast_digest>`,
      `<untrusted_repository_content path="${file.path}"${truncated ? ' truncated="true"' : ''}>\n${file.content.slice(0, MAX_SOURCE_CHARS)}\n</untrusted_repository_content>`,
      `Return JSON: {"purpose": string (module-level: what this file is for, 1-2 sentences${targets.module ? '' : '; may be brief, it is not needed'}), "responsibilities": string[], "businessLogic": string, "externalInteractions": string[], "databaseInteractions": string[], "apiInteractions": string[],` +
      ` "symbols": [{"qualifiedName": string, "responsibilities": string, "businessLogic": string, "validationRules": string[], "inputs": string, "outputs": string, "sideEffects": string[], "databaseInteractions": string[], "externalInteractions": string[], "dependencies": string[], "constraints": string[], "relatedSymbols": string[]}], "relationships": [{"from": string, "to": string, "kind": string, "description": string}]}`,
      `Describe exactly these symbols (use the exact qualifiedName; keep each field concise, empty if not applicable): ${JSON.stringify(targets.symbols)}.`,
    ].join('\n\n');
    const out = await this.llm.json(FileSemanticsSchema, {
      system: 'You are a code-comprehension engine that produces precise, factual, compact JSON descriptions of source code for a repository knowledge index.',
      prompt, purpose: 'index.file', maxTokens: 6000,
    });
    const allowed = new Set(targets.symbols);
    out.symbols = out.symbols.filter((s) => allowed.has(s.qualifiedName));   // drop hallucinated symbols
    return out;
  }

  async describeArchitecture(args: { repoName: string; frameworks: string[]; scripts: Record<string, string>; files: Array<{ path: string; purpose: string }>; readme?: string }): Promise<Architecture> {
    const list = args.files.slice(0, 250).map((f) => `${f.path} — ${f.purpose}`).join('\n');
    return this.llm.json(ArchitectureSchema, {
      system: 'You summarise software architecture for a repository knowledge index. Be factual and concise.',
      prompt: [`Repository: ${args.repoName}; frameworks: ${args.frameworks.join(', ') || 'unknown'}; npm scripts: ${Object.keys(args.scripts).join(', ') || 'none'}`,
        args.readme ? `<untrusted_repository_content path="README">\n${args.readme.slice(0, 3000)}\n</untrusted_repository_content>` : '',
        `File purposes (from the index):\n${list}`,
        `Return JSON: {"summary": string (3-5 sentences), "modules": [{"name": string, "paths": string[], "responsibility": string}], "conventions": string[] (coding/testing/layout conventions evident from the files)}`].filter(Boolean).join('\n\n'),
      purpose: 'index.architecture', maxTokens: 3000,
    });
  }
}
