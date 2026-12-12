import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { LlmService } from '../llm/llm.service';
import { POLICY, untrusted } from './prompts';
import { ChecklistItem, FALLBACK_CHECKLIST } from './completeness';

const Schema = z.object({
  items: z.array(z.object({
    title: z.string().min(3).max(200),
    kind: z.enum(['backend', 'ui', 'tests', 'db', 'docs', 'other']).default('other'),
    literals: z.array(z.string().max(60)).max(8).default([]),
  })).min(1).max(12),
});

/**
 * One small model call (thinking off for structured calls) that turns the requirement into a checklist of deliverables.
 * The agent is told the list; the factory verifies each item deterministically before it lets the work go to the tester.
 */
@Injectable()
export class ChecklistAgent {
  constructor(private llm: LlmService) {}

  async run(requirement: string): Promise<ChecklistItem[]> {
    try {
      const out = await this.llm.json(Schema, {
        system: `${POLICY}\nRole: delivery planner. Read the requirement and list EVERY deliverable it asks for as a short checklist, in the order they should be built.`,
        prompt: `${untrusted('requirement', requirement.slice(0, 9000))}\n\nReturn JSON: {"items":[{"title": string (what must exist when done), "kind": "backend"|"ui"|"tests"|"db"|"docs"|"other", "literals": string[] }]} .\nRules: at most 10 items; use kind "backend" for server logic/API, "ui" for screens/components/buttons, "tests" for automated tests, "db" for schema/migrations, "docs" for README/docs updates. "literals" are FIXED texts the requirement says must appear in the product (button labels, tab names, section headings), each at most 6 words and with no placeholders or example values; leave [] when there are none. Always include a "tests" item when code changes.`,
        purpose: 'checklist', maxTokens: 1500,
      });
      const items = out.items.map((it, n) => ({ id: String(n + 1), title: it.title, kind: it.kind, literals: it.literals.map((l) => l.trim()).filter(Boolean) }));
      if (!items.some((i) => i.kind === 'tests')) items.push({ id: String(items.length + 1), title: 'Add tests for the new behaviour', kind: 'tests', literals: [] });
      return items;
    } catch { return FALLBACK_CHECKLIST; }
  }
}
