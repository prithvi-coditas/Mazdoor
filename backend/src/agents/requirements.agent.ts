import { Injectable } from '@nestjs/common';
import { LlmService } from '../llm/llm.service';
import { ContextPackage } from '../context-engine/retrieval.service';
import { POLICY } from './prompts';
import { Requirements, RequirementsSchema } from './schemas';

@Injectable()
export class RequirementsAgent {
  constructor(private llm: LlmService) {}
  run(input: { requirement: string; context: ContextPackage; clarifications?: string }): Promise<Requirements> {
    const arch = input.context.architecture?.summary ?? 'unknown';
    return this.llm.json(RequirementsSchema, {
      system: `${POLICY}\nRole: Requirements analyst. Convert the user's request into precise requirements. Do not invent requirements; put anything you had to presume under assumptions. Only list a clarification as blocking if an ambiguity would materially change the implementation AND cannot be safely assumed; otherwise record it under assumptions. Never ask for permission or confirmation.`,
      prompt: `<requirement>${input.requirement}</requirement>\n${input.clarifications ? `<clarifications_from_user>${input.clarifications}</clarifications_from_user>\n` : ''}Repository architecture: ${arch}\nRelevant files: ${input.context.files.map((f) => `${f.path} (${f.purpose ?? ''})`).join('; ')}\n\nReturn JSON: {"functional": string[], "technical": string[], "acceptanceCriteria": string[] (verifiable), "constraints": string[], "assumptions": string[], "clarifications": [{"question": string, "blocking": boolean}]}`,
      purpose: 'requirements', maxTokens: 4000,
    });
  }
}
