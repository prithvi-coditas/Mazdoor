import { Injectable } from '@nestjs/common';
import { Branch, Repository } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

@Injectable()
export class BranchService {
  constructor(private prisma: PrismaService) {}

  /** Branch rows are the isolation boundary: every file, symbol, edge, chunk and snapshot hangs off exactly one. */
  async ensure(repoId: string, name: string): Promise<Branch> {
    return this.prisma.branch.upsert({ where: { repoId_name: { repoId, name } }, create: { repoId, name }, update: {} });
  }
  get(id: string) { return this.prisma.branch.findUniqueOrThrow({ where: { id } }); }

  /** Atomic activation happens inside the indexing transaction; this mirrors the default branch onto the repository for the UI. */
  async mirrorToRepository(repo: Repository, branch: Branch, sha: string, tx: { repository: PrismaService['repository'] } = this.prisma) {
    if (branch.name === repo.defaultBranch) await tx.repository.update({ where: { id: repo.id }, data: { latestIndexedSha: sha } });
  }
}
