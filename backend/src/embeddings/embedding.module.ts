import { Global, Module } from '@nestjs/common';
import { AppConfig, CONFIG } from '../config/config';
import { EMBEDDING_PROVIDER, EmbeddingService, createEmbeddingProvider } from './embedding.service';

@Global()
@Module({ providers: [{ provide: EMBEDDING_PROVIDER, useFactory: (c: AppConfig) => createEmbeddingProvider(c), inject: [CONFIG] }, EmbeddingService], exports: [EmbeddingService, EMBEDDING_PROVIDER] })
export class EmbeddingModule {}
