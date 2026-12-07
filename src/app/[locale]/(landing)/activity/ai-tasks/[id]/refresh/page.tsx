import { getTranslations } from 'next-intl/server';

import { redirect } from '@/core/i18n/navigation';
import { AITaskStatus } from '@/extensions/ai';
import { Empty } from '@/shared/blocks/common';
import { findAITaskById, updateAITaskById } from '@/shared/models/ai_task';
import { getAIService } from '@/shared/services/ai';
import { sendAITaskCompletionEmailIfNeeded } from '@/shared/services/ai-task-notify';
import { moderateAITaskOutput } from '@/shared/services/seeapi-moderation';

export default async function RefreshAITaskPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  const t = await getTranslations('activity.ai-tasks');

  const task = await findAITaskById(id);
  if (!task || !task.taskId || !task.provider || !task.status) {
    return <Empty message="Task not found" />;
  }

  // query task
  if (
    [AITaskStatus.PENDING, AITaskStatus.PROCESSING].includes(
      task.status as AITaskStatus
    )
  ) {
    const aiService = await getAIService();
    const aiProvider = aiService.getProvider(task.provider);
    if (!aiProvider) {
      return <Empty message="Invalid AI provider" />;
    }

    const result = await aiProvider?.query?.({
      taskId: task.taskId,
      mediaType: task.mediaType,
      model: task.model,
    });

    // SeeAPI output check (fail closed); a check that could not run leaves the task pending.
    const outputModeration =
      result && result.taskStatus && result.taskInfo
        ? await moderateAITaskOutput({
            previousStatus: task.status,
            previousTaskInfo: task.taskInfo,
            result,
            successStatus: AITaskStatus.SUCCESS,
            failedStatus: AITaskStatus.FAILED,
          })
        : null;

    if (outputModeration && outputModeration.kind !== 'keep') {
      const moderatedResult = outputModeration.result;
      const previousStatus = task.status;
      const updatedTask = await updateAITaskById(task.id, {
        status: moderatedResult.taskStatus,
        taskInfo: moderatedResult.taskInfo
          ? JSON.stringify(moderatedResult.taskInfo)
          : null,
        taskResult: moderatedResult.taskResult
          ? JSON.stringify(moderatedResult.taskResult)
          : null,
      });
      if (updatedTask) {
        await sendAITaskCompletionEmailIfNeeded({
          previousStatus,
          task: updatedTask,
        });
      }
    }
  }

  redirect({ href: `/activity/ai-tasks`, locale });
}
