import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { LlmService } from '../llm/llm.service';
import { POLICY, untrusted } from './prompts';

const Schema = z.object({ content: z.string(), notes: z.string().default('') });
const MARKER = /^(<{7}|={7}|>{7})( |$)/m;
const MAX_CHARS = 60_000;

/** Resolves git conflict markers in ONE file. Deterministic code validates the result (no markers left) and applies it. */
@Injectable()
export class ConflictResolverAgent {
  constructor(private llm: LlmService) {}

  async resolve(input: { file: string; content: string; intent: string; subject: string }): Promise<string> {
    if (input.content.length > MAX_CHARS) throw new Error(`Conflicted file ${input.file} is too large to resolve automatically (${input.content.length} chars)`);
    if (!MARKER.test(input.content)) throw new Error(`No conflict markers found in ${input.file}; cannot resolve (modify/delete or binary conflict needs a human)`);
    let feedback = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const out = await this.llm.json(Schema, {
        system: `${POLICY}\nRole: merge-conflict resolver. A change that was made on another branch is being applied to this branch and conflicts with code already here. Produce the complete resolved file: keep the target branch's existing behaviour and add the incoming change's intent. Where both sides are compatible keep both. Do not change unrelated code. The output must contain NO conflict markers.`,
        prompt: `Intent of the incoming change: ${input.subject}\nOriginal requirement: ${input.intent}\n\nFile: ${input.file}\n${untrusted(input.file, input.content)}\n${feedback}\nReturn JSON {"content": string (the entire resolved file), "notes": string (one sentence on how you resolved it)}`,
        purpose: 'conflict.resolve', maxTokens: 16000,
      });
      if (!MARKER.test(out.content) && out.content.trim().length > 0) return out.content.endsWith('\n') || !input.content.endsWith('\n') ? out.content : out.content + '\n';
      feedback = '\nYour previous answer still contained conflict markers or was empty. Remove every <<<<<<<, ======= and >>>>>>> line.';
    }
    throw new Error(`Could not produce a conflict-free version of ${input.file}`);
  }
}
