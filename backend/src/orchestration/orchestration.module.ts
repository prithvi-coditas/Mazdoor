import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module';
import { ContextEngineModule } from '../context-engine/context.module';
import { AppEnvironmentService } from './app-env.service';
import { BrowserCheckService } from './browser-check.service';
import { DeliveryDocsService } from './delivery-docs.service';
import { ApprovalsService } from './approvals.service';
import { Coordinator } from './coordinator.service';
import { DependenciesService } from './dependencies.service';
import { NodeRuntimeService } from './node-runtime.service';
import { ReadinessService } from './readiness.service';
import { FactoryLock } from './factory-lock.service';
import { ReportService } from './report.service';
import { TaskRunner } from './task-runner.service';
import { TaskState } from './task-state.service';

@Module({
  imports: [AgentsModule, ContextEngineModule],
  providers: [BrowserCheckService, DeliveryDocsService, AppEnvironmentService, ReadinessService, NodeRuntimeService, DependenciesService, FactoryLock, TaskState, ApprovalsService, ReportService, Coordinator, TaskRunner],
  exports: [FactoryLock, ApprovalsService, ReportService, TaskRunner, Coordinator, TaskState],
})
export class OrchestrationModule {}
