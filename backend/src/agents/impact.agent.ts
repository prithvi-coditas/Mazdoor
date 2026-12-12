import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { LlmService } from '../llm/llm.service';
import { ContextPackage } from '../context-engine/retrieval.service';
import { isTestPath } from '../context-engine/scanner/scanner';
import { POLICY } from './prompts';
import { slimContext } from './planner.agent';
import { buildImpactReport } from './risk-policy';
import { ImpactReport, ImpactSchema, Plan, Requirements } from './schemas';

@Injectable()
export class ImpactAgent {
  constructor(private llm: LlmService, private prisma: PrismaService) {}

  async run(input: { repoId: string; branchId: string; requirements: Requirements; plan: Plan; context: ContextPackage }): Promise<ImpactReport> {
    // deterministic part: who depends on the files the plan touches (from the AST dependency graph)
    const files = await this.prisma.file.findMany({ where: { branchId: input.branchId, active: true, path: { in: input.plan.files.map((f) => f.path) } }, select: { id: true, path: true } });
    const ids = files.map((f) => f.id);
    const deps = await this.prisma.dependency.findMany({ where: { branchId: input.branchId, toFileId: { in: ids }, fromFileId: { notIn: ids } }, include: { fromFile: { select: { path: true } } } });
    const dependents = [...new Set(deps.map((d) => d.fromFile.path))];
    const testsImporting = dependents.filter(isTestPath);
    const llm = await this.llm.json(ImpactSchema, {
      system: `${POLICY}\nRole: Impact and risk analyst. Before any code is written, analyse the plan. Be specific and conservative; only flag the boolean risk fields when the plan really involves them.`,
      prompt: `Requirements:\n${JSON.stringify(input.requirements)}\n\nPlan:\n${JSON.stringify(input.plan)}\n\nVerified context:\n${JSON.stringify(slimContext(input.context))}\n\nDependents of planned files according to the dependency graph (AST-derived): ${JSON.stringify(dependents)}\n\nReturn JSON: {"affectedFiles": string[], "affectedSymbols": string[], "dependentModules": string[], "apiContractChanges": string[], "databaseSchemaImplications": string[], "affectedTests": string[], "regressionAreas": string[], "securityImplications": string[], "breakingChanges": string[], "suggestedTests": string[], "riskLevel": "low"|"medium"|"high", "destructiveDatabaseOperation": boolean, "breakingPublicApi": boolean, "significantAuthChange": boolean, "productionInfrastructureChange": boolean, "otherIrreversibleAction": boolean, "rationale": string}`,
      purpose: 'impact', maxTokens: 5000,
    });
    return buildImpactReport(llm, input.plan, { dependents, testsImporting });
  }
}
