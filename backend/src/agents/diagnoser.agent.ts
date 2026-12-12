import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { LlmService } from '../llm/llm.service';
import { POLICY, head, untrusted } from './prompts';
import { Diagnosis } from './triage';

export const DiagnosisSchema = z.object({
  cause: z.enum(['code_defect', 'new_test_defect', 'environment', 'wrong_approach', 'needs_human']),
  owner: z.enum(['coder', 'env', 'human']),
  headline: z.string(),
  instruction: z.string(),
  repair: z.enum(['reinstall', 'none']).default('none'),
  question: z.string().optional(),
});

/**
 * Escalation only: runs when the same failure survived a correction, or the rules cannot classify it. One small call over the failure and
 * what was already tried; it names the root cause, the right owner, and writes the brief that owner receives.
 */
@Injectable()
export class DiagnoserAgent {
  constructor(private llm: LlmService) {}

  async run(i: { failure: string; tried: string[]; diffStat: string; changedFiles: string[]; requirement: string }): Promise<Diagnosis> {
    const out = await this.llm.json(DiagnosisSchema, {
      system: `${POLICY}\nRole: delivery troubleshooter. A coding agent has already tried to fix this and the same problem remains. Find the ROOT cause, choose who fixes it, and write the brief for them.\nOwners: "coder" (edit code/tests — say exactly which file and what to change, and what NOT to repeat from the attempts already tried), "env" (only if the repo environment is broken: stale/missing dependencies; repair "reinstall"), "human" (only when a decision or credential only a person has is required — put ONE concrete question in "question").\nBe specific; prefer a different approach from the failed attempts.`,
      prompt: `Requirement (summary):\n${head(i.requirement, 1500)}\n\nFiles changed so far: ${i.changedFiles.join(', ')}\nDiff stat:\n${head(i.diffStat, 1200)}\n\nAttempts already made (oldest first):\n${i.tried.map((t, n) => `${n + 1}. ${head(t, 700)}`).join('\n')}\n\n${untrusted('current failure', head(i.failure, 5000))}\n\nReturn JSON: {"cause": "code_defect"|"new_test_defect"|"environment"|"wrong_approach"|"needs_human", "owner": "coder"|"env"|"human", "headline": string, "instruction": string (WHAT FAILED / LIKELY CAUSE / DO / DO NOT), "repair": "reinstall"|"none", "question"?: string}`,
      purpose: 'diagnoser', maxTokens: 900,
    });
    const owner = out.owner === 'env' && out.repair === 'none' ? 'coder' : out.owner;
    return { cause: out.cause === 'wrong_approach' ? 'code_defect' : out.cause === 'needs_human' ? 'unknown' : out.cause, owner, headline: out.headline, instruction: out.instruction, repair: out.repair === 'reinstall' ? 'reinstall' : undefined, question: out.question };
  }
}
