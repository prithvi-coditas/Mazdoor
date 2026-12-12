import { Module } from '@nestjs/common';
import { ContextEngineModule } from '../context-engine/context.module';
import { ResearcherAgent } from './researcher.agent';
import { RequirementsAgent } from './requirements.agent';
import { PlannerAgent } from './planner.agent';
import { ImpactAgent } from './impact.agent';
import { CoderAgent } from './coder.agent';
import { TesterAgent } from './tester.agent';
import { ReviewerAgent } from './reviewer.agent';
import { PublisherAgent } from './publisher.agent';
import { ConflictResolverAgent } from './conflict-resolver.agent';
import { DiagnoserAgent } from './diagnoser.agent';
import { ChecklistAgent } from './checklist.agent';
import { CODE_AGENT_RUNNER, ClaudeCodeRunner, pickRunner } from './code-agent.runner';
import { LlmToolAgentRunner } from './llm-agent.runner';
import { CONFIG } from '../config/config';

const agents = [ResearcherAgent, RequirementsAgent, PlannerAgent, ImpactAgent, CoderAgent, TesterAgent, ReviewerAgent, PublisherAgent, ConflictResolverAgent, DiagnoserAgent, ChecklistAgent];
@Module({ imports: [ContextEngineModule], providers: [...agents, ClaudeCodeRunner, LlmToolAgentRunner, { provide: CODE_AGENT_RUNNER, useFactory: (cfg: any, cli: ClaudeCodeRunner, llm: LlmToolAgentRunner) => pickRunner(cfg, () => cli, () => llm), inject: [CONFIG, ClaudeCodeRunner, LlmToolAgentRunner] }], exports: [...agents, CODE_AGENT_RUNNER] })
export class AgentsModule {}
