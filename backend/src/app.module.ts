import { Global, Module } from '@nestjs/common';
import { CONFIG, loadConfig } from './config/config';
import { PrismaService } from './database/prisma.service';
import { EventsModule } from './events/events.module';
import { GitModule } from './git/git.module';
import { LlmModule } from './llm/llm.module';
import { EmbeddingModule } from './embeddings/embedding.module';
import { ContextEngineModule } from './context-engine/context.module';
import { AgentsModule } from './agents/agents.module';
import { OrchestrationModule } from './orchestration/orchestration.module';
import { RepositoryManagementModule } from './repository-management/repository.module';
import { ApiController } from './modules/api.controller';

@Global()
@Module({ providers: [{ provide: CONFIG, useFactory: () => loadConfig() }, PrismaService], exports: [CONFIG, PrismaService] })
class CoreModule {}

@Module({
  imports: [CoreModule, EventsModule, GitModule, LlmModule, EmbeddingModule, ContextEngineModule, AgentsModule, OrchestrationModule, RepositoryManagementModule],
  controllers: [ApiController],
})
export class AppModule {}
