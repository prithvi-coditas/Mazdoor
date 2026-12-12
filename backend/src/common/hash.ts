import { createHash } from 'crypto';
/** The only place hashes are produced. The LLM never generates or compares hashes. */
export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
