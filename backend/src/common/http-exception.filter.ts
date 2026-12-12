import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { ZodError } from 'zod';

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(e: any, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse();
    if (e instanceof HttpException) return res.status(e.getStatus()).json(e.getResponse());
    if (e instanceof ZodError) return res.status(400).json({ message: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (e?.code === 'P2025' || e?.name === 'NotFoundError') return res.status(404).json({ message: 'Not found' });
    if (e?.code === 'P2002') return res.status(409).json({ message: 'Already exists' });
    const status = /cannot remove|already|invalid|must|provide|not a git|not a directory|outside|forbidden|detached|decided|No task is waiting/i.test(e?.message ?? '') ? 400 : 500;
    if (status === 500) console.error(e);
    return res.status(status).json({ message: e?.message ?? 'Internal error' });
  }
}
