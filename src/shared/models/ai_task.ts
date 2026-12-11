import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from 'drizzle-orm';

import { db } from '@/core/db';
import { aiTask, credit } from '@/config/db/schema';
import { AITaskStatus } from '@/extensions/ai';
import { appendUserToResult, User } from '@/shared/models/user';

import {
  consumeCredits,
  CreditStatus,
  releaseFreeDailyVideoUsageForTask,
} from './credit';

export type AITask = typeof aiTask.$inferSelect & {
  user?: User;
};
export type NewAITask = typeof aiTask.$inferInsert;
export type UpdateAITask = Partial<Omit<NewAITask, 'id' | 'createdAt'>>;

export async function createAITask(newAITask: NewAITask) {
  const result = await db().transaction(async (tx: any) => {
    // 1. create task record
    const [taskResult] = await tx.insert(aiTask).values(newAITask).returning();

    if (newAITask.costCredits && newAITask.costCredits > 0) {
      // 2. consume credits
      const consumedCredit = await consumeCredits({
        userId: newAITask.userId,
        credits: newAITask.costCredits,
        scene: newAITask.scene,
        description: `generate ${newAITask.mediaType}`,
        metadata: JSON.stringify({
          type: 'ai-task',
          mediaType: taskResult.mediaType,
          taskId: taskResult.id,
        }),
        tx,
      });

      // 3. update task record with consumed credit id
      if (consumedCredit && consumedCredit.id) {
        taskResult.creditId = consumedCredit.id;
        await tx
          .update(aiTask)
          .set({ creditId: consumedCredit.id })
          .where(eq(aiTask.id, taskResult.id));
      }
    }

    return taskResult;
  });

  return result;
}

export async function findAITaskById(id: string) {
  const [result] = await db().select().from(aiTask).where(eq(aiTask.id, id));
  return result;
}

export async function softDeleteAITaskById(id: string) {
  const [result] = await db()
    .update(aiTask)
    .set({ deletedAt: new Date() })
    .where(and(eq(aiTask.id, id), isNull(aiTask.deletedAt)))
    .returning();

  return result || null;
}

export async function findAITaskByProviderTaskId({
  providerTaskId,
  provider,
}: {
  providerTaskId: string;
  provider?: string;
}) {
  if (!providerTaskId) {
    return null;
  }

  const [result] = await db()
    .select()
    .from(aiTask)
    .where(
      and(
        eq(aiTask.taskId, providerTaskId),
        provider ? eq(aiTask.provider, provider) : undefined
      )
    )
    .orderBy(desc(aiTask.createdAt))
    .limit(1);

  return result || null;
}

export async function updateAITaskById(
  id: string,
  updateAITask: UpdateAITask,
  opts: { expectStatus?: string; requireNoModerationPending?: boolean } = {}
) {
  const result = await db().transaction(async (tx: any) => {
    // Optional compare-and-set: only apply (and refund) if the task is still in
    // the status the caller saw. The row lock taken here makes a second,
    // concurrent caller (page poll, webhook, background sync) see the new
    // status and skip, so a failed task is never refunded twice.
    if (opts.expectStatus !== undefined) {
      const [claimed] = await tx
        .update(aiTask)
        .set({ updatedAt: new Date() })
        .where(
          and(
            eq(aiTask.id, id),
            eq(aiTask.status, opts.expectStatus),
            // Timeout path: never overwrite a finished render whose output
            // check was deferred by another poll in the meantime.
            opts.requireNoModerationPending
              ? sql`coalesce(${aiTask.taskInfo}, '') NOT LIKE '%"outputModerationPending":true%'`
              : undefined
          )
        )
        .returning({ id: aiTask.id });
      if (!claimed) {
        return null;
      }
    }

    // task failed, Revoke credit consumption record
    if (updateAITask.status === AITaskStatus.FAILED && updateAITask.creditId) {
      // get consumed credit record
      const [consumedCredit] = await tx
        .select()
        .from(credit)
        .where(eq(credit.id, updateAITask.creditId));
      if (consumedCredit && consumedCredit.status === CreditStatus.ACTIVE) {
        const consumedItems = JSON.parse(consumedCredit.consumedDetail || '[]');

        // console.log('consumedItems', consumedItems);

        // add back consumed credits
        await Promise.all(
          consumedItems.map((item: any) => {
            if (item && item.creditId && item.creditsConsumed > 0) {
              return tx
                .update(credit)
                .set({
                  remainingCredits: sql`${credit.remainingCredits} + ${item.creditsConsumed}`,
                })
                .where(eq(credit.id, item.creditId));
            }
          })
        );

        // delete consumed credit record
        await tx
          .update(credit)
          .set({
            status: CreditStatus.DELETED,
          })
          .where(eq(credit.id, updateAITask.creditId));
      }
    }

    if (updateAITask.status === AITaskStatus.FAILED) {
      await releaseFreeDailyVideoUsageForTask({
        taskId: id,
        tx,
      });
    }

    // update task
    const [result] = await tx
      .update(aiTask)
      .set(updateAITask)
      .where(eq(aiTask.id, id))
      .returning();

    return result;
  });

  return result;
}

export async function getAITasksCount({
  userId,
  status,
  mediaType,
  provider,
}: {
  userId?: string;
  status?: string;
  mediaType?: string;
  provider?: string;
}): Promise<number> {
  const [result] = await db()
    .select({ count: count() })
    .from(aiTask)
    .where(
      and(
        userId ? eq(aiTask.userId, userId) : undefined,
        mediaType ? eq(aiTask.mediaType, mediaType) : undefined,
        provider ? eq(aiTask.provider, provider) : undefined,
        status ? eq(aiTask.status, status) : undefined,
        isNull(aiTask.deletedAt)
      )
    );

  return result?.count || 0;
}

export async function getAITasks({
  userId,
  status,
  mediaType,
  provider,
  page = 1,
  limit = 30,
  getUser = false,
}: {
  userId?: string;
  status?: string;
  mediaType?: string;
  provider?: string;
  page?: number;
  limit?: number;
  getUser?: boolean;
}): Promise<AITask[]> {
  const result = await db()
    .select()
    .from(aiTask)
    .where(
      and(
        userId ? eq(aiTask.userId, userId) : undefined,
        mediaType ? eq(aiTask.mediaType, mediaType) : undefined,
        provider ? eq(aiTask.provider, provider) : undefined,
        status ? eq(aiTask.status, status) : undefined,
        isNull(aiTask.deletedAt)
      )
    )
    .orderBy(desc(aiTask.createdAt))
    .limit(limit)
    .offset((page - 1) * limit);

  if (getUser) {
    return appendUserToResult(result);
  }

  return result;
}

/**
 * Tasks still waiting on the provider that nobody has looked at recently
 * (the user closed the page). Used by the background sync cron.
 */
export async function findIdleActiveAITasks({
  idleBefore,
  createdAfter,
  limit,
}: {
  idleBefore: Date;
  createdAfter: Date;
  limit: number;
}) {
  return db()
    .select()
    .from(aiTask)
    .where(
      and(
        inArray(aiTask.status, [AITaskStatus.PENDING, AITaskStatus.PROCESSING]),
        isNotNull(aiTask.taskId),
        isNull(aiTask.deletedAt),
        lt(aiTask.updatedAt, idleBefore),
        gt(aiTask.createdAt, createdAfter)
      )
    )
    .orderBy(asc(aiTask.updatedAt))
    .limit(limit);
}

/** Marks a still-running task as looked at, so the next cron run moves on to others. */
export async function touchAITaskIfStatus(id: string, status: string) {
  await db()
    .update(aiTask)
    .set({ updatedAt: new Date() })
    .where(and(eq(aiTask.id, id), eq(aiTask.status, status)));
}
