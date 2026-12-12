import { Controller, Get, Param, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { EventBus } from './event-bus.service';
import { PrismaService } from '../database/prisma.service';

@Controller('api')
export class EventsController {
  constructor(private bus: EventBus, private prisma: PrismaService) {}

  /** Server-Sent Events. Optional replay of persisted task events after `lastEventId`. */
  @Get('events/stream')
  async stream(@Req() req: Request, @Res() res: Response, @Query('taskId') taskId?: string) {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const send = (e: any) => res.write(`${e.id ? `id: ${e.id}\n` : ''}event: factory\ndata: ${JSON.stringify(e)}\n\n`);
    const last = Number(req.headers['last-event-id'] ?? 0);
    if (last && taskId) {
      const missed = await this.prisma.taskEvent.findMany({ where: { taskId, id: { gt: last } }, orderBy: { id: 'asc' } });
      missed.forEach((m) => send({ ...m, at: m.createdAt.toISOString() }));
    }
    res.write(': connected\n\n');
    const sub = this.bus.stream.subscribe((e) => { if (!taskId || e.taskId === taskId) send(e); });
    const hb = setInterval(() => res.write(': hb\n\n'), 15000);
    req.on('close', () => { clearInterval(hb); sub.unsubscribe(); });
  }

  @Get('tasks/:id/events')
  async history(@Param('id') id: string) {
    return this.prisma.taskEvent.findMany({ where: { taskId: id }, orderBy: { id: 'asc' } });
  }
}
