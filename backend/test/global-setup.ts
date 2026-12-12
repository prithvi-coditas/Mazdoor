import { execSync } from 'child_process';
import { PrismaClient } from '@prisma/client';

export default async function () {
  const admin = new PrismaClient({ datasources: { db: { url: 'postgresql://factory:factory@localhost:54329/postgres' } } });
  const exists = await admin.$queryRawUnsafe<any[]>(`SELECT 1 FROM pg_database WHERE datname = 'factory_test'`);
  if (!exists.length) await admin.$executeRawUnsafe('CREATE DATABASE factory_test');
  await admin.$disconnect();
  const t = new PrismaClient({ datasources: { db: { url: 'postgresql://factory:factory@localhost:54329/factory_test' } } });
  execSync('npx prisma migrate deploy', { cwd: __dirname + '/..', env: { ...process.env, DATABASE_URL: 'postgresql://factory:factory@localhost:54329/factory_test' }, stdio: 'ignore' });
  await t.$executeRawUnsafe('TRUNCATE repositories, semantic_contexts, embeddings, factory_lock CASCADE');   // every run starts from an empty index
  await t.$disconnect();
}
