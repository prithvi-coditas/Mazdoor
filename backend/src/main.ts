import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import * as fs from 'fs';
import { AppModule } from './app.module';
import { loadConfig } from './config/config';
import { AllExceptionsFilter } from './common/http-exception.filter';

async function bootstrap() {
  const cfg = loadConfig();
  fs.mkdirSync(cfg.workdir, { recursive: true });
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] });
  app.enableCors({ origin: cfg.FRONTEND_ORIGIN.split(','), credentials: true });
  app.useGlobalFilters(new AllExceptionsFilter());
  await app.listen(cfg.PORT);
  console.log(`AI Software Factory backend on :${cfg.PORT} (LLM provider: ${cfg.LLM_PROVIDER})`);
}
bootstrap();
