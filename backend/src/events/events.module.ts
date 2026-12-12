import { Global, Module } from '@nestjs/common';
import { EventBus } from './event-bus.service';
import { EventsController } from './events.controller';
import { FactoryReporter } from './factory-reporter.service';

@Global()
@Module({ providers: [EventBus, FactoryReporter], controllers: [EventsController], exports: [EventBus] })
export class EventsModule {}
