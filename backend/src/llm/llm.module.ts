import { Global, Module } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { LLM_PROVIDER, LlmService, createProvider } from './llm.service';

@Global()
@Module({
  providers: [{ provide: LLM_PROVIDER, useFactory: (c: AppConfig) => createProvider(c), inject: [CONFIG] }, LlmService],
  exports: [LlmService, LLM_PROVIDER],
})
export class LlmModule {}
