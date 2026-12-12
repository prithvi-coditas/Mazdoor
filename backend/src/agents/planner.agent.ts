import { Injectable } from '@nestjs/common';
import { LlmService } from '../llm/llm.service';
import { ContextPackage } from '../context-engine/retrieval.service';
import { POLICY } from './prompts';
import { Plan, PlanSchema, Requirements } from './schemas';

const pick = (sem: Record<string, any> | null, keys: string[]) => { if (!sem) return undefined; const o: Record<string, any> = {}; for (const k of keys) { const v = sem[k]; if (v && (!Array.isArray(v) || v.length)) o[k] = v; } return Object.keys(o).length ? o : undefined; };
/**
 * Token-lean view of the retrieved chunks. mode 'plan' (Planner, Impact): signature + essential semantics (responsibility, rules, side effects).
 * mode 'code' (Coder, which also reads the real files): signatures only, direct + indirect chunks, no architecture prose.
 */
export const slimContext = (c: ContextPackage, mode: 'plan' | 'code' = 'plan') => mode === 'code'
  ? { chunks: c.chunks.filter((k) => k.class !== 'informational').map((k) => ({ ref: `${k.path}:${k.lines[0]}-${k.lines[1]}`, symbol: k.qualifiedName, signature: k.signature })), edges: c.edges }
  : {
      branch: c.branch, commitSha: c.commitSha, architecture: c.architecture?.summary, conventions: c.architecture?.conventions, frameworks: c.profile?.frameworks,
      chunks: c.chunks.map((k) => ({ class: k.class, ref: `${k.path}:${k.lines[0]}-${k.lines[1]}`, symbol: k.qualifiedName === '<module>' ? '(module)' : k.qualifiedName, signature: k.signature, semantics: pick(k.semantics, ['purpose', 'responsibilities', 'validationRules', 'sideEffects', 'databaseInteractions']) })),
      edges: c.edges, relatedApis: c.relatedApis, existingTestFiles: c.testFiles,
    };

@Injectable()
export class PlannerAgent {
  constructor(private llm: LlmService) {}

  /** `knownPaths` is the full set of tracked files so the Planner's output can be checked for invented paths. */
  async run(input: { requirements: Requirements; context: ContextPackage; errors?: string[]; previous?: Plan; clarifications?: string }): Promise<Plan> {
    return this.llm.json(PlanSchema, {
      system: `${POLICY}\nRole: Planner. Produce an implementation plan strictly inside the supplied verified context boundary. Existing files you modify or delete MUST appear in the supplied file list. You may create new files (state the path). Do not add dependencies unless unavoidable (justify them). Include tests to add or modify. Follow the repository conventions. ASKING THE HUMAN: add a clarification ONLY when the code you can see leaves a real fork that you cannot safely assume (for example two plausible designs with different consequences, an unspecified business rule, or a destructive/irreversible choice). Do NOT ask about things you can decide by following existing conventions, and never ask for permission or confirmation. Ask at most 2 short questions, each with 2-4 concrete options. If you ask, leave the plan as complete as you safely can.`,
      prompt: `Requirements:\n${JSON.stringify(input.requirements)}\n\nVerified repository context (commit ${input.context.commitSha}):\n${JSON.stringify(slimContext(input.context))}\n${input.clarifications ? `\nAnswers the human already gave (treat as binding):\n${input.clarifications}\n` : ''}${input.errors?.length ? `\nYour previous plan was rejected by validation:\n- ${input.errors.join('\n- ')}\nFix these issues.\n` : ''}\nReturn JSON: {"summary": string, "files": [{"path": string, "action": "modify"|"create"|"delete", "reason": string, "symbols": string[]}], "apiChanges": string[], "tests": [{"path": string, "action": "create"|"modify", "description": string}], "sequence": string[], "newDependencies": [{"name": string, "justification": string}], "clarifications": [{"question": string, "options": string[], "blocking": true}]} (clarifications is usually an empty array)`,
      purpose: 'planner', maxTokens: 6000,
    });
  }
}
