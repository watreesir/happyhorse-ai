import { AITaskStatus } from '@/extensions/ai/types';
import {
  AITask,
  findAITaskById,
  UpdateAITask,
  updateAITaskById,
} from '@/shared/models/ai_task';
import { getAIService } from '@/shared/services/ai';
import { sendAITaskCompletionEmailIfNeeded } from '@/shared/services/ai-task-notify';
import { moderateAITaskOutput } from '@/shared/services/seeapi-moderation';

const PENDING_MARK = 'outputModerationPending';

function parseTaskInfo(
  raw: string | null | undefined
): Record<string, unknown> {
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** True once the provider reported the render done but the output check is still pending. */
export function isAwaitingOutputModeration(task: Pick<AITask, 'taskInfo'>) {
  return parseTaskInfo(task.taskInfo)[PENDING_MARK] === true;
}

const ACTIVE = new Set<string>([AITaskStatus.PENDING, AITaskStatus.PROCESSING]);

export function isActiveAITaskStatus(status?: string | null) {
  return ACTIVE.has(String(status || ''));
}

/**
 * Ask the provider for a task's current state and save it: output moderation,
 * refund on failure (inside updateAITaskById) and the "task finished" email.
 * Shared by the page poll (/api/ai/query) and the background sync cron, so a
 * task finishes the same way whether or not the user still has the page open.
 *
 * Throws when the provider cannot be asked (unknown provider, query failed).
 */
export async function syncAITaskWithProvider(task: AITask): Promise<AITask> {
  return (await syncAITaskDetailed(task)).task;
}

export type AITaskSyncOutcome = {
  task: AITask;
  // The provider finished the render but the output safety check could not
  // run yet: the result is real and must not be timed out or refunded.
  awaitingModeration: boolean;
};

/**
 * Same as syncAITaskWithProvider, and also says whether a finished render is
 * waiting on the output check. A failed task is final (its credits were
 * refunded), so it is returned as is and never re-read from the provider:
 * a late success must not turn a refunded task into a delivered one.
 */
export async function syncAITaskDetailed(
  task: AITask
): Promise<AITaskSyncOutcome> {
  if (task.status === AITaskStatus.FAILED) {
    return { task, awaitingModeration: false };
  }

  const aiService = await getAIService();
  const aiProvider = aiService.getProvider(task.provider);
  if (!aiProvider) {
    throw new Error('invalid ai provider');
  }

  const result = await aiProvider?.query?.({
    taskId: task.taskId as string,
    mediaType: task.mediaType,
    model: task.model,
  });

  if (!result?.taskStatus) {
    throw new Error('query ai task failed');
  }

  const previousStatus = task.status;

  // SeeAPI output check (fail closed) before a successful result is saved or shown.
  const outputModeration = await moderateAITaskOutput({
    previousStatus: task.status,
    previousTaskInfo: task.taskInfo,
    result,
    successStatus: AITaskStatus.SUCCESS,
    failedStatus: AITaskStatus.FAILED,
  });
  if (outputModeration.kind === 'keep') {
    if (result.taskStatus !== AITaskStatus.SUCCESS) {
      return { task, awaitingModeration: false };
    }
    // The render is finished; only the output check could not run. Record
    // that on the row so a later run that cannot reach the provider still
    // knows not to time out and refund this task.
    let kept = task;
    if (!isAwaitingOutputModeration(task)) {
      const info = parseTaskInfo(task.taskInfo);
      kept =
        (await updateAITaskById(
          task.id,
          {
            taskInfo: JSON.stringify({ ...info, [PENDING_MARK]: true }),
          },
          { expectStatus: task.status }
        )) || task;
    }
    return { task: kept, awaitingModeration: true };
  }
  const moderatedResult = outputModeration.result;

  const updateAITask: UpdateAITask = {
    status: moderatedResult.taskStatus,
    taskInfo: moderatedResult.taskInfo
      ? JSON.stringify(moderatedResult.taskInfo)
      : null,
    taskResult: moderatedResult.taskResult
      ? JSON.stringify(moderatedResult.taskResult)
      : null,
    // A blocked result keeps its charge: the provider already ran it.
    creditId: outputModeration.kind === 'blocked' ? undefined : task.creditId,
  };

  const shouldPersist =
    updateAITask.status !== task.status ||
    updateAITask.taskInfo !== task.taskInfo ||
    updateAITask.taskResult !== task.taskResult;

  let persistedTask = task;
  if (shouldPersist) {
    // Compare-and-set on the status we read: if another poll already moved
    // this task on, it owns the refund and the email; return the fresh row.
    const updatedTask = await updateAITaskById(task.id, updateAITask, {
      expectStatus: task.status,
      // A still-running provider response must not wipe a deferral another
      // sync saved meanwhile; only a final result (moderated) may replace it.
      requireNoModerationPending: isActiveAITaskStatus(updateAITask.status),
    });
    if (!updatedTask) {
      return {
        task: (await findAITaskById(task.id)) || task,
        awaitingModeration: false,
      };
    }
    persistedTask = updatedTask;
  }

  await sendAITaskCompletionEmailIfNeeded({
    previousStatus,
    task: persistedTask,
  });

  return { task: persistedTask, awaitingModeration: false };
}

/**
 * Give up on a task that has run far longer than any render should: mark it
 * failed (which refunds its credits) and send the "did not complete" email.
 * Returns null when someone else finished the task first.
 */
export async function failTimedOutAITask(task: AITask): Promise<AITask | null> {
  const info = parseTaskInfo(task.taskInfo);
  const failed = await updateAITaskById(
    task.id,
    {
      status: AITaskStatus.FAILED,
      taskInfo: JSON.stringify({
        ...info,
        status: AITaskStatus.FAILED,
        errorCode: 'timeout',
        errorMessage:
          'The render took too long and was stopped. Your credits were refunded.',
      }),
      creditId: task.creditId,
    },
    { expectStatus: task.status, requireNoModerationPending: true }
  );
  if (!failed) {
    return null;
  }
  await sendAITaskCompletionEmailIfNeeded({
    previousStatus: task.status,
    task: failed,
  });
  return failed;
}
